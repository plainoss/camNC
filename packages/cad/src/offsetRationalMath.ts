import { curveContacts } from './curveContacts';
import {
  fitSplineData,
  isNurbsCurve,
  rationalCurveData,
  rationalCurveTangent,
  tessellateCurve,
  tessellateRationalCurve,
  type RationalCurveData,
} from './curves';
import { entityPointIds } from './document';
import { CAD_CHORD_TOLERANCE, CAD_GEOMETRY_TOLERANCE, polygonArea, segmentsMeet } from './geometry';
import type { OffsetSupport } from './offsetGeometry';
import type { CadBezierEntity, CadConicEntity, CadEllipseEntity, CadEntity, CadPoint, CadSplineEntity } from './types';

export type RationalSourceCurve = CadEllipseEntity | CadConicEntity | CadBezierEntity | CadSplineEntity;

export interface RationalOffsetSupport {
  kind: 'rational';
  curve: Exclude<RationalSourceCurve, CadEllipseEntity> | CadEllipseEntity;
  side: 1 | -1;
  value: number;
  data: RationalCurveData;
  p0: CadPoint;
  p1: CadPoint;
  t0: CadPoint;
  t1: CadPoint;
  evaluate: (u: number) => CadPoint;
  tangent: (u: number) => CadPoint;
  derivative: (u: number) => CadPoint;
}

export type AnyOffsetSupport = OffsetSupport | RationalOffsetSupport;

export interface JoinCandidate {
  point: CadPoint;
  uPrev: number;
  uNext: number;
}

const tolerance = CAD_GEOMETRY_TOLERANCE;
export const rationalOffsetTolerance = tolerance;
export const distance = (a: CadPoint, b: CadPoint) => Math.hypot(a.x - b.x, a.y - b.y);
export const cross = (a: CadPoint, b: CadPoint) => a.x * b.y - a.y * b.x;
export const dot = (a: CadPoint, b: CadPoint) => a.x * b.x + a.y * b.y;
export const minus = (a: CadPoint, b: CadPoint): CadPoint => ({ x: a.x - b.x, y: a.y - b.y });
const finitePoint = (p: CadPoint | undefined): p is CadPoint => !!p && Number.isFinite(p.x) && Number.isFinite(p.y);

export const isRationalSource = (entity: CadEntity): entity is RationalSourceCurve => isNurbsCurve(entity);
export const isClosedOffsetCurve = (entity: CadEntity): boolean =>
  entity.type === 'circle' || entity.type === 'ellipse' || (entity.type === 'spline' && !!entity.closed);

export function rationalDefaultSampleCount(curve: RationalSourceCurve): number {
  if (curve.type === 'ellipse') return 48;
  if (curve.type === 'conic') return 32;
  if (curve.type === 'bezier') return Math.min(64, Math.max(24, (curve.controlPointIds.length - 1) * 8));
  return curve.closed
    ? Math.min(64, Math.max(32, curve.fitPointIds.length * 4))
    : Math.min(64, Math.max(24, (curve.fitPointIds.length - 1) * 6));
}

type Homogeneous = [number, number, number];

function spanAt(knots: number[], degree: number, count: number, u: number): number {
  if (u >= knots[count]!) return count - 1;
  let lo = degree,
    hi = count;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (u < knots[mid]!) hi = mid;
    else lo = mid;
  }
  return lo;
}

function deBoor(poles: Homogeneous[], knots: number[], degree: number, u: number): Homogeneous {
  const k = spanAt(knots, degree, poles.length, u);
  const d = Array.from({ length: degree + 1 }, (_, j) => [...poles[k - degree + j]!] as Homogeneous);
  for (let r = 1; r <= degree; r++)
    for (let j = degree; j >= r; j--) {
      const i = k - degree + j,
        denominator = knots[i + degree - r + 1]! - knots[i]!;
      const alpha = denominator ? (u - knots[i]!) / denominator : 0;
      for (let c = 0; c < 3; c++) d[j]![c] = (1 - alpha) * d[j - 1]![c]! + alpha * d[j]![c]!;
    }
  return d[degree]!;
}

function derivativePoles(poles: Homogeneous[], knots: number[], degree: number): Homogeneous[] {
  return poles.slice(0, -1).map((p, i): Homogeneous => {
    const denom = knots[i + degree + 1]! - knots[i + 1]!;
    const scale = denom ? degree / denom : 0;
    return [(poles[i + 1]![0] - p[0]) * scale, (poles[i + 1]![1] - p[1]) * scale, (poles[i + 1]![2] - p[2]) * scale];
  });
}

export function rationalPointAndDerivatives(data: RationalCurveData, t: number): { point: CadPoint; d1: CadPoint; d2: CadPoint } {
  const p = data.degree;
  const poles: Homogeneous[] = data.poles.map((pt, i) => [pt.x * data.weights[i]!, pt.y * data.weights[i]!, data.weights[i]!]);
  const a = data.knots[p]!,
    b = data.knots[data.poles.length]!,
    span = b - a;
  const u = a + Math.max(0, Math.min(1, t)) * span;
  const h = deBoor(poles, data.knots, p, u);
  const x = h[0] / h[2],
    y = h[1] / h[2];
  if (p < 1) return { point: { x, y }, d1: { x: 0, y: 0 }, d2: { x: 0, y: 0 } };
  const p1 = derivativePoles(poles, data.knots, p);
  const k1 = data.knots.slice(1, -1);
  const h1 = deBoor(p1, k1, p - 1, u);
  const d1h: Homogeneous = [h1[0] * span, h1[1] * span, h1[2] * span];
  const dx = (d1h[0] - x * d1h[2]) / h[2];
  const dy = (d1h[1] - y * d1h[2]) / h[2];
  if (p < 2) return { point: { x, y }, d1: { x: dx, y: dy }, d2: { x: 0, y: 0 } };
  const p2 = derivativePoles(p1, k1, p - 1);
  const k2 = k1.slice(1, -1);
  const h2 = deBoor(p2, k2, p - 2, u);
  const span2 = span * span;
  const d2h: Homogeneous = [h2[0] * span2, h2[1] * span2, h2[2] * span2];
  const ddx = (d2h[0] - 2 * dx * d1h[2] - x * d2h[2]) / h[2];
  const ddy = (d2h[1] - 2 * dy * d1h[2] - y * d2h[2]) / h[2];
  return { point: { x, y }, d1: { x: dx, y: dy }, d2: { x: ddx, y: ddy } };
}

export function validateRationalSource(curve: RationalSourceCurve, points: ReadonlyMap<string, CadPoint>): string | null {
  const fail = 'Repair the missing or invalid source geometry before offsetting it.';
  if (entityPointIds(curve).some(id => !finitePoint(points.get(id)))) return fail;
  if (curve.type === 'ellipse') {
    if (!Number.isFinite(curve.radius) || curve.radius <= tolerance) return fail;
    const majorA = points.get(curve.majorStartId)!,
      majorB = points.get(curve.majorEndId)!,
      minorA = points.get(curve.minorStartId)!,
      minorB = points.get(curve.minorEndId)!;
    if (distance(majorA, majorB) <= 2 * tolerance || distance(minorA, minorB) <= 2 * tolerance) return fail;
  } else if (curve.type === 'conic') {
    if (!Number.isFinite(curve.rho) || curve.rho <= 0 || curve.rho >= 1) return fail;
  } else if (curve.type === 'bezier') {
    if (
      curve.controlPointIds.length < 2 ||
      curve.controlPointIds.length > 16 ||
      curve.startId !== curve.controlPointIds[0] ||
      curve.endId !== curve.controlPointIds.at(-1)
    )
      return fail;
  } else {
    const count = curve.controlPointIds.length + (curve.closed ? 3 : 0);
    if (
      !Number.isInteger(curve.degree) ||
      curve.degree < 1 ||
      curve.degree > 3 ||
      (curve.closed && curve.degree !== 3) ||
      count <= curve.degree ||
      curve.controlPointIds.length > 384 ||
      new Set(curve.controlPointIds).size !== curve.controlPointIds.length ||
      curve.weights.length !== curve.controlPointIds.length ||
      curve.weights.some(w => !Number.isFinite(w) || w <= 0) ||
      curve.knots.length !== count + curve.degree + 1 ||
      curve.knots.some((k, i) => !Number.isFinite(k) || (i > 0 && k < curve.knots[i - 1]!)) ||
      !(curve.knots[count]! > curve.knots[curve.degree]!) ||
      curve.fitPointIds.length < (curve.closed ? 3 : 2) ||
      curve.fitPointIds.length > 66 ||
      curve.fitPointIds.length !== curve.fitParameters.length ||
      curve.fitParameters.some((t, i) => !Number.isFinite(t) || t < 0 || t > 1 || (i > 0 && t <= curve.fitParameters[i - 1]!)) ||
      curve.startId !== curve.fitPointIds[0] ||
      curve.endId !== (curve.closed ? curve.fitPointIds[0] : curve.fitPointIds.at(-1)) ||
      (!curve.closed && (curve.controlPointIds[0] !== curve.startId || curve.controlPointIds.at(-1) !== curve.endId))
    )
      return fail;
  }
  return null;
}

export function createRationalOffsetSupport(
  curve: RationalSourceCurve,
  points: ReadonlyMap<string, CadPoint>,
  side: 1 | -1,
  value: number
): RationalOffsetSupport | string {
  const sourceIssue = validateRationalSource(curve, points);
  if (sourceIssue) return sourceIssue;
  const data = rationalCurveData(curve, points);
  const d = side * value;
  const steps = 128;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const { point, d1, d2 } = rationalPointAndDerivatives(data, t);
    const speed = Math.hypot(d1.x, d1.y);
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(speed) || speed <= 1e-9)
      return 'Repair the missing or invalid source geometry before offsetting it.';
    const kappa = (d1.x * d2.y - d1.y * d2.x) / (speed * speed * speed);
    if (!Number.isFinite(kappa) || 1 - d * kappa <= tolerance * Math.abs(kappa))
      return 'This offset would form a cusp or collapse a curve. Choose a smaller value.';
  }
  const evalInner = (t: number) => {
    const { point, d1, d2 } = rationalPointAndDerivatives(data, t);
    const speed = Math.hypot(d1.x, d1.y);
    const tx = d1.x / speed,
      ty = d1.y / speed;
    const nx = -ty,
      ny = tx;
    const kappa = (d1.x * d2.y - d1.y * d2.x) / (speed * speed * speed);
    const scale = (1 - d * kappa) * speed;
    return {
      offset: { x: point.x + d * nx, y: point.y + d * ny },
      tan: { x: tx, y: ty },
      deriv: { x: scale * tx, y: scale * ty },
    };
  };
  const end0 = evalInner(0),
    end1 = evalInner(1);
  return {
    kind: 'rational',
    curve,
    side,
    value,
    data,
    p0: end0.offset,
    p1: end1.offset,
    t0: end0.tan,
    t1: end1.tan,
    evaluate: (u: number) => {
      if (u < 0) return { x: end0.offset.x + u * end0.tan.x, y: end0.offset.y + u * end0.tan.y };
      if (u > 1) return { x: end1.offset.x + (u - 1) * end1.tan.x, y: end1.offset.y + (u - 1) * end1.tan.y };
      return evalInner(u).offset;
    },
    tangent: (u: number) => {
      if (u <= 0) return end0.tan;
      if (u >= 1) return end1.tan;
      return evalInner(u).tan;
    },
    derivative: (u: number) => {
      if (u < 0) return end0.tan;
      if (u > 1) return end1.tan;
      return evalInner(u).deriv;
    },
  };
}

function polylineSelfIntersects(points: readonly CadPoint[], closed: boolean): boolean {
  const n = closed ? points.length : points.length - 1;
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      if (j === i + 1 || (closed && i === 0 && j === n - 1)) continue;
      if (segmentsMeet(points[i]!, points[(i + 1) % points.length]!, points[j]!, points[(j + 1) % points.length]!)) return true;
    }
  return false;
}

export function fitRationalOffsetSpline(
  support: RationalOffsetSupport,
  uLo: number,
  uHi: number,
  sampleCount: number,
  closed: boolean,
  pinnedStart?: CadPoint,
  pinnedEnd?: CadPoint
): { ok: true; fit: ReturnType<typeof fitSplineData>; samples: CadPoint[]; poly: CadPoint[] } | { ok: false; message: string } {
  if (!closed && !(uHi > uLo)) return { ok: false, message: 'This offset would consume an entire edge. Choose a smaller value.' };
  const distToSeg = (p: CadPoint, a: CadPoint, b: CadPoint) => {
    const dx = b.x - a.x,
      dy = b.y - a.y,
      len = Math.hypot(dx, dy);
    return len > 0 ? Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / len : distance(p, a);
  };
  const seedCount = Math.max(closed ? 3 : 1, Math.min(16, sampleCount - (closed ? 0 : 1)));
  type SampleNode = { u: number; p: CadPoint; t: CadPoint };
  const nodes: SampleNode[] = Array.from({ length: seedCount + 1 }, (_, i) => {
    const u = uLo + ((uHi - uLo) * i) / seedCount;
    const p = !closed && i === 0 && pinnedStart ? pinnedStart : !closed && i === seedCount && pinnedEnd ? pinnedEnd : support.evaluate(u);
    return { u, p, t: support.tangent(u) };
  });
  const totalLen = nodes.slice(1).reduce((sum, n, i) => sum + distance(nodes[i]!.p, n.p), 0);
  if (!Number.isFinite(totalLen) || totalLen <= tolerance)
    return { ok: false, message: 'This offset would consume an entire edge. Choose a smaller value.' };
  const makeSeg = (a: SampleNode, b: SampleNode) => {
    const uMid = 0.5 * (a.u + b.u);
    const mid: SampleNode = { u: uMid, p: support.evaluate(uMid), t: support.tangent(uMid) };
    const chord = distance(a.p, b.p);
    const d1 = distance(a.p, mid.p),
      d2 = distance(mid.p, b.p);
    const minHalf = Math.min(d1, d2);
    const sagitta = distToSeg(mid.p, a.p, b.p);
    const turn = Math.acos(Math.max(-1, Math.min(1, dot(a.t, b.t))));
    const score = minHalf > 1e-6 ? sagitta + 0.02 * chord * turn + 1e-4 * chord : -1;
    return { a, b, mid, score };
  };
  const segs = Array.from({ length: seedCount }, (_, i) => makeSeg(nodes[i]!, nodes[i + 1]!));
  while ((closed ? segs.length : segs.length + 1) < sampleCount) {
    let bestIdx = 0;
    for (let i = 1; i < segs.length; i++) if (segs[i]!.score > segs[bestIdx]!.score) bestIdx = i;
    if (segs[bestIdx]!.score < 0) break;
    const chosen = segs[bestIdx]!;
    segs.splice(bestIdx, 1, makeSeg(chosen.a, chosen.mid), makeSeg(chosen.mid, chosen.b));
  }
  const sampleNodes = closed ? segs.map(s => s.a) : [...segs.map(s => s.a), segs.at(-1)!.b];
  const sampleU = sampleNodes.map(n => n.u);
  const samples = sampleNodes.map(n => n.p);
  let fit: ReturnType<typeof fitSplineData>;
  try {
    fit = fitSplineData(samples, closed);
  } catch {
    return { ok: false, message: 'This offset would form a cusp or collapse a curve. Choose a smaller value.' };
  }
  const fitData: RationalCurveData = {
    poles: fit.poles,
    weights: fit.weights,
    knots: fit.knots,
    degree: fit.degree,
  };
  for (let k = 0; k < samples.length; k++) {
    const srcTan = support.tangent(sampleU[k]!);
    const fitTan = rationalCurveTangent(fitData, fit.parameters[k]!);
    if (!Number.isFinite(fitTan.x) || !Number.isFinite(fitTan.y) || dot(fitTan, srcTan) <= 0)
      return { ok: false, message: 'This offset would form a cusp or collapse a curve. Choose a smaller value.' };
  }
  let poly: CadPoint[];
  try {
    poly = tessellateRationalCurve(fitData, CAD_CHORD_TOLERANCE);
  } catch {
    return { ok: false, message: 'This offset would form a cusp or collapse a curve. Choose a smaller value.' };
  }
  const checkPoly = closed ? poly.slice(0, -1) : poly;
  if (checkPoly.length < (closed ? 3 : 2) || polylineSelfIntersects(checkPoly, closed))
    return { ok: false, message: 'This offset would cross or overlap itself. Choose a smaller value.' };
  return { ok: true, fit, samples, poly: checkPoly };
}

export function checkSingleRationalOffset(
  source: RationalSourceCurve,
  target: CadSplineEntity,
  points: ReadonlyMap<string, CadPoint>,
  value: number,
  isClosed: boolean
): string | null {
  try {
    const contacts = curveContacts(target, source, points, tolerance);
    if (contacts.overlap || contacts.points.length > 0) return 'This offset would cross or touch its source curve. Choose a smaller value.';
  } catch {
    return 'This offset would cross or touch its source curve. Choose a smaller value.';
  }
  if (isClosed) {
    try {
      const sourcePoly = tessellateCurve(source, points, CAD_CHORD_TOLERANCE).slice(0, -1);
      const targetPoly = tessellateCurve(target, points, CAD_CHORD_TOLERANCE).slice(0, -1);
      const sourceArea = Math.abs(polygonArea(sourcePoly));
      const targetArea = Math.abs(polygonArea(targetPoly));
      if (targetPoly.length < 3 || !Number.isFinite(targetArea) || targetArea <= tolerance)
        return 'This offset would form a cusp or collapse a curve. Choose a smaller value.';
      if (value > 0 ? targetArea >= sourceArea - tolerance : targetArea <= sourceArea + tolerance)
        return 'This offset would reverse the profile. Choose a smaller value.';
    } catch {
      return 'This offset would form a cusp or collapse a curve. Choose a smaller value.';
    }
  }
  return null;
}

export function lineSupportRayIntersection(origin: CadPoint, dir: CadPoint, a: CadPoint, u: CadPoint): number | null {
  const denom = cross(dir, u);
  if (Math.abs(denom) <= 1e-12) return null;
  return cross(minus(a, origin), u) / denom;
}

export function arcSupportRayIntersections(origin: CadPoint, dir: CadPoint, center: CadPoint, radius: number): number[] {
  const dx = origin.x - center.x,
    dy = origin.y - center.y;
  const b = dx * dir.x + dy * dir.y;
  const c = dx * dx + dy * dy - radius * radius;
  const disc = b * b - c;
  if (disc < -tolerance * Math.max(1, radius)) return [];
  const h = Math.sqrt(Math.max(0, disc));
  return disc <= tolerance ? [-b] : [-b - h, -b + h];
}

function scalarBisect(f: (u: number) => number, a: number, b: number): number {
  let lo = a,
    hi = b,
    flo = f(lo);
  for (let i = 0; i < 52; i++) {
    const mid = 0.5 * (lo + hi);
    const fmid = f(mid);
    if (fmid === 0) return mid;
    if ((flo <= 0 && fmid <= 0) || (flo >= 0 && fmid >= 0)) {
      lo = mid;
      flo = fmid;
    } else hi = mid;
  }
  return 0.5 * (lo + hi);
}

function rationalVsScalarIntersections(
  rat: RationalOffsetSupport,
  f: (p: CadPoint) => number,
  includeExt: 'both' | 'start' | 'end' | 'none'
) {
  const out: { point: CadPoint; u: number }[] = [];
  const steps = 64;
  let prevU = 0,
    prevF = f(rat.evaluate(0));
  if (Math.abs(prevF) <= tolerance) out.push({ point: rat.evaluate(0), u: 0 });
  for (let i = 1; i <= steps; i++) {
    const u = i / steps;
    const fu = f(rat.evaluate(u));
    if (Math.abs(fu) <= tolerance) out.push({ point: rat.evaluate(u), u });
    else if (prevF * fu < 0) {
      const root = scalarBisect(t => f(rat.evaluate(t)), prevU, u);
      const pt = rat.evaluate(root);
      if (Math.abs(f(pt)) <= 1e-4) out.push({ point: pt, u: root });
    } else if (i > 1) {
      // Catch grazing tangencies where f changes sign near zero without crossing step samples.
      const uMid = 0.5 * (prevU + u);
      if (Math.abs(f(rat.evaluate(uMid))) < tolerance * 10) {
        let lo = prevU,
          hi = u;
        for (let k = 0; k < 30; k++) {
          const m1 = lo + (hi - lo) / 3,
            m2 = hi - (hi - lo) / 3;
          if (Math.abs(f(rat.evaluate(m1))) < Math.abs(f(rat.evaluate(m2)))) hi = m2;
          else lo = m1;
        }
        const root = 0.5 * (lo + hi),
          pt = rat.evaluate(root);
        if (Math.abs(f(pt)) <= tolerance * 2) out.push({ point: pt, u: root });
      }
    }
    prevU = u;
    prevF = fu;
  }
  void includeExt;
  return out;
}

export function intersectRationalWithLine(
  rat: RationalOffsetSupport,
  line: Extract<OffsetSupport, { kind: 'line' }>,
  allowStartExt: boolean,
  allowEndExt: boolean
): { point: CadPoint; u: number }[] {
  const nL: CadPoint = { x: -line.u.y, y: line.u.x };
  const out = rationalVsScalarIntersections(rat, p => dot(minus(p, line.a), nL), 'both');
  if (allowStartExt) {
    const t = lineSupportRayIntersection(rat.p0, rat.t0, line.a, line.u);
    if (t !== null && t < -tolerance) out.push({ point: rat.evaluate(t), u: t });
  }
  if (allowEndExt) {
    const s = lineSupportRayIntersection(rat.p1, rat.t1, line.a, line.u);
    if (s !== null && s > tolerance) out.push({ point: rat.evaluate(1 + s), u: 1 + s });
  }
  return out;
}

export function intersectRationalWithArc(
  rat: RationalOffsetSupport,
  arc: Extract<OffsetSupport, { kind: 'arc' }>,
  allowStartExt: boolean,
  allowEndExt: boolean
): { point: CadPoint; u: number }[] {
  const out = rationalVsScalarIntersections(rat, p => distance(p, arc.center) - arc.radius, 'both');
  if (allowStartExt) {
    for (const t of arcSupportRayIntersections(rat.p0, rat.t0, arc.center, arc.radius))
      if (t < -tolerance) out.push({ point: rat.evaluate(t), u: t });
  }
  if (allowEndExt) {
    for (const s of arcSupportRayIntersections(rat.p1, rat.t1, arc.center, arc.radius))
      if (s > tolerance) out.push({ point: rat.evaluate(1 + s), u: 1 + s });
  }
  return out;
}
