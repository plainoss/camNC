import { areaD, differenceD, EndType, FillRule, inflatePathsD, JoinType, unionD, type PathD, type PathsD } from 'clipper2-ts';
import { PRECISION } from './geom';
import {
  nestRects,
  normalizeAngleDeg,
  rotatedBox,
  toPlacementFields,
  type NestItem,
  type NestOptions,
  type NestResult,
  type Placement,
  type Poly2D,
  type RotationPolicy,
} from './nest';
import { simplifyLoop } from './simplifyLoop';

export interface PolyNestItem extends NestItem {
  /** Closed outer contours in part-local coordinates (mm), relative to [0..w, 0..h]. */
  outlines: Poly2D[];
  /** Closed inner cutouts / through-holes in part-local coordinates (mm). */
  holes?: Poly2D[];
  /** Per-item grain override; falls back to PolyNestOptions.rotation. */
  grain?: boolean;
  /** Explicit candidate angles (overrides rotation policy when provided). */
  anglesDeg?: readonly number[];
}

export interface PolyNestOptions extends NestOptions {
  /** Rotation policy for items without explicit anglesDeg. Default: 'grain'. */
  rotation?: RotationPolicy;
  /** Allow placing smaller parts inside parent through-holes. Default: true in nestPolygons; nestBoard gates on slug hold safety. */
  allowInHole?: boolean;
  /** Minimum clearance from hole walls when nesting inside a hole (defaults to gap). */
  inHoleGap?: number;
  /** Outward-conservative DP simplification tolerance (mm). Default: 0.15. */
  simplifyEps?: number;
}

const EPS = 1e-6;
const CONCAVE_SEEDS: readonly [number, number][] = [
  [0.5, 0.5],
  [0.25, 0.25],
  [0.75, 0.25],
  [0.25, 0.75],
  [0.75, 0.75],
];
const POLICY_ANGLES: Record<RotationPolicy, readonly number[]> = {
  none: [0],
  grain: [0, 180],
  cardinal: [0, 90, 180, 270],
  free: [0, 45, 90, 135, 180, 225, 270, 315],
};

function candidateAngles(item: PolyNestItem, opts: PolyNestOptions): number[] {
  if (item.anglesDeg?.length) return [...new Set(item.anglesDeg.map(a => normalizeAngleDeg(a)))];
  const policy = opts.rotation ?? 'grain';
  if (policy === 'none') return [0];
  if (item.grain === true) return [0, 180];
  if (item.grain === false || (item.canRotate === true && opts.rotation === undefined)) {
    return policy === 'free' ? [...POLICY_ANGLES.free] : [...POLICY_ANGLES.cardinal];
  }
  return [...POLICY_ANGLES[policy]];
}

function toPathD(poly: Poly2D): PathD {
  const out: PathD = [];
  for (let i = 0; i < poly.length; i++) {
    const [x, y] = poly[i]!;
    const prev = out.at(-1);
    if (!prev || Math.hypot(x - prev.x, y - prev.y) > 1e-7) out.push({ x, y });
  }
  if (out.length > 2 && Math.hypot(out[0]!.x - out.at(-1)!.x, out[0]!.y - out.at(-1)!.y) <= 1e-7) out.pop();
  return out;
}

const rectPath = (x0: number, y0: number, x1: number, y1: number): PathD => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

const ensureCCW = (path: PathD): PathD => (areaD(path) < 0 ? [...path].reverse() : path);
const sumAbsArea = (paths: PathsD) => paths.reduce((s, p) => s + Math.abs(areaD(p)), 0);

function polyBounds(paths: PathsD) {
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const loop of paths) {
    for (const p of loop) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  return minX === Infinity
    ? { minX: 0, minY: 0, maxX: 0, maxY: 0, w: 0, h: 0 }
    : { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

function isPureAxisRect(item: PolyNestItem): boolean {
  if (item.holes?.length || item.outlines.length !== 1) return false;
  const loop = toPathD(item.outlines[0]!);
  if (loop.length < 4) return false;
  const b = polyBounds([loop]);
  if (Math.abs(b.minX) > 0.1 || Math.abs(b.minY) > 0.1 || Math.abs(b.maxX - item.w) > 0.1 || Math.abs(b.maxY - item.h) > 0.1) return false;
  for (const p of loop) {
    if (p.x < -0.1 || p.x > item.w + 0.1 || p.y < -0.1 || p.y > item.h + 0.1) return false;
    if (Math.min(Math.abs(p.x), Math.abs(p.x - item.w)) > 0.1 && Math.min(Math.abs(p.y), Math.abs(p.y - item.h)) > 0.1) return false;
  }
  return Math.abs(Math.abs(areaD(loop)) - item.w * item.h) <= 0.1 * (item.w + item.h + 1);
}

interface CompiledPoly {
  loops: Float64Array[];
  edges: Float64Array;
  probes: { x: number; y: number }[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number; w: number; h: number };
}

function packLoop(loop: PathD): Float64Array {
  const arr = new Float64Array(loop.length * 2);
  for (let i = 0; i < loop.length; i++) [arr[2 * i], arr[2 * i + 1]] = [loop[i]!.x, loop[i]!.y];
  return arr;
}

function inCompiledLoop(x: number, y: number, loop: Float64Array): boolean {
  let c = false;
  const n = loop.length >> 1;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const ax = loop[2 * i]!;
    const ay = loop[2 * i + 1]!;
    const bx = loop[2 * j]!;
    const by = loop[2 * j + 1]!;
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) c = !c;
  }
  return c;
}

function interiorProbe(loop: PathD): { x: number; y: number } {
  const packed = packLoop(loop);
  let [sx, sy] = [0, 0];
  for (const p of loop) {
    sx += p.x;
    sy += p.y;
  }
  const cx = sx / loop.length;
  const cy = sy / loop.length;
  if (inCompiledLoop(cx, cy, packed)) return { x: cx, y: cy };
  for (let i = 0; i < loop.length; i++) {
    const [a, b, c] = [loop[i]!, loop[(i + 1) % loop.length]!, loop[(i + 2) % loop.length]!];
    const mx = (a.x + b.x + c.x) / 3;
    const my = (a.y + b.y + c.y) / 3;
    if (inCompiledLoop(mx, my, packed)) return { x: mx, y: my };
  }
  return loop[0]!;
}

function compilePoly(paths: PathsD): CompiledPoly {
  const clean = paths.filter(l => l.length >= 3);
  const loops = clean.map(packLoop);
  const edges = new Float64Array(clean.reduce((s, l) => s + l.length, 0) * 8);
  let k = 0;
  for (const l of clean) {
    for (let i = 0; i < l.length; i++) {
      const a = l[i]!;
      const b = l[(i + 1) % l.length]!;
      edges.set([Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y), a.x, a.y, b.x, b.y], k);
      k += 8;
    }
  }
  return { loops, edges, probes: clean.map(interiorProbe), bounds: polyBounds(clean) };
}

function insideParity(x: number, y: number, poly: CompiledPoly): boolean {
  let parity = false;
  for (const loop of poly.loops) if (inCompiledLoop(x, y, loop)) parity = !parity;
  return parity;
}

function insideCompiled(x: number, y: number, poly: CompiledPoly): boolean {
  if (x <= poly.bounds.minX + 1e-9 || x >= poly.bounds.maxX - 1e-9 || y <= poly.bounds.minY + 1e-9 || y >= poly.bounds.maxY - 1e-9)
    return false;
  return insideParity(x, y, poly);
}

function segsCross(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
  checkCol: boolean
): boolean {
  const abx = bx - ax;
  const aby = by - ay;
  const cdx = dx - cx;
  const cdy = dy - cy;
  const c1 = abx * (cy - ay) - aby * (cx - ax);
  const c2 = abx * (dy - ay) - aby * (dx - ax);
  const c3 = cdx * (ay - cy) - cdy * (ax - cx);
  const c4 = cdx * (by - cy) - cdy * (bx - cx);
  if (((c1 > 1e-7 && c2 < -1e-7) || (c1 < -1e-7 && c2 > 1e-7)) && ((c3 > 1e-7 && c4 < -1e-7) || (c3 < -1e-7 && c4 > 1e-7))) return true;
  if (checkCol && Math.abs(c1) <= 1e-7 && Math.abs(c2) <= 1e-7 && abx * cdx + aby * cdy > 0) {
    const len2 = abx * abx + aby * aby;
    if (len2 > 1e-9) {
      const t0 = ((cx - ax) * abx + (cy - ay) * aby) / len2;
      const t1 = ((dx - ax) * abx + (dy - ay) * aby) / len2;
      if (Math.min(t0, t1) < 1 - 1e-6 && Math.max(t0, t1) > 1e-6) return true;
    }
  }
  return false;
}

function edgesCross(
  ae: Float64Array,
  dx: number,
  dy: number,
  be: Float64Array,
  o: { minX: number; minY: number; maxX: number; maxY: number },
  checkCol: boolean
): boolean {
  for (let i = 0; i < ae.length; i += 8) {
    const ax0 = ae[i]! + dx;
    const ay0 = ae[i + 1]! + dy;
    const ax1 = ae[i + 2]! + dx;
    const ay1 = ae[i + 3]! + dy;
    if (ax1 < o.minX - 1e-7 || ax0 > o.maxX + 1e-7 || ay1 < o.minY - 1e-7 || ay0 > o.maxY + 1e-7) continue;
    const pax = ae[i + 4]! + dx;
    const pay = ae[i + 5]! + dy;
    const pbx = ae[i + 6]! + dx;
    const pby = ae[i + 7]! + dy;
    for (let j = 0; j < be.length; j += 8) {
      if (be[j + 2]! < ax0 - 1e-7 || be[j]! > ax1 + 1e-7 || be[j + 3]! < ay0 - 1e-7 || be[j + 1]! > ay1 + 1e-7) continue;
      if (segsCross(pax, pay, pbx, pby, be[j + 4]!, be[j + 5]!, be[j + 6]!, be[j + 7]!, checkCol)) return true;
    }
  }
  return false;
}

function polysOverlap(a: CompiledPoly, ax: number, ay: number, b: CompiledPoly, bx: number, by: number): boolean {
  const dx = ax - bx;
  const dy = ay - by;
  const ox = {
    minX: Math.max(a.bounds.minX + dx, b.bounds.minX),
    minY: Math.max(a.bounds.minY + dy, b.bounds.minY),
    maxX: Math.min(a.bounds.maxX + dx, b.bounds.maxX),
    maxY: Math.min(a.bounds.maxY + dy, b.bounds.maxY),
  };
  if (ox.minX >= ox.maxX - 1e-6 || ox.minY >= ox.maxY - 1e-6) return false;
  if (edgesCross(a.edges, dx, dy, b.edges, ox, true)) return true;
  for (const p of a.probes) if (insideCompiled(p.x + dx, p.y + dy, b)) return true;
  for (const p of b.probes) if (insideCompiled(p.x - dx, p.y - dy, a)) return true;
  for (const loop of a.loops) if (loop.length && insideCompiled(loop[0]! + dx, loop[1]! + dy, b)) return true;
  for (const loop of b.loops) if (loop.length && insideCompiled(loop[0]! - dx, loop[1]! - dy, a)) return true;
  return false;
}

function segHitsBox(ax: number, ay: number, bx: number, by: number, x0: number, y0: number, x1: number, y1: number): boolean {
  let t0 = 0;
  let t1 = 1;
  const dx = bx - ax;
  const dy = by - ay;
  const clip = (p: number, q: number) => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const t = q / p;
    if (p < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return t0 <= t1;
  };
  return clip(-dx, ax - x0) && clip(dx, x1 - ax) && clip(-dy, ay - y0) && clip(dy, y1 - ay);
}

function rasterizeMasks(
  poly: CompiledPoly,
  sx: number,
  sy: number,
  cell: number,
  cols: number,
  rows: number,
  dst: MaskGrid,
  colOff = 0,
  rowOff = 0
): void {
  const minC = Math.max(0, Math.floor((poly.bounds.minX + sx) / cell) - colOff);
  const maxC = Math.min(cols - 1, Math.floor((poly.bounds.maxX + sx) / cell) - colOff);
  const minR = Math.max(0, Math.floor((poly.bounds.minY + sy) / cell) - rowOff);
  const maxR = Math.min(rows - 1, Math.floor((poly.bounds.maxY + sy) / cell) - rowOff);
  if (minC > maxC || minR > maxR) return;
  const w = maxC - minC + 1;
  const edgeHit = new Uint8Array(w * (maxR - minR + 1));
  const edges = poly.edges;
  for (let i = 0; i < edges.length; i += 8) {
    const ax = edges[i + 4]! + sx;
    const ay = edges[i + 5]! + sy;
    const bx = edges[i + 6]! + sx;
    const by = edges[i + 7]! + sy;
    const ec0 = Math.max(minC, Math.floor((edges[i]! + sx) / cell) - colOff);
    const ec1 = Math.min(maxC, Math.floor((edges[i + 2]! + sx) / cell) - colOff);
    const er0 = Math.max(minR, Math.floor((edges[i + 1]! + sy) / cell) - rowOff);
    const er1 = Math.min(maxR, Math.floor((edges[i + 3]! + sy) / cell) - rowOff);
    for (let r = er0; r <= er1; r++) {
      const y0 = (r + rowOff) * cell;
      const rowBase = (r - minR) * w;
      for (let c = ec0; c <= ec1; c++) {
        if (!edgeHit[rowBase + c - minC] && segHitsBox(ax, ay, bx, by, (c + colOff) * cell, y0, (c + colOff + 1) * cell, y0 + cell))
          edgeHit[rowBase + c - minC] = 1;
      }
    }
  }
  const xs: number[] = [];
  for (let r = minR; r <= maxR; r++) {
    const cy = (r + rowOff + 0.5) * cell;
    xs.length = 0;
    for (let i = 0; i < edges.length; i += 8) {
      const ay = edges[i + 5]! + sy;
      const by = edges[i + 7]! + sy;
      if (ay > cy !== by > cy) xs.push(edges[i + 4]! + sx + ((edges[i + 6]! - edges[i + 4]!) * (cy - ay)) / (by - ay));
    }
    xs.sort((a, b) => a - b);
    const rowWordBase = r * dst.rowWords;
    const hitRow = (r - minR) * w;
    let xi = 0;
    let inside = false;
    for (let c = minC; c <= maxC; c++) {
      const cx = (c + colOff + 0.5) * cell;
      while (xi < xs.length && xs[xi]! < cx) {
        inside = !inside;
        xi++;
      }
      const hit = edgeHit[hitRow + c - minC]!;
      if (hit || inside) dst.outer[rowWordBase + (c >>> 5)]! |= 1 << (c & 31);
      if (!hit && inside) dst.inner[rowWordBase + (c >>> 5)]! |= 1 << (c & 31);
    }
  }
}

function testMask(b: MaskGrid, p: OriTemplate, ox: number, oy: number): 'hit' | 'clear' | 'maybe' {
  const ws = ox >>> 5;
  const bs = ox & 31;
  const is = 32 - bs;
  const mid = p.th >> 1;
  let maybe = false;
  if (bs === 0) {
    for (let i = 0; i < p.th; i++) {
      const ty = i + mid < p.th ? i + mid : i + mid - p.th;
      const bBase = (oy + ty) * b.rowWords + ws;
      const pBase = ty * p.rowWords;
      for (let w = 0; w < p.twWords; w++) {
        if ((b.inner[bBase + w]! & p.inner[pBase + w]!) !== 0) return 'hit';
        if (!maybe && (b.outer[bBase + w]! & p.outer[pBase + w]!) !== 0) maybe = true;
      }
    }
    return maybe ? 'maybe' : 'clear';
  }
  for (let i = 0; i < p.th; i++) {
    const ty = i + mid < p.th ? i + mid : i + mid - p.th;
    const bBase = (oy + ty) * b.rowWords + ws;
    const pBase = ty * p.rowWords;
    let prevIn = 0;
    let prevOut = 0;
    for (let w = 0; w < p.twWords; w++) {
      const pi = p.inner[pBase + w]!;
      if ((b.inner[bBase + w]! & ((pi << bs) | (prevIn >>> is))) !== 0) return 'hit';
      prevIn = pi;
      if (!maybe) {
        const po = p.outer[pBase + w]!;
        if ((b.outer[bBase + w]! & ((po << bs) | (prevOut >>> is))) !== 0) maybe = true;
        prevOut = po;
      }
    }
    if (prevIn >>> is !== 0 && (b.inner[bBase + p.twWords]! & (prevIn >>> is)) !== 0) return 'hit';
    if (!maybe && prevOut >>> is !== 0 && (b.outer[bBase + p.twWords]! & (prevOut >>> is)) !== 0) maybe = true;
  }
  return maybe ? 'maybe' : 'clear';
}

interface MaskGrid {
  inner: Uint32Array;
  outer: Uint32Array;
  rowWords: number;
}
interface OriTemplate extends MaskGrid {
  idx0: number;
  idy0: number;
  twWords: number;
  th: number;
}
interface PreparedOri {
  angleDeg: number;
  box: { minX: number; minY: number; w: number; h: number };
  raw: CompiledPoly;
  dilated: CompiledPoly;
  rawLoops: PathsD;
  holesLocal: PathsD;
}
interface PreparedItem {
  id: string;
  inputIndex: number;
  w: number;
  h: number;
  netArea: number;
  concavityWaste: number;
  hasHoles: boolean;
  oris: PreparedOri[];
}

function rotatePoint(x: number, y: number, angleDeg: number): [number, number] {
  if (angleDeg === 0) return [x, y];
  if (angleDeg === 90) return [-y, x];
  if (angleDeg === 180) return [-x, -y];
  if (angleDeg === 270) return [y, -x];
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [x * c - y * s, x * s + y * c];
}

function transformPaths(paths: PathsD, w: number, h: number, angleDeg: number) {
  const box = rotatedBox(w, h, angleDeg);
  return {
    paths: paths.map(loop =>
      loop.map(p => {
        const [rx, ry] = rotatePoint(p.x, p.y, angleDeg);
        return { x: rx - box.minX, y: ry - box.minY };
      })
    ),
    box,
  };
}

function sameShape(a: PathsD, b: PathsD): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.length !== b[i]!.length) return false;
    const sa = a[i]!.map(p => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).sort();
    const sb = b[i]!.map(p => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).sort();
    for (let k = 0; k < sa.length; k++) if (sa[k] !== sb[k]) return false;
  }
  return true;
}

function prepareItems(items: PolyNestItem[], opts: PolyNestOptions): PreparedItem[] {
  const eps = opts.simplifyEps ?? 0.15;
  const halfGap = opts.gap / 2;
  const arcTol = Math.max(0.12, Math.min(0.3, halfGap * 0.12));
  return items.map((item, inputIndex) => {
    let rawOuters = item.outlines
      .map(toPathD)
      .filter(p => p.length >= 3 && Math.abs(areaD(p)) > 1e-4)
      .map(ensureCCW);
    if (!rawOuters.length) rawOuters = [rectPath(0, 0, item.w, item.h)];
    if (rawOuters.length > 1) rawOuters = unionD(rawOuters, [], FillRule.NonZero, PRECISION);
    const rawHoles = (item.holes ?? [])
      .map(toPathD)
      .filter(p => p.length >= 3 && Math.abs(areaD(p)) > 1e-4)
      .map(ensureCCW);
    const netArea = Math.max(0, sumAbsArea(rawOuters) - sumAbsArea(rawHoles));
    let dropped = false;
    const simpOuters =
      eps > 0
        ? rawOuters.map(p => {
            if (p.length <= 40) return p;
            const s = ensureCCW(simplifyLoop(p, eps));
            if (s.length < p.length) dropped = true;
            return s;
          })
        : rawOuters;
    const effEps = dropped ? eps : 0;
    const safeOuters =
      effEps > 0
        ? inflatePathsD(simpOuters, effEps, JoinType.Round, EndType.Polygon, 2, PRECISION, Math.max(0.05, effEps * 0.35))
        : simpOuters;
    let dilatedOuters =
      halfGap + effEps > 0
        ? inflatePathsD(simpOuters, halfGap + effEps, JoinType.Round, EndType.Polygon, 2, PRECISION, arcTol)
        : simpOuters;
    if (dilatedOuters.some(p => p.length > 64)) {
      const tol = dilatedOuters.some(p => p.length > 100) ? 0.5 : 0.2;
      dilatedOuters = inflatePathsD(
        dilatedOuters.map(p => (p.length > 64 ? ensureCCW(simplifyLoop(p, tol)) : p)),
        tol,
        JoinType.Round,
        EndType.Polygon,
        2,
        PRECISION,
        Math.max(0.15, tol * 0.5)
      );
    }
    const oris: PreparedOri[] = [];
    for (const angleDeg of candidateAngles(item, opts)) {
      const { paths: rawLoops, box } = transformPaths(safeOuters, item.w, item.h, angleDeg);
      const { paths: holesLocal } = transformPaths(rawHoles, item.w, item.h, angleDeg);
      if (
        oris.some(
          o =>
            Math.abs(o.box.w - box.w) < 1e-3 &&
            Math.abs(o.box.h - box.h) < 1e-3 &&
            sameShape(o.rawLoops, rawLoops) &&
            sameShape(o.holesLocal, holesLocal)
        )
      )
        continue;
      oris.push({
        angleDeg,
        box,
        raw: compilePoly(rawLoops),
        dilated: compilePoly(transformPaths(dilatedOuters, item.w, item.h, angleDeg).paths),
        rawLoops,
        holesLocal,
      });
    }
    return {
      id: item.id,
      inputIndex,
      w: item.w,
      h: item.h,
      netArea,
      concavityWaste: Math.max(0, item.w * item.h - netArea),
      hasHoles: rawHoles.length > 0,
      oris,
    };
  });
}

interface HoleBin {
  parentId: string;
  compiled: CompiledPoly;
  area: number;
  placed: { poly: CompiledPoly; x: number; y: number }[];
}

function polyInsideHole(child: CompiledPoly, cx: number, cy: number, hole: CompiledPoly): boolean {
  if (
    child.bounds.minX + cx < hole.bounds.minX - 1e-6 ||
    child.bounds.maxX + cx > hole.bounds.maxX + 1e-6 ||
    child.bounds.minY + cy < hole.bounds.minY - 1e-6 ||
    child.bounds.maxY + cy > hole.bounds.maxY + 1e-6
  )
    return false;
  for (const loop of child.loops)
    for (let i = 0; i < loop.length; i += 2) if (!insideParity(loop[i]! + cx, loop[i + 1]! + cy, hole)) return false;
  for (const p of child.probes) if (!insideParity(p.x + cx, p.y + cy, hole)) return false;
  if (edgesCross(child.edges, cx, cy, hole.edges, hole.bounds, false)) return false;
  for (let li = 1; li < hole.loops.length; li++) {
    const hl = hole.loops[li]!;
    if (hl.length >= 2 && insideCompiled(hl[0]! - cx, hl[1]! - cy, child)) return false;
  }
  return true;
}

interface PlacedObstacle {
  dilated: CompiledPoly;
  x: number;
  y: number;
  rawBounds: { minX: number; minY: number; maxX: number; maxY: number };
  concavityWaste: number;
}
interface SheetPacked {
  placements: Placement[];
  unplaced: string[];
  maxX: number;
  maxY: number;
  netArea: number;
}

const axisCoords = (min: number, max: number, extras: number[], step: number) => {
  const arr = [min, ...extras.filter(v => v > min + 1e-3 && v <= max + 1e-3)];
  for (let v = min + step; v <= max + EPS; v += step) arr.push(Math.min(v, max));
  return arr.sort((a, b) => a - b);
};

function packSheet(
  order: PreparedItem[],
  bin: { w: number; h: number },
  opts: PolyNestOptions,
  scoreMode: 'bl' | 'bbox',
  templateCache: Map<PreparedOri, OriTemplate>,
  cell: number,
  abortArea?: number
): SheetPacked | undefined {
  const { gap, margin } = opts;
  const keepOuts = opts.keepOuts ?? [];
  const allowInHole = opts.allowInHole ?? true;
  const inHoleGap = Math.max(gap, opts.inHoleGap ?? gap);
  const halfGap = gap / 2;
  const padCells = Math.ceil((halfGap + (opts.simplifyEps ?? 0.15) + cell) / cell);
  const bx0Cells = -padCells;
  const by0Cells = -padCells;
  const cols = Math.ceil(bin.w / cell) + 2 * padCells + 2;
  const rowWords = Math.ceil(cols / 32);
  const maxRows = Math.ceil(bin.h / cell) + 2 * padCells + 2;
  const estTotalArea = order.reduce((s, it) => s + it.netArea, 0);
  const maxItemH = Math.max(0, ...order.flatMap(it => it.oris.map(o => o.box.h)));
  const estH = Math.min(bin.h, Math.max(maxItemH + 2 * margin, (estTotalArea / Math.max(1, bin.w - 2 * margin)) * 2.5 + 2 * margin));
  let allocRows = Math.min(maxRows, Math.max(32, Math.ceil(estH / cell) + 2 * padCells + 16));
  const boardMask: MaskGrid = { inner: new Uint32Array(allocRows * rowWords), outer: new Uint32Array(allocRows * rowWords), rowWords };

  const ensureRows = (neededRow: number) => {
    if (neededRow < allocRows) return;
    const nextRows = Math.min(maxRows, Math.max(neededRow + 16, allocRows * 2));
    const nextIn = new Uint32Array(nextRows * rowWords);
    const nextOut = new Uint32Array(nextRows * rowWords);
    nextIn.set(boardMask.inner);
    nextOut.set(boardMask.outer);
    boardMask.inner = nextIn;
    boardMask.outer = nextOut;
    allocRows = nextRows;
  };

  const obstacles: PlacedObstacle[] = [];
  for (const k of keepOuts) {
    const kp = compilePoly([rectPath(k.x - halfGap, k.y - halfGap, k.x + k.w + halfGap, k.y + k.h + halfGap)]);
    ensureRows(Math.ceil((kp.bounds.maxY - by0Cells * cell) / cell) + 1);
    rasterizeMasks(kp, 0, 0, cell, cols, allocRows, boardMask, bx0Cells, by0Cells);
    obstacles.push({ dilated: kp, x: 0, y: 0, rawBounds: kp.bounds, concavityWaste: 0 });
  }

  const getTemplate = (ori: PreparedOri): OriTemplate => {
    let t = templateCache.get(ori);
    if (!t) {
      const idx0 = Math.floor(ori.dilated.bounds.minX / cell);
      const idy0 = Math.floor(ori.dilated.bounds.minY / cell);
      const tw = Math.ceil((ori.dilated.bounds.maxX - idx0 * cell) / cell) + 1;
      const th = Math.ceil((ori.dilated.bounds.maxY - idy0 * cell) / cell) + 1;
      const twWords = Math.ceil(tw / 32);
      t = { idx0, idy0, twWords, th, rowWords: twWords, inner: new Uint32Array(th * twWords), outer: new Uint32Array(th * twWords) };
      rasterizeMasks(ori.dilated, -idx0 * cell, -idy0 * cell, cell, tw, th, t, 0, 0);
      templateCache.set(ori, t);
    }
    return t;
  };

  const collidesAt = (poly: CompiledPoly, x: number, y: number) => obstacles.some(o => polysOverlap(poly, x, y, o.dilated, o.x, o.y));
  const binarySlide = (lo: number, hi: number, fixed: number, horiz: boolean, valid: (x: number, y: number) => boolean, steps = 8) => {
    let a = lo;
    let b = hi;
    if (horiz ? valid(a, fixed) : valid(fixed, a)) return a;
    for (let s = 0; s < steps; s++) {
      const m = (a + b) * 0.5;
      if (horiz ? valid(m, fixed) : valid(fixed, m)) b = m;
      else a = m;
    }
    return b;
  };

  const compactSheet = (ori: PreparedOri, x0: number, y0: number, minPx: number, minPy: number): { x: number; y: number } => {
    const valid = (x: number, y: number) => !collidesAt(ori.dilated, x, y);
    const steps = order.length > 20 ? 5 : 8;
    let lx = binarySlide(minPx, x0, y0, true, valid, steps);
    const ly = binarySlide(minPy, y0, lx, false, valid, steps);
    lx = binarySlide(minPx, lx, ly, true, valid, 3);
    let dy = binarySlide(minPy, y0, x0, false, valid, steps);
    const dx = binarySlide(minPx, x0, dy, true, valid, steps);
    dy = binarySlide(minPy, dy, dx, false, valid, 3);
    const s1 = scoreMode === 'bl' ? [ly + ori.box.h, lx] : [lx + ori.box.w, ly];
    const s2 = scoreMode === 'bl' ? [dy + ori.box.h, dx] : [dx + ori.box.w, dy];
    return s2[0]! < s1[0]! - 1e-6 || (Math.abs(s2[0]! - s1[0]!) <= 1e-6 && s2[1]! < s1[1]!) ? { x: dx, y: dy } : { x: lx, y: ly };
  };

  const holeBins: HoleBin[] = [];
  const registerHoles = (item: PreparedItem, ori: PreparedOri, px: number, py: number) => {
    if (!allowInHole || !ori.holesLocal.length) return;
    let usable = inflatePathsD(
      ori.holesLocal.map(l => l.map(p => ({ x: p.x + px, y: p.y + py }))),
      -inHoleGap,
      JoinType.Round,
      EndType.Polygon,
      2,
      PRECISION,
      0.15
    );
    if (!usable.length) return;
    if (keepOuts.length) {
      usable = differenceD(
        usable,
        keepOuts.map(k => rectPath(k.x - gap, k.y - gap, k.x + k.w + gap, k.y + k.h + gap)),
        FillRule.NonZero,
        PRECISION
      );
    }
    const holes = usable.filter(p => areaD(p) < -1);
    for (const rawOuter of usable.filter(p => areaD(p) > 1)) {
      const outer =
        rawOuter.length > 48
          ? inflatePathsD([ensureCCW(simplifyLoop(rawOuter, 0.15))], -0.15, JoinType.Round, EndType.Polygon, 2, PRECISION, 0.15)[0]
          : rawOuter;
      if (!outer || outer.length < 3) continue;
      const compiled = compilePoly([outer, ...holes.filter(h => h[0] && inCompiledLoop(h[0].x, h[0].y, packLoop(outer)))]);
      if (compiled.bounds.w >= 1 && compiled.bounds.h >= 1)
        holeBins.push({ parentId: item.id, compiled, area: Math.abs(areaD(outer)), placed: [] });
    }
  };

  const tryPlaceInHole = (item: PreparedItem): Placement | undefined => {
    if (!allowInHole || !holeBins.length) return undefined;
    for (const hb of [...holeBins].filter(b => b.area >= item.netArea).sort((a, b) => a.area - b.area)) {
      const b = hb.compiled.bounds;
      for (const ori of item.oris) {
        if (ori.box.w > b.w + EPS || ori.box.h > b.h + EPS) continue;
        const step = Math.max(2, Math.min(b.w, b.h) / 18);
        const probe = ori.raw.probes[0];
        const valid = (x: number, y: number) =>
          (!probe || insideParity(probe.x + x, probe.y + y, hb.compiled)) &&
          hb.placed.every(pl => !polysOverlap(ori.dilated, x, y, pl.poly, pl.x, pl.y)) &&
          polyInsideHole(ori.raw, x, y, hb.compiled);
        const ys = axisCoords(
          b.minY,
          b.maxY - ori.box.h,
          hb.placed.map(p => p.poly.bounds.maxY + p.y),
          step
        );
        const xs = axisCoords(
          b.minX,
          b.maxX - ori.box.w,
          hb.placed.map(p => p.poly.bounds.maxX + p.x),
          step
        );
        let hitX = -1;
        let hitY = -1;
        outerLoop: for (const y of ys)
          for (const x of xs)
            if (valid(x, y)) {
              hitX = x;
              hitY = y;
              break outerLoop;
            }
        if (hitX < 0) continue;
        const dy = binarySlide(b.minY, hitY, hitX, false, valid, 8);
        const dx = binarySlide(b.minX, hitX, dy, true, valid, 8);
        hb.placed.push({ poly: ori.dilated, x: dx, y: dy });
        return { id: item.id, x: dx, y: dy, ...toPlacementFields(ori.angleDeg, hb.parentId) };
      }
    }
    return undefined;
  };

  const placements: Placement[] = [];
  const unplaced: string[] = [];
  let maxX = 0;
  let maxY = 0;
  let netArea = 0;

  for (const item of order) {
    const inHole = tryPlaceInHole(item);
    if (inHole) {
      placements.push(inHole);
      netArea += item.netArea;
      continue;
    }
    let best: { ori: PreparedOri; x: number; y: number; s1: number; s2: number; s3: number } | undefined;
    for (const ori of item.oris) {
      const minPx = margin;
      const maxPx = bin.w - margin - ori.box.w;
      const minPy = margin;
      const maxPy = bin.h - margin - ori.box.h;
      if (maxPx < minPx - EPS || maxPy < minPy - EPS) continue;
      const tpl = getTemplate(ori);
      const gxMin = Math.ceil((minPx - EPS) / cell);
      const gxMax = Math.floor((maxPx + EPS) / cell);
      const gyMin = Math.ceil((minPy - EPS) / cell);
      const gyMax = Math.floor((maxPy + EPS) / cell);
      const tryExactSpot = (x: number, y: number): boolean => {
        if (x < minPx - EPS || x > maxPx + EPS || y < minPy - EPS || y > maxPy + EPS) return false;
        const cx = Math.max(minPx, Math.min(maxPx, x));
        const cy = Math.max(minPy, Math.min(maxPy, y));
        if (collidesAt(ori.dilated, cx, cy)) return false;
        const c = compactSheet(ori, cx, cy, minPx, minPy);
        const s1 = scoreMode === 'bl' ? c.y + ori.box.h : Math.max(maxX, c.x + ori.box.w) * Math.max(maxY, c.y + ori.box.h);
        const s2 = scoreMode === 'bl' ? c.x : c.y + ori.box.h;
        const s3 = scoreMode === 'bl' ? c.y : c.x;
        if (!best || s1 < best.s1 - EPS || (s1 <= best.s1 + EPS && (s2 < best.s2 - EPS || (s2 <= best.s2 + EPS && s3 < best.s3 - EPS))))
          best = { ori, x: c.x, y: c.y, s1, s2, s3 };
        return true;
      };
      const scanExactRow = (y: number): boolean => {
        if (minPx < gxMin * cell - EPS && tryExactSpot(minPx, y)) return true;
        for (let gx = gxMin; gx <= gxMax; gx++) if (tryExactSpot(gx * cell, y)) return true;
        return maxPx > gxMax * cell + EPS && tryExactSpot(maxPx, y);
      };
      for (const obs of obstacles) {
        if (obs.concavityWaste < item.netArea * 0.9) continue;
        const rb = obs.rawBounds;
        if (ori.box.w > rb.maxX - rb.minX + EPS || ori.box.h > rb.maxY - rb.minY + EPS) continue;
        const xSpan = Math.max(0, rb.maxX - rb.minX - ori.box.w);
        const ySpan = Math.max(0, rb.maxY - rb.minY - ori.box.h);
        for (const [tx, ty] of CONCAVE_SEEDS) tryExactSpot(rb.minX + xSpan * tx, rb.minY + ySpan * ty);
      }
      const foundMinRow = minPy < gyMin * cell - EPS && scanExactRow(minPy);
      let rowsAfterHit = foundMinRow ? 1 : 2;
      for (let gy = gyMin; gy <= gyMax && rowsAfterHit > 0; gy++) {
        const y = gy * cell;
        if (best && scoreMode === 'bl' && y + ori.box.h > best.s1 + cell + EPS) break;
        const oy = gy + tpl.idy0 - by0Cells;
        ensureRows(oy + tpl.th + 1);
        let rowHit = minPx < gxMin * cell - EPS && tryExactSpot(minPx, y);
        if (!rowHit) {
          for (let gx = gxMin; gx <= gxMax; gx++) {
            const res = testMask(boardMask, tpl, gx + tpl.idx0 - bx0Cells, oy);
            if (res === 'hit') continue;
            if (res === 'maybe' && collidesAt(ori.dilated, gx * cell, y)) continue;
            if (tryExactSpot(gx * cell, y)) {
              rowHit = true;
              break;
            }
          }
        }
        if (!rowHit && maxPx > gxMax * cell + EPS && tryExactSpot(maxPx, y)) rowHit = true;
        if (rowHit) rowsAfterHit--;
      }
      if (!foundMinRow && maxPy > gyMax * cell + EPS) scanExactRow(maxPy);
    }
    if (!best) {
      unplaced.push(item.id);
      continue;
    }
    const { ori, x, y } = best;
    ensureRows(Math.ceil((y + ori.dilated.bounds.maxY - by0Cells * cell) / cell) + 1);
    rasterizeMasks(ori.dilated, x, y, cell, cols, allocRows, boardMask, bx0Cells, by0Cells);
    obstacles.push({
      dilated: ori.dilated,
      x,
      y,
      rawBounds: { minX: x, minY: y, maxX: x + ori.box.w, maxY: y + ori.box.h },
      concavityWaste: item.concavityWaste,
    });
    placements.push({ id: item.id, x, y, ...toPlacementFields(ori.angleDeg) });
    registerHoles(item, ori, x, y);
    maxX = Math.max(maxX, x + ori.box.w);
    maxY = Math.max(maxY, y + ori.box.h);
    netArea += item.netArea;
    if (abortArea !== undefined && (maxX + margin) * (maxY + margin) > abortArea * (1 + 1e-9)) return undefined;
  }
  return { placements, unplaced, maxX, maxY, netArea };
}

function buildOrders(prepared: PreparedItem[], allowInHole: boolean): PreparedItem[][] {
  const byInput = (a: PreparedItem, b: PreparedItem) => a.inputIndex - b.inputIndex;
  return [
    [...prepared].sort((a, b) => b.netArea - a.netArea || byInput(a, b)),
    [...prepared].sort((a, b) => Math.max(b.w, b.h) - Math.max(a.w, a.h) || b.netArea - a.netArea || byInput(a, b)),
    [...prepared].sort((a, b) =>
      allowInHole && a.hasHoles !== b.hasHoles
        ? a.hasHoles
          ? -1
          : 1
        : b.concavityWaste - a.concavityWaste || b.w * b.h - a.w * a.h || byInput(a, b)
    ),
  ];
}

const elongation = (b: { w: number; h: number }) => Math.max(b.w, b.h) / Math.max(1e-6, Math.min(b.w, b.h));

function fittedCandidateWidths(prepared: PreparedItem[], gap: number, margin: number, extra: number[] = []): number[] {
  const minW = Math.max(1, ...prepared.map(it => Math.min(...it.oris.map(o => o.box.w))));
  const sumW = Math.max(
    minW,
    prepared.reduce((s, it) => s + Math.min(...it.oris.map(o => o.box.w)), 0) + gap * Math.max(0, prepared.length - 1)
  );
  const sumArea = prepared.reduce((s, it) => s + it.netArea, 0);
  const base =
    prepared.length >= 16
      ? [minW, Math.sqrt(sumArea) * 1.15, Math.sqrt(sumArea) * 1.4, Math.sqrt(sumArea) * 1.65, sumW]
      : [minW, Math.sqrt(sumArea), Math.sqrt(sumArea) * 1.3, Math.sqrt(sumArea) * 1.7, Math.sqrt(sumArea) * 2.2, (minW + sumW) * 0.5, sumW];
  const raw = [...base, ...extra.map(w => w - 2 * margin)].map(w => Math.ceil(Math.max(minW, Math.min(sumW, w)))).sort((a, b) => a - b);
  const uniq: number[] = [];
  for (const w of raw) if (!uniq.length || w - uniq.at(-1)! > 1) uniq.push(w);
  return uniq.slice(0, prepared.length >= 16 ? 5 : 7).map(w => w + 2 * margin);
}

function rectBaseline(items: PolyNestItem[], opts: PolyNestOptions): NestResult | undefined {
  const mapped: NestItem[] = [];
  for (const it of items) {
    const angles = candidateAngles(it, opts);
    if (!angles.includes(0)) return undefined;
    mapped.push({ id: it.id, w: it.w, h: it.h, canRotate: angles.includes(90) });
  }
  return nestRects(mapped, opts);
}

/** True-shape polygon nesting with outward-conservative simplification, dual-bitset grid acceleration, sub-cell compaction, multi-angle rotation, and optional dynamic in-hole packing. */
export function nestPolygons(items: PolyNestItem[], opts: PolyNestOptions): NestResult {
  if (!items.length) {
    return opts.board
      ? { board: opts.board, placements: [], unplaced: [], yield: 0 }
      : { board: { w: 2 * opts.margin, h: 2 * opts.margin }, placements: [], unplaced: [], yield: 0 };
  }
  const allowInHole = opts.allowInHole ?? true;
  const hasAnyHoles = items.some(it => (it.holes?.length ?? 0) > 0);
  if (
    (!allowInHole || !hasAnyHoles) &&
    items.every(it => {
      if (!isPureAxisRect(it)) return false;
      const angles = candidateAngles(it, opts);
      return (
        angles.includes(0) &&
        angles.every(a => a === 0 || a === 90 || a === 180 || a === 270) &&
        (!angles.includes(270) || angles.includes(90))
      );
    })
  ) {
    return nestRects(
      items.map(it => ({ id: it.id, w: it.w, h: it.h, canRotate: candidateAngles(it, opts).includes(90) })),
      opts
    );
  }
  const prepared = prepareItems(items, opts);
  const index = new Map(items.map((it, i) => [it.id, i]));
  const byInput = <T>(xs: T[], id: (x: T) => string) => [...xs].sort((a, b) => index.get(id(a))! - index.get(id(b))!);
  const finish = (board: { w: number; h: number }, p: SheetPacked): NestResult => ({
    board,
    placements: byInput(p.placements, pl => pl.id),
    unplaced: byInput(p.unplaced, id => id),
    yield: board.w * board.h > 0 ? p.netArea / (board.w * board.h) : 0,
  });
  const allOrders = buildOrders(prepared, allowInHole);
  const orders = items.length >= 16 ? [allOrders[0]!, allOrders[2]!] : allOrders;
  const scoreModes: ('bl' | 'bbox')[] = items.length <= 12 && !opts.quick ? ['bl', 'bbox'] : ['bl'];

  if (opts.board) {
    const bin = opts.board;
    const cell = Math.max(2.0, Math.min(bin.w, bin.h) / 160, Math.max(bin.w, bin.h) / 256);
    const tplCache = new Map<PreparedOri, OriTemplate>();
    let best: SheetPacked | undefined;
    const maxPostpone = opts.quick || items.length > 20 ? 0 : Math.min(4, items.length - 1);
    for (let postpone = 0; postpone <= maxPostpone && (!postpone || best!.unplaced.length > 0); postpone++) {
      for (const baseOrder of orders) {
        const order = postpone ? [...baseOrder.slice(postpone), ...baseOrder.slice(0, postpone)] : baseOrder;
        for (const mode of scoreModes) {
          const p = packSheet(order, bin, opts, mode, tplCache, cell);
          if (
            p &&
            (!best || p.netArea > best.netArea + EPS || (p.netArea >= best.netArea - EPS && p.maxX * p.maxY < best.maxX * best.maxY - EPS))
          )
            best = p;
        }
      }
    }
    const polyRes = finish(bin, best ?? { placements: [], unplaced: items.map(i => i.id), maxX: 0, maxY: 0, netArea: 0 });
    const rb = rectBaseline(items, opts);
    if (rb && rb.unplaced.length < polyRes.unplaced.length) {
      const placedSet = new Set(rb.placements.map(p => p.id));
      const rbNet = prepared.filter(p => placedSet.has(p.id)).reduce((s, p) => s + p.netArea, 0);
      if (rbNet > (best?.netArea ?? 0) + EPS) return { ...rb, yield: bin.w * bin.h > 0 ? rbNet / (bin.w * bin.h) : 0 };
    }
    return polyRes;
  }

  const keepOuts = opts.keepOuts ?? [];
  const rb = rectBaseline(items, opts);
  const maxH =
    prepared.reduce((s, it) => s + Math.max(it.w, it.h) + opts.gap, 0) +
    2 * opts.margin +
    Math.max(0, ...keepOuts.map(k => k.y + k.h + opts.gap));
  const widths = fittedCandidateWidths(prepared, opts.gap, opts.margin, rb ? [rb.board.w] : []);
  const estTotalArea = prepared.reduce((s, it) => s + it.netArea, 0);
  const maxItemH = Math.max(0, ...prepared.flatMap(it => it.oris.map(o => o.box.h)));

  let best: { board: { w: number; h: number }; p: SheetPacked } | undefined;
  const rbArea = rb ? rb.board.w * rb.board.h : Infinity;
  for (const w of widths) {
    const estH = Math.min(
      maxH,
      Math.max(maxItemH + 2 * opts.margin, (estTotalArea / Math.max(1, w - 2 * opts.margin)) * 2.5 + 2 * opts.margin)
    );
    const cell = Math.max(2.0, w / 220, estH / 220);
    const tplCache = new Map<PreparedOri, OriTemplate>();
    const bin = { w, h: maxH };
    for (const order of orders) {
      const p = packSheet(order, bin, opts, 'bl', tplCache, cell, Math.min(rbArea, best ? best.board.w * best.board.h : Infinity));
      if (!p || p.unplaced.length) continue;
      const bw = Math.max(2 * opts.margin, p.maxX + opts.margin, ...keepOuts.map(k => k.x + k.w + opts.margin));
      const bh = Math.max(2 * opts.margin, p.maxY + opts.margin, ...keepOuts.map(k => k.y + k.h + opts.margin));
      const board = { w: bw, h: bh };
      const a = board.w * board.h;
      const ba = best ? best.board.w * best.board.h : Infinity;
      if (a < ba * (1 - 1e-9) || (a <= ba * (1 + 1e-9) && elongation(board) < elongation(best!.board) - 1e-9)) best = { board, p };
    }
  }
  if (rb && (!best || rbArea < best.board.w * best.board.h * (1 - 1e-9))) return { ...rb, yield: rbArea > 0 ? estTotalArea / rbArea : 0 };
  if (!best) throw new Error('nestPolygons: no board fits the parts');
  return finish(best.board, best.p);
}

export function polyNetArea(outlines: Poly2D[], holes: Poly2D[] = []): number {
  return Math.max(
    0,
    sumAbsArea(outlines.map(toPathD).filter(p => p.length >= 3)) - sumAbsArea(holes.map(toPathD).filter(p => p.length >= 3))
  );
}
