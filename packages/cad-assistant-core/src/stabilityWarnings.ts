import {
  CAD_GEOMETRY_TOLERANCE,
  activeDesign,
  applyCadVariables,
  cadCopyName,
  cadDrawnOnSupports,
  cadFolderForPart,
  cadPartReferenceOwner,
  consumedTools,
  effectivePlacement,
  evaluateCadDocument,
  evaluatedPartCopy,
  isCadBody,
  kJointHousing,
  physicalJoinedCopies,
  placePoint,
  pointInPolygon,
  resolveDatumPlanes,
  resolveDrawnPlacements,
  resolveExtrudeSteps,
  resolvePartPatterns,
  resolveUpTo,
  rotateVector,
  solveCadDocumentNow,
  type CadDocument,
  type CadPart,
  type CadPlacement,
  type CadPoint,
  type EvaluatedCadCut,
  type EvaluatedCadPart,
} from '@wbcnc/cad';
import { isEdgeNotch, type CadReport, type CadReportIssue } from '@wbcnc/cad-script';
import { kDefaultCheckBit, requestedCutter } from './cutterFit';
import type { AssistantRequirementCheck } from './requirements';

const kRootFolderKey = '__root__';
const kFlushDrawOnTol = 0.05;
const kPinShelfGapMax = 4;
const kPinHoleMaxDim = 12;
const kPinHoleMinDim = 2;
const kGlueFreePattern =
  /\b(?:glue[- ]?free|no[- ]?glue|without\s+glue|snap[- ]?fit|press[- ]?fit|dry[- ]?fit|interlocking|friction[- ]?fit|no\s+fasteners?)\b/i;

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

export const isGlueFreeRequest = (requests: readonly string[] = []): boolean => requests.some(text => kGlueFreePattern.test(text));

const hasDrawnGeometry = (part: CadPart): boolean => part.sketch.entities.some(entity => !entity.construction);

const instanceKey = (partId: string, copyId?: string): string => `${partId}:${copyId ?? ''}`;

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (key, item) => {
    // Strip solver-derived cached geometry fields that may differ in precision or presence between saved JSON and solved output.
    if (key === 'usedPoints' || key === 'faceEdges') return undefined;
    if (typeof item === 'number') return Math.round(item * 1e3) / 1e3;
    return item;
  });

function pointToSegmentDist(p: CadPoint, a: CadPoint, b: CadPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function minDistanceToOutline(cutOutline: readonly CadPoint[], partOutline: readonly CadPoint[]): number {
  let minD = Infinity;
  for (const p of cutOutline) {
    for (let i = 0; i < partOutline.length; i++) {
      const d = pointToSegmentDist(p, partOutline[i]!, partOutline[(i + 1) % partOutline.length]!);
      if (d < minD) minD = d;
    }
  }
  return minD;
}

function minDistanceBetweenPolygons(a: readonly CadPoint[], b: readonly CadPoint[]): number {
  let minD = Infinity;
  for (const p of a) {
    for (let i = 0; i < b.length; i++) {
      const d = pointToSegmentDist(p, b[i]!, b[(i + 1) % b.length]!);
      if (d < minD) minD = d;
    }
  }
  for (const p of b) {
    for (let i = 0; i < a.length; i++) {
      const d = pointToSegmentDist(p, a[i]!, a[(i + 1) % a.length]!);
      if (d < minD) minD = d;
    }
  }
  return minD;
}

/** Works for BOTH through AND blind cuts: true if cut boundary touches or crosses the part outer boundary. */
export function breaksOuterEdge(cut: { outline: CadPoint[]; through: boolean }, outline: CadPoint[]): boolean {
  if (!cut.outline.length || !outline.length) return false;
  if (isEdgeNotch({ through: true, outline: cut.outline }, outline)) return true;
  return minDistanceToOutline(cut.outline, outline) <= CAD_GEOMETRY_TOLERANCE * 10;
}

function bbox2d(points: readonly CadPoint[]) {
  const xs = points.map(p => p.x);
  const ys = points.map(p => p.y);
  return {
    minX: Math.min(...xs),
    maxX: Math.max(...xs),
    minY: Math.min(...ys),
    maxY: Math.max(...ys),
  };
}

function whichEdgeBroken(cut: EvaluatedCadCut, outline: readonly CadPoint[]): string[] {
  const cb = bbox2d(cut.outline);
  const pb = bbox2d(outline);
  const eps = 0.05;
  const edges: string[] = [];
  if (cb.minX <= pb.minX + eps) edges.push('left (-u)');
  if (cb.maxX >= pb.maxX - eps) edges.push('right (+u)');
  if (cb.minY <= pb.minY + eps) edges.push('bottom (-v)');
  if (cb.maxY >= pb.maxY - eps) edges.push('top (+v)');
  return edges.length ? edges : ['outer boundary'];
}

interface WorldBox {
  at: [number, number, number];
  size: [number, number, number];
}

function worldBoxOf(shape: EvaluatedCadPart, placement: CadPlacement): WorldBox {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (const pt of shape.outline) {
    for (const z of [0, shape.thickness]) {
      const [wx, wy, wz] = placePoint(placement, [pt.x, pt.y, z]);
      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wz < minZ) minZ = wz;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
      if (wz > maxZ) maxZ = wz;
    }
  }
  return {
    at: [minX, minY, minZ],
    size: [maxX - minX, maxY - minY, maxZ - minZ],
  };
}

function boxesTouch(a: WorldBox, b: WorldBox, tol = 0.2): boolean {
  return [0, 1, 2].every(axis => a.at[axis]! <= b.at[axis]! + b.size[axis]! + tol && b.at[axis]! <= a.at[axis]! + a.size[axis]! + tol);
}

function toLocal(placement: CadPlacement, point: [number, number, number]): [number, number, number] {
  const [qx, qy, qz, qw] = placement.rotation;
  return rotateVector(
    [-qx!, -qy!, -qz!, qw!],
    [point[0] - placement.position[0], point[1] - placement.position[1], point[2] - placement.position[2]]
  );
}

/** True when body A genuinely penetrates into a real 2D sketch cut (pocket/through-slot) of body B. */
function seatsInSketchCut(shapeA: EvaluatedCadPart, placementA: CadPlacement, shapeB: EvaluatedCadPart, placementB: CadPlacement): boolean {
  const sketchCuts = (shapeB.cuts ?? []).filter(cut => !cut.id.startsWith('cut-parts:'));
  const n = shapeA.outline.length;
  if (!sketchCuts.length || !n) return false;

  const bottomVerts = shapeA.outline.map(p => toLocal(placementB, placePoint(placementA, [p.x, p.y, 0])));
  const topVerts = shapeA.outline.map(p => toLocal(placementB, placePoint(placementA, [p.x, p.y, shapeA.thickness])));
  const edges: Array<[[number, number, number], [number, number, number]]> = [];
  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    edges.push([bottomVerts[i]!, bottomVerts[next]!]);
    edges.push([topVerts[i]!, topVerts[next]!]);
    edges.push([bottomVerts[i]!, topVerts[i]!]);
  }

  for (const cut of sketchCuts) {
    if (!cut.outline.length) continue;
    const cutZMin = cut.through ? 0 : cut.side === 'underside' ? cut.from : shapeB.thickness - cut.to;
    const cutZMax = cut.through ? shapeB.thickness : cut.side === 'underside' ? cut.to : shapeB.thickness - cut.from;
    const depth = cutZMax - cutZMin;
    if (depth <= 1e-4) continue;
    // Require positive penetration inside the cut depth so a loose part resting on the outer surface does not pass.
    const margin = Math.min(0.1, depth * 0.25);
    const zLo = cutZMin + margin;
    const zHi = cutZMax - margin;
    const zMid = (cutZMin + cutZMax) / 2;

    const hits: CadPoint[] = [];
    for (const [a, b] of edges) {
      const az = a[2];
      const bz = b[2];
      if ((az <= zMid && bz >= zMid) || (bz <= zMid && az >= zMid)) {
        const dz = bz - az;
        if (Math.abs(dz) < 1e-9) {
          hits.push({ x: a[0], y: a[1] }, { x: b[0], y: b[1] }, { x: (a[0] + b[0]) / 2, y: (a[1] + b[1]) / 2 });
        } else {
          const t = (zMid - az) / dz;
          hits.push({ x: a[0] + t * (b[0] - a[0]), y: a[1] + t * (b[1] - a[1]) });
        }
      }
    }
    if (hits.length > 0) {
      for (const pt of hits) {
        if (pointInPolygon(pt, cut.outline)) return true;
      }
      // Also test the cross-section centroid and edge midpoints so exact 0-clearance fits hitting cut vertices still register.
      const cx = hits.reduce((sum, p) => sum + p.x, 0) / hits.length;
      const cy = hits.reduce((sum, p) => sum + p.y, 0) / hits.length;
      if (pointInPolygon({ x: cx, y: cy }, cut.outline)) return true;
      const limit = Math.min(hits.length, 24);
      for (let i = 0; i < limit; i++) {
        for (let j = i + 1; j < limit; j++) {
          const mid = { x: (hits[i]!.x + hits[j]!.x) / 2, y: (hits[i]!.y + hits[j]!.y) / 2 };
          if (pointInPolygon(mid, cut.outline)) return true;
        }
      }
    }

    // Fallback for thin parts fully seated inside [zLo, zHi] without crossing zMid.
    for (const verts of [bottomVerts, topVerts]) {
      for (let i = 0; i < n; i++) {
        const p = verts[i]!;
        const q = verts[(i + 1) % n]!;
        if (p[2] >= zLo && p[2] <= zHi && pointInPolygon({ x: p[0], y: p[1] }, cut.outline)) return true;
        const mz = (p[2] + q[2]) / 2;
        if (mz >= zLo && mz <= zHi && pointInPolygon({ x: (p[0] + q[0]) / 2, y: (p[1] + q[1]) / 2 }, cut.outline)) return true;
      }
    }
  }
  return false;
}

interface DiffScope {
  allInScope: boolean;
  touchedPartIds: Set<string>;
  touchedStepIds: Set<string>;
  touchedFolderKeys: Set<string>;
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

  const touchedPartIds = new Set<string>();
  const touchedStepIds = new Set<string>();
  const touchedFolderKeys = new Set<string>();

  for (const part of active.parts) {
    if (basePartJson.get(part.id) !== canonicalJson(part)) {
      touchedPartIds.add(part.id);
      touchedFolderKeys.add(cadFolderForPart(active, part.id)?.id ?? kRootFolderKey);
    }
  }
  for (const step of active.partCuts ?? []) {
    const refs = [...step.targets, ...step.tools];
    const refPartChanged = refs.some(ref => touchedPartIds.has(ref.split(':')[0]!));
    if (baseStepJson.get(step.id) !== canonicalJson(step) || refPartChanged) {
      touchedStepIds.add(step.id);
      const stepFolder = active.folders?.find(f => f.partCutIds?.includes(step.id))?.id;
      if (stepFolder) touchedFolderKeys.add(stepFolder);
      for (const ref of refs) {
        const owner = cadPartReferenceOwner(active, ref);
        if (owner) {
          touchedPartIds.add(owner.id);
          touchedFolderKeys.add(cadFolderForPart(active, owner.id)?.id ?? kRootFolderKey);
        }
      }
    }
  }
  return { allInScope: false, touchedPartIds, touchedStepIds, touchedFolderKeys };
}

function cutHandleForReach(id: string, physical: CadDocument): string {
  const byPart = /^cut-parts:[^:]+:([^:#]+)(?::([^#]+))?(#\d+)?$/.exec(id);
  if (!byPart) return id;
  const [, toolId, copyId, piece = ''] = byPart;
  const tool = physical.parts.find(candidate => candidate.id === toolId);
  const index = copyId === undefined ? -1 : (tool?.copies ?? []).findIndex(copy => copy.id === copyId);
  return `${tool ? (index >= 0 ? cadCopyName(tool, index) : tool.name) : 'a part that is gone'}${piece}`;
}

function hasBlindPinHoles(shape: EvaluatedCadPart): boolean {
  let count = 0;
  for (const cut of shape.cuts ?? []) {
    if (cut.through || !cut.outline.length) continue;
    const b = bbox2d(cut.outline);
    const w = b.maxX - b.minX;
    const h = b.maxY - b.minY;
    if (Math.max(w, h) <= kPinHoleMaxDim && Math.min(w, h) >= kPinHoleMinDim) {
      count++;
      if (count >= 2) return true;
    }
  }
  return false;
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
  const consumed = consumedTools(active);
  const scope = computeDiffScope(base, active);
  const glueFree = isGlueFreeRequest(requests);
  const partById = new Map(active.parts.map(p => [p.id, p]));
  const evalByPartId = new Map(parts.map(p => [p.partId, p]));
  const cutStepById = new Map((active.partCuts ?? []).map(step => [step.id, step]));
  const supports = cadDrawnOnSupports(active);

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

  // Build unique physical instances directly from active.parts so identically named parts across folders never collide.
  const bodyMetas: BodyMeta[] = [];
  for (const part of active.parts) {
    if (!isCadBody(active, part) || consumed.has(part.id)) continue;
    const evalPart = evalByPartId.get(part.id);
    if (!evalPart?.outline.length) continue;
    const folderKey = cadFolderForPart(active, part.id)?.id ?? kRootFolderKey;
    const touched = scope.allInScope || scope.touchedPartIds.has(part.id);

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

  // Track evaluated 2D cuts and preview-only solidCuts per PartCut step directly from evaluated parts.
  const evaluated2dCutsByStep = new Map<string, number>();
  const solidCutHitsByStep = new Map<string, Array<{ targetName: string; toolName: string }>>();

  for (const ep of parts) {
    const targetPart = partById.get(ep.partId);
    const allCuts: EvaluatedCadCut[] = [...(ep.cuts ?? []), ...Object.values(ep.copyCuts ?? {}).flat()];
    for (const cut of allCuts) {
      const m = /^cut-parts:([^:]+):/.exec(cut.id);
      if (!m) continue;
      evaluated2dCutsByStep.set(m[1]!, (evaluated2dCutsByStep.get(m[1]!) ?? 0) + 1);
    }
    for (const sc of ep.solidCuts ?? []) {
      const m = /^cut-parts:([^:]+):([^:#]+)/.exec(sc.id);
      if (!m) continue;
      const [, sId, toolPid] = m;
      const list = solidCutHitsByStep.get(sId!) ?? [];
      list.push({
        targetName: targetPart?.name ?? ep.name,
        toolName: partById.get(toolPid!)?.name ?? toolPid!,
      });
      solidCutHitsByStep.set(sId!, list);
    }
  }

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

  let hasOpenNotches = false;

  // 1. Inspect every evaluated 2D cut on every active body instance (including copyCuts).
  for (const meta of bodyMetas) {
    const { key, name, ownerPart, copyId, shape, touched } = meta;
    const cuts = shape.cuts ?? [];
    let blindOpenEdgeCount = 0;
    let nonRabbetJointCount = 0;

    for (const cut of cuts) {
      const match = /^cut-parts:([^:]+):([^:#]+)(?::([^#]+))?/.exec(cut.id);
      const stepId = match?.[1];
      const toolPartId = match?.[2];
      const toolCopyId = match?.[3];
      const step = stepId ? cutStepById.get(stepId) : undefined;
      const stepInScope = stepId ? scope.allInScope || scope.touchedStepIds.has(stepId) : touched;

      if (stepId && step && !step.suppressed && toolPartId) {
        for (const toolKey of keysForPartRef(toolPartId, toolCopyId)) connect(key, toolKey);
      }

      const style = step?.joint?.style;
      const isMortiseJoint = style === 'tabs' || style === 'tenon' || style === 'flush' || style === 'housed';
      // Housed joints intentionally cut a shallow full-span dado housing; only the deeper tenon mortise must stay enclosed.
      const housingDepth = typeof step?.joint?.housing === 'number' ? step.joint.housing : kJointHousing;
      const isHousedDado = style === 'housed' && !cut.through && cut.to <= housingDepth + 0.05;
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
        const message = `Joint (${style}) of ${toolName} into ${name} breaks out the ${edges.join('/')} edge of ${name}, creating an open edge notch instead of an enclosed mortise slot so ${toolName} can slide or fall out. Fix: inset ${toolName} by >= 1.5*board from the edge, extend ${name} by >= board past the slot, or use style: 'fingers' (count >= 3) at flush box corners.`;
        addWarning({ code: 'open-joint-notch', part: name, message });
        addBlock('open-joint-notch', message, name, 'enclosed mortise slot with solid outer wood cheeks');
      } else if (isMortiseJoint && !isHousedDado && !edgeBreak) {
        const cheek = minDistanceToOutline(cut.outline, shape.outline);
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

  // 2. Check PartCut steps for 0-cut no-ops and preview-only unmachined solidCuts.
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

    if (cutCount === 0 && solidHits.length === 0 && !step.joint && !step.consumeTools) {
      const hasDistinctPair = step.targets.some(t => step.tools.some(u => t.split(':')[0] !== u.split(':')[0]));
      if (hasDistinctPair) {
        const toolNames = step.tools.map(t => cadPartReferenceOwner(active, t)?.name ?? t).join(', ');
        const targetNames = step.targets.map(t => cadPartReferenceOwner(active, t)?.name ?? t).join(', ');
        const message = `Subtract [${toolNames}] from [${targetNames}] produced 0 openings because the parts do not overlap in 3D (touching faces or edges cuts nothing). Overlap the boards or use d.joint.`;
        addWarning({ code: 'noop-part-cut', part: targetNames, message });
        addBlock('noop-part-cut', message, targetNames, 'overlapping parts producing real cut openings');
      }
    }
  }

  // 3. Add non-partCut mechanical/face connections to the adjacency graph.
  //    NOTE: solidCuts are intentionally NOT added as valid CAM-machined joinery.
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
        const isFlush = Math.abs(ownerPart.drawnOn.offset) <= kFlushDrawOnTol;
        const hasTurn = Boolean(ownerPart.moved && 'turn' in ownerPart.moved && ownerPart.moved.turn);
        const isTiltedSeated = hasTurn && boxesTouch(box, hostMeta.box, 0.2);
        if (!glueFree && (isFlush || isTiltedSeated)) {
          connect(key, hostKey);
        } else if (glueFree && isTiltedSeated) {
          connect(key, hostKey);
        }
      }
    }
  }

  // Connect pin-supported shelves (e.g. cupboard() and pin-shelf bookcases) to their flanking pin-drilled side panels within the same folder.
  const byFolder = new Map<string, BodyMeta[]>();
  for (const meta of bodyMetas) {
    const list = byFolder.get(meta.folderKey);
    if (list) list.push(meta);
    else byFolder.set(meta.folderKey, [meta]);
  }

  for (const members of byFolder.values()) {
    if (members.length >= 3) {
      const pinSides = members.filter(m => hasBlindPinHoles(m.shape));
      if (pinSides.length >= 2) {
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
                Math.min(side.box.at[depthAxis] + side.box.size[depthAxis], shelfDepthMax) -
                Math.max(side.box.at[depthAxis], shelfDepthMin);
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
    }

    // Connect parts that physically seat inside a real 2D sketch pocket/through-slot on a neighbour in the same folder.
    for (let i = 0; i < members.length; i++) {
      const a = members[i]!;
      for (let j = 0; j < members.length; j++) {
        if (i === j) continue;
        const b = members[j]!;
        if (!boxesTouch(a.box, b.box, 0.1)) continue;
        if (seatsInSketchCut(a.shape, a.placement, b.shape, b.placement)) {
          connect(a.key, b.key);
        }
      }
    }
  }

  // 4. Per-folder connectivity: unjoined-part (including ground-level parts) & disconnected-assembly.
  for (const [folderKey, members] of byFolder) {
    if (members.length < 2) continue;
    if (!scope.allInScope && !scope.touchedFolderKeys.has(folderKey)) continue;

    const folderKeys = new Set(members.map(m => m.key));
    for (const member of members) {
      const neighborsInFolder = [...(adj.get(member.key) ?? [])].filter(n => folderKeys.has(n));
      if (neighborsInFolder.length === 0) {
        const message = `${member.name} has no real mechanical joint or housing connecting it to any neighbor. Join it with d.joint or overlapping d.subtract so it cannot shift or fall out.`;
        addWarning({ code: 'unjoined-part', part: member.name, message });
        addBlock('unjoined-part', message, member.name);
      }
    }

    const visited = new Set<string>();
    let components = 0;
    for (const member of members) {
      if (visited.has(member.key)) continue;
      components++;
      const queue = [member.key];
      visited.add(member.key);
      while (queue.length) {
        const cur = queue.shift()!;
        for (const nxt of adj.get(cur) ?? []) {
          if (folderKeys.has(nxt) && !visited.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }
    }
    if (components > 1) {
      const folderName = folderKey === kRootFolderKey ? 'Assembly' : (active.folders?.find(f => f.id === folderKey)?.name ?? 'Folder');
      const message = `${folderName} splits into ${components} mechanically disconnected subassemblies that are not joined together.`;
      addWarning({ code: 'disconnected-assembly', message });
      addBlock('disconnected-assembly', message, `${folderName} (${components} disconnected groups)`);
    }
  }

  // 5. Escalate critical report warnings (joint-unresolved, floating-part; and on complete stage: toolpath-missing + relieved corner-unreachable).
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
  const isTouchedToolpathMissing = (partName: string | undefined): boolean => {
    if (scope.allInScope) return true;
    if (!partName) return false;
    let matchedAnyByIndex = false;
    for (let i = 0; i < reportParts.length; i++) {
      const rp = reportParts[i]!;
      if (rp.name !== partName) continue;
      const docPart = docPartForReportIndex(i, rp.name);
      if (!docPart) continue;
      matchedAnyByIndex = true;
      if (!scope.touchedPartIds.has(docPart.id)) continue;
      const hasMissing = (rp.toolpaths?.warnings ?? []).some(msg => msg.includes('no tool fits')) || (rp.toolpaths?.uncut?.length ?? 0) > 0;
      if (hasMissing) return true;
    }
    return !matchedAnyByIndex && isPartTouched(partName);
  };
  const isTouchedFloating = (partName: string | undefined): boolean => {
    if (scope.allInScope) return true;
    if (!partName) return false;
    const touchedMatches = bodyMetas.filter(m => m.touched && m.name === partName);
    if (!touchedMatches.length) return false;
    return touchedMatches.some(m => !bodyMetas.some(other => other !== m && boxesTouch(m.box, other.box, 5)));
  };

  for (const w of report.warnings ?? []) {
    if (w.code === 'joint-unresolved') {
      if (!isPartTouched(w.part)) continue;
      addBlock('joint-unresolved', w.message, w.part ?? 'joint', 'resolved joint meeting its mortise face');
    } else if (w.code === 'floating-part') {
      if (!isTouchedFloating(w.part)) continue;
      addBlock('floating-part', w.message, w.part ?? 'floating part', 'all parts seated and joined');
    } else if (stage === 'complete' && w.code === 'toolpath-missing') {
      if (!isTouchedToolpathMissing(w.part)) continue;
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
          const matchedCut = (evalPart?.cuts ?? []).find(cut => cutHandleForReach(cut.id, active) === reach.ref);
          if (!matchedCut) continue;
          const stepMatch = /^cut-parts:([^:]+):/.exec(matchedCut.id);
          const step = stepMatch ? cutStepById.get(stepMatch[1]!) : undefined;
          if (
            Boolean(matchedCut.relief) ||
            Boolean(step && (step.cornerRelief !== undefined ? step.cornerRelief : ownerPart.cornerRelief))
          ) {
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
        addBlock('corner-unreachable', message, `${rp.name}:${reach.ref}`, 'dogbone-relieved corners reachable by planned cutter');
      }
    }
  }

  // 6. Non-blocking bit-downgrade notice when cutter < default 3.175mm without an explicit user bit request.
  const userRequestedBit = requestedCutter(requests);
  const cutterVar = (active.variables ?? []).find(v => /^cutter$/i.test(v.name));
  const declaredCutter = cutterVar ? Number.parseFloat(cutterVar.expression) : undefined;
  if (userRequestedBit === undefined) {
    if (bit !== undefined && bit < kDefaultCheckBit - 0.05) {
      addWarning({
        code: 'bit-downgrade',
        message: `Checked with ⌀${bit} mm bit even though no smaller bit was specified; camNC plans with ⌀${kDefaultCheckBit} mm (1/8") by default. Keep cutter = '3.175mm' and stock >= 4 mm unless a smaller bit is intended.`,
      });
    } else if (declaredCutter !== undefined && Number.isFinite(declaredCutter) && declaredCutter < kDefaultCheckBit - 0.05) {
      addWarning({
        code: 'bit-downgrade',
        message: `Design sets cutter = ${declaredCutter} mm; camNC plans with ⌀${kDefaultCheckBit} mm (1/8") by default. Keep cutter = '3.175mm' unless a smaller bit is intended.`,
      });
    }
  }

  return { warnings, blockingChecks, hasOpenNotches };
}

/**
 * Strips an untouched blank starter `Part 1` from a newly created document (mode === 'new') when at least
 * one other real part exists, and filters out its `empty-sketch` warning.
 */
export function stripUnusedStarterPart(
  baseDoc: CadDocument,
  candidateDoc: CadDocument,
  warnings?: readonly CadReportIssue[]
): { document: CadDocument; strippedPartName?: string; warnings?: CadReportIssue[] } {
  if (candidateDoc.parts.length <= 1) {
    return { document: candidateDoc, ...(warnings && { warnings: [...warnings] }) };
  }
  const starter =
    baseDoc.parts.length === 1 && baseDoc.parts[0]!.name === 'Part 1' && !hasDrawnGeometry(baseDoc.parts[0]!)
      ? baseDoc.parts[0]!
      : undefined;
  if (!starter) {
    return { document: candidateDoc, ...(warnings && { warnings: [...warnings] }) };
  }
  const candidateStarter = candidateDoc.parts.find(p => p.id === starter.id);
  if (
    !candidateStarter ||
    candidateStarter.name !== 'Part 1' ||
    hasDrawnGeometry(candidateStarter) ||
    (candidateStarter.features?.length ?? 0) > 0 ||
    (candidateStarter.copies?.length ?? 0) > 0 ||
    candidateStarter.addTo ||
    candidateStarter.sketchOf
  ) {
    return { document: candidateDoc, ...(warnings && { warnings: [...warnings] }) };
  }
  const referenced =
    candidateDoc.parts.some(
      p =>
        p.id !== starter.id &&
        (p.addTo === starter.id ||
          p.sketchOf === starter.id ||
          (p.drawnOn && 'partId' in p.drawnOn.on && p.drawnOn.on.partId === starter.id))
    ) ||
    (candidateDoc.partCuts ?? []).some(step => [...step.targets, ...step.tools].some(ref => ref.split(':')[0] === starter.id)) ||
    (candidateDoc.constructions ?? []).some(plan => plan.members.some(m => m.partId === starter.id)) ||
    (candidateDoc.folders ?? []).some(folder => folder.partIds.includes(starter.id));
  if (referenced) {
    return { document: candidateDoc, ...(warnings && { warnings: [...warnings] }) };
  }

  const nextDoc: CadDocument = {
    ...candidateDoc,
    parts: candidateDoc.parts.filter(p => p.id !== starter.id),
  };
  const nextWarnings = warnings?.filter(w => !(w.code === 'empty-sketch' && w.part === 'Part 1'));
  return {
    document: nextDoc,
    strippedPartName: 'Part 1',
    ...(nextWarnings && { warnings: nextWarnings }),
  };
}
