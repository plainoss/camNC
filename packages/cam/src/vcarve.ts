import { CamInputError, validatePaths, validateTool } from './validation';
import { areaD, pointInPolygonD, PointInPolygonResult } from 'clipper2-ts';
import {
  clipLines,
  clipLinesOutside,
  difference,
  distPointSegSq,
  fastOffset,
  offsetRaw,
  pathLength,
  polyArea,
  union,
  unionMany,
  type PathD,
  type PathsD,
  type Vec3,
} from './geom';
import { progressOver, type OnProgress } from './progress';
import { simplifyLoop } from './simplifyLoop';
import { DEFAULT_SETTINGS, pocketOperation, type CamSettings, type Operation, type Pass, type Tool } from './toolpaths';

/** Artwork V-carved into the top of a board: lettering or filled SVG shapes, already outlined. */
export interface BoardCarving {
  id: string;
  name: string;
  /** Closed outlines on the board, mm, nonzero fill: holes (the inside of an "o") wind the other way. */
  region: PathsD;
  /** The V-bit. */
  tool: Tool;
  /** Deepest cut below the stock top, mm. Wider strokes than this allows get a flat bottom at this depth. */
  maxDepth: number;
  /** Flat bit that clears the flat bottoms first. Without one, the V-bit clears them in fine rings. */
  clearTool?: Tool;
}

/** Sideways step between a V-bit's rings, mm. Walls are exact for straight edges; corners leave cusps this size. */
export const kVCarveStep = 0.2;
/** Deepest a V-bit cuts in one pass when its cutting data sets no stepdown, mm. */
export const kVStepdown = 1.5;
/** How close a deeper ring must come to count as cutting a shallower one's stretch, mm. */
const kCovered = 0.02;
/** Stretches of a ring shorter than this are outline noise: what they'd leave is smaller than a ring step, mm. */
const kMinStretch = 0.1;
/** Longest move between two passes that stays down, cutting, mm. */
const kMaxJoin = 3;
/** Spacing of the checks along such a move, and how far the cone may come past the outline on it, mm. */
const kJoinSample = 0.01;
const kJoinTolerance = 0.01;
/** Leftovers of a flat bit thinner than this are not worth a V-bit pass, mm. */
const kSliver = 0.2;
/** Highest ridge a pointed V-bit may leave between rings on a flat bottom, mm. */
const kFlatCusp = 0.05;

/** How much deeper a V-bit cuts per mm it cuts wider on each side: 1 / tan(angle / 2). */
export function vSlope(tool: Pick<Tool, 'angle'>): number {
  return 1 / Math.tan(((tool.angle ?? 90) / 2) * (Math.PI / 180));
}

/** The deepest a V-bit can cut with its cone, mm: below that, its shank cuts the wall. */
export function vConeDepth(tool: Pick<Tool, 'angle' | 'diameter' | 'tipDiameter'>): number {
  return ((tool.diameter - (tool.tipDiameter ?? 0)) / 2) * vSlope(tool);
}

const makePass = (pts: Vec3[], feed: number, plungeFeed: number): Pass => ({
  pts,
  feeds: pts.map((_, i) => (i ? feed : plungeFeed)),
  link: 'retract',
  phase: 'finish',
});
const linePass = (line: PathsD[number], z: number, feed: number, plungeFeed: number): Pass =>
  makePass(
    line.map(q => [q.x, q.y, z]),
    feed,
    plungeFeed
  );
const loopPass = (loop: PathsD[number], z: number, feed: number, plungeFeed: number): Pass =>
  makePass(
    [...loop, loop[0]!].map(q => [q.x, q.y, z]),
    feed,
    plungeFeed
  );

function boxOf(loop: PathD) {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (let i = 0; i < loop.length; i++) {
    const q = loop[i]!;
    if (q.x < x0) x0 = q.x;
    if (q.y < y0) y0 = q.y;
    if (q.x > x1) x1 = q.x;
    if (q.y > y1) y1 = q.y;
  }
  return { x0, y0, x1, y1 };
}

type LoopBox = ReturnType<typeof boxOf> & { loop: PathD; area: number };
const makeLoopBox = (loop: PathD): LoopBox => ({ loop, area: areaD(loop), ...boxOf(loop) });

function pathsBounds(region: PathsD) {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (let i = 0; i < region.length; i++) {
    const b = boxOf(region[i]!);
    if (b.x0 < x0) x0 = b.x0;
    if (b.y0 < y0) y0 = b.y0;
    if (b.x1 > x1) x1 = b.x1;
    if (b.y1 > y1) y1 = b.y1;
  }
  return { x0, y0, x1, y1 };
}

/**
 * Separate pieces of a region: each outer loop with the holes inside it. A hole belongs to the smallest outer loop around
 * it, since an island can sit inside another one's hole and have a hole of its own.
 */
function islands(region: PathsD): PathsD[] {
  const outers: LoopBox[] = [];
  const holes: LoopBox[] = [];
  for (let i = 0; i < region.length; i++) {
    const box = makeLoopBox(region[i]!);
    if (box.area > 0) outers.push(box);
    else if (box.area < 0) holes.push(box);
  }
  const pieces: PathsD[] = outers.map(o => [o.loop]);
  if (!holes.length) return pieces;
  for (let h = 0; h < holes.length; h++) {
    const hole = holes[h]!;
    const p = hole.loop[0];
    if (!p) continue;
    const holeAbs = -hole.area;
    let owner = -1;
    let ownerArea = Infinity;
    for (let i = 0; i < outers.length; i++) {
      const o = outers[i]!;
      if (o.area <= holeAbs || o.area >= ownerArea) continue;
      if (p.x < o.x0 || p.x > o.x1 || p.y < o.y0 || p.y > o.y1) continue;
      if (pointInPolygonD(p, o.loop) === PointInPolygonResult.IsOutside) continue;
      owner = i;
      ownerArea = o.area;
    }
    if (owner >= 0) pieces[owner]!.push(hole.loop);
  }
  return pieces;
}

/** How far in a region can be offset before it closes up, within (0, limit): to a hundredth of a mm. */
function closesAt(region: PathsD, limit: number): number {
  const { x0, y0, x1, y1 } = pathsBounds(region);
  const minDim = Math.min(x1 - x0, y1 - y0);
  let lo = 0,
    hi = minDim > 0 ? Math.min(limit, minDim / 2) : 0;
  while (hi - lo > 0.01) {
    const mid = (lo + hi) / 2;
    if (offsetRaw(region, -mid, 0.01).length) lo = mid;
    else hi = mid;
  }
  return lo;
}

function countPts(paths: PathsD): number {
  let n = 0;
  for (let i = 0; i < paths.length; i++) n += paths[i]!.length;
  return n;
}

const minDimOf = (region: PathsD) => {
  const b = pathsBounds(region);
  return Math.min(b.x1 - b.x0, b.y1 - b.y0);
};

function simplifyAnchorLoops(paths: PathsD, simpEps: number): PathsD {
  return paths.map(loop => {
    if (loop.length <= 16) return loop;
    const s = simplifyLoop(loop, simpEps);
    if (s.length >= loop.length || s.length < 3) return loop;
    const a0 = areaD(loop);
    const a1 = areaD(s);
    return Math.abs(a1) > 1e-6 && Math.sign(a1) === Math.sign(a0) ? s : loop;
  });
}

const closeLoops = (paths: PathsD): PathsD => paths.map(l => [...l, l[0]!]);
const kCellOff = 0x2000000,
  kCellStr = 0x4000000,
  kMaxCsr = 262_144;
const cellInRange = (cx: number, cy: number) => cx >= -kCellOff && cx < kCellOff && cy >= -kCellOff && cy < kCellOff;
const packCell = (cx: number, cy: number) => (cx + kCellOff) * kCellStr + (cy + kCellOff);

function createSparseGrid() {
  const grid = new Map<number, number[]>();
  let overflow: Map<string, number[]> | undefined;
  return {
    get: (cx: number, cy: number) => (cellInRange(cx, cy) ? grid.get(packCell(cx, cy)) : overflow?.get(`${cx},${cy}`)),
    add(cx: number, cy: number, v: number) {
      if (cellInRange(cx, cy)) {
        const k = packCell(cx, cy),
          b = grid.get(k);
        if (b) b.push(v);
        else grid.set(k, [v]);
      } else {
        const k = `${cx},${cy}`,
          b = (overflow ??= new Map()).get(k);
        if (b) b.push(v);
        else overflow.set(k, [v]);
      }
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
function outlineDistance(region: PathsD) {
  const edges: number[] = [],
    cells: number[] = [];
  let minCx = Infinity,
    minCy = Infinity,
    maxCx = -Infinity,
    maxCy = -Infinity;
  for (const loop of region) {
    for (let i = 0, len = loop.length; i < len; i++) {
      const a = loop[i]!,
        b = loop[i + 1 < len ? i + 1 : 0]!;
      edges.push(a.x, a.y, b.x, b.y);
      const cx0 = Math.floor(Math.min(a.x, b.x)),
        cx1 = Math.floor(Math.max(a.x, b.x));
      const cy0 = Math.floor(Math.min(a.y, b.y)),
        cy1 = Math.floor(Math.max(a.y, b.y));
      cells.push(cx0, cx1, cy0, cy1);
      if (cx0 < minCx) minCx = cx0;
      if (cx1 > maxCx) maxCx = cx1;
      if (cy0 < minCy) minCy = cy0;
      if (cy1 > maxCy) maxCy = cy1;
    }
  }
  if (!edges.length) return () => true;
  const gw = maxCx - minCx + 1,
    gh = maxCy - minCy + 1;
  if (gw > 0 && gh > 0 && gw * gh <= kMaxCsr) {
    const nCells = gw * gh,
      counts = new Int32Array(nCells);
    for (let e = 0; e < edges.length; e += 4)
      for (let cy = cells[e + 2]!; cy <= cells[e + 3]!; cy++)
        for (let cx = cells[e]!; cx <= cells[e + 1]!; cx++) counts[(cy - minCy) * gw + (cx - minCx)]!++;
    const offsets = new Int32Array(nCells + 1);
    for (let i = 0; i < nCells; i++) offsets[i + 1] = offsets[i]! + counts[i]!;
    const flat = new Int32Array(offsets[nCells]!),
      pos = new Int32Array(offsets.subarray(0, nCells));
    for (let e = 0; e < edges.length; e += 4)
      for (let cy = cells[e + 2]!; cy <= cells[e + 3]!; cy++)
        for (let cx = cells[e]!; cx <= cells[e + 1]!; cx++) flat[pos[(cy - minCy) * gw + (cx - minCx)]!++] = e;
    return (x: number, y: number, r: number) => {
      if (r <= 0) return true;
      const r2 = r * r,
        cx0 = Math.max(minCx, Math.floor(x - r)),
        cx1 = Math.min(maxCx, Math.floor(x + r)),
        cy0 = Math.max(minCy, Math.floor(y - r)),
        cy1 = Math.min(maxCy, Math.floor(y + r));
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
function makeCanJoin(region: PathsD, reach: (depth: number) => number, stockTop: number): (from: Vec3, to: Vec3) => boolean {
  const clear = outlineDistance(region),
    isInside = makeInsideRegion(region);
  return (from: Vec3, to: Vec3): boolean => {
    const dx = to[0] - from[0],
      dy = to[1] - from[1],
      gap2 = dx * dx + dy * dy;
    if (gap2 > kMaxJoin * kMaxJoin || !isInside(from[0] + 0.5 * dx, from[1] + 0.5 * dy)) return false;
    const gap = Math.sqrt(gap2),
      dz = to[2] - from[2];
    const checkAt = (t: number) => clear(from[0] + dx * t, from[1] + dy * t, reach(stockTop - (from[2] + dz * t)) - kJoinTolerance);
    if (!checkAt(0.5) || !checkAt(0.25) || !checkAt(0.75)) return false;
    if (gap > 0.2) for (let k = 0, nc = Math.ceil(gap / 0.2); k <= nc; k++) if (!checkAt(k / nc)) return false;
    for (let k = 0, n = Math.max(1, Math.ceil(gap / kJoinSample)); k <= n; k++) if (!checkAt(k / n)) return false;
    return true;
  };
}

function pushOrJoinPass(out: Pass[], pass: Pass, canJoin: (from: Vec3, to: Vec3) => boolean, feed: number, plungeFeed = feed) {
  const last = out.at(-1),
    from = last?.pts.at(-1);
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
function makeInsideRegion(region: PathsD): (x: number, y: number) => boolean {
  const boxes: { loop: PathD; sign: number; x0: number; y0: number; x1: number; y1: number }[] = [];
  for (let i = 0; i < region.length; i++) {
    const loop = region[i]!;
    if (!loop.length) continue;
    const b = makeLoopBox(loop);
    boxes.push({ loop, sign: b.area > 0 ? 1 : -1, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 });
  }
  return (x: number, y: number): boolean => {
    let winding = 0;
    const pt = { x, y };
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i]!;
      if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) continue;
      const where = pointInPolygonD(pt, b.loop);
      if (where === PointInPolygonResult.IsOn) return true;
      if (where === PointInPolygonResult.IsInside) winding += b.sign;
    }
    return winding !== 0;
  };
}

function pickNearestUnused(sx: Float64Array, sy: Float64Array, used: Uint8Array, ax: number, ay: number): number {
  let best = -1,
    bestD = Infinity;
  for (let i = 0; i < sx.length; i++) {
    if (used[i]) continue;
    const d = (sx[i]! - ax) ** 2 + (sy[i]! - ay) ** 2;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/** Order wall passes using 3 mm spatial binning, preferring joinable neighbors within `kMaxJoin` before Euclidean fallback. */
function orderAndJoinWalls(
  walls: Pass[],
  from: { x: number; y: number },
  canJoin: (from: Vec3, to: Vec3) => boolean,
  feed: number
): Pass[] {
  const n = walls.length;
  if (n === 0) return [];
  const sx = new Float64Array(n),
    sy = new Float64Array(n),
    used = new Uint8Array(n);
  const grid = createSparseGrid();
  for (let i = 0; i < n; i++) {
    const p = walls[i]!.pts[0]!;
    sx[i] = p[0];
    sy[i] = p[1];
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
    const last = out[out.length - 1]!,
      lastPt = last.pts[last.pts.length - 1]!,
      [ax, ay] = lastPt;
    const cx = Math.floor(ax / kMaxJoin),
      cy = Math.floor(ay / kMaxJoin);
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
    } else {
      out.push(pick(ax, ay));
    }
  }
  return out;
}

/** Order closed flat-floor loops by nearest vertex to the previous endpoint, rotating start vertex and joining when safe. */
function orderAndJoinClosedLoops(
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
  const boxes = loops.map(makeLoopBox),
    used = new Uint8Array(n);
  const end0 = passes.at(-1)?.pts.at(-1);
  let ax = end0 ? end0[0] : 0,
    ay = end0 ? end0[1] : 0;
  for (let step = 0; step < n; step++) {
    let bestLoop = -1,
      bestV = 0,
      bestD2 = Infinity;
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      const b = boxes[i]!;
      const dxBox = ax < b.x0 ? b.x0 - ax : ax > b.x1 ? ax - b.x1 : 0;
      const dyBox = ay < b.y0 ? b.y0 - ay : ay > b.y1 ? ay - b.y1 : 0;
      if (bestLoop >= 0 && dxBox * dxBox + dyBox * dyBox >= bestD2) continue;
      for (let v = 0; v < b.loop.length; v++) {
        const q = b.loop[v]!,
          d2 = (q.x - ax) ** 2 + (q.y - ay) ** 2;
        if (d2 < bestD2) {
          bestD2 = d2;
          bestLoop = i;
          bestV = v;
        }
      }
    }
    used[bestLoop] = 1;
    const chosen = loops[bestLoop]!;
    pushOrJoinPass(
      passes,
      loopPass(bestV === 0 ? chosen : [...chosen.slice(bestV), ...chosen.slice(0, bestV)], z, feed, plunge),
      canJoin,
      feed,
      joinPlunge
    );
    const end = passes.at(-1)!.pts.at(-1)!;
    ax = end[0];
    ay = end[1];
  }
}

/** Nearest loop next, starting where the last one ended. */
function nearestFirst(passes: Pass[], from: { x: number; y: number }): Pass[] {
  const steps = passes.map(p => p.pts),
    n = steps.length;
  if (n <= 1) return passes.slice();
  const sx = Float64Array.from(steps, p => p[0]![0]),
    sy = Float64Array.from(steps, p => p[0]![1]),
    ex = Float64Array.from(steps, p => p.at(-1)![0]),
    ey = Float64Array.from(steps, p => p.at(-1)![1]),
    used = new Uint8Array(n);
  const out: Pass[] = new Array(n);
  let ax = from.x,
    ay = from.y;
  for (let step = 0; step < n; step++) {
    const best = pickNearestUnused(sx, sy, used, ax, ay);
    used[best] = 1;
    out[step] = passes[best]!;
    ax = ex[best]!;
    ay = ey[best]!;
  }
  return out;
}

/**
 * About how many rings a carving takes: on its walls, and across its flat bottoms, out to how far in its widest stroke
 * closes up (found to within a few rings by halving). Each ring is about one offset of the whole artwork.
 */
const ringEstimates = new WeakMap<BoardCarving, { walls: number; floor: number }>();
function ringEstimate(carving: BoardCarving, preRegion?: PathsD): { walls: number; floor: number } {
  const known = ringEstimates.get(carving);
  if (known) return known;
  const region = preRegion ?? union(carving.region);
  const slope = vSlope(carving.tool),
    tipR = (carving.tool.tipDiameter ?? 0) / 2,
    rCap = tipR + Math.min(carving.maxDepth, vConeDepth(carving.tool)) / slope;
  const walls = Math.ceil(Math.max(0, rCap - tipR) / kVCarveStep) + 1;
  const cache = (floor: number) => {
    const est = { walls, floor };
    ringEstimates.set(carving, est);
    return est;
  };
  if (!region.length) return cache(0);
  const flatStep = Math.max(0.02, (2 * kFlatCusp) / slope + 2 * tipR);
  const flat: PathsD = [];
  for (const part of islands(region)) {
    if (minDimOf(part) <= 2 * rCap) continue;
    let shrunk: PathsD;
    if (rCap > 1.2 && countPts(part) > 400) {
      const mid = offsetRaw(part, -0.5 * rCap, 0.01);
      shrunk = mid.length ? offsetRaw(mid, -(rCap - 0.5 * rCap), 0.01) : [];
    } else {
      shrunk = offsetRaw(part, -rCap, 0.01);
    }
    for (const l of shrunk) flat.push(l);
  }
  if (!flat.length) return cache(0);
  let atCap = islands(flat).map(part => ({ part, minDim: minDimOf(part) }));
  // Past the flat bit's reach, the V-bit cuts no more floor rings.
  const reach = carving.clearTool ? carving.clearTool.diameter / 2 + flatStep : Infinity;
  let [inside, outside] = [rCap, rCap + Math.min(reach, minDimOf(flat) / 2)];
  const probeParts = (d: number) => {
    const delta = d - rCap;
    if (delta <= 0) return atCap;
    return atCap.filter(p => p.minDim > 2 * delta && offsetRaw(p.part, -delta, 0.01).length > 0);
  };
  // Search outward from the walls, doubling the step, before halving.
  const stepTo = (d: number) => {
    const surviving = probeParts(d);
    if (!surviving.length) return false;
    inside = d;
    atCap = surviving;
    return true;
  };
  let closed = false;
  for (let step = 4 * flatStep; !closed && inside + step < outside; step *= 2) {
    if (!stepTo(inside + step)) {
      outside = inside + step;
      closed = true;
    }
  }
  if (!closed) stepTo(outside);
  while (outside - inside > 4 * flatStep) {
    const mid = (inside + outside) / 2;
    if (!stepTo(mid)) outside = mid;
  }
  return cache(Math.ceil((inside - rCap) / flatStep));
}

/** About how long `carvingOperations` takes, in the units of `partWork` (milliseconds on a fast laptop). */
export function carvingWork(carving: BoardCarving): number {
  const { walls, floor } = ringEstimate(carving);
  const points = carving.region.reduce((sum, loop) => sum + loop.length, 0);
  return 1 + 0.07 * points * (walls + floor);
}

/**
 * Operations for one carving: a flat bit's clearing pocket first (when strokes are wider than the depth limit allows
 * and `clearTool` is set), then the V-bit.
 *
 * The V-bit follows the artwork's inward offsets. On the ring at distance r from the outline its tip is at depth
 * (r - tip radius) × slope, where its cone is exactly r wide at the surface: it touches the outline and never cuts past
 * it.
 */
export function carvingOperations(
  carving: BoardCarving,
  stockTop: number,
  settings: Partial<CamSettings> = {},
  onProgress?: OnProgress
): Operation[] {
  const s: CamSettings = { ...DEFAULT_SETTINGS, ...settings };
  const tool = carving.tool;
  const owner = { name: carving.name, id: carving.id };
  validateTool(tool, 'carving.tool');
  if (tool.shape !== 'v') throw new CamInputError([{ field: 'carving.tool', message: 'must be a V-bit' }]);
  validatePaths(carving.region, 'carving');
  if (!(carving.maxDepth > 0)) throw new CamInputError([{ field: 'carving.maxDepth', message: 'must be greater than zero' }]);
  if (carving.maxDepth >= stockTop)
    throw new CamInputError([{ field: 'carving.maxDepth', message: `must be less than the board's ${stockTop} mm` }]);
  const region = union(carving.region);
  if (!region.length || polyArea(region) <= 0) return [];
  // Each ring is about the same work; joining them up afterwards about a tenth of that.
  const estimate = onProgress ? ringEstimate(carving, region) : { walls: 0, floor: 0 };
  const join = 0.1 * (estimate.walls + estimate.floor);
  const progress = progressOver(onProgress, estimate.walls + estimate.floor + join);
  let rung = 0;
  const ring = (upTo: number) => rung++ < upTo && progress.done(1);
  const skipTo = (upTo: number) => {
    if (rung < upTo) progress.done(upTo - rung);
    rung = Math.max(rung, upTo);
  };
  const slope = vSlope(tool);
  const tipR = (tool.tipDiameter ?? 0) / 2;
  const cap = Math.min(carving.maxDepth, vConeDepth(tool));
  const rCap = tipR + cap / slope;
  const feed = tool.feed ?? s.feed;
  const plunge = tool.plungeFeed ?? s.plungeFeed;
  const floorZ = stockTop - cap;
  // Wall passes are ordered nearest first across depths, so the ones where a stroke narrows join up.
  const walls: Pass[] = [];
  const depthAt = (r: number) => stockTop - (r - tipR) * slope;
  const stepdown = tool.stepdown ?? kVStepdown;
  // A cut deeper than a stepdown is taken in steps along the same path, one pass: an open path back and forth.
  const inSteps = (path: PathsD[number], z: number, closed: boolean): Pass => {
    const depth = stockTop - z;
    const steps = Math.max(1, Math.ceil(depth / stepdown - 1e-9));
    const pts: Vec3[] = [];
    const feeds: number[] = [];
    for (let k = 0; k < steps; k++) {
      const at = k === steps - 1 ? z : stockTop - ((k + 1) * depth) / steps;
      const along = closed ? [...path, path[0]!] : k % 2 ? [...path].reverse() : path;
      along.forEach((q, i) => {
        pts.push([q.x, q.y, at]);
        feeds.push(i ? feed : plunge);
      });
    }
    return { pts, feeds, link: 'retract', phase: 'finish' };
  };
  // The walls, from the outline inwards: a ring per step out to the depth limit, or until the artwork closes up. A
  // stroke that closes up between two steps gets one more ring on its centre line, so no ridge is left along its
  // middle. On a straight wall the deepest ring alone cuts it exactly: its cone reaches every point between it and the
  // outline at that point's depth. So a ring is only cut where no deeper ring comes within a step of it, where the
  // artwork narrows.
  const first = Math.min(tipR + kVCarveStep, rCap);
  // A stroke that closes up before even the first ring gets its centre line, as deep as it's wide, or it would be lost.
  // Thinner than the tip of a flat-tipped bit, it can't be cut without cutting wider than drawn.
  let active: { anchor: PathsD; anchorR: number; anchorPts: number; reanchors: number; sagitta: number; level: PathsD }[] = [];
  const mkAnchor = (anchor: PathsD, anchorR: number, reanchors: number, sagitta: number, level: PathsD) => ({
    anchor,
    anchorR,
    anchorPts: countPts(anchor),
    reanchors,
    sagitta,
    level,
  });
  for (const part of islands(region)) {
    const level = offsetRaw(part, -first);
    if (level.length) {
      active.push(mkAnchor(part, 0, 0, 0, level));
      continue;
    }
    const last = closesAt(part, first);
    if (last <= tipR + 1e-3) continue;
    for (const loop of offsetRaw(part, -last)) walls.push(inSteps(loop, depthAt(last), true));
  }
  const flat: PathsD = [];
  for (let r = first; active.length > 0; ) {
    const z = depthAt(r);
    if (r >= rCap) {
      for (const item of active)
        for (const loop of item.level) {
          walls.push(inSteps(loop, z, true));
          flat.push(loop);
        }
      break;
    }
    const next = Math.min(r + kVCarveStep, rCap);
    const nextActive: typeof active = [];
    for (const { anchor, anchorR, anchorPts, reanchors, sagitta, level } of active) {
      const stepTol = anchorR > 0 ? 0.002 : 0.005;
      const nextLevel = offsetRaw(anchor, -(next - anchorR), stepTol);
      const nextSagitta = sagitta + stepTol + 1e-4;
      if (nextLevel.length) {
        const simpEps = 0.001;
        if (reanchors < 2 && nextSagitta + simpEps <= 0.009 && anchorPts > 400 && countPts(nextLevel) <= anchorPts * 0.55 && next < rCap) {
          for (const sub of islands(nextLevel))
            nextActive.push(mkAnchor(simplifyAnchorLoops(sub, simpEps), next, reanchors + 1, nextSagitta + simpEps, sub));
        } else {
          nextActive.push({ anchor, anchorR, anchorPts, reanchors, sagitta, level: nextLevel });
        }
      }
      const centres: { loops: PathsD; z: number }[] = [];
      let reached = nextLevel.length ? fastOffset(nextLevel, next - r + kCovered, 0.008) : [];
      const lvlIslands = islands(level);
      if (!(lvlIslands.length === 1 && nextLevel.length > 0)) {
        const extraCaps: PathsD = [];
        let nextOuterBoxes: LoopBox[] | undefined;
        if (nextLevel.length > 0 && lvlIslands.length > 1) nextOuterBoxes = nextLevel.map(makeLoopBox).filter(b => b.area > 0);
        const stepDelta = next - r;
        const minSpanLimit = 2 * stepDelta - 1e-3;
        for (const isl of lvlIslands) {
          if (nextLevel.length > 0) {
            const islOuter = boxOf(isl[0]!);
            if (Math.min(islOuter.x1 - islOuter.x0, islOuter.y1 - islOuter.y0) > minSpanLimit) {
              if (nextOuterBoxes?.length) {
                const islInside = makeInsideRegion(isl);
                const survived = nextOuterBoxes.some(
                  nb =>
                    nb.x1 >= islOuter.x0 &&
                    nb.x0 <= islOuter.x1 &&
                    nb.y1 >= islOuter.y0 &&
                    nb.y0 <= islOuter.y1 &&
                    nb.loop.some(
                      pt =>
                        pt.x >= islOuter.x0 && pt.x <= islOuter.x1 && pt.y >= islOuter.y0 && pt.y <= islOuter.y1 && islInside(pt.x, pt.y)
                    )
                );
                if (survived) continue;
              }
              if (offsetRaw(isl, -stepDelta).length) continue;
            }
          }
          const last = closesAt(isl, stepDelta);
          if (last <= 1e-3) continue;
          const centre = offsetRaw(isl, -last, anchorR > 0 ? 0.002 : 0.005);
          centres.push({ loops: centre, z: depthAt(r + last) });
          for (const capLoop of fastOffset(centre, last + kCovered, 0.008)) extraCaps.push(capLoop);
        }
        if (extraCaps.length) {
          const caps = extraCaps.length > 256 ? unionMany(extraCaps) : extraCaps;
          reached = reached.length ? union(reached, caps) : union(caps);
        }
      }
      for (const line of clipLinesOutside(closeLoops(level), reached))
        if (pathLength(line, false) > kMinStretch) walls.push(inSteps(line, z, false));
      for (const centre of centres) for (const loop of centre.loops) walls.push(inSteps(loop, centre.z, true));
    }
    r = next;
    active = nextActive;
    ring(estimate.walls);
  }
  skipTo(estimate.walls);
  const canJoin = walls.length > 1 || flat.length > 0 ? makeCanJoin(region, depth => tipR + depth / slope, stockTop) : () => false;
  const passes = orderAndJoinWalls(walls, { x: 0, y: 0 }, canJoin, feed);
  const operations: Operation[] = [];
  const warnings: string[] = [];
  if (flat.length) {
    warnings.push(
      cap < carving.maxDepth
        ? `Strokes wider than ${(2 * rCap).toFixed(1)} mm get a flat bottom: the V-bit's cone is only ${cap.toFixed(1)} mm deep`
        : `Strokes wider than ${(2 * rCap).toFixed(1)} mm get a flat bottom at ${cap.toFixed(1)} mm deep`
    );
    // A flat bit only helps where it fits; otherwise the V-bit clears the whole flat bottom.
    const clearTool = carving.clearTool && offsetRaw(flat, -carving.clearTool.diameter / 2).length ? carving.clearTool : undefined;
    // Rings at the floor: right across a flat bottom with no flat bit, or only in the corners its radius can't reach.
    const flatStep = Math.max(0.02, (2 * kFlatCusp) / slope + 2 * tipR);
    const R = clearTool ? clearTool.diameter / 2 : 0;
    // What the flat bit leaves: corners narrower than its radius. Slivers thinner than kSliver are outline noise.
    const left = clearTool
      ? fastOffset(fastOffset(difference(flat, fastOffset(fastOffset(flat, -R), R - kCovered)), -kSliver / 2), kSliver / 2 + flatStep)
      : undefined;
    const floorSteps = Math.max(1, Math.ceil(cap / stepdown - 1e-9));
    // Keep single-layer (cap <= stepdown) jobs bit-identical on wall-to-floor links; multi-step floors plunge at plungeFeed.
    const floorLinkPlunge = floorSteps > 1 ? plunge : feed;
    const flatRings: PathsD[] = [];
    let activeFlat = islands(flat);
    for (let d = flatStep; activeFlat.length > 0; d += flatStep) {
      if (clearTool && d > R + flatStep) break;
      const nextActiveFlat: PathsD[] = [];
      const level: PathsD = [];
      for (const part of activeFlat) {
        const partLevel = offsetRaw(part, -d, 0.002);
        if (!partLevel.length) continue;
        nextActiveFlat.push(part);
        for (const l of partLevel) level.push(l);
      }
      activeFlat = nextActiveFlat;
      if (!level.length) break;
      flatRings.push(level);
      ring(estimate.walls + estimate.floor);
    }
    if (flatRings.length) {
      if (left) {
        const clippedRings = flatRings.map(level => clipLines(closeLoops(level), left));
        for (let k = 0; k < floorSteps; k++) {
          const z = k === floorSteps - 1 ? floorZ : stockTop - ((k + 1) * cap) / floorSteps;
          const rings = k % 2 === 0 ? clippedRings : [...clippedRings].reverse();
          for (const stretches of rings) {
            if (!stretches.length) continue;
            const end = passes.at(-1)?.pts.at(-1);
            const ordered = nearestFirst(
              stretches.map(path => linePass(path, z, feed, plunge)),
              end ? { x: end[0], y: end[1] } : { x: 0, y: 0 }
            );
            for (const p of ordered) pushOrJoinPass(passes, p, canJoin, feed, floorLinkPlunge);
          }
        }
      } else {
        for (let k = 0; k < floorSteps; k++) {
          const z = k === floorSteps - 1 ? floorZ : stockTop - ((k + 1) * cap) / floorSteps;
          const rings = k % 2 === 0 ? flatRings : [...flatRings].reverse();
          for (const level of rings) orderAndJoinClosedLoops(passes, level, z, feed, plunge, canJoin, floorLinkPlunge);
        }
      }
    }
    if (clearTool) {
      const clear = pocketOperation(`${carving.name}: clear flat bottoms`, flat, stockTop, floorZ, clearTool, s);
      operations.push({ ...clear, title: 'clear flat bottoms', feature: 'pocket', owner });
    }
  }
  skipTo(estimate.walls + estimate.floor);
  progress.done(join);
  if (passes.length)
    operations.push({
      name: `${carving.name}: V-carve`,
      title: `V-carve, up to ${cap.toFixed(1)} deep`,
      kind: 'vcarve',
      feature: 'pocket',
      tool,
      plungeFeed: plunge,
      passes,
      owner,
      ...(warnings.length && { warnings }),
    });
  return operations;
}
