import { areaD, pointInPolygonD, PointInPolygonResult } from 'clipper2-ts';
import { distPointSegSq, offsetRaw, type PathD, type PathsD, type Vec3 } from './geom';
import { simplifyLoop } from './simplifyLoop';
import type { Pass } from './toolpaths';

/** Longest move between two passes that stays down, cutting, mm. */
export const kMaxJoin = 3;
const kJoinSample = 0.01;
const kJoinTolerance = 0.01;

export const makePass = (pts: Vec3[], feed: number, plungeFeed: number): Pass => ({
  pts,
  feeds: pts.map((_, i) => (i ? feed : plungeFeed)),
  link: 'retract',
  phase: 'finish',
});
export const linePass = (line: PathD, z: number, feed: number, plungeFeed: number): Pass =>
  makePass(
    line.map(q => [q.x, q.y, z]),
    feed,
    plungeFeed
  );

export function boxOf(loop: PathD) {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < loop.length; i++) {
    const q = loop[i]!;
    if (q.x < x0) x0 = q.x;
    if (q.y < y0) y0 = q.y;
    if (q.x > x1) x1 = q.x;
    if (q.y > y1) y1 = q.y;
  }
  return { x0, y0, x1, y1 };
}

export type LoopBox = ReturnType<typeof boxOf> & { loop: PathD; area: number };
export const makeLoopBox = (loop: PathD): LoopBox => ({ loop, area: areaD(loop), ...boxOf(loop) });

export function pathsBounds(region: PathsD) {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const loop of region) {
    const b = boxOf(loop);
    x0 = Math.min(x0, b.x0);
    y0 = Math.min(y0, b.y0);
    x1 = Math.max(x1, b.x1);
    y1 = Math.max(y1, b.y1);
  }
  return { x0, y0, x1, y1 };
}

/** Separate pieces of a region: each outer loop with the holes inside it (assigned to smallest containing outer). */
export function islands(region: PathsD): PathsD[] {
  const outers: LoopBox[] = [];
  const holes: LoopBox[] = [];
  for (const loop of region) {
    const box = makeLoopBox(loop);
    if (box.area > 0) outers.push(box);
    else if (box.area < 0) holes.push(box);
  }
  const pieces: PathsD[] = outers.map(o => [o.loop]);
  for (const hole of holes) {
    const p = hole.loop[0];
    if (!p) continue;
    let [owner, ownerArea] = [-1, Infinity];
    for (let i = 0; i < outers.length; i++) {
      const o = outers[i]!;
      if (o.area <= -hole.area || o.area >= ownerArea || p.x < o.x0 || p.x > o.x1 || p.y < o.y0 || p.y > o.y1) continue;
      if (pointInPolygonD(p, o.loop) !== PointInPolygonResult.IsOutside) [owner, ownerArea] = [i, o.area];
    }
    if (owner >= 0) pieces[owner]!.push(hole.loop);
  }
  return pieces;
}

/** How far in a region can be offset before it closes up, within (0, limit): to a hundredth of a mm. */
export function closesAt(region: PathsD, limit: number): number {
  const { x0, y0, x1, y1 } = pathsBounds(region);
  const minDim = Math.min(x1 - x0, y1 - y0);
  let [lo, hi] = [0, minDim > 0 ? Math.min(limit, minDim / 2) : 0];
  while (hi - lo > 0.01) {
    const mid = (lo + hi) / 2;
    if (offsetRaw(region, -mid, 0.01).length) lo = mid;
    else hi = mid;
  }
  return lo;
}

export function countPts(paths: PathsD): number {
  let n = 0;
  for (let i = 0; i < paths.length; i++) n += paths[i]!.length;
  return n;
}

export const minDimOf = (region: PathsD) => {
  const b = pathsBounds(region);
  return Math.min(b.x1 - b.x0, b.y1 - b.y0);
};

export function simplifyAnchorLoops(paths: PathsD, simpEps: number): PathsD {
  return paths.map(loop => {
    if (loop.length <= 16) return loop;
    const s = simplifyLoop(loop, simpEps);
    if (s.length >= loop.length || s.length < 3) return loop;
    const a0 = areaD(loop);
    const a1 = areaD(s);
    return Math.abs(a1) > 1e-6 && Math.sign(a1) === Math.sign(a0) ? s : loop;
  });
}

export const closeLoops = (paths: PathsD): PathsD => paths.map(l => [...l, l[0]!]);

const kCellOff = 0x2000000;
const kCellStr = 0x4000000;
const kMaxCsr = 262_144;
const cellInRange = (cx: number, cy: number) => cx >= -kCellOff && cx < kCellOff && cy >= -kCellOff && cy < kCellOff;
const packCell = (cx: number, cy: number) => (cx + kCellOff) * kCellStr + (cy + kCellOff);

export function createSparseGrid() {
  const grid = new Map<number, number[]>();
  let overflow: Map<string, number[]> | undefined;
  return {
    get: (cx: number, cy: number) => (cellInRange(cx, cy) ? grid.get(packCell(cx, cy)) : overflow?.get(`${cx},${cy}`)),
    add(cx: number, cy: number, v: number) {
      const map = cellInRange(cx, cy) ? grid : (overflow ??= new Map());
      const k = cellInRange(cx, cy) ? packCell(cx, cy) : `${cx},${cy}`;
      const b = (map as Map<number | string, number[]>).get(k);
      if (b) b.push(v);
      else (map as Map<number | string, number[]>).set(k, [v]);
    },
  };
}

function edgeHit(x: number, y: number, r2: number, edges: number[], ids: ArrayLike<number>, start: number, end: number): boolean {
  for (let k = start; k < end; k++) {
    const e = ids[k]!;
    if (distPointSegSq(x, y, edges[e]!, edges[e + 1]!, edges[e + 2]!, edges[e + 3]!) < r2) return true;
  }
  return false;
}

/** Distance from points to an outline, with its edges in a 1 mm grid (CSR Int32Array when compact, Map fallback). */
export function outlineDistance(region: PathsD) {
  const edges: number[] = [];
  const cells: number[] = [];
  let [minCx, minCy, maxCx, maxCy] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const loop of region) {
    for (let i = 0, len = loop.length; i < len; i++) {
      const a = loop[i]!;
      const b = loop[i + 1 < len ? i + 1 : 0]!;
      edges.push(a.x, a.y, b.x, b.y);
      const [cx0, cx1] = [Math.floor(Math.min(a.x, b.x)), Math.floor(Math.max(a.x, b.x))];
      const [cy0, cy1] = [Math.floor(Math.min(a.y, b.y)), Math.floor(Math.max(a.y, b.y))];
      cells.push(cx0, cx1, cy0, cy1);
      minCx = Math.min(minCx, cx0);
      maxCx = Math.max(maxCx, cx1);
      minCy = Math.min(minCy, cy0);
      maxCy = Math.max(maxCy, cy1);
    }
  }
  if (!edges.length) return () => true;
  const [gw, gh] = [maxCx - minCx + 1, maxCy - minCy + 1];
  if (gw > 0 && gh > 0 && gw * gh <= kMaxCsr) {
    const nCells = gw * gh;
    const counts = new Int32Array(nCells);
    for (let e = 0; e < edges.length; e += 4)
      for (let cy = cells[e + 2]!; cy <= cells[e + 3]!; cy++)
        for (let cx = cells[e]!; cx <= cells[e + 1]!; cx++) counts[(cy - minCy) * gw + (cx - minCx)]!++;
    const offsets = new Int32Array(nCells + 1);
    for (let i = 0; i < nCells; i++) offsets[i + 1] = offsets[i]! + counts[i]!;
    const flat = new Int32Array(offsets[nCells]!);
    const pos = new Int32Array(offsets.subarray(0, nCells));
    for (let e = 0; e < edges.length; e += 4)
      for (let cy = cells[e + 2]!; cy <= cells[e + 3]!; cy++)
        for (let cx = cells[e]!; cx <= cells[e + 1]!; cx++) flat[pos[(cy - minCy) * gw + (cx - minCx)]!++] = e;
    return (x: number, y: number, r: number) => {
      if (r <= 0) return true;
      const r2 = r * r;
      const [cx0, cx1] = [Math.max(minCx, Math.floor(x - r)), Math.min(maxCx, Math.floor(x + r))];
      const [cy0, cy1] = [Math.max(minCy, Math.floor(y - r)), Math.min(maxCy, Math.floor(y + r))];
      for (let cy = cy0; cy <= cy1; cy++)
        for (let cx = cx0, row = (cy - minCy) * gw; cx <= cx1; cx++) {
          const ci = row + (cx - minCx);
          if (edgeHit(x, y, r2, edges, flat, offsets[ci]!, offsets[ci + 1]!)) return false;
        }
      return true;
    };
  }
  const grid = createSparseGrid();
  for (let e = 0; e < edges.length; e += 4)
    for (let cx = cells[e]!; cx <= cells[e + 1]!; cx++) for (let cy = cells[e + 2]!; cy <= cells[e + 3]!; cy++) grid.add(cx, cy, e);
  /** Is no part of the outline closer to (x, y) than `r`? */
  return (x: number, y: number, r: number) => {
    if (r <= 0) return true;
    const r2 = r * r;
    for (let cx = Math.floor(x - r), cx1 = Math.floor(x + r); cx <= cx1; cx++)
      for (let cy = Math.floor(y - r), cy1 = Math.floor(y + r); cy <= cy1; cy++) {
        const b = grid.get(cx, cy);
        if (b && edgeHit(x, y, r2, edges, b, 0, b.length)) return false;
      }
    return true;
  };
}

/** Whether a straight 3D move between two pass endpoints stays inside the outline without gouging. */
export function makeCanJoin(region: PathsD, reach: (depth: number) => number, stockTop: number): (from: Vec3, to: Vec3) => boolean {
  const clear = outlineDistance(region);
  const isInside = makeInsideRegion(region);
  return (from: Vec3, to: Vec3): boolean => {
    const [dx, dy] = [to[0] - from[0], to[1] - from[1]];
    const gap2 = dx * dx + dy * dy;
    if (gap2 > kMaxJoin * kMaxJoin || !isInside(from[0] + 0.5 * dx, from[1] + 0.5 * dy)) return false;
    const [gap, dz] = [Math.sqrt(gap2), to[2] - from[2]];
    const checkAt = (t: number) => clear(from[0] + dx * t, from[1] + dy * t, reach(stockTop - (from[2] + dz * t)) - kJoinTolerance);
    if (!checkAt(0.5) || !checkAt(0.25) || !checkAt(0.75)) return false;
    if (gap > 0.2) for (let k = 0, nc = Math.ceil(gap / 0.2); k <= nc; k++) if (!checkAt(k / nc)) return false;
    for (let k = 0, n = Math.max(1, Math.ceil(gap / kJoinSample)); k <= n; k++) if (!checkAt(k / n)) return false;
    return true;
  };
}

export function pushOrJoinPass(out: Pass[], pass: Pass, canJoin: (from: Vec3, to: Vec3) => boolean, feed: number, plungeFeed = feed) {
  const last = out.at(-1);
  const from = last?.pts.at(-1);
  if (last && from && canJoin(from, pass.pts[0]!)) {
    const linkFeed = pass.pts[0]![2] < from[2] - 1e-6 ? plungeFeed : feed;
    for (let k = 0; k < pass.pts.length; k++) last.pts.push(pass.pts[k]!);
    if (pass.feeds.length > 0) {
      last.feeds.push(linkFeed);
      for (let k = 1; k < pass.feeds.length; k++) last.feeds.push(pass.feeds[k]!);
    }
  } else {
    out.push({ ...pass, pts: [...pass.pts], feeds: [...pass.feeds] });
  }
}

/** Inside a region, nonzero fill: on its outline counts as inside. */
export function makeInsideRegion(region: PathsD): (x: number, y: number) => boolean {
  const boxes = region
    .filter(l => l.length > 0)
    .map(loop => {
      const b = makeLoopBox(loop);
      return { loop, sign: b.area > 0 ? 1 : -1, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 };
    });
  return (x: number, y: number): boolean => {
    let winding = 0;
    const pt = { x, y };
    for (const b of boxes) {
      if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) continue;
      const where = pointInPolygonD(pt, b.loop);
      if (where === PointInPolygonResult.IsOn) return true;
      if (where === PointInPolygonResult.IsInside) winding += b.sign;
    }
    return winding !== 0;
  };
}

export function pickNearestUnused(sx: Float64Array, sy: Float64Array, used: Uint8Array, ax: number, ay: number): number {
  let [best, bestD] = [-1, Infinity];
  for (let i = 0; i < sx.length; i++) {
    if (used[i]) continue;
    const d = (sx[i]! - ax) ** 2 + (sy[i]! - ay) ** 2;
    if (d < bestD) [bestD, best] = [d, i];
  }
  return best;
}

/** Order wall passes using 3 mm spatial binning, preferring joinable neighbors within `kMaxJoin` before Euclidean fallback. */
export function orderAndJoinWalls(
  walls: Pass[],
  from: { x: number; y: number },
  canJoin: (from: Vec3, to: Vec3) => boolean,
  feed: number
): Pass[] {
  const n = walls.length;
  if (n === 0) return [];
  const [sx, sy, used] = [new Float64Array(n), new Float64Array(n), new Uint8Array(n)];
  const grid = createSparseGrid();
  for (let i = 0; i < n; i++) {
    const p = walls[i]!.pts[0]!;
    [sx[i], sy[i]] = [p[0], p[1]];
    grid.add(Math.floor(p[0] / kMaxJoin), Math.floor(p[1] / kMaxJoin), i);
  }
  const pick = (ax: number, ay: number) => {
    const idx = pickNearestUnused(sx, sy, used, ax, ay);
    used[idx] = 1;
    const p = walls[idx]!;
    return { ...p, pts: [...p.pts], feeds: [...p.feeds] };
  };
  const out: Pass[] = [pick(from.x, from.y)];
  const maxJoinSq = kMaxJoin * kMaxJoin;
  for (let step = 1; step < n; step++) {
    const lastPt = out[out.length - 1]!.pts.at(-1)!;
    const [ax, ay] = lastPt;
    const [cx, cy] = [Math.floor(ax / kMaxJoin), Math.floor(ay / kMaxJoin)];
    const cands: { idx: number; d2: number }[] = [];
    for (let gx = cx - 1; gx <= cx + 1; gx++)
      for (let gy = cy - 1; gy <= cy + 1; gy++)
        for (const idx of grid.get(gx, gy) ?? []) {
          if (used[idx]) continue;
          const d2 = (sx[idx]! - ax) ** 2 + (sy[idx]! - ay) ** 2;
          if (d2 <= maxJoinSq) cands.push({ idx, d2 });
        }
    if (cands.length > 1) cands.sort((a, b) => a.d2 - b.d2 || a.idx - b.idx);
    const match = cands.find(c => canJoin(lastPt, walls[c.idx]!.pts[0]!));
    if (match) {
      used[match.idx] = 1;
      pushOrJoinPass(out, walls[match.idx]!, () => true, feed);
    } else out.push(pick(ax, ay));
  }
  return out;
}

function nearestBoxVertex(boxes: readonly LoopBox[], ax: number, ay: number, limitD2 = Infinity) {
  let [bestBox, bestV, bestD2] = [-1, 0, limitD2];
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    const dx = ax < b.x0 ? b.x0 - ax : ax > b.x1 ? ax - b.x1 : 0;
    const dy = ay < b.y0 ? b.y0 - ay : ay > b.y1 ? ay - b.y1 : 0;
    if (dx * dx + dy * dy >= bestD2) continue;
    for (let v = 0; v < b.loop.length; v++) {
      const q = b.loop[v]!;
      const d2 = (q.x - ax) ** 2 + (q.y - ay) ** 2;
      if (d2 < bestD2) [bestD2, bestBox, bestV] = [d2, i, v];
    }
  }
  return { bestBox, bestV, bestD2 };
}

/** Order closed flat-floor loops by nearest vertex to the previous endpoint, rotating start vertex and joining when safe. */
export function orderAndJoinClosedLoops(
  passes: Pass[],
  loops: PathsD,
  z: number,
  feed: number,
  plunge: number,
  canJoin: (from: Vec3, to: Vec3) => boolean,
  joinPlunge = plunge
) {
  const n = loops.length;
  if (n === 0) return;
  const boxes = loops.map(makeLoopBox);
  const used = new Uint8Array(n);
  const end0 = passes.at(-1)?.pts.at(-1);
  let [ax, ay] = end0 ? [end0[0], end0[1]] : [0, 0];
  for (let step = 0; step < n; step++) {
    let [bestLoop, bestV, bestD2] = [-1, 0, Infinity];
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      const hit = nearestBoxVertex([boxes[i]!], ax, ay, bestD2);
      if (hit.bestBox >= 0) [bestD2, bestLoop, bestV] = [hit.bestD2, i, hit.bestV];
    }
    used[bestLoop] = 1;
    const chosen = loops[bestLoop]!;
    const rotated = bestV === 0 ? chosen : [...chosen.slice(bestV), ...chosen.slice(0, bestV)];
    pushOrJoinPass(
      passes,
      makePass(
        [...rotated, rotated[0]!].map(q => [q.x, q.y, z]),
        feed,
        plunge
      ),
      canJoin,
      feed,
      joinPlunge
    );
    const end = passes.at(-1)!.pts.at(-1)!;
    [ax, ay] = [end[0], end[1]];
  }
}

function greedyEndpointOrder(
  sx: Float64Array,
  sy: Float64Array,
  ex: Float64Array,
  ey: Float64Array,
  from: { x: number; y: number },
  allowReverse: boolean
) {
  const n = sx.length;
  const used = new Uint8Array(n);
  const order: { idx: number; rev: boolean }[] = new Array(n);
  let [ax, ay] = [from.x, from.y];
  for (let step = 0; step < n; step++) {
    let [best, bestD2, bestRev] = [-1, Infinity, false];
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      const dStart = (sx[i]! - ax) ** 2 + (sy[i]! - ay) ** 2;
      const dEnd = allowReverse ? (ex[i]! - ax) ** 2 + (ey[i]! - ay) ** 2 : Infinity;
      const rev = dEnd < dStart;
      const d2 = rev ? dEnd : dStart;
      if (d2 < bestD2) [bestD2, best, bestRev] = [d2, i, rev];
    }
    used[best] = 1;
    order[step] = { idx: best, rev: bestRev };
    [ax, ay] = bestRev ? [sx[best]!, sy[best]!] : [ex[best]!, ey[best]!];
  }
  return order;
}

/** Nearest pass next, starting where the last one ended. */
export function nearestFirst(passes: Pass[], from: { x: number; y: number }): Pass[] {
  if (passes.length <= 1) return passes.slice();
  const order = greedyEndpointOrder(
    Float64Array.from(passes, p => p.pts[0]![0]),
    Float64Array.from(passes, p => p.pts[0]![1]),
    Float64Array.from(passes, p => p.pts.at(-1)![0]),
    Float64Array.from(passes, p => p.pts.at(-1)![1]),
    from,
    false
  );
  return order.map(o => passes[o.idx]!);
}

/** Order open flat-clearing stretches nearest-first, reversing a stretch when its end is strictly closer to `from`. */
export function nearestBidirectional(paths: PathsD, from: { x: number; y: number }): PathsD {
  if (paths.length === 0) return [];
  const order = greedyEndpointOrder(
    Float64Array.from(paths, p => p[0]!.x),
    Float64Array.from(paths, p => p[0]!.y),
    Float64Array.from(paths, p => p[p.length - 1]!.x),
    Float64Array.from(paths, p => p[p.length - 1]!.y),
    from,
    true
  );
  return order.map(({ idx, rev }) => (rev ? [...paths[idx]!].reverse() : paths[idx]!));
}

/** Visit disjoint regions greedily nearest-first from the previous pass endpoint, finishing each locally. */
export function visitRegionsNearest<T extends { boxes: readonly LoopBox[] }>(
  items: readonly T[],
  passes: Pass[],
  visit: (item: T) => void
): void {
  const used = new Uint8Array(items.length);
  for (let step = 0; step < items.length; step++) {
    const end = passes.at(-1)?.pts.at(-1);
    const [ax, ay] = end ? [end[0], end[1]] : [0, 0];
    let [best, bestD2] = [-1, Infinity];
    for (let i = 0; i < items.length; i++) {
      if (used[i]) continue;
      const hit = nearestBoxVertex(items[i]!.boxes, ax, ay, bestD2);
      if (hit.bestBox >= 0) [bestD2, best] = [hit.bestD2, i];
    }
    used[best] = 1;
    visit(items[best]!);
  }
}
