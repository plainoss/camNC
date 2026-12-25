import { difference, intersect, polyArea, union, unionMany, type PathD, type PathsD, type Pt, type Vec3 } from './geom';

const kGridGuard = 0.0002;
const kEpsilon = 1e-9;
/** Plan cell of the sweep index, mm. */
const kIndexCell = 10;
type Interval = readonly [number, number];
interface Sweep {
  fx: number;
  fy: number;
  fz: number;
  tx: number;
  ty: number;
  tz: number;
  /** Original commanded Z, retained with (tx, ty) to anchor continuous cutting motion. */
  oz: number;
  radius: number;
  cutterRadius: number;
}

export interface StockOptions {
  stockTop: number;
  /** Initial material footprint, with holes; omit to conservatively assume material everywhere. */
  footprint?: PathsD;
  /** Maximum circle approximation error, mm. Smaller values give tighter, slower certificates. */
  tolerance?: number;
  /** Reserved deviation of previously cut and proposed paths from the supplied centerlines. */
  pathTolerance?: number;
  /** Deviation at occupied pass endpoints and straight cutting bridges. Defaults to pathTolerance;
   * a tighter value requires a caller that preserves these endpoints through fitting and posting. */
  endpointTolerance?: number;
  /** Reserved Z uncertainty; defaults to pathTolerance. Zero requires independently exact Z motion. */
  verticalTolerance?: number;
}

export interface LinkCertificate {
  clear: boolean;
  reason: 'above-stock' | 'previous-sweep' | 'swept-region' | 'uncleared';
  /** The deepest point is used for the entire link, making sloping links conservative. */
  depthPlane: number;
  /** Conservative area not proved clear; zero for an analytic previous-sweep proof. */
  unclearedArea: number;
}

export interface MoveEngagement {
  length: number;
  /** Upper bounds at the move's deepest plane, not a peak angular engagement estimate. */
  sweptArea: number;
  newArea: number;
  averageWidth: number;
}

export interface PocketTransitionPolicy {
  /** Planned pocket and center corridor, with retained islands represented by its inner boundaries. */
  region: PathsD;
  maximumStepover: number;
  cutFeed: number;
  transitionFeed: number;
  /** Additional radial material retained by roughing transitions. */
  wallAllowance?: number;
  /** Part material containing this pocket; outside it is removable waste for cutting, never proved travel clearance. */
  retainedSolid?: PathsD;
}

export interface CuttingTransitionCertificate {
  allowed: boolean;
  reason: 'bounded-cut' | 'pose-unproven' | 'depth-change' | 'stepover-exceeded' | 'outside-pocket';
  /** Radial penetration from the currently occupied disk, including independent XY endpoint deviations. */
  maximumImmersion: number;
  /** Full-slot translated-disk frontier bound, not an angular engagement estimate. */
  maximumFrontierWidth: number;
  feed: number;
}

type OpeningGeometry = { material: PathsD; interior: PathsD };
type Box2D = { x0: number; y0: number; x1: number; y1: number };
type LoopBox = Box2D & { path: PathD };

const kCellOffset = 0x2000000;
const kCellStride = 0x4000000;
const cellInRange = (i: number, j: number): boolean => i >= -kCellOffset && i < kCellOffset && j >= -kCellOffset && j < kCellOffset;
const packCell = (i: number, j: number): number => (i + kCellOffset) * kCellStride + (j + kCellOffset);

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

const cmpAsc = (p: number, q: number): number => p - q;
const innerCapsuleCache = new WeakMap<Sweep, { radius: number; tolerance: number; capsule: PathD }>();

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

function finitePoint(point: Vec3): void {
  if (point.length !== 3 || !Number.isFinite(point[0]) || !Number.isFinite(point[1]) || !Number.isFinite(point[2]))
    throw new Error('Stock paths require finite XYZ points');
}

function positiveRadius(radius: number): void {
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

function below(sweep: Sweep, z: number): Sweep | undefined {
  const fz = sweep.fz,
    tz = sweep.tz;
  if ((fz < tz ? fz : tz) > z) return undefined;
  if ((fz > tz ? fz : tz) <= z) return sweep;
  const t = (z - fz) / (tz - fz);
  const nx = sweep.fx + (sweep.tx - sweep.fx) * t;
  const ny = sweep.fy + (sweep.ty - sweep.fy) * t;
  return fz <= z ? { ...sweep, tx: nx, ty: ny, tz: z } : { ...sweep, fx: nx, fy: ny, fz: z };
}

function materialEnvelope(region: PathsD): PathsD {
  const edgeCount = region.reduce((sum, path) => sum + path.length, 0);
  // Boundary tubes retain thin material that could otherwise disappear on polygon quantization.
  const guard = kGridGuard * (2 + Math.ceil(Math.log2(Math.max(1, edgeCount / 256))));
  const boundaries = region.flatMap(path =>
    path.map((point, i) => sweptCapsule(point, path[(i + 1) % path.length]!, guard, guard / 4, 'outer'))
  );
  return union(region, boundaries.length ? unionMany(boundaries) : []);
}

/** A strict interior protects raw inner boundaries, including islands smaller than the polygon coordinate grid. */
function pocketInterior(region: PathsD): PathsD {
  const edgeCount = region.reduce((sum, path) => sum + path.length, 0);
  const guard = kGridGuard * (4 + Math.ceil(Math.log2(Math.max(1, edgeCount / 256))));
  const boundaries = region.flatMap(path =>
    path.map((point, i) => sweptCapsule(point, path[(i + 1) % path.length]!, guard, guard / 4, 'outer'))
  );
  return difference(region, boundaries.length ? unionMany(boundaries) : []);
}

function boxOverlapsXY(ax: number, ay: number, bx: number, by: number, radius: number, sweep: Sweep): boolean {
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

function segmentDistanceXY(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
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

function buildLoopBoxes(region: PathsD): LoopBox[] {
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
function capsuleInsideRegion(a: Pt, b: Pt, radius: number, boxes: LoopBox[]): boolean {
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

function hasUncoveredWitness(a: Pt, b: Pt, queryRadius: number, candidates: Sweep[], footprintBoxes?: LoopBox[]): boolean {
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
function capsuleInterval(a: Pt, b: Pt, sweep: Sweep, radius: number): Interval | undefined {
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
function hashSweep5(fx: number, fy: number, tx: number, ty: number, r: number): number {
  let h = 0x811c9dc5 | 0;
  h = hashFloat64(h, fx);
  h = hashFloat64(h, fy);
  h = hashFloat64(h, tx);
  h = hashFloat64(h, ty);
  return hashFloat64(h, r) | 0;
}

/** Conservative 2.5D removal history; it tracks stock, not fixtures, shanks or machine travel. */
export class StockModel {
  readonly stockTop: number;
  readonly tolerance: number;
  readonly pathTolerance: number;
  readonly endpointTolerance: number;
  readonly verticalTolerance: number;
  private readonly footprint?: PathsD;
  private readonly footprintBox?: Box2D;
  private readonly footprintBoxes?: LoopBox[];
  private readonly sweeps: Sweep[] = [];
  private readonly planes = new Map<number, PathsD>();
  /** Sweep indices by plan cell, so a link query looks at the sweeps near it rather than at every one. */
  private readonly cells = new Map<number, number[]>();
  private overflowCells?: Map<string, number[]>;
  private nearStamp = new Int32Array(256);
  private nearEpoch = 0;
  private readonly nearIndices: number[] = [];
  private readonly dedupBuckets = new Map<number, number[]>();
  private indexed = 0;

  constructor(options: StockOptions) {
    this.stockTop = options.stockTop;
    this.tolerance = options.tolerance ?? 0.01;
    this.pathTolerance = options.pathTolerance ?? 0;
    this.endpointTolerance = options.endpointTolerance ?? this.pathTolerance;
    this.verticalTolerance = options.verticalTolerance ?? this.pathTolerance;
    if (
      !Number.isFinite(this.stockTop) ||
      !Number.isFinite(this.tolerance) ||
      this.tolerance <= 0 ||
      !Number.isFinite(this.pathTolerance) ||
      this.pathTolerance < 0 ||
      !Number.isFinite(this.endpointTolerance) ||
      this.endpointTolerance < 0 ||
      !Number.isFinite(this.verticalTolerance) ||
      this.verticalTolerance < 0
    )
      throw new Error('Invalid stock model options');
    const footprint = options.footprint?.map(path =>
      path.map(point => {
        if (!Number.isFinite(point.x + point.y)) throw new Error('Stock footprint requires finite points');
        return { ...point };
      })
    );
    if (footprint?.some(path => path.length < 3)) throw new Error('Stock footprint boundaries need at least three points');
    this.footprint = footprint ? materialEnvelope(footprint) : undefined;
    if (this.footprint) {
      this.footprintBoxes = buildLoopBoxes(this.footprint);
      let x0 = Infinity,
        y0 = Infinity,
        x1 = -Infinity,
        y1 = -Infinity;
      for (let i = 0; i < this.footprintBoxes.length; i++) {
        const b = this.footprintBoxes[i]!;
        if (b.x0 < x0) x0 = b.x0;
        if (b.y0 < y0) y0 = b.y0;
        if (b.x1 > x1) x1 = b.x1;
        if (b.y1 > y1) y1 = b.y1;
      }
      this.footprintBox = { x0, y0, x1, y1 };
    }
  }

  /** Call only for actual material-engaging motion, including an approach when it removes material. */
  recordPath(points: Vec3[], radius: number): void {
    positiveRadius(radius);
    for (let i = 0; i < points.length; i++) finitePoint(points[i]!);
    if (!points.length) return;
    const effective = radius - this.pathTolerance;
    if (effective <= 0) throw new Error('Path uncertainty is greater than the cutter radius');
    const vt = this.verticalTolerance,
      p0 = points[0]!;
    let fx = p0[0],
      fy = p0[1],
      fz = p0[2] + vt;
    if (points.length === 1) {
      this.sweeps.push({ fx, fy, fz, tx: fx, ty: fy, tz: fz, oz: p0[2], radius: effective, cutterRadius: radius });
    } else {
      for (let i = 1; i < points.length; i++) {
        const pi = points[i]!,
          tx = pi[0],
          ty = pi[1],
          oz = pi[2],
          tz = oz + vt;
        this.sweeps.push({ fx, fy, fz, tx, ty, tz, oz, radius: effective, cutterRadius: radius });
        fx = tx;
        fy = ty;
        fz = tz;
      }
    }
    this.planes.clear();
  }

  checkpoint(): number {
    return this.sweeps.length;
  }

  rollback(checkpoint: number): void {
    if (!Number.isInteger(checkpoint) || checkpoint < 0 || checkpoint > this.sweeps.length) throw new Error('Invalid stock checkpoint');
    this.sweeps.length = checkpoint;
    this.planes.clear();
    this.cells.clear();
    this.overflowCells?.clear();
    this.indexed = 0;
  }

  /**
   * The sweeps below z, clipped to it; with a query segment, only those within `radius` of it. A pass cut again one
   * stepdown lower leaves the same sweep in plan, so a repeat is left out: it adds nothing to the union.
   */
  private addCellSweep(i: number, j: number, idx: number): void {
    if (cellInRange(i, j)) {
      const key = packCell(i, j),
        list = this.cells.get(key);
      if (list) list.push(idx);
      else this.cells.set(key, [idx]);
    } else {
      this.overflowCells ??= new Map();
      const key = `${i},${j}`,
        list = this.overflowCells.get(key);
      if (list) list.push(idx);
      else this.overflowCells.set(key, [idx]);
    }
  }

  private collectCell(i: number, j: number, epoch: number, stamp: Int32Array, out: number[]): void {
    const list = cellInRange(i, j) ? this.cells.get(packCell(i, j)) : this.overflowCells?.get(`${i},${j}`);
    if (!list) return;
    for (let k = 0; k < list.length; k++) {
      const n = list[k]!;
      if (stamp[n] !== epoch) {
        stamp[n] = epoch;
        out.push(n);
      }
    }
  }

  /** Indices of the sweeps whose plan reach overlaps the box around a-b grown by `radius`, in recorded order. */
  private near(a: Pt, b: Pt, radius: number): number[] {
    let lastKey = -1;
    let lastList: number[] | undefined;
    for (; this.indexed < this.sweeps.length; this.indexed++) {
      const s = this.sweeps[this.indexed]!,
        r = s.radius;
      const i0 = Math.floor(((s.fx < s.tx ? s.fx : s.tx) - r) / kIndexCell);
      const i1 = Math.floor(((s.fx > s.tx ? s.fx : s.tx) + r) / kIndexCell);
      const j0 = Math.floor(((s.fy < s.ty ? s.fy : s.ty) - r) / kIndexCell);
      const j1 = Math.floor(((s.fy > s.ty ? s.fy : s.ty) + r) / kIndexCell);
      if (i0 === i1 && j0 === j1 && cellInRange(i0, j0)) {
        const key = packCell(i0, j0);
        if (key === lastKey) {
          lastList!.push(this.indexed);
          continue;
        }
        let list = this.cells.get(key);
        if (list) list.push(this.indexed);
        else this.cells.set(key, (list = [this.indexed]));
        lastKey = key;
        lastList = list;
        continue;
      }
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) this.addCellSweep(i, j, this.indexed);
    }
    if (this.nearStamp.length < this.sweeps.length) {
      let cap = this.nearStamp.length || 256;
      while (cap < this.sweeps.length) cap *= 2;
      this.nearStamp = new Int32Array(cap);
      this.nearEpoch = 0;
    }
    if (this.nearEpoch >= 0x7fffffff) {
      this.nearStamp.fill(0);
      this.nearEpoch = 0;
    }
    const epoch = ++this.nearEpoch,
      out = this.nearIndices,
      stamp = this.nearStamp,
      rPad = radius + 1e-9;
    out.length = 0;
    const j0 = Math.floor((Math.min(a.y, b.y) - rPad) / kIndexCell);
    const j1 = Math.floor((Math.max(a.y, b.y) + rPad) / kIndexCell);
    const dx = b.x - a.x,
      dy = b.y - a.y;
    if (j0 === j1 || Math.abs(dy) <= kEpsilon) {
      const i0 = Math.floor((Math.min(a.x, b.x) - rPad) / kIndexCell);
      const i1 = Math.floor((Math.max(a.x, b.x) + rPad) / kIndexCell);
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) this.collectCell(i, j, epoch, stamp, out);
    } else {
      for (let j = j0; j <= j1; j++) {
        let t0 = (j * kIndexCell - rPad - a.y) / dy,
          t1 = ((j + 1) * kIndexCell + rPad - a.y) / dy;
        if (t0 > t1) [t0, t1] = [t1, t0];
        if (t0 < 0) t0 = 0;
        if (t1 > 1) t1 = 1;
        if (t1 < t0) continue;
        const x0 = a.x + t0 * dx,
          x1 = a.x + t1 * dx;
        const i0 = Math.floor(((x0 < x1 ? x0 : x1) - rPad) / kIndexCell);
        const i1 = Math.floor(((x0 > x1 ? x0 : x1) + rPad) / kIndexCell);
        for (let i = i0; i <= i1; i++) this.collectCell(i, j, epoch, stamp, out);
      }
    }
    if (out.length > 1) {
      if (out.length <= 32) {
        for (let i = 1; i < out.length; i++) {
          const v = out[i]!;
          let j = i - 1;
          while (j >= 0 && out[j]! > v) {
            out[j + 1] = out[j]!;
            j--;
          }
          out[j + 1] = v;
        }
      } else {
        out.sort(cmpAsc);
      }
    }
    return out;
  }

  private at(z: number, a?: Pt, b?: Pt, radius = 0): Sweep[] {
    const hasSeg = a !== undefined && b !== undefined;
    const ax = hasSeg ? a.x : 0,
      ay = hasSeg ? a.y : 0,
      bx = hasSeg ? b.x : 0,
      by = hasSeg ? b.y : 0;
    const indices = hasSeg ? this.near(a, b, radius) : undefined;
    const count = indices ? indices.length : this.sweeps.length;
    const out: Sweep[] = [];
    let buckets: Map<number, number[]> | undefined;
    for (let idx = 0; idx < count; idx++) {
      const sweep = this.sweeps[indices ? indices[idx]! : idx]!;
      if ((sweep.fz < sweep.tz ? sweep.fz : sweep.tz) > z) continue;
      if (hasSeg && !boxOverlapsXY(ax, ay, bx, by, radius, sweep)) continue;
      const clipped = below(sweep, z);
      if (!clipped) continue;
      const { fx, fy, tx, ty, radius: r } = clipped;
      if (hasSeg && segmentDistanceXY(ax, ay, bx, by, fx, fy, tx, ty) > radius + r) continue;
      if (out.length <= 16) {
        if (out.some(s => s.fx === fx && s.fy === fy && s.tx === tx && s.ty === ty && s.radius === r)) continue;
        out.push(clipped);
        if (out.length === 17) {
          buckets = this.dedupBuckets;
          buckets.clear();
          for (let k = 0; k < out.length; k++) {
            const s = out[k]!,
              h = hashSweep5(s.fx, s.fy, s.tx, s.ty, s.radius);
            const list = buckets.get(h);
            if (list) list.push(k);
            else buckets.set(h, [k]);
          }
        }
      } else {
        const h = hashSweep5(fx, fy, tx, ty, r),
          list = buckets!.get(h);
        if (list) {
          let dup = false;
          for (let k = 0; k < list.length; k++) {
            const s = out[list[k]!]!;
            if (s.fx === fx && s.fy === fy && s.tx === tx && s.ty === ty && s.radius === r) {
              dup = true;
              break;
            }
          }
          if (dup) continue;
          list.push(out.length);
        } else buckets!.set(h, [out.length]);
        out.push(clipped);
      }
    }
    return out;
  }

  private innerCapsules(sweeps: Sweep[], unionGuard: number): PathsD {
    const capsules: PathsD = [];
    const tol = this.tolerance;
    const useCache = unionGuard === 0;
    for (let i = 0; i < sweeps.length; i++) {
      const sweep = sweeps[i]!;
      if (sweep.radius <= unionGuard) continue;
      let capsule: PathD;
      if (useCache) {
        const hit = innerCapsuleCache.get(sweep);
        if (hit && hit.radius === sweep.radius && hit.tolerance === tol) {
          capsule = hit.capsule;
        } else {
          capsule = sweptCapsule({ x: sweep.fx, y: sweep.fy }, { x: sweep.tx, y: sweep.ty }, sweep.radius, tol, 'inner');
          innerCapsuleCache.set(sweep, { radius: sweep.radius, tolerance: tol, capsule });
        }
      } else {
        capsule = sweptCapsule({ x: sweep.fx, y: sweep.fy }, { x: sweep.tx, y: sweep.ty }, sweep.radius - unionGuard, tol, 'inner');
      }
      if (capsule.length > 2) capsules.push(capsule);
    }
    return capsules;
  }

  private removal(sweeps: Sweep[]): PathsD {
    const unionGuard = kGridGuard * Math.ceil(Math.log2(Math.max(1, sweeps.length / 256)));
    const capsules = this.innerCapsules(sweeps, unionGuard);
    return capsules.length ? unionMany(capsules) : [];
  }

  clearedAt(z: number): PathsD {
    if (!Number.isFinite(z)) throw new Error('Stock depth must be finite');
    let region = this.planes.get(z);
    if (!region) {
      region = this.removal(this.at(z));
      this.planes.set(z, region);
    }
    return region.map(path => path.map(point => ({ ...point })));
  }

  remainingAt(z: number, region: PathsD = this.footprint ?? []): PathsD {
    if (!region.length && !this.footprint) throw new Error('Remaining stock needs a bounded material region');
    return z >= this.stockTop ? [] : difference(region, this.clearedAt(z));
  }

  private queryMaterial(a: Pt, b: Pt, queryRadius: number): PathsD {
    const query = [sweptCapsule(a, b, queryRadius, this.tolerance, 'outer')];
    if (!this.footprint) return query;
    if (this.footprintBoxes && capsuleInsideRegion(a, b, queryRadius + this.tolerance + kGridGuard, this.footprintBoxes)) return query;
    return intersect(query, this.footprint);
  }

  private subtractSweeps(material: PathsD, candidates: Sweep[]): PathsD {
    if (!candidates.length) return material;
    if (candidates.length > 256) return difference(material, this.removal(candidates));
    const capsules = this.innerCapsules(candidates, 0);
    return capsules.length ? difference(material, capsules) : material;
  }

  certifyLink(from: Vec3, to: Vec3, radius: number): LinkCertificate {
    finitePoint(from);
    finitePoint(to);
    positiveRadius(radius);
    const depthPlane = Math.min(from[2], to[2]) - this.verticalTolerance;
    if (depthPlane >= this.stockTop) return { clear: true, reason: 'above-stock', depthPlane, unclearedArea: 0 };
    const a = { x: from[0], y: from[1] },
      b = { x: to[0], y: to[1] };
    const queryRadius = radius + this.pathTolerance;
    const candidates = this.at(depthPlane, a, b, queryRadius);
    const intervals: Interval[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const range = capsuleInterval(a, b, candidates[i]!, queryRadius);
      if (range !== undefined) intervals.push(range);
    }
    intervals.sort((u, v) => u[0] - v[0]);
    const parameterEpsilon = kEpsilon / Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
    let reached = 0;
    for (let i = 0; i < intervals.length; i++) {
      const [lo, hi] = intervals[i]!;
      if (lo > reached + parameterEpsilon) break;
      reached = Math.max(reached, hi);
      if (reached >= 1 - parameterEpsilon) return { clear: true, reason: 'previous-sweep', depthPlane, unclearedArea: 0 };
    }
    if (this.footprintBox) {
      const qx0 = (a.x < b.x ? a.x : b.x) - queryRadius,
        qx1 = (a.x > b.x ? a.x : b.x) + queryRadius;
      const qy0 = (a.y < b.y ? a.y : b.y) - queryRadius,
        qy1 = (a.y > b.y ? a.y : b.y) + queryRadius;
      if (qx1 < this.footprintBox.x0 || qx0 > this.footprintBox.x1 || qy1 < this.footprintBox.y0 || qy0 > this.footprintBox.y1)
        return { clear: true, reason: 'swept-region', depthPlane, unclearedArea: 0 };
    }
    if (candidates.length > 0 && hasUncoveredWitness(a, b, queryRadius, candidates, this.footprintBoxes)) {
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      return { clear: false, reason: 'uncleared', depthPlane, unclearedArea: 2 * queryRadius * len + Math.PI * queryRadius * queryRadius };
    }
    const material = this.queryMaterial(a, b, queryRadius);
    if (!material.length) return { clear: true, reason: 'swept-region', depthPlane, unclearedArea: 0 };
    const remaining = this.subtractSweeps(material, candidates);
    return {
      clear: remaining.length === 0,
      reason: remaining.length ? 'uncleared' : 'swept-region',
      depthPlane,
      unclearedArea: remaining.length ? Math.max(0, polyArea(remaining)) : 0,
    };
  }

  /** A material-engaging pocket stepover, anchored to the actual immediately preceding cutter pose. */
  certifyCuttingTransition(from: Vec3, to: Vec3, radius: number, policy: PocketTransitionPolicy): CuttingTransitionCertificate {
    let regionBoxes: LoopBox[] | undefined;
    let retainedBoxes: LoopBox[] | undefined;
    return this.checkCuttingTransition(
      from,
      to,
      radius,
      policy,
      () => (regionBoxes ??= buildLoopBoxes(policy.region)),
      () => (retainedBoxes ??= buildLoopBoxes(policy.retainedSolid!)),
      () => ({
        material: materialEnvelope(policy.retainedSolid!),
        interior: pocketInterior(policy.region),
      })
    );
  }

  /** Immutable policy snapshot for one synchronous traversal; every call still checks the current cutter pose. */
  prepareCuttingTransition(policy: PocketTransitionPolicy): (from: Vec3, to: Vec3, radius: number) => CuttingTransitionCertificate {
    const copy = (paths: PathsD) => paths.map(path => path.map(point => ({ ...point })));
    const snapshot: PocketTransitionPolicy = {
      ...policy,
      region: copy(policy.region),
      retainedSolid: policy.retainedSolid && copy(policy.retainedSolid),
    };
    let regionBoxes: LoopBox[] | undefined;
    let retainedBoxes: LoopBox[] | undefined;
    let opening: OpeningGeometry | undefined;
    return (from, to, radius) =>
      this.checkCuttingTransition(
        from,
        to,
        radius,
        snapshot,
        () => (regionBoxes ??= buildLoopBoxes(snapshot.region)),
        () => (retainedBoxes ??= buildLoopBoxes(snapshot.retainedSolid!)),
        () => (opening ??= { material: materialEnvelope(snapshot.retainedSolid!), interior: pocketInterior(snapshot.region) })
      );
  }

  private checkCuttingTransition(
    from: Vec3,
    to: Vec3,
    radius: number,
    policy: PocketTransitionPolicy,
    getRegionBoxes: () => LoopBox[],
    getRetainedBoxes: () => LoopBox[],
    openingGeometry: () => OpeningGeometry
  ): CuttingTransitionCertificate {
    finitePoint(from);
    finitePoint(to);
    positiveRadius(radius);
    if (
      !Number.isFinite(policy.maximumStepover) ||
      policy.maximumStepover <= 0 ||
      !Number.isFinite(policy.cutFeed) ||
      policy.cutFeed <= 0 ||
      !Number.isFinite(policy.transitionFeed) ||
      policy.transitionFeed <= 0
    )
      throw new Error('Pocket cutting transitions require positive finite limits');
    if (policy.maximumStepover > 2 * radius) throw new Error('Pocket cutting transition stepover exceeds the cutter diameter');
    const allowance = policy.wallAllowance ?? 0;
    if (!Number.isFinite(allowance) || allowance < 0) throw new Error('Pocket cutting transition allowance must be nonnegative and finite');
    // This certificate anchors the prior occupied disk and a straight bridge. Fitting uncertainty
    // still applies to swept-path clearance and frontier bounds, but need not displace pinned endpoints.
    const maximumImmersion = Math.hypot(to[0] - from[0], to[1] - from[1]) + 2 * this.endpointTolerance;
    const maximumFrontierWidth = 2 * (radius + this.pathTolerance);
    const feed = Math.min(policy.cutFeed, policy.transitionFeed, (policy.cutFeed * policy.maximumStepover) / maximumFrontierWidth);
    const result = (allowed: boolean, reason: CuttingTransitionCertificate['reason']): CuttingTransitionCertificate => ({
      allowed,
      reason,
      maximumImmersion,
      maximumFrontierWidth,
      feed,
    });
    const previous = this.sweeps.at(-1);
    if (!previous || previous.cutterRadius !== radius || previous.tx !== from[0] || previous.ty !== from[1] || previous.oz !== from[2])
      return result(false, 'pose-unproven');
    if (from[2] !== to[2]) return result(false, 'depth-change');
    if (maximumImmersion > policy.maximumStepover) return result(false, 'stepover-exceeded');
    const a = { x: from[0], y: from[1] },
      b = { x: to[0], y: to[1] };
    const clearanceRadius = radius + this.pathTolerance + allowance;
    const regionBoxes = getRegionBoxes();
    if (!capsuleInsideRegion(a, b, clearanceRadius, regionBoxes)) {
      if (!policy.retainedSolid || !capsuleInsideRegion(a, b, this.pathTolerance, regionBoxes)) return result(false, 'outside-pocket');
      // Exterior waste cannot help a cutter envelope wholly inside the part. Reject this closed-pocket
      // case before constructing the more expensive guarded polygon opening certificate.
      const retainedBoxes = getRetainedBoxes();
      if (capsuleInsideRegion(a, b, clearanceRadius, retainedBoxes)) return result(false, 'outside-pocket');
      // The center stays in the planned pocket component. Only its cutter envelope may extend into adjacent
      // removable waste; overlap with guarded part material must remain inside the strict pocket interior.
      // Resolve this short opening certificate more finely than a general removed-stock query; otherwise the
      // polygon's conservative circle envelope can consume the reserved rough-wall clearance at a mouth corner.
      const query = [sweptCapsule(a, b, clearanceRadius, Math.min(this.tolerance, kGridGuard / 2), 'outer')];
      const opening = openingGeometry();
      const retainedOverlap = difference(intersect(query, opening.material), opening.interior);
      if (retainedOverlap.length) return result(false, 'outside-pocket');
    }
    return result(true, 'bounded-cut');
  }

  measureMove(from: Vec3, to: Vec3, radius: number): MoveEngagement {
    finitePoint(from);
    finitePoint(to);
    positiveRadius(radius);
    const z = Math.min(from[2], to[2]) - this.verticalTolerance,
      length = Math.hypot(to[0] - from[0], to[1] - from[1]);
    if (z >= this.stockTop) return { length, sweptArea: 0, newArea: 0, averageWidth: 0 };
    const a = { x: from[0], y: from[1] },
      b = { x: to[0], y: to[1] };
    const material = this.queryMaterial(a, b, radius + this.pathTolerance);
    const sweptArea = material.length ? Math.max(0, polyArea(material)) : 0;
    if (!material.length) return { length, sweptArea: 0, newArea: 0, averageWidth: 0 };
    const newArea = Math.max(0, polyArea(this.subtractSweeps(material, this.at(z, a, b, radius))));
    return { length, sweptArea, newArea, averageWidth: length > 0 ? newArea / length : Infinity };
  }
}
