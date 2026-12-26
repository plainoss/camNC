import { pointInPolygonD, PointInPolygonResult, type PathD, type PathsD } from 'clipper2-ts';
import { CamInputError, validateCamSettings, validateDepthRange, validatePaths, validateTool } from './validation';
import { difference, offset, pathLength, PRECISION, type Vec3 } from './geom';
import type { MotionRole } from './motion';
import { geometryTolerances, planAccuracy } from './accuracy';
import { buildLoopBoxes, capsuleInsideRegion } from './stockGeometry';
import type { LoopBox } from './stockTypes';
import { conservativePocketRingSpacing, pocketEndpointDeviation, pocketRingSpacing } from './pocketSpacing';
import { createPocketRings } from './pocketRings';
import { forEachRegion, regionLinks } from './pocketRegionOrder';
import { pocketCoverageRadius, pocketCoverageScope, pocketRingsCoverFloor } from './pocketCoverage';
import { nextPocketFloorSpacing } from './pocketFloorRefinement';
import { kOpenWallAllowance, openPocketPasses, rampOnWasteEdge, rotateToWaste } from './openPocket';
import type { CamSettings, Operation, Pass, Tool } from './toolpathTypes';
import {
  type Loop,
  offsetToleranceFor,
  dist2,
  rotateToNearest,
  rotateLoopBack,
  extendPassAlongLoopTo,
  closeLoop,
  rampLoop,
  components,
  stepdownFor,
  depthLevels,
  cuttingWith,
  scheduledPass,
  finishRoles,
} from './passPlanning';

interface RegionBox {
  path: PathD;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function buildRegionBoxes(region: PathsD): RegionBox[] {
  const boxes: RegionBox[] = new Array(region.length);
  for (let i = 0; i < region.length; i++) {
    const path = region[i]!;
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
    boxes[i] = { path, x0, y0, x1, y1 };
  }
  return boxes;
}

function insideRegionBoxes(p: { x: number; y: number }, boxes: RegionBox[]) {
  let n = 0;
  const x = p.x,
    y = p.y;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) continue;
    if (pointInPolygonD(p, b.path, PRECISION) === PointInPolygonResult.IsInside) n++;
  }
  return n % 2 === 1;
}

function segmentInside(a: { x: number; y: number }, b: { x: number; y: number }, boxes: RegionBox[]) {
  const n = Math.max(2, Math.ceil(Math.sqrt(dist2(a, b)) / 0.5));
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    if (!insideRegionBoxes({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) }, boxes)) return false;
  }
  return true;
}

function closestPointOnLoop(loop: Loop, p: { x: number; y: number }): { x: number; y: number; d2: number } {
  let bq = loop[0]!;
  let bd = Infinity;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!;
    const b = loop[(i + 1) % loop.length]!;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
    const q = t === 0 ? a : t === 1 ? b : { x: a.x + t * dx, y: a.y + t * dy };
    const d = dist2(p, q);
    if (d < bd) {
      bd = d;
      bq = q;
    }
  }
  return { x: bq.x, y: bq.y, d2: bd };
}

function loopBounds(loop: Loop) {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (let i = 0; i < loop.length; i++) {
    const p = loop[i]!;
    if (p.x < x0) x0 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.x > x1) x1 = p.x;
    if (p.y > y1) y1 = p.y;
  }
  return { x0, y0, x1, y1 };
}

function closestDirectLinkPair(
  loopA: Loop,
  loopB: Loop,
  preferNear: { x: number; y: number },
  maxHop: number,
  directLinkable: (fromPt: { x: number; y: number }, toPt: { x: number; y: number }) => boolean
): { q: { x: number; y: number }; targetPt: { x: number; y: number } } | undefined {
  const ba = loopBounds(loopA);
  const bb = loopBounds(loopB);
  const pad = maxHop + 1e-6;
  if (ba.x1 + pad < bb.x0 || bb.x1 + pad < ba.x0 || ba.y1 + pad < bb.y0 || bb.y1 + pad < ba.y0) return undefined;
  const maxD2 = (maxHop + 1e-9) ** 2;
  const candidates: { q: { x: number; y: number }; targetPt: { x: number; y: number }; d: number; pref2: number }[] = [];
  for (let i = 0; i < loopA.length; i++) {
    const v = loopA[i]!;
    if (v.x < bb.x0 - pad || v.x > bb.x1 + pad || v.y < bb.y0 - pad || v.y > bb.y1 + pad) continue;
    const t = closestPointOnLoop(loopB, v);
    if (t.d2 <= maxD2) candidates.push({ q: v, targetPt: { x: t.x, y: t.y }, d: Math.sqrt(t.d2), pref2: dist2(v, preferNear) });
  }
  for (let i = 0; i < loopB.length; i++) {
    const w = loopB[i]!;
    if (w.x < ba.x0 - pad || w.x > ba.x1 + pad || w.y < ba.y0 - pad || w.y > ba.y1 + pad) continue;
    const q = closestPointOnLoop(loopA, w);
    if (q.d2 <= maxD2) candidates.push({ q: { x: q.x, y: q.y }, targetPt: w, d: Math.sqrt(q.d2), pref2: dist2(q, preferNear) });
  }
  candidates.sort((a, b) => (Math.abs(a.d - b.d) > 1e-6 ? a.d - b.d : a.pref2 - b.pref2));
  for (const c of candidates) {
    if (directLinkable(c.q, c.targetPt)) return { q: c.q, targetPt: c.targetPt };
  }
  return undefined;
}

/**
 * A wall pass with tangent quarter-arc lead-in and lead-out from the pocket interior: the bit never
 * moves into the wall, it joins and leaves it along its direction. Prefers the midpoint of a long straight
 * wall segment nearest to `from`; when no straight segment is long enough (e.g. dense curved polygons),
 * falls back to smoothly curving segments whose adjacent edges turn gently. Arc radius starts at r and
 * shrinks until both arcs and their chords stay inside `freeBoxes` (and within `reach` when provided).
 * Undefined if no arc fits (then the caller cuts the loop plainly).
 */
function wallPassWithLeads(
  loop: Loop,
  from: { x: number; y: number },
  z: number,
  feed: number,
  r: number,
  freeBoxes: RegionBox[],
  tolerance = 0.005,
  reach?: {
    maxHop: number;
    hopDev: number;
    fromLoop?: Loop;
    linkBoxes?: RegionBox[];
    allowLongLink?: boolean;
    clearanceRadius?: number;
    compBoxes?: LoopBox[];
  }
): Pass | undefined {
  const n = loop.length;
  if (n < 3) return undefined;
  const radii = [r, 0.75 * r, 0.5 * r, 0.25 * r];
  const minRho = radii[radii.length - 1]!;
  const mid = (sg: { a: { x: number; y: number }; b: { x: number; y: number } }) => ({
    x: (sg.a.x + sg.b.x) / 2,
    y: (sg.a.y + sg.b.y) / 2,
  });
  const trySegment = (
    seg: { i: number; a: { x: number; y: number }; b: { x: number; y: number }; len: number },
    enforceSegLen: boolean,
    enforceMaxHop: boolean
  ): Pass | undefined => {
    const P = mid(seg);
    const t = { x: (seg.b.x - seg.a.x) / seg.len, y: (seg.b.y - seg.a.y) / seg.len };
    let nrm = { x: -t.y, y: t.x };
    if (!insideRegionBoxes({ x: P.x + nrm.x * 0.05, y: P.y + nrm.y * 0.05 }, freeBoxes)) {
      nrm = { x: t.y, y: -t.x };
      if (!insideRegionBoxes({ x: P.x + nrm.x * 0.05, y: P.y + nrm.y * 0.05 }, freeBoxes)) return undefined;
    }
    // +1: the normal is t turned left, so both arcs turn left (CCW); -1 right.
    const sense = nrm.x === -t.y && nrm.y === t.x ? 1 : -1;
    for (const rho of radii) {
      if (enforceSegLen && rho > seg.len / 2) continue;
      const C = { x: P.x + nrm.x * rho, y: P.y + nrm.y * rho };
      // Points on the circle: C + rho * rotate(-t, angle).
      const at = (deg: number) => {
        const a = (sense * deg * Math.PI) / 180;
        const vx = -t.x,
          vy = -t.y;
        return { x: C.x + rho * (vx * Math.cos(a) - vy * Math.sin(a)), y: C.y + rho * (vx * Math.sin(a) + vy * Math.cos(a)) };
      };
      const steps = Math.max(6, Math.ceil(Math.PI / 2 / (2 * Math.acos(Math.max(-1, 1 - Math.min(tolerance, rho) / rho)))));
      const leadIn = Array.from({ length: steps }, (_, i) => at((90 * i) / steps));
      const leadOut = Array.from({ length: steps }, (_, i) => at(90 + (90 * (i + 1)) / steps));
      let fits = true;
      for (let i = 0; i < leadIn.length; i++) {
        if (!insideRegionBoxes(leadIn[i]!, freeBoxes) || (i > 0 && !segmentInside(leadIn[i - 1]!, leadIn[i]!, freeBoxes))) {
          fits = false;
          break;
        }
      }
      if (fits) {
        for (let i = 0; i < leadOut.length; i++) {
          if (!insideRegionBoxes(leadOut[i]!, freeBoxes) || (i > 0 && !segmentInside(leadOut[i - 1]!, leadOut[i]!, freeBoxes))) {
            fits = false;
            break;
          }
        }
      }
      if (!fits) continue;
      if (reach) {
        const leadStart = leadIn[0]!;
        const anchor = reach.fromLoop ? rotateToNearest(reach.fromLoop, leadStart)[0]! : from;
        const d = Math.hypot(anchor.x - leadStart.x, anchor.y - leadStart.y);
        if (d > 1e-9) {
          if (enforceMaxHop && d + reach.hopDev > reach.maxHop) continue;
          if (!segmentInside(anchor, leadStart, reach.linkBoxes ?? freeBoxes)) continue;
          if (
            reach.compBoxes &&
            reach.clearanceRadius !== undefined &&
            !capsuleInsideRegion(anchor, leadStart, reach.clearanceRadius, reach.compBoxes)
          )
            continue;
        }
      }
      const lap = [P, ...loop.slice(seg.i + 1), ...loop.slice(0, seg.i + 1), P];
      const pts: Vec3[] = [...leadIn, ...lap, ...leadOut].map(q => [q.x, q.y, z]);
      const roles: MotionRole[] = pts.map((_, i) =>
        i === 0 ? 'link' : i <= leadIn.length ? 'lead-in' : i < leadIn.length + lap.length ? 'cut' : 'lead-out'
      );
      return { pts, feeds: pts.map(() => feed), roles, link: 'direct' };
    }
    return undefined;
  };

  const segs = loop
    .map((a, i) => ({ i, a, b: loop[(i + 1) % n]!, len: Math.sqrt(dist2(a, loop[(i + 1) % n]!)) }))
    .filter(sg => sg.len > 0.2)
    .sort((p, q) => q.len - p.len);
  if (segs.length && segs[0]!.len / 2 >= minRho) {
    // Long straight segments (at least half as long as the longest) qualify; try nearest first.
    const long = segs.filter(sg => sg.len >= segs[0]!.len / 2).sort((p, q) => dist2(mid(p), from) - dist2(mid(q), from) || q.len - p.len);
    for (const seg of long) {
      const straight = trySegment(seg, true, true);
      if (straight) return straight;
    }
    if (reach && !reach.fromLoop && reach.allowLongLink) {
      for (const seg of long) {
        const straight = trySegment(seg, true, false);
        if (straight) return straight;
      }
    }
  }

  // Smooth-curve fallback when no straight segment fits: consider non-micro edges (len > 1e-3)
  // whose adjacent meaningful wall directions turn gently (dot > 0.85 across both endpoints).
  const edges = loop.map((a, i) => {
    const b = loop[(i + 1) % n]!;
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    return { i, a, b, len, tx: len > 0 ? dx / len : 0, ty: len > 0 ? dy / len : 0 };
  });
  const smooth = edges
    .filter(e => {
      if (e.len <= 1e-3) return false;
      let prev: (typeof edges)[number] | undefined;
      for (let step = 1; step < n; step++) {
        const cand = edges[(e.i - step + n) % n]!;
        if (cand.len > 1e-3) {
          prev = cand;
          break;
        }
      }
      let next: (typeof edges)[number] | undefined;
      for (let step = 1; step < n; step++) {
        const cand = edges[(e.i + step) % n]!;
        if (cand.len > 1e-3) {
          next = cand;
          break;
        }
      }
      if (!prev || !next || prev.i === e.i || next.i === e.i) return false;
      return prev.tx * e.tx + prev.ty * e.ty > 0.85 && e.tx * next.tx + e.ty * next.ty > 0.85;
    })
    .map(e => ({ ...e, d2: dist2(mid(e), from) }))
    .sort((p, q) => p.d2 - q.d2);
  if (!smooth.length) return undefined;
  const maxCenterDist2 = reach && !reach.fromLoop && !reach.allowLongLink ? (reach.maxHop + Math.SQRT2 * r) ** 2 : Infinity;
  for (const sg of smooth) {
    if (sg.d2 > maxCenterDist2) break;
    const pass = trySegment(sg, false, true);
    if (pass) return pass;
  }
  if (reach && !reach.fromLoop && reach.allowLongLink) {
    for (const sg of smooth) {
      const pass = trySegment(sg, false, false);
      if (pass) return pass;
    }
  }
  return undefined;
}

function withPocketTransitions(
  operation: Operation,
  region: PathsD,
  settings: CamSettings,
  wallAllowance = settings.pocketWallAllowance,
  retainedSolid?: PathsD
): Operation {
  const maximumStepover = settings.stepoverFactor * operation.tool.diameter;
  let last: Vec3 | undefined;
  const passes = operation.passes.map(pass => {
    const first = pass.pts[0];
    const candidate =
      first &&
      pass.link === 'direct' &&
      last &&
      last[2] === first[2] &&
      Math.hypot(last[0] - first[0], last[1] - first[1]) > 0 &&
      Math.hypot(last[0] - first[0], last[1] - first[1]) <= maximumStepover;
    const resolved = candidate ? { ...pass, cuttingTransition: { from: [...last!] as Vec3, to: [...first] as Vec3 } } : pass;
    last = pass.pts.at(-1);
    return resolved;
  });
  return {
    ...operation,
    plungeFeed: settings.plungeFeed,
    pocketTransition: {
      region: region.map(path => path.map(point => ({ ...point }))),
      maximumStepover,
      cutFeed: settings.feed,
      transitionFeed: settings.transitionFeed ?? settings.feed,
      wallAllowance,
      ...(retainedSolid ? { retainedSolid: retainedSolid.map(path => path.map(point => ({ ...point }))) } : {}),
    },
    passes,
  };
}

export function pocketOperation(
  name: string,
  region: PathsD,
  topZ: number,
  floorZ: number,
  tool: Tool,
  settings: CamSettings,
  solid?: PathsD
): Operation {
  validateCamSettings(settings);
  validateTool(tool);
  validatePaths(region, 'pocket');
  validateDepthRange(topZ, floorZ, stepdownFor(tool, settings));
  const s = cuttingWith(tool, settings);
  if (s.pocketFinishStepdown !== undefined) validateDepthRange(topZ, floorZ, s.pocketFinishStepdown);
  const offsetPaths = (paths: PathsD, delta: number) => offset(paths, delta, offsetToleranceFor(s));
  const acc = planAccuracy(s.geometryTolerance, s.sourceTolerance);
  const pathTol = acc.budget.fitting + acc.budget.outputRounding + acc.budget.controllerRounding;
  const endTol = acc.budget.outputRounding + acc.budget.controllerRounding;
  const roughReserve = 2 * offsetToleranceFor(s) + pathTol + Math.max(endTol, offsetToleranceFor(s)) + 0.002;
  const leadTolerance = geometryTolerances(s.geometryTolerance, s.sourceTolerance).lead;
  const r = tool.diameter / 2;
  // Leave room for both endpoint deviations while keeping the physical hop within the selected stepover.
  const stepover = pocketRingSpacing(s, tool.diameter);
  const stepdown = stepdownFor(tool, s);
  const passes: Pass[] = [];
  let roughWallAllowance = s.pocketWallAllowance;
  let pos = { x: 0, y: 0 };
  const comps = components(region);
  // The material the pocket's walls belong to, for pockets open to the edge.
  const walls = solid && difference(solid, region);
  const remaining = new Set(comps.map((_, i) => i));
  while (remaining.size) {
    // Nearest pocket next.
    let ci = -1,
      bd = Infinity;
    for (const i of remaining) {
      const outer = comps[i]![0]!;
      let d = Infinity;
      for (let k = 0; k < outer.length; k++) {
        const dk = dist2(outer[k]!, pos);
        if (dk < d) d = dk;
      }
      if (d < bd) {
        bd = d;
        ci = i;
      }
    }
    remaining.delete(ci);
    const comp = comps[ci]!;
    // With no walls, such as when a pocket covers the whole top, there's nothing to follow: clear it in rings below.
    if (solid && walls?.length && offsetPaths(comp, -r).some(l => rotateToWaste(l, solid))) {
      const open = openPocketPasses(comp, walls, solid, topZ, floorZ, tool, s, pos);
      if (open.length) {
        roughWallAllowance = Math.max(
          roughWallAllowance,
          s.pocketWallAllowance || (topZ - floorZ > 1 ? (s.openWallAllowance ?? kOpenWallAllowance) : 0)
        );
        passes.push(...open);
        const end = open[open.length - 1]!.pts.at(-1)!;
        pos = { x: end[0], y: end[1] };
        continue;
      }
    }
    const entry = (oriented: Loop, nearest: Loop, zFrom: number, zTo: number): Pass => {
      const waste = solid && rotateToWaste(oriented, solid);
      if (waste) return rampOnWasteEdge(waste, zFrom, zTo, s);
      // Straight down from where cutting starts at the start of the ring, then around it.
      if (s.pocketEntry === 'plunge') {
        const around = rampLoop(nearest, zTo, zTo, s, tool);
        const [x, y] = around.pts[0]!;
        return {
          ...around,
          pts: [[x, y, zFrom], ...around.pts],
          feeds: [s.plungeFeed, s.plungeFeed, ...around.feeds.slice(1)],
          entry: 'plunge',
        };
      }
      return rampLoop(nearest, zFrom, zTo, s, tool);
    };
    // Where the bit center may go (the wall ring is its boundary), and where roughing stops.
    const free = offsetPaths(comp, -r);
    const freeBoxes = buildRegionBoxes(free);
    const compBoxes = buildLoopBoxes(comp);
    // A pocket hardly wider than the bit has no room for the allowance: rough on the wall ring, or nothing would be cut.
    const allowance = offsetPaths(comp, -r - s.pocketWallAllowance).length ? s.pocketWallAllowance : 0;
    const roughRingPaths = allowance > 0 ? offsetPaths(comp, -(r + allowance + roughReserve)) : [];
    const roughAllowance = roughRingPaths.length ? allowance + roughReserve : allowance;
    const roughLinkInset = roughRingPaths.length ? allowance + pathTol + offsetToleranceFor(s) + 0.0005 : allowance;
    const roughBoxes = allowance > 0 ? buildRegionBoxes(offsetPaths(comp, -(r + roughLinkInset))) : freeBoxes;
    const roughFloorInset = roughRingPaths.length
      ? allowance + roughReserve + 2 * pathTol + 2 * offsetToleranceFor(s) + 0.002
      : allowance + 2 * pathTol + 2 * offsetToleranceFor(s) + 0.002;
    const roughFloorBoxes = allowance > 0 ? buildRegionBoxes(offsetPaths(comp, -(r + roughFloorInset))) : [];
    let ringSpacing = stepover;
    let rings = createPocketRings(comp, r, roughAllowance, s, ringSpacing);
    const conservative = conservativePocketRingSpacing(s, tool.diameter);
    const terminalRadius = pocketCoverageRadius(tool.diameter, s);
    if (terminalRadius <= 0)
      throw new CamInputError([{ field: 'geometryTolerance', message: 'leaves no certifiable pocket floor sweep for this cutter' }]);
    const scope = pocketCoverageScope(comp, tool.diameter, s, solid);
    const covered = () => pocketRingsCoverFloor(comp, allowance > 0 ? [...rings, free] : rings, tool.diameter, s, solid, scope);
    // Keep an already-proved layout. Otherwise an uncertainty-aware termination fills the last central strip before adding other rings.
    if (!covered()) {
      rings = createPocketRings(comp, r, roughAllowance, s, ringSpacing, terminalRadius);
      // Diagonal gaps depend on the component, islands and smoothing. Refine failed high stepovers instead of accepting gaps.
      for (let attempt = 0; !covered(); attempt++) {
        ringSpacing = nextPocketFloorSpacing(ringSpacing, conservative, attempt);
        rings = createPocketRings(comp, r, roughAllowance, s, ringSpacing, terminalRadius);
      }
    }
    // Closed pockets clear from the center out. Open to the edge: the outer ring first, entering from the waste,
    // then inwards, keeping the edge supported by waste during its cut.
    const open = !!solid && !!rings[0]?.some(l => rotateToWaste(l, solid));
    const order = rings.map((_, i) => i);
    if (!open) order.reverse();
    // Where the rings split (lobes past a narrow neck), each lobe is cut through all its depths before the next.
    const groups = order.map(ri => rings[ri]!);
    forEachRegion(groups, regionLinks(groups, tool.diameter + ringSpacing, true), true, pos, region => {
      const linkBoxes = allowance > 0 ? roughBoxes : freeBoxes;
      let prevZ = topZ;
      let last: Vec3 | undefined;
      for (const z of depthLevels(topZ, floorZ, stepdown)) {
        let queuedLead: Pass | undefined;
        for (let ni = 0; ni < region.length; ni++) {
          const { group, index } = region[ni]!;
          const ri = order[group]!;
          const precomputedLead = ri === 0 ? queuedLead : undefined;
          queuedLead = undefined;
          const raw = rings[ri]![index]!;
          // Clipper: outer loops CCW, holes CW -> material on the right = climb with an M3 spindle.
          const oriented = s.climb ? raw : [...raw].reverse();
          const maxHop = s.stepoverFactor * tool.diameter;
          const hopDev = 2 * pocketEndpointDeviation(s);
          // The wall ring of a closed pocket, reached from an inner ring: join and leave it on tangent arcs.
          if (!open && ri === 0 && allowance === 0 && last && last[2] === z) {
            const lead =
              precomputedLead ??
              wallPassWithLeads(oriented, { x: last[0], y: last[1] }, z, s.feed, r, freeBoxes, leadTolerance, {
                maxHop,
                hopDev,
                linkBoxes: freeBoxes,
                allowLongLink: false,
                clearanceRadius: r + pathTol,
                compBoxes,
              });
            if (
              lead &&
              segmentInside({ x: last[0], y: last[1] }, { x: lead.pts[0]![0], y: lead.pts[0]![1] }, freeBoxes) &&
              capsuleInsideRegion({ x: last[0], y: last[1] }, { x: lead.pts[0]![0], y: lead.pts[0]![1] }, r + pathTol, compBoxes)
            ) {
              const snapped =
                Math.hypot(last[0] - lead.pts[0]![0], last[1] - lead.pts[0]![1]) <= 1e-9
                  ? { ...lead, pts: [[...last] as Vec3, ...lead.pts.slice(1)] }
                  : lead;
              passes.push({ ...snapped, clearLink: true, materialSide: s.climb ? 'right' : 'left' });
              last = snapped.pts[snapped.pts.length - 1];
              continue;
            }
          }
          let nearest = rotateToNearest(oriented, last ? { x: last[0], y: last[1] } : pos);
          const directLinkable = (fromPt: { x: number; y: number }, toPt: { x: number; y: number }) => {
            const d = Math.hypot(fromPt.x - toPt.x, fromPt.y - toPt.y);
            if (d <= 1e-9) return true;
            if (d + hopDev > maxHop || !segmentInside(fromPt, toPt, linkBoxes)) return false;
            return open ? true : capsuleInsideRegion(fromPt, toPt, r + pathTol + allowance, compBoxes);
          };
          const near = !!last && last[2] === z && directLinkable({ x: last[0], y: last[1] }, nearest[0]!);
          let extendTarget: { x: number; y: number } | undefined;
          let extendToTarget: { x: number; y: number } | undefined;
          let nextLead: Pass | undefined;
          let nextOrientedForExtend: Loop | undefined;
          if (!open && ni + 1 < region.length) {
            const nextNode = region[ni + 1]!;
            const nextRi = order[nextNode.group]!;
            const nextRaw = rings[nextRi]![nextNode.index]!;
            const nextOriented = s.climb ? nextRaw : [...nextRaw].reverse();
            if (allowance === 0 && nextRi === 0) {
              const probeFrom = last ? { x: last[0], y: last[1] } : nearest[0]!;
              nextLead = wallPassWithLeads(nextOriented, probeFrom, z, s.feed, r, freeBoxes, leadTolerance, {
                maxHop,
                hopDev,
                fromLoop: nearest,
                linkBoxes: freeBoxes,
                clearanceRadius: r + pathTol,
                compBoxes,
              });
              if (nextLead) {
                const targetPt = { x: nextLead.pts[0]![0], y: nextLead.pts[0]![1] };
                const aligned = rotateToNearest(nearest, targetPt);
                const q = aligned[0]!;
                if (directLinkable(q, targetPt)) {
                  extendTarget = q;
                  extendToTarget = targetPt;
                  if (
                    !last &&
                    !directLinkable(nearest[0]!, targetPt) &&
                    s.pocketEntry !== 'plunge' &&
                    prevZ > z &&
                    pathLength(aligned, true) >= tool.diameter &&
                    !(solid && rotateToWaste(oriented, solid))
                  ) {
                    const rampLen = (prevZ - z) / Math.tan((s.rampAngleDeg * Math.PI) / 180);
                    nearest = rotateLoopBack(aligned, rampLen);
                  }
                }
              }
            } else {
              nextOrientedForExtend = nextOriented;
            }
          }
          let pass: Pass;
          if (near) {
            const loopPts = closeLoop(nearest, z);
            if (Math.hypot(last![0] - loopPts[0]![0], last![1] - loopPts[0]![1]) <= 1e-9) loopPts[0] = [...last!];
            pass = { pts: loopPts, feeds: loopPts.map(() => s.feed), link: 'direct' };
          } else {
            pass = entry(oriented, nearest, prevZ, z);
          }
          if (
            !near &&
            last &&
            last[2] === prevZ &&
            pass.link === 'retract' &&
            pass.pts[0]![2] === prevZ &&
            directLinkable({ x: last[0], y: last[1] }, { x: pass.pts[0]![0], y: pass.pts[0]![1] })
          ) {
            pass =
              Math.hypot(last[0] - pass.pts[0]![0], last[1] - pass.pts[0]![1]) <= 1e-9
                ? { ...pass, pts: [[...last], ...pass.pts.slice(1)], link: 'direct' }
                : { ...pass, link: 'direct' };
          }
          if (extendTarget && extendToTarget && nextLead) {
            const end = pass.pts.at(-1)!;
            if (!directLinkable({ x: end[0], y: end[1] }, extendToTarget)) {
              pass = extendPassAlongLoopTo(pass, nearest, z, extendTarget, s.feed);
            }
            queuedLead = nextLead;
          } else if (nextOrientedForExtend) {
            const end = pass.pts.at(-1)!;
            const endXY = { x: end[0], y: end[1] };
            const directTarget = closestPointOnLoop(nextOrientedForExtend, endXY);
            if (!directLinkable(endXY, directTarget)) {
              const pair = closestDirectLinkPair(nearest, nextOrientedForExtend, endXY, maxHop, directLinkable);
              if (pair) {
                if (
                  !last &&
                  s.pocketEntry !== 'plunge' &&
                  prevZ > z &&
                  pathLength(nearest, true) >= tool.diameter &&
                  !(solid && rotateToWaste(oriented, solid))
                ) {
                  const aligned = rotateToNearest(nearest, pair.q);
                  const rampLen = (prevZ - z) / Math.tan((s.rampAngleDeg * Math.PI) / 180);
                  nearest = rotateLoopBack(aligned, rampLen);
                  pass = entry(oriented, nearest, prevZ, z);
                  const rotEnd = pass.pts.at(-1)!;
                  const rotEndXY = { x: rotEnd[0], y: rotEnd[1] };
                  if (!directLinkable(rotEndXY, closestPointOnLoop(nextOrientedForExtend, rotEndXY))) {
                    pass = extendPassAlongLoopTo(pass, nearest, z, pair.q, s.feed);
                  }
                } else {
                  pass = extendPassAlongLoopTo(pass, nearest, z, pair.q, s.feed);
                }
              }
            }
          }
          passes.push({ ...pass, materialSide: s.climb ? 'right' : 'left' });
          last = pass.pts[pass.pts.length - 1] ?? last;
        }
        if (last) pos = { x: last[0], y: last[1] };
        prevZ = z;
      }
      return pos;
    });
    // Bound axial engagement while the radial finishing allowance is removed.
    if (allowance > 0 && rings.length) {
      let last: Vec3 = passes[passes.length - 1]!.pts.at(-1)!;
      const maxHop = s.stepoverFactor * tool.diameter;
      const hopDev = 2 * pocketEndpointDeviation(s);
      const finishLinkBoxes = buildRegionBoxes(offsetPaths(comp, -(r + pathTol + offsetToleranceFor(s) + 0.0005)));
      const feed = s.finishFeed ?? s.feed * s.pocketFinishFeedFactor;
      for (const z of depthLevels(topZ, floorZ, s.pocketFinishStepdown ?? stepdown)) {
        const remainingLoops = free.map(raw => (s.climb ? raw : [...raw].reverse()));
        while (remainingLoops.length) {
          const fromXY = { x: last[0], y: last[1] };
          const sameZ = Math.abs(last[2] - z) <= 1e-8;
          const steppingDown = last[2] > z + 1e-8;
          const canCertifyFloorLink =
            z >= floorZ + 2 * pathTol + 1e-6 && roughFloorBoxes.length > 0 && insideRegionBoxes(fromXY, roughFloorBoxes);
          const tryLeadFor = (oriented: Loop): { lead: Pass; direct: boolean } | undefined => {
            if (sameZ) {
              const stepLead =
                finishLinkBoxes.length > 0
                  ? wallPassWithLeads(oriented, fromXY, z, feed, r, freeBoxes, leadTolerance, {
                      maxHop,
                      hopDev,
                      linkBoxes: finishLinkBoxes,
                      allowLongLink: false,
                      clearanceRadius: r + pathTol,
                      compBoxes,
                    })
                  : undefined;
              if (stepLead) return { lead: stepLead, direct: true };
              if (canCertifyFloorLink) {
                const floorLead = wallPassWithLeads(oriented, fromXY, z, feed, r, freeBoxes, leadTolerance, {
                  maxHop: Infinity,
                  hopDev: 0,
                  linkBoxes: roughFloorBoxes,
                  allowLongLink: true,
                });
                if (floorLead) return { lead: floorLead, direct: true };
              }
            } else if (steppingDown && canCertifyFloorLink) {
              const floorLead = wallPassWithLeads(oriented, fromXY, z, feed, r, freeBoxes, leadTolerance, {
                maxHop: Infinity,
                hopDev: 0,
                linkBoxes: roughFloorBoxes,
                allowLongLink: true,
              });
              if (floorLead) return { lead: floorLead, direct: true };
            }
            const plainLead = wallPassWithLeads(oriented, fromXY, z, feed, r, freeBoxes, leadTolerance);
            return plainLead ? { lead: plainLead, direct: false } : undefined;
          };

          let bestIdx = 0;
          let bestDirect = false;
          let bestDist2 = Infinity;
          let bestResult: { lead: Pass; direct: boolean } | undefined;
          for (let i = 0; i < remainingLoops.length; i++) {
            const cand = remainingLoops[i]!;
            const res = tryLeadFor(cand);
            const targetPt = res ? { x: res.lead.pts[0]![0], y: res.lead.pts[0]![1] } : closestPointOnLoop(cand, fromXY);
            const d2 = dist2(fromXY, targetPt);
            const direct = res?.direct ?? false;
            if ((direct && !bestDirect) || (direct === bestDirect && d2 < bestDist2)) {
              bestIdx = i;
              bestDirect = direct;
              bestDist2 = d2;
              bestResult = res;
            }
          }
          const oriented = remainingLoops.splice(bestIdx, 1)[0]!;
          let pass: Pass;
          if (bestResult) {
            const { lead, direct } = bestResult;
            if (direct) {
              pass = { ...lead, clearLink: true };
              if (sameZ && Math.hypot(last[0] - pass.pts[0]![0], last[1] - pass.pts[0]![1]) <= 1e-9) {
                pass = { ...pass, pts: [[...last], ...pass.pts.slice(1)] };
              }
            } else {
              pass = {
                ...lead,
                link: 'retract',
                clearLink: false,
                ...(lead.roles ? { roles: ['approach', ...lead.roles.slice(1)] } : {}),
              };
            }
          } else {
            pass = { ...rampLoop(rotateToNearest(oriented, fromXY), z, z, s, tool), feeds: [] };
          }
          if (!pass.feeds.length) pass.feeds = pass.pts.map((_, k) => (k === 0 ? s.plungeFeed : feed));
          passes.push({ ...finishRoles(pass), materialSide: s.climb ? 'right' : 'left' });
          last = pass.pts[pass.pts.length - 1] ?? last;
        }
      }
    }
  }
  return withPocketTransitions(
    { name, kind: 'pocket', feature: 'pocket', tool, passes: passes.map(pass => scheduledPass(pass, s, tool)) },
    region,
    s,
    roughWallAllowance,
    solid
  );
}
