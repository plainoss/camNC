import { cadFaceFrame } from './drawnOn';
import { cadFaceSketches, faceIsUnderside } from './featureModel';
import { filletLineCorners } from './fillet';
import { placePoint, rotateVector, type Vec3 } from './placement';
import { pointEquivalence } from './pointEquivalence';
import { CAD_GEOMETRY_TOLERANCE } from './tolerances';
import type {
  CadArcEntity,
  CadDocument,
  CadPart,
  CadPoint,
  CadPointEntity,
  CadSketch,
  CadUsedCurveReference,
  CadUsedPointReference,
  EvaluatedCadCut,
} from './types';

export type Frame = { origin: Vec3; x: Vec3; y: Vec3; normal: Vec3 };
export type CornerInstance = { partId: string; copyId?: string };

export interface FilletArcInfo {
  featureId: string;
  arc: CadArcEntity;
  center: CadPointEntity;
  start: CadPointEntity;
  end: CadPointEntity;
}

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

export const kOnPlane = 1e-3;
const kTwoPi = Math.PI * 2;
const round3 = (value: number) => Math.round(value * 1000) / 1000 || 0;
const normAngle = (angle: number) => {
  const n = ((angle % kTwoPi) + kTwoPi) % kTwoPi;
  return Math.abs(n - kTwoPi) < 1e-6 ? 0 : n;
};
const roundAngle = (angle: number) => Math.round(normAngle(angle) * 1e6) / 1e6 || 0;
export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export const cornerKey = (x: number, y: number) => `${round3(x)},${round3(y)}`;
export const circleKey = (cx: number, cy: number, r: number) => `circle:${round3(cx)},${round3(cy)},${round3(r)}`;
export const arcKey = (cx: number, cy: number, r: number, startAngle: number, endAngle: number) =>
  `arc:${round3(cx)},${round3(cy)},${round3(r)},${roundAngle(startAngle)},${roundAngle(endAngle)}`;

/**
 * Where a local point on a part (or copy) is in the studio. Sketch axes come from the plane or face a part is drawn on
 * rather than its saved turn, which is kept to nine places: turned through that, a corner 600 mm out lands a micrometre
 * off, enough that an upright edge used from it isn't upright, and a sketch tied to both its ends can't be solved.
 */
export function localToWorld(document: CadDocument, part: CadPart, local: Vec3, copyId?: string): Vec3 | null {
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

export function localNormal(document: CadDocument, part: CadPart, copyId?: string): Vec3 | null {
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

export function cornerAt(document: CadDocument, part: CadPart, pointId: string, side: 'top' | 'bottom', copyId?: string): Vec3 | null {
  const point = part.sketch.entities.find((entity): entity is CadPointEntity => entity.type === 'point' && entity.id === pointId);
  return point ? localToWorld(document, part, [point.x, point.y, side === 'top' ? part.thickness : 0], copyId) : null;
}

/** A point of the studio seen on a sketch's plane, in that sketch's own mm. */
export const onPlane = (frame: Frame, at: Vec3) => {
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

export const sketchPointsMap = (sketch: CadSketch) =>
  new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(e => [e.id, e]));

export function filletedArcs(part: CadPart): FilletArcInfo[] {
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

export const regionCurveIds = (regionId: string): string[] => {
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

export function fitCirclePolygon(points: readonly CadPoint[]): { cx: number; cy: number; r: number } | null {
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

export function sketchForCut(part: CadPart, regionId: string): { sketch: CadSketch; underside: boolean } | null {
  if (regionId.startsWith(`${part.sketch.id}:region:`)) return { sketch: part.sketch, underside: false };
  for (const face of cadFaceSketches(part)) {
    if (regionId.startsWith(`${face.sketch.id}:region:`)) return { sketch: face.sketch, underside: faceIsUnderside(part, face.on) };
  }
  return null;
}

export const cutLevelSide = (cut: EvaluatedCadCut, level: 'from' | 'to'): 'top' | 'bottom' =>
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

export const cutLevelZ = (part: CadPart, cut: EvaluatedCadCut, level: 'from' | 'to'): number => {
  const depth = level === 'from' ? cut.from : cut.to;
  return cut.side === 'top' ? part.thickness - depth : depth;
};

export function regionCornerPoints(sketch: CadSketch, curveIds: readonly string[]): CadPointEntity[] {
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

export function projectArc2D(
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

export function curveRolePoint(sketch: CadSketch, entityId: string, role: 'center' | 'start' | 'end'): CadPointEntity | undefined {
  const curve = sketch.entities.find(e => e.id === entityId);
  if (!curve || (curve.type !== 'circle' && curve.type !== 'arc')) return undefined;
  const pid = role === 'center' ? curve.centerId : curve.type === 'arc' ? (role === 'start' ? curve.startId : curve.endId) : undefined;
  return pid ? sketch.entities.find((e): e is CadPointEntity => e.type === 'point' && e.id === pid) : undefined;
}
