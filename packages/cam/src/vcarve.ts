import { CamInputError, validatePaths, validateTool } from './validation';
import { areaD, pointInPolygonD, PointInPolygonResult } from 'clipper2-ts';
import {
  clipLines,
  clipLinesOutside,
  difference,
  distPointSegSq,
  fastOffset,
  offset,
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

const linePass = (line: PathsD[number], z: number, feed: number, plungeFeed: number): Pass => {
  const pts: Vec3[] = line.map(q => [q.x, q.y, z]);
  return { pts, feeds: pts.map((_, i) => (i ? feed : plungeFeed)), link: 'retract', phase: 'finish' };
};

const loopPass = (loop: PathsD[number], z: number, feed: number, plungeFeed: number): Pass => {
  const pts: Vec3[] = [...loop, loop[0]!].map(q => [q.x, q.y, z]);
  return { pts, feeds: pts.map((_, i) => (i ? feed : plungeFeed)), link: 'retract', phase: 'finish' };
};

interface LoopBox {
  loop: PathD;
  area: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function makeLoopBox(loop: PathD): LoopBox {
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
  return { loop, area: areaD(loop), x0, y0, x1, y1 };
}

function pathsBounds(region: PathsD): { x0: number; y0: number; x1: number; y1: number } {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (let i = 0; i < region.length; i++) {
    const loop = region[i]!;
    for (let j = 0; j < loop.length; j++) {
      const q = loop[j]!;
      if (q.x < x0) x0 = q.x;
      if (q.y < y0) y0 = q.y;
      if (q.x > x1) x1 = q.x;
      if (q.y > y1) y1 = q.y;
    }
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

const kVCarveCellOffset = 0x2000000;
const kVCarveCellStride = 0x4000000;
const vcarveCellInRange = (cx: number, cy: number): boolean =>
  cx >= -kVCarveCellOffset && cx < kVCarveCellOffset && cy >= -kVCarveCellOffset && cy < kVCarveCellOffset;
const packVCarveCell = (cx: number, cy: number): number => (cx + kVCarveCellOffset) * kVCarveCellStride + (cy + kVCarveCellOffset);

/** Distance from points to an outline, with its edges in a grid of 1 mm cells. */
function outlineDistance(region: PathsD) {
  const cell = 1;
  const edges: number[] = [];
  const grid = new Map<number, number[]>();
  let overflow: Map<string, number[]> | undefined;
  for (let l = 0; l < region.length; l++) {
    const loop = region[l]!;
    const len = loop.length;
    for (let i = 0; i < len; i++) {
      const a = loop[i]!;
      const b = loop[i + 1 < len ? i + 1 : 0]!;
      const edgeIdx = edges.length;
      edges.push(a.x, a.y, b.x, b.y);
      const cx0 = Math.floor(Math.min(a.x, b.x) / cell);
      const cx1 = Math.floor(Math.max(a.x, b.x) / cell);
      const cy0 = Math.floor(Math.min(a.y, b.y) / cell);
      const cy1 = Math.floor(Math.max(a.y, b.y) / cell);
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cy = cy0; cy <= cy1; cy++) {
          if (vcarveCellInRange(cx, cy)) {
            const key = packVCarveCell(cx, cy);
            const bucket = grid.get(key);
            if (bucket) bucket.push(edgeIdx);
            else grid.set(key, [edgeIdx]);
          } else {
            overflow ??= new Map();
            const key = `${cx},${cy}`;
            const bucket = overflow.get(key);
            if (bucket) bucket.push(edgeIdx);
            else overflow.set(key, [edgeIdx]);
          }
        }
      }
    }
  }
  /** Is no part of the outline closer to (x, y) than `r`? */
  return (x: number, y: number, r: number) => {
    if (r <= 0) return true;
    const r2 = r * r;
    const cx0 = Math.floor((x - r) / cell);
    const cx1 = Math.floor((x + r) / cell);
    const cy0 = Math.floor((y - r) / cell);
    const cy1 = Math.floor((y + r) / cell);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const bucket = vcarveCellInRange(cx, cy) ? grid.get(packVCarveCell(cx, cy)) : overflow?.get(`${cx},${cy}`);
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k++) {
          const e = bucket[k]!;
          if (distPointSegSq(x, y, edges[e]!, edges[e + 1]!, edges[e + 2]!, edges[e + 3]!) < r2) return false;
        }
      }
    }
    return true;
  };
}

/**
 * Passes one after the other, joined into one where the move between them is short and the cone stays inside the
 * outline all along it, at the depth it ramps through there: no retract and plunge in between.
 */
function joined(passes: Pass[], region: PathsD, reach: (depth: number) => number, stockTop: number, feed: number): Pass[] {
  const clear = outlineDistance(region);
  const isInside = makeInsideRegion(region);
  const out: Pass[] = [];
  for (let i = 0; i < passes.length; i++) {
    const pass = passes[i]!;
    const last = out.at(-1);
    const from = last?.pts.at(-1),
      to = pass.pts[0]!;
    if (last && from) {
      const gap = Math.hypot(to[0] - from[0], to[1] - from[1]);
      let ok = gap <= kMaxJoin && isInside((from[0] + to[0]) / 2, (from[1] + to[1]) / 2);
      for (let k = 0, n = Math.max(1, Math.ceil(gap / kJoinSample)); ok && k <= n; k++) {
        const t = k / n;
        const z = from[2] + (to[2] - from[2]) * t;
        // Both ends are on their limits: a move from one ring to the next deeper along the wall stays on it all the way.
        ok = clear(from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, reach(stockTop - z) - kJoinTolerance);
      }
      if (ok) {
        for (let k = 0; k < pass.pts.length; k++) last.pts.push(pass.pts[k]!);
        if (pass.feeds.length > 0) {
          last.feeds.push(feed);
          for (let k = 1; k < pass.feeds.length; k++) last.feeds.push(pass.feeds[k]!);
        }
        continue;
      }
    }
    out.push({ ...pass, pts: [...pass.pts], feeds: [...pass.feeds] });
  }
  return out;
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

/** Nearest loop next, starting where the last one ended. */
function nearestFirst(passes: Pass[], from: { x: number; y: number }): Pass[] {
  const n = passes.length;
  if (n <= 1) return passes.slice();
  const sx = new Float64Array(n);
  const sy = new Float64Array(n);
  const ex = new Float64Array(n);
  const ey = new Float64Array(n);
  const used = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const pts = passes[i]!.pts;
    const first = pts[0]!;
    const last = pts[pts.length - 1]!;
    sx[i] = first[0];
    sy[i] = first[1];
    ex[i] = last[0];
    ey[i] = last[1];
  }
  const out: Pass[] = new Array(n);
  let ax = from.x,
    ay = from.y;
  for (let step = 0; step < n; step++) {
    let best = -1,
      bestD = Infinity;
    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      const dx = sx[i]! - ax,
        dy = sy[i]! - ay;
      const d = dx * dx + dy * dy;
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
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
  const slope = vSlope(carving.tool);
  const tipR = (carving.tool.tipDiameter ?? 0) / 2;
  const rCap = tipR + Math.min(carving.maxDepth, vConeDepth(carving.tool)) / slope;
  const walls = Math.ceil(Math.max(0, rCap - tipR) / kVCarveStep) + 1;
  if (!region.length) {
    const estimate = { walls, floor: 0 };
    ringEstimates.set(carving, estimate);
    return estimate;
  }
  const flatStep = Math.max(0.02, (2 * kFlatCusp) / slope + 2 * tipR);
  const { x0, y0, x1, y1 } = pathsBounds(region);
  let activeParts = islands(region).map(part => {
    const b = pathsBounds(part);
    return { part, minDim: Math.min(b.x1 - b.x0, b.y1 - b.y0) };
  });
  // Past the flat bit's reach, the V-bit cuts no more floor rings.
  const reach = carving.clearTool ? carving.clearTool.diameter / 2 + flatStep : Infinity;
  let [inside, outside] = [rCap, Math.min(rCap + reach, rCap + Math.min(x1 - x0, y1 - y0) / 2)];
  const probeParts = (d: number) => {
    const surviving: typeof activeParts = [];
    for (let i = 0; i < activeParts.length; i++) {
      const p = activeParts[i]!;
      if (p.minDim <= 2 * d) continue;
      if (offsetRaw(p.part, -d, 0.01).length) surviving.push(p);
    }
    return surviving;
  };
  // Search outward from the walls, doubling the step, before halving. An inward offset by a large distance is by far
  // the costliest: every hole outline grows wide round joins. Line art closes up within a few mm, so starting from half
  // the artwork's size took seconds per probe on a detailed 1024 px illustration.
  let closed = false;
  for (let step = 4 * flatStep; !closed && inside + step < outside; step *= 2) {
    const surviving = probeParts(inside + step);
    if (surviving.length > 0) {
      inside += step;
      activeParts = surviving;
    } else {
      outside = inside + step;
      closed = true;
    }
  }
  if (!closed) {
    const surviving = probeParts(outside);
    if (surviving.length > 0) {
      inside = outside;
      activeParts = surviving;
    }
  }
  while (outside - inside > 4 * flatStep) {
    const mid = (inside + outside) / 2;
    const surviving = probeParts(mid);
    if (surviving.length > 0) {
      inside = mid;
      activeParts = surviving;
    } else {
      outside = mid;
    }
  }
  const estimate = { walls, floor: Math.ceil((inside - rCap) / flatStep) };
  ringEstimates.set(carving, estimate);
  return estimate;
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
  // Rings cut so far, and up to how many of them have been reported.
  let rung = 0;
  const ring = (upTo: number) => {
    if (rung++ < upTo) progress.done(1);
  };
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
  const rings: Pass[] = [];
  const lastPoint = () => {
    const end = rings.at(-1)?.pts.at(-1);
    return end ? { x: end[0], y: end[1] } : { x: 0, y: 0 };
  };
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
  let active: { part: PathsD; level: PathsD }[] = [];
  for (const part of islands(region)) {
    const level = offset(part, -first);
    if (level.length) {
      active.push({ part, level });
      continue;
    }
    const last = closesAt(part, first);
    if (last <= tipR + 1e-3) continue;
    for (const loop of offsetRaw(part, -last)) walls.push(inSteps(loop, depthAt(last), true));
  }
  const flat: PathsD = [];
  const flatParts: PathsD[] = [];
  for (let r = first; active.length > 0; ) {
    const z = depthAt(r);
    if (r >= rCap) {
      for (let i = 0; i < active.length; i++) {
        const item = active[i]!;
        for (let k = 0; k < item.level.length; k++) {
          const loop = item.level[k]!;
          walls.push(inSteps(loop, z, true));
          flat.push(loop);
        }
        flatParts.push(item.part);
      }
      break;
    }
    const next = Math.min(r + kVCarveStep, rCap);
    const nextActive: { part: PathsD; level: PathsD }[] = [];
    for (let i = 0; i < active.length; i++) {
      const { part, level } = active[i]!;
      const nextLevel = offset(part, -next);
      if (nextLevel.length) nextActive.push({ part, level: nextLevel });
      const centres: { loops: PathsD; z: number }[] = [];
      let reached = nextLevel.length ? fastOffset(nextLevel, next - r + kCovered, 0.008) : [];
      const lvlIslands = islands(level);
      if (!(lvlIslands.length === 1 && nextLevel.length > 0)) {
        const extraCaps: PathsD = [];
        let nextOuterBoxes: { loop: PathD; x0: number; y0: number; x1: number; y1: number }[] | undefined;
        if (nextLevel.length > 0 && lvlIslands.length > 1) {
          nextOuterBoxes = [];
          for (let nl = 0; nl < nextLevel.length; nl++) {
            const box = makeLoopBox(nextLevel[nl]!);
            if (box.area > 0) nextOuterBoxes.push(box);
          }
        }
        for (let j = 0; j < lvlIslands.length; j++) {
          const isl = lvlIslands[j]!;
          if (nextLevel.length > 0) {
            if (nextOuterBoxes && nextOuterBoxes.length > 0) {
              const islOuter = makeLoopBox(isl[0]!);
              const islInside = makeInsideRegion(isl);
              let survived = false;
              for (let nl = 0; nl < nextOuterBoxes.length && !survived; nl++) {
                const nb = nextOuterBoxes[nl]!;
                if (nb.x1 < islOuter.x0 || nb.x0 > islOuter.x1 || nb.y1 < islOuter.y0 || nb.y0 > islOuter.y1) continue;
                for (let v = 0; v < nb.loop.length; v++) {
                  const pt = nb.loop[v]!;
                  if (pt.x >= islOuter.x0 && pt.x <= islOuter.x1 && pt.y >= islOuter.y0 && pt.y <= islOuter.y1 && islInside(pt.x, pt.y)) {
                    survived = true;
                    break;
                  }
                }
              }
              if (survived) continue;
            }
            if (offsetRaw(isl, -(next - r)).length) continue;
          }
          const last = closesAt(isl, next - r);
          if (last <= 1e-3) continue;
          const centre = offsetRaw(isl, -last);
          centres.push({ loops: centre, z: depthAt(r + last) });
          for (const capLoop of fastOffset(centre, last + kCovered, 0.008)) extraCaps.push(capLoop);
        }
        if (extraCaps.length) {
          const caps = extraCaps.length > 256 ? unionMany(extraCaps) : extraCaps;
          reached = reached.length ? union(reached, caps) : union(caps);
        }
      }
      const levelLoops = level.map(loop => {
        const closed = loop.slice();
        closed.push(loop[0]!);
        return closed;
      });
      const open = clipLinesOutside(levelLoops, reached);
      for (let k = 0; k < open.length; k++) {
        const line = open[k]!;
        if (pathLength(line, false) > kMinStretch) walls.push(inSteps(line, z, false));
      }
      for (let k = 0; k < centres.length; k++) {
        const centre = centres[k]!;
        for (let m = 0; m < centre.loops.length; m++) walls.push(inSteps(centre.loops[m]!, centre.z, true));
      }
    }
    r = next;
    active = nextActive;
    ring(estimate.walls);
  }
  skipTo(estimate.walls);
  rings.push(...nearestFirst(walls, { x: 0, y: 0 }));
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
    let activeFlat = flatParts;
    for (let d = flatStep; activeFlat.length > 0; d += flatStep) {
      if (clearTool && d > R + flatStep) break;
      const nextActiveFlat: PathsD[] = [];
      const level: PathsD = [];
      for (let i = 0; i < activeFlat.length; i++) {
        const part = activeFlat[i]!;
        const partLevel = offset(part, -(rCap + d));
        if (partLevel.length) {
          nextActiveFlat.push(part);
          for (let k = 0; k < partLevel.length; k++) level.push(partLevel[k]!);
        }
      }
      activeFlat = nextActiveFlat;
      if (!level.length) break;
      const paths = left
        ? clipLines(
            level.map(loop => {
              const closed = loop.slice();
              closed.push(loop[0]!);
              return closed;
            }),
            left
          )
        : level;
      rings.push(
        ...nearestFirst(
          paths.map(path => (left ? linePass(path, floorZ, feed, plunge) : loopPass(path, floorZ, feed, plunge))),
          lastPoint()
        )
      );
      ring(estimate.walls + estimate.floor);
    }
    if (clearTool) {
      const clear = pocketOperation(`${carving.name}: clear flat bottoms`, flat, stockTop, floorZ, clearTool, s);
      operations.push({ ...clear, title: 'clear flat bottoms', feature: 'pocket', owner });
    }
  }
  skipTo(estimate.walls + estimate.floor);
  const passes = joined(rings, region, depth => tipR + depth / slope, stockTop, feed);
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
