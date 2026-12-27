import { entityPointIds, newCadId } from './document';
import { evaluateCurvePoint, rationalBezierSpans, rationalCurveData, type RationalCurveData } from './curves';
import { rationalCurveInterval } from './split';
import { CAD_GEOMETRY_TOLERANCE } from './tolerances';
import type { CadBezierEntity, CadConicEntity, CadEntity, CadPoint, CadPointEntity, CadSketch, CadSplineEntity } from './types';

export type RationalOpenCurve = CadConicEntity | CadBezierEntity | CadSplineEntity;
export type Homogeneous = [number, number, number];

export interface ExtendContact {
  point: CadPoint;
  distance: number;
  boundaryIds: string[];
  pointId?: string;
}

export const epsilon = CAD_GEOMETRY_TOLERANCE;
export const weightEpsilon = epsilon;
const phi = (Math.sqrt(5) - 1) / 2;
export const distance = (a: CadPoint, b: CadPoint) => Math.hypot(a.x - b.x, a.y - b.y);
export const finite = (p: CadPoint) => Number.isFinite(p.x) && Number.isFinite(p.y);
export const xy = (h: Homogeneous): CadPoint => ({ x: h[0] / h[2], y: h[1] / h[2] });

export function splitHomogeneous(hull: readonly Homogeneous[], t: number): [Homogeneous[], Homogeneous[]] {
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

export function evalHomogeneous(hull: readonly Homogeneous[], t: number): Homogeneous {
  let row = hull.map(p => [...p] as Homogeneous);
  while (row.length > 1) {
    row = row
      .slice(0, -1)
      .map((p, i) => [p[0] * (1 - t) + row[i + 1]![0]! * t, p[1] * (1 - t) + row[i + 1]![1]! * t, p[2] * (1 - t) + row[i + 1]![2]! * t]);
  }
  return row[0]!;
}

export function reparameterizeHomogeneous(hull: readonly Homogeneous[], from: number, to: number): Homogeneous[] {
  if (from === 0 && to === 1) return hull.map(p => [...p] as Homogeneous);
  const [lo, hi, reversed] = from <= to ? [from, to, false] : [to, from, true];
  const span =
    lo >= 0.5 || hi > 1
      ? splitHomogeneous(splitHomogeneous(hull, hi)[0], lo / hi)[1]
      : splitHomogeneous(splitHomogeneous(hull, lo)[1], (hi - lo) / (1 - lo))[0];
  return reversed ? span.reverse() : span;
}

export function bisectValid(validBound: number, invalidBound: number, isValid: (u: number) => boolean): number {
  let ok = validBound;
  let bad = invalidBound;
  for (let i = 0; i < 40; i++) {
    const mid = 0.5 * (ok + bad);
    if (isValid(mid)) ok = mid;
    else bad = mid;
  }
  return ok;
}

export function goldenMin(aInit: number, bInit: number, score: (u: number) => number): number {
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

export function conicSubinterval(poles: readonly Homogeneous[], a: number, b: number) {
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

export function ensureClampedSplineData(data: RationalCurveData): RationalCurveData {
  const d = data.degree;
  const lo = data.knots[d]!;
  const hi = data.knots[data.poles.length]!;
  const clampedStart = data.knots.slice(0, d + 1).every(k => Math.abs(k - lo) <= 1e-12);
  const clampedEnd = data.knots.slice(-d - 1).every(k => Math.abs(k - hi) <= 1e-12);
  return clampedStart && clampedEnd ? { ...data, knots: data.knots.map(k => (k - lo) / (hi - lo)) } : rationalCurveInterval(data, 0, 1);
}

export interface UnclampedRationalModel {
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

export function createUnclampedModel(
  source: RationalOpenCurve,
  points: ReadonlyMap<string, CadPointEntity>
): UnclampedRationalModel | null {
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

export function sketchExtent(sketch: CadSketch, target: CadPoint): number {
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

export function findClosestUnclampedParameter(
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

export function boundaryBounds(boundary: CadEntity, points: ReadonlyMap<string, CadPointEntity>) {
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

export function computeBoundaryExtensionLimit(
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
