import { pointInPolygonD, PointInPolygonResult, type PathD, type PathsD } from 'clipper2-ts';
import { planAccuracy } from './accuracy';
import { clipLines, intersect, offset, pathLength, PRECISION, type Vec3 } from './geom';
import { dist2, depthLevels, finishRoles, offsetToleranceFor, stepdownFor, type Loop } from './passPlanning';
import { pocketCoverageScope, pocketRowsCoverFloor, type PocketCoverageScope } from './pocketCoverage';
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

/** Inside a region given as Clipper paths (outer loops + holes), by crossing parity. */
function insideRegion(p: { x: number; y: number }, region: PathsD) {
  let n = 0;
  for (const path of region) if (pointInPolygonD(p, path, PRECISION) === PointInPolygonResult.IsInside) n++;
  return n % 2 === 1;
}

/** `line` turned so that `walls` (a region it runs along the boundary of) is on its right: climb with an M3 spindle. */
function wallsOnRight(line: PathD, walls: PathsD): PathD {
  let best = 1;
  for (let i = 2; i < line.length; i++) if (dist2(line[i - 1]!, line[i]!) > dist2(line[best - 1]!, line[best]!)) best = i;
  const a = line[best - 1]!,
    b = line[best]!;
  const len = Math.sqrt(dist2(a, b)) || 1;
  // A point just to the right of the longest segment.
  const probe = { x: (a.x + b.x) / 2 + ((b.y - a.y) / len) * 0.01, y: (a.y + b.y) / 2 - ((b.x - a.x) / len) * 0.01 };
  return insideRegion(probe, walls) ? line : [...line].reverse();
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
    const out = joinAtSeams(
      clipLines(
        around.map(l => [...l, l[0]!]),
        clipArea
      ),
      around.map(l => l[0]!)
    )
      .filter(l => l.length > 1 && pathLength(l, false) > 0.5)
      .map(l => wallsOnRight(l, around));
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
  const links = regionLinks(rows, tool.diameter + stepover, false);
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
  // Finish the walls at bounded axial depths, climb.
  if (allowance > 0)
    for (const z of depthLevels(topZ, floorZ, s.pocketFinishStepdown ?? stepdown))
      for (const line of along(r)) {
        run(line, z, s.finishFeed ?? s.feed * s.pocketFinishFeedFactor, undefined, true);
        passes[passes.length - 1] = finishRoles(passes[passes.length - 1]!);
      }
  return passes;
}
