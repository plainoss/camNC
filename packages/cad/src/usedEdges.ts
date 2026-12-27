import { applyPartCuts } from './cutParts';
import { cadFaceFrame, resolveDrawnPlacements } from './drawnOn';
import { applyExtrudeRemovals, isSpatialRemoval } from './extrudeRemoval';
import { isCadBody, resolveExtrudeSteps } from './extrudeSteps';
import { cadFaceSketches, faceIsUnderside } from './featureModel';
import { evaluateCadPartFamily, isCadPart } from './features';
import { filletLineCorners } from './fillet';
import { evaluateCadPart } from './geometry';
import { resolvePartPatterns } from './partPatterns';
import { placePoint, rotateVector, type Vec3 } from './placement';
import { pointEquivalence } from './pointEquivalence';
import { CAD_GEOMETRY_TOLERANCE } from './tolerances';
import type {
  CadArcEntity,
  CadDocument,
  CadEntity,
  CadPart,
  CadPoint,
  CadPointEntity,
  CadSketch,
  CadUsedCurveReference,
  CadUsedPointReference,
  EvaluatedCadCut,
  EvaluatedCadPart,
} from './types';

type Frame = { origin: Vec3; x: Vec3; y: Vec3; normal: Vec3 };
type CornerInstance = { partId: string; copyId?: string };

export type CadAnalyticCurve2D =
  | {
      kind: 'circle';
      cx: number;
      cy: number;
      r: number;
      onPlane: boolean;
      offPlane?: boolean;
      used: CadUsedCurveReference;
      centerUsed: CadUsedPointReference;
    }
  | {
      kind: 'arc';
      cx: number;
      cy: number;
      r: number;
      startAngle: number;
      endAngle: number;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      onPlane: boolean;
      offPlane?: boolean;
      used: CadUsedCurveReference;
      centerUsed: CadUsedPointReference;
      startUsed: CadUsedPointReference;
      endUsed: CadUsedPointReference;
    };

const kOnPlane = 1e-3;
const kTwoPi = Math.PI * 2;
const round3 = (value: number) => Math.round(value * 1000) / 1000 || 0;
const normAngle = (angle: number) => {
  const n = ((angle % kTwoPi) + kTwoPi) % kTwoPi;
  return Math.abs(n - kTwoPi) < 1e-6 ? 0 : n;
};
const roundAngle = (angle: number) => Math.round(normAngle(angle) * 1e6) / 1e6 || 0;
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export const cornerKey = (x: number, y: number) => `${round3(x)},${round3(y)}`;
export const circleKey = (cx: number, cy: number, r: number) => `circle:${round3(cx)},${round3(cy)},${round3(r)}`;
export const arcKey = (cx: number, cy: number, r: number, startAngle: number, endAngle: number) =>
  `arc:${round3(cx)},${round3(cy)},${round3(r)},${roundAngle(startAngle)},${roundAngle(endAngle)}`;

/**
 * Where a local point on a part (or copy) is in the studio. Sketch axes come from the plane or face a part is drawn on
 * rather than its saved turn, which is kept to nine places: turned through that, a corner 600 mm out lands a micrometre
 * off, enough that an upright edge used from it isn't upright, and a sketch tied to both its ends can't be solved.
 */
function localToWorld(document: CadDocument, part: CadPart, local: Vec3, copyId?: string): Vec3 | null {
  if (part.thin || (!part.drawnOn && !part.placement)) return null;
  if (copyId) {
    const copy = part.copies?.find(candidate => candidate.id === copyId);
    return copy?.placement ? placePoint(copy.placement, [copy.mirrored ? -local[0] : local[0], local[1], local[2]]) : null;
  }
  if ((!part.drawnOn && part.placement) || (part.moved && 'turn' in part.moved && part.moved.turn && part.placement)) {
    return placePoint(part.placement, local);
  }
  const frame = cadSketchFrame(document, part);
  if (!frame) return null;
  const inward = part.drawnOn?.inward ? -part.thickness : 0;
  const origin = part.placement?.position ?? frame.origin.map((value, axis) => value + frame.normal[axis]! * inward);
  return [0, 1, 2].map(
    axis => origin[axis]! + frame.x[axis]! * local[0] + frame.y[axis]! * local[1] + frame.normal[axis]! * local[2]
  ) as Vec3;
}

function localNormal(document: CadDocument, part: CadPart, copyId?: string): Vec3 | null {
  if (part.thin || (!part.drawnOn && !part.placement)) return null;
  if (copyId) {
    const copy = part.copies?.find(candidate => candidate.id === copyId);
    return copy?.placement ? rotateVector(copy.placement.rotation, [0, 0, 1]) : null;
  }
  if ((!part.drawnOn && part.placement) || (part.moved && 'turn' in part.moved && part.moved.turn && part.placement)) {
    return rotateVector(part.placement.rotation, [0, 0, 1]);
  }
  return cadSketchFrame(document, part)?.normal ?? null;
}

function cornerAt(document: CadDocument, part: CadPart, pointId: string, side: 'top' | 'bottom', copyId?: string): Vec3 | null {
  const point = part.sketch.entities.find((entity): entity is CadPointEntity => entity.type === 'point' && entity.id === pointId);
  return point ? localToWorld(document, part, [point.x, point.y, side === 'top' ? part.thickness : 0], copyId) : null;
}

/** A point of the studio seen on a sketch's plane, in that sketch's own mm. */
const onPlane = (frame: Frame, at: Vec3) => {
  const d = [0, 1, 2].map(axis => at[axis]! - frame.origin[axis]!);
  return {
    x: d[0]! * frame.x[0] + d[1]! * frame.x[1] + d[2]! * frame.x[2],
    y: d[0]! * frame.y[0] + d[1]! * frame.y[1] + d[2]! * frame.y[2],
    z: d[0]! * frame.normal[0] + d[1]! * frame.normal[1] + d[2]! * frame.normal[2],
  };
};

/** The plane a part's sketch lies on, in the studio. */
export function cadSketchFrame(document: CadDocument, part: CadPart): Frame | null {
  const frame = cadFaceFrame(document, part.drawnOn?.on ?? { plane: 'top' });
  if ('error' in frame) return null;
  const offset = part.drawnOn?.offset ?? 0;
  return { ...frame, origin: frame.origin.map((value, axis) => value + frame.normal[axis]! * offset) as Vec3 };
}

const resolveFeatureDocument = (document: CadDocument): CadDocument =>
  document.parts.some(part => part.remove && !isSpatialRemoval(part)) ? resolveExtrudeSteps(document) : document;

const partNeedsEvaluation = (document: CadDocument, part: CadPart): boolean =>
  Boolean(
    part.fillets?.length ||
      part.features?.length ||
      part.remove ||
      part.mirrorJoins?.length ||
      part.split ||
      part.revolve ||
      part.regions ||
      document.partCuts?.length ||
      document.parts.some(candidate => candidate.remove || (candidate.addTo && candidate.mergeAll)) ||
      part.sketch.entities.some(entity => (entity.type === 'circle' || entity.type === 'arc') && !entity.construction)
  );

function evaluateSourceParts(
  document: CadDocument,
  targetIds?: ReadonlySet<string>,
  preEvaluated?: readonly EvaluatedCadPart[]
): Map<string, EvaluatedCadPart> {
  if (preEvaluated) return new Map(preEvaluated.map(part => [part.partId, part]));
  const hasCrossPartOps = Boolean(
    document.partCuts?.length || document.parts.some(part => (part.remove && isSpatialRemoval(part)) || (part.addTo && part.mergeAll))
  );
  if (hasCrossPartOps) {
    const built: EvaluatedCadPart[] = [];
    for (const part of document.parts) {
      if (!isCadBody(document, part)) continue;
      // Shallow-clone filleted parts so in-place thickness edits never hit edgeFillets's part WeakMap.
      const result = evaluateCadPart(part.fillets?.length ? { ...part } : part);
      if (result.part) built.push(evaluateCadPartFamily(part, result.part).part);
    }
    return new Map(applyPartCuts(document, applyExtrudeRemovals(document, built).parts).parts.map(part => [part.partId, part]));
  }
  const map = new Map<string, EvaluatedCadPart>();
  for (const part of document.parts) {
    if ((targetIds && !targetIds.has(part.id)) || !isCadPart(part) || !partNeedsEvaluation(document, part)) continue;
    const result = evaluateCadPart(part.fillets?.length ? { ...part } : part);
    if (result.part) map.set(part.id, evaluateCadPartFamily(part, result.part).part);
  }
  return map;
}

function prepareSourceLookup(
  document: CadDocument,
  except?: string,
  sourcePart?: string | CornerInstance,
  preEvaluated?: readonly EvaluatedCadPart[]
) {
  const resolvedDoc = resolveFeatureDocument(document);
  const sourcePartId = typeof sourcePart === 'string' ? sourcePart : sourcePart?.partId;
  const candidateParts = resolvedDoc.parts.filter(
    part =>
      part.id !== except && (!sourcePartId || part.id === sourcePartId) && isCadPart(part) && !part.thin && (part.drawnOn || part.placement)
  );
  const needEvalIds = new Set(candidateParts.filter(part => partNeedsEvaluation(resolvedDoc, part)).map(part => part.id));
  const evaluatedMap = needEvalIds.size ? evaluateSourceParts(resolvedDoc, needEvalIds, preEvaluated) : new Map<string, EvaluatedCadPart>();
  return { resolvedDoc, candidateParts, evaluatedMap };
}

interface FilletArcInfo {
  featureId: string;
  arc: CadArcEntity;
  center: CadPointEntity;
  start: CadPointEntity;
  end: CadPointEntity;
}

function filletedArcs(part: CadPart): FilletArcInfo[] {
  if (!part.fillets?.some(fillet => !fillet.suppressed && fillet.corners.length)) return [];
  let sketch = part.sketch;
  const arcs: FilletArcInfo[] = [];
  for (const fillet of part.fillets) {
    if (fillet.suppressed) continue;
    let corners = fillet.corners.filter(id => sketch.entities.some(entity => entity.id === id));
    while (corners.length) {
      const result = filletLineCorners(sketch, { cornerPointIds: corners, radius: fillet.radius });
      if (result.ok) {
        sketch = result.sketch;
        const points = sketchPointsMap(sketch);
        for (let i = 0; i < result.arcIds.length; i++) {
          const cornerId = result.cornerPointIds[i]!;
          const arc = sketch.entities.find((e): e is CadArcEntity => e.type === 'arc' && e.id === result.arcIds[i]);
          const center = arc && points.get(arc.centerId),
            start = arc && points.get(arc.startId),
            end = arc && points.get(arc.endId);
          if (arc && center && start && end) arcs.push({ featureId: `fillet:${fillet.id}:${cornerId}`, arc, center, start, end });
        }
        break;
      }
      const equivalent = pointEquivalence(sketch.constraints);
      const refused = corners.filter(id => result.cornerPointIds.some(other => equivalent.equivalent(id, other)));
      corners = refused.length ? corners.filter(id => !refused.includes(id)) : [];
    }
  }
  return arcs;
}

const regionCurveIds = (regionId: string): string[] => {
  const idx = regionId.indexOf(':region:');
  return idx < 0
    ? []
    : regionId
        .slice(idx + 8)
        .replace(/#\d+$/, '')
        .split('|')
        .map(token => token.slice(0, token.lastIndexOf(':')))
        .filter(Boolean);
};

function fitCirclePolygon(points: readonly CadPoint[]): { cx: number; cy: number; r: number } | null {
  if (points.length < 24) return null;
  let cx = 0,
    cy = 0;
  for (const p of points) {
    cx += p.x;
    cy += p.y;
  }
  cx /= points.length;
  cy /= points.length;
  const radii = points.map(p => Math.hypot(p.x - cx, p.y - cy));
  const r = radii.reduce((sum, v) => sum + v, 0) / radii.length;
  if (!(r > CAD_GEOMETRY_TOLERANCE) || radii.some(v => Math.abs(v - r) > 1e-3)) return null;
  const chords = points.map((p, i) => Math.hypot(points[(i + 1) % points.length]!.x - p.x, points[(i + 1) % points.length]!.y - p.y));
  const avgChord = chords.reduce((sum, v) => sum + v, 0) / chords.length;
  return chords.some(v => Math.abs(v - avgChord) > Math.max(1e-2, avgChord * 0.05)) ? null : { cx, cy, r };
}

function sketchForCut(part: CadPart, regionId: string): { sketch: CadSketch; underside: boolean } | null {
  if (regionId.startsWith(`${part.sketch.id}:region:`)) return { sketch: part.sketch, underside: false };
  for (const face of cadFaceSketches(part)) {
    if (regionId.startsWith(`${face.sketch.id}:region:`)) return { sketch: face.sketch, underside: faceIsUnderside(part, face.on) };
  }
  return null;
}

const cutLevelSide = (cut: EvaluatedCadCut, level: 'from' | 'to'): 'top' | 'bottom' =>
  level === 'from'
    ? cut.side === 'top'
      ? 'top'
      : 'bottom'
    : cut.through
      ? cut.side === 'top'
        ? 'bottom'
        : 'top'
      : cut.side === 'top'
        ? 'top'
        : 'bottom';

const cutLevelZ = (part: CadPart, cut: EvaluatedCadCut, level: 'from' | 'to'): number => {
  const depth = level === 'from' ? cut.from : cut.to;
  return cut.side === 'top' ? part.thickness - depth : depth;
};

const sketchPointsMap = (sketch: CadSketch) =>
  new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(e => [e.id, e]));

function regionCornerPoints(sketch: CadSketch, curveIds: readonly string[]): CadPointEntity[] {
  const points = sketchPointsMap(sketch);
  const seen = new Set<string>();
  const result: CadPointEntity[] = [];
  const wanted = new Set(curveIds);
  for (const e of sketch.entities) {
    if (e.type === 'point' || e.construction || !wanted.has(e.id)) continue;
    if (e.type === 'line' || e.type === 'arc' || e.type === 'conic' || e.type === 'bezier' || e.type === 'spline') {
      for (const id of [e.startId, e.endId]) {
        const pt = !seen.has(id) ? points.get(id) : undefined;
        if (pt) {
          seen.add(id);
          result.push(pt);
        }
      }
    }
  }
  return result;
}

function projectArc2D(
  document: CadDocument,
  part: CadPart,
  frame: Frame,
  localCenter: CadPoint,
  radius: number,
  localStartAngle: number,
  localEndAngle: number,
  z: number,
  underside: boolean,
  copyId?: string
) {
  const worldCenter = localToWorld(document, part, [underside ? -localCenter.x : localCenter.x, localCenter.y, z], copyId);
  if (!worldCenter) return null;
  const sweepLocal = (((localEndAngle - localStartAngle) % kTwoPi) + kTwoPi) % kTwoPi || kTwoPi;
  const worldAt = (angle: number) => {
    const x = localCenter.x + radius * Math.cos(angle);
    return localToWorld(document, part, [underside ? -x : x, localCenter.y + radius * Math.sin(angle), z], copyId);
  };
  const wStart = worldAt(localStartAngle),
    wEnd = worldAt(localEndAngle),
    wMid = worldAt(localStartAngle + sweepLocal / 2);
  if (!wStart || !wEnd || !wMid) return null;
  const c2 = onPlane(frame, worldCenter),
    s2 = onPlane(frame, wStart),
    e2 = onPlane(frame, wEnd),
    m2 = onPlane(frame, wMid);
  const aS = Math.atan2(s2.y - c2.y, s2.x - c2.x),
    aE = Math.atan2(e2.y - c2.y, e2.x - c2.x),
    aM = Math.atan2(m2.y - c2.y, m2.x - c2.x);
  const ccw = (from: number, to: number) => (((to - from) % kTwoPi) + kTwoPi) % kTwoPi;
  const forward = ccw(aS, aM) <= ccw(aS, aE) + 1e-6;
  const startAngle = forward ? aS : aE;
  const startPt = forward ? s2 : e2,
    endPt = forward ? e2 : s2;
  return {
    cx: c2.x,
    cy: c2.y,
    r: radius,
    startAngle,
    endAngle: startAngle + ccw(startAngle, forward ? aE : aS),
    x1: startPt.x,
    y1: startPt.y,
    x2: endPt.x,
    y2: endPt.y,
    onPlane: Math.abs(c2.z) < kOnPlane,
    flipped: !forward,
  };
}

function findCutForFeature(document: CadDocument, part: CadPart, featureId: string, copyId?: string, evaluated?: EvaluatedCadPart) {
  const tokens = featureId.split(':');
  let islandIdx: number | undefined;
  let levelIdx = tokens.length - 1;
  if (tokens.length >= 5 && tokens.at(-2) === 'island') {
    islandIdx = Number(tokens.at(-1));
    levelIdx = tokens.length - 3;
  }
  const level = tokens[levelIdx] as 'from' | 'to';
  const cutId = tokens.slice(1, levelIdx).join(':');
  const ev = evaluated ?? evaluateSourceParts(document, new Set([part.id])).get(part.id);
  const cuts = copyId && ev?.copyCuts?.[copyId] ? ev.copyCuts[copyId]! : (ev?.cuts ?? []);
  const cut = cuts.find(c => c.id === cutId);
  return cut ? { cut, z: cutLevelZ(part, cut, level), islandIdx } : null;
}

function curveRolePoint(sketch: CadSketch, entityId: string, role: 'center' | 'start' | 'end'): CadPointEntity | undefined {
  const curve = sketch.entities.find(e => e.id === entityId);
  if (!curve || (curve.type !== 'circle' && curve.type !== 'arc')) return undefined;
  const pid = role === 'center' ? curve.centerId : curve.type === 'arc' ? (role === 'start' ? curve.startId : curve.endId) : undefined;
  return pid ? sketch.entities.find((e): e is CadPointEntity => e.type === 'point' && e.id === pid) : undefined;
}

function resolveAnalyticSpec(
  kind: 'circle' | 'arc',
  document: CadDocument,
  part: CadPart,
  used: CadUsedCurveReference,
  evaluated?: EvaluatedCadPart
) {
  let sketch = part.sketch,
    z = used.side === 'top' ? part.thickness : 0,
    underside = false;
  if (kind === 'arc' && used.featureId?.startsWith('fillet:')) {
    const hit = filletedArcs(part).find(item => item.featureId === used.featureId);
    return hit
      ? {
          localCenter: { x: hit.center.x, y: hit.center.y },
          radius: hit.arc.radius,
          startAngle: hit.arc.startAngle,
          endAngle: hit.arc.endAngle,
          z,
          underside,
        }
      : null;
  }
  if (used.featureId?.startsWith('cut:')) {
    const found = findCutForFeature(document, part, used.featureId, used.copyId, evaluated);
    if (!found) return null;
    z = found.z;
    const entry = sketchForCut(part, found.cut.regionId);
    if (!entry || !used.entityId) {
      if (kind === 'circle') {
        const fitted = fitCirclePolygon(found.cut.outline);
        return fitted
          ? { localCenter: { x: fitted.cx, y: fitted.cy }, radius: fitted.r, startAngle: 0, endAngle: 0, z, underside: false }
          : null;
      }
      return null;
    }
    sketch = entry.sketch;
    underside = entry.underside;
  }
  if (!used.entityId) return null;
  const curve = sketch.entities.find(e => e.id === used.entityId);
  if (!curve || curve.type !== kind) return null;
  const center = sketch.entities.find((e): e is CadPointEntity => e.type === 'point' && e.id === curve.centerId);
  if (!center) return null;
  return {
    localCenter: { x: center.x, y: center.y },
    radius: curve.radius,
    startAngle: curve.type === 'arc' ? curve.startAngle : 0,
    endAngle: curve.type === 'arc' ? curve.endAngle : 0,
    z,
    underside,
  };
}

function resolveEvaluatedPointWorld(
  document: CadDocument,
  part: CadPart,
  used: CadUsedPointReference,
  evaluated?: EvaluatedCadPart
): Vec3 | null {
  if (used.pointId && !used.featureId && !used.entityId) return cornerAt(document, part, used.pointId, used.side, used.copyId);
  const zSide = used.side === 'top' ? part.thickness : 0;
  if (used.featureId?.startsWith('fillet:')) {
    const hit = filletedArcs(part).find(item => item.featureId === used.featureId);
    const pt = hit && (used.role === 'center' ? hit.center : used.role === 'end' ? hit.end : hit.start);
    return pt ? localToWorld(document, part, [pt.x, pt.y, zSide], used.copyId) : null;
  }
  if (used.featureId?.startsWith('cut:')) {
    const found = findCutForFeature(document, part, used.featureId, used.copyId, evaluated);
    if (!found) return null;
    const entry = sketchForCut(part, found.cut.regionId);
    if (entry && used.entityId) {
      const pt = used.role
        ? curveRolePoint(entry.sketch, used.entityId, used.role)
        : entry.sketch.entities.find((e): e is CadPointEntity => e.type === 'point' && e.id === used.entityId);
      return pt ? localToWorld(document, part, [entry.underside ? -pt.x : pt.x, pt.y, found.z], used.copyId) : null;
    }
    if (used.role === 'center') {
      const fitted = fitCirclePolygon(found.cut.outline);
      return fitted ? localToWorld(document, part, [fitted.cx, fitted.cy, found.z], used.copyId) : null;
    }
    const poly = found.islandIdx !== undefined ? found.cut.islands[found.islandIdx] : found.cut.outline;
    const pt = used.vertexIndex !== undefined ? poly?.[used.vertexIndex] : undefined;
    return pt ? localToWorld(document, part, [pt.x, pt.y, found.z], used.copyId) : null;
  }
  if (used.featureId?.startsWith('loop:')) {
    const ev = evaluated ?? evaluateSourceParts(document, new Set([part.id])).get(part.id);
    const loops = used.copyId && ev?.copyProfiles?.[used.copyId] ? ev.copyProfiles[used.copyId]!.loops : ev?.loops;
    const pt = used.vertexIndex !== undefined ? loops?.find(l => l.id === used.featureId!.slice(5))?.points[used.vertexIndex] : undefined;
    return pt ? localToWorld(document, part, [pt.x, pt.y, zSide], used.copyId) : null;
  }
  if (used.entityId && used.role) {
    const pt = curveRolePoint(part.sketch, used.entityId, used.role);
    return pt ? localToWorld(document, part, [pt.x, pt.y, zSide], used.copyId) : null;
  }
  return used.pointId ? cornerAt(document, part, used.pointId, used.side, used.copyId) : null;
}

function visitPartCornerSources(
  resolvedDoc: CadDocument,
  candidateParts: readonly CadPart[],
  evaluatedMap: ReadonlyMap<string, EvaluatedCadPart>,
  sourcePart: string | CornerInstance | undefined,
  visit: (part: CadPart, copyId: string | undefined, local: Vec3, ref: CadUsedPointReference) => void
) {
  for (const part of candidateParts) {
    const copyIds = typeof sourcePart === 'object' ? [sourcePart.copyId] : [undefined, ...(part.copies ?? []).map(copy => copy.id)];
    const evaluated = evaluatedMap.get(part.id);
    const fillets = filletedArcs(part);

    // 1) Authored sketch points always take precedence at their coordinates.
    for (const entity of part.sketch.entities) {
      if (entity.type !== 'point' || entity.construction) continue;
      for (const copyId of copyIds)
        for (const side of ['top', 'bottom'] as const)
          visit(part, copyId, [entity.x, entity.y, side === 'top' ? part.thickness : 0], {
            partId: part.id,
            pointId: entity.id,
            side,
            ...(copyId && { copyId }),
          });
    }

    for (const copyId of copyIds) {
      // 2) Fillet tangent endpoints from part.fillets.
      for (const info of fillets)
        for (const side of ['top', 'bottom'] as const)
          for (const [role, pt] of [
            ['start', info.start],
            ['end', info.end],
          ] as const)
            visit(part, copyId, [pt.x, pt.y, side === 'top' ? part.thickness : 0], {
              partId: part.id,
              ...(copyId && { copyId }),
              side,
              featureId: info.featureId,
              role,
            });

      if (!evaluated) continue;
      const cuts = copyId && evaluated.copyCuts?.[copyId] ? evaluated.copyCuts[copyId]! : (evaluated.cuts ?? []);
      // 3) Evaluated cut-generated vertices (face-sketch pockets, Holes, Remove steps, partCuts, joints).
      for (const cut of cuts) {
        const entry = sketchForCut(part, cut.regionId);
        if (entry) {
          const corners = regionCornerPoints(entry.sketch, regionCurveIds(cut.regionId));
          for (const level of ['from', 'to'] as const) {
            const z = cutLevelZ(part, cut, level),
              side = cutLevelSide(cut, level),
              featureId = `cut:${cut.id}:${level}`;
            for (const pt of corners)
              visit(part, copyId, [entry.underside ? -pt.x : pt.x, pt.y, z], {
                partId: part.id,
                ...(copyId && { copyId }),
                side,
                featureId,
                entityId: pt.id,
              });
          }
        } else if (!fitCirclePolygon(cut.outline)) {
          for (const level of ['from', 'to'] as const) {
            const z = cutLevelZ(part, cut, level),
              side = cutLevelSide(cut, level);
            cut.outline.forEach((pt, i) =>
              visit(part, copyId, [pt.x, pt.y, z], {
                partId: part.id,
                ...(copyId && { copyId }),
                side,
                featureId: `cut:${cut.id}:${level}`,
                vertexIndex: i,
              })
            );
            cut.islands.forEach((island, islandIdx) => {
              if (!fitCirclePolygon(island))
                island.forEach((pt, i) =>
                  visit(part, copyId, [pt.x, pt.y, z], {
                    partId: part.id,
                    ...(copyId && { copyId }),
                    side,
                    featureId: `cut:${cut.id}:${level}:island:${islandIdx}`,
                    vertexIndex: i,
                  })
                );
            });
          }
        }
      }

      // 4) Evaluated loops modified by union/intersect/mirrorJoins/split.
      if (
        part.mirrorJoins?.length ||
        part.split ||
        resolvedDoc.partCuts?.some(c => c.operation === 'union' || c.operation === 'intersect')
      ) {
        const loops = copyId && evaluated.copyProfiles?.[copyId] ? evaluated.copyProfiles[copyId]!.loops : evaluated.loops;
        for (const loop of loops) {
          if (
            fitCirclePolygon(loop.points) ||
            (loop.entityIds.length === 1 && part.sketch.entities.find(entity => entity.id === loop.entityIds[0])?.type === 'circle')
          )
            continue;
          loop.points.forEach((pt, i) => {
            for (const side of ['top', 'bottom'] as const)
              visit(part, copyId, [pt.x, pt.y, side === 'top' ? part.thickness : 0], {
                partId: part.id,
                ...(copyId && { copyId }),
                side,
                featureId: `loop:${loop.id}`,
                vertexIndex: i,
              });
          });
        }
      }
    }
  }
}

/**
 * The corners of the other parts, as a sketch on `frame` sees them, so an edge used from the view can be tied to the
 * corners it runs between. Keys are positions rounded to a thousandth of a mm.
 */
export function cadCornerSources(
  document: CadDocument,
  frame: Frame,
  except?: string,
  sourcePart?: string | CornerInstance,
  preEvaluated?: readonly EvaluatedCadPart[]
): Map<string, CadUsedPointReference> {
  const sources = new Map<string, CadUsedPointReference>();
  const { resolvedDoc, candidateParts, evaluatedMap } = prepareSourceLookup(document, except, sourcePart, preEvaluated);
  visitPartCornerSources(resolvedDoc, candidateParts, evaluatedMap, sourcePart, (part, copyId, local, ref) => {
    const at = localToWorld(resolvedDoc, part, local, copyId);
    if (!at) return;
    const { x, y } = onPlane(frame, at);
    const key = cornerKey(x, y);
    if (!sources.has(key)) sources.set(key, ref);
  });
  return sources;
}

/** Match an exact 3D world vertex on a physical part/copy, keeping vertical endpoints distinct across Z. */
export function cadEndpointSourceAtWorld(
  document: CadDocument,
  owner: CornerInstance,
  worldPos: Vec3,
  preEvaluated?: readonly EvaluatedCadPart[]
): CadUsedPointReference | undefined {
  const { resolvedDoc, candidateParts, evaluatedMap } = prepareSourceLookup(document, undefined, owner, preEvaluated);
  let best: { ref: CadUsedPointReference; dist: number } | undefined;
  visitPartCornerSources(resolvedDoc, candidateParts, evaluatedMap, owner, (part, copyId, local, ref) => {
    if (best && best.dist < 1e-3) return;
    const at = localToWorld(resolvedDoc, part, local, copyId);
    if (!at) return;
    const dist = Math.hypot(at[0] - worldPos[0], at[1] - worldPos[1], at[2] - worldPos[2]);
    if (dist < 1e-2 && (!best || dist < best.dist)) best = { ref, dist };
  });
  return best?.ref;
}

/**
 * Analytic circles and circular arcs of the other parts (profiles, holes, fillets, circular cuts) as seen on `frame`,
 * keyed by `circleKey` / `arcKey`. Only parts whose normal is parallel to `frame.normal` project as analytic circles/arcs.
 */
export function cadCurveSources(
  document: CadDocument,
  frame: Frame,
  except?: string,
  sourcePart?: string | CornerInstance,
  preEvaluated?: readonly EvaluatedCadPart[]
): Map<string, CadAnalyticCurve2D> {
  const curves = new Map<string, CadAnalyticCurve2D>();
  const { resolvedDoc, candidateParts, evaluatedMap } = prepareSourceLookup(document, except, sourcePart, preEvaluated);
  const register = (key: string, entry: CadAnalyticCurve2D) => {
    const existing = curves.get(key);
    if (!existing) return curves.set(key, { ...entry, ...(!entry.onPlane && { offPlane: true }) });
    const offPlane = Boolean(existing.offPlane || !existing.onPlane || !entry.onPlane);
    if (existing.onPlane && !entry.onPlane) {
      if (offPlane && !existing.offPlane) curves.set(key, { ...existing, offPlane: true });
      return;
    }
    curves.set(key, { ...entry, ...(offPlane && { offPlane: true }) });
  };

  for (const part of candidateParts) {
    const copyIds = typeof sourcePart === 'object' ? [sourcePart.copyId] : [undefined, ...(part.copies ?? []).map(copy => copy.id)];
    const evaluated = evaluatedMap.get(part.id);
    if (!evaluated) continue;
    const fillets = filletedArcs(part);
    const basePoints = sketchPointsMap(part.sketch);

    for (const copyId of copyIds) {
      const normal = localNormal(resolvedDoc, part, copyId);
      if (!normal || Math.abs(dot(normal, frame.normal)) < 1 - 1e-4) continue;
      const loops = copyId && evaluated.copyProfiles?.[copyId] ? evaluated.copyProfiles[copyId]!.loops : evaluated.loops;
      const activeIds = new Set(loops.flatMap(loop => loop.entityIds));
      const cuts = copyId && evaluated.copyCuts?.[copyId] ? evaluated.copyCuts[copyId]! : (evaluated.cuts ?? []);

      const emitCircle = (cx: number, cy: number, r: number, z: number, used: CadUsedCurveReference) => {
        const at = localToWorld(resolvedDoc, part, [cx, cy, z], copyId);
        if (!at) return;
        const c2 = onPlane(frame, at);
        register(circleKey(c2.x, c2.y, r), {
          kind: 'circle',
          cx: c2.x,
          cy: c2.y,
          r,
          onPlane: Math.abs(c2.z) < kOnPlane,
          used,
          centerUsed: { ...used, role: 'center' },
        });
      };
      const emitArc = (c: CadPoint, r: number, start: number, end: number, z: number, underside: boolean, used: CadUsedCurveReference) => {
        const proj = projectArc2D(resolvedDoc, part, frame, c, r, start, end, z, underside, copyId);
        if (!proj) return;
        register(arcKey(proj.cx, proj.cy, proj.r, proj.startAngle, proj.endAngle), {
          kind: 'arc',
          cx: proj.cx,
          cy: proj.cy,
          r: proj.r,
          startAngle: proj.startAngle,
          endAngle: proj.endAngle,
          x1: proj.x1,
          y1: proj.y1,
          x2: proj.x2,
          y2: proj.y2,
          onPlane: proj.onPlane,
          used,
          centerUsed: { ...used, role: 'center' },
          startUsed: { ...used, role: proj.flipped ? 'end' : 'start' },
          endUsed: { ...used, role: proj.flipped ? 'start' : 'end' },
        });
      };

      for (const entity of part.sketch.entities) {
        if (entity.construction || !activeIds.has(entity.id)) continue;
        const center = entity.type === 'circle' || entity.type === 'arc' ? basePoints.get(entity.centerId) : undefined;
        if (!center) continue;
        for (const side of ['top', 'bottom'] as const) {
          const z = side === 'top' ? part.thickness : 0;
          const used = { partId: part.id, ...(copyId && { copyId }), side, entityId: entity.id };
          if (entity.type === 'circle') emitCircle(center.x, center.y, entity.radius, z, used);
          else if (entity.type === 'arc') emitArc(center, entity.radius, entity.startAngle, entity.endAngle, z, false, used);
        }
      }
      for (const info of fillets)
        for (const side of ['top', 'bottom'] as const)
          emitArc(info.center, info.arc.radius, info.arc.startAngle, info.arc.endAngle, side === 'top' ? part.thickness : 0, false, {
            partId: part.id,
            ...(copyId && { copyId }),
            side,
            featureId: info.featureId,
          });

      for (const cut of cuts) {
        const entry = sketchForCut(part, cut.regionId);
        if (entry) {
          const wanted = new Set(regionCurveIds(cut.regionId));
          const pts = sketchPointsMap(entry.sketch);
          for (const entity of entry.sketch.entities) {
            if (entity.construction || !wanted.has(entity.id)) continue;
            const center = entity.type === 'circle' || entity.type === 'arc' ? pts.get(entity.centerId) : undefined;
            if (!center) continue;
            for (const level of ['from', 'to'] as const) {
              const z = cutLevelZ(part, cut, level),
                used = {
                  partId: part.id,
                  ...(copyId && { copyId }),
                  side: cutLevelSide(cut, level),
                  featureId: `cut:${cut.id}:${level}`,
                  entityId: entity.id,
                };
              if (entity.type === 'circle') emitCircle(entry.underside ? -center.x : center.x, center.y, entity.radius, z, used);
              else if (entity.type === 'arc') emitArc(center, entity.radius, entity.startAngle, entity.endAngle, z, entry.underside, used);
            }
          }
        } else {
          const fitted = fitCirclePolygon(cut.outline);
          if (fitted)
            for (const level of ['from', 'to'] as const)
              emitCircle(fitted.cx, fitted.cy, fitted.r, cutLevelZ(part, cut, level), {
                partId: part.id,
                ...(copyId && { copyId }),
                side: cutLevelSide(cut, level),
                featureId: `cut:${cut.id}:${level}`,
              });
        }
      }
    }
  }
  return curves;
}

const usedRefHasCopyId = (ref: CadUsedPointReference): boolean =>
  Boolean(ref.copyId || (ref.pierce && (usedRefHasCopyId(ref.pierce.a) || usedRefHasCopyId(ref.pierce.b))));
const usedRefNeedsEval = (ref: CadUsedPointReference): boolean =>
  Boolean(ref.featureId || ref.entityId || (ref.pierce && (usedRefNeedsEval(ref.pierce.a) || usedRefNeedsEval(ref.pierce.b))));
const usedRefPartIds = (ref: CadUsedPointReference): string[] =>
  ref.pierce ? [ref.partId, ...usedRefPartIds(ref.pierce.a), ...usedRefPartIds(ref.pierce.b)] : [ref.partId];

/**
 * A part's sketch with its used points, circles, and arcs where the references they came from are now, so geometry
 * used from another part follows it. A source that's gone leaves the geometry where it was, still fixed.
 */
export function withUsedPoints(document: CadDocument, part: CadPart): CadSketch {
  if (!part.sketch.entities.some(entity => 'used' in entity && !!entity.used)) return part.sketch;
  // Copy placements may still be from before this solver pass; regenerate them before reading a bound vertex or curve.
  if (
    part.sketch.entities.some(
      entity => 'used' in entity && entity.used && (entity.type === 'point' ? usedRefHasCopyId(entity.used) : Boolean(entity.used.copyId))
    )
  )
    document = resolvePartPatterns(resolveDrawnPlacements(document).document);
  const frame = cadSketchFrame(document, part);
  if (!frame) return part.sketch;

  const needsEval = part.sketch.entities.some(
    entity =>
      'used' in entity &&
      entity.used &&
      (entity.type === 'circle' || entity.type === 'arc' || (entity.type === 'point' && usedRefNeedsEval(entity.used)))
  );
  const resolvedDoc = needsEval ? resolveFeatureDocument(document) : document;
  const evaluatedMap = needsEval
    ? evaluateSourceParts(
        resolvedDoc,
        new Set(
          part.sketch.entities.flatMap(entity =>
            'used' in entity && entity.used ? (entity.type === 'point' ? usedRefPartIds(entity.used) : [entity.used.partId]) : []
          )
        )
      )
    : new Map<string, EvaluatedCadPart>();

  let changed = false;
  const entities = part.sketch.entities.map((entity): CadEntity => {
    if (entity.type === 'point' && entity.used) {
      if (entity.used.pierce) {
        const { a, b } = entity.used.pierce;
        const sourceA = resolvedDoc.parts.find(candidate => candidate.id === a.partId);
        const sourceB = resolvedDoc.parts.find(candidate => candidate.id === b.partId);
        const worldA = sourceA && resolveEvaluatedPointWorld(resolvedDoc, sourceA, a, evaluatedMap.get(sourceA.id));
        const worldB = sourceB && resolveEvaluatedPointWorld(resolvedDoc, sourceB, b, evaluatedMap.get(sourceB.id));
        if (!worldA || !worldB) return entity;
        const pA = onPlane(frame, worldA),
          pB = onPlane(frame, worldB);
        if (
          Math.abs(pA.z - pB.z) <= kOnPlane ||
          !(pA.z * pB.z <= kOnPlane * kOnPlane || Math.abs(pA.z) <= kOnPlane || Math.abs(pB.z) <= kOnPlane)
        )
          return entity;
        const t = Math.max(0, Math.min(1, -pA.z / (pB.z - pA.z)));
        const x = pA.x + t * (pB.x - pA.x);
        const y = pA.y + t * (pB.y - pA.y);
        if (Math.abs(x - entity.x) < 1e-9 && Math.abs(y - entity.y) < 1e-9) return entity;
        changed = true;
        return { ...entity, x, y };
      }
      const source = resolvedDoc.parts.find(candidate => candidate.id === entity.used!.partId);
      const at = source && resolveEvaluatedPointWorld(resolvedDoc, source, entity.used, evaluatedMap.get(source.id));
      if (!at) return entity;
      const { x, y } = onPlane(frame, at);
      if (Math.abs(x - entity.x) < 1e-9 && Math.abs(y - entity.y) < 1e-9) return entity;
      changed = true;
      return { ...entity, x, y };
    }
    if ((entity.type === 'circle' || entity.type === 'arc') && entity.used) {
      const source = resolvedDoc.parts.find(candidate => candidate.id === entity.used!.partId);
      const normal = source && localNormal(resolvedDoc, source, entity.used.copyId);
      if (!source || !normal || Math.abs(dot(normal, frame.normal)) < 1 - 1e-4) return entity;
      const spec = resolveAnalyticSpec(entity.type, resolvedDoc, source, entity.used, evaluatedMap.get(source.id));
      if (!spec || !(spec.radius > CAD_GEOMETRY_TOLERANCE)) return entity;
      if (entity.type === 'circle') {
        if (Math.abs(spec.radius - entity.radius) < 1e-9) return entity;
        changed = true;
        return { ...entity, radius: spec.radius };
      }
      const proj = projectArc2D(
        resolvedDoc,
        source,
        frame,
        spec.localCenter,
        spec.radius,
        spec.startAngle,
        spec.endAngle,
        spec.z,
        spec.underside,
        entity.used.copyId
      );
      if (!proj) return entity;
      if (
        Math.abs(proj.r - entity.radius) < 1e-9 &&
        Math.abs(proj.startAngle - entity.startAngle) < 1e-9 &&
        Math.abs(proj.endAngle - entity.endAngle) < 1e-9
      )
        return entity;
      changed = true;
      return { ...entity, radius: proj.r, startAngle: proj.startAngle, endAngle: proj.endAngle };
    }
    return entity;
  });
  return changed ? { ...part.sketch, entities } : part.sketch;
}
