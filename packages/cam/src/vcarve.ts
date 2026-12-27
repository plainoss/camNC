import { CamInputError, validatePaths, validateTool } from './validation';
import {
  clipLines,
  clipLinesOutside,
  difference,
  fastOffset,
  offsetRaw,
  pathLength,
  polyArea,
  union,
  unionMany,
  type PathsD,
  type Vec3,
} from './geom';
import { progressOver, type OnProgress } from './progress';
import { DEFAULT_SETTINGS, pocketOperation, type CamSettings, type Operation, type Pass, type Tool } from './toolpaths';
import {
  boxOf,
  closeLoops,
  closesAt,
  countPts,
  islands,
  linePass,
  makeCanJoin,
  makeInsideRegion,
  makeLoopBox,
  minDimOf,
  nearestBidirectional,
  orderAndJoinClosedLoops,
  orderAndJoinWalls,
  pathsBounds,
  pushOrJoinPass,
  simplifyAnchorLoops,
  visitRegionsNearest,
  type LoopBox,
} from './vcarveGeometry';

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
  const first = Math.min(tipR + kVCarveStep, rCap);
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
    const flatStep = Math.max(0.02, (2 * kFlatCusp) / slope + 2 * tipR);
    const R = clearTool ? clearTool.diameter / 2 : 0;
    const left = clearTool
      ? fastOffset(fastOffset(difference(flat, fastOffset(fastOffset(flat, -R), R - kCovered)), -kSliver / 2), kSliver / 2 + flatStep)
      : undefined;
    const floorSteps = Math.max(1, Math.ceil(cap / stepdown - 1e-9));
    // Keep single-layer (cap <= stepdown) jobs bit-identical on wall-to-floor links; multi-step floors plunge at plungeFeed.
    const floorLinkPlunge = floorSteps > 1 ? plunge : feed;
    if (left) {
      const flatRings: PathsD[] = [];
      let activeFlat = islands(flat);
      for (let d = flatStep; activeFlat.length > 0; d += flatStep) {
        if (d > R + flatStep) break;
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
        const closedRings = flatRings.map(level => closeLoops(level).map(makeLoopBox));
        const cornerItems = islands(left)
          .map(corner => {
            const cBox = pathsBounds(corner);
            const clippedRings = closedRings.map(ringLoops => {
              const candidates = ringLoops
                .filter(lb => !(lb.x1 < cBox.x0 || lb.x0 > cBox.x1 || lb.y1 < cBox.y0 || lb.y0 > cBox.y1))
                .map(lb => lb.loop);
              return candidates.length ? clipLines(candidates, corner) : [];
            });
            return { clippedRings, boxes: corner.map(makeLoopBox) };
          })
          .filter(item => item.clippedRings.some(s => s.length > 0));
        visitRegionsNearest(cornerItems, passes, item => {
          for (let k = 0; k < floorSteps; k++) {
            const z = k === floorSteps - 1 ? floorZ : stockTop - ((k + 1) * cap) / floorSteps;
            const rings = k % 2 === 0 ? item.clippedRings : [...item.clippedRings].reverse();
            for (const stretches of rings) {
              if (!stretches.length) continue;
              const end = passes.at(-1)?.pts.at(-1);
              const ordered = nearestBidirectional(stretches, end ? { x: end[0], y: end[1] } : { x: 0, y: 0 });
              for (const path of ordered) pushOrJoinPass(passes, linePass(path, z, feed, plunge), canJoin, feed, floorLinkPlunge);
            }
          }
        });
      }
    } else {
      const flatItems: { rings: PathsD[]; boxes: LoopBox[] }[] = [];
      for (const part of islands(flat)) {
        const rings: PathsD[] = [];
        for (let d = flatStep; ; d += flatStep) {
          const level = offsetRaw(part, -d, 0.002);
          if (!level.length) break;
          rings.push(level);
          ring(estimate.walls + estimate.floor);
        }
        if (rings.length) flatItems.push({ rings, boxes: rings[0]!.map(makeLoopBox) });
      }
      visitRegionsNearest(flatItems, passes, item => {
        for (let k = 0; k < floorSteps; k++) {
          const z = k === floorSteps - 1 ? floorZ : stockTop - ((k + 1) * cap) / floorSteps;
          const rings = k % 2 === 0 ? item.rings : [...item.rings].reverse();
          for (const level of rings) orderAndJoinClosedLoops(passes, level, z, feed, plunge, canJoin, floorLinkPlunge);
        }
      });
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
