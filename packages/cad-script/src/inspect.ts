import {
  activeDesign,
  assemblyReport,
  cadCopyName,
  cadFaceSketches,
  cadPartsToCut,
  cadSketchRegions,
  cadStepReport,
  cadVariableProblems,
  constraintEntityIds,
  evaluateCadDocument,
  isCadPart,
  mirroredPartId,
  partCutInputProblems,
  patternMaster,
  physicalJoinedCopies,
  pointInPolygon,
  polygonArea,
  smallestCornerRelief,
  solveCadDocument,
  type CadDocument,
  type CadEvaluation,
  type CadSketch,
  type EvaluatedCadCut,
} from '@wbcnc/cad';
import { profileFeatures } from '@wbcnc/cam';
import { sketchCurveDetails } from './curveReport';
import { checkFurnitureConstruction } from './furnitureJoints';
import { bounds, checkExpectation, curveExtremes, frameInWords, reportEntities, round, shortHandles, xy } from './inspectGeometry';
import { toolpathSummary } from './inspectToolpaths';
import type { CadExpectation, CadInspection, CadReportIssue, CadReportPart, CadToolpathSummary } from './inspectTypes';
import { narrowFingersWarnings, notchesBesideBones } from './narrowFingers';
import { isEdgeNotch } from './notch';
import { reportGeometry, reportPrefix } from './reportGeometry';
import { spatialReport } from './spatialReport';

export type {
  CadExpectation,
  CadInspection,
  CadReport,
  CadReportEntity,
  CadReportIssue,
  CadReportPart,
  CadToolpathSummary,
} from './inspectTypes';
export { shortHandles } from './inspectGeometry';
export { planSummary } from './inspectToolpaths';

const throwIfAborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new DOMException('The inspection was stopped.', 'AbortError');
};

/** Solves a document and describes it without IDs longer than they need to be, so a script can act on it next. */
export async function inspectCadDocument(
  input: CadDocument,
  expectations: ReadonlyMap<string, readonly CadExpectation[]> = new Map(),
  /** `bit`: plan the toolpath summary with a flat bit of this diameter, mm, instead of the default one. */
  options: { toolpaths?: boolean; bit?: number; signal?: AbortSignal } = {}
): Promise<CadInspection> {
  throwIfAborted(options.signal);
  // A bit of no width would measure every corner as reached.
  if (options.bit !== undefined && !(Number.isFinite(options.bit) && options.bit > 0))
    throw new Error(`The bit to plan with needs a diameter greater than zero, not ${options.bit}.`);
  const solved = await solveCadDocument(input);
  throwIfAborted(options.signal);
  const evaluation: CadEvaluation | undefined =
    solved.document.operationOrder === undefined
      ? undefined
      : {
          parts: solved.parts,
          diagnostics: solved.diagnostics,
          placements: solved.placements,
          available: solved.available,
        };
  const geometry = reportGeometry(solved.document, solved.parts, evaluation);
  const nameOf = (partId?: string) => solved.document.parts.find(part => part.id === partId)?.name;
  const errors: CadReportIssue[] = [],
    warnings: CadReportIssue[] = [];
  const entityHandles = (partId: string | undefined, ids: readonly string[] | undefined) => {
    const part = solved.document.parts.find(candidate => candidate.id === partId);
    if (!part || !ids?.length) return undefined;
    const all = [part.sketch, ...cadFaceSketches(part).map(face => face.sketch)].flatMap(sketch => sketch.entities.map(e => e.id));
    const handles = shortHandles(all);
    return ids.map(id => handles.get(id) ?? id);
  };
  // A value that can't follow its variables keeps its last good one, so the design the check solved disagrees with them.
  // A Boolean or Joint step whose tool or target isn't built is left out of the built design, so the solve can't say it.
  for (const d of [...solved.diagnostics, ...cadVariableProblems(input), ...partCutInputProblems(input)]) {
    const part = solved.document.parts.find(part => part.id === d.partId);
    const constraints = part && [part.sketch, ...cadFaceSketches(part).map(face => face.sketch)].flatMap(sketch => sketch.constraints);
    const ids =
      d.code === 'redundant-constraint'
        ? [
            ...new Set([
              ...(d.entityIds ?? []),
              ...(constraints ?? []).filter(c => d.constraintIds?.includes(c.id)).flatMap(constraintEntityIds),
            ]),
          ]
        : d.entityIds;
    const entities = entityHandles(d.partId, ids);
    const at = d.points?.length ? d.points.map(xy) : undefined;
    const message =
      d.code === 'redundant-constraint' && entities?.length
        ? `${d.message} Entities: ${entities.join(', ')}.`
        : at
          ? `${d.message} At ${at.map(p => `[${p.join(', ')}]`).join(', ')}.`
          : d.message;
    const issue = { code: d.code, message, part: nameOf(d.partId), entities, ...(at && { at }) };
    (d.severity === 'error' ? errors : warnings).push(issue);
  }
  const statuses = solved.sketches;
  const toCut = cadPartsToCut(geometry.document, geometry.parts);
  // Physical membership is derived for quantity/name metadata; authoring sketches and history stay in the saved source.
  const physical = physicalJoinedCopies(activeDesign(geometry.document));
  // Bones widen a cut past what was drawn, so its opening is measured on the part without them.
  // A Subtract or Joint can relieve its own openings, so its override is dropped as well.
  const unrelieved =
    solved.document.parts.some(part => part.cornerRelief) || solved.document.partCuts?.some(step => step.cornerRelief)
      ? evaluateCadDocument({
          ...solved.document,
          parts: solved.document.parts.map(({ cornerRelief: _cornerRelief, ...part }) => part),
          partCuts: solved.document.partCuts?.map(({ cornerRelief: _cornerRelief, ...step }) => step),
        }).parts
      : solved.parts;
  let lastYield = performance.now();
  const parts: CadReportPart[] = [];
  for (const part of solved.document.parts) {
    throwIfAborted(options.signal);
    const physicalPart = physical.parts.find(candidate => candidate.id === part.id) ?? part;
    const evaluated = solved.parts.find(candidate => candidate.partId === part.id);
    const faces = cadFaceSketches(part);
    const statusesOf = statuses.filter(status => status.partId === part.id);
    const featureHandles = shortHandles((part.features ?? []).map(f => f.id));
    // A pattern copy's cut is its original's, with the copy's place in the pattern after a ~.
    const cutHandle = (id: string) => {
      // An opening another part cuts is named after that part, or the copy of it, with the piece's number after a #.
      const byPart = /^cut-parts:[^:]+:([^:#]+)(?::([^#]+))?(#\d+)?$/.exec(id);
      if (byPart) {
        const [, toolId, copyId, piece = ''] = byPart;
        const tool = physical.parts.find(candidate => candidate.id === toolId);
        const index = copyId === undefined ? -1 : (tool?.copies ?? []).findIndex(copy => copy.id === copyId);
        return `${tool ? (index >= 0 ? cadCopyName(tool, index) : tool.name) : 'a part that is gone'}${piece}`;
      }
      const [base, copy] = id.split('~');
      return `${featureHandles.get(base!) ?? base}${copy === undefined ? '' : `~${copy}`}`;
    };
    const sketchHandles = shortHandles(faces.map(face => face.sketch.id));
    const sketches: { sketch: CadSketch; ref: string; on: CadReportPart['sketches'][number]['on'] }[] = [
      { sketch: part.sketch, ref: 'profile', on: 'profile' as const },
      ...faces.map(face => ({
        sketch: face.sketch,
        ref: sketchHandles.get(face.sketch.id)!,
        on: typeof face.on === 'object' ? { floorOf: featureHandles.get(face.on.floorOf) ?? face.on.floorOf } : face.on,
      })),
    ];
    // The solver reports on the sketches it solves here, in this order: a shared or Remove step's sketch is solved where
    // it's drawn, so it has no status of its own on this part.
    const solvedHere = [!part.sketchOf, ...faces.map(face => !face.removedBy)];
    const statusOf = (i: number) => (solvedHere[i] ? statusesOf[solvedHere.slice(0, i).filter(Boolean).length] : undefined);
    // Curve and fitting reports can reference every control and dimension. Build each shortest-prefix map once,
    // rather than rebuilding its quadratic collision search for every reference in a large fitted sketch.
    const handlesBySketch = new Map(
      sketches.map(({ sketch }) => [
        sketch.id,
        {
          entities: shortHandles(sketch.entities.map(entity => entity.id)),
          constraints: shortHandles(sketch.constraints.map(constraint => constraint.id)),
        },
      ])
    );
    const reported = sketches.map(({ sketch, ref, on }, i) => {
      const handles = handlesBySketch.get(sketch.id)!;
      const patterns = sketch.constraints.filter(c => c.type === 'linearPattern' || c.type === 'circularPattern');
      return {
        ref,
        on,
        freedom: statusOf(i)?.dof ?? null,
        status: solvedHere[i] ? (statusOf(i)?.status ?? 'invalid') : 'shared',
        entities: reportEntities(sketch, handles.entities),
        constraints: sketch.constraints.length,
        ...sketchCurveDetails(
          sketch,
          id => handles.entities.get(id) ?? id,
          id => handles.constraints.get(id) ?? id
        ),
        ...(patterns.length
          ? {
              patterns: patterns.map(pattern => ({
                ref: handles.constraints.get(pattern.id)!,
                copies: pattern.countX * pattern.countY - 1,
              })),
            }
          : {}),
      };
    });
    for (const sketch of [part.sketch, ...faces.map(face => face.sketch)]) {
      const regions = cadSketchRegions(part, sketch.id);
      const handles = handlesBySketch.get(sketch.id)!.constraints;
      // A copy cuts its outline less any islands inside it, so an island changes it as much as a changed outline.
      const area = (region: (typeof regions)[number]) =>
        Math.abs(polygonArea(region.points)) - region.holes.reduce((sum, hole) => sum + Math.abs(polygonArea(hole)), 0);
      for (const pattern of sketch.constraints) {
        if (pattern.type !== 'linearPattern' && pattern.type !== 'circularPattern') continue;
        const master = patternMaster(pattern);
        if (!master) continue;
        const seeds = new Map(Object.entries(master.idMap).map(([seed, id]) => [id, seed]));
        const originals = regions.filter(
          region => region.curveIds.some(id => seeds.has(id)) && region.curveIds.every(id => seeds.has(id) || id === `${part.id}:outline`)
        );
        if (!originals.length) continue;
        const missing = pattern.instances.filter(instance => {
          if (instance === master || !instance.activeIds.length) return false;
          return originals.some(original => {
            const mapped = original.curveIds.map(id => (seeds.has(id) ? instance.idMap[seeds.get(id)!] : id));
            // Excluded geometry and cells outside a shrunken pattern are intentional.
            if (mapped.some(id => !id || (id !== `${part.id}:outline` && !instance.activeIds.includes(id)))) return false;
            return !regions.some(
              region =>
                region.curveIds.length === mapped.length &&
                region.curveIds.every(id => mapped.includes(id)) &&
                Math.abs(area(region) - area(original)) < 1e-3 * Math.max(1, area(original))
            );
          });
        }).length;
        if (missing) {
          const ref = handles.get(pattern.id)!;
          warnings.push({
            code: 'pattern-copies-missing',
            part: part.name,
            entities: [ref],
            message: `Pattern ${ref}: ${missing} copies missing their original region shape after overlapping geometry.`,
          });
        }
      }
    }
    // Each loop is measured against the curves of its own sketch, so nearby geometry elsewhere can't widen it.
    const sketchOfCut = (id: string) => {
      const feature = part.features?.find(f => f.id === id.split('~')[0]);
      if (feature?.type !== 'cut') return undefined;
      // A profile loop given a depth is cut from the profile sketch itself.
      return feature.sketchId === part.sketch.id ? part.sketch : faces.find(face => face.sketch.id === feature.sketchId)?.sketch;
    };
    const drawn = unrelieved.find(candidate => candidate.partId === part.id)?.cuts;
    const reportCuts = (source: readonly EvaluatedCadCut[]) =>
      source.map(cut => {
        // Evaluated underside loops are reflected into part coordinates, as their curve extremes must be too.
        const curves = curveExtremes(sketchOfCut(cut.id)).map(p => (cut.side === 'underside' ? { x: -p.x, y: p.y } : p));
        const relieved = bounds(cut.outline, curves);
        const asDrawn = drawn?.find(candidate => candidate.id === cut.id);
        const { at, size } = asDrawn ? bounds(asDrawn.outline, curves) : relieved;
        const wider = relieved.size.some((length, i) => length > size[i]! + 1e-6);
        return {
          ref: cutHandle(cut.id),
          side: cut.side,
          from: round(cut.from),
          to: round(cut.to),
          through: cut.through,
          at,
          size,
          ...(wider && { relieved: relieved.size }),
        };
      });
    const cuts = reportCuts(evaluated?.cuts ?? []);
    const copyFeatures = Object.entries(evaluated?.copyCuts ?? {}).map(([id, cuts]) => ({
      ref: `${part.id}:${id}`,
      name: cadCopyName(
        physicalPart,
        (physicalPart.copies ?? []).findIndex(copy => copy.id === id)
      ),
      cuts: reportCuts(cuts),
    }));
    // CAM clips a floor cut to its pocket without a word, so the drawing and the part would disagree.
    for (const cut of evaluated?.cuts ?? []) {
      const feature = part.features?.find(f => f.id === cut.id);
      const face = feature?.type === 'cut' ? faces.find(candidate => candidate.sketch.id === feature.sketchId) : undefined;
      if (typeof face?.on !== 'object') continue;
      const floorId = face.on.floorOf;
      const parent = evaluated?.cuts?.find(candidate => candidate.id === floorId);
      if (
        parent &&
        cut.outline.some(p => !pointInPolygon(p, parent.outline) && !parent.outline.some(q => Math.hypot(p.x - q.x, p.y - q.y) < 1e-6))
      )
        warnings.push({
          code: 'cut-outside-floor',
          message: `A cut reaches beyond the floor it sits on, so only the part over that floor gets cut.`,
          part: part.name,
        });
    }
    let cam: CadReportPart['cam'];
    let toolpaths: CadToolpathSummary | undefined;
    // A sketch not yet extruded, or a step that adds to or cuts another part, isn't machined on its own.
    if (evaluated && isCadPart(part)) {
      {
        const profile = profileFeatures(evaluated);
        cam = {
          pockets: profile.features.pockets.length,
          throughHoles: profile.features.throughHoles.length,
          ...(profile.below && { undersidePockets: profile.below.pockets.length }),
        };
        if (profile.problem)
          errors.push({
            code: profile.problem.includes('split the part') ? 'cam-split' : 'cam-sides',
            message: profile.problem[0]!.toUpperCase() + profile.problem.slice(1),
            part: part.name,
          });
        else if (options.toolpaths !== false) {
          const planned = toolpathSummary(evaluated, profile, {
            cornerRelief: smallestCornerRelief(solved.document, part.id),
            bit: options.bit,
            cutName: cutHandle,
          });
          toolpaths = planned.summary;
          if (options.signal && !planned.cacheHit && performance.now() - lastYield >= 16) {
            await new Promise<void>(resolve => setTimeout(resolve, 0));
            throwIfAborted(options.signal);
            lastYield = performance.now();
          }
          // CAM leaves out what no tool fits, so the part wouldn't come out as drawn.
          const dropped = toolpaths.warnings.find(warning => warning.includes('no tool fits'));
          if (dropped) warnings.push({ code: 'toolpath-missing', message: `A cut wouldn't be machined: ${dropped}`, part: part.name });
          const reliefNote = toolpaths.warnings.find(warning => warning.includes('relieved for'));
          // Bones made for a smaller bit leave corners the bit can't reach: the relief note already says so for those.
          const asDrawn = unrelieved.find(candidate => candidate.partId === part.id);
          const uncut =
            reliefNote && asDrawn ? notchesBesideBones(toolpaths.uncut ?? [], evaluated, asDrawn, profile.offset) : (toolpaths.uncut ?? []);
          for (const message of narrowFingersWarnings(solved.document, evaluated, uncut, profile.offset, nameOf))
            warnings.push({ code: 'toolpath-missing', message, part: part.name });
          if (reliefNote) warnings.push({ code: 'relief-bit', message: reliefNote, part: part.name });
          for (const reach of toolpaths.cornerReach ?? [])
            if (reach.unreached)
              warnings.push({
                code: 'corner-unreachable',
                message: `The ⌀${toolpaths.bit} bit doesn't reach ${reach.unreached} of the ${reach.corners} corners of the opening ${reach.ref} cuts in ${part.name}${reach.short === undefined ? '' : `, missing by up to ${reach.short} mm`}, so a square-cornered part won't seat. Give that Subtract or Joint cornerRelief: { dogbone: <bit diameter> } and a fit clearance, or plan with a smaller bit.`,
                part: part.name,
              });
          if (toolpaths.blocked.length)
            warnings.push({
              code: 'toolpath-blocked',
              message: `Planned alone with tabs, the job would be blocked: ${toolpaths.blocked[0]}`,
              part: part.name,
            });
        }
      }
    }
    const box = evaluated && bounds(evaluated.outline, curveExtremes(part.sketch));
    // Copies cut differently are pieces of their own, `<id>[:mirrored]:copy:<copyId>`; list them with their kind.
    const names = (id: string) =>
      toCut.flatMap(entry => (entry.part.partId === id || entry.part.partId.startsWith(`${id}:copy:`) ? entry.names : []));
    const pieces =
      part.copies?.length || physicalPart.copies?.length ? { names: names(part.id), mirrored: names(mirroredPartId(part.id)) } : undefined;
    const report: CadReportPart = {
      name: part.name,
      ...(evaluation && { available: !!evaluation.available?.includes(part.id) }),
      thickness: part.thickness,
      ...(box && { outline: { at: box.at, size: box.size } }),
      // A profile loop explicitly cut through stays in holes and isn't also emitted as a cut.
      holes:
        evaluated &&
        evaluated.holes.length + (evaluated.cuts ?? []).filter(cut => cut.through && !isEdgeNotch(cut, evaluated.outline)).length,
      notches: evaluated && (evaluated.cuts ?? []).filter(cut => isEdgeNotch(cut, evaluated.outline)).length,
      cuts,
      sketches: reported,
      ...(copyFeatures.length && { copyFeatures }),
      ...(cam && { cam }),
      ...(pieces && { pieces }),
      ...(toolpaths && { toolpaths }),
    };
    const freedom = reported.reduce((sum, sketch) => sum + (sketch.freedom ?? 0), 0);
    for (const want of expectations.get(part.id) ?? [])
      for (const failure of checkExpectation(want, report, freedom, solved.document))
        errors.push({ code: 'expect-failed', message: failure, part: part.name });
    parts.push(report);
  }
  throwIfAborted(options.signal);
  const assembly = assemblyReport(geometry.document, geometry.parts);
  const generation = reportPrefix(solved.document);
  const generationParts = evaluation ? evaluateCadDocument(generation).parts : solved.parts;
  const steps = cadStepReport(generation, generationParts).map(step =>
    step.kind === 'drawnOn' && !('error' in step.frame) ? { ...step, frameInWords: frameInWords(step.on, step.frame) } : step
  );
  // A furniture construction is complete only while its measured joints and hardware still hold on this geometry.
  // A plan whose folder is switched off describes material that isn't built, so it has nothing to measure.
  const parked = new Set(solved.document.folders?.filter(folder => folder.suppressed).map(folder => folder.id));
  const activePlans = (solved.document.constructions ?? []).filter(plan => !parked.has(plan.folderId));
  // Yield before running construction sweeps so synchronous assemblyReport + construction checks never starve worker RPCs.
  if (activePlans.length) {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    throwIfAborted(options.signal);
  }
  for (const plan of activePlans) {
    throwIfAborted(options.signal);
    for (const check of checkFurnitureConstruction(solved.document, solved.parts, plan))
      if (!check.passed)
        errors.push({
          code: 'construction-check',
          message: `${plan.recipe} ${check.id}: ${check.check}${check.actual === undefined ? '' : ` Measured ${round(check.actual)}, needs ${check.expected === undefined ? 'more' : round(check.expected)}.`}`,
        });
  }
  for (const collision of assembly?.collisions ?? [])
    errors.push({
      code: 'parts-collide',
      message: `${collision.parts[0]} and ${collision.parts[1]} both need the material in ${collision.size.join(' × ')} mm at ${collision.at.join(', ')}.`,
    });
  return {
    document: solved.document,
    parts: solved.parts,
    ...(evaluation && { evaluation }),
    report: {
      ok: solved.status === 'solved' && !errors.length,
      status: solved.status,
      errors,
      warnings,
      parts,
      ...(assembly && { assembly }),
      ...(steps.length && { steps }),
      ...(evaluation && { spatial: spatialReport(solved.document, evaluation) }),
    },
  };
}
