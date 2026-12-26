import { curveContacts, isNumericalJoinedEndpointContact } from './curveContacts';
import {
  closestCurvePoint,
  curveEndpointIds,
  evaluateCurveTangent,
  fitSplineData,
  isNurbsCurve,
  rationalCurveData,
  rationalCurveTangent,
  tessellateCurve,
  tessellateRationalCurve,
  type RationalCurveData,
} from './curves';
import { entityPointIds } from './document';
import { CAD_CHORD_TOLERANCE, CAD_GEOMETRY_TOLERANCE, evaluateCadPart, polygonArea, segmentsMeet } from './geometry';
import { intersectOffsetSupports, offsetSupport, projectOffsetSupport, type OffsetSupport } from './offsetGeometry';
import { pointEquivalence, type CadPointEquivalence } from './pointEquivalence';
import type {
  CadArcEntity,
  CadBezierEntity,
  CadConicEntity,
  CadConstraint,
  CadEllipseEntity,
  CadEntity,
  CadLineEntity,
  CadOffsetMember,
  CadPoint,
  CadPointEntity,
  CadSplineEntity,
} from './types';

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
const distance = (a: CadPoint, b: CadPoint) => Math.hypot(a.x - b.x, a.y - b.y);
const cross = (a: CadPoint, b: CadPoint) => a.x * b.y - a.y * b.x;
const dot = (a: CadPoint, b: CadPoint) => a.x * b.x + a.y * b.y;
const minus = (a: CadPoint, b: CadPoint): CadPoint => ({ x: a.x - b.x, y: a.y - b.y });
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

function lineSupportRayIntersection(origin: CadPoint, dir: CadPoint, a: CadPoint, u: CadPoint): number | null {
  const denom = cross(dir, u);
  if (Math.abs(denom) <= 1e-12) return null;
  return cross(minus(a, origin), u) / denom;
}

function arcSupportRayIntersections(origin: CadPoint, dir: CadPoint, center: CadPoint, radius: number): number[] {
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

function intersectRationalWithLine(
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

function intersectRationalWithArc(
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

function intersectRationalPair(
  prev: RationalOffsetSupport,
  prevForward: boolean,
  next: RationalOffsetSupport,
  nextForward: boolean
): JoinCandidate[] {
  const out: JoinCandidate[] = [];
  const steps = 64;
  const ptsA = Array.from({ length: steps + 1 }, (_, i) => prev.evaluate(i / steps));
  const ptsB = Array.from({ length: steps + 1 }, (_, i) => next.evaluate(i / steps));
  for (let i = 0; i < steps; i++) {
    for (let j = 0; j < steps; j++) {
      if (!segmentsMeet(ptsA[i]!, ptsA[i + 1]!, ptsB[j]!, ptsB[j + 1]!)) continue;
      let u = (i + 0.5) / steps,
        v = (j + 0.5) / steps;
      for (let it = 0; it < 20; it++) {
        const pa = prev.evaluate(u),
          pb = next.evaluate(v);
        const fx = pa.x - pb.x,
          fy = pa.y - pb.y;
        if (Math.hypot(fx, fy) <= 1e-11) break;
        const da = prev.derivative(Math.max(0, Math.min(1, u))),
          db = next.derivative(Math.max(0, Math.min(1, v)));
        const det = da.x * -db.y - da.y * -db.x;
        if (Math.abs(det) <= 1e-14) break;
        const du = (-fx * -db.y - -fy * -db.x) / det;
        const dv = (da.x * -fy - da.y * -fx) / det;
        u = Math.max(-0.02, Math.min(1.02, u + du));
        v = Math.max(-0.02, Math.min(1.02, v + dv));
      }
      if (u >= -1e-4 && u <= 1 + 1e-4 && v >= -1e-4 && v <= 1 + 1e-4) {
        const uc = Math.max(0, Math.min(1, u)),
          vc = Math.max(0, Math.min(1, v));
        const pa = prev.evaluate(uc),
          pb = next.evaluate(vc);
        if (distance(pa, pb) <= 1e-3) out.push({ point: { x: 0.5 * (pa.x + pb.x), y: 0.5 * (pa.y + pb.y) }, uPrev: uc, uNext: vc });
      }
    }
  }
  const prevOrigin = prevForward ? prev.p1 : prev.p0;
  const prevDir = prevForward ? prev.t1 : { x: -prev.t0.x, y: -prev.t0.y };
  const nextOrigin = nextForward ? next.p0 : next.p1;
  const nextDir = nextForward ? { x: -next.t0.x, y: -next.t0.y } : next.t1;

  const prevRayLine: Extract<OffsetSupport, { kind: 'line' }> = {
    kind: 'line',
    curve: { id: '', type: 'line', startId: '', endId: '' },
    a: prevOrigin,
    b: { x: prevOrigin.x + prevDir.x, y: prevOrigin.y + prevDir.y },
    u: prevDir,
    side: 1,
  };
  for (const hit of intersectRationalWithLine(next, prevRayLine, false, false)) {
    const s = dot(minus(hit.point, prevOrigin), prevDir);
    if (s > tolerance) out.push({ point: hit.point, uPrev: prevForward ? 1 + s : -s, uNext: hit.u });
  }
  const nextRayLine: Extract<OffsetSupport, { kind: 'line' }> = {
    kind: 'line',
    curve: { id: '', type: 'line', startId: '', endId: '' },
    a: nextOrigin,
    b: { x: nextOrigin.x + nextDir.x, y: nextOrigin.y + nextDir.y },
    u: nextDir,
    side: 1,
  };
  for (const hit of intersectRationalWithLine(prev, nextRayLine, false, false)) {
    const s = dot(minus(hit.point, nextOrigin), nextDir);
    if (s > tolerance) out.push({ point: hit.point, uPrev: hit.u, uNext: nextForward ? -s : 1 + s });
  }
  const sPrev = lineSupportRayIntersection(prevOrigin, prevDir, nextOrigin, nextDir);
  if (sPrev !== null && sPrev > tolerance) {
    const pt = { x: prevOrigin.x + sPrev * prevDir.x, y: prevOrigin.y + sPrev * prevDir.y };
    const sNext = dot(minus(pt, nextOrigin), nextDir);
    if (sNext > tolerance) out.push({ point: pt, uPrev: prevForward ? 1 + sPrev : -sPrev, uNext: nextForward ? -sNext : 1 + sNext });
  }
  return out;
}

export function intersectAnySupports(
  prev: AnyOffsetSupport,
  prevForward: boolean,
  next: AnyOffsetSupport,
  nextForward: boolean,
  original: CadPoint
): JoinCandidate[] {
  const endpointOf = (s: AnyOffsetSupport, atEnd: boolean) =>
    s.kind === 'rational' ? s.evaluate(atEnd ? 1 : 0) : projectOffsetSupport(s, original);
  const pPrev = endpointOf(prev, prevForward);
  const pNext = endpointOf(next, !nextForward);
  const uPrevEnd = prevForward ? 1 : 0;
  const uNextStart = nextForward ? 0 : 1;
  if (distance(pPrev, pNext) <= tolerance) {
    return [{ point: { x: 0.5 * (pPrev.x + pNext.x), y: 0.5 * (pPrev.y + pNext.y) }, uPrev: uPrevEnd, uNext: uNextStart }];
  }
  if (prev.kind !== 'rational' && next.kind !== 'rational') {
    return intersectOffsetSupports(prev, next, original).map(point => ({ point, uPrev: 0, uNext: 0 }));
  }
  let raw: JoinCandidate[];
  if (prev.kind === 'rational' && next.kind === 'rational') {
    raw = intersectRationalPair(prev, prevForward, next, nextForward);
  } else if (prev.kind === 'rational') {
    const hits =
      next.kind === 'line'
        ? intersectRationalWithLine(prev, next, !prevForward, prevForward)
        : intersectRationalWithArc(prev, next as Extract<OffsetSupport, { kind: 'arc' }>, !prevForward, prevForward);
    raw = hits.map(hit => ({ point: hit.point, uPrev: hit.u, uNext: 0 }));
  } else {
    const rat = next as RationalOffsetSupport;
    const hits =
      prev.kind === 'line'
        ? intersectRationalWithLine(rat, prev, nextForward, !nextForward)
        : intersectRationalWithArc(rat, prev, nextForward, !nextForward);
    raw = hits.map(hit => ({ point: hit.point, uPrev: 0, uNext: hit.u }));
  }
  const valid = raw.filter(c => {
    if (!Number.isFinite(c.point.x) || !Number.isFinite(c.point.y)) return false;
    if (prev.kind === 'rational') {
      if (prevForward ? c.uPrev < -tolerance : c.uPrev > 1 + tolerance) return false;
    }
    if (next.kind === 'rational') {
      if (nextForward ? c.uNext > 1 + tolerance : c.uNext < -tolerance) return false;
    }
    return true;
  });
  const distinct: JoinCandidate[] = [];
  for (const cand of valid.sort((a, b) => distance(a.point, original) - distance(b.point, original))) {
    if (!distinct.some(existing => distance(existing.point, cand.point) <= tolerance)) distinct.push(cand);
  }
  return distinct;
}

export function isChainEndpointContactAllowed(
  a: Exclude<CadEntity, { type: 'point' }>,
  b: Exclude<CadEntity, { type: 'point' }>,
  contact: CadPoint,
  join: CadPoint,
  points: ReadonlyMap<string, CadPoint>,
  equivalent: CadPointEquivalence,
  tol: number
): boolean {
  if (distance(contact, join) <= tol) return true;
  if (isNumericalJoinedEndpointContact(a, b, contact, points, equivalent, tol)) return true;
  if (!isNurbsCurve(a) && !isNurbsCurve(b)) return false;
  const endpointParam = (curve: Exclude<CadEntity, { type: 'point' }>) => {
    const pts = curveEndpointIds(curve);
    if (pts.length < 2) return 0;
    const d0 = distance(points.get(pts[0]!)!, join);
    const d1 = distance(points.get(pts[1]!)!, join);
    return d0 <= d1 ? 0 : 1;
  };
  const ta = evaluateCurveTangent(a, points, endpointParam(a));
  const tb = evaluateCurveTangent(b, points, endpointParam(b));
  const la = Math.hypot(ta.x, ta.y),
    lb = Math.hypot(tb.x, tb.y);
  if (la <= 1e-9 || lb <= 1e-9) return false;
  // Smooth tangent rational joins can yield a tiny numerical sliver slightly wider than 1e-6 along the common tangent.
  if (Math.abs(ta.x * tb.y - ta.y * tb.x) / (la * lb) > 1e-3) return false;
  if (distance(contact, join) > 0.05) return false;
  return closestCurvePoint(a, points, contact).distance <= tol && closestCurvePoint(b, points, contact).distance <= tol;
}

type OpenEdge = CadLineEntity | CadArcEntity | CadConicEntity | CadBezierEntity | CadSplineEntity;
type OffsetConstraint = Extract<CadConstraint, { type: 'offset' }>;

function orderMemberSteps(
  members: readonly CadOffsetMember[],
  entities: ReadonlyMap<string, CadEntity>,
  equivalent: CadPointEquivalence
): { kind: 'loop' | 'chain'; steps: { member: CadOffsetMember; source: OpenEdge; target: OpenEdge; forward: boolean }[] } | null {
  const items = members.map(member => {
    const source = entities.get(member.sourceId),
      target = entities.get(member.targetId);
    if (
      !source ||
      !target ||
      source.type === 'point' ||
      source.type === 'circle' ||
      source.type === 'ellipse' ||
      (source.type === 'spline' && source.closed) ||
      target.type === 'point' ||
      target.type === 'circle' ||
      target.type === 'ellipse' ||
      (target.type === 'spline' && target.closed)
    )
      return null;
    return { member, source: source as OpenEdge, target: target as OpenEdge };
  });
  if (items.some(item => !item)) return null;
  const list = items as { member: CadOffsetMember; source: OpenEdge; target: OpenEdge }[];
  const degree = new Map<string, number>();
  for (const { source } of list)
    for (const id of [source.startId, source.endId]) degree.set(equivalent.canonical(id), (degree.get(equivalent.canonical(id)) ?? 0) + 1);
  const counts = [...degree.values()];
  const isLoop = counts.every(c => c === 2);
  let startCursor: string;
  if (isLoop) {
    startCursor = equivalent.canonical(list[0]!.source.startId);
  } else {
    let openEnds = 0;
    for (const c of counts) {
      if (c !== 1 && c !== 2) return null;
      if (c === 1) openEnds++;
    }
    if (openEnds !== 2) return null;
    const first = list[0]!.source,
      s0 = equivalent.canonical(first.startId),
      e0 = equivalent.canonical(first.endId);
    if (degree.get(s0) === 1) startCursor = s0;
    else if (degree.get(e0) === 1) startCursor = e0;
    else {
      let back = s0;
      const visited = new Set([first.id]);
      while (degree.get(back) === 2) {
        const prev = list.find(
          item => !visited.has(item.source.id) && [item.source.startId, item.source.endId].some(id => equivalent.canonical(id) === back)
        );
        if (!prev) return null;
        visited.add(prev.source.id);
        back = equivalent.canonical(equivalent.canonical(prev.source.startId) === back ? prev.source.endId : prev.source.startId);
      }
      if (degree.get(back) !== 1) return null;
      startCursor = back;
    }
  }
  const remaining = [...list];
  const steps: { member: CadOffsetMember; source: OpenEdge; target: OpenEdge; forward: boolean }[] = [];
  let cursor = startCursor;
  while (remaining.length) {
    const index = remaining.findIndex(item => [item.source.startId, item.source.endId].some(id => equivalent.canonical(id) === cursor));
    if (index < 0) return null;
    const picked = remaining.splice(index, 1)[0]!;
    const forward = equivalent.canonical(picked.source.startId) === cursor;
    steps.push({ ...picked, forward });
    cursor = equivalent.canonical(forward ? picked.source.endId : picked.source.startId);
  }
  if (isLoop && cursor !== startCursor) return null;
  if (!isLoop && degree.get(cursor) !== 1) return null;
  return { kind: isLoop ? 'loop' : 'chain', steps };
}

export function recomputeRationalOffset(
  c: OffsetConstraint,
  entities: Map<string, CadEntity>,
  constraints: readonly CadConstraint[],
  respectFixed: boolean
): boolean {
  if (!Number.isFinite(c.value) || Math.abs(c.value) <= tolerance) return false;
  const equivalent = pointEquivalence(constraints);
  const working = new Map(entities);
  const pointsMap = () =>
    new Map([...working.values()].filter((entity): entity is CadPointEntity => entity.type === 'point').map(point => [point.id, point]));
  const movePoint = (id: string, pos: CadPoint) => {
    const old = working.get(id);
    if (old?.type !== 'point') return;
    if (respectFixed && old.fixed) return;
    working.set(id, { ...old, x: pos.x, y: pos.y });
  };
  const applySplineFit = (
    target: CadSplineEntity,
    fit: ReturnType<typeof fitSplineData>,
    samples: CadPoint[],
    pinEnds?: [CadPoint, CadPoint]
  ): CadSplineEntity | null => {
    const n = target.fitPointIds.length;
    if (samples.length !== n) return null;
    if (target.closed ? target.controlPointIds.length !== n : target.controlPointIds.length !== n + 2) return null;
    if (target.closed) {
      target.fitPointIds.forEach((id, i) => movePoint(id, samples[i]!));
      target.controlPointIds.forEach((id, i) => movePoint(id, fit.poles[i]!));
    } else {
      target.fitPointIds.forEach((id, i) => {
        if (i === 0 && pinEnds) movePoint(id, pinEnds[0]);
        else if (i === n - 1 && pinEnds) movePoint(id, pinEnds[1]);
        else movePoint(id, samples[i]!);
      });
      target.controlPointIds.forEach((id, i) => {
        if (i === 0 || i === target.controlPointIds.length - 1) return;
        movePoint(id, fit.poles[i]!);
      });
    }
    const updated: CadSplineEntity = {
      ...target,
      fitParameters: fit.parameters,
      knots: fit.knots,
      weights: fit.weights,
      degree: fit.degree,
    };
    working.set(target.id, updated);
    return updated;
  };
  const commit = () => {
    for (const [id, entity] of working) entities.set(id, entity);
    return true;
  };

  const points = pointsMap();
  if (c.members.length === 1) {
    const member = c.members[0]!;
    const source = working.get(member.sourceId),
      target = working.get(member.targetId);
    if (!source || !target || source.type !== member.kind || target.type !== 'spline') return false;
    const isClosed = member.kind === 'ellipse' || (source.type === 'spline' && !!source.closed);
    if (!isClosed && 'endpoints' in member && !member.endpoints) {
      // Single-member open chain edge falls through to general open handling below.
    } else {
      if (!isRationalSource(source) || !!target.closed !== isClosed) return false;
      const support = createRationalOffsetSupport(source, points, member.side, c.value);
      if (typeof support === 'string') return false;
      const fitted = fitRationalOffsetSpline(support, 0, 1, target.fitPointIds.length, isClosed);
      if (!fitted.ok) return false;
      const updated = applySplineFit(target, fitted.fit, fitted.samples);
      if (!updated) return false;
      if (checkSingleRationalOffset(source, updated, pointsMap(), c.value, isClosed)) return false;
      return commit();
    }
  }

  const ordered = orderMemberSteps(c.members, working, equivalent);
  if (!ordered) return false;
  const isLoop = ordered.kind === 'loop';
  const steps = ordered.steps;
  const supports: AnyOffsetSupport[] = [];
  for (const step of steps) {
    const built = isRationalSource(step.source)
      ? createRationalOffsetSupport(step.source, points, step.member.side, c.value)
      : offsetSupport(step.source, points, step.member.side, c.value);
    if (typeof built === 'string') return false;
    supports.push(built);
  }

  const stepRanges = steps.map(() => ({ uStart: 0, uEnd: 1 }));
  const vertexPositions: CadPoint[] = [];
  for (let i = 0; i < (isLoop ? steps.length : 1); i++) {
    if (!isLoop) {
      const first = steps[0]!;
      const origStart = points.get(first.forward ? first.source.startId : first.source.endId);
      if (!origStart) return false;
      vertexPositions.push(
        supports[0]!.kind === 'rational' ? supports[0]!.evaluate(first.forward ? 0 : 1) : projectOffsetSupport(supports[0]!, origStart)
      );
      break;
    }
    const prevIdx = (i + steps.length - 1) % steps.length;
    const prevStep = steps[prevIdx]!,
      nextStep = steps[i]!;
    const prevSup = supports[prevIdx]!,
      nextSup = supports[i]!;
    const original = points.get(nextStep.forward ? nextStep.source.startId : nextStep.source.endId);
    if (!original) return false;
    const candidates = intersectAnySupports(prevSup, prevStep.forward, nextSup, nextStep.forward, original)
      .filter(cand => Number.isFinite(cand.point.x) && Number.isFinite(cand.point.y))
      .sort((a, b) => distance(a.point, original) - distance(b.point, original));
    if (!candidates.length) return false;
    if (
      candidates[1] &&
      distance(candidates[0]!.point, candidates[1].point) > tolerance &&
      Math.abs(distance(candidates[0]!.point, original) - distance(candidates[1].point, original)) <= tolerance
    )
      return false;
    const chosen = candidates[0]!;
    vertexPositions.push(chosen.point);
    if (prevSup.kind === 'rational') {
      if (prevStep.forward) stepRanges[prevIdx]!.uEnd = chosen.uPrev;
      else stepRanges[prevIdx]!.uStart = chosen.uPrev;
    }
    if (nextSup.kind === 'rational') {
      if (nextStep.forward) stepRanges[i]!.uStart = chosen.uNext;
      else stepRanges[i]!.uEnd = chosen.uNext;
    }
  }
  if (!isLoop) {
    for (let i = 1; i < steps.length; i++) {
      const prevStep = steps[i - 1]!,
        nextStep = steps[i]!;
      const prevSup = supports[i - 1]!,
        nextSup = supports[i]!;
      const original = points.get(nextStep.forward ? nextStep.source.startId : nextStep.source.endId);
      if (!original) return false;
      const candidates = intersectAnySupports(prevSup, prevStep.forward, nextSup, nextStep.forward, original)
        .filter(cand => Number.isFinite(cand.point.x) && Number.isFinite(cand.point.y))
        .sort((a, b) => distance(a.point, original) - distance(b.point, original));
      if (!candidates.length) return false;
      if (
        candidates[1] &&
        distance(candidates[0]!.point, candidates[1].point) > tolerance &&
        Math.abs(distance(candidates[0]!.point, original) - distance(candidates[1].point, original)) <= tolerance
      )
        return false;
      const chosen = candidates[0]!;
      vertexPositions.push(chosen.point);
      if (prevSup.kind === 'rational') {
        if (prevStep.forward) stepRanges[i - 1]!.uEnd = chosen.uPrev;
        else stepRanges[i - 1]!.uStart = chosen.uPrev;
      }
      if (nextSup.kind === 'rational') {
        if (nextStep.forward) stepRanges[i]!.uStart = chosen.uNext;
        else stepRanges[i]!.uEnd = chosen.uNext;
      }
    }
    const last = steps.at(-1)!;
    const origEnd = points.get(last.forward ? last.source.endId : last.source.startId);
    if (!origEnd) return false;
    const lastSup = supports.at(-1)!;
    vertexPositions.push(lastSup.kind === 'rational' ? lastSup.evaluate(last.forward ? 1 : 0) : projectOffsetSupport(lastSup, origEnd));
  }

  const tau = 2 * Math.PI;
  const wrap = (angle: number) => ((angle % tau) + tau) % tau;
  const angularChange = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  const updatedTargets: OpenEdge[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!,
      s = supports[i]!;
    const from = vertexPositions[i]!,
      to = vertexPositions[isLoop ? (i + 1) % vertexPositions.length : i + 1]!;
    const startPt = step.forward ? from : to,
      endPt = step.forward ? to : from;
    for (const aliasId of equivalent.members(step.target.startId)) movePoint(aliasId, startPt);
    for (const aliasId of equivalent.members(step.target.endId)) movePoint(aliasId, endPt);
    if (s.kind === 'line' && step.target.type === 'line') {
      if (distance(startPt, endPt) <= tolerance) return false;
      const origA = points.get(s.curve.startId)!,
        origB = points.get(s.curve.endId)!;
      if ((endPt.x - startPt.x) * (origB.x - origA.x) + (endPt.y - startPt.y) * (origB.y - origA.y) <= tolerance * distance(origA, origB))
        return false;
      updatedTargets.push(step.target);
    } else if (s.kind === 'arc' && step.target.type === 'arc') {
      if (distance(startPt, endPt) <= tolerance) return false;
      movePoint(step.target.centerId, s.center);
      const startAngle = s.curve.startAngle + angularChange(Math.atan2(startPt.y - s.center.y, startPt.x - s.center.x), s.curve.startAngle);
      const endChange = angularChange(Math.atan2(endPt.y - s.center.y, endPt.x - s.center.x), s.curve.endAngle);
      const sweep = (wrap(s.curve.endAngle - s.curve.startAngle) || tau) + endChange - (startAngle - s.curve.startAngle);
      if (sweep <= 1e-10 || sweep >= tau - 1e-10) return false;
      const updatedArc: CadArcEntity = { ...step.target, radius: s.radius, startAngle, endAngle: startAngle + sweep };
      working.set(updatedArc.id, updatedArc);
      updatedTargets.push(updatedArc);
    } else if (s.kind === 'rational' && step.target.type === 'spline') {
      const range = stepRanges[i]!;
      const fitted = fitRationalOffsetSpline(s, range.uStart, range.uEnd, step.target.fitPointIds.length, false, startPt, endPt);
      if (!fitted.ok) return false;
      const updatedSpline = applySplineFit(step.target, fitted.fit, fitted.samples, [startPt, endPt]);
      if (!updatedSpline) return false;
      updatedTargets.push(updatedSpline);
    } else return false;
  }

  const nextPoints = pointsMap();
  if (isLoop) {
    const allPoints = [...nextPoints.values()];
    const checkProfile = (curves: OpenEdge[]) =>
      evaluateCadPart({
        id: 'offset-validation',
        name: 'Offset validation',
        thickness: 1,
        sketch: {
          id: 'offset-validation',
          entities: [...allPoints, ...curves.map(curve => ({ ...curve, construction: false }))],
          constraints: constraints.filter(constraint => constraint.type === 'coincident'),
        },
      }).part;
    const sources = steps.map(step => step.source);
    const targetProfile = checkProfile(updatedTargets);
    const sourceProfile = checkProfile(sources);
    if (!targetProfile || !sourceProfile || !checkProfile([...sources, ...updatedTargets])) return false;
    const sourceArea = Math.abs(polygonArea(sourceProfile.outline)),
      targetArea = Math.abs(polygonArea(targetProfile.outline));
    if (c.value > 0 ? targetArea >= sourceArea - tolerance : targetArea <= sourceArea + tolerance) return false;
  } else {
    for (let i = 0; i < updatedTargets.length; i++) {
      for (let j = i + 1; j < updatedTargets.length; j++) {
        const contacts = curveContacts(updatedTargets[i]!, updatedTargets[j]!, nextPoints, tolerance);
        if (j === i + 1) {
          const join = vertexPositions[i + 1]!;
          if (
            contacts.overlap ||
            contacts.points.some(
              p => !isChainEndpointContactAllowed(updatedTargets[i]!, updatedTargets[j]!, p, join, nextPoints, equivalent, tolerance)
            )
          )
            return false;
        } else if (contacts.overlap || contacts.points.length > 0) return false;
      }
      for (const step of steps) {
        const contacts = curveContacts(updatedTargets[i]!, step.source, nextPoints, tolerance);
        if (contacts.overlap || contacts.points.length > 0) return false;
      }
    }
  }
  return commit();
}
