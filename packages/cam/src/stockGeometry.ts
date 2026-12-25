import { difference, union, unionMany, type PathD, type PathsD, type Pt, type Vec3 } from './geom';
import { kEpsilon, kGridGuard, type Interval, type LoopBox, type Sweep } from './stockTypes';

const unitCircles = new Map<number, { ux: Float64Array; uy: Float64Array }>();
function getUnitCircle(count: number): { ux: Float64Array; uy: Float64Array } {
  let entry = unitCircles.get(count);
  if (!entry) {
    if (unitCircles.size >= 512) {
      const oldest = unitCircles.keys().next().value;
      if (oldest !== undefined) unitCircles.delete(oldest);
    }
    const ux = new Float64Array(count);
    const uy = new Float64Array(count);
    const step = (2 * Math.PI) / count;
    for (let i = 0; i < count; i++) {
      const a = i * step;
      ux[i] = Math.cos(a);
      uy[i] = Math.sin(a);
    }
    entry = { ux, uy };
    unitCircles.set(count, entry);
  }
  return entry;
}

function supportPair(nx: number, ny: number, tx: number, ty: number, ux: Float64Array, uy: Float64Array, count: number): [number, number] {
  const center = Math.round((Math.atan2(ny, nx) / (2 * Math.PI)) * count);
  let maxDot = -Infinity;
  for (let d = -2; d <= 2; d++) {
    const idx = (((center + d) % count) + count) % count;
    const dotN = nx * ux[idx]! + ny * uy[idx]!;
    if (dotN > maxDot) maxDot = dotN;
  }
  let minIdx = -1,
    maxIdx = -1,
    minT = Infinity,
    maxT = -Infinity;
  for (let d = -2; d <= 2; d++) {
    const idx = (((center + d) % count) + count) % count;
    if (nx * ux[idx]! + ny * uy[idx]! >= maxDot - 1e-12) {
      const dotT = tx * ux[idx]! + ty * uy[idx]!;
      if (dotT < minT) {
        minT = dotT;
        minIdx = idx;
      }
      if (dotT > maxT) {
        maxT = dotT;
        maxIdx = idx;
      }
    }
  }
  return [minIdx, maxIdx];
}

export function finitePoint(point: Vec3): void {
  if (point.length !== 3 || !Number.isFinite(point[0]) || !Number.isFinite(point[1]) || !Number.isFinite(point[2]))
    throw new Error('Stock paths require finite XYZ points');
}

export function positiveRadius(radius: number): void {
  if (!Number.isFinite(radius) || radius <= 0) throw new Error('Cutter radius must be positive and finite');
}

/** A polygon strictly inside a removed capsule, or outside a proposed cutter capsule. */
export function sweptCapsule(from: Pt, to: Pt, radius: number, tolerance = 0.01, side: 'inner' | 'outer' = 'outer'): PathD {
  positiveRadius(radius);
  if (!Number.isFinite(from.x + from.y + to.x + to.y) || !Number.isFinite(tolerance) || tolerance <= 0)
    throw new Error('Invalid swept-capsule geometry');
  const angle = Math.acos(Math.max(-1, Math.min(1, 1 - Math.min(tolerance, radius / 4) / radius)));
  const count = Math.max(12, Math.ceil(Math.PI / angle));
  if (count > 4096) throw new Error('Swept-capsule tolerance is below the supported geometry resolution');
  const adjusted = side === 'inner' ? Math.max(0, radius - kGridGuard) : radius / Math.cos(Math.PI / count) + kGridGuard;
  if (adjusted === 0) return [];
  const { ux, uy } = getUnitCircle(count);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len <= 1e-12) {
    const out: PathD = new Array(count);
    for (let i = 0; i < count; i++) out[i] = { x: from.x + adjusted * ux[i]!, y: from.y + adjusted * uy[i]! };
    return out;
  }
  const tx = dx / len;
  const ty = dy / len;
  const [kRFrom, kRTo] = supportPair(ty, -tx, tx, ty, ux, uy, count);
  const [kLFrom, kLTo] = supportPair(-ty, tx, tx, ty, ux, uy, count);
  const out: PathD = [];
  for (let k = kRTo; ; ) {
    out.push({ x: to.x + adjusted * ux[k]!, y: to.y + adjusted * uy[k]! });
    if (k === kLTo) break;
    k = k + 1 < count ? k + 1 : 0;
  }
  for (let k = kLFrom; ; ) {
    out.push({ x: from.x + adjusted * ux[k]!, y: from.y + adjusted * uy[k]! });
    if (k === kRFrom) break;
    k = k + 1 < count ? k + 1 : 0;
  }
  return out;
}

export function below(sweep: Sweep, z: number): Sweep | undefined {
  const fz = sweep.fz,
    tz = sweep.tz;
  if ((fz < tz ? fz : tz) > z) return undefined;
  if ((fz > tz ? fz : tz) <= z) return sweep;
  const t = (z - fz) / (tz - fz);
  const nx = sweep.fx + (sweep.tx - sweep.fx) * t;
  const ny = sweep.fy + (sweep.ty - sweep.fy) * t;
  return fz <= z ? { ...sweep, tx: nx, ty: ny, tz: z } : { ...sweep, fx: nx, fy: ny, fz: z };
}

export function materialEnvelope(region: PathsD): PathsD {
  const edgeCount = region.reduce((sum, path) => sum + path.length, 0);
  // Boundary tubes retain thin material that could otherwise disappear on polygon quantization.
  const guard = kGridGuard * (2 + Math.ceil(Math.log2(Math.max(1, edgeCount / 256))));
  const boundaries = region.flatMap(path =>
    path.map((point, i) => sweptCapsule(point, path[(i + 1) % path.length]!, guard, guard / 4, 'outer'))
  );
  return union(region, boundaries.length ? unionMany(boundaries) : []);
}

/** A strict interior protects raw inner boundaries, including islands smaller than the polygon coordinate grid. */
export function pocketInterior(region: PathsD): PathsD {
  const edgeCount = region.reduce((sum, path) => sum + path.length, 0);
  const guard = kGridGuard * (4 + Math.ceil(Math.log2(Math.max(1, edgeCount / 256))));
  const boundaries = region.flatMap(path =>
    path.map((point, i) => sweptCapsule(point, path[(i + 1) % path.length]!, guard, guard / 4, 'outer'))
  );
  return difference(region, boundaries.length ? unionMany(boundaries) : []);
}

export function boxOverlapsXY(ax: number, ay: number, bx: number, by: number, radius: number, sweep: Sweep): boolean {
  const reach = radius + sweep.radius;
  const fx = sweep.fx,
    fy = sweep.fy,
    tx = sweep.tx,
    ty = sweep.ty;
  const sx0 = fx < tx ? fx : tx;
  const sx1 = fx > tx ? fx : tx;
  const sy0 = fy < ty ? fy : ty;
  const sy1 = fy > ty ? fy : ty;
  return (
    (ax < bx ? ax : bx) <= sx1 + reach &&
    (ax > bx ? ax : bx) >= sx0 - reach &&
    (ay < by ? ay : by) <= sy1 + reach &&
    (ay > by ? ay : by) >= sy0 - reach
  );
}

function pointSegDistSqXY(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax,
    dy = by - ay;
  const square = dx * dx + dy * dy;
  let t = square ? ((px - ax) * dx + (py - ay) * dy) / square : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = px - (ax + t * dx),
    ey = py - (ay + t * dy);
  return ex * ex + ey * ey;
}

export function segmentDistanceXY(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
  const abx = bx - ax,
    aby = by - ay;
  const cdx = dx - cx,
    cdy = dy - cy;
  const abc = abx * (cy - ay) - aby * (cx - ax);
  const abd = abx * (dy - ay) - aby * (dx - ax);
  const cda = cdx * (ay - cy) - cdy * (ax - cx);
  const cdb = cdx * (by - cy) - cdy * (bx - cx);
  if (((abc > 0 && abd < 0) || (abc < 0 && abd > 0)) && ((cda > 0 && cdb < 0) || (cda < 0 && cdb > 0))) return 0;
  return Math.sqrt(
    Math.min(
      pointSegDistSqXY(ax, ay, cx, cy, dx, dy),
      pointSegDistSqXY(bx, by, cx, cy, dx, dy),
      pointSegDistSqXY(cx, cy, ax, ay, bx, by),
      pointSegDistSqXY(dx, dy, ax, ay, bx, by)
    )
  );
}

export function buildLoopBoxes(region: PathsD): LoopBox[] {
  const boxes: LoopBox[] = new Array(region.length);
  for (let r = 0; r < region.length; r++) {
    const path = region[r]!;
    if (path.length < 3) throw new Error('Pocket transition boundaries need at least three points');
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (let i = 0; i < path.length; i++) {
      const p = path[i]!;
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new Error('Pocket transition boundaries need finite points');
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
    boxes[r] = { path, x0, y0, x1, y1 };
  }
  return boxes;
}

/** Analytic boundary test retains islands even when their width is below the polygon clipping grid. */
export function capsuleInsideRegion(a: Pt, b: Pt, radius: number, boxes: LoopBox[]): boolean {
  let winding = 0;
  const ax = a.x,
    ay = a.y,
    bx = b.x,
    by = b.y;
  const segX0 = ax < bx ? ax : bx;
  const segX1 = ax > bx ? ax : bx;
  const segY0 = ay < by ? ay : by;
  const segY1 = ay > by ? ay : by;
  const guard = radius + kGridGuard;
  for (let bIdx = 0; bIdx < boxes.length; bIdx++) {
    const box = boxes[bIdx]!;
    const checkSeg = !(segX1 < box.x0 - guard || segX0 > box.x1 + guard || segY1 < box.y0 - guard || segY0 > box.y1 + guard);
    const checkRay = !(ay < box.y0 || ay > box.y1 || ax > box.x1);
    if (!checkSeg && !checkRay) continue;
    const path = box.path;
    const len = path.length;
    for (let i = 0; i < len; i++) {
      const p = path[i]!,
        q = path[i + 1 < len ? i + 1 : 0]!;
      if (checkSeg) {
        const distance = segmentDistanceXY(ax, ay, bx, by, p.x, p.y, q.x, q.y);
        if (!Number.isFinite(distance) || distance <= guard) return false;
      }
      if (checkRay) {
        const cross = (q.x - p.x) * (ay - p.y) - (q.y - p.y) * (ax - p.x);
        if (!Number.isFinite(cross)) return false;
        if (p.y <= ay && q.y > ay && cross > 0) winding++;
        else if (p.y > ay && q.y <= ay && cross < 0) winding--;
      }
    }
  }
  return winding !== 0;
}

function pointUncoveredBySweeps(px: number, py: number, candidates: Sweep[]): boolean {
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    if (pointSegDistSqXY(px, py, c.fx, c.fy, c.tx, c.ty) <= c.radius * c.radius + 1e-9) return false;
  }
  return true;
}

const kWitnessTs = [0.5, 0.25, 0.75, 0.125, 0.875, 0, 1];

function witnessPointUncovered(px: number, py: number, candidates: Sweep[], footprintBoxes?: LoopBox[]): boolean {
  if (!pointUncoveredBySweeps(px, py, candidates)) return false;
  if (!footprintBoxes) return true;
  const pt = { x: px, y: py };
  return capsuleInsideRegion(pt, pt, kGridGuard, footprintBoxes);
}

export function hasUncoveredWitness(a: Pt, b: Pt, queryRadius: number, candidates: Sweep[], footprintBoxes?: LoopBox[]): boolean {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  for (let k = 0; k < kWitnessTs.length; k++) {
    const t = kWitnessTs[k]!;
    if (witnessPointUncovered(a.x + t * dx, a.y + t * dy, candidates, footprintBoxes)) return true;
  }
  const len = Math.hypot(dx, dy);
  if (len > kEpsilon && queryRadius > 0.02) {
    const lat = queryRadius - 0.02,
      nx = (-dy / len) * lat,
      ny = (dx / len) * lat;
    for (let k = 0; k < 3; k++) {
      const t = k === 0 ? 0.5 : k === 1 ? 0 : 1;
      const px = a.x + t * dx,
        py = a.y + t * dy;
      if (witnessPointUncovered(px + nx, py + ny, candidates, footprintBoxes)) return true;
      if (witnessPointUncovered(px - nx, py - ny, candidates, footprintBoxes)) return true;
    }
  }
  return false;
}

/** Centerline parameter range whose complete cutter disk fits inside one previous capsule. */
export function capsuleInterval(a: Pt, b: Pt, sweep: Sweep, radius: number): Interval | undefined {
  const margin = sweep.radius - radius;
  if (margin < 0) return undefined;
  const px = sweep.fx,
    py = sweep.fy,
    qx = sweep.tx,
    qy = sweep.ty;
  const dx = qx - px,
    dy = qy - py,
    length = Math.hypot(dx, dy);
  const abx = b.x - a.x,
    aby = b.y - a.y,
    aa = abx * abx + aby * aby;
  const dax = a.x - px,
    day = a.y - py,
    m2 = margin * margin;
  if (length <= kEpsilon) {
    if (aa <= kEpsilon * kEpsilon) return Math.hypot(dax, day) <= margin ? [0, 1] : undefined;
    const bb = 2 * (dax * abx + day * aby),
      cc = dax * dax + day * day - m2,
      d = bb * bb - 4 * aa * cc;
    if (d < 0) return undefined;
    const root = Math.sqrt(d),
      lo = Math.max(0, (-bb - root) / (2 * aa)),
      hi = Math.min(1, (-bb + root) / (2 * aa));
    return hi >= lo ? [lo, hi] : undefined;
  }
  const ux = dx / length,
    uy = dy / length;
  const dbx = b.x - px,
    dby = b.y - py;
  const aax = dax * ux + day * uy,
    aay = -dax * uy + day * ux;
  const bbx = dbx * ux + dby * uy,
    bby = -dbx * uy + dby * ux;
  if (margin === 0) {
    if (Math.abs(aay) > kEpsilon || Math.abs(bby) > kEpsilon) return undefined;
    if (Math.abs(bbx - aax) <= kEpsilon) return aax >= 0 && aax <= length ? [0, 1] : undefined;
    const ta = -aax / (bbx - aax),
      tb = (length - aax) / (bbx - aax);
    const lo = Math.max(0, Math.min(ta, tb)),
      hi = Math.min(1, Math.max(ta, tb));
    return hi >= lo ? [lo, hi] : undefined;
  }
  let rlo = 0,
    rhi = 1;
  const dxLocal = bbx - aax,
    dyLocal = bby - aay;
  if (Math.abs(dxLocal) <= kEpsilon) {
    if (aax < 0 || aax > length) [rlo, rhi] = [1, 0];
  } else {
    const t0 = -aax / dxLocal,
      t1 = (length - aax) / dxLocal;
    rlo = Math.max(rlo, Math.min(t0, t1));
    rhi = Math.min(rhi, Math.max(t0, t1));
  }
  if (rhi >= rlo) {
    if (Math.abs(dyLocal) <= kEpsilon) {
      if (aay < -margin || aay > margin) [rlo, rhi] = [1, 0];
    } else {
      const t0 = (-margin - aay) / dyLocal,
        t1 = (margin - aay) / dyLocal;
      rlo = Math.max(rlo, Math.min(t0, t1));
      rhi = Math.min(rhi, Math.max(t0, t1));
    }
  }
  let minT = rhi >= rlo ? rlo : Infinity,
    maxT = rhi >= rlo ? rhi : -Infinity;
  const qax = a.x - qx,
    qay = a.y - qy;
  if (aa <= kEpsilon * kEpsilon) {
    if (Math.hypot(dax, day) <= margin || Math.hypot(qax, qay) <= margin) {
      minT = Math.min(minT, 0);
      maxT = Math.max(maxT, 1);
    }
  } else {
    for (let end = 0; end < 2; end++) {
      const cx = end === 0 ? dax : qax,
        cy = end === 0 ? day : qay;
      const bb = 2 * (cx * abx + cy * aby),
        cc = cx * cx + cy * cy - m2,
        d = bb * bb - 4 * aa * cc;
      if (d < 0) continue;
      const root = Math.sqrt(d),
        lo = Math.max(0, (-bb - root) / (2 * aa)),
        hi = Math.min(1, (-bb + root) / (2 * aa));
      if (hi >= lo) {
        if (lo < minT) minT = lo;
        if (hi > maxT) maxT = hi;
      }
    }
  }
  return maxT >= minT ? [minT, maxT] : undefined;
}

const sweepHashBuf = new ArrayBuffer(8);
const sweepHashF64 = new Float64Array(sweepHashBuf);
const sweepHashU32 = new Uint32Array(sweepHashBuf);
function hashFloat64(h: number, v: number): number {
  sweepHashF64[0] = v === 0 ? 0 : v;
  h = Math.imul(h ^ sweepHashU32[0]!, 0x01000193);
  return Math.imul(h ^ sweepHashU32[1]!, 0x01000193);
}
export function hashSweep5(fx: number, fy: number, tx: number, ty: number, r: number): number {
  let h = 0x811c9dc5 | 0;
  h = hashFloat64(h, fx);
  h = hashFloat64(h, fy);
  h = hashFloat64(h, tx);
  h = hashFloat64(h, ty);
  return hashFloat64(h, r) | 0;
}
