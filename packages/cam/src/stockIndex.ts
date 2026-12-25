import { unionMany, type PathD, type PathsD, type Pt } from './geom';
import { below, boxOverlapsXY, hashSweep5, segmentDistanceXY, sweptCapsule } from './stockGeometry';
import { kEpsilon, kGridGuard, kIndexCell, type Sweep } from './stockTypes';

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
