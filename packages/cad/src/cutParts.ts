import { evaluatedPartCopy, mirrorEvaluatedPart, sameCadCuts } from './copies';
import { cadDrawnOnSupports, effectivePlacement } from './drawnOn';
import { applyExtrudeRemovals } from './extrudeRemoval';
import { evaluateCadPartFamily } from './features';
import { evaluateCadPart } from './geometry';
import { joinedCutReferences } from './joinedCutReferences';
import { areaWithin, box, conjugate, grown, halfLapBoxes, kNotSquare, kSquare, square, toolBoxes, toolOutlineCut } from './partCutGeometry';
import { effectivePartCutRelief } from './partCutRelief';
import { applySplitJointCut } from './partCutSplitJoint';
import { resolvePartCutTargets } from './partCutTargetSelection';
import { isSplitJoint, splitJointSegments } from './partJoint';
import { applyPartJoint } from './partJointStep';
import { cadCopyName } from './partPatterns';
import { cadPartReferenceOwner } from './partReferences';
import { physicalJoinedCopies } from './physicalJoinedCopies';
import { multiplyQuat, rotateVector, type Vec3 } from './placement';
import { relieveStepOpenings } from './stepReliefFit';
import { activeDesign } from './suppression';
import type { CadDiagnostic, CadDocument, EvaluatedCadCut, EvaluatedCadPart } from './types';
import { mergedWithAll, unionOf } from './unionParts';

export { addPartCut, removePartCut, updatePartCut } from './partCutEdits';

/**
 * The cuts each Subtract and Joint step makes, added to the parts it cuts; a Union or Intersect joins its parts. Wherever a tool part reaches into a target part, as
 * placed, that much of the target is cut away, widened by the step's clearance on every side inside the target, and as
 * deep as the tool reaches in plus the clearance, from whichever face it enters. It follows the parts as they move and change size. The
 * target's corner relief gives it bones. A tool that doesn't reach a target leaves it alone, and one with a hole, notch or
 * cut where it reaches in is left out with a warning rather than cut as a block.
 */
export function applyPartCuts(
  given: CadDocument,
  parts: readonly EvaluatedCadPart[],
  options: { occupiedTools?: boolean; merges?: boolean } = {}
): { parts: EvaluatedCadPart[]; diagnostics: CadDiagnostic[] } {
  const document = physicalJoinedCopies(activeDesign(given));
  const diagnostics: CadDiagnostic[] = [];
  const byId = new Map(parts.map(part => [part.partId, part]));
  const sources = new Map(document.parts.map(part => [part.id, part]));
  // Tools reach with their profile outline, before bones or step cuts, so two parts can cut each other.
  const before = new Map(
    parts.map(part => {
      const source = sources.get(part.partId);
      const outline = !options.occupiedTools && source?.cornerRelief && document.partCuts?.length && evaluateCadPart(source).part?.outline;
      return [part.partId, outline ? { ...part, outline } : part];
    })
  );
  const supports = cadDrawnOnSupports(document);
  const targets = new Map(
    parts.map(part => [
      part.partId,
      [
        { key: '', at: sources.get(part.partId) && effectivePlacement(sources.get(part.partId)!, supports), shape: part, mirrored: false },
        ...(sources.get(part.partId)?.copies ?? []).map(copy => ({
          key: copy.id,
          at: copy.placement,
          // A preceding removal can give each instance different cuts; don't copy the original's cuts over them.
          shape: evaluatedPartCopy(part, copy),
          mirrored: !!copy.mirrored,
        })),
      ],
    ])
  );
  // Targets given an opening, by name. Their bones are worked out once, after every step has cut: relief depends only
  // on the square openings, never on step order, and doing it per opening made a part with dozens of mortises slow.
  // Later steps read tools and targets from `before`, so nothing in between sees the bones.
  const relieved = new Map<{ shape: EvaluatedCadPart }, string>();
  /** Puts `shape`, its new opening still square, on the target. */
  const settleRelief = (target: { shape: EvaluatedCadPart }, partName: string, shape: EvaluatedCadPart) => {
    target.shape = shape;
    relieved.set(target, partName);
  };
  // An Add with Merge with all joins the parts it runs into before any step cuts them.
  // A removal's own cut leaves them to the design's.
  for (const source of options.merges === false ? [] : document.parts) {
    const merged = mergedWithAll(document, source);
    const host = merged && targets.get(merged.hostId)?.[0];
    if (!merged || !host) continue;
    if ('refused' in merged.made) diagnostics.push({ code: 'merge-all-unresolved', severity: 'warning', message: merged.made.refused });
    else {
      host.shape = merged.made.part;
      before.set(merged.hostId, merged.made.part);
    }
  }
  for (const step of document.partCuts ?? []) {
    let made = 0,
      refused = false;
    // Each copy of a target is cut on its own, so the same problem is said once per step, not once per copy.
    const said = new Set<string>();
    const warn = (message: string, code = 'part-cut-unresolved') => {
      if (!said.has(message)) diagnostics.push({ code, severity: 'warning', message });
      said.add(message);
    };
    if (step.operation === 'union' || step.operation === 'intersect') {
      // The tools join the first target, in its place; kept, they stay parts of their own too.
      const joined = unionOf(document, step);
      const host = targets.get(step.targets[0]!)?.[0];
      if ('refused' in joined || !host)
        warn('refused' in joined ? joined.refused : 'A Boolean › Union’s part is gone.', 'boolean-unresolved');
      else {
        host.shape = joined.part;
        before.set(step.targets[0]!, joined.part);
      }
      continue;
    }
    const cutBoxes = (
      target: { shape: EvaluatedCadPart },
      intoSource: (typeof document.parts)[number],
      name: string,
      boxes: [Vec3, Vec3][],
      prefix: string
    ) => {
      const into = target.shape;
      const t = into.thickness,
        [ilo, ihi] = box(into),
        c = step.clearance;
      const reaches = boxes.map(([lo, hi]) => ({
        lo: [0, 1, 2].map(a => Math.max(lo[a]!, ilo[a]!)) as Vec3,
        hi: [0, 1, 2].map(a => Math.min(hi[a]!, ihi[a]!)) as Vec3,
      }));
      // Two rectangles of one tool that meet aren't widened into each other.
      const meets = (index: number, axis: 0 | 1, at: number) =>
        reaches.some(
          (other, j) =>
            j !== index &&
            (Math.abs(other.lo[axis] - at) < kSquare || Math.abs(other.hi[axis] - at) < kSquare) &&
            other.lo[1 - axis]! < reaches[index]!.hi[1 - axis]! - kSquare &&
            other.hi[1 - axis]! > reaches[index]!.lo[1 - axis]! + kSquare &&
            // Occupied tools have several height layers. Only a neighbour covering this complete face can make
            // it internal; a lower neighbour must not suppress clearance on an exposed upper pocket wall.
            (!options.occupiedTools ||
              (other.lo[2] <= reaches[index]!.lo[2] &&
                other.hi[2] >= reaches[index]!.hi[2] &&
                other.lo[1 - axis]! <= reaches[index]!.lo[1 - axis]! &&
                other.hi[1 - axis]! >= reaches[index]!.hi[1 - axis]!))
        );
      reaches.forEach(({ lo, hi }, index) => {
        const fromTop = hi[2] >= t - kSquare,
          fromBelow = lo[2] <= kSquare;
        if (!fromTop && !fromBelow) {
          warn(`${name} sits inside ${intoSource.name} without reaching either face, so it can't be cut.`);
          return;
        }
        // The clearance widens each side inside the part. A side that runs off its edge stays there, open: at its
        // box's edge, or where the outline steps back, as beside a tenon, so it doesn't nick the shoulder there.
        const open = (axis: 0 | 1, side: 'lo' | 'hi', at: number) => {
          if (!c) return false;
          const low: Vec3 = [...lo],
            high: Vec3 = [...hi];
          low[axis] = side === 'lo' ? at - c : at;
          high[axis] = side === 'lo' ? at : at + c;
          const material = areaWithin(into.outline, low, high) - into.holes.reduce((sum, hole) => sum + areaWithin(hole, low, high), 0);
          return material <= Math.max((high[0] - low[0]) * (high[1] - low[1]) * 1e-6, kSquare);
        };
        const widen = (axis: 0 | 1, side: 'lo' | 'hi') => {
          const at = side === 'lo' ? lo[axis] : hi[axis];
          const inside = side === 'lo' ? at > ilo[axis] + kSquare : at < ihi[axis] - kSquare;
          if (!inside && !meets(index, axis, at)) return side === 'lo' ? Math.min(at, ilo[axis]) : Math.max(at, ihi[axis]);
          return inside && !meets(index, axis, at) && !open(axis, side, at) ? (side === 'lo' ? at - c : at + c) : at;
        };
        const x0 = widen(0, 'lo'),
          x1 = widen(0, 'hi'),
          y0 = widen(1, 'lo'),
          y1 = widen(1, 'hi');
        const outline = [
          { x: x0, y: y0 },
          { x: x1, y: y0 },
          { x: x1, y: y1 },
          { x: x0, y: y1 },
        ];
        // The clearance deepens it too, so the tool doesn't bottom out. Reaching within it of the far face cuts through.
        const reach = Math.min(t, (fromTop && fromBelow ? t : fromTop ? t - lo[2] : hi[2]) + c),
          through = reach >= t - kSquare;
        const setting = effectivePartCutRelief(step, intoSource);
        const current = target.shape;
        // The first piece keeps the ID a tool's one cut always had.
        const id = `${prefix}${index ? `#${index}` : ''}`;
        const cut: EvaluatedCadCut = {
          id,
          regionId: id,
          side: fromTop ? 'top' : 'underside',
          from: 0,
          to: through ? t : reach,
          through,
          // Square here; its bones are added with every other opening's, below.
          outline,
          islands: [],
          opening: { x0, y0, x1, y1 },
          tool: { x0: lo[0], y0: lo[1], x1: hi[0], y1: hi[1] },
          ...(setting && { relief: setting.diameter }),
        };
        settleRelief(target, intoSource.name, { ...current, cuts: [...(current.cuts ?? []), cut] });
        made++;
      });
    };
    // A half lap or finger joint cuts alternate segments out of both parts where they overlap, below.
    const split = isSplitJoint(step.joint) ? splitJointSegments(step.joint) : 0;
    if (step.joint && !split) {
      // A joint shapes its tenon parts too, and says itself when it joins nothing.
      applyPartJoint({ document, step: { ...step, joint: step.joint }, sources, instances: targets, before, warn, cutBoxes });
      continue;
    }
    const targetReferences = joinedCutReferences(document, step.targets);
    const selection = resolvePartCutTargets(
      document,
      targetReferences.map(item => item.reference)
    );
    for (const reference of selection.missing) {
      refused = true;
      const owner = cadPartReferenceOwner(document, reference);
      warn(
        owner
          ? `The target copy of ${owner.name} is not present. Restore its pattern count or choose another target.`
          : 'A target part of this cut no longer exists. Choose another target.',
        'part-cut-target-missing'
      );
    }
    // Exact-copy split joints need their own reciprocal-cut semantics; accepting them would promise an unsupported mode.
    // The authored scope decides support: a derived child family must not hide an explicit copy restriction.
    if (split && resolvePartCutTargets(document, step.targets).targets.some(target => target.copyId !== undefined)) {
      warn(
        'A half lap or finger joint can’t join a single copy. Pick the whole part, or use Boolean › Subtract.',
        'part-cut-copy-target-split'
      );
      continue;
    }
    // A tool `<partId>:<copyId>` cuts with that one copy; a copy that's gone is said once, not once per target.
    const goneCopies = new Set<string>();
    for (const { part: intoSource, copyId: targetCopyId } of selection.targets)
      for (const { reference: toolId, origin: toolOrigin } of joinedCutReferences(document, step.tools)) {
        const targetId = intoSource.id;
        const [partId, copyId] = toolId.split(/:(.*)/s) as [string, string?];
        // Source-family self cuts were already refused. An exact target must not bypass that owner guard.
        if (partId === targetId) continue;
        const toolSource = sources.get(partId);
        const tool = before.get(partId);
        if (!toolSource || !tool) continue;
        if (copyId !== undefined && !toolSource.copies?.some(copy => copy.id === copyId)) {
          refused = true;
          if (!goneCopies.has(toolId)) warn(`The copy of ${toolSource.name} this step cuts with no longer exists.`);
          goneCopies.add(toolId);
          continue;
        }
        for (const target of targets.get(targetId) ?? []) {
          if (targetCopyId !== undefined && target.key !== targetCopyId) continue;
          // Derived host components retain the raw selection's owner. Otherwise a host selected on both
          // sides would start cutting itself, or an explicit child-copy selection could enable every sibling.
          if (
            !targetReferences.some(
              ({ reference, origin }) => origin !== toolOrigin && (reference === targetId || reference === `${targetId}:${target.key}`)
            )
          )
            continue;
          const original = before.get(targetId)!;
          const into = target.mirrored ? mirrorEvaluatedPart(original) : original,
            intoAt = target.at;
          const toolAt = effectivePlacement(toolSource, supports);
          // A part that hasn't been placed isn't anywhere yet, so it reaches into nothing.
          if (!intoAt) continue;
          // Each copy of a tool cuts where it sits, a mirrored one with its mirror image.
          const instances = [
            ...(copyId === undefined && toolAt ? [{ key: '', at: toolAt, shape: tool, name: toolSource.name }] : []),
            ...(toolSource.copies ?? []).flatMap((copy, index) =>
              (copyId === undefined || copy.id === copyId) && copy.placement
                ? [
                    {
                      key: `:${copy.id}`,
                      at: copy.placement,
                      shape: evaluatedPartCopy(tool, copy),
                      name: cadCopyName(toolSource, index),
                    },
                  ]
                : []
            ),
          ];
          for (const { key, at, shape, name } of instances) {
            // A slanted or drafted tool is taken out as the solid it is, by the solid kernel; so is one a Subtract
            // without clearance turns out of square with the target. A clearance can only widen square openings.
            if (shape.slant || shape.convex || (!square(intoAt, at) && !split && !step.clearance)) {
              if (target.mirrored) {
                refused = true;
                warn(`${name} can’t be cut from a mirrored copy of ${intoSource.name} yet.`);
                continue;
              }
              const back = conjugate(intoAt.rotation);
              const placement = {
                position: rotateVector(back, [0, 1, 2].map(a => at.position[a]! - intoAt.position[a]!) as Vec3),
                rotation: multiplyQuat(back as [number, number, number, number], at.rotation),
              };
              const { solidCuts: _cuts, ...tool } = shape;
              const solidCut = { id: `cut-parts:${step.id}:${partId}${key}`, tool, placement };
              target.shape = { ...target.shape, solidCuts: [...(target.shape.solidCuts ?? []), solidCut] };
              made++;
              continue;
            }
            if (!square(intoAt, at)) {
              refused = true;
              warn(`${name} isn't square to ${intoSource.name}, so it can't be cut from it yet.`);
              continue;
            }
            const normal = rotateVector(conjugate(intoAt.rotation), rotateVector(at.rotation, [0, 0, 1]));
            const parallel = Math.abs(normal[2]) > 1 - kSquare;
            const isHalf = step.joint?.style === 'half';
            const canUseHalfLapFallback = (reason: string) =>
              reason === kNotSquare ||
              (Boolean(options.occupiedTools) && reason === 'has a nonrectilinear occupied-material boundary in this cut');
            const axisInInto = parallel ? 0 : (([0, 1] as const).find(a => Math.abs(normal[a]) < kSquare) ?? 0);
            const unitInInto: Vec3 = [0, 0, 0];
            unitInInto[axisInInto] = 1;
            const axisInTool =
              ([0, 1] as const).find(
                a => Math.abs(rotateVector(conjugate(at.rotation), rotateVector(intoAt.rotation, unitInInto))[a]!) > 1 - kSquare
              ) ?? 0;

            let found = toolBoxes(shape, at, into, intoAt, options.occupiedTools, toolSource);
            if ('refused' in found && canUseHalfLapFallback(found.refused) && isHalf && !parallel) {
              found = halfLapBoxes(shape, at, into, intoAt, axisInTool, options.occupiedTools, toolSource);
            }
            // A round or slanted tool entering a face cuts its own outline in.
            // Only a shape boxes can't follow: a tool with a cut of its own there stays refused.
            const outlined = 'refused' in found && found.refused === kNotSquare && !split ? toolOutlineCut(shape, at, into, intoAt) : null;
            if (outlined) {
              const t = into.thickness,
                fromTop = outlined.hi >= t - kSquare,
                fromBelow = outlined.lo <= kSquare;
              if (!fromTop && !fromBelow) {
                refused = true;
                warn(`${name} sits inside ${intoSource.name} without reaching either face, so it can't be cut.`);
                continue;
              }
              // The clearance deepens it, so the tool doesn't bottom out. Reaching within it of the far face cuts through.
              const reach = Math.min(t, (fromTop && fromBelow ? t : fromTop ? t - outlined.lo : outlined.hi) + step.clearance),
                through = reach >= t - kSquare;
              const id = `cut-parts:${step.id}:${partId}${key}`;
              const cut: EvaluatedCadCut = {
                id,
                regionId: id,
                side: fromTop ? 'top' : 'underside',
                from: 0,
                to: through ? t : reach,
                through,
                // The clearance widens it all round, and narrows what the tool's holes leave standing.
                outline: grown(outlined.outline, step.clearance),
                islands: outlined.islands.map(island => grown([...island].reverse(), -step.clearance).reverse()),
              };
              // Bones cut earlier beside it may have to give way to it.
              settleRelief(target, intoSource.name, { ...target.shape, cuts: [...(target.shape.cuts ?? []), cut] });
              made++;
              continue;
            }
            if ('refused' in found) {
              refused = true;
              warn(`${name} ${found.refused} where it reaches into ${intoSource.name}, so it can't be cut from it yet.`);
              continue;
            }
            if (!split) {
              cutBoxes(target, intoSource, name, found.boxes, `cut-parts:${step.id}:${partId}${key}`);
              continue;
            }
            if (
              applySplitJointCut({
                step,
                split,
                parallel,
                normal,
                isHalf,
                canUseHalfLapFallback,
                axisInInto,
                occupiedTools: options.occupiedTools,
                target,
                intoSource,
                into,
                intoAt,
                partId,
                targetId,
                key,
                at,
                shape,
                name,
                toolSource,
                foundBoxes: found.boxes,
                targets,
                warn,
                cutBoxes,
              }).refused
            ) {
              refused = true;
            }
          }
        }
      }
    // A tool that was refused reaches in; it says why itself.
    // A Subtract whose tools miss its targets is still made: they're only used up.
    if (split && !made && !refused && step.tools.length && step.targets.length)
      warn('The joint joins nothing: its parts don’t overlap.', 'joint-unresolved');
  }
  // Copies of one target are cut alike, so their corners are said once, at the first one's.
  const reliefSaid = new Set<string>();
  for (const [target, partName] of relieved) {
    const { part, skipped } = relieveStepOpenings(target.shape);
    target.shape = part;
    for (const [id, points] of skipped) {
      const toolId = /^cut-parts:[^:]+:([^:#]+)/.exec(id)?.[1];
      const tool = document.parts.find(candidate => candidate.id === toolId)?.name ?? 'another part';
      const message = `${points.length} of the corners ${tool} cuts in ${partName} stay square: a bone there would cut into another edge or opening.`;
      if (!reliefSaid.has(message)) diagnostics.push({ code: 'corner-relief-skipped', severity: 'warning', message, points });
      reliefSaid.add(message);
    }
  }
  // A Revolve's Add, Remove or Intersect is made by the solid kernel, in each part it works on, after the steps above.
  for (const source of document.parts) {
    const revolve = source.revolve;
    const tool = revolve?.operation && !source.suppressed ? before.get(source.id) : undefined;
    const toolAt = tool && effectivePlacement(source, supports);
    if (!revolve?.operation || !tool?.revolve || !toolAt) continue;
    const operation = revolve.operation === 'remove' ? 'subtract' : revolve.operation;
    for (const [targetId, instances] of targets) {
      if (targetId === source.id || (revolve.scope ? !revolve.scope.includes(targetId) : !sources.get(targetId))) continue;
      const target = instances[0]!;
      if (!target.at) continue;
      const back = conjugate(target.at.rotation);
      const placement = {
        position: rotateVector(back, [0, 1, 2].map(a => toolAt.position[a]! - target.at!.position[a]!) as Vec3),
        rotation: multiplyQuat(back as [number, number, number, number], toolAt.rotation),
      };
      const cut = { id: `revolve:${source.id}`, tool, placement, operation } as const;
      target.shape = { ...target.shape, solidCuts: [...(target.shape.solidCuts ?? []), cut] };
    }
  }
  for (const [id, instances] of targets) {
    const original = instances[0]!.shape;
    const copyCuts: Record<string, EvaluatedCadCut[]> = {};
    for (const copy of instances.slice(1)) {
      const cuts = (copy.mirrored ? mirrorEvaluatedPart(copy.shape) : copy.shape).cuts ?? [];
      if (!sameCadCuts(original.cuts, cuts)) copyCuts[copy.key] = cuts;
    }
    const { copyCuts: _previousCopyCuts, ...shape } = original;
    byId.set(id, { ...shape, ...(Object.keys(copyCuts).length && { copyCuts }) });
  }
  return { parts: parts.map(part => byId.get(part.partId)!), diagnostics };
}

/**
 * One evaluated part with the cuts other parts make in it, for views that evaluate a part on its own. The tools are
 * evaluated as they are in `document`.
 */
export function withPartCuts(given: CadDocument, part: EvaluatedCadPart): EvaluatedCadPart {
  const document = physicalJoinedCopies(activeDesign(given));
  const steps = (document.partCuts ?? []).filter(
    step =>
      joinedCutReferences(document, step.targets).some(({ reference }) => cadPartReferenceOwner(document, reference)?.id === part.partId) ||
      (step.joint &&
        joinedCutReferences(document, step.tools).some(({ reference }) => cadPartReferenceOwner(document, reference)?.id === part.partId))
  );
  // The parts an Add with Merge with all joins into this one are its material too.
  const merged = document.parts.flatMap(candidate => {
    const merge = mergedWithAll(document, candidate);
    return merge?.hostId === part.partId && 'part' in merge.made ? merge.joined : [];
  });
  // A Revolve that works on this part is a tool of it too.
  const revolves = document.parts.filter(
    candidate =>
      candidate.revolve?.operation &&
      candidate.id !== part.partId &&
      (!candidate.revolve.scope || candidate.revolve.scope.includes(part.partId))
  );
  if (!steps.length && !merged.length && !revolves.length && !document.parts.some(candidate => candidate.remove)) return part;
  const toolIds = [
    ...new Set([
      ...steps.flatMap(step =>
        joinedCutReferences(document, [...step.targets, ...step.tools]).map(
          ({ reference }) => cadPartReferenceOwner(document, reference)?.id
        )
      ),
      ...merged,
      ...revolves.map(candidate => candidate.id),
    ]),
  ].filter(id => id !== part.partId);
  const tools = toolIds.flatMap(id => {
    const source = document.parts.find(candidate => candidate.id === id);
    const profile = source && evaluateCadPart(source).part;
    return source && profile ? [evaluateCadPartFamily(source, profile).part] : [];
  });
  return applyPartCuts(document, applyExtrudeRemovals(document, [part, ...tools]).parts).parts[0]!;
}
