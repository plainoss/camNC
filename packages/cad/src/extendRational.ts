import { constraintEntityIds, entityPointIds, newCadId, originId } from './document';
import { constraintForCurveContact, curveContacts } from './curveContacts';
import {
  closestCurvePoint,
  curveEndpointIds,
  evaluateCurvePoint,
  rationalBezierSpans,
  rationalCurveData,
  type RationalCurveData,
} from './curves';
import { pointEquivalence } from './pointEquivalence';
import { rationalCurveInterval } from './split';
import { isOwnedSplineHandle, withSplineHandleSegments } from './splineHandles';
import { CAD_GEOMETRY_TOLERANCE } from './tolerances';
import type {
  CadBezierEntity,
  CadConicEntity,
  CadConstraint,
  CadEntity,
  CadPoint,
  CadPointEntity,
  CadSketch,
  CadSplineEntity,
} from './types';
import type { CadExtendOptions, CadExtendResult } from './extend';

export type RationalOpenCurve = CadConicEntity | CadBezierEntity | CadSplineEntity;
type Homogeneous = [number, number, number];
type BuildResultFn = (
  before: CadSketch,
  next: CadSketch,
  options: CadExtendOptions,
  kind: 'extend' | 'delete' | 'circle',
  extra?: { point?: CadPoint; pointId?: string; boundaryId?: string }
) => CadExtendResult;

export interface ExtendContact {
  point: CadPoint;
  distance: number;
  boundaryIds: string[];
  pointId?: string;
}

const epsilon = CAD_GEOMETRY_TOLERANCE;
const weightEpsilon = epsilon;
const splineMaxPoles = 384;
const splineMaxFitPoints = 66;
const phi = (Math.sqrt(5) - 1) / 2;
const distance = (a: CadPoint, b: CadPoint) => Math.hypot(a.x - b.x, a.y - b.y);
const finite = (p: CadPoint) => Number.isFinite(p.x) && Number.isFinite(p.y);
const xy = (h: Homogeneous): CadPoint => ({ x: h[0] / h[2], y: h[1] / h[2] });

function splitHomogeneous(hull: readonly Homogeneous[], t: number): [Homogeneous[], Homogeneous[]] {
  let row = hull.map(p => [...p] as Homogeneous);
  const left: Homogeneous[] = [row[0]!];
  const right: Homogeneous[] = [row.at(-1)!];
  while (row.length > 1) {
    row = row
      .slice(0, -1)
      .map((p, i) => [p[0] * (1 - t) + row[i + 1]![0]! * t, p[1] * (1 - t) + row[i + 1]![1]! * t, p[2] * (1 - t) + row[i + 1]![2]! * t]);
    left.push(row[0]!);
    right.unshift(row.at(-1)!);
  }
  return [left, right];
}

function evalHomogeneous(hull: readonly Homogeneous[], t: number): Homogeneous {
  let row = hull.map(p => [...p] as Homogeneous);
  while (row.length > 1) {
    row = row
      .slice(0, -1)
      .map((p, i) => [p[0] * (1 - t) + row[i + 1]![0]! * t, p[1] * (1 - t) + row[i + 1]![1]! * t, p[2] * (1 - t) + row[i + 1]![2]! * t]);
  }
  return row[0]!;
}

function reparameterizeHomogeneous(hull: readonly Homogeneous[], from: number, to: number): Homogeneous[] {
  if (from === 0 && to === 1) return hull.map(p => [...p] as Homogeneous);
  const [lo, hi, reversed] = from <= to ? [from, to, false] : [to, from, true];
  const span =
    lo >= 0.5 || hi > 1
      ? splitHomogeneous(splitHomogeneous(hull, hi)[0], lo / hi)[1]
      : splitHomogeneous(splitHomogeneous(hull, lo)[1], (hi - lo) / (1 - lo))[0];
  return reversed ? span.reverse() : span;
}

function bisectValid(validBound: number, invalidBound: number, isValid: (u: number) => boolean): number {
  let ok = validBound;
  let bad = invalidBound;
  for (let i = 0; i < 40; i++) {
    const mid = 0.5 * (ok + bad);
    if (isValid(mid)) ok = mid;
    else bad = mid;
  }
  return ok;
}

function goldenMin(aInit: number, bInit: number, score: (u: number) => number): number {
  let a = aInit;
  let b = bInit;
  let c = b - phi * (b - a);
  let d = a + phi * (b - a);
  let fc = score(c);
  let fd = score(d);
  for (let i = 0; i < 42; i++) {
    if (!Number.isFinite(fc) || !Number.isFinite(fd)) break;
    if (fc < fd) {
      b = d;
      d = c;
      fd = fc;
      c = b - phi * (b - a);
      fc = score(c);
    } else {
      a = c;
      c = d;
      fc = fd;
      d = a + phi * (b - a);
      fd = score(d);
    }
  }
  return 0.5 * (a + b);
}

function conicPoles(conic: CadConicEntity, points: ReadonlyMap<string, CadPointEntity>): Homogeneous[] {
  const s = points.get(conic.startId)!;
  const c = points.get(conic.controlId)!;
  const e = points.get(conic.endId)!;
  const w1 = conic.rho / (1 - conic.rho);
  return [
    [s.x, s.y, 1],
    [c.x * w1, c.y * w1, w1],
    [e.x, e.y, 1],
  ];
}

function conicBlossom(poles: readonly Homogeneous[], u: number, v: number): Homogeneous {
  const a = (1 - u) * (1 - v);
  const b = (1 - u) * v + u * (1 - v);
  const c = u * v;
  return [
    a * poles[0]![0] + b * poles[1]![0] + c * poles[2]![0],
    a * poles[0]![1] + b * poles[1]![1] + c * poles[2]![1],
    a * poles[0]![2] + b * poles[1]![2] + c * poles[2]![2],
  ];
}

function conicSubinterval(poles: readonly Homogeneous[], a: number, b: number) {
  const q0 = conicBlossom(poles, a, a);
  const q1 = conicBlossom(poles, a, b);
  const q2 = conicBlossom(poles, b, b);
  if (![q0, q1, q2].every(q => q.every(Number.isFinite) && q[2] > weightEpsilon)) return null;
  const w1Prime = q1[2] / Math.sqrt(q0[2] * q2[2]);
  const rho = w1Prime / (1 + w1Prime);
  if (!Number.isFinite(rho) || rho <= epsilon || rho >= 1 - epsilon) return null;
  return { rho, q0, q1, q2 };
}

/** Single-branch positive-weight domain `(uMin, uMax)` containing `[0, 1]` for a conic. */
function conicSingleBranchDomain(rho: number, strictMargin: boolean): { uMin: number; uMax: number } {
  const w1 = rho / (1 - rho);
  if (Math.abs(w1 - 1) <= 1e-12) return { uMin: -Infinity, uMax: Infinity };
  const validAt = (u: number, endSide: boolean) => {
    const w = (1 - u) * (1 - u) + 2 * u * (1 - u) * w1 + u * u;
    const q1w = endSide ? 1 - u * (1 - w1) : w1 + u * (1 - w1);
    const rhop = q1w / (q1w + Math.sqrt(Math.max(1e-18, w)));
    return w > 2 * weightEpsilon && q1w > 2 * weightEpsilon && rhop > 2 * epsilon && rhop < 1 - 2 * epsilon;
  };
  if (w1 > 1) {
    const halfSpan = 0.5 * Math.sqrt((w1 + 1) / (w1 - 1));
    const wTarget = strictMargin ? 4 * weightEpsilon : 1e-10;
    const maxOffset = Math.sqrt(Math.max(0, ((w1 + 1) / 2 - wTarget) / (2 * (w1 - 1))));
    const safeOffset = Math.min(halfSpan * (1 - 1e-10), maxOffset);
    const rawMin = Math.max(0.5 - halfSpan + 1e-10, 0.5 - safeOffset);
    const rawMax = Math.min(0.5 + halfSpan - 1e-10, 0.5 + safeOffset);
    return strictMargin
      ? { uMin: bisectValid(0, rawMin, u => validAt(u, false)), uMax: bisectValid(1, rawMax, u => validAt(u, true)) }
      : { uMin: rawMin, uMax: rawMax };
  }
  const pad = 1e-10 / (1 - w1);
  const rawMin = -w1 / (1 - w1) + pad;
  const rawMax = 1 / (1 - w1) - pad;
  return strictMargin
    ? { uMin: bisectValid(0, rawMin, u => validAt(u, false)), uMax: bisectValid(1, rawMax, u => validAt(u, true)) }
    : { uMin: rawMin, uMax: rawMax };
}

function ensureClampedSplineData(data: RationalCurveData): RationalCurveData {
  const d = data.degree;
  const lo = data.knots[d]!;
  const hi = data.knots[data.poles.length]!;
  const clampedStart = data.knots.slice(0, d + 1).every(k => Math.abs(k - lo) <= 1e-12);
  const clampedEnd = data.knots.slice(-d - 1).every(k => Math.abs(k - hi) <= 1e-12);
  return clampedStart && clampedEnd ? { ...data, knots: data.knots.map(k => (k - lo) / (hi - lo)) } : rationalCurveInterval(data, 0, 1);
}

interface UnclampedRationalModel {
  kind: 'conic' | 'bezier' | 'spline';
  isBoundedEllipseConic?: boolean;
  domainMin: number;
  domainMax: number;
  strictMin: number;
  strictMax: number;
  evaluate: (u: number) => CadPoint | null;
  tangent: (u: number) => CadPoint | null;
  buildSegment: (from: number, to: number) => { curve: RationalOpenCurve; points: Map<string, CadPointEntity> } | null;
  clampedSpline?: RationalCurveData;
  splineFirstSpan?: { controls: Homogeneous[]; start: number; end: number };
  splineLastSpan?: { controls: Homogeneous[]; start: number; end: number };
  conicPoles?: Homogeneous[];
  bezierPoles?: Homogeneous[];
}

function tempPointsFor(pts: readonly CadPoint[]) {
  const map = new Map<string, CadPointEntity>();
  const ids = pts.map(pt => {
    const id = newCadId();
    map.set(id, { id, type: 'point', ...pt });
    return id;
  });
  return { map, ids };
}

function createUnclampedModel(source: RationalOpenCurve, points: ReadonlyMap<string, CadPointEntity>): UnclampedRationalModel | null {
  if (source.type === 'conic') {
    if (!Number.isFinite(source.rho) || source.rho <= 0 || source.rho >= 1) return null;
    const poles = conicPoles(source, points);
    const searchDom = conicSingleBranchDomain(source.rho, false);
    const strictDom = conicSingleBranchDomain(source.rho, true);
    return {
      kind: 'conic',
      isBoundedEllipseConic: source.rho < 0.5,
      domainMin: searchDom.uMin,
      domainMax: searchDom.uMax,
      strictMin: strictDom.uMin,
      strictMax: strictDom.uMax,
      conicPoles: poles,
      evaluate: u => {
        if (u < searchDom.uMin || u > searchDom.uMax) return null;
        const h = conicBlossom(poles, u, u);
        if (!h.every(Number.isFinite) || h[2] <= 1e-12) return null;
        const p = xy(h);
        return finite(p) ? p : null;
      },
      tangent: u => {
        if (u < searchDom.uMin || u > searchDom.uMax) return null;
        const h = conicBlossom(poles, u, u);
        if (h[2] <= 1e-12) return null;
        const d: Homogeneous = [
          2 * ((1 - u) * (poles[1]![0] - poles[0]![0]) + u * (poles[2]![0] - poles[1]![0])),
          2 * ((1 - u) * (poles[1]![1] - poles[0]![1]) + u * (poles[2]![1] - poles[1]![1])),
          2 * ((1 - u) * (poles[1]![2] - poles[0]![2]) + u * (poles[2]![2] - poles[1]![2])),
        ];
        return { x: (d[0] * h[2] - h[0] * d[2]) / (h[2] * h[2]), y: (d[1] * h[2] - h[1] * d[2]) / (h[2] * h[2]) };
      },
      buildSegment: (from, to) => {
        const a = Math.max(strictDom.uMin, Math.min(strictDom.uMax, from));
        const b = Math.max(strictDom.uMin, Math.min(strictDom.uMax, to));
        if (Math.abs(b - a) <= 1e-12) return null;
        const sub = conicSubinterval(poles, a, b);
        if (!sub) return null;
        const pts = [xy(sub.q0), xy(sub.q1), xy(sub.q2)];
        if (pts.some(p => !finite(p)) || pts.every(p => distance(p, pts[0]!) <= epsilon)) return null;
        const { map, ids } = tempPointsFor(pts);
        return {
          curve: { id: newCadId(), type: 'conic', startId: ids[0]!, endId: ids[2]!, controlId: ids[1]!, rho: sub.rho },
          points: map,
        };
      },
    };
  }
  if (source.type === 'bezier') {
    if (source.controlPointIds.length < 2 || source.controlPointIds.length > 16) return null;
    const poles: Homogeneous[] = source.controlPointIds.map(id => {
      const p = points.get(id)!;
      return [p.x, p.y, 1];
    });
    return {
      kind: 'bezier',
      domainMin: -Infinity,
      domainMax: Infinity,
      strictMin: -Infinity,
      strictMax: Infinity,
      bezierPoles: poles,
      evaluate: u => {
        const h = evalHomogeneous(poles, u);
        const p = { x: h[0], y: h[1] };
        return finite(p) ? p : null;
      },
      tangent: u => {
        const d = poles.length - 1;
        const diff: Homogeneous[] = poles.slice(0, -1).map((p, i) => [d * (poles[i + 1]![0] - p[0]), d * (poles[i + 1]![1] - p[1]), 1]);
        const h = diff.length === 1 ? diff[0]! : evalHomogeneous(diff, u);
        return Number.isFinite(h[0]) && Number.isFinite(h[1]) ? { x: h[0], y: h[1] } : null;
      },
      buildSegment: (from, to) => {
        if (Math.abs(to - from) <= 1e-12) return null;
        const pts = reparameterizeHomogeneous(poles, from, to).map(c => ({ x: c[0], y: c[1] }));
        if (pts.some(p => !finite(p)) || pts.every(p => distance(p, pts[0]!) <= epsilon)) return null;
        const { map, ids } = tempPointsFor(pts);
        return { curve: { id: newCadId(), type: 'bezier', startId: ids[0]!, endId: ids.at(-1)!, controlPointIds: ids }, points: map };
      },
    };
  }
  const clamped = ensureClampedSplineData(rationalCurveData(source, points));
  const spans = rationalBezierSpans(clamped);
  if (!spans.length) return null;
  const firstSpan = spans[0]!;
  const lastSpan = spans.at(-1)!;
  const spanValid = (controls: readonly Homogeneous[], from: number, to: number) =>
    reparameterizeHomogeneous(controls, from, to).every(h => h.every(Number.isFinite) && h[2] > 2 * weightEpsilon);
  let strictMin = -Infinity;
  let strictMax = Infinity;
  if (lastSpan.controls.some(h => Math.abs(h[2] - lastSpan.controls[0]![2]) > 1e-9)) {
    let hi = 64;
    while (hi < 4096 && spanValid(lastSpan.controls, 1, (hi - lastSpan.start) / (1 - lastSpan.start))) hi *= 2;
    if (!spanValid(lastSpan.controls, 1, (hi - lastSpan.start) / (1 - lastSpan.start)))
      strictMax = bisectValid(1, hi, u => spanValid(lastSpan.controls, 1, (u - lastSpan.start) / (1 - lastSpan.start)));
  }
  if (firstSpan.controls.some(h => Math.abs(h[2] - firstSpan.controls[0]![2]) > 1e-9)) {
    let lo = -64;
    while (lo > -4096 && spanValid(firstSpan.controls, lo / firstSpan.end, 0)) lo *= 2;
    if (!spanValid(firstSpan.controls, lo / firstSpan.end, 0))
      strictMin = bisectValid(0, lo, u => spanValid(firstSpan.controls, u / firstSpan.end, 0));
  }
  return {
    kind: 'spline',
    domainMin: strictMin,
    domainMax: strictMax,
    strictMin,
    strictMax,
    clampedSpline: clamped,
    splineFirstSpan: firstSpan,
    splineLastSpan: lastSpan,
    evaluate: u => {
      if (u < strictMin || u > strictMax) return null;
      if (u >= 0 && u <= 1) {
        const p = evaluateCurvePoint(source, points, u);
        return finite(p) ? p : null;
      }
      const h =
        u > 1
          ? evalHomogeneous(lastSpan.controls, (u - lastSpan.start) / (1 - lastSpan.start))
          : evalHomogeneous(firstSpan.controls, u / firstSpan.end);
      if (!h.every(Number.isFinite) || h[2] <= weightEpsilon) return null;
      const p = xy(h);
      return finite(p) ? p : null;
    },
    tangent: u => {
      if (u < strictMin || u > strictMax) return null;
      const span = u > 1 ? lastSpan : firstSpan;
      const s = u > 1 ? (u - span.start) / (1 - span.start) : u / span.end;
      const scale = u > 1 ? 1 / (1 - span.start) : 1 / span.end;
      const d = span.controls.length - 1;
      const h = evalHomogeneous(span.controls, s);
      if (h[2] <= weightEpsilon) return null;
      const deriv: Homogeneous[] = span.controls
        .slice(0, -1)
        .map((p, i) => [
          d * (span.controls[i + 1]![0] - p[0]),
          d * (span.controls[i + 1]![1] - p[1]),
          d * (span.controls[i + 1]![2] - p[2]),
        ]);
      const dh = deriv.length === 1 ? deriv[0]! : evalHomogeneous(deriv, s);
      return { x: ((dh[0] * h[2] - h[0] * dh[2]) / (h[2] * h[2])) * scale, y: ((dh[1] * h[2] - h[1] * dh[2]) / (h[2] * h[2])) * scale };
    },
    buildSegment: (from, to) => {
      if (Math.abs(to - from) <= 1e-12) return null;
      const lo = Math.min(from, to);
      const hi = Math.max(from, to);
      let data: RationalCurveData;
      if (lo >= 0 && hi <= 1) {
        data = rationalCurveInterval(clamped, lo, hi);
        if (from > to)
          data = {
            degree: data.degree,
            poles: [...data.poles].reverse(),
            weights: [...data.weights].reverse(),
            knots: [...data.knots].reverse().map(k => 1 - k),
          };
      } else if (lo >= 1 || hi <= 0) {
        const span = lo >= 1 ? lastSpan : firstSpan;
        const a = lo >= 1 ? (from - span.start) / (1 - span.start) : from / span.end;
        const b = lo >= 1 ? (to - span.start) / (1 - span.start) : to / span.end;
        const controls = reparameterizeHomogeneous(span.controls, a, b);
        if (controls.some(h => h[2] <= 2 * weightEpsilon)) return null;
        const d = clamped.degree;
        data = {
          degree: d,
          poles: controls.map(xy),
          weights: controls.map(h => h[2]),
          knots: [...Array(d + 1).fill(0), ...Array(d + 1).fill(1)],
        };
      } else return null;
      if (data.poles.some(p => !finite(p)) || data.poles.every(p => distance(p, data.poles[0]!) <= epsilon)) return null;
      const { map, ids } = tempPointsFor(data.poles);
      return {
        curve: {
          id: newCadId(),
          type: 'spline',
          startId: ids[0]!,
          endId: ids.at(-1)!,
          controlPointIds: ids,
          fitPointIds: [ids[0]!, ids.at(-1)!],
          fitParameters: [0, 1],
          degree: data.degree,
          knots: data.knots,
          weights: data.weights,
        },
        points: map,
      };
    },
  };
}

function sketchExtent(sketch: CadSketch, target: CadPoint): number {
  let minX = target.x,
    maxX = target.x,
    minY = target.y,
    maxY = target.y;
  for (const e of sketch.entities) {
    if (e.type === 'point' && finite(e)) {
      minX = Math.min(minX, e.x);
      maxX = Math.max(maxX, e.x);
      minY = Math.min(minY, e.y);
      maxY = Math.max(maxY, e.y);
    }
  }
  return Math.max(100, Math.hypot(maxX - minX, maxY - minY) * 2);
}

function findClosestUnclampedParameter(
  model: UnclampedRationalModel,
  end: 'start' | 'end',
  target: CadPoint,
  moving: CadPoint,
  maxReach: number
): { u: number; point: CadPoint; dist: number } | null {
  const targetDist = distance(moving, target);
  const reach = Math.max(maxReach, targetDist * 4, 50);
  const expand = (start: number, cap: number, sign: 1 | -1) => {
    let u = start;
    let step = 0.25;
    while (sign > 0 ? u < cap : u > cap) {
      const next = sign > 0 ? Math.min(cap, u + step) : Math.max(cap, u - step);
      const pt = model.evaluate(next);
      if (!pt) break;
      u = next;
      if (distance(pt, moving) > reach && distance(pt, target) > targetDist + reach) break;
      step *= 2;
    }
    return u;
  };
  const uLo = end === 'start' ? expand(0, Number.isFinite(model.domainMin) ? model.domainMin : -64, -1) : 0;
  const uHi = end === 'end' ? expand(1, Number.isFinite(model.domainMax) ? model.domainMax : 64, 1) : 1;
  const sampleEval = (u: number) => {
    const p = model.evaluate(u);
    return p ? { u, point: p, dist: distance(p, target) } : null;
  };
  const steps = 256;
  const samples = Array.from({ length: steps + 1 }, (_, i) => sampleEval(uLo + ((uHi - uLo) * i) / steps));
  let best: { u: number; point: CadPoint; dist: number } | null = null;
  for (let i = 0; i <= steps; i++) {
    const s = samples[i];
    if (!s) continue;
    if (!best || s.dist < best.dist) best = s;
    const prev = i > 0 ? samples[i - 1] : null;
    const next = i < steps ? samples[i + 1] : null;
    if ((prev && s.dist > prev.dist) || (next && s.dist > next.dist)) continue;
    const refined = sampleEval(goldenMin(prev ? prev.u : uLo, next ? next.u : uHi, u => sampleEval(u)?.dist ?? Infinity));
    if (refined && (!best || refined.dist < best.dist)) best = refined;
  }
  return best;
}

function boundaryBounds(boundary: CadEntity, points: ReadonlyMap<string, CadPointEntity>) {
  if (boundary.type === 'point') return { x0: boundary.x, x1: boundary.x, y0: boundary.y, y1: boundary.y };
  if (boundary.type === 'arc' || boundary.type === 'circle') {
    const c = points.get(boundary.centerId);
    if (!c || !finite(c) || !Number.isFinite(boundary.radius) || boundary.radius <= epsilon)
      throw new Error('Repair the boundary geometry before extending.');
    return { x0: c.x - boundary.radius, x1: c.x + boundary.radius, y0: c.y - boundary.radius, y1: c.y + boundary.radius };
  }
  const refs = entityPointIds(boundary).map(id => points.get(id));
  if (!refs.length || refs.some(p => !p || !finite(p))) throw new Error('Repair the boundary geometry before extending.');
  const xs = refs.map(p => p!.x);
  const ys = refs.map(p => p!.y);
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}

function computeBoundaryExtensionLimit(
  model: UnclampedRationalModel,
  end: 'start' | 'end',
  moving: CadPoint,
  boundary: CadEntity,
  points: ReadonlyMap<string, CadPointEntity>
): number {
  const box = boundaryBounds(boundary, points);
  const cx = 0.5 * (box.x0 + box.x1);
  const cy = 0.5 * (box.y0 + box.y1);
  const radius = Math.hypot(box.x1 - box.x0, box.y1 - box.y0) * 0.5 + Math.max(1, epsilon * 10);
  const maxDist = Math.max(distance(moving, { x: cx, y: cy }) + radius, radius * 2);
  const sign = end === 'end' ? 1 : -1;
  const bound = end === 'end' ? model.strictMax : model.strictMin;
  const cap = Number.isFinite(bound) ? bound : sign * 64;
  if (model.isBoundedEllipseConic && Number.isFinite(bound) && Math.abs(bound) <= 64) return bound;
  let u = end === 'end' ? 1 : 0;
  let step = Number.isFinite(bound) ? Math.min(0.5, Math.max(1e-4, Math.abs(cap - u) * 0.05)) : 0.5;
  while (sign > 0 ? u < cap : u > cap) {
    const next = sign > 0 ? Math.min(cap, u + step) : Math.max(cap, u - step);
    const pt = model.evaluate(next);
    if (!pt) break;
    u = next;
    const tan = model.tangent(u);
    const away = tan ? (pt.x - cx) * (sign * tan.x) + (pt.y - cy) * (sign * tan.y) > 0 : false;
    if ((model.kind === 'conic' || Math.abs(u) >= 4) && away && distance(pt, { x: cx, y: cy }) > maxDist * 2.5) break;
    step *= 2;
  }
  return u;
}

function deleteRationalCurve(
  sketch: CadSketch,
  source: RationalOpenCurve,
  options: CadExtendOptions,
  target: CadPoint,
  buildResult: BuildResultFn
): CadExtendResult {
  const next = structuredClone(sketch);
  const obsoleteHandles = new Set(sketch.entities.filter(e => isOwnedSplineHandle(e) && e.owner.splineId === source.id).map(e => e.id));
  next.entities = next.entities.filter(e => e.id !== source.id && !obsoleteHandles.has(e.id));
  const equivalent = pointEquivalence(sketch.constraints);
  const used = equivalent.expand(next.entities.flatMap(entityPointIds));
  const formerlyOwned = new Set(entityPointIds(source));
  const removed = new Set(
    next.entities
      .filter(
        e => e.type === 'point' && formerlyOwned.has(e.id) && !e.standalone && !e.fixed && e.id !== originId(sketch) && !used.has(e.id)
      )
      .map(e => e.id)
  );
  next.entities = next.entities.filter(e => !removed.has(e.id));
  next.constraints = next.constraints.filter(
    c => !constraintEntityIds(c).some(id => id === source.id || obsoleteHandles.has(id) || removed.has(id))
  );
  return buildResult(sketch, withSplineHandleSegments(next), options, 'delete', { point: target });
}

function applyRationalUpdate(
  sketch: CadSketch,
  source: RationalOpenCurve,
  model: UnclampedRationalModel,
  options: CadExtendOptions,
  uFinal: number,
  target: CadPoint,
  contact: ExtendContact | undefined,
  buildResult: BuildResultFn
): CadExtendResult {
  const points = new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(pt => [pt.id, pt]));
  const oldMovingId = options.end === 'start' ? source.startId : source.endId;
  const fixedEndId = options.end === 'start' ? source.endId : source.startId;
  const equivalent = pointEquivalence(sketch.constraints);
  const from = options.end === 'end' ? 0 : uFinal;
  const to = options.end === 'end' ? uFinal : 1;
  if (to - from <= 1e-9) return { ok: false, message: 'Choose a different endpoint position.' };

  const next = structuredClone(sketch);
  const obsoleteHandles = new Set(sketch.entities.filter(e => isOwnedSplineHandle(e) && e.owner.splineId === source.id).map(e => e.id));
  if (obsoleteHandles.size) next.entities = next.entities.filter(e => !obsoleteHandles.has(e.id));

  let pointId: string;
  let attachCoincidentTo: string | undefined;
  const candidate = contact?.pointId ? points.get(contact.pointId) : undefined;
  if (candidate && !equivalent.equivalent(candidate.id, fixedEndId)) {
    pointId = candidate.id;
  } else {
    pointId = newCadId();
    next.entities.push({ id: pointId, type: 'point', x: target.x, y: target.y, standalone: false, construction: source.construction });
    if (candidate) attachCoincidentTo = candidate.id;
  }
  const newStartId = options.end === 'start' ? pointId : source.startId;
  const newEndId = options.end === 'end' ? pointId : source.endId;
  const newPoint = (pt: CadPoint) => {
    const id = newCadId();
    next.entities.push({ id, type: 'point', x: pt.x, y: pt.y, standalone: false, construction: true });
    return id;
  };

  let conicSub: ReturnType<typeof conicSubinterval> = null;
  let replacement: RationalOpenCurve;
  if (source.type === 'conic') {
    const sub = conicSubinterval(model.conicPoles!, from, to);
    if (!sub) {
      return {
        ok: false,
        message:
          source.rho < 0.5
            ? 'A single conic cannot extend to or past 180°.'
            : 'This conic extension approaches or crosses a hyperbola asymptote.',
      };
    }
    conicSub = sub;
    const newCtrlPt = xy(sub.q1);
    if (!finite(newCtrlPt)) return { ok: false, message: 'This conic extension produces non-finite geometry.' };
    const oldCtrl = points.get(source.controlId)!;
    const ctrlUsedElsewhere =
      sketch.entities.some(e => e.id !== source.id && entityPointIds(e).includes(source.controlId)) ||
      sketch.constraints.some(c => constraintEntityIds(c).includes(source.controlId)) ||
      equivalent.expand([source.controlId]).size > 1;
    let controlId = source.controlId;
    if (oldCtrl.fixed || oldCtrl.standalone || oldCtrl.id === originId(sketch) || ctrlUsedElsewhere) {
      controlId = newPoint(newCtrlPt);
    } else {
      next.entities = next.entities.map(e =>
        e.id === source.controlId && e.type === 'point' ? { ...e, x: newCtrlPt.x, y: newCtrlPt.y } : e
      );
    }
    replacement = { ...source, startId: newStartId, endId: newEndId, controlId, rho: sub.rho };
  } else if (source.type === 'bezier') {
    if (model.bezierPoles!.length > 16) return { ok: false, message: 'Bézier degree cannot exceed 15.' };
    const pts = reparameterizeHomogeneous(model.bezierPoles!, from, to).map(c => ({ x: c[0], y: c[1] }));
    if (pts.some(p => !finite(p))) return { ok: false, message: 'This Bézier extension produces non-finite geometry.' };
    const ids = pts.map((pt, i) => (i === 0 ? newStartId : i === pts.length - 1 ? newEndId : newPoint(pt)));
    replacement = { ...source, startId: newStartId, endId: newEndId, controlPointIds: ids };
  } else {
    const clamped = model.clampedSpline!;
    const d = clamped.degree;
    let poles: CadPoint[];
    let weights: number[];
    let knots: number[];
    if (from >= 0 && to <= 1) {
      const data = rationalCurveInterval(clamped, from, to);
      poles = data.poles;
      weights = data.weights;
      knots = data.knots;
    } else {
      const extendEnd = to > 1;
      const span = extendEnd ? model.splineLastSpan! : model.splineFirstSpan!;
      const extControls = extendEnd
        ? reparameterizeHomogeneous(span.controls, 1, (to - span.start) / (1 - span.start))
        : reparameterizeHomogeneous(span.controls, from / span.end, 0);
      if (extControls.some(h => !h.every(Number.isFinite) || h[2] <= weightEpsilon)) {
        return { ok: false, message: 'This spline extension exceeds positive-weight bounds.' };
      }
      const scale = (extendEnd ? clamped.weights.at(-1)! : clamped.weights[0]!) / (extendEnd ? extControls[0]![2] : extControls.at(-1)![2]);
      const added = (extendEnd ? extControls.slice(1) : extControls.slice(0, -1)).map(
        (h): Homogeneous => [h[0] * scale, h[1] * scale, h[2] * scale]
      );
      poles = extendEnd ? [...clamped.poles, ...added.map(xy)] : [...added.map(xy), ...clamped.poles];
      weights = extendEnd ? [...clamped.weights, ...added.map(h => h[2])] : [...added.map(h => h[2]), ...clamped.weights];
      knots = extendEnd
        ? [...clamped.knots.slice(0, -1), ...Array(d + 1).fill(to)].map(k => k / to)
        : [...Array(d + 1).fill(from), ...clamped.knots.slice(1)].map(k => (k - from) / (1 - from));
    }
    if (poles.length > splineMaxPoles) return { ok: false, message: `This spline extension exceeds the ${splineMaxPoles}-pole limit.` };
    if (poles.some(p => !finite(p)) || weights.some(w => !Number.isFinite(w) || w <= weightEpsilon)) {
      return { ok: false, message: 'This spline extension produces non-finite or non-positive weights.' };
    }
    const controlPointIds = poles.map((pt, i) => (i === 0 ? newStartId : i === poles.length - 1 ? newEndId : newPoint(pt)));
    const fits: { id: string; t: number }[] = [{ id: newStartId, t: 0 }];
    const interior = source.fitPointIds
      .slice(1, -1)
      .map((fitId, idx) => ({ id: fitId, oldT: source.fitParameters[idx + 1]! }))
      .filter(({ id, oldT }) => id !== newStartId && id !== newEndId && oldT > from + 1e-12 && oldT < to - 1e-12)
      .map(({ id, oldT }) => ({ id, t: (oldT - from) / (to - from) }))
      .filter(fit => fit.t > 1e-8 && fit.t < 1 - 1e-8)
      .sort((a, b) => a.t - b.t);
    for (const fit of interior) if (fit.t > fits.at(-1)!.t + 1e-12) fits.push(fit);
    fits.push({ id: newEndId, t: 1 });
    if (fits.length > splineMaxFitPoints) return { ok: false, message: `This spline exceeds the ${splineMaxFitPoints}-fit-point limit.` };
    replacement = {
      ...source,
      startId: newStartId,
      endId: newEndId,
      controlPointIds,
      fitPointIds: fits.map(f => f.id),
      fitParameters: fits.map(f => f.t),
      degree: d,
      knots,
      weights,
    };
  }

  next.entities = next.entities.map(entity => (entity.id === source.id ? replacement : entity));
  if (attachCoincidentTo) next.constraints.push({ id: newCadId(), type: 'coincident', pointAId: pointId, pointBId: attachCoincidentTo });

  const remapParam = (t: number): number => {
    const s = (t - from) / (to - from);
    if (s <= 0) return 0;
    if (s >= 1) return 1;
    if (!conicSub) return s;
    const sw0 = Math.sqrt(conicSub.q0[2]);
    const sw2 = Math.sqrt(conicSub.q2[2]);
    return (s * sw2) / ((1 - s) * sw0 + s * sw2);
  };

  next.constraints = next.constraints.flatMap((constraint): CadConstraint[] => {
    const refs = constraintEntityIds(constraint);
    if (refs.some(id => obsoleteHandles.has(id))) return [];
    if ('sourceEntityId' in constraint && constraint.sourceEntityId === source.id) return [];
    if (constraint.type === 'offset' && refs.includes(source.id)) return [];
    if (constraint.type === 'pointOnCurve' && constraint.entityId === source.id) {
      if (equivalent.equivalent(constraint.pointId, newStartId) || equivalent.equivalent(constraint.pointId, newEndId)) return [];
      const mapped = (constraint.parameter - from) / (to - from);
      if (mapped < -1e-8 || mapped > 1 + 1e-8) return [];
      return [{ ...constraint, parameter: Math.max(0, Math.min(1, remapParam(constraint.parameter))) }];
    }
    if (constraint.type === 'tangent' && [constraint.entityAId, constraint.entityBId].includes(source.id)) {
      const other = sketch.entities.find(
        entity => entity.id === (constraint.entityAId === source.id ? constraint.entityBId : constraint.entityAId)
      );
      if (other && !equivalent.match(curveEndpointIds(replacement), curveEndpointIds(other))) return [];
    }
    return [constraint];
  });

  const formerlyOwned = new Set(entityPointIds(source));
  const used = equivalent.expand(next.entities.flatMap(entityPointIds));
  const removed = new Set(
    next.entities
      .filter(
        e => e.type === 'point' && formerlyOwned.has(e.id) && !used.has(e.id) && !e.standalone && !e.fixed && e.id !== originId(sketch)
      )
      .map(e => e.id)
  );
  next.entities = next.entities.filter(e => !removed.has(e.id));
  next.constraints = next.constraints.filter(c => !constraintEntityIds(c).some(id => removed.has(id)));

  const nextPoints = new Map(next.entities.filter((e): e is CadPointEntity => e.type === 'point').map(pt => [pt.id, pt]));
  if (contact) {
    for (const boundaryId of contact.boundaryIds) {
      const boundary = sketch.entities.find(e => e.id === boundaryId);
      if (!boundary || boundary.type === 'point' || curveEndpointIds(boundary).includes(pointId)) continue;
      const relation = constraintForCurveContact(pointId, boundary, nextPoints, target);
      if (!next.constraints.some(c => c.type === relation.type && 'pointId' in c && c.pointId === pointId && c.entityId === boundaryId)) {
        next.constraints.push({ id: newCadId(), ...relation });
      }
    }
  }

  const oldParam = remapParam(options.end === 'end' ? 1 : 0);
  if (
    oldParam > 1e-8 &&
    oldParam < 1 - 1e-8 &&
    !removed.has(oldMovingId) &&
    next.entities.some(e => e.id === oldMovingId) &&
    !curveEndpointIds(replacement).some(id => equivalent.equivalent(id, oldMovingId)) &&
    !next.constraints.some(c => c.type === 'pointOnCurve' && c.pointId === oldMovingId && c.entityId === source.id)
  ) {
    next.constraints.push({ id: newCadId(), type: 'pointOnCurve', pointId: oldMovingId, entityId: source.id, parameter: oldParam });
  }

  return buildResult(sketch, withSplineHandleSegments(next), options, 'extend', {
    point: target,
    pointId,
    ...(contact && { boundaryId: contact.boundaryIds.includes(options.boundaryId ?? '') ? options.boundaryId : contact.boundaryIds[0] }),
  });
}

/** Extend or shorten an open conic, Bezier, or open spline along its exact unclamped continuation. */
export function extendRationalCurve(
  sketch: CadSketch,
  source: RationalOpenCurve,
  options: CadExtendOptions,
  points: ReadonlyMap<string, CadPointEntity>,
  moving: CadPoint,
  boundary: CadEntity | undefined,
  findFirstContact: (
    sketch: CadSketch,
    source: Exclude<CadEntity, { type: 'point' }>,
    points: ReadonlyMap<string, CadPointEntity>,
    maximum: number,
    contacts: (candidate: CadEntity) => CadPoint[],
    progress: (point: CadPoint) => number,
    preferred?: string
  ) => ExtendContact | undefined,
  buildResult: BuildResultFn
): CadExtendResult {
  const model = createUnclampedModel(source, points);
  if (!model) return { ok: false, message: 'Repair this curve’s parameters before extending.' };

  const closest = findClosestUnclampedParameter(model, options.end, options.target, moving, sketchExtent(sketch, options.target));
  if (!closest) return { ok: false, message: 'Choose a valid target along the curve continuation.' };

  if (!boundary) {
    if ((options.end === 'end' && closest.u <= epsilon) || (options.end === 'start' && closest.u >= 1 - epsilon)) {
      return deleteRationalCurve(sketch, source, options, closest.point, buildResult);
    }
    if (distance(closest.point, moving) <= epsilon) return { ok: false, message: 'Choose a different endpoint position.' };
  }

  const buildProbe = (from: number, to: number) => {
    const probe = model.buildSegment(from, to);
    if (!probe) return null;
    let span = 0;
    let prev = moving;
    for (let i = 1; i <= 16; i++) {
      const sPt = evaluateCurvePoint(probe.curve, probe.points, i / 16);
      span += distance(prev, sPt);
      prev = sPt;
    }
    span = Math.max(1, span);
    const sEps = Math.min(0.05, epsilon / span);
    const contacts = (candidate: CadEntity): CadPoint[] => {
      if (candidate.type === 'point') return closestCurvePoint(probe.curve, probe.points, candidate).distance <= epsilon ? [candidate] : [];
      const merged = new Map<string, CadPointEntity>([...points, ...probe.points]);
      const found = curveContacts(probe.curve, candidate, merged, epsilon);
      if (found.overlap) throw new Error('The boundary overlaps the extension support. Choose an isolated intersection.');
      return found.points;
    };
    const progress = (point: CadPoint): number => {
      if (distance(point, moving) <= epsilon) return 0;
      const s = closestCurvePoint(probe.curve, probe.points, point).parameter;
      return s <= sEps ? 0 : s * span;
    };
    return { from, to, probe, span, contacts, progress };
  };

  let chosen: ReturnType<typeof buildProbe> = null;
  let limit = 0;
  const segFrom = options.end === 'end' ? 1 : 0;
  if (boundary) {
    const tan = model.tangent(segFrom);
    const extending =
      Math.abs(closest.u - segFrom) <= 1e-6
        ? (tan ? ((options.target.x - moving.x) * tan.x + (options.target.y - moving.y) * tan.y) * (options.end === 'end' ? 1 : -1) : 1) >=
          0
        : options.end === 'end'
          ? closest.u > 1
          : closest.u < 0;
    const probeDir = (ext: boolean) => {
      const cand = buildProbe(
        segFrom,
        ext ? computeBoundaryExtensionLimit(model, options.end, moving, boundary, points) : options.end === 'end' ? 0 : 1
      );
      if (!cand) return null;
      const hits = cand
        .contacts(boundary)
        .map(pt => ({ point: pt, along: cand.progress(pt) }))
        .filter(c => c.along > epsilon && c.along <= cand.span + epsilon)
        .sort((a, b) => a.along - b.along);
      return hits.length ? { cand, along: hits[0]!.along } : null;
    };
    const found = probeDir(extending) ?? (!extending ? probeDir(true) : null);
    if (!found) return { ok: false, message: 'The selected boundary does not intersect this endpoint’s extension.' };
    chosen = found.cand;
    limit = found.along;
  } else {
    chosen = buildProbe(segFrom, closest.u);
    if (!chosen) return { ok: false, message: 'Choose a different endpoint position.' };
    limit = chosen.span;
  }

  const contact = findFirstContact(sketch, source, points, limit, chosen.contacts, chosen.progress, options.boundaryId);
  let uFinal = closest.u;
  let finalPoint = closest.point;
  if (contact) {
    const sContact = closestCurvePoint(chosen.probe.curve, chosen.probe.points, contact.point).parameter;
    const uGuess = chosen.from + sContact * (chosen.to - chosen.from);
    const margin = Math.max(1e-4, Math.abs(chosen.to - chosen.from) * 0.02);
    uFinal = goldenMin(
      Math.max(Math.min(chosen.from, chosen.to), uGuess - margin),
      Math.min(Math.max(chosen.from, chosen.to), uGuess + margin),
      u => {
        const p = model.evaluate(u);
        return p ? distance(p, contact.point) : Infinity;
      }
    );
    finalPoint = contact.point;
  } else if (boundary) {
    return { ok: false, message: 'The selected boundary does not intersect this endpoint’s extension.' };
  }

  if ((options.end === 'end' && uFinal <= epsilon) || (options.end === 'start' && uFinal >= 1 - epsilon)) {
    return deleteRationalCurve(sketch, source, options, finalPoint, buildResult);
  }
  return applyRationalUpdate(sketch, source, model, options, uFinal, finalPoint, contact, buildResult);
}
