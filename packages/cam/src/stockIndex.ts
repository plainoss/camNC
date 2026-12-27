import { pointInPolygonD, PointInPolygonResult } from 'clipper2-ts';
import { PRECISION, unionMany, type PathD, type PathsD, type Pt } from './geom';
import { below, boxOverlapsXY, hashSweep5, segmentDistanceXY, sweptCapsule } from './stockGeometry';
import { kEpsilon, kGridGuard, kIndexCell, type Box2D, type Sweep } from './stockTypes';

const kCellOffset = 0x2000000;
const kCellStride = 0x4000000;
const cellInRange = (i: number, j: number): boolean => i >= -kCellOffset && i < kCellOffset && j >= -kCellOffset && j < kCellOffset;
const packCell = (i: number, j: number): number => (i + kCellOffset) * kCellStride + (j + kCellOffset);
const cmpAsc = (p: number, q: number): number => p - q;
const innerCapsuleCache = new WeakMap<Sweep, { radius: number; tolerance: number; capsule: PathD }>();

/** Spatial plan-grid index and capsule union cache for recorded sweeps. */
export class StockSweepIndex {
  private readonly cells = new Map<number, number[]>();
  private overflowCells?: Map<string, number[]>;
  private nearStamp = new Int32Array(256);
  private nearEpoch = 0;
  private readonly nearIndices: number[] = [];
  private readonly dedupBuckets = new Map<number, number[]>();
  private indexed = 0;

  reset(): void {
    this.cells.clear();
    this.overflowCells?.clear();
    this.indexed = 0;
  }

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
  near(sweeps: readonly Sweep[], a: Pt, b: Pt, radius: number): number[] {
    let lastKey = -1;
    let lastList: number[] | undefined;
    for (; this.indexed < sweeps.length; this.indexed++) {
      const s = sweeps[this.indexed]!,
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
    if (this.nearStamp.length < sweeps.length) {
      let cap = this.nearStamp.length || 256;
      while (cap < sweeps.length) cap *= 2;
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

  /**
   * The sweeps below z, clipped to it; with a query segment, only those within `radius` of it. A pass cut again one
   * stepdown lower leaves the same sweep in plan, so a repeat is left out: it adds nothing to the union.
   */
  at(sweeps: readonly Sweep[], z: number, a?: Pt, b?: Pt, radius = 0): Sweep[] {
    const hasSeg = a !== undefined && b !== undefined;
    const ax = hasSeg ? a.x : 0,
      ay = hasSeg ? a.y : 0,
      bx = hasSeg ? b.x : 0,
      by = hasSeg ? b.y : 0;
    const indices = hasSeg ? this.near(sweeps, a, b, radius) : undefined;
    const count = indices ? indices.length : sweeps.length;
    const out: Sweep[] = [];
    let buckets: Map<number, number[]> | undefined;
    for (let idx = 0; idx < count; idx++) {
      const sweep = sweeps[indices ? indices[idx]! : idx]!;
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

  innerCapsules(sweeps: readonly Sweep[], tolerance: number, unionGuard: number): PathsD {
    const capsules: PathsD = [];
    const useCache = unionGuard === 0;
    for (let i = 0; i < sweeps.length; i++) {
      const sweep = sweeps[i]!;
      if (sweep.radius <= unionGuard) continue;
      let capsule: PathD;
      if (useCache) {
        const hit = innerCapsuleCache.get(sweep);
        if (hit && hit.radius === sweep.radius && hit.tolerance === tolerance) {
          capsule = hit.capsule;
        } else {
          capsule = sweptCapsule({ x: sweep.fx, y: sweep.fy }, { x: sweep.tx, y: sweep.ty }, sweep.radius, tolerance, 'inner');
          innerCapsuleCache.set(sweep, { radius: sweep.radius, tolerance, capsule });
        }
      } else {
        capsule = sweptCapsule({ x: sweep.fx, y: sweep.fy }, { x: sweep.tx, y: sweep.ty }, sweep.radius - unionGuard, tolerance, 'inner');
      }
      if (capsule.length > 2) capsules.push(capsule);
    }
    return capsules;
  }

  removal(sweeps: readonly Sweep[], tolerance: number): PathsD {
    const unionGuard = kGridGuard * Math.ceil(Math.log2(Math.max(1, sweeps.length / 256)));
    const capsules = this.innerCapsules(sweeps, tolerance, unionGuard);
    return capsules.length ? unionMany(capsules) : [];
  }
}

export function pathsBBox(paths: PathsD): Box2D | undefined {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!;
    for (let j = 0; j < path.length; j++) {
      const p = path[j]!;
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
  }
  return x0 <= x1 && y0 <= y1 ? { x0, y0, x1, y1 } : undefined;
}

export function filterSweepsByBox(sweeps: readonly Sweep[], box: Box2D, pad: number): Sweep[] {
  const bx0 = box.x0 - pad,
    by0 = box.y0 - pad,
    bx1 = box.x1 + pad,
    by1 = box.y1 + pad;
  const out: Sweep[] = [];
  for (let i = 0; i < sweeps.length; i++) {
    const s = sweeps[i]!;
    const r = s.radius;
    const sx0 = (s.fx < s.tx ? s.fx : s.tx) - r;
    const sx1 = (s.fx > s.tx ? s.fx : s.tx) + r;
    const sy0 = (s.fy < s.ty ? s.fy : s.ty) - r;
    const sy1 = (s.fy > s.ty ? s.fy : s.ty) + r;
    if (sx1 >= bx0 && sx0 <= bx1 && sy1 >= by0 && sy0 <= by1) out.push(s);
  }
  return out;
}

export function pathsBoxes(paths: PathsD): Box2D[] {
  const boxes: Box2D[] = [];
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!;
    if (!path.length) continue;
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (let j = 0; j < path.length; j++) {
      const p = path[j]!;
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
    if (x0 <= x1 && y0 <= y1) boxes.push({ x0, y0, x1, y1 });
  }
  return boxes;
}

export function filterSweepsByBoxes(sweeps: readonly Sweep[], boxes: readonly Box2D[], pad: number, skip?: Uint8Array): Sweep[] {
  const out: Sweep[] = [];
  for (let i = 0; i < sweeps.length; i++) {
    if (skip?.[i]) continue;
    const s = sweeps[i]!;
    const r = s.radius + pad;
    const sx0 = (s.fx < s.tx ? s.fx : s.tx) - r;
    const sx1 = (s.fx > s.tx ? s.fx : s.tx) + r;
    const sy0 = (s.fy < s.ty ? s.fy : s.ty) - r;
    const sy1 = (s.fy > s.ty ? s.fy : s.ty) + r;
    for (let b = 0; b < boxes.length; b++) {
      const box = boxes[b]!;
      if (sx1 >= box.x0 && sx0 <= box.x1 && sy1 >= box.y0 && sy0 <= box.y1) {
        out.push(s);
        break;
      }
    }
  }
  return out;
}

function pointSegDistSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax,
    dy = by - ay;
  const square = dx * dx + dy * dy;
  let t = square ? ((px - ax) * dx + (py - ay) * dy) / square : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = px - (ax + t * dx),
    ey = py - (ay + t * dy);
  return ex * ex + ey * ey;
}

function pointInPaths(x: number, y: number, paths: PathsD): boolean {
  let parity = 0;
  const pt = { x, y };
  for (let i = 0; i < paths.length; i++) {
    if (pointInPolygonD(pt, paths[i]!, PRECISION) !== PointInPolygonResult.IsOutside) parity ^= 1;
  }
  return parity === 1;
}

export function sampleCoveragePoints(paths: PathsD, a?: Pt, b?: Pt): number[] {
  const pts: number[] = [];
  for (let pIdx = 0; pIdx < paths.length; pIdx++) {
    const path = paths[pIdx]!;
    const len = path.length;
    if (!len) continue;
    let sx = 0,
      sy = 0;
    const stride = Math.max(1, Math.floor(len / 24));
    for (let i = 0; i < len; i++) {
      const p = path[i]!;
      sx += p.x;
      sy += p.y;
      if (i % stride === 0) {
        const q = path[(i + 1) % len]!;
        pts.push(p.x, p.y, 0.5 * (p.x + q.x), 0.5 * (p.y + q.y));
      }
    }
    const cx = sx / len,
      cy = sy / len;
    if (paths.length === 1 || pointInPaths(cx, cy, paths)) pts.push(cx, cy);
    const half = len >> 1;
    for (let i = 0; i < half; i += stride) {
      const p = path[i]!,
        q = path[i + half]!;
      const mx = 0.5 * (p.x + q.x),
        my = 0.5 * (p.y + q.y);
      if (paths.length === 1 || pointInPaths(mx, my, paths)) pts.push(mx, my);
    }
  }
  if (a && b) {
    const dx = b.x - a.x,
      dy = b.y - a.y,
      len = Math.hypot(dx, dy);
    const nx = len > kEpsilon ? -dy / len : 0,
      ny = len > kEpsilon ? dx / len : 0;
    const steps = Math.min(36, Math.max(6, Math.ceil(len / 1.0)));
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      const x = a.x + t * dx,
        y = a.y + t * dy;
      if (pointInPaths(x, y, paths)) pts.push(x, y);
      if (len > kEpsilon) {
        if (pointInPaths(x + 0.5 * nx, y + 0.5 * ny, paths)) pts.push(x + 0.5 * nx, y + 0.5 * ny);
        if (pointInPaths(x - 0.5 * nx, y - 0.5 * ny, paths)) pts.push(x - 0.5 * nx, y - 0.5 * ny);
      }
    }
  }
  return pts;
}

/** Deterministically pick up to `limit` sweeps maximizing new coverage over `pts` (inscribed polygon apothem). */
export function selectCoveringSweeps(
  sweeps: readonly Sweep[],
  pts: readonly number[],
  limit: number,
  tolerance: number
): { picked: Sweep[]; used: Uint8Array } {
  const n = sweeps.length;
  const nPts = pts.length >> 1;
  const used = new Uint8Array(n);
  if (!n || !nPts || limit <= 0) return { picked: [], used };

  const sx0 = new Float64Array(n);
  const sx1 = new Float64Array(n);
  const sy0 = new Float64Array(n);
  const sy1 = new Float64Array(n);
  const rEff2 = new Float64Array(n);
  const exhausted = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const s = sweeps[i]!,
      r = s.radius;
    const rEff = Math.max(0, r - kGridGuard - Math.min(tolerance, r * 0.25));
    rEff2[i] = rEff * rEff;
    if (rEff <= 0) {
      exhausted[i] = 1;
      continue;
    }
    sx0[i] = (s.fx < s.tx ? s.fx : s.tx) - r;
    sx1[i] = (s.fx > s.tx ? s.fx : s.tx) + r;
    sy0[i] = (s.fy < s.ty ? s.fy : s.ty) - r;
    sy1[i] = (s.fy > s.ty ? s.fy : s.ty) + r;
  }

  const remPts = new Int32Array(nPts);
  let remX0 = Infinity,
    remX1 = -Infinity,
    remY0 = Infinity,
    remY1 = -Infinity;
  for (let p = 0; p < nPts; p++) {
    remPts[p] = p;
    const px = pts[2 * p]!,
      py = pts[2 * p + 1]!;
    remX0 = Math.min(remX0, px);
    remX1 = Math.max(remX1, px);
    remY0 = Math.min(remY0, py);
    remY1 = Math.max(remY1, py);
  }
  let remCount = nPts;
  const picked: Sweep[] = [];
  const upperGain = new Int32Array(n);

  const countGain = (i: number): number => {
    const x0 = sx0[i]!,
      x1 = sx1[i]!,
      y0 = sy0[i]!,
      y1 = sy1[i]!;
    if (x1 < remX0 || x0 > remX1 || y1 < remY0 || y0 > remY1) return 0;
    const { fx, fy, tx, ty } = sweeps[i]!,
      r2 = rEff2[i]!;
    let gain = 0;
    for (let k = 0; k < remCount; k++) {
      const p = remPts[k]!,
        px = pts[2 * p]!,
        py = pts[2 * p + 1]!;
      if (px >= x0 && px <= x1 && py >= y0 && py <= y1 && pointSegDistSq(px, py, fx, fy, tx, ty) <= r2) gain++;
    }
    return gain;
  };

  const acceptSweep = (chosenIdx: number): void => {
    used[chosenIdx] = 1;
    exhausted[chosenIdx] = 1;
    const chosen = sweeps[chosenIdx]!;
    picked.push(chosen);
    const { fx, fy, tx, ty } = chosen,
      r2 = rEff2[chosenIdx]!;
    let nextCount = 0,
      nx0 = Infinity,
      nx1 = -Infinity,
      ny0 = Infinity,
      ny1 = -Infinity;
    for (let k = 0; k < remCount; k++) {
      const p = remPts[k]!,
        px = pts[2 * p]!,
        py = pts[2 * p + 1]!;
      if (pointSegDistSq(px, py, fx, fy, tx, ty) > r2) {
        remPts[nextCount++] = p;
        if (px < nx0) nx0 = px;
        if (px > nx1) nx1 = px;
        if (py < ny0) ny0 = py;
        if (py > ny1) ny1 = py;
      }
    }
    remCount = nextCount;
    remX0 = nx0;
    remX1 = nx1;
    remY0 = ny0;
    remY1 = ny1;
  };

  // Step 0: exact scan populates `upperGain` for lazy-greedy (CELF) on subsequent steps.
  let best0Idx = -1,
    best0Gain = 0;
  for (let i = 0; i < n; i++) {
    if (exhausted[i]) continue;
    const gain = countGain(i);
    if (gain === 0) exhausted[i] = 1;
    else {
      upperGain[i] = gain;
      if (gain > best0Gain) {
        best0Gain = gain;
        best0Idx = i;
      }
    }
  }
  if (best0Idx < 0) return { picked, used };
  acceptSweep(best0Idx);
  if (limit === 1 || remCount === 0) return { picked, used };

  // Binary max-heap ordered by (upperGain desc, idx asc) for exact deterministic tie-breaking.
  const heap = new Int32Array(n);
  let heapSize = 0;
  for (let i = 0; i < n; i++) if (!exhausted[i]) heap[heapSize++] = i;
  if (heapSize === 0) return { picked, used };

  const higher = (a: number, b: number) => upperGain[a]! > upperGain[b]! || (upperGain[a]! === upperGain[b]! && a < b);
  const siftDown = (pos: number): void => {
    const item = heap[pos]!,
      half = heapSize >> 1;
    while (pos < half) {
      let child = (pos << 1) + 1;
      if (child + 1 < heapSize && higher(heap[child + 1]!, heap[child]!)) child++;
      if (higher(item, heap[child]!)) break;
      heap[pos] = heap[child]!;
      pos = child;
    }
    heap[pos] = item;
  };
  const pushHeap = (item: number): void => {
    let pos = heapSize++;
    while (pos > 0) {
      const parent = (pos - 1) >> 1;
      if (higher(heap[parent]!, item)) break;
      heap[pos] = heap[parent]!;
      pos = parent;
    }
    heap[pos] = item;
  };
  for (let k = (heapSize >> 1) - 1; k >= 0; k--) siftDown(k);

  const evaluated: number[] = [];
  for (let step = 1; step < limit && remCount > 0 && heapSize > 0; step++) {
    let bestIdx = -1,
      bestGain = 0;
    evaluated.length = 0;
    while (heapSize > 0) {
      const topIdx = heap[0]!,
        topUpper = upperGain[topIdx]!;
      if (bestIdx >= 0 && (topUpper < bestGain || (topUpper === bestGain && topIdx > bestIdx))) break;
      if (--heapSize > 0) {
        heap[0] = heap[heapSize]!;
        siftDown(0);
      }
      const gain = countGain(topIdx);
      if (gain === 0) exhausted[topIdx] = 1;
      else {
        upperGain[topIdx] = gain;
        evaluated.push(topIdx);
        if (gain > bestGain || (gain === bestGain && topIdx < bestIdx)) {
          bestGain = gain;
          bestIdx = topIdx;
        }
      }
    }
    if (bestIdx < 0) break;
    acceptSweep(bestIdx);
    if (step + 1 < limit && remCount > 0) for (const idx of evaluated) if (idx !== bestIdx) pushHeap(idx);
  }
  return { picked, used };
}
