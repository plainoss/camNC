import { areaD, type PathD, type PathsD } from 'clipper2-ts';
import { rotatedBox, type Poly2D } from './nest';

export interface CompiledPoly {
  loops: Float64Array[];
  edges: Float64Array;
  probes: { x: number; y: number }[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number; w: number; h: number };
}

export interface MaskGrid {
  inner: Uint32Array;
  outer: Uint32Array;
  rowWords: number;
}

export interface OriTemplate extends MaskGrid {
  idx0: number;
  idy0: number;
  twWords: number;
  th: number;
}

export function toPathD(poly: Poly2D): PathD {
  const out: PathD = [];
  for (let i = 0; i < poly.length; i++) {
    const [x, y] = poly[i]!;
    const prev = out.at(-1);
    if (!prev || Math.hypot(x - prev.x, y - prev.y) > 1e-7) out.push({ x, y });
  }
  if (out.length > 2 && Math.hypot(out[0]!.x - out.at(-1)!.x, out[0]!.y - out.at(-1)!.y) <= 1e-7) out.pop();
  return out;
}

export const rectPath = (x0: number, y0: number, x1: number, y1: number): PathD => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

export const ensureCCW = (path: PathD): PathD => (areaD(path) < 0 ? [...path].reverse() : path);
export const sumAbsArea = (paths: PathsD) => paths.reduce((s, p) => s + Math.abs(areaD(p)), 0);

export function polyBounds(paths: PathsD) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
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

export function isPureAxisRect(item: { w: number; h: number; outlines: Poly2D[]; holes?: Poly2D[] }): boolean {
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

export function packLoop(loop: PathD): Float64Array {
  const arr = new Float64Array(loop.length * 2);
  for (let i = 0; i < loop.length; i++) {
    arr[2 * i] = loop[i]!.x;
    arr[2 * i + 1] = loop[i]!.y;
  }
  return arr;
}

export function inCompiledLoop(x: number, y: number, loop: Float64Array): boolean {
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
  let sx = 0;
  let sy = 0;
  for (const p of loop) {
    sx += p.x;
    sy += p.y;
  }
  const cx = sx / loop.length;
  const cy = sy / loop.length;
  if (inCompiledLoop(cx, cy, packed)) return { x: cx, y: cy };
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!;
    const b = loop[(i + 1) % loop.length]!;
    const c = loop[(i + 2) % loop.length]!;
    const mx = (a.x + b.x + c.x) / 3;
    const my = (a.y + b.y + c.y) / 3;
    if (inCompiledLoop(mx, my, packed)) return { x: mx, y: my };
  }
  return loop[0]!;
}

/** -1 = strictly outside, 0 = on boundary (within 1e-7 mm), 1 = strictly inside. */
function pointPolyStatus(x: number, y: number, poly: CompiledPoly): -1 | 0 | 1 {
  const b = poly.bounds;
  if (x < b.minX - 1e-7 || x > b.maxX + 1e-7 || y < b.minY - 1e-7 || y > b.maxY + 1e-7) return -1;
  const edges = poly.edges;
  let inside = false;
  for (let i = 0; i < edges.length; i += 8) {
    const minX = edges[i]!;
    const minY = edges[i + 1]!;
    const maxX = edges[i + 2]!;
    const maxY = edges[i + 3]!;
    const ax = edges[i + 4]!;
    const ay = edges[i + 5]!;
    const bx = edges[i + 6]!;
    const by = edges[i + 7]!;
    if (x >= minX - 1e-7 && x <= maxX + 1e-7 && y >= minY - 1e-7 && y <= maxY + 1e-7) {
      const dx = bx - ax;
      const dy = by - ay;
      const len2 = dx * dx + dy * dy;
      if (len2 > 1e-14) {
        const cross = dx * (y - ay) - dy * (x - ax);
        if (cross * cross <= 1e-14 * len2) {
          const dot = (x - ax) * dx + (y - ay) * dy;
          if (dot >= 0 && dot <= len2) return 0;
          if ((x - ax) * (x - ax) + (y - ay) * (y - ay) <= 1e-14 || (x - bx) * (x - bx) + (y - by) * (y - by) <= 1e-14) return 0;
        }
      } else if ((x - ax) * (x - ax) + (y - ay) * (y - ay) <= 1e-14) {
        return 0;
      }
    }
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside ? 1 : -1;
}

export const strictlyInsidePoly = (x: number, y: number, poly: CompiledPoly) => pointPolyStatus(x, y, poly) === 1;
export const insideOrOnPoly = (x: number, y: number, poly: CompiledPoly) => pointPolyStatus(x, y, poly) >= 0;

export function insideParity(x: number, y: number, poly: CompiledPoly): boolean {
  let parity = false;
  for (const loop of poly.loops) if (inCompiledLoop(x, y, loop)) parity = !parity;
  return parity;
}

export function compilePoly(paths: PathsD): CompiledPoly {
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
  const bounds = polyBounds(clean);
  const compiled: CompiledPoly = { loops, edges, probes: [], bounds };
  const probes = clean.map(interiorProbe).filter(p => strictlyInsidePoly(p.x, p.y, compiled));
  if (!probes.length && bounds.w > 1e-4 && bounds.h > 1e-4) {
    const sy = bounds.minY + bounds.h * 0.37;
    const xs: number[] = [];
    for (let i = 0; i < edges.length; i += 8) {
      const ay = edges[i + 5]!;
      const by = edges[i + 7]!;
      if (ay > sy !== by > sy) xs.push(edges[i + 4]! + ((edges[i + 6]! - edges[i + 4]!) * (sy - ay)) / (by - ay));
    }
    xs.sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      if (xs[i + 1]! - xs[i]! > 1e-4) {
        const mx = (xs[i]! + xs[i + 1]!) * 0.5;
        if (strictlyInsidePoly(mx, sy, compiled)) {
          probes.push({ x: mx, y: sy });
          break;
        }
      }
    }
  }
  compiled.probes = probes;
  return compiled;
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
  ox0: number,
  oy0: number,
  ox1: number,
  oy1: number,
  checkCol: boolean
): boolean {
  for (let i = 0; i < ae.length; i += 8) {
    const ax0 = ae[i]! + dx;
    const ay0 = ae[i + 1]! + dy;
    const ax1 = ae[i + 2]! + dx;
    const ay1 = ae[i + 3]! + dy;
    if (ax1 < ox0 - 1e-7 || ax0 > ox1 + 1e-7 || ay1 < oy0 - 1e-7 || ay0 > oy1 + 1e-7) continue;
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

function anyLoopPointInside(
  loops: Float64Array[],
  shiftX: number,
  shiftY: number,
  ox0: number,
  oy0: number,
  ox1: number,
  oy1: number,
  target: CompiledPoly,
  targetShiftX: number,
  targetShiftY: number
): boolean {
  for (const loop of loops) {
    const n = loop.length;
    for (let i = 0; i < n; i += 2) {
      const vx = loop[i]! + shiftX;
      const vy = loop[i + 1]! + shiftY;
      if (vx >= ox0 - 1e-7 && vx <= ox1 + 1e-7 && vy >= oy0 - 1e-7 && vy <= oy1 + 1e-7) {
        if (strictlyInsidePoly(vx + targetShiftX, vy + targetShiftY, target)) return true;
      }
      const j = i + 2 < n ? i + 2 : 0;
      const mx = (vx + loop[j]! + shiftX) * 0.5;
      const my = (vy + loop[j + 1]! + shiftY) * 0.5;
      if (mx >= ox0 - 1e-7 && mx <= ox1 + 1e-7 && my >= oy0 - 1e-7 && my <= oy1 + 1e-7) {
        if (strictlyInsidePoly(mx + targetShiftX, my + targetShiftY, target)) return true;
      }
    }
  }
  return false;
}

export function polysOverlap(a: CompiledPoly, ax: number, ay: number, b: CompiledPoly, bx: number, by: number): boolean {
  const dx = ax - bx;
  const dy = ay - by;
  const ox0 = Math.max(a.bounds.minX + dx, b.bounds.minX);
  const oy0 = Math.max(a.bounds.minY + dy, b.bounds.minY);
  const ox1 = Math.min(a.bounds.maxX + dx, b.bounds.maxX);
  const oy1 = Math.min(a.bounds.maxY + dy, b.bounds.maxY);
  if (ox0 >= ox1 - 1e-6 || oy0 >= oy1 - 1e-6) return false;
  if (edgesCross(a.edges, dx, dy, b.edges, ox0, oy0, ox1, oy1, true)) return true;
  for (const p of a.probes) {
    const px = p.x + dx;
    const py = p.y + dy;
    if (px > ox0 && px < ox1 && py > oy0 && py < oy1 && insideParity(px, py, b)) return true;
  }
  for (const p of b.probes) {
    const px = p.x - dx;
    const py = p.y - dy;
    if (p.x > ox0 && p.x < ox1 && p.y > oy0 && p.y < oy1 && insideParity(px, py, a)) return true;
  }
  if (anyLoopPointInside(a.loops, dx, dy, ox0, oy0, ox1, oy1, b, 0, 0)) return true;
  if (anyLoopPointInside(b.loops, 0, 0, ox0, oy0, ox1, oy1, a, -dx, -dy)) return true;
  return false;
}

export function polyInsideHole(child: CompiledPoly, cx: number, cy: number, hole: CompiledPoly): boolean {
  if (
    child.bounds.minX + cx < hole.bounds.minX - 1e-6 ||
    child.bounds.maxX + cx > hole.bounds.maxX + 1e-6 ||
    child.bounds.minY + cy < hole.bounds.minY - 1e-6 ||
    child.bounds.maxY + cy > hole.bounds.maxY + 1e-6
  )
    return false;
  for (const loop of child.loops) {
    const n = loop.length;
    for (let i = 0; i < n; i += 2) {
      const vx = loop[i]! + cx;
      const vy = loop[i + 1]! + cy;
      if (!insideOrOnPoly(vx, vy, hole)) return false;
      const j = i + 2 < n ? i + 2 : 0;
      const mx = (vx + loop[j]! + cx) * 0.5;
      const my = (vy + loop[j + 1]! + cy) * 0.5;
      if (!insideOrOnPoly(mx, my, hole)) return false;
    }
  }
  for (const p of child.probes) if (!insideOrOnPoly(p.x + cx, p.y + cy, hole)) return false;
  if (edgesCross(child.edges, cx, cy, hole.edges, hole.bounds.minX, hole.bounds.minY, hole.bounds.maxX, hole.bounds.maxY, false))
    return false;
  for (const hl of hole.loops) {
    for (let i = 0; i < hl.length; i += 2) {
      if (strictlyInsidePoly(hl[i]! - cx, hl[i + 1]! - cy, child)) return false;
    }
  }
  return true;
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

export function rasterizeMasks(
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

export function testMask(b: MaskGrid, p: OriTemplate, ox: number, oy: number): 'hit' | 'clear' | 'maybe' {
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

export function rotatePoint(x: number, y: number, angleDeg: number): [number, number] {
  if (angleDeg === 0) return [x, y];
  if (angleDeg === 90) return [-y, x];
  if (angleDeg === 180) return [-x, -y];
  if (angleDeg === 270) return [y, -x];
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [x * c - y * s, x * s + y * c];
}

export function transformPaths(paths: PathsD, w: number, h: number, angleDeg: number) {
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

export function sameShape(a: PathsD, b: PathsD): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.length !== b[i]!.length) return false;
    const sa = a[i]!.map(p => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).sort();
    const sb = b[i]!.map(p => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).sort();
    for (let k = 0; k < sa.length; k++) if (sa[k] !== sb[k]) return false;
  }
  return true;
}
