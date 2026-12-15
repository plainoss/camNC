import {
  activeDesign,
  applyCadVariables,
  cadCopyName,
  cadDrawnOnSupports,
  cadFolderForPart,
  cadPartReferenceOwner,
  cadVariableScope,
  consumedTools,
  effectivePlacement,
  evaluateCadDocument,
  evaluatedPartCopy,
  isCadBody,
  kJointHousing,
  physicalJoinedCopies,
  resolveDatumPlanes,
  resolveDrawnPlacements,
  resolveExtrudeSteps,
  resolvePartPatterns,
  resolveUpTo,
  solveCadDocumentNow,
  type CadDocument,
  type CadPart,
  type CadPlacement,
  type EvaluatedCadCut,
  type EvaluatedCadPart,
} from '@wbcnc/cad';
import type { CadReport, CadReportIssue } from '@wbcnc/cad-script';
import { kDefaultCheckBit, requestedCutter, requestedThinStock } from './cutterFit';
import type { AssistantRequirementCheck } from './requirements';
import {
  boxesTouch,
  breaksOuterEdge,
  hasBlindPinHoles,
  hasDrawnGeometry,
  minDistanceBetweenPolygons,
  parsePartCutId,
  seatsInSketchCut,
  stripUnusedStarterPart,
  whichEdgeBroken,
  worldBoxOf,
  type WorldBox,
} from './stabilityGeometry';

import {
  allowsOpenEdgeNotch,
  allowsSeparateFloatingParts,
  allowsUnjoinedParts,
  allowsUnmachinedCuts,
  allowsUnreachedCorners,
  isGlueFreePreference,
} from './userPreferences';

export { breaksOuterEdge, stripUnusedStarterPart };

const kRootFolderKey = '__root__';
const kFlushDrawOnTol = 0.05;
const kPinShelfGapMax = 4;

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

export const isGlueFreeRequest = (requests: readonly string[] = []): boolean => isGlueFreePreference(requests);

const instanceKey = (partId: string, copyId?: string): string => `${partId}:${copyId ?? ''}`;

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (key, item) => {
    // Strip solver-derived cached geometry fields that may differ in precision or presence between saved JSON and solved output.
    if (key === 'usedPoints' || key === 'faceEdges') return undefined;
    if (typeof item === 'number') return Math.round(item * 1e3) / 1e3;
    return item;
  });

interface DiffScope {
  allInScope: boolean;
  touchedPartIds: Set<string>;
  touchedStepIds: Set<string>;
  touchedFolderKeys: Set<string>;
  baseActive?: CadDocument;
}

function resolveBaseForDiff(base: CadDocument, useSketchSolver: boolean): CadDocument {
  if (useSketchSolver) {
    try {
      const solved = solveCadDocumentNow(base);
      if (solved.status === 'solved') {
        return physicalJoinedCopies(activeDesign(solved.document));
      }
    } catch {
      // PlaneGCS may not be initialized in synthetic unit tests; fall back to variable/placement resolution below.
    }
  }
  const basePrepared = resolveUpTo(resolveDatumPlanes(applyCadVariables(resolveExtrudeSteps(base))));
  const baseEvaluated = evaluateCadDocument(basePrepared);
  const baseResolved = resolvePartPatterns(resolveDrawnPlacements(basePrepared, baseEvaluated.parts).document);
  return physicalJoinedCopies(activeDesign(baseResolved));
}

function computeDiffScope(base: CadDocument | undefined, active: CadDocument): DiffScope {
  const baseHasGeometry = Boolean(base && base.parts.some(hasDrawnGeometry));
  if (!baseHasGeometry || !base) {
    return {
      allInScope: true,
      touchedPartIds: new Set(active.parts.map(p => p.id)),
      touchedStepIds: new Set((active.partCuts ?? []).map(s => s.id)),
      touchedFolderKeys: new Set([kRootFolderKey, ...(active.folders ?? []).map(f => f.id)]),
    };
  }

  let baseActive = resolveBaseForDiff(base, false);
  let basePartJson = new Map(baseActive.parts.map(p => [p.id, canonicalJson(p)]));
  // If an existing part differs (e.g. raw unsolved saved JSON whose variable-driven sketch constraints moved during solve),
  // solve base on the same footing once before classifying untouched parts as modified.
  const existingPartDiffers = active.parts.some(part => {
    const prev = basePartJson.get(part.id);
    return prev !== undefined && prev !== canonicalJson(part);
  });
  if (existingPartDiffers) {
    baseActive = resolveBaseForDiff(base, true);
    basePartJson = new Map(baseActive.parts.map(p => [p.id, canonicalJson(p)]));
  }
  const baseStepJson = new Map((baseActive.partCuts ?? []).map(s => [s.id, canonicalJson(s)]));
  const activePartById = new Map(active.parts.map(p => [p.id, p]));
  const activeStepIds = new Set((active.partCuts ?? []).map(s => s.id));
  const activeFolderIds = new Set((active.folders ?? []).map(f => f.id));

  const touchedPartIds = new Set<string>();
  const touchedStepIds = new Set<string>();
  const touchedFolderKeys = new Set<string>();

  const markSurvivingPart = (partId: string) => {
    if (!activePartById.has(partId)) return;
    touchedPartIds.add(partId);
    touchedFolderKeys.add(cadFolderForPart(active, partId)?.id ?? kRootFolderKey);
  };

  for (const part of active.parts) {
    const baseFolderKey = basePartJson.has(part.id) ? (cadFolderForPart(baseActive, part.id)?.id ?? kRootFolderKey) : undefined;
    const activeFolderKey = cadFolderForPart(active, part.id)?.id ?? kRootFolderKey;
    if (basePartJson.get(part.id) !== canonicalJson(part) || (baseFolderKey !== undefined && baseFolderKey !== activeFolderKey)) {
      markSurvivingPart(part.id);
      if (baseFolderKey && (baseFolderKey === kRootFolderKey || activeFolderIds.has(baseFolderKey))) {
        touchedFolderKeys.add(baseFolderKey);
      }
    }
  }

  // Deleted parts (e.g. removing a bridging rail): detect before checking surviving partCuts so steps referencing deleted parts are marked touched too.
  const deletedPartIds = new Set<string>();
  for (const basePart of baseActive.parts) {
    if (activePartById.has(basePart.id)) continue;
    deletedPartIds.add(basePart.id);
    const baseFolderId = cadFolderForPart(baseActive, basePart.id)?.id;
    if (!baseFolderId) touchedFolderKeys.add(kRootFolderKey);
    else if (activeFolderIds.has(baseFolderId)) touchedFolderKeys.add(baseFolderId);
  }
  if (deletedPartIds.size > 0) {
    for (const part of active.parts) {
      const drawnHost = part.drawnOn && 'partId' in part.drawnOn.on ? part.drawnOn.on.partId : undefined;
      if ((part.addTo && deletedPartIds.has(part.addTo)) || (drawnHost && deletedPartIds.has(drawnHost))) {
        markSurvivingPart(part.id);
      }
    }
    for (const baseStep of baseActive.partCuts ?? []) {
      const refs = [...baseStep.targets, ...baseStep.tools];
      if (refs.some(ref => deletedPartIds.has(ref.split(':')[0]!))) {
        for (const ref of refs) markSurvivingPart(ref.split(':')[0]!);
      }
    }
  }

  for (const step of active.partCuts ?? []) {
    const refs = [...step.targets, ...step.tools];
    const refPartChanged = refs.some(ref => {
      const id = ref.split(':')[0]!;
      return touchedPartIds.has(id) || deletedPartIds.has(id);
    });
    if (baseStepJson.get(step.id) !== canonicalJson(step) || refPartChanged) {
      touchedStepIds.add(step.id);
      const stepFolder = active.folders?.find(f => f.partCutIds?.includes(step.id))?.id;
      if (stepFolder) touchedFolderKeys.add(stepFolder);
      for (const ref of refs) {
        const owner = cadPartReferenceOwner(active, ref);
        if (owner) markSurvivingPart(owner.id);
      }
    }
  }

  // Deleted PartCut steps: mark every surviving referenced part and folder as touched so unjoining cannot escape diff-scoping.
  for (const baseStep of baseActive.partCuts ?? []) {
    if (activeStepIds.has(baseStep.id)) continue;
    const baseStepFolder = baseActive.folders?.find(f => f.partCutIds?.includes(baseStep.id))?.id;
    if (baseStepFolder && activeFolderIds.has(baseStepFolder)) touchedFolderKeys.add(baseStepFolder);
    for (const ref of [...baseStep.targets, ...baseStep.tools]) {
      const owner = cadPartReferenceOwner(active, ref);
      if (owner) markSurvivingPart(owner.id);
      else markSurvivingPart(ref.split(':')[0]!);
    }
  }

  // Modified or deleted construction plans: mark surviving members and folders as touched.
  const baseConstructionsById = new Map((baseActive.constructions ?? []).map(plan => [plan.id, canonicalJson(plan)]));
  const activeConstructionsById = new Map((active.constructions ?? []).map(plan => [plan.id, canonicalJson(plan)]));
  for (const plan of [...(active.constructions ?? []), ...(baseActive.constructions ?? [])]) {
    if (baseConstructionsById.get(plan.id) === activeConstructionsById.get(plan.id)) continue;
    if (plan.folderId && activeFolderIds.has(plan.folderId)) touchedFolderKeys.add(plan.folderId);
    for (const member of plan.members) markSurvivingPart(member.partId);
  }

  return { allInScope: false, touchedPartIds, touchedStepIds, touchedFolderKeys, baseActive };
}

function cutHandleForReach(id: string, physical: CadDocument): string {
  const byPart = /^cut-parts:[^:]+:([^:#]+)(?::([^#]+))?(#\d+)?$/.exec(id);
  if (!byPart) return id;
  const [, toolId, copyId, piece = ''] = byPart;
  const tool = physical.parts.find(candidate => candidate.id === toolId);
  const index = copyId === undefined ? -1 : (tool?.copies ?? []).findIndex(copy => copy.id === copyId);
  return `${tool ? (index >= 0 ? cadCopyName(tool, index) : tool.name) : 'a part that is gone'}${piece}`;
}

export function evaluatedCutterMm(doc: CadDocument): number | undefined {
  const cutterVar = (doc.variables ?? []).find(v => !v.suppressed && /^cutter$/i.test(v.name));
  if (!cutterVar) return undefined;
  const entry = cadVariableScope(doc)[cutterVar.name];
  if (!entry || entry.kind === 'angle' || !Number.isFinite(entry.value)) return undefined;
  return entry.value;
}

interface BodyMeta {
  key: string;
  name: string;
  ownerPart: CadPart;
  copyId?: string;
  shape: EvaluatedCadPart;
  placement: CadPlacement;
  box: WorldBox;
  folderKey: string;
  touched: boolean;
}

interface ConnectivityGraph {
  bodyMetas: BodyMeta[];
  metaByKey: Map<string, BodyMeta>;
  byFolder: Map<string, BodyMeta[]>;
  adj: Map<string, Set<string>>;
  constructionMemberKeys: Set<string>;
  unjoinedKeys: Set<string>;
}

function countComponentsForKeys(keys: readonly string[], adj: ReadonlyMap<string, ReadonlySet<string>>): number {
  const visited = new Set<string>();
  let components = 0;
  for (const start of keys) {
    if (visited.has(start)) continue;
    components++;
    const queue = [start];
    visited.add(start);
    while (queue.length) {
      const cur = queue.shift()!;
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
  }
  return components;
}

function buildConnectivityGraph(
  active: CadDocument,
  evalParts: readonly EvaluatedCadPart[],
  glueFree: boolean,
  isTouchedPart?: (partId: string) => boolean
): ConnectivityGraph {
  const consumed = consumedTools(active);
  const partById = new Map(active.parts.map(p => [p.id, p]));
  const evalByPartId = new Map(evalParts.map(p => [p.partId, p]));
  const cutStepById = new Map((active.partCuts ?? []).map(step => [step.id, step]));
  const supports = cadDrawnOnSupports(active);

  // Build unique physical instances directly from active.parts so identically named parts across folders never collide.
  const bodyMetas: BodyMeta[] = [];
  for (const part of active.parts) {
    if (!isCadBody(active, part) || consumed.has(part.id)) continue;
    const evalPart = evalByPartId.get(part.id);
    if (!evalPart?.outline.length) continue;
    const folderKey = cadFolderForPart(active, part.id)?.id ?? kRootFolderKey;
    const touched = isTouchedPart ? isTouchedPart(part.id) : true;

    const basePlacement = effectivePlacement(part, supports);
    if (basePlacement) {
      bodyMetas.push({
        key: instanceKey(part.id),
        name: part.name,
        ownerPart: part,
        shape: evalPart,
        placement: basePlacement,
        box: worldBoxOf(evalPart, basePlacement),
        folderKey,
        touched,
      });
    }
    for (const [index, copy] of (part.copies ?? []).entries()) {
      if (!copy.placement) continue;
      const shape = evaluatedPartCopy(evalPart, copy);
      if (!shape.outline.length) continue;
      bodyMetas.push({
        key: instanceKey(part.id, copy.id),
        name: cadCopyName(part, index),
        ownerPart: part,
        copyId: copy.id,
        shape,
        placement: copy.placement,
        box: worldBoxOf(shape, copy.placement),
        folderKey,
        touched,
      });
    }
  }

  const metaByKey = new Map(bodyMetas.map(m => [m.key, m]));
  const adj = new Map<string, Set<string>>(bodyMetas.map(m => [m.key, new Set()]));
  const connect = (a: string, b: string) => {
    if (a === b) return;
    if (adj.has(a) && adj.has(b)) {
      adj.get(a)!.add(b);
      adj.get(b)!.add(a);
    }
  };

  const keysForPartRef = (partId: string, copyId?: string): string[] => {
    if (copyId) {
      const k = instanceKey(partId, copyId);
      return metaByKey.has(k) ? [k] : [];
    }
    const part = partById.get(partId);
    if (!part) return [];
    const keys: string[] = [];
    if (metaByKey.has(instanceKey(part.id))) keys.push(instanceKey(part.id));
    for (const copy of part.copies ?? []) {
      const k = instanceKey(part.id, copy.id);
      if (metaByKey.has(k)) keys.push(k);
    }
    return keys;
  };

  const constructionMemberKeys = new Set<string>();
  const suppressedFolders = new Set((active.folders ?? []).filter(f => f.suppressed).map(f => f.id));
  for (const plan of active.constructions ?? []) {
    if (plan.folderId && suppressedFolders.has(plan.folderId)) continue;
    const roleKey = new Map<string, string>();
    for (const member of plan.members) {
      const key = instanceKey(member.partId, member.copyId);
      constructionMemberKeys.add(key);
      if (metaByKey.has(key)) roleKey.set(member.role, key);
    }
    for (const conn of plan.connections) {
      const keys = conn.roles.map(r => roleKey.get(r)).filter((x): x is string => Boolean(x));
      for (let i = 0; i < keys.length; i++) {
        for (let j = i + 1; j < keys.length; j++) connect(keys[i]!, keys[j]!);
      }
    }
  }

  // 2D PartCut / Joint connections (preview-only solidCuts are intentionally excluded).
  for (const meta of bodyMetas) {
    for (const cut of meta.shape.cuts ?? []) {
      const parsed = parsePartCutId(cut.id);
      if (!parsed) continue;
      const step = cutStepById.get(parsed.stepId);
      if (step && !step.suppressed) {
        for (const toolKey of keysForPartRef(parsed.toolPartId, parsed.toolCopyId)) connect(meta.key, toolKey);
      }
    }
  }

  // Non-partCut mechanical/face connections.
  for (const meta of bodyMetas) {
    const { key, ownerPart, copyId, box } = meta;
    if (ownerPart.addTo) {
      const hostKey = instanceKey(ownerPart.addTo);
      if (metaByKey.has(hostKey)) connect(key, hostKey);
    }
    if (!copyId && ownerPart.drawnOn && 'partId' in ownerPart.drawnOn.on && ownerPart.drawnOn.on.partId !== ownerPart.id) {
      const hostKey = instanceKey(ownerPart.drawnOn.on.partId, ownerPart.drawnOn.on.copyId);
      const hostMeta = metaByKey.get(hostKey);
      if (hostMeta) {
        const touchesHost = boxesTouch(box, hostMeta.box, 0.2);
        const isFlush = Math.abs(ownerPart.drawnOn.offset) <= kFlushDrawOnTol && touchesHost;
        const hasTurn = Boolean(ownerPart.moved && 'turn' in ownerPart.moved && ownerPart.moved.turn);
        const isTiltedSeated = hasTurn && touchesHost;
        // On glue-free requests, drawOn (even tilted) is not a mechanical joint; parts must use real joints or sketch dados.
        if (!glueFree && (isFlush || isTiltedSeated)) {
          connect(key, hostKey);
        }
      }
    }
  }

  const byFolder = new Map<string, BodyMeta[]>();
  for (const meta of bodyMetas) {
    const list = byFolder.get(meta.folderKey);
    if (list) list.push(meta);
    else byFolder.set(meta.folderKey, [meta]);
  }

  // Connect pin-supported shelves (e.g. cupboard() and pin-shelf bookcases) to their flanking pin-drilled side panels within the same folder.
  for (const members of byFolder.values()) {
    if (members.length < 3) continue;
    const pinSides = members.filter(m => hasBlindPinHoles(m.shape));
    if (pinSides.length < 2) continue;
    for (const shelf of members) {
      if (!(shelf.box.size[2] <= Math.min(shelf.box.size[0], shelf.box.size[1]) + 0.5)) continue;
      const shelfBottom = shelf.box.at[2];
      const shelfTop = shelfBottom + shelf.box.size[2];
      for (const axis of [0, 1] as const) {
        const depthAxis = axis === 0 ? 1 : 0;
        const shelfMin = shelf.box.at[axis];
        const shelfMax = shelfMin + shelf.box.size[axis];
        const shelfDepthMin = shelf.box.at[depthAxis];
        const shelfDepthMax = shelfDepthMin + shelf.box.size[depthAxis];
        const minDepthOverlap = Math.min(shelf.box.size[depthAxis], 20) * 0.5;
        let lowKey: string | undefined;
        let highKey: string | undefined;
        for (const side of pinSides) {
          if (side.key === shelf.key) continue;
          if (side.box.size[2] <= side.box.size[axis] * 2) continue;
          if (side.box.at[2] > shelfBottom + 1 || side.box.at[2] + side.box.size[2] < shelfTop - 1) continue;
          const depthOverlap =
            Math.min(side.box.at[depthAxis] + side.box.size[depthAxis], shelfDepthMax) - Math.max(side.box.at[depthAxis], shelfDepthMin);
          if (depthOverlap < minDepthOverlap) continue;
          const gapLo = shelfMin - (side.box.at[axis] + side.box.size[axis]);
          const gapHi = side.box.at[axis] - shelfMax;
          if (gapLo >= -0.5 && gapLo <= kPinShelfGapMax) lowKey = side.key;
          if (gapHi >= -0.5 && gapHi <= kPinShelfGapMax) highKey = side.key;
        }
        if (lowKey && highKey) {
          connect(shelf.key, lowKey);
          connect(shelf.key, highKey);
          break;
        }
      }
    }
  }

  // Connect parts that physically seat inside a real 2D sketch pocket/through-slot/hole on any touching body (including cross-folder).
  for (let i = 0; i < bodyMetas.length; i++) {
    const a = bodyMetas[i]!;
    for (let j = 0; j < bodyMetas.length; j++) {
      if (i === j) continue;
      const b = bodyMetas[j]!;
      if (!boxesTouch(a.box, b.box, 0.1)) continue;
      if (seatsInSketchCut(a.shape, a.placement, b.shape, b.placement)) {
        connect(a.key, b.key);
      }
    }
  }

  const unjoinedKeys = new Set<string>();
  for (const members of byFolder.values()) {
    if (members.length < 2) continue;
    for (const member of members) {
      if ((adj.get(member.key)?.size ?? 0) === 0) {
        unjoinedKeys.add(member.key);
      }
    }
  }

  return { bodyMetas, metaByKey, byFolder, adj, constructionMemberKeys, unjoinedKeys };
}

/**
 * Evaluates structural & CNC joinery stability of a candidate CAD document, strictly diff-scoped
 * to newly added or edited parts/steps/folders when editing an existing design.
 */
export function evaluateDesignStability(options: StabilityCheckOptions): StabilityCheckResult {
  const { base, document, report, parts, requests = [], bit, stage = 'geometry-only' } = options;
  if (!parts?.length) {
    return { warnings: [], blockingChecks: [], hasOpenNotches: false };
  }

  const active = physicalJoinedCopies(activeDesign(document));
  const scope = computeDiffScope(base, active);
  const glueFree = isGlueFreeRequest(requests);
  const openNotchAllowed = allowsOpenEdgeNotch(requests);
  const unjoinedAllowed = allowsUnjoinedParts(requests);
  const floatingAllowed = allowsSeparateFloatingParts(requests);
  const unreachedCornersAllowed = allowsUnreachedCorners(requests);
  const unmachinedCutsAllowed = allowsUnmachinedCuts(requests);
  const partById = new Map(active.parts.map(p => [p.id, p]));
  const evalByPartId = new Map(parts.map(p => [p.partId, p]));
  const cutStepById = new Map((active.partCuts ?? []).map(step => [step.id, step]));

  const warnings: CadReportIssue[] = [];
  const warningKeys = new Set<string>();
  const addWarning = (issue: CadReportIssue) => {
    const key = `${issue.code}|${issue.part ?? ''}|${issue.message}`;
    if (!warningKeys.has(key)) {
      warningKeys.add(key);
      warnings.push(issue);
    }
  };

  const blockingChecks: AssistantRequirementCheck[] = [];
  const blockKeys = new Set<string>();
  const addBlock = (code: string, message: string, actual: string, expected = 'mechanically enclosed and joined assembly') => {
    const key = `${code}|${actual}|${message}`;
    if (!blockKeys.has(key)) {
      blockKeys.add(key);
      blockingChecks.push({ requirement: `stability:${code}`, passed: false, expected, actual, message });
    }
  };

  const graph = buildConnectivityGraph(active, parts, glueFree, partId => scope.allInScope || scope.touchedPartIds.has(partId));
  const { bodyMetas, metaByKey, byFolder, adj, constructionMemberKeys } = graph;

  // Track evaluated 2D cuts and preview-only solidCuts per PartCut step directly from evaluated parts.
  const evaluated2dCutsByStep = new Map<string, number>();
  const solidCutHitsByStep = new Map<string, Array<{ targetName: string; toolName: string }>>();

  for (const ep of parts) {
    const targetPart = partById.get(ep.partId);
    const allCuts: EvaluatedCadCut[] = [...(ep.cuts ?? []), ...Object.values(ep.copyCuts ?? {}).flat()];
    for (const cut of allCuts) {
      const parsed = parsePartCutId(cut.id);
      if (!parsed) continue;
      evaluated2dCutsByStep.set(parsed.stepId, (evaluated2dCutsByStep.get(parsed.stepId) ?? 0) + 1);
    }
    for (const sc of ep.solidCuts ?? []) {
      const parsed = parsePartCutId(sc.id);
      if (!parsed) continue;
      const list = solidCutHitsByStep.get(parsed.stepId) ?? [];
      list.push({
        targetName: targetPart?.name ?? ep.name,
        toolName: partById.get(parsed.toolPartId)?.name ?? parsed.toolPartId,
      });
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
      const stepId = parsed?.stepId;
      const toolPartId = parsed?.toolPartId;
      const step = stepId ? cutStepById.get(stepId) : undefined;
      const stepInScope = stepId ? scope.allInScope || scope.touchedStepIds.has(stepId) : touched;

      const style = step?.joint?.style;
      const isMortiseJoint = style === 'tabs' || style === 'tenon' || style === 'flush' || style === 'housed';
      // Housed joints intentionally cut a shallow full-span dado housing; cutParts.ts adds step.clearance to blind cut depth.
      const housingDepth = typeof step?.joint?.housing === 'number' ? step.joint.housing : kJointHousing;
      const clearance = typeof step?.clearance === 'number' ? step.clearance : 0;
      const isHousedDado = style === 'housed' && !cut.through && cut.to <= housingDepth + clearance + 0.05;
      const edgeBreak = breaksOuterEdge(cut, shape.outline);

      if (cut.through) {
        // Valid perimeter split joints ('fingers'/'half') intentionally notch outer edges; only flag non-split edge breaks.
        if (edgeBreak && style !== 'fingers' && style !== 'half' && (touched || stepInScope)) hasOpenNotches = true;
        if (style === 'fingers' || style === 'half' || !edgeBreak) nonRabbetJointCount++;
      } else {
        if (edgeBreak && !style) blindOpenEdgeCount++;
        else nonRabbetJointCount++;
      }

      if (!(touched || stepInScope)) continue;

      const toolName = toolPartId ? (partById.get(toolPartId)?.name ?? toolPartId) : 'another part';
      if (isMortiseJoint && !isHousedDado && edgeBreak) {
        hasOpenNotches = true;
        const edges = whichEdgeBroken(cut, shape.outline);
        const message = openNotchAllowed
          ? `Joint (${style}) of ${toolName} into ${name} breaks out the ${edges.join('/')} edge of ${name}, creating an open edge notch. Allowed because your request asked for open edge notches/bridle joints; note that ${toolName} can slide out unless glued, fastened, or intended to slide.`
          : `Joint (${style}) of ${toolName} into ${name} breaks out the ${edges.join('/')} edge of ${name}, creating an open edge notch instead of an enclosed mortise slot so ${toolName} can slide or fall out. Fix: inset ${toolName} by >= 1.5*board from the edge, extend ${name} by >= board past the slot, or use style: 'fingers' (count >= 3) at flush box corners.`;
        addWarning({ code: 'open-joint-notch', part: name, message });
        if (!openNotchAllowed) {
          addBlock('open-joint-notch', message, name, 'enclosed mortise slot with solid outer wood cheeks');
        }
      } else if (isMortiseJoint && !isHousedDado && !edgeBreak) {
        const cheek = minDistanceBetweenPolygons(cut.outline, shape.outline);
        const minRequired = Math.min(Math.max(shape.thickness * 0.75, 2.0), 10);
        if (cheek < minRequired) {
          addWarning({
            code: 'thin-joint-cheek',
            part: name,
            message: `Enclosed slot from ${toolName} in ${name} leaves only ${cheek.toFixed(2)} mm edge cheek (< ${minRequired.toFixed(1)} mm), which may split. Inset ${toolName} or extend ${name} so the cheek is >= board thickness.`,
          });
        }
      }
    }

    if (touched) {
      const inConstruction = constructionMemberKeys.has(instanceKey(ownerPart.id, copyId));
      const hasTenonOut = (active.partCuts ?? []).some(
        s => !s.suppressed && s.joint && s.tools.some(t => cadPartReferenceOwner(active, t)?.id === ownerPart.id)
      );
      if (blindOpenEdgeCount > 0 && nonRabbetJointCount === 0 && !hasTenonOut && !inConstruction) {
        addWarning({
          code: 'open-rabbet-only',
          part: name,
          message: `${name} connects to its supports only via open blind edge rabbets (no enclosed mortises, interior dados, or interlocking tabs), so it can lift off or splay apart without glue or fasteners.`,
        });
      }

      const enclosedThrough = cuts.filter(c => c.through && !breaksOuterEdge(c, shape.outline));
      const minWeb = Math.min(Math.max(shape.thickness * 0.6, 2.0), 6);
      for (let i = 0; i < enclosedThrough.length; i++) {
        for (let j = i + 1; j < enclosedThrough.length; j++) {
          const web = minDistanceBetweenPolygons(enclosedThrough[i]!.outline, enclosedThrough[j]!.outline);
          if (web < minWeb) {
            addWarning({
              code: 'thin-slot-web',
              part: name,
              message: `Two adjacent through-slots in ${name} leave only ${web.toFixed(2)} mm of material between them (< ${minWeb.toFixed(1)} mm), which may break when milled or assembled.`,
            });
          }
        }
      }
    }
  }

  // 2. Check PartCut steps for 0-cut no-ops, 0-cut unresolved joints, and preview-only unmachined solidCuts.
  let flaggedZeroCutJoint = false;
  const reportHasJointUnresolved = (report.warnings ?? []).some(w => w.code === 'joint-unresolved');
  for (const step of active.partCuts ?? []) {
    if (step.suppressed) continue;
    if (step.operation && step.operation !== 'subtract') continue;
    if (!scope.allInScope && !scope.touchedStepIds.has(step.id)) continue;

    const cutCount = evaluated2dCutsByStep.get(step.id) ?? 0;
    const solidHits = solidCutHitsByStep.get(step.id) ?? [];

    if (solidHits.length > 0) {
      const targetNames = [...new Set(solidHits.map(h => h.targetName))].join(', ');
      const toolNames = [...new Set(solidHits.map(h => h.toolName))].join(', ');
      addWarning({
        code: 'unmachined-solid-cut',
        part: targetNames,
        message: `Angled subtract of [${toolNames}] from [${targetNames}] creates a 3D preview cut only and is not extracted into 2D CAM toolpaths (0 slots will be milled for it). Use orthogonal joinery or 2D face-sketch pockets for CAM-machined housings.`,
      });
    }

    const hasDistinctPair = step.targets.some(t => step.tools.some(u => t !== u));
    if (step.joint && cutCount === 0 && hasDistinctPair) {
      flaggedZeroCutJoint = true;
      const toolNames = step.tools.map(t => cadPartReferenceOwner(active, t)?.name ?? t).join(', ');
      const targetNames = step.targets.map(t => cadPartReferenceOwner(active, t)?.name ?? t).join(', ');
      const message =
        step.joint.style === 'half'
          ? `Joint (half) of [${toolNames}] into [${targetNames}] produced 0 cuts because the two boards do not cross in 3D (or were refused). Center both solid profiles on x=0 and cross them with a.drawOn('front', { offset: 'board / 2', inward: true }) and b.drawOn('right', { offset: '-board / 2' }).`
          : `Joint (${step.joint.style}) of [${toolNames}] into [${targetNames}] produced 0 mortise cuts because the tenon end does not meet the mortise face (or was refused).`;
      if (!reportHasJointUnresolved) addWarning({ code: 'joint-unresolved', part: targetNames, message });
      addBlock('joint-unresolved', message, targetNames, 'resolved joint meeting its mortise face');
    } else if (cutCount === 0 && solidHits.length === 0 && !step.joint && !step.consumeTools && hasDistinctPair) {
      const toolNames = step.tools.map(t => cadPartReferenceOwner(active, t)?.name ?? t).join(', ');
      const targetNames = step.targets.map(t => cadPartReferenceOwner(active, t)?.name ?? t).join(', ');
      const message = `Subtract [${toolNames}] from [${targetNames}] produced 0 openings because the parts do not overlap in 3D (touching faces or edges cuts nothing). Overlap the boards or use d.joint.`;
      addWarning({ code: 'noop-part-cut', part: targetNames, message });
      addBlock('noop-part-cut', message, targetNames, 'overlapping parts producing real cut openings');
    }
  }

  // 3. Per-folder connectivity (using FULL cross-folder adjacency): unjoined-part & disconnected-assembly.
  let cachedBaseGraph: ConnectivityGraph | undefined;
  const getBaseGraph = (): ConnectivityGraph | undefined => {
    if (scope.allInScope || !scope.baseActive) return undefined;
    if (!cachedBaseGraph) {
      const baseEval = evaluateCadDocument(scope.baseActive);
      cachedBaseGraph = buildConnectivityGraph(scope.baseActive, baseEval.parts, glueFree);
    }
    return cachedBaseGraph;
  };

  for (const [folderKey, members] of byFolder) {
    if (members.length < 2) continue;
    if (!scope.allInScope && !scope.touchedFolderKeys.has(folderKey)) continue;

    const baseGraph = getBaseGraph();
    for (const member of members) {
      if ((adj.get(member.key)?.size ?? 0) === 0) {
        // When editing an existing design, do not hard-block pre-existing loose parts that were already unjoined in the same folder.
        if (baseGraph && baseGraph.metaByKey.get(member.key)?.folderKey === folderKey && baseGraph.unjoinedKeys.has(member.key)) continue;
        const message = unjoinedAllowed
          ? `${member.name} has no CNC mechanical joint or housing connecting it to a neighbor (allowed as requested; assemble with glue, fasteners, or as a loose/separate piece).`
          : `${member.name} has no real mechanical joint or housing connecting it to any neighbor. Join it with d.joint or overlapping d.subtract so it cannot shift or fall out.`;
        const alreadyWarned = (report.warnings ?? []).some(w => w.code === 'unjoined-part' && w.part === member.name);
        if (!alreadyWarned) {
          addWarning({ code: 'unjoined-part', part: member.name, message });
        }
        if (!unjoinedAllowed) addBlock('unjoined-part', message, member.name);
      }
    }

    const components = countComponentsForKeys(
      members.map(m => m.key),
      adj
    );
    let shouldBlockDisconnected = components > 1;
    if (shouldBlockDisconnected && baseGraph) {
      const survivingBaseKeys = (baseGraph.byFolder.get(folderKey) ?? []).map(m => m.key).filter(k => metaByKey.has(k));
      const baseComponents = survivingBaseKeys.length > 0 ? countComponentsForKeys(survivingBaseKeys, baseGraph.adj) : 0;
      shouldBlockDisconnected = components > Math.max(1, baseComponents);
    }
    if (shouldBlockDisconnected) {
      const folderName = folderKey === kRootFolderKey ? 'Assembly' : (active.folders?.find(f => f.id === folderKey)?.name ?? 'Folder');
      const message = unjoinedAllowed
        ? `${folderName} splits into ${components} groups with no CNC joinery between them (allowed as requested; fasten/glue separately or treat as independent pieces).`
        : `${folderName} splits into ${components} mechanically disconnected subassemblies that are not joined together.`;
      addWarning({ code: 'disconnected-assembly', message });
      if (!unjoinedAllowed) addBlock('disconnected-assembly', message, `${folderName} (${components} disconnected groups)`);
    }
  }

  // 4. Escalate critical report warnings (joint-unresolved, floating-part; and on complete stage: toolpath-missing + relieved corner-unreachable).
  //    Match report.parts[index] 1-to-1 with document.parts[index] by ID so untouched identically named parts in other folders never leak.
  const reportParts = report.parts ?? [];
  const docPartForReportIndex = (index: number, rpName: string): CadPart | undefined => {
    const byIndex = document.parts[index];
    if (byIndex && byIndex.name === rpName) return byIndex;
    const byName = document.parts.filter(p => p.name === rpName);
    return byName.length === 1 ? byName[0] : undefined;
  };
  const isPartTouched = (partName: string | undefined): boolean => {
    if (scope.allInScope) return true;
    if (!partName) return false;
    return bodyMetas.some(m => m.touched && (m.name === partName || m.ownerPart.name === partName));
  };
  const isJointUnresolvedTouched = (w: CadReportIssue): boolean => {
    if (w.part) return isPartTouched(w.part);
    const colonIdx = w.message.indexOf(':');
    if (colonIdx > 0) {
      const prefix = w.message.slice(0, colonIdx).trim();
      const matchingParts = active.parts.filter(p => p.name === prefix);
      if (matchingParts.length > 0) {
        if (scope.allInScope) return true;
        return matchingParts.some(
          part =>
            scope.touchedPartIds.has(part.id) ||
            (active.partCuts ?? []).some(
              step =>
                !step.suppressed &&
                step.joint &&
                scope.touchedStepIds.has(step.id) &&
                [...step.targets, ...step.tools].some(ref => ref.split(':')[0] === part.id)
            )
        );
      }
    }
    // Generic "The joint joins nothing..." warning: already handled per-step above when a touched 0-cut joint exists.
    if (flaggedZeroCutJoint) return false;
    return scope.allInScope;
  };
  const isTouchedToolpathMissing = (w: CadReportIssue): boolean => {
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
      if (rp.name !== w.part) continue;
      const docPart = docPartForReportIndex(i, rp.name);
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
          if (!refs.some(ref => ref.split(':')[0] === docPart.id)) return false;
          return refs.some(ref => {
            const owner = cadPartReferenceOwner(active, ref);
            return owner && owner.id !== docPart.id && w.message.includes(owner.name);
          });
        });
        if (hasFingerStep && uncut.some(n => n.spans && !n.inside && w.message.includes(`about ${+n.width.toFixed(1)} mm wide`)))
          return true;
      } else if (isUncutOutline) {
        const hasReliefNote = tpWarnings.some(msg => msg.includes('relieved for'));
        const matchingEntries = uncut.filter(n => {
          if (Boolean(n.spans) !== isSpanning) return false;
          if (isSpanning) {
            // describeOutlineNotches only mentions 'the hole’s path' on spanning notches; non-spanning inside corners never say 'hole'.
            if (Boolean(n.inside) !== mentionsHole) return false;
            if (!w.message.includes(`about ${+n.width.toFixed(1)} mm wide`)) return false;
          }
          if (!hasReliefNote) {
            if (reportedCount !== undefined && n.count !== reportedCount) return false;
            if (reportedArea !== undefined && Math.abs(reportedArea - +n.area.toFixed(1)) > 0.15) return false;
            return true;
          }
          if (reportedCount !== undefined && (reportedCount < 1 || reportedCount > n.count)) return false;
          if (reportedArea !== undefined && reportedCount !== undefined && n.count > 0) {
            const expectedArea = +((n.area * reportedCount) / n.count).toFixed(1);
            return Math.abs(reportedArea - expectedArea) <= 0.15;
          }
          return true;
        });
        if (matchingEntries.length > 0) {
          if (!checkExteriorFilter || matchingEntries.some(n => Boolean(n.inside))) return true;
          sawExteriorOnlyUncut = true;
        }
      } else if (tpWarnings.some(msg => msg.includes('no tool fits'))) {
        return true;
      }
    }
    if (checkExteriorFilter && sawExteriorOnlyUncut) return false;
    return scope.allInScope || (!matchedAnyByIndex && isPartTouched(w.part));
  };
  const isStandaloneWorkplaneBody = (m: BodyMeta): boolean => {
    if ((byFolder.get(m.folderKey)?.length ?? 0) >= 2) return false;
    if (Math.abs(m.box.at[2]) <= 5) return true;
    const otherZs = bodyMetas.filter(other => other !== m).map(other => other.box.at[2]);
    if (!otherZs.length) return true;
    const otherLowZ = Math.min(...otherZs);
    return Math.abs(m.box.at[2] - otherLowZ) <= 5;
  };
  const isTouchedFloating = (partName: string | undefined): boolean => {
    if (!partName) return scope.allInScope;
    const matches = bodyMetas.filter(m => (scope.allInScope || m.touched) && m.name === partName);
    if (!matches.length) return scope.allInScope;
    return matches.some(m => !isStandaloneWorkplaneBody(m) && !bodyMetas.some(other => other !== m && boxesTouch(m.box, other.box, 5)));
  };

  for (const w of report.warnings ?? []) {
    if (w.code === 'joint-unresolved') {
      if (!isJointUnresolvedTouched(w)) continue;
      addBlock('joint-unresolved', w.message, w.part ?? 'joint', 'resolved joint meeting its mortise face');
    } else if (w.code === 'floating-part') {
      if (!isTouchedFloating(w.part) || floatingAllowed) continue;
      addBlock('floating-part', w.message, w.part ?? 'floating part', 'all parts seated and joined');
    } else if (stage === 'complete' && w.code === 'toolpath-missing') {
      if (!isTouchedToolpathMissing(w) || unmachinedCutsAllowed) continue;
      addBlock('toolpath-missing', w.message, w.part ?? 'toolpath', 'all cuts reachable by the planned cutter');
    }
  }

  // On complete stage, block corner-unreachable ONLY when the opening's step requested cornerRelief (dogbone).
  // Non-relieved / chiseled mortises remain non-blocking to preserve traditional furniture workflows.
  if (stage === 'complete') {
    for (let i = 0; i < reportParts.length; i++) {
      const rp = reportParts[i]!;
      const indexedPart = docPartForReportIndex(i, rp.name);
      if (indexedPart) {
        if (!scope.allInScope && !scope.touchedPartIds.has(indexedPart.id)) continue;
      } else if (!isPartTouched(rp.name)) {
        continue;
      }
      const matchingParts = indexedPart
        ? [indexedPart]
        : active.parts.filter(p => p.name === rp.name && (scope.allInScope || scope.touchedPartIds.has(p.id)));
      for (const reach of rp.toolpaths?.cornerReach ?? []) {
        if (!reach.unreached) continue;
        let requestedRelief = false;
        for (const ownerPart of matchingParts) {
          const evalPart = evalByPartId.get(ownerPart.id);
          const hasRelievedCut = (evalPart?.cuts ?? []).some(cut => {
            if (cutHandleForReach(cut.id, active) !== reach.ref) return false;
            const parsed = parsePartCutId(cut.id);
            const step = parsed ? cutStepById.get(parsed.stepId) : undefined;
            return Boolean(cut.relief) || Boolean(step && (step.cornerRelief !== undefined ? step.cornerRelief : ownerPart.cornerRelief));
          });
          if (hasRelievedCut) {
            requestedRelief = true;
            break;
          }
        }
        if (!requestedRelief) continue;

        const matchingWarning = (report.warnings ?? []).find(
          w => w.code === 'corner-unreachable' && w.part === rp.name && w.message.includes(reach.ref)
        );
        const message =
          matchingWarning?.message ??
          `Relieved opening ${reach.ref} in ${rp.name} still has ${reach.unreached} unreachable corner(s) for the planned cutter.`;
        if (!unreachedCornersAllowed) {
          addBlock('corner-unreachable', message, `${rp.name}:${reach.ref}`, 'dogbone-relieved corners reachable by planned cutter');
        }
      }
    }
  }

  // 5. Non-blocking bit-downgrade notice when cutter < default 3.175mm without an explicit user bit or thin-stock request.
  const userRequestedBit = requestedCutter(requests);
  const thinStockRequested = requestedThinStock(requests) !== undefined;
  const declaredCutter = evaluatedCutterMm(active);
  const baseCutter = scope.baseActive ? evaluatedCutterMm(scope.baseActive) : undefined;
  const cutterVarInScope =
    scope.allInScope || (declaredCutter !== undefined && (baseCutter === undefined || Math.abs(declaredCutter - baseCutter) > 1e-6));
  if (userRequestedBit === undefined && !thinStockRequested) {
    if (bit !== undefined && bit < kDefaultCheckBit - 0.05) {
      addWarning({
        code: 'bit-downgrade',
        message: `Checked with ⌀${bit} mm bit even though no smaller bit was specified; camNC plans with ⌀${kDefaultCheckBit} mm (1/8") by default. Keep cutter = '3.175mm' and stock >= 4 mm unless a smaller bit is intended.`,
      });
    } else if (cutterVarInScope && declaredCutter !== undefined && declaredCutter < kDefaultCheckBit - 0.05) {
      addWarning({
        code: 'bit-downgrade',
        message: `Design sets cutter = ${+declaredCutter.toFixed(3)} mm; camNC plans with ⌀${kDefaultCheckBit} mm (1/8") by default. Keep cutter = '3.175mm' unless a smaller bit is intended.`,
      });
    }
  }

  return { warnings, blockingChecks, hasOpenNotches };
}
