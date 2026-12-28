import { activeDesign, cadPartReferenceOwner, evaluateCadDocument, kJointHousing, physicalJoinedCopies } from '@wbcnc/cad';
import type { CadDocument, CadPart, EvaluatedCadPart } from '@wbcnc/cad';
import type { CadReport, CadReportIssue } from '@wbcnc/cad-script';
import { kDefaultCheckBit, requestedCutter, requestedThinStock } from './cutterFit';
import type { AssistantRequirementCheck } from './requirements';
import { computeDiffScope, instanceKey, kRootFolderKey, type DiffScope } from './stabilityDiffScope';
import { boxesTouch, breaksOuterEdge, minDistanceBetweenPolygons, parsePartCutId, whichEdgeBroken } from './stabilityGeometry';
import { buildConnectivityGraph, countComponentsForKeys, cutHandleForReach, evaluatedCutterMm } from './stabilityGraph';
import type { BodyMeta, ConnectivityGraph } from './stabilityGraph';
import * as userPrefs from './userPreferences';

export { breaksOuterEdge };
export { stripUnusedStarterPart } from './stabilityGeometry';
export { evaluatedCutterMm } from './stabilityGraph';

export interface StabilityCheckOptions {
  /** Base document before edits; when it contains real geometry, checks scope to added/modified parts, steps and folders. */
  base?: CadDocument;
  /** Evaluated candidate document. */
  document: CadDocument;
  /** Inspection report for the candidate document. */
  report: CadReport;
  /** Evaluated geometry for the candidate document; required for geometry-level stability checks. */
  parts?: readonly EvaluatedCadPart[];
  /** Open user requests in this session/conversation (for glue-free and cutter checks). */
  requests?: readonly string[];
  /** Explicit bit diameter checked with, if any. */
  bit?: number;
  /** Evaluation stage: 'complete' also checks CAM toolpath reachability & missing toolpaths. */
  stage?: 'geometry-only' | 'complete';
}

export interface StabilityCheckResult {
  /** Warnings to append to the candidate report. */
  warnings: CadReportIssue[];
  /** Failing blocking acceptance checks (empty when stable). */
  blockingChecks: AssistantRequirementCheck[];
  /** True when any touched part has an open joint notch or through edge notch. */
  hasOpenNotches: boolean;
}

export const isGlueFreeRequest = (requests: readonly string[] = []): boolean => userPrefs.isGlueFreePreference(requests);

function docPartForReportIndex(document: CadDocument, index: number, rpName: string): CadPart | undefined {
  const byIndex = document.parts[index];
  if (byIndex && byIndex.name === rpName) return byIndex;
  const byName = document.parts.filter(p => p.name === rpName);
  return byName.length === 1 ? byName[0] : undefined;
}

function isTouchedToolpathMissing(
  w: CadReportIssue,
  document: CadDocument,
  active: CadDocument,
  reportParts: NonNullable<CadReport['parts']>,
  scope: DiffScope,
  isPartTouched: (partName: string | undefined) => boolean
): boolean {
  const isDroppedCut = w.message.startsWith("A cut wouldn't be machined:");
  const isNarrowFingers = w.message.startsWith('The fingers of the finger joint with ');
  const isUncutOutline = w.message.startsWith("CAM can't cut all of it.");
  const isSpanning = isUncutOutline && (w.message.includes('won’t be cut') || w.message.includes("won't be cut"));
  // Non-spanning exterior contour corners (!spans && !inside) are cosmetic bit-radius fillets (e.g. branch tips);
  // only escalate interior holes (inside: true), spanning slots/fingers, or dropped cuts to hard blocks.
  const checkExteriorFilter = isUncutOutline && !isSpanning;
  if (scope.allInScope && !checkExteriorFilter) return true;
  if (!w.part) return scope.allInScope;
  const mentionsHole = w.message.includes('hole');
  const areaMatch = /\(([0-9.]+) mm² left\)/.exec(w.message);
  const reportedArea = areaMatch ? Number.parseFloat(areaMatch[1]!) : undefined;
  const countMatch = isSpanning
    ? /(?:^|\. )(A notch|(\d+) notches) about/.exec(w.message)
    : /Material is left in (a notch or sharp corner|(\d+) notches or sharp corners)/.exec(w.message);
  const reportedCount = countMatch ? (countMatch[2] ? Number.parseInt(countMatch[2], 10) : 1) : undefined;
  let matchedAnyByIndex = false;
  let sawExteriorOnlyUncut = false;
  for (let i = 0; i < reportParts.length; i++) {
    const rp = reportParts[i]!;
    const docPart = rp.name === w.part ? docPartForReportIndex(document, i, rp.name) : undefined;
    if (!docPart) continue;
    matchedAnyByIndex = true;
    if (!scope.allInScope && !scope.touchedPartIds.has(docPart.id)) continue;
    const tpWarnings = rp.toolpaths?.warnings ?? [];
    const uncut = rp.toolpaths?.uncut ?? [];
    if (isDroppedCut) {
      if (tpWarnings.some(msg => msg.includes('no tool fits') && w.message.includes(msg))) return true;
    } else if (isNarrowFingers) {
      const hasFingerStep = (active.partCuts ?? []).some(step => {
        if (step.suppressed || step.joint?.style !== 'fingers') return false;
        const refs = [...step.targets, ...step.tools];
        return (
          refs.some(ref => ref.split(':')[0] === docPart.id) &&
          refs.some(ref => {
            const o = cadPartReferenceOwner(active, ref);
            return o && o.id !== docPart.id && w.message.includes(o.name);
          })
        );
      });
      if (hasFingerStep && uncut.some(n => n.spans && !n.inside && w.message.includes(`about ${+n.width.toFixed(1)} mm wide`))) return true;
    } else if (isUncutOutline) {
      const hasReliefNote = tpWarnings.some(msg => msg.includes('relieved for'));
      const areaMatches = (area: number) => reportedArea === undefined || Math.abs(reportedArea - +area.toFixed(1)) <= 0.15;
      const matchingEntries = uncut.filter(n => {
        if (Boolean(n.spans) !== isSpanning) return false;
        if (isSpanning && (Boolean(n.inside) !== mentionsHole || !w.message.includes(`about ${+n.width.toFixed(1)} mm wide`))) return false;
        if (!hasReliefNote) return (reportedCount === undefined || n.count === reportedCount) && areaMatches(n.area);
        if (reportedCount !== undefined && (reportedCount < 1 || reportedCount > n.count)) return false;
        return reportedCount === undefined || n.count <= 0 || areaMatches((n.area * reportedCount) / n.count);
      });
      if (matchingEntries.length > 0) {
        if (!checkExteriorFilter || matchingEntries.some(n => Boolean(n.inside))) return true;
        sawExteriorOnlyUncut = true;
      }
    } else if (tpWarnings.some(msg => msg.includes('no tool fits'))) return true;
  }
  return checkExteriorFilter && sawExteriorOnlyUncut ? false : scope.allInScope || (!matchedAnyByIndex && isPartTouched(w.part));
}

/** Evaluates structural & CNC joinery stability of a candidate CAD document, strictly diff-scoped when editing an existing design. */
export function evaluateDesignStability(options: StabilityCheckOptions): StabilityCheckResult {
  const { base, document, report, parts, requests = [], bit, stage = 'geometry-only' } = options;
  if (!parts?.length) return { warnings: [], blockingChecks: [], hasOpenNotches: false };

  const active = physicalJoinedCopies(activeDesign(document));
  const scope = computeDiffScope(base, active);
  const { allInScope, touchedPartIds, touchedStepIds, touchedFolderKeys, baseActive } = scope;
  const glueFree = isGlueFreeRequest(requests);
  const openNotchAllowed = userPrefs.allowsOpenEdgeNotch(requests);
  const unjoinedAllowed = userPrefs.allowsUnjoinedParts(requests);
  const partById = new Map(active.parts.map(p => [p.id, p]));
  const evalByPartId = new Map(parts.map(p => [p.partId, p]));
  const cutStepById = new Map((active.partCuts ?? []).map(step => [step.id, step]));

  const warnings: CadReportIssue[] = [];
  const warningKeys = new Set<string>();
  const warn = (code: string, message: string, part?: string) => {
    const key = `${code}|${part ?? ''}|${message}`;
    if (warningKeys.has(key)) return;
    warningKeys.add(key);
    warnings.push(part !== undefined ? { code, part, message } : { code, message });
  };
  const blockingChecks: AssistantRequirementCheck[] = [];
  const blockKeys = new Set<string>();
  const addBlock = (code: string, message: string, actual: string, expected = 'mechanically enclosed and joined assembly') => {
    const key = `${code}|${actual}|${message}`;
    if (blockKeys.has(key)) return;
    blockKeys.add(key);
    blockingChecks.push({ requirement: `stability:${code}`, passed: false, expected, actual, message });
  };
  const partNames = (refs: readonly string[]) => refs.map(r => cadPartReferenceOwner(active, r)?.name ?? r).join(', ');

  const graph = buildConnectivityGraph(active, parts, glueFree, partId => allInScope || touchedPartIds.has(partId));
  const { bodyMetas, metaByKey, byFolder, adj, constructionMemberKeys } = graph;

  // Track evaluated 2D cuts and preview-only solidCuts per PartCut step directly from evaluated parts.
  const evaluated2dCutsByStep = new Map<string, number>();
  const solidCutHitsByStep = new Map<string, Array<{ targetName: string; toolName: string }>>();
  for (const ep of parts) {
    const targetName = partById.get(ep.partId)?.name ?? ep.name;
    for (const cut of [...(ep.cuts ?? []), ...Object.values(ep.copyCuts ?? {}).flat()]) {
      const parsed = parsePartCutId(cut.id);
      if (parsed) evaluated2dCutsByStep.set(parsed.stepId, (evaluated2dCutsByStep.get(parsed.stepId) ?? 0) + 1);
    }
    for (const sc of ep.solidCuts ?? []) {
      const parsed = parsePartCutId(sc.id);
      if (!parsed) continue;
      const list = solidCutHitsByStep.get(parsed.stepId) ?? [];
      list.push({ targetName, toolName: partById.get(parsed.toolPartId)?.name ?? parsed.toolPartId });
      solidCutHitsByStep.set(parsed.stepId, list);
    }
  }

  let hasOpenNotches = false;

  // 1. Inspect every evaluated 2D cut on every active body instance (including copyCuts).
  for (const meta of bodyMetas) {
    const { name, ownerPart, copyId, shape, touched } = meta;
    const cuts = shape.cuts ?? [];
    let blindOpenEdgeCount = 0;
    let nonRabbetJointCount = 0;

    for (const cut of cuts) {
      const parsed = parsePartCutId(cut.id);
      const step = parsed?.stepId ? cutStepById.get(parsed.stepId) : undefined;
      const stepInScope = parsed?.stepId ? allInScope || touchedStepIds.has(parsed.stepId) : touched;
      const style = step?.joint?.style;
      const isMortiseJoint = style === 'tabs' || style === 'tenon' || style === 'flush' || style === 'housed';
      // Housed joints intentionally cut a shallow full-span dado housing; cutParts.ts adds step.clearance to blind cut depth.
      const housingDepth = typeof step?.joint?.housing === 'number' ? step.joint.housing : kJointHousing;
      const isHousedDado = style === 'housed' && !cut.through && cut.to <= housingDepth + (step?.clearance ?? 0) + 0.05;
      const edgeBreak = breaksOuterEdge(cut, shape.outline);

      if (cut.through) {
        // Valid perimeter split joints ('fingers'/'half') intentionally notch outer edges; only flag non-split edge breaks.
        if (edgeBreak && style !== 'fingers' && style !== 'half' && (touched || stepInScope)) hasOpenNotches = true;
        if (style === 'fingers' || style === 'half' || !edgeBreak) nonRabbetJointCount++;
      } else if (edgeBreak && !style) blindOpenEdgeCount++;
      else nonRabbetJointCount++;
      if (!(touched || stepInScope)) continue;

      const toolName = parsed?.toolPartId ? (partById.get(parsed.toolPartId)?.name ?? parsed.toolPartId) : 'another part';
      if (isMortiseJoint && !isHousedDado && edgeBreak) {
        hasOpenNotches = true;
        const edges = whichEdgeBroken(cut, shape.outline);
        const message = openNotchAllowed
          ? `Joint (${style}) of ${toolName} into ${name} breaks out the ${edges.join('/')} edge of ${name}, creating an open edge notch. Allowed because your request asked for open edge notches/bridle joints; note that ${toolName} can slide out unless glued, fastened, or intended to slide.`
          : `Joint (${style}) of ${toolName} into ${name} breaks out the ${edges.join('/')} edge of ${name}, creating an open edge notch instead of an enclosed mortise slot so ${toolName} can slide or fall out. Fix: inset ${toolName} by >= 1.5*board from the edge, extend ${name} by >= board past the slot, or use style: 'fingers' (count >= 3) at flush box corners.`;
        warn('open-joint-notch', message, name);
        if (!openNotchAllowed) addBlock('open-joint-notch', message, name, 'enclosed mortise slot with solid outer wood cheeks');
      } else if (isMortiseJoint && !isHousedDado && !edgeBreak) {
        const cheek = minDistanceBetweenPolygons(cut.outline, shape.outline);
        const minRequired = Math.min(Math.max(shape.thickness * 0.75, 2.0), 10);
        if (cheek < minRequired) {
          warn(
            'thin-joint-cheek',
            `Enclosed slot from ${toolName} in ${name} leaves only ${cheek.toFixed(2)} mm edge cheek (< ${minRequired.toFixed(1)} mm), which may split. Inset ${toolName} or extend ${name} so the cheek is >= board thickness.`,
            name
          );
        }
      }
    }

    if (touched) {
      const inConstruction = constructionMemberKeys.has(instanceKey(ownerPart.id, copyId));
      const hasTenonOut = (active.partCuts ?? []).some(
        s => !s.suppressed && s.joint && s.tools.some(t => cadPartReferenceOwner(active, t)?.id === ownerPart.id)
      );
      if (blindOpenEdgeCount > 0 && nonRabbetJointCount === 0 && !hasTenonOut && !inConstruction) {
        warn(
          'open-rabbet-only',
          `${name} connects to its supports only via open blind edge rabbets (no enclosed mortises, interior dados, or interlocking tabs), so it can lift off or splay apart without glue or fasteners.`,
          name
        );
      }

      const enclosedThrough = cuts.filter(c => c.through && !breaksOuterEdge(c, shape.outline));
      const minWeb = Math.min(Math.max(shape.thickness * 0.6, 2.0), 6);
      for (let i = 0; i < enclosedThrough.length; i++)
        for (let j = i + 1; j < enclosedThrough.length; j++) {
          const web = minDistanceBetweenPolygons(enclosedThrough[i]!.outline, enclosedThrough[j]!.outline);
          if (web < minWeb) {
            warn(
              'thin-slot-web',
              `Two adjacent through-slots in ${name} leave only ${web.toFixed(2)} mm of material between them (< ${minWeb.toFixed(1)} mm), which may break when milled or assembled.`,
              name
            );
          }
        }
    }
  }

  // 2. Check PartCut steps for 0-cut no-ops, 0-cut unresolved joints, and preview-only unmachined solidCuts.
  let flaggedZeroCutJoint = false;
  const reportHasJointUnresolved = (report.warnings ?? []).some(w => w.code === 'joint-unresolved');
  for (const step of active.partCuts ?? []) {
    if (step.suppressed || (step.operation && step.operation !== 'subtract')) continue;
    if (!allInScope && !touchedStepIds.has(step.id)) continue;

    const cutCount = evaluated2dCutsByStep.get(step.id) ?? 0;
    const solidHits = solidCutHitsByStep.get(step.id) ?? [];
    if (solidHits.length > 0) {
      const targetNames = [...new Set(solidHits.map(h => h.targetName))].join(', ');
      const toolNames = [...new Set(solidHits.map(h => h.toolName))].join(', ');
      warn(
        'unmachined-solid-cut',
        `Angled subtract of [${toolNames}] from [${targetNames}] creates a 3D preview cut only and is not extracted into 2D CAM toolpaths (0 slots will be milled for it). Use orthogonal joinery or 2D face-sketch pockets for CAM-machined housings.`,
        targetNames
      );
    }

    const hasDistinctPair = step.targets.some(t => step.tools.some(u => t !== u));
    if (step.joint && cutCount === 0 && hasDistinctPair) {
      flaggedZeroCutJoint = true;
      const targetNames = partNames(step.targets);
      const message =
        step.joint.style === 'half'
          ? `Joint (half) of [${partNames(step.tools)}] into [${targetNames}] produced 0 cuts because the two boards do not cross in 3D (or were refused). Center both solid profiles on x=0 and cross them with a.drawOn('front', { offset: 'board / 2', inward: true }) and b.drawOn('right', { offset: '-board / 2' }).`
          : `Joint (${step.joint.style}) of [${partNames(step.tools)}] into [${targetNames}] produced 0 mortise cuts because the tenon end does not meet the mortise face (or was refused).`;
      if (!reportHasJointUnresolved) warn('joint-unresolved', message, targetNames);
      addBlock('joint-unresolved', message, targetNames, 'resolved joint meeting its mortise face');
    } else if (cutCount === 0 && solidHits.length === 0 && !step.joint && !step.consumeTools && hasDistinctPair) {
      const targetNames = partNames(step.targets);
      const message = `Subtract [${partNames(step.tools)}] from [${targetNames}] produced 0 openings because the parts do not overlap in 3D (touching faces or edges cuts nothing). Overlap the boards or use d.joint.`;
      warn('noop-part-cut', message, targetNames);
      addBlock('noop-part-cut', message, targetNames, 'overlapping parts producing real cut openings');
    }
  }

  // 3. Per-folder connectivity (using FULL cross-folder adjacency): unjoined-part & disconnected-assembly.
  let cachedBaseGraph: ConnectivityGraph | undefined;
  const getBaseGraph = () =>
    allInScope || !baseActive
      ? undefined
      : (cachedBaseGraph ??= buildConnectivityGraph(baseActive, evaluateCadDocument(baseActive).parts, glueFree));

  for (const [folderKey, members] of byFolder) {
    if (members.length < 2 || (!allInScope && !touchedFolderKeys.has(folderKey))) continue;
    const baseGraph = getBaseGraph();
    for (const member of members) {
      if ((adj.get(member.key)?.size ?? 0) !== 0) continue;
      // When editing an existing design, do not hard-block pre-existing loose parts that were already unjoined in the same folder.
      if (baseGraph && baseGraph.metaByKey.get(member.key)?.folderKey === folderKey && baseGraph.unjoinedKeys.has(member.key)) continue;
      const message = unjoinedAllowed
        ? `${member.name} has no CNC mechanical joint or housing connecting it to a neighbor (allowed as requested; assemble with glue, fasteners, or as a loose/separate piece).`
        : `${member.name} has no real mechanical joint or housing connecting it to any neighbor. Join it with d.joint or overlapping d.subtract so it cannot shift or fall out.`;
      if (!(report.warnings ?? []).some(w => w.code === 'unjoined-part' && w.part === member.name))
        warn('unjoined-part', message, member.name);
      if (!unjoinedAllowed) addBlock('unjoined-part', message, member.name);
    }

    const memberKeys = members.map(m => m.key);
    const components = countComponentsForKeys(memberKeys, adj);
    const baseKeys = baseGraph ? (baseGraph.byFolder.get(folderKey) ?? []).map(m => m.key).filter(k => metaByKey.has(k)) : [];
    const baseComponents = baseKeys.length ? countComponentsForKeys(baseKeys, baseGraph!.adj) : 0;
    if (components > Math.max(1, baseComponents)) {
      const folderName = folderKey === kRootFolderKey ? 'Assembly' : (active.folders?.find(f => f.id === folderKey)?.name ?? 'Folder');
      const message = unjoinedAllowed
        ? `${folderName} splits into ${components} groups with no CNC joinery between them (allowed as requested; fasten/glue separately or treat as independent pieces).`
        : `${folderName} splits into ${components} mechanically disconnected subassemblies that are not joined together.`;
      warn('disconnected-assembly', message);
      if (!unjoinedAllowed) addBlock('disconnected-assembly', message, `${folderName} (${components} disconnected groups)`);
    }
  }

  // 4. Escalate critical report warnings (joint-unresolved, floating-part; and on complete stage: toolpath-missing + relieved corner-unreachable).
  const reportParts = report.parts ?? [];
  const isPartTouched = (partName: string | undefined): boolean =>
    allInScope || Boolean(partName && bodyMetas.some(m => m.touched && (m.name === partName || m.ownerPart.name === partName)));

  const isJointUnresolvedTouched = (w: CadReportIssue): boolean => {
    if (w.part) return isPartTouched(w.part);
    const colonIdx = w.message.indexOf(':');
    const matching = colonIdx > 0 ? active.parts.filter(p => p.name === w.message.slice(0, colonIdx).trim()) : [];
    if (!matching.length) return !flaggedZeroCutJoint && allInScope;
    const steps = active.partCuts ?? [];
    const hits = (pId: string) =>
      steps.some(
        s => !s.suppressed && s.joint && touchedStepIds.has(s.id) && [...s.targets, ...s.tools].some(r => r.split(':')[0] === pId)
      );
    return allInScope || matching.some(p => touchedPartIds.has(p.id) || hits(p.id));
  };

  const isStandaloneWorkplaneBody = (m: BodyMeta): boolean => {
    if ((byFolder.get(m.folderKey)?.length ?? 0) >= 2) return false;
    if (Math.abs(m.box.at[2]) <= 5) return true;
    const otherZs = bodyMetas.filter(other => other !== m).map(other => other.box.at[2]);
    return !otherZs.length || Math.abs(m.box.at[2] - Math.min(...otherZs)) <= 5;
  };
  const isTouchedFloating = (partName: string | undefined): boolean => {
    if (!partName) return allInScope;
    const matches = bodyMetas.filter(m => (allInScope || m.touched) && m.name === partName);
    return !matches.length
      ? allInScope
      : matches.some(m => !isStandaloneWorkplaneBody(m) && !bodyMetas.some(other => other !== m && boxesTouch(m.box, other.box, 5)));
  };

  const floatingAllowed = userPrefs.allowsSeparateFloatingParts(requests);
  const checkUnmachined = stage === 'complete' && !userPrefs.allowsUnmachinedCuts(requests);
  for (const w of report.warnings ?? []) {
    if (w.code === 'joint-unresolved' && isJointUnresolvedTouched(w)) {
      addBlock('joint-unresolved', w.message, w.part ?? 'joint', 'resolved joint meeting its mortise face');
    } else if (w.code === 'floating-part' && !floatingAllowed && isTouchedFloating(w.part)) {
      addBlock('floating-part', w.message, w.part ?? 'floating part', 'all parts seated and joined');
    } else if (
      checkUnmachined &&
      w.code === 'toolpath-missing' &&
      isTouchedToolpathMissing(w, document, active, reportParts, scope, isPartTouched)
    ) {
      addBlock('toolpath-missing', w.message, w.part ?? 'toolpath', 'all cuts reachable by the planned cutter');
    }
  }

  // On complete stage, block corner-unreachable ONLY when the opening's step requested cornerRelief (dogbone).
  if (stage === 'complete' && !userPrefs.allowsUnreachedCorners(requests)) {
    for (let i = 0; i < reportParts.length; i++) {
      const rp = reportParts[i]!;
      const indexedPart = docPartForReportIndex(document, i, rp.name);
      if (indexedPart ? !allInScope && !touchedPartIds.has(indexedPart.id) : !isPartTouched(rp.name)) continue;
      const matchingParts = indexedPart
        ? [indexedPart]
        : active.parts.filter(p => p.name === rp.name && (allInScope || touchedPartIds.has(p.id)));
      for (const reach of rp.toolpaths?.cornerReach ?? []) {
        if (!reach.unreached) continue;
        const requestedRelief = matchingParts.some(ownerPart =>
          (evalByPartId.get(ownerPart.id)?.cuts ?? []).some(cut => {
            if (cutHandleForReach(cut.id, active) !== reach.ref) return false;
            const parsed = parsePartCutId(cut.id);
            const step = parsed ? cutStepById.get(parsed.stepId) : undefined;
            return Boolean(cut.relief) || Boolean(step && (step.cornerRelief ?? ownerPart.cornerRelief));
          })
        );
        if (!requestedRelief) continue;
        const hit = (report.warnings ?? []).find(
          w => w.code === 'corner-unreachable' && w.part === rp.name && w.message.includes(reach.ref)
        );
        const message =
          hit?.message ??
          `Relieved opening ${reach.ref} in ${rp.name} still has ${reach.unreached} unreachable corner(s) for the planned cutter.`;
        addBlock('corner-unreachable', message, `${rp.name}:${reach.ref}`, 'dogbone-relieved corners reachable by planned cutter');
      }
    }
  }

  // 5. Non-blocking bit-downgrade notice when cutter < default 3.175mm without an explicit user bit or thin-stock request.
  const declaredCutter = evaluatedCutterMm(active);
  const baseCutter = baseActive ? evaluatedCutterMm(baseActive) : undefined;
  const cutterVarInScope =
    allInScope || (declaredCutter !== undefined && (baseCutter === undefined || Math.abs(declaredCutter - baseCutter) > 1e-6));
  const noBitPref = requestedCutter(requests) === undefined && requestedThinStock(requests) === undefined;
  const bitMsg = !noBitPref
    ? undefined
    : bit !== undefined && bit < kDefaultCheckBit - 0.05
      ? `Checked with ⌀${bit} mm bit even though no smaller bit was specified; camNC plans with ⌀${kDefaultCheckBit} mm (1/8") by default. Keep cutter = '3.175mm' and stock >= 4 mm unless a smaller bit is intended.`
      : cutterVarInScope && declaredCutter !== undefined && declaredCutter < kDefaultCheckBit - 0.05
        ? `Design sets cutter = ${+declaredCutter.toFixed(3)} mm; camNC plans with ⌀${kDefaultCheckBit} mm (1/8") by default. Keep cutter = '3.175mm' unless a smaller bit is intended.`
        : undefined;
  if (bitMsg) warn('bit-downgrade', bitMsg);

  return { warnings, blockingChecks, hasOpenNotches };
}
