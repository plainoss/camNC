import {
  FillRule,
  JoinType,
  EndType,
  inflatePathsD,
  unionD,
  differenceD,
  intersectD,
  areaD,
  simplifyPathsD,
  ClipperD,
  ClipType,
  Point64Utils,
  PointDUtils,
  PointInPolygonResult,
  pointInPolygon,
  scalePath64,
  type Path64,
  type PathD,
  type PathsD,
} from 'clipper2-ts';
import { roundOffsetPaths } from './roundOffset';

export type Vec3 = [number, number, number];
export type Pt = { x: number; y: number };
export type Pt2 = Pt;

/** Decimal places Clipper works with (1e-4 mm). */
export const PRECISION = 4;
const SCALE = 10 ** PRECISION;

export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
export const normalize = (a: Vec3): Vec3 => {
  const l = length(a);
  return l > 0 ? scale(a, 1 / l) : [0, 0, 0];
};

/** Triangle mesh, triangle indices grouped by B-rep face (from occt). */
export interface Mesh {
  positions: Float64Array;
  indices: Uint32Array;
  /** Inclusive triangle index ranges, one per B-rep face. */
  faceRanges: { first: number; last: number }[];
}

export function triangle(mesh: Mesh, t: number): [Vec3, Vec3, Vec3] {
  const p = mesh.positions;
  const v = (i: number): Vec3 => [p[3 * i]!, p[3 * i + 1]!, p[3 * i + 2]!];
  return [v(mesh.indices[3 * t]!), v(mesh.indices[3 * t + 1]!), v(mesh.indices[3 * t + 2]!)];
}

/** Area-weighted (unnormalized, length = 2*area) triangle normal. */
export function triangleNormal2A(a: Vec3, b: Vec3, c: Vec3): Vec3 {
  return cross(sub(b, a), sub(c, a));
}

export function meshBounds(mesh: Mesh): { min: Vec3; max: Vec3 } {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const val = p[i + k]!;
      if (val < min[k]!) min[k] = val;
      if (val > max[k]!) max[k] = val;
    }
  }
  return { min, max };
}

// ---- 2D polygon helpers (Clipper2, double API) ----

export const union = (a: PathsD, b: PathsD = []) => unionD(a, b, FillRule.NonZero, PRECISION);
/**
 * Union of many small polygons (a mesh's projected triangles), split in halves and merged pairwise: Clipper's sweep
 * over hundreds of thousands of triangles at once is several times slower than merging the partial results.
 */
export function unionMany(paths: PathsD, chunk = 256): PathsD {
  if (paths.length <= chunk) return union(paths);
  const mid = paths.length >> 1;
  return union(unionMany(paths.slice(0, mid), chunk), unionMany(paths.slice(mid), chunk));
}
export const difference = (a: PathsD, b: PathsD) => differenceD(a, b, FillRule.NonZero, PRECISION);
export const intersect = (a: PathsD, b: PathsD) => intersectD(a, b, FillRule.NonZero, PRECISION);
/**
 * Offset closed polygons; positive grows. Round joins, arc tolerance in mm. Remembered by what it was asked
 * (`offsetCache`): a board planned again with other feeds or stepdowns asks the same offsets of the same parts.
 */
export function offset(paths: PathsD, delta: number, arcTol = 0.005): PathsD {
  const flat = new Float64Array(paths.reduce((n, p) => n + p.length * 2 + 1, 3));
  let k = 0;
  flat[k++] = delta;
  flat[k++] = arcTol;
  flat[k++] = paths.length;
  for (const path of paths) {
    flat[k++] = path.length;
    for (const q of path) {
      flat[k++] = q.x;
      flat[k++] = q.y;
    }
  }
  const key = hashFloats(flat);
  const hit = offsetCache.get(key);
  if (hit && sameFloats(hit.input, flat)) {
    // (Its points stay counted.)
    // Most recently used last.
    offsetCache.delete(key);
    offsetCache.set(key, hit);
    return copyPaths(hit.output);
  }
  const output = inflatePathsD(paths, delta, JoinType.Round, EndType.Polygon, 2, PRECISION, arcTol);
  const points = flat.length / 2 + output.reduce((n, p) => n + p.length, 0);
  offsetCache.set(key, { input: flat, output: copyPaths(output), points });
  cachedPoints += points;
  // Oldest first, until it fits again.
  while (cachedPoints > kOffsetCachePoints) {
    const [oldest, entry] = offsetCache.entries().next().value!;
    offsetCache.delete(oldest);
    cachedPoints -= entry.points;
  }
  return output;
}

/**
 * Uncached round polygon offset (avoids Float64Array serialization, hashing, and deep-copying in `offsetCache`).
 */
export function offsetRaw(paths: PathsD, delta: number, arcTol = 0.005): PathsD {
  return inflatePathsD(paths, delta, JoinType.Round, EndType.Polygon, 2, PRECISION, arcTol);
}

/**
 * Concave-arc-optimized round offset for morphological opening/closing analysis queries (not emitted toolpaths),
 * avoiding Clipper2's O(N^2) spoke stars without altering byte-for-byte emitted G-code.
 */
export const fastOffset = (paths: PathsD, delta: number, arcTol = 0.005): PathsD => roundOffsetPaths(paths, delta, arcTol, PRECISION);

/** Points the remembered offsets may hold (inputs and outputs), ~100 MB: a few boards' worth. */
const kOffsetCachePoints = 1_500_000;
const offsetCache = new Map<string, { input: Float64Array; output: PathsD; points: number }>();
let cachedPoints = 0;

const copyPaths = (paths: PathsD): PathsD => paths.map(p => p.map(q => ({ x: q.x, y: q.y })));

function hashFloats(a: Float64Array): string {
  const words = new Uint32Array(a.buffer, a.byteOffset, a.length * 2);
  let h1 = 0x811c9dc5,
    h2 = 0x01000193;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    h1 = Math.imul(h1 ^ word, 0x01000193);
    h2 = Math.imul(h2 ^ word, 0x5bd1e995) ^ (h2 >>> 15);
  }
  return `${a.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function sameFloats(a: Float64Array, b: Float64Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
/** The parts of open polylines that lie inside `region` (closed polygons, holes included). */
export function clipLines(lines: PathsD, region: PathsD): PathsD {
  const c = new ClipperD(PRECISION);
  c.addOpenSubjectPaths(lines);
  c.addClipPaths(region);
  const closed: PathsD = [],
    open: PathsD = [];
  c.execute(ClipType.Intersection, FillRule.NonZero, closed, open);
  return open;
}

/** The parts of open polylines that lie outside `region` (closed polygons, holes included). */
export function clipLinesOutside(lines: PathsD, region: PathsD): PathsD {
  if (!lines.length) return [];
  if (!region.length) return copyPaths(lines);
  const c = new ClipperD(PRECISION);
  c.addOpenSubjectPaths(lines);
  c.addClipPaths(region);
  const closed: PathsD = [],
    open: PathsD = [];
  c.execute(ClipType.Difference, FillRule.NonZero, closed, open);
  return open;
}
export const polyArea = (paths: PathsD) => paths.reduce((s, p) => s + areaD(p), 0);

const miter = (paths: PathsD, delta: number) => inflatePathsD(paths, delta, JoinType.Miter, EndType.Polygon, 4, PRECISION);

/** Morphological clean-up: closes hairline gaps between triangles and drops slivers/specks. Miter joins keep the
 * vertex count down (round joins at this scale add an arc to every tessellation vertex). */
export function cleanRegion(paths: PathsD, eps = 0.01, minArea = 0.05, simplifyTolerance = 0.001): PathsD {
  const closed = miter(miter(paths, eps), -eps);
  const opened = simplifyPathsD(miter(miter(closed, -eps), eps), simplifyTolerance, true);
  // Drop tiny islands (positive) and tiny holes (negative).
  return opened.filter(p => Math.abs(areaD(p)) >= minArea);
}

export function pathLength(path: Pt[], closed: boolean): number {
  let len = 0;
  for (let i = 1; i < path.length; i++) len += Math.hypot(path[i]!.x - path[i - 1]!.x, path[i]!.y - path[i - 1]!.y);
  if (closed && path.length > 1) {
    const a = path[path.length - 1]!;
    len += Math.hypot(path[0]!.x - a.x, path[0]!.y - a.y);
  }
  return len;
}

export function bounds2(paths: PathsD) {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const p of paths)
    for (const q of p) {
      minX = Math.min(minX, q.x);
      minY = Math.min(minY, q.y);
      maxX = Math.max(maxX, q.x);
      maxY = Math.max(maxY, q.y);
    }
  return { minX, minY, maxX, maxY };
}

/** `Math.min(...values)` for as many values as a toolpath has: spread, they overflow the call stack at about 120k. */
export function minOf(values: number[]) {
  let min = Infinity;
  for (const v of values) min = Math.min(min, v);
  return min;
}

/** `Math.max(...values)` for as many values as a toolpath has, see `minOf`. */
export function maxOf(values: number[]) {
  let max = -Infinity;
  for (const v of values) max = Math.max(max, v);
  return max;
}

/** Squared distance from point to segment ab. */
export function distPointSegSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax,
    dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  const ex = px - (ax + t * dx),
    ey = py - (ay + t * dy);
  return ex * ex + ey * ey;
}

/** Distance from point to segment ab. */
export function distPointSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  return Math.sqrt(distPointSegSq(px, py, ax, ay, bx, by));
}

export interface RegionBox {
  path: PathD;
  scaled: Path64;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** Pre-compute AABBs and Clipper `Path64` coordinates once per region for repeated point-in-polygon queries. */
export function buildRegionBoxes(region: PathsD): RegionBox[] {
  const boxes: RegionBox[] = new Array(region.length);
  for (let i = 0; i < region.length; i++) {
    const path = region[i]!;
    if (path.length === 0) {
      boxes[i] = { path, scaled: [], minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
      continue;
    }
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (let j = 0; j < path.length; j++) {
      const p = path[j]!;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    boxes[i] = { path, scaled: scalePath64(path, SCALE), minX, maxX, minY, maxY };
  }
  return boxes;
}

/** Point-in-polygon classification against a single pre-scaled `RegionBox` at `PRECISION`. */
export function pointInRegionBox(p: Pt2, box: RegionBox): PointInPolygonResult {
  const scaledPt = Point64Utils.fromPointD(PointDUtils.scale(p, SCALE));
  if (box.scaled.length === 0) return PointInPolygonResult.IsOutside;
  return pointInPolygon(scaledPt, box.scaled);
}

/** Even-odd containment across pre-scaled `RegionBox` loops, bit-identical to `pointInPolygonD(p, path, PRECISION) === IsInside`. */
export function insideRegionBoxes(p: Pt2, boxes: readonly RegionBox[]): boolean {
  if (boxes.length === 0) return false;
  const scaledPt = Point64Utils.fromPointD(PointDUtils.scale(p, SCALE));
  const { x, y } = p;
  let n = 0;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    if (b.scaled.length === 0 || x < b.minX || x > b.maxX || y < b.minY || y > b.maxY) continue;
    if (pointInPolygon(scaledPt, b.scaled) === PointInPolygonResult.IsInside) n++;
  }
  return (n & 1) === 1;
}

/** Sample segment `a -> b` every <= 0.5 mm (minimum 2 intervals) and test containment against `boxes`. */
export function segmentInsideBoxes(
  a: Pt2,
  b: Pt2,
  boxes: readonly RegionBox[],
  options?: { includeStart?: boolean; includeEnd?: boolean }
): boolean {
  if (boxes.length === 0) return false;
  if (
    !Number.isFinite(a.x) ||
    !Number.isFinite(a.y) ||
    !Number.isFinite(b.x) ||
    !Number.isFinite(b.y) ||
    Math.abs(a.x * SCALE) > Number.MAX_SAFE_INTEGER ||
    Math.abs(a.y * SCALE) > Number.MAX_SAFE_INTEGER ||
    Math.abs(b.x * SCALE) > Number.MAX_SAFE_INTEGER ||
    Math.abs(b.y * SCALE) > Number.MAX_SAFE_INTEGER
  ) {
    throw new RangeError('Scaled coordinate exceeds Number.MAX_SAFE_INTEGER in segmentInsideBoxes');
  }
  const includeStart = options?.includeStart ?? true;
  const includeEnd = options?.includeEnd ?? true;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const rawN = Math.ceil(Math.hypot(dx, dy) / 0.5);
  const n = rawN > 2 ? rawN : 2;
  const start = includeStart ? 0 : 1;
  const end = includeEnd ? n : n - 1;
  for (let k = start; k <= end; k++) {
    const t = k / n;
    if (!insideRegionBoxes({ x: a.x + t * dx, y: a.y + t * dy }, boxes)) return false;
  }
  return true;
}

export type { PathD, PathsD };
