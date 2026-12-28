import { pointInPolygonD, PointInPolygonResult, type PathD, type PathsD } from 'clipper2-ts';
import { planAccuracy } from './accuracy';
import { bounds2, buildRegionBoxes, clipLines, insideRegionBoxes, intersect, offset, pathLength, type RegionBox, type Vec3 } from './geom';
import { openPocketFinishPasses } from './openPocketFinish';
import { depthLevels, dist2, offsetToleranceFor, stepdownFor, type Loop } from './passPlanning';
import { pocketCoverageScope, pocketRowsCoverFloor, type PocketCoverageScope, type RowSweepCache } from './pocketCoverage';
import { nextPocketFloorSpacing } from './pocketFloorRefinement';
import { forEachRegion, regionLinks } from './pocketRegionOrder';
import { conservativePocketRingSpacing, pocketEndpointDeviation, pocketRingSpacing } from './pocketSpacing';
import { StockModel } from './stock';
import type { CamSettings, Pass, Tool } from './toolpathTypes';
import { CamInputError } from './validation';

/** Default radial wall allowance for pockets open to the edge. */
export const kOpenWallAllowance = 0.2;

const kMaxOpenBridgeMm = 10;
const kMaxBridgeSubsteps = 16;

const samePose = (a: Vec3, b: Vec3) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

const outsideAll = (p: { x: number; y: number }, solid: PathsD) =>
  solid.every(o => pointInPolygonD(p, o) === PointInPolygonResult.IsOutside);

/**
 * For a pocket that is open to the part's edge: the loop rotated to start at the longest edge that lies in the waste
 * outside the part (loop[0] -> loop[1]). Undefined for closed pockets.
 */
export function rotateToWaste(loop: Loop, solid: PathsD): Loop | undefined {
  let best = -1,
    bl = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!,
      b = loop[(i + 1) % loop.length]!;
    const l = dist2(a, b);
    if (l > bl && outsideAll(a, solid) && outsideAll(b, solid)) {
      bl = l;
      best = i;
    }
  }
  if (best < 0) return undefined;
  return [...loop.slice(best), ...loop.slice(0, best)];
}

/**
 * Entry for a loop that starts on a waste edge (see rotateToWaste): zigzag ramp along that edge until zTo, so the
 * whole descent stays outside the part however long the ramp, then one full lap at zTo from there.
 */
export function rampOnWasteEdge(loop: Loop, zFrom: number, zTo: number, s: CamSettings): Pass {
  const a = loop[0]!,
    b = loop[1]!;
  const edge = Math.sqrt(dist2(a, b));
  const slope = Math.tan((s.rampAngleDeg * Math.PI) / 180);
  if ((zFrom - zTo) / (edge * slope) > 1000)
    throw new CamInputError([{ field: 'rampAngleDeg', message: 'would require more than 1000 entry traversals' }]);
  const pts: Vec3[] = [[a.x, a.y, zFrom]];
  const feeds = [s.plungeFeed];
  let z = zFrom,
    forward = true;
  for (let leg = 0; z > zTo && leg < 1000; leg++, forward = !forward) {
    const drop = edge * slope;
    const t = z - drop > zTo ? 1 : (z - zTo) / drop;
    const [from, to] = forward ? [a, b] : [b, a];
    z = Math.max(zTo, z - drop);
    pts.push([from.x + t * (to.x - from.x), from.y + t * (to.y - from.y), z]);
    feeds.push(s.feed);
  }
  // Lap at depth: on to b, around the loop back to a, then to where the ramp ended.
  const end = pts[pts.length - 1]!;
  for (const p of [...loop.slice(1), a]) {
    pts.push([p.x, p.y, zTo]);
    feeds.push(s.feed);
  }
  pts.push([end[0], end[1], zTo]);
  feeds.push(s.feed);
  return { pts, feeds, link: 'retract' };
}

/** `line` turned so that `wallBoxes` (a region it runs along the boundary of) is on its right: climb with an M3 spindle. */
function wallsOnRight(line: PathD, wallBoxes: readonly RegionBox[]): PathD {
  let best = 1;
  for (let i = 2; i < line.length; i++) if (dist2(line[i - 1]!, line[i]!) > dist2(line[best - 1]!, line[best]!)) best = i;
  const a = line[best - 1]!,
    b = line[best]!;
  const len = Math.sqrt(dist2(a, b)) || 1;
  // A point just to the right of the longest segment.
  const probe = { x: (a.x + b.x) / 2 + ((b.y - a.y) / len) * 0.01, y: (a.y + b.y) / 2 - ((b.x - a.x) / len) * 0.01 };
  return insideRegionBoxes(probe, wallBoxes) ? line : [...line].reverse();
}

/**
 * Clipped pieces of closed loops, with the two pieces that meet where a loop starts (`seams`) joined back into one: the
 * loop's start is just where it was opened for clipping, not an end of the path.
 */
function joinAtSeams(pieces: PathsD, seams: { x: number; y: number }[]): PathsD {
  const at = (p: { x: number; y: number }, q: { x: number; y: number }) => dist2(p, q) < 1e-12;
  const out = [...pieces];
  for (const seam of seams) {
    const a = out.findIndex(l => at(l[l.length - 1]!, seam) || at(l[0]!, seam));
    const b = out.findIndex((l, i) => i !== a && (at(l[0]!, seam) || at(l[l.length - 1]!, seam)));
    if (a < 0 || b < 0) continue;
    const pa = out[a]!,
      pb = out[b]!;
    const into = at(pa[pa.length - 1]!, seam) ? pa : [...pa].reverse();
    const from = at(pb[0]!, seam) ? pb : [...pb].reverse();
    out[a] = [...into, ...from.slice(1)];
    out.splice(b, 1);
  }
  return out;
}

type WallLoopBox = { loop: PathD; x0: number; y0: number; x1: number; y1: number };

function buildWallBoxes(paths: PathsD): WallLoopBox[] {
  const boxes: WallLoopBox[] = [];
  for (const loop of paths) {
    if (!loop.length) continue;
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (const p of loop) {
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
    boxes.push({ loop, x0, y0, x1, y1 });
  }
  return boxes;
}

/** Distance from p to the nearest edge of `wallBoxes` (closed loops) with exact AABB early-reject. */
function distToEdges(px: number, py: number, wallBoxes: readonly WallLoopBox[]): number {
  let best = Infinity;
  for (const box of wallBoxes) {
    const dxBox = px < box.x0 ? box.x0 - px : px > box.x1 ? px - box.x1 : 0;
    const dyBox = py < box.y0 ? box.y0 - py : py > box.y1 ? py - box.y1 : 0;
    if (dxBox * dxBox + dyBox * dyBox >= best) continue;
    const loop = box.loop;
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!,
        b = loop[(i + 1) % loop.length]!;
      const dx = b.x - a.x,
        dy = b.y - a.y,
        l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / l2)) : 0;
      const ex = a.x + t * dx - px,
        ey = a.y + t * dy - py;
      best = Math.min(best, ex * ex + ey * ey);
    }
  }
  return Math.sqrt(best);
}

/** Points of `line` up to arc length `len` (the last one interpolated). */
function prefix(line: PathD, len: number): PathD {
  const first = line[0];
  if (!first) return [];
  const out = [first];
  let acc = 0;
  for (let i = 1; i < line.length; i++) {
    const prev = line[i - 1]!,
      cur = line[i]!;
    const d = Math.sqrt(dist2(prev, cur));
    if (acc + d >= len) {
      const t = (len - acc) / (d || 1);
      out.push({ x: prev.x + t * (cur.x - prev.x), y: prev.y + t * (cur.y - prev.y) });
      return out;
    }
    acc += d;
    out.push(cur);
  }
  return out;
}

/** Ramp down from zFrom to zTo going back and forth along the start of `line`, then run all of it at zTo. */
function rampAlong(line: PathD, zFrom: number, zTo: number, s: CamSettings): Pass {
  const slope = Math.tan((s.rampAngleDeg * Math.PI) / 180);
  const leg = prefix(line, Math.min(pathLength(line, false), 30));
  const legLen = pathLength(leg, false);
  if (!leg.length || legLen <= 0 || (zFrom - zTo) / (legLen * slope) > 1000)
    throw new CamInputError([{ field: 'rampAngleDeg', message: 'entry cannot reach the floor within 1000 traversals' }]);
  const pts: Vec3[] = [[leg[0]!.x, leg[0]!.y, zFrom]];
  const feeds = [s.plungeFeed];
  let z = zFrom,
    forward = true,
    lastForward = true,
    lastSeg = 1,
    lastT = 0;
  for (let n = 0; z > zTo + 1e-9 && n < 1000 && legLen > 0; n++, forward = !forward) {
    const way = forward ? leg : [...leg].reverse();
    for (let i = 1; i < way.length && z > zTo + 1e-9; i++) {
      const prev = way[i - 1]!,
        cur = way[i]!;
      const d = Math.sqrt(dist2(prev, cur));
      const t = Math.min(1, (z - zTo) / (d * slope || 1e-9));
      z = Math.max(zTo, z - d * t * slope);
      pts.push([prev.x + t * (cur.x - prev.x), prev.y + t * (cur.y - prev.y), z]);
      feeds.push(s.feed);
      lastForward = forward;
      lastSeg = i;
      lastT = t;
    }
  }
  // Down: back to the start of the line along it, then the whole line at depth.
  const at = pts[pts.length - 1]!;
  if (Math.abs(at[0] - leg[0]!.x) >= 1e-9 || Math.abs(at[1] - leg[0]!.y) >= 1e-9) {
    const base = leg.length - 1 - lastSeg;
    const startIdx = lastForward ? lastSeg - 1 : lastT >= 1 - 1e-12 ? base - 1 : base;
    for (let k = startIdx; k >= 1; k--) {
      const q = leg[k]!;
      if (k === startIdx && Math.abs(q.x - at[0]) < 1e-9 && Math.abs(q.y - at[1]) < 1e-9) continue;
      pts.push([q.x, q.y, zTo]);
      feeds.push(s.feed);
    }
  }
  for (const q of line) {
    pts.push([q.x, q.y, zTo]);
    feeds.push(s.feed);
  }
  return { pts, feeds, link: 'retract' };
}

function cornerDetourCandidates(
  from: { x: number; y: number },
  to: { x: number; y: number },
  toolDiameter: number
): { x: number; y: number }[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len <= 1e-9) return [];
  const r = toolDiameter / 2;
  const raw: { x: number; y: number }[] = [
    { x: to.x, y: from.y },
    { x: from.x, y: to.y },
  ];
  const mx = (from.x + to.x) / 2;
  const my = (from.y + to.y) / 2;
  const ux = -dy / len;
  const uy = dx / len;
  for (const step of [r * 0.75, r, r * 1.25, toolDiameter * 0.9, toolDiameter * 1.25]) {
    raw.push({ x: mx + ux * step, y: my + uy * step });
    raw.push({ x: mx - ux * step, y: my - uy * step });
  }
  const scored: { pt: { x: number; y: number }; total: number }[] = [];
  for (const pt of raw) {
    const d1 = Math.hypot(pt.x - from.x, pt.y - from.y);
    const d2 = Math.hypot(to.x - pt.x, to.y - pt.y);
    if (d1 > 1e-6 && d2 > 1e-6 && d1 + d2 <= kMaxOpenBridgeMm) scored.push({ pt, total: d1 + d2 });
  }
  scored.sort((a, b) => a.total - b.total);
  return scored.map(c => c.pt);
}

export function pocketTransitionDeviation(settings: CamSettings): number {
  const budget = planAccuracy(settings.geometryTolerance, settings.sourceTolerance).budget;
  return budget.fitting + budget.outputRounding + budget.controllerRounding;
}

/**
 * A pocket open to the part's edge (rabbet, edge groove): passes parallel to its walls, from the far (waste) side in
 * towards them, each at most a stepover closer, so the bit is never buried in a full-width cut next to a wall. Per
 * depth the farthest pass ramps in, the nearest runs `allowance` off the walls, climb; then bounded finishing passes
 * finishes the walls. Every pass starts and ends where the region meets the waste and runs along the end walls and
 * around their corners: no move straight into a wall, no sharp turn onto it.
 */
export function openPocketPasses(
  comp: PathsD,
  walls: PathsD,
  solid: PathsD,
  topZ: number,
  floorZ: number,
  tool: Tool,
  s: CamSettings,
  from: { x: number; y: number },
  stepover = pocketRingSpacing(s, tool.diameter),
  coverageAttempt = 0,
  coverageScope?: PocketCoverageScope
): Pass[] {
  const r = tool.diameter / 2;
  const offsetPaths = (paths: PathsD, delta: number) => offset(paths, delta, offsetToleranceFor(s));
  const stepdown = stepdownFor(tool, s);
  const levels = depthLevels(topZ, floorZ, stepdown);
  // A shallow pocket (the last few tenths of a rabbet) cuts its walls lightly anyway: no separate finishing pass.
  const allowance = s.pocketWallAllowance || (topZ - floorZ > 1 ? (s.openWallAllowance ?? kOpenWallAllowance) : 0);
  const free = offsetPaths(comp, -r);
  const physicalFree = intersect(free, solid);
  const openingReserve = pocketTransitionDeviation(s) + 2 * offsetToleranceFor(s) + 0.002;
  const entrySolid = physicalFree.length ? offsetPaths(solid, openingReserve) : solid;
  // A path right at the free area's edge (the row next to the walls) would come out of the clip in slivers: clip to
  // a hair more. Paths are at least `d` >= r from the walls anyway.
  const clipArea = offsetPaths(free, 0.01);
  // Survey useful center positions inside the part, then search farther to find any wider chamber's interior.
  const wallBoxes = buildWallBoxes(walls);
  let far = 0;
  for (const loop of physicalFree.length ? physicalFree : free)
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!,
        b = loop[(i + 1) % loop.length]!;
      const steps = Math.max(1, Math.ceil(Math.sqrt(dist2(a, b))));
      for (let k = 0; k < steps; k++)
        far = Math.max(far, distToEdges(a.x + ((b.x - a.x) * k) / steps, a.y + ((b.y - a.y) * k) / steps, wallBoxes));
    }
  // Only the walls within reach matter: offsetting the whole part for every pass is what's slow.
  const { minX: cx0, minY: cy0, maxX: cx1, maxY: cy1 } = bounds2(comp);
  const reach = (m: number) => {
    const [x0, y0, x1, y1] = [cx0 - m, cy0 - m, cx1 + m, cy1 + m];
    return intersect(walls, [
      [
        { x: x0, y: y0 },
        { x: x1, y: y0 },
        { x: x1, y: y1 },
        { x: x0, y: y1 },
      ],
    ]);
  };
  let localWalls = reach(far + r + 2);
  // The bit-center paths `d` away from the walls, inside the free area, walls on the right.
  const cache = new Map<number, PathD[]>();
  const along = (d: number) => {
    const hit = cache.get(d);
    if (hit) return hit;
    const around = offsetPaths(localWalls, d);
    const aroundBoxes = buildRegionBoxes(around);
    const out = joinAtSeams(
      clipLines(
        around.map(l => [...l, l[0]!]),
        clipArea
      ),
      around.map(l => l[0]!)
    )
      .filter(l => l.length > 1 && pathLength(l, false) > 0.5)
      .map(l => wallsOnRight(l, aroundBoxes));
    cache.set(d, out);
    return out;
  };
  // Keep extended endpoints for safe entries, but exclude rows that only cross distant waste.
  // Very narrow edge cuts can require every center outside the part, so retain their existing bounded search.
  const usefulCache = new Map<number, boolean>();
  const useful = (d: number) => {
    const hit = usefulCache.get(d);
    if (hit !== undefined) return hit;
    const ok = physicalFree.length ? clipLines(along(d), entrySolid).some(line => pathLength(line, false) > 0.001) : along(d).length > 0;
    usefulCache.set(d, ok);
    return ok;
  };
  // Rough rows retain the requested wall allowance even after the centerline/offset uncertainty.
  // The separate wall-finishing row still runs at the nominal cutter radius.
  const roughReserve = allowance > 0 ? openingReserve : 0;
  const near = r + allowance + roughReserve;
  if (!along(near).length) return [];
  const conservative = conservativePocketRingSpacing(s, tool.diameter);
  const scope = coverageScope ?? pocketCoverageScope(comp, tool.diameter, s, solid);
  const sweepCache: RowSweepCache = new Map();
  let finishLines = allowance > 0 ? along(r) : [];
  const baseFar = far;
  let curStepover = stepover;
  let attempt = coverageAttempt;
  let rows!: PathD[][];
  let n!: number;
  // Parallel spacing alone misses diagonal gaps. Rebuild only this component's rows until they prove floor coverage.
  for (;;) {
    // A thin exterior margin preserves the ramp in waste without adding a whole row at the extended clip boundary.
    let lo = Math.max(near, physicalFree.length ? baseFar + openingReserve / 2 : baseFar - 0.01);
    for (let i = 0; i < 200 && useful(lo + 0.5 * curStepover); i++) {
      lo += 0.5 * curStepover;
      if (lo > far) {
        const prevFar = far;
        far = lo;
        localWalls = reach(far + r + 2);
        for (const key of cache.keys()) if (key > prevFar) cache.delete(key);
        for (const key of usefulCache.keys()) if (key > prevFar) usefulCache.delete(key);
        if (allowance > 0 && r > prevFar) finishLines = along(r);
      }
    }
    while (lo > near && !useful(lo)) lo = Math.max(near, lo - 0.05);
    // Every row hop must fit the selected stepover with both endpoint deviations reserved.
    const span = lo - near;
    n = Math.max(0, Math.ceil(span / curStepover - 1e-9));
    if (attempt && n > 10_000)
      throw new CamInputError([{ field: 'stepoverFactor', message: 'would require more than 10000 pocket coverage rows' }]);
    rows = Array.from({ length: n + 1 }, (_, k) => along(n ? lo - (k * (lo - near)) / n : near));
    const floorLines = [...rows.flat(), ...finishLines];
    if (pocketRowsCoverFloor(comp, floorLines, tool.diameter, s, solid, scope, sweepCache)) break;
    curStepover = nextPocketFloorSpacing(curStepover, conservative, attempt);
    attempt++;
  }
  // Where the rows split (the arms of an edge groove), each arm is cut through all its depths before the next.
  const links = regionLinks(rows, 1.5 * curStepover, false);
  const reversedRows = new Set<PathD>();
  // The row next to the walls is climb; each row before it runs the way that ends where the one it leads into starts.
  for (let k = n - 1; k >= 0; k--)
    rows[k] = rows[k]!.map((l, i) => {
      const succId = links.succs[links.id(k, i)]?.[0];
      const to = succId !== undefined ? links.nodes[succId] : undefined;
      const next = to ? rows[to.group]?.[to.index]?.[0] : rows[k + 1]?.[0]?.[0];
      if (next && dist2(l[0]!, next) < dist2(l[l.length - 1]!, next)) {
        const reversed = [...l].reverse();
        reversedRows.add(reversed);
        return reversed;
      }
      return l;
    });
  const acc = planAccuracy(s.geometryTolerance, s.sourceTolerance);
  const pathTol = acc.budget.fitting + acc.budget.outputRounding + acc.budget.controllerRounding;
  const endTol = acc.budget.outputRounding + acc.budget.controllerRounding;
  const localStock = new StockModel({
    stockTop: topZ,
    footprint: undefined,
    tolerance: acc.budget.offset,
    pathTolerance: pathTol,
    endpointTolerance: endTol,
  });
  const certifyRough = localStock.prepareCuttingTransition({
    region: comp,
    maximumStepover: s.stepoverFactor * tool.diameter,
    cutFeed: s.feed,
    transitionFeed: s.transitionFeed ?? s.feed,
    wallAllowance: allowance,
    retainedSolid: solid,
  });
  const passes: Pass[] = [];
  let last: Vec3 | undefined;
  const emit = (pass: Pass) => {
    const p0 = pass.pts[0]!;
    if (!last || pass.link === 'retract') {
      localStock.recordPath([[p0[0], p0[1], Math.max(topZ, p0[2])], p0], r);
      localStock.recordPath(pass.pts, r);
    } else if (!samePose(last, p0)) {
      localStock.recordPath([last, p0], r);
      if (pass.pts.length > 1) localStock.recordPath(pass.pts, r);
    } else {
      localStock.recordPath(pass.pts, r);
    }
    passes.push(pass);
    last = pass.pts[pass.pts.length - 1]!;
  };
  const transitionFeed = s.transitionFeed ?? s.feed;
  const maxStepover = s.stepoverFactor * tool.diameter;
  const endDev = pocketEndpointDeviation(s);
  const trySameZBridge = (fromPt: Vec3, targetLine: PathD, z: number, feed: number, materialSide: Pass['materialSide']): boolean => {
    const dest: Vec3 = [targetLine[0]!.x, targetLine[0]!.y, z];
    const hop = Math.hypot(fromPt[0] - dest[0], fromPt[1] - dest[1]);
    if (hop <= 1e-9) {
      const pts: Vec3[] = [[...fromPt], ...targetLine.slice(1).map(q => [q.x, q.y, z] as Vec3)];
      emit({ pts, feeds: pts.map(() => feed), link: 'direct', ...(materialSide && { materialSide }) });
      return true;
    }
    if (hop > kMaxOpenBridgeMm) return false;
    const stepCap = maxStepover - 2 * endTol - 1e-3;
    const emitSteps = (steps: { pt: Vec3; feed: number }[]) => {
      for (let k = 0; k < steps.length - 1; k++)
        emit({ pts: [steps[k]!.pt], feeds: [steps[k]!.feed], roles: ['link'], link: 'direct', ...(materialSide && { materialSide }) });
      emit({
        pts: targetLine.map(q => [q.x, q.y, z]),
        feeds: [steps[steps.length - 1]!.feed, ...targetLine.slice(1).map(() => feed)],
        roles: ['link', ...targetLine.slice(1).map(() => 'cut' as const)],
        link: 'direct',
        ...(materialSide && { materialSide }),
      });
    };
    const appendRough = (legFrom: Vec3, legTo: Vec3, steps: { pt: Vec3; feed: number }[], recordAll: boolean): boolean => {
      const legLen = Math.hypot(legTo[0] - legFrom[0], legTo[1] - legFrom[1]);
      const single = legLen + 2 * endDev <= maxStepover;
      if (!single && stepCap <= 0) return false;
      const m = single ? 1 : Math.ceil((legLen + 2 * endDev) / stepCap);
      if (steps.length + m > kMaxBridgeSubsteps) return false;
      let prev = legFrom;
      for (let k = 1; k <= m; k++) {
        const q: Vec3 =
          k === m ? legTo : [legFrom[0] + (k / m) * (legTo[0] - legFrom[0]), legFrom[1] + (k / m) * (legTo[1] - legFrom[1]), z];
        const cert = certifyRough(prev, q, r);
        if (!cert.allowed || cert.feed <= 0) return false;
        if (recordAll || m > 1) localStock.recordPath([prev, q], r);
        steps.push({ pt: q, feed: cert.feed });
        prev = q;
      }
      return true;
    };
    const straightSteps: { pt: Vec3; feed: number }[] = [];
    const cpStraight = localStock.checkpoint();
    const straightOk = appendRough(fromPt, dest, straightSteps, false);
    localStock.rollback(cpStraight);
    if (straightOk) {
      emitSteps(straightSteps);
      return true;
    }
    if (localStock.certifyLink(fromPt, dest, r).clear) {
      emitSteps([{ pt: dest, feed: transitionFeed }]);
      return true;
    }
    const appendLeg = (legFrom: Vec3, legTo: Vec3, steps: { pt: Vec3; feed: number }[]): boolean => {
      if (localStock.certifyLink(legFrom, legTo, r).clear) {
        if (steps.length + 1 > kMaxBridgeSubsteps) return false;
        localStock.recordPath([legFrom, legTo], r);
        steps.push({ pt: legTo, feed: transitionFeed });
        return true;
      }
      return appendRough(legFrom, legTo, steps, true);
    };
    for (const mid of cornerDetourCandidates({ x: fromPt[0], y: fromPt[1] }, { x: dest[0], y: dest[1] }, tool.diameter)) {
      const midPt: Vec3 = [mid.x, mid.y, z];
      const steps: { pt: Vec3; feed: number }[] = [];
      const cp = localStock.checkpoint();
      const ok = appendLeg(fromPt, midPt, steps) && appendLeg(midPt, dest, steps);
      localStock.rollback(cp);
      if (!ok || !steps.length) continue;
      emitSteps(steps);
      return true;
    }
    return false;
  };
  const run = (line: PathD, z: number, feed: number, rampFrom?: number, isLastRow = false, nextLine?: PathD, nextIsLastRow = false) => {
    const materialSide: Pass['materialSide'] = allowance === 0 && isLastRow ? (reversedRows.has(line) ? 'left' : 'right') : undefined;
    if (rampFrom !== undefined) {
      const pass = rampAlong(line, rampFrom, z, s);
      if (materialSide) pass.materialSide = materialSide;
      const p0 = pass.pts[0]!;
      if (last && last[2] === rampFrom) {
        const hop = Math.hypot(last[0] - p0[0], last[1] - p0[1]);
        if (hop <= 1e-9) {
          pass.pts[0] = [...last];
          pass.link = 'direct';
          pass.feeds[0] = transitionFeed;
          pass.roles = ['link'];
        } else if (hop <= kMaxOpenBridgeMm) {
          if (localStock.certifyLink(last, p0, r).clear) {
            pass.link = 'direct';
            pass.feeds[0] = transitionFeed;
            pass.roles = ['link'];
          } else {
            for (const mid of cornerDetourCandidates({ x: last[0], y: last[1] }, { x: p0[0], y: p0[1] }, tool.diameter)) {
              const midPt: Vec3 = [mid.x, mid.y, rampFrom];
              if (localStock.certifyLink(last, midPt, r).clear && localStock.certifyLink(midPt, p0, r).clear) {
                emit({
                  pts: [midPt],
                  feeds: [transitionFeed],
                  roles: ['link'],
                  link: 'direct',
                  ...(materialSide && { materialSide }),
                });
                pass.link = 'direct';
                pass.feeds[0] = transitionFeed;
                pass.roles = ['link'];
                break;
              }
            }
          }
        }
      }
      emit(pass);
      return;
    }
    if (last && last[2] === z) {
      if (trySameZBridge(last, line, z, feed, materialSide)) return;
      if (!(allowance === 0 && isLastRow) && line.length >= 2) {
        const lineStart = line[0]!;
        const lineEnd = line[line.length - 1]!;
        const preservesContinuity = (() => {
          if (!nextLine?.length) return true;
          const nextStart = nextLine[0]!;
          const nextEnd = nextLine[nextLine.length - 1]!;
          const nextDirectFromEnd = Math.hypot(lineEnd.x - nextStart.x, lineEnd.y - nextStart.y) <= kMaxOpenBridgeMm;
          if (!nextDirectFromEnd) return true;
          const nextReachFromStart =
            Math.hypot(lineStart.x - nextStart.x, lineStart.y - nextStart.y) <= kMaxOpenBridgeMm ||
            (!(allowance === 0 && nextIsLastRow) && Math.hypot(lineStart.x - nextEnd.x, lineStart.y - nextEnd.y) <= kMaxOpenBridgeMm);
          return nextReachFromStart;
        })();
        if (preservesContinuity && trySameZBridge(last, [...line].reverse(), z, feed, undefined)) return;
      }
    }
    emit({
      pts: line.map(q => [q.x, q.y, z]),
      feeds: line.map((_, k) => (k === 0 ? s.plungeFeed : feed)),
      link: 'retract',
      ...(materialSide && { materialSide }),
    });
  };
  forEachRegion(rows, links, false, from, region => {
    let prevZ = topZ;
    for (const z of levels) {
      region.forEach(({ group, index }, i) => {
        const nextNode = region[i + 1];
        const nextLine = nextNode ? rows[nextNode.group]?.[nextNode.index] : undefined;
        run(rows[group]![index]!, z, s.feed, i === 0 ? prevZ : undefined, group === n, nextLine, nextNode?.group === n);
      });
      prevZ = z;
    }
    return last && { x: last[0], y: last[1] };
  });
  // Finish the walls at bounded axial depths, climb (`wallsOnRight` always keeps material on the right).
  if (allowance > 0) {
    openPocketFinishPasses({
      finishLines,
      free,
      clipArea,
      topZ,
      floorZ,
      stepdown,
      r,
      allowance,
      openingReserve,
      pathTol,
      s,
      localStock,
      getLast: () => last,
      emit,
    });
  }
  return passes;
}
