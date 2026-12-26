import { areaD, pointInPolygonD, PointInPolygonResult, type PathD, type PathsD } from 'clipper2-ts';
import { geometryTolerances, planAccuracy } from './accuracy';
import {
  buildRegionBoxes,
  clipLines,
  insideRegionBoxes,
  intersect,
  offset,
  pathLength,
  segmentInsideBoxes,
  type RegionBox,
  type Vec3,
} from './geom';
import type { MotionRole } from './motion';
import { dist2, depthLevels, finishRoles, offsetToleranceFor, stepdownFor, type Loop } from './passPlanning';
import { pocketCoverageScope, pocketRowsCoverFloor, type PocketCoverageScope } from './pocketCoverage';
import { nextPocketFloorSpacing } from './pocketFloorRefinement';
import { forEachRegion, regionLinks } from './pocketRegionOrder';
import { conservativePocketRingSpacing, pocketEndpointDeviation, pocketRingSpacing } from './pocketSpacing';
import { buildProfileLeadPass, buildProfileLeads, type ProfileLeadGeometry, type Pt2 } from './profileLeads';
import { StockModel } from './stock';
import type { CamSettings, Pass, Tool } from './toolpathTypes';
import { CamInputError } from './validation';

/** Default radial wall allowance for pockets open to the edge. */
export const kOpenWallAllowance = 0.2;

const kMaxOpenBridgeMm = 10;
const kMaxBridgeSubsteps = 16;
const kMaxFinishClearLinkMm = 85;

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

/** True when all interior samples along `a -> b` stay inside `boxes` (endpoint `b` may lie on the boundary). */
function segmentInsideRegion(a: Pt2, b: Pt2, boxes: readonly RegionBox[], includeEnd = true): boolean {
  if (!segmentInsideBoxes(a, b, boxes, { includeStart: true, includeEnd })) return false;
  if (!includeEnd) {
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const n = Math.max(2, Math.ceil(len / 0.5));
    if (n > 1) {
      const t = 1 - 0.02 / Math.max(0.1, len);
      if (t > 0 && t < 1 && !insideRegionBoxes({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) }, boxes)) return false;
    }
  }
  return true;
}

/** Find a cleared point near `p` inside `clearedCentersBoxes` with a safe lead chord inside `clipBoxes`. */
function findClearedEndpoint(
  p: Pt2,
  clearedCentersBoxes: readonly RegionBox[],
  clipBoxes: readonly RegionBox[],
  localStock: StockModel,
  r: number,
  zProbe: number | undefined,
  maxSearchDist: number
): Pt2 | undefined {
  if (
    insideRegionBoxes(p, clearedCentersBoxes) &&
    (zProbe === undefined || localStock.certifyLink([p.x, p.y, zProbe], [p.x, p.y, zProbe], r).clear)
  )
    return p;
  let bestD2 = Infinity;
  let bestQ: Pt2 | undefined;
  for (const { path: loop } of clearedCentersBoxes) {
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!;
      const b = loop[(i + 1) % loop.length]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
      const q = t === 0 ? a : t === 1 ? b : { x: a.x + t * dx, y: a.y + t * dy };
      const d2 = dist2(p, q);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestQ = q;
      }
    }
  }
  if (!bestQ || bestD2 > maxSearchDist * maxSearchDist) return undefined;
  const d = Math.sqrt(bestD2);
  if (d <= 1e-9) return undefined;
  const ux = (bestQ.x - p.x) / d;
  const uy = (bestQ.y - p.y) / d;
  // Keep lead segments >= 0.15 mm where possible to avoid tiny cutting line blocks, and nudge slightly inside `clearedCenters`.
  const step = Math.max(d + 0.02, 0.15);
  const nudged = { x: p.x + ux * step, y: p.y + uy * step };
  let cand = insideRegionBoxes(nudged, clearedCentersBoxes) ? nudged : bestQ;
  if (Math.hypot(cand.x - p.x, cand.y - p.y) < 0.11) return undefined;
  if (!segmentInsideRegion(cand, p, clipBoxes, false)) return undefined;
  if (zProbe !== undefined && !localStock.certifyLink([cand.x, cand.y, zProbe], [cand.x, cand.y, zProbe], r).clear) {
    const deeper = { x: p.x + ux * (d + 0.05), y: p.y + uy * (d + 0.05) };
    if (
      !insideRegionBoxes(deeper, clearedCentersBoxes) ||
      !segmentInsideRegion(deeper, p, clipBoxes, false) ||
      !localStock.certifyLink([deeper.x, deeper.y, zProbe], [deeper.x, deeper.y, zProbe], r).clear
    )
      return undefined;
    cand = deeper;
  }
  return cand;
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

/** Distance from p to the nearest edge of `paths` (closed loops). */
function distToEdges(p: { x: number; y: number }, paths: PathsD): number {
  let best = Infinity;
  for (const loop of paths)
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!,
        b = loop[(i + 1) % loop.length]!;
      const dx = b.x - a.x,
        dy = b.y - a.y;
      const l2 = dx * dx + dy * dy;
      const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
      best = Math.min(best, (a.x + t * dx - p.x) ** 2 + (a.y + t * dy - p.y) ** 2);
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
    forward = true;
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
    }
  }
  // Down: back to the start of the line along it, then the whole line at depth.
  const at = pts[pts.length - 1]!;
  const back = leg.filter((_, i) => i > 0 && !(forward === false && i === leg.length - 1));
  const k = back.findIndex(q => Math.abs(q.x - at[0]) < 1e-9 && Math.abs(q.y - at[1]) < 1e-9);
  for (const q of [...(k >= 0 ? back.slice(0, k) : back)].reverse()) {
    pts.push([q.x, q.y, zTo]);
    feeds.push(s.feed);
  }
  for (const q of line) {
    pts.push([q.x, q.y, zTo]);
    feeds.push(s.feed);
  }
  return { pts, feeds, link: 'retract' };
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
  let far = 0;
  for (const loop of physicalFree.length ? physicalFree : free)
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!,
        b = loop[(i + 1) % loop.length]!;
      const steps = Math.max(1, Math.ceil(Math.sqrt(dist2(a, b))));
      for (let k = 0; k < steps; k++)
        far = Math.max(far, distToEdges({ x: a.x + ((b.x - a.x) * k) / steps, y: a.y + ((b.y - a.y) * k) / steps }, walls));
    }
  // Only the walls within reach matter: offsetting the whole part for every pass is what's slow.
  const xs = comp.flat().map(q => q.x),
    ys = comp.flat().map(q => q.y);
  const reach = (m: number) => {
    const [x0, y0, x1, y1] = [Math.min(...xs) - m, Math.min(...ys) - m, Math.max(...xs) + m, Math.max(...ys) + m];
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
  const useful = (d: number) =>
    physicalFree.length ? clipLines(along(d), entrySolid).some(line => pathLength(line, false) > 0.001) : along(d).length > 0;
  // Rough rows retain the requested wall allowance even after the centerline/offset uncertainty.
  // The separate wall-finishing row still runs at the nominal cutter radius.
  const roughReserve = allowance > 0 ? openingReserve : 0;
  const near = r + allowance + roughReserve;
  if (!along(near).length) return [];
  // A thin exterior margin preserves the ramp in waste without adding a whole row at the extended clip boundary.
  let lo = Math.max(near, physicalFree.length ? far + openingReserve / 2 : far - 0.01);
  for (let i = 0; i < 200 && useful(lo + 0.5 * stepover); i++) {
    lo += 0.5 * stepover;
    if (lo + r + 2 > far + r + 2) {
      far = lo;
      localWalls = reach(far + r + 2);
      cache.clear();
    }
  }
  while (lo > near && !useful(lo)) lo = Math.max(near, lo - 0.05);
  // Every row hop must fit the selected stepover with both endpoint deviations reserved.
  const span = lo - near;
  const n = Math.max(0, Math.ceil(span / stepover - 1e-9));
  if (coverageAttempt && n > 10_000)
    throw new CamInputError([{ field: 'stepoverFactor', message: 'would require more than 10000 pocket coverage rows' }]);
  const rows = Array.from({ length: n + 1 }, (_, k) => along(n ? lo - (k * (lo - near)) / n : near));
  const conservative = conservativePocketRingSpacing(s, tool.diameter);
  const floorLines = [...rows.flat(), ...(allowance > 0 ? along(r) : [])];
  const scope = coverageScope ?? pocketCoverageScope(comp, tool.diameter, s, solid);
  // Parallel spacing alone misses diagonal gaps. Rebuild only this component until its actual clipped rows prove coverage.
  if (!pocketRowsCoverFloor(comp, floorLines, tool.diameter, s, solid, scope))
    return openPocketPasses(
      comp,
      walls,
      solid,
      topZ,
      floorZ,
      tool,
      s,
      from,
      nextPocketFloorSpacing(stepover, conservative, coverageAttempt),
      coverageAttempt + 1,
      scope
    );
  // Where the rows split (the arms of an edge groove), each arm is cut through all its depths before the next.
  const links = regionLinks(rows, 1.5 * stepover, false);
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
  const run = (line: PathD, z: number, feed: number, rampFrom?: number, isFinish = false, isLastRow = false) => {
    const materialSide: Pass['materialSide'] =
      isFinish || (allowance === 0 && isLastRow) ? (reversedRows.has(line) ? 'left' : 'right') : undefined;
    if (isFinish) {
      emit({
        pts: line.map(q => [q.x, q.y, z]),
        feeds: line.map((_, k) => (k === 0 ? s.plungeFeed : feed)),
        link: 'retract',
        ...(materialSide && { materialSide }),
      });
      return;
    }
    if (rampFrom !== undefined) {
      const pass = rampAlong(line, rampFrom, z, s);
      if (materialSide) pass.materialSide = materialSide;
      const p0 = pass.pts[0]!;
      if (last && last[2] === rampFrom) {
        const hop = Math.hypot(last[0] - p0[0], last[1] - p0[1]);
        if (hop <= 1e-9) {
          pass.pts[0] = [...last];
          pass.link = 'direct';
          pass.feeds[0] = s.transitionFeed ?? s.feed;
          pass.roles = ['link'];
        } else if (hop <= kMaxOpenBridgeMm && localStock.certifyLink(last, p0, r).clear) {
          pass.link = 'direct';
          pass.feeds[0] = s.transitionFeed ?? s.feed;
          pass.roles = ['link'];
        }
      }
      emit(pass);
      return;
    }
    const dest: Vec3 = [line[0]!.x, line[0]!.y, z];
    const hop = last ? Math.hypot(last[0] - dest[0], last[1] - dest[1]) : Infinity;
    if (last && last[2] === z) {
      if (hop <= 1e-9) {
        const pts: Vec3[] = [[...last], ...line.slice(1).map(q => [q.x, q.y, z] as Vec3)];
        emit({ pts, feeds: pts.map(() => feed), link: 'direct', ...(materialSide && { materialSide }) });
        return;
      }
      if (hop <= kMaxOpenBridgeMm) {
        const maxStepover = s.stepoverFactor * tool.diameter;
        if (hop + 2 * pocketEndpointDeviation(s) <= maxStepover) {
          const cert = certifyRough(last, dest, r);
          if (cert.allowed && cert.feed > 0) {
            emit({
              pts: line.map(q => [q.x, q.y, z]),
              feeds: [cert.feed, ...line.slice(1).map(() => feed)],
              roles: ['link', ...line.slice(1).map(() => 'cut' as const)],
              link: 'direct',
              ...(materialSide && { materialSide }),
            });
            return;
          }
        } else {
          const stepCap = maxStepover - 2 * endTol - 1e-3;
          if (stepCap > 0) {
            const m = Math.ceil((hop + 2 * pocketEndpointDeviation(s)) / stepCap);
            if (m <= kMaxBridgeSubsteps) {
              const cp = localStock.checkpoint();
              let prev: Vec3 = last;
              const qPts: Vec3[] = [];
              const certs: ReturnType<typeof certifyRough>[] = [];
              let allOk = true;
              for (let k = 1; k <= m; k++) {
                const q: Vec3 = k === m ? dest : [last[0] + (k / m) * (dest[0] - last[0]), last[1] + (k / m) * (dest[1] - last[1]), z];
                const cert = certifyRough(prev, q, r);
                if (!cert.allowed || cert.feed <= 0) {
                  allOk = false;
                  break;
                }
                localStock.recordPath([prev, q], r);
                qPts.push(q);
                certs.push(cert);
                prev = q;
              }
              localStock.rollback(cp);
              if (allOk) {
                for (let k = 0; k < m - 1; k++) {
                  emit({
                    pts: [qPts[k]!],
                    feeds: [certs[k]!.feed],
                    roles: ['link'],
                    link: 'direct',
                    ...(materialSide && { materialSide }),
                  });
                }
                emit({
                  pts: line.map(q => [q.x, q.y, z]),
                  feeds: [certs[m - 1]!.feed, ...line.slice(1).map(() => feed)],
                  roles: ['link', ...line.slice(1).map(() => 'cut' as const)],
                  link: 'direct',
                  ...(materialSide && { materialSide }),
                });
                return;
              }
            }
          }
        }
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
      region.forEach(({ group, index }, i) => run(rows[group]![index]!, z, s.feed, i === 0 ? prevZ : undefined, false, group === n));
      prevZ = z;
    }
    return last && { x: last[0], y: last[1] };
  });
  // Finish the walls at bounded axial depths, climb (`wallsOnRight` always keeps material on the right).
  if (allowance > 0) {
    const finishLines = along(r);
    const finishLevels = depthLevels(topZ, floorZ, s.pocketFinishStepdown ?? stepdown);
    if (finishLines.length && finishLevels.length) {
      const ffeed = s.finishFeed ?? s.feed * s.pocketFinishFeedFactor;
      const offsetTol = offsetToleranceFor(s);
      const leadTol = geometryTolerances(s.geometryTolerance, s.sourceTolerance).lead;
      const leadInFeed = s.leadFeed ?? s.feed;
      const leadOutFeed = s.leadOutFeed ?? leadInFeed;
      const transitionFeed = s.transitionFeed ?? s.feed;
      const zProbe = floorZ + 2 * localStock.verticalTolerance + 1e-3;
      const hasClearedDepth = zProbe <= topZ;
      const roughCleared = hasClearedDepth ? localStock.clearedAt(floorZ + localStock.verticalTolerance) : [];
      const clearedCenters = roughCleared.length
        ? (() => {
            const safe = offsetPaths(roughCleared, -(r + pathTol + localStock.tolerance + 0.15));
            return safe.length ? safe : offsetPaths(roughCleared, -(r + pathTol + localStock.tolerance + 0.05));
          })()
        : [];

      const freeBoxes = buildRegionBoxes(free);
      const clearedCentersBoxes = clearedCenters.length ? buildRegionBoxes(clearedCenters) : [];
      const clipBoxes = clearedCenters.length ? buildRegionBoxes(clipArea) : [];

      interface ClosedFinishFeature {
        kind: 'closed';
        line: PathD;
        leadGeom?: ProfileLeadGeometry;
      }
      interface OpenFinishFeature {
        kind: 'open';
        line: PathD;
        entryClear?: Pt2;
        exitClear?: Pt2;
      }

      const closedFeatures: ClosedFinishFeature[] = [];
      const openFeatures: OpenFinishFeature[] = [];

      for (const line of finishLines) {
        const isClosed = line.length >= 3 && dist2(line[0]!, line[line.length - 1]!) < 1e-6;
        if (isClosed) {
          const ring = line.slice(0, -1);
          let leadGeom =
            ring.length >= 3 && Math.abs(areaD(ring)) > 1e-6
              ? buildProfileLeads({
                  loop: ring,
                  toolRadius: r,
                  offsetTolerance: offsetTol,
                  pathTolerance: pathTol,
                  leadTolerance: leadTol,
                  clearedInterior: free,
                  inside: areaD(ring) > 0,
                })
              : undefined;
          if (leadGeom && hasClearedDepth) {
            const startClear = localStock.certifyLink(
              [leadGeom.leadStart.x, leadGeom.leadStart.y, zProbe],
              [leadGeom.leadStart.x, leadGeom.leadStart.y, zProbe],
              r
            ).clear;
            const endClear = localStock.certifyLink(
              [leadGeom.leadEnd.x, leadGeom.leadEnd.y, zProbe],
              [leadGeom.leadEnd.x, leadGeom.leadEnd.y, zProbe],
              r
            ).clear;
            if (!startClear || !endClear) {
              // When allowance > r, try extending leadStart/leadEnd along the inward normal into rough-cleared stock.
              const mx = (leadGeom.leadStart.x + leadGeom.leadEnd.x) / 2 - leadGeom.entryPoint.x;
              const my = (leadGeom.leadStart.y + leadGeom.leadEnd.y) / 2 - leadGeom.entryPoint.y;
              const ml = Math.hypot(mx, my);
              let extended: ProfileLeadGeometry | undefined;
              if (ml > 1e-9 && allowance > r) {
                const nx = mx / ml;
                const ny = my / ml;
                for (const extra of [
                  allowance - r + openingReserve + pathTol + offsetTol,
                  allowance - r + openingReserve + 2 * pathTol + offsetTol + 0.1,
                ]) {
                  const ns = { x: leadGeom.leadStart.x + extra * nx, y: leadGeom.leadStart.y + extra * ny };
                  const ne = { x: leadGeom.leadEnd.x + extra * nx, y: leadGeom.leadEnd.y + extra * ny };
                  if (
                    segmentInsideRegion(ns, leadGeom.leadStart, freeBoxes) &&
                    segmentInsideRegion(leadGeom.leadEnd, ne, freeBoxes) &&
                    localStock.certifyLink([ns.x, ns.y, zProbe], [ns.x, ns.y, zProbe], r).clear &&
                    localStock.certifyLink([ne.x, ne.y, zProbe], [ne.x, ne.y, zProbe], r).clear
                  ) {
                    extended = {
                      ...leadGeom,
                      leadStart: ns,
                      leadEnd: ne,
                      leadIn: [ns, ...leadGeom.leadIn],
                      leadOut: [...leadGeom.leadOut, ne],
                    };
                    break;
                  }
                }
              }
              leadGeom = extended;
            }
          }
          closedFeatures.push({ kind: 'closed', line, leadGeom });
        } else {
          const searchDist = Math.max(2 * r, r + allowance + 1);
          const entryClear = clearedCentersBoxes.length
            ? findClearedEndpoint(line[0]!, clearedCentersBoxes, clipBoxes, localStock, r, hasClearedDepth ? zProbe : undefined, searchDist)
            : undefined;
          const exitClear = clearedCentersBoxes.length
            ? findClearedEndpoint(
                line[line.length - 1]!,
                clearedCentersBoxes,
                clipBoxes,
                localStock,
                r,
                hasClearedDepth ? zProbe : undefined,
                searchDist
              )
            : undefined;
          openFeatures.push({ kind: 'open', line, entryClear, exitClear });
        }
      }

      const canDirectHorizontal = (from: Vec3 | undefined, destXY: Pt2, z: number, maxDist = kMaxFinishClearLinkMm): boolean => {
        if (!from || from[2] < z - 1e-9) return false;
        const d = Math.hypot(from[0] - destXY.x, from[1] - destXY.y);
        if (d <= 1e-9) return true;
        if (d > maxDist || from[2] <= floorZ + 2 * localStock.verticalTolerance + 1e-6) return false;
        return localStock.certifyLink(from, [destXY.x, destXY.y, from[2]], r).clear;
      };

      // Cut closed finish features (e.g. islands) feature-by-feature across depths using tangent leads.
      const remainingClosed = [...closedFeatures];
      while (remainingClosed.length) {
        let bestIdx = 0;
        let bestD2 = Infinity;
        for (let i = 0; i < remainingClosed.length; i++) {
          const feat = remainingClosed[i]!;
          const target = feat.leadGeom ? feat.leadGeom.leadStart : feat.line[0]!;
          const d2 = last ? dist2({ x: last[0], y: last[1] }, target) : 0;
          if (d2 < bestD2) {
            bestD2 = d2;
            bestIdx = i;
          }
        }
        const feat = remainingClosed.splice(bestIdx, 1)[0]!;
        for (const z of finishLevels) {
          if (feat.leadGeom) {
            const direct = canDirectHorizontal(last, feat.leadGeom.leadStart, z, Infinity);
            let pass = buildProfileLeadPass(feat.leadGeom, {
              z,
              ...(direct ? { prevZ: last![2] } : {}),
              feed: ffeed,
              phase: 'finish',
              settings: s,
              link: direct ? 'direct' : 'retract',
            });
            if (direct && Math.abs(last![2] - z) <= 1e-9 && pass.pts.length > 1) {
              pass = {
                ...pass,
                pts: [pass.pts[0]!, ...pass.pts.slice(2)],
                feeds: [pass.feeds[0]!, ...pass.feeds.slice(2)],
                roles: pass.roles ? [pass.roles[0]!, ...pass.roles.slice(2)] : undefined,
              };
            }
            const finished = finishRoles(pass);
            emit({ ...finished, materialSide: 'right' });
          } else {
            // Narrow-channel fallback: step down vertically at sameXY if already at loop start, otherwise retract safely.
            const p0 = feat.line[0]!;
            const sameXY = !!last && last[2] > z + 1e-9 && Math.hypot(last[0] - p0.x, last[1] - p0.y) <= 1e-9;
            if (sameXY) {
              const pts: Vec3[] = [[...last!], [last![0], last![1], z], ...feat.line.slice(1).map(q => [q.x, q.y, z] as Vec3)];
              const feeds = [transitionFeed, s.plungeFeed, ...feat.line.slice(1).map(() => ffeed)];
              const roles: MotionRole[] = ['link', 'plunge', ...feat.line.slice(1).map(() => 'finish' as const)];
              emit({ pts, feeds, roles, phase: 'finish', link: 'direct', materialSide: 'right' });
            } else {
              const pass: Pass = {
                pts: feat.line.map(q => [q.x, q.y, z]),
                feeds: feat.line.map((_, k) => (k === 0 ? s.plungeFeed : ffeed)),
                link: 'retract',
                materialSide: 'right',
              };
              emit({ ...finishRoles(pass), materialSide: 'right' });
            }
          }
        }
      }

      // Cut open wall finish segments depth-by-depth, chaining cleared horizontal links at z_prev > floorZ.
      const hasNextDirectTarget = (exitClear: Pt2, z: number, remainingAtZ: OpenFinishFeature[], nextZ: number | undefined): boolean => {
        if (z <= floorZ + 2 * localStock.verticalTolerance + 1e-6) return false;
        const candidates = remainingAtZ.length ? remainingAtZ : nextZ !== undefined ? openFeatures : [];
        for (const cand of candidates) {
          if (!cand.entryClear) continue;
          const d = Math.hypot(exitClear.x - cand.entryClear.x, exitClear.y - cand.entryClear.y);
          if (
            d <= kMaxFinishClearLinkMm &&
            localStock.certifyLink([exitClear.x, exitClear.y, z], [cand.entryClear.x, cand.entryClear.y, z], r).clear
          )
            return true;
        }
        return false;
      };

      for (let zi = 0; zi < finishLevels.length; zi++) {
        const z = finishLevels[zi]!;
        const nextZ = finishLevels[zi + 1];
        const remaining = [...openFeatures];
        while (remaining.length) {
          let bestIdx = 0;
          let bestDirect = false;
          let bestHead = false;
          let bestD2 = Infinity;
          const hasPredecessor = (cand: OpenFinishFeature) =>
            !!cand.entryClear &&
            remaining.some(
              other =>
                other !== cand &&
                !!other.exitClear &&
                Math.hypot(other.exitClear.x - cand.entryClear!.x, other.exitClear.y - cand.entryClear!.y) <= kMaxFinishClearLinkMm &&
                localStock.certifyLink([other.exitClear.x, other.exitClear.y, zProbe], [cand.entryClear!.x, cand.entryClear!.y, zProbe], r)
                  .clear
            );
          const hasAnyDirectOrChain =
            remaining.some(cand => !!cand.entryClear && canDirectHorizontal(last, cand.entryClear, z)) ||
            (hasClearedDepth &&
              remaining.length > 1 &&
              remaining.some(
                a =>
                  !!a.exitClear &&
                  remaining.some(
                    b =>
                      b !== a &&
                      !!b.entryClear &&
                      Math.hypot(a.exitClear!.x - b.entryClear.x, a.exitClear!.y - b.entryClear.y) <= kMaxFinishClearLinkMm &&
                      localStock.certifyLink([a.exitClear!.x, a.exitClear!.y, zProbe], [b.entryClear.x, b.entryClear.y, zProbe], r).clear
                  )
              ));
          if (hasAnyDirectOrChain) {
            const canChain = hasClearedDepth && remaining.length > 1;
            for (let i = 0; i < remaining.length; i++) {
              const cand = remaining[i]!;
              const direct = !!cand.entryClear && canDirectHorizontal(last, cand.entryClear, z);
              const head = !direct && canChain ? !hasPredecessor(cand) : false;
              const target = direct ? cand.entryClear! : cand.line[0]!;
              const d2 = last ? dist2({ x: last[0], y: last[1] }, target) : 0;
              if (
                (direct && !bestDirect) ||
                (direct === bestDirect && head && !bestHead) ||
                (direct === bestDirect && head === bestHead && d2 < bestD2)
              ) {
                bestIdx = i;
                bestDirect = direct;
                bestHead = head;
                bestD2 = d2;
              }
            }
          }
          const feat = remaining.splice(bestIdx, 1)[0]!;
          const pts: Vec3[] = [];
          const feeds: number[] = [];
          const roles: MotionRole[] = [];
          let link: 'direct' | 'retract' = 'retract';

          if (bestDirect && feat.entryClear && last) {
            link = 'direct';
            if (Math.abs(last[2] - z) <= 1e-9) {
              pts.push([feat.entryClear.x, feat.entryClear.y, z]);
              feeds.push(transitionFeed);
              roles.push('link');
            } else {
              pts.push([feat.entryClear.x, feat.entryClear.y, last[2]], [feat.entryClear.x, feat.entryClear.y, z]);
              feeds.push(transitionFeed, s.plungeFeed);
              roles.push('link', 'plunge');
            }
            pts.push([feat.line[0]!.x, feat.line[0]!.y, z]);
            feeds.push(leadInFeed);
            roles.push('lead-in');
          } else {
            pts.push([feat.line[0]!.x, feat.line[0]!.y, z]);
            feeds.push(s.plungeFeed);
            roles.push('approach');
          }

          for (const q of feat.line.slice(1)) {
            pts.push([q.x, q.y, z]);
            feeds.push(ffeed);
            roles.push('finish');
          }

          if (feat.exitClear && hasNextDirectTarget(feat.exitClear, z, remaining, nextZ)) {
            pts.push([feat.exitClear.x, feat.exitClear.y, z]);
            feeds.push(leadOutFeed);
            roles.push('lead-out');
          }

          emit({
            pts,
            feeds,
            roles,
            phase: 'finish',
            link,
            materialSide: 'right',
          });
        }
      }
    }
  }
  return passes;
}
