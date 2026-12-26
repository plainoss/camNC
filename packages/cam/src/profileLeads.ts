import { pointInPolygonD, PointInPolygonResult, type PathD, type PathsD } from 'clipper2-ts';
import { distPointSeg, offset, PRECISION, type Vec3 } from './geom';
import type { MotionRole } from './motion';
import { dist2, type Loop } from './passPlanning';
import type { CamSettings, Pass } from './toolpathTypes';

export const kMinProfileLeadRadius = 0.25;
const kLeadRadiusFactors = [1, 0.75, 0.5, 0.25] as const;

export interface Pt2 {
  x: number;
  y: number;
}

export interface ProfileLeadTabExclusion {
  centers: readonly Pt2[];
  tabWidth: number;
}

export interface ProfileLeadOptions {
  loop: Loop;
  toolRadius: number;
  offsetTolerance: number;
  pathTolerance: number;
  leadTolerance: number;
  /** Cleared interior cavity in toolpath XY (Case A: cleared holes). */
  clearedInterior?: PathsD;
  /** Rough centerline loop and allowance (Case B: untabbed wide-kerf finish pass). */
  roughLoop?: Loop;
  leaveStock?: number;
  inside?: boolean;
  tabs?: ProfileLeadTabExclusion;
}

export interface ProfileLeadGeometry {
  segIndex: number;
  entryPoint: Pt2;
  leadStart: Pt2;
  leadEnd: Pt2;
  leadIn: Pt2[];
  leadOut: Pt2[];
  lap: Pt2[];
  radius: number;
  directDropSafe: boolean;
}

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

function insideRegionBoxes(p: Pt2, boxes: RegionBox[]): boolean {
  let n = 0;
  const { x, y } = p;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    if (x < b.x0 || x > b.x1 || y < b.y0 || y > b.y1) continue;
    if (pointInPolygonD(p, b.path, PRECISION) === PointInPolygonResult.IsInside) n++;
  }
  return n % 2 === 1;
}

function segmentInside(a: Pt2, b: Pt2, boxes: RegionBox[]): boolean {
  const n = Math.max(2, Math.ceil(Math.sqrt(dist2(a, b)) / 0.5));
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    if (!insideRegionBoxes({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) }, boxes)) return false;
  }
  return true;
}

function distPointToLoop(p: Pt2, loop: Loop): number {
  let best = Infinity;
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const a = loop[i]!,
      b = loop[(i + 1) % n]!;
    const d = distPointSeg(p.x, p.y, a.x, a.y, b.x, b.y);
    if (d < best) best = d;
  }
  return best;
}

function turnAngleDeg(a: Pt2, b: Pt2, c: Pt2): number {
  const ux = b.x - a.x,
    uy = b.y - a.y,
    lu = Math.hypot(ux, uy);
  const vx = c.x - b.x,
    vy = c.y - b.y,
    lv = Math.hypot(vx, vy);
  if (lu <= 1e-9 || lv <= 1e-9) return 0;
  const dot = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
  return (Math.acos(dot) * 180) / Math.PI;
}

function clearOfTabs(points: readonly Pt2[], tabs: ProfileLeadTabExclusion | undefined, toolRadius: number): boolean {
  if (!tabs?.centers.length) return true;
  const keepOut = toolRadius + tabs.tabWidth / 2;
  const keepOutSq = keepOut * keepOut;
  for (const c of tabs.centers) {
    for (const p of points) {
      if (dist2(p, c) <= keepOutSq) return false;
    }
  }
  return true;
}

function sampleQuarterArcs(P: Pt2, t: Pt2, nrm: Pt2, sense: 1 | -1, rho: number, leadTolerance: number) {
  const C = { x: P.x + nrm.x * rho, y: P.y + nrm.y * rho };
  const at = (deg: number): Pt2 => {
    const a = (sense * deg * Math.PI) / 180;
    const vx = -t.x,
      vy = -t.y;
    return {
      x: C.x + rho * (vx * Math.cos(a) - vy * Math.sin(a)),
      y: C.y + rho * (vx * Math.sin(a) + vy * Math.cos(a)),
    };
  };
  const steps = Math.max(6, Math.ceil(Math.PI / 2 / (2 * Math.acos(Math.max(-1, 1 - Math.min(leadTolerance, rho) / rho)))));
  const arcIn = Array.from({ length: steps }, (_, i) => at((90 * i) / steps));
  const arcOut = Array.from({ length: steps }, (_, i) => at(90 + (90 * (i + 1)) / steps));
  return { arcIn, arcOut };
}

function findInwardSetback(
  inStart: Pt2,
  outEnd: Pt2,
  nrm: Pt2,
  maxD: number,
  centersBoxes: RegionBox[],
  interiorBoxes: RegionBox[]
): number | undefined {
  const ok = (d: number) => {
    const ls = { x: inStart.x + d * nrm.x, y: inStart.y + d * nrm.y };
    const le = { x: outEnd.x + d * nrm.x, y: outEnd.y + d * nrm.y };
    return (
      insideRegionBoxes(ls, centersBoxes) &&
      insideRegionBoxes(le, centersBoxes) &&
      segmentInside(ls, inStart, interiorBoxes) &&
      segmentInside(outEnd, le, interiorBoxes)
    );
  };
  if (ok(0)) return 0;
  if (maxD <= 0 || !ok(maxD)) return undefined;
  let lo = 0,
    hi = maxD;
  for (let k = 0; k < 8; k++) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) hi = mid;
    else lo = mid;
  }
  const nudged = Math.min(maxD, hi + 0.025);
  return ok(nudged) ? nudged : hi;
}

/**
 * Construct tangent quarter-circle lead-in and lead-out geometry for a closed contour loop.
 * Case A verifies leadStart/leadEnd inside `offset(clearedInterior, -(r + 2 * pathTolerance + offsetTolerance))`
 * and arc samples inside `clearedInterior`.
 * Case B (kerf-cleared finish without `clearedInterior`) enters from and exits to the `roughLoop` centerline.
 */
export function buildProfileLeads(options: ProfileLeadOptions): ProfileLeadGeometry | undefined {
  const {
    loop,
    toolRadius: r,
    offsetTolerance,
    pathTolerance,
    leadTolerance,
    clearedInterior,
    roughLoop,
    leaveStock,
    inside,
    tabs,
  } = options;
  const n = loop.length;
  if (n < 3 || r < kMinProfileLeadRadius) return undefined;

  const candidateSegs = loop
    .map((a, i) => {
      const b = loop[(i + 1) % n]!;
      const prev = loop[(i - 1 + n) % n]!;
      const next = loop[(i + 2) % n]!;
      const len = Math.sqrt(dist2(a, b));
      const sharp = turnAngleDeg(prev, a, b) > 15 || turnAngleDeg(a, b, next) > 15;
      return { i, a, b, len, sharp };
    })
    .filter(sg => sg.len > 0.2)
    .filter(
      sg => !tabs?.centers.length || tabs.centers.every(c => distPointSeg(c.x, c.y, sg.a.x, sg.a.y, sg.b.x, sg.b.y) > r + tabs.tabWidth / 2)
    )
    .sort((p, q) => q.len - p.len);

  if (!candidateSegs.length) return undefined;

  // Case A: Cleared interior cavity (e.g., cleared through-hole).
  if (clearedInterior?.length) {
    const clearance = r + 2 * pathTolerance + offsetTolerance;
    const clearedCenters = offset(clearedInterior, -clearance, offsetTolerance);
    if (!clearedCenters.length) return undefined;
    const loopBoxes = buildRegionBoxes([loop]);
    const interiorBoxes = buildRegionBoxes(clearedInterior);
    const centersBoxes = buildRegionBoxes(clearedCenters);
    const wantInsideLoop = inside ?? true;
    const radii = kLeadRadiusFactors.map(f => f * r).filter(rho => rho >= kMinProfileLeadRadius);
    const maxSetback = 0.25 * r + 2 * pathTolerance + offsetTolerance;

    for (const seg of candidateSegs) {
      const P = { x: (seg.a.x + seg.b.x) / 2, y: (seg.a.y + seg.b.y) / 2 };
      const t = { x: (seg.b.x - seg.a.x) / seg.len, y: (seg.b.y - seg.a.y) / seg.len };
      const nLeft = { x: -t.y, y: t.x };
      const nRight = { x: t.y, y: -t.x };
      const leftProbe = { x: P.x + nLeft.x * 0.05, y: P.y + nLeft.y * 0.05 };
      const rightProbe = { x: P.x + nRight.x * 0.05, y: P.y + nRight.y * 0.05 };
      const leftOk = insideRegionBoxes(leftProbe, interiorBoxes) && insideRegionBoxes(leftProbe, loopBoxes) === wantInsideLoop;
      const rightOk = insideRegionBoxes(rightProbe, interiorBoxes) && insideRegionBoxes(rightProbe, loopBoxes) === wantInsideLoop;
      const nrm = leftOk && !rightOk ? nLeft : rightOk && !leftOk ? nRight : undefined;
      if (!nrm) continue;
      const sense: 1 | -1 = nrm.x === -t.y && nrm.y === t.x ? 1 : -1;

      for (const rho of radii) {
        if (seg.sharp && rho > seg.len / 2) continue;
        const { arcIn, arcOut } = sampleQuarterArcs(P, t, nrm, sense, rho, leadTolerance);
        if (!arcIn.every(q => insideRegionBoxes(q, interiorBoxes)) || !arcOut.every(q => insideRegionBoxes(q, interiorBoxes))) continue;
        let arcFits = true;
        for (let k = 1; k < arcIn.length && arcFits; k++) {
          if (!segmentInside(arcIn[k - 1]!, arcIn[k]!, interiorBoxes)) arcFits = false;
        }
        for (let k = 1; k < arcOut.length && arcFits; k++) {
          if (!segmentInside(arcOut[k - 1]!, arcOut[k]!, interiorBoxes)) arcFits = false;
        }
        if (!arcFits) continue;

        const d = findInwardSetback(arcIn[0]!, arcOut[arcOut.length - 1]!, nrm, Math.min(maxSetback, rho), centersBoxes, interiorBoxes);
        if (d === undefined) continue;

        const leadStart = d > 0 ? { x: arcIn[0]!.x + d * nrm.x, y: arcIn[0]!.y + d * nrm.y } : arcIn[0]!;
        const leadEnd =
          d > 0 ? { x: arcOut[arcOut.length - 1]!.x + d * nrm.x, y: arcOut[arcOut.length - 1]!.y + d * nrm.y } : arcOut[arcOut.length - 1]!;
        const leadIn = d > 0 ? [leadStart, ...arcIn] : arcIn;
        const leadOut = d > 0 ? [...arcOut, leadEnd] : arcOut;
        if (!clearOfTabs([...leadIn, P, ...leadOut], tabs, r)) continue;

        const lap = [P, ...loop.slice(seg.i + 1), ...loop.slice(0, seg.i + 1), P];
        const directDropSafe = segmentInside(leadEnd, leadStart, centersBoxes);
        return { segIndex: seg.i, entryPoint: P, leadStart, leadEnd, leadIn, leadOut, lap, radius: rho, directDropSafe };
      }
    }
    return undefined;
  }

  // Case B: Un-cleared profile finish pass inside a rough-cleared wide kerf.
  if (roughLoop?.length && leaveStock !== undefined && leaveStock >= 0.4 && leaveStock <= r) {
    const rho = Math.min(r, leaveStock);
    if (rho < kMinProfileLeadRadius) return undefined;
    const finalBoxes = buildRegionBoxes([loop]);
    const roughBoxes = buildRegionBoxes([roughLoop]);
    const centerTol = Math.max(0.02, offsetTolerance * 4);

    for (const seg of candidateSegs) {
      if (seg.sharp && rho > seg.len / 2) continue;
      const P = { x: (seg.a.x + seg.b.x) / 2, y: (seg.a.y + seg.b.y) / 2 };
      const t = { x: (seg.b.x - seg.a.x) / seg.len, y: (seg.b.y - seg.a.y) / seg.len };
      const nLeft = { x: -t.y, y: t.x };
      const nRight = { x: t.y, y: -t.x };
      const wantInsideFinal = !!inside;
      const leftInFinal = insideRegionBoxes({ x: P.x + nLeft.x * 0.05, y: P.y + nLeft.y * 0.05 }, finalBoxes);
      const rightInFinal = insideRegionBoxes({ x: P.x + nRight.x * 0.05, y: P.y + nRight.y * 0.05 }, finalBoxes);
      const nrm =
        leftInFinal === wantInsideFinal && rightInFinal !== wantInsideFinal
          ? nLeft
          : rightInFinal === wantInsideFinal && leftInFinal !== wantInsideFinal
            ? nRight
            : undefined;
      if (!nrm) continue;
      const sense: 1 | -1 = nrm.x === -t.y && nrm.y === t.x ? 1 : -1;

      const { arcIn, arcOut } = sampleQuarterArcs(P, t, nrm, sense, rho, leadTolerance);
      const leadStart = arcIn[0]!;
      const leadEnd = arcOut[arcOut.length - 1]!;
      if (distPointToLoop(leadStart, roughLoop) > centerTol || distPointToLoop(leadEnd, roughLoop) > centerTol) continue;
      if (distPointToLoop(leadStart, loop) < leaveStock - centerTol || distPointToLoop(leadEnd, loop) < leaveStock - centerTol) continue;

      const sampleOk = (q: Pt2) =>
        insideRegionBoxes(q, finalBoxes) === wantInsideFinal &&
        (insideRegionBoxes(q, roughBoxes) === !wantInsideFinal || distPointToLoop(q, roughLoop) <= centerTol);
      if (!arcIn.every(sampleOk) || !arcOut.every(sampleOk)) continue;
      if (!clearOfTabs([...arcIn, P, ...arcOut], tabs, r)) continue;

      const lap = [P, ...loop.slice(seg.i + 1), ...loop.slice(0, seg.i + 1), P];
      return {
        segIndex: seg.i,
        entryPoint: P,
        leadStart,
        leadEnd,
        leadIn: arcIn,
        leadOut: arcOut,
        lap,
        radius: rho,
        directDropSafe: false,
      };
    }
  }

  return undefined;
}

/**
 * Materialize a single depth pass from precomputed `ProfileLeadGeometry`.
 * Uses `entry: 'plunge'` on retract-linked plunges and `entry: undefined` on direct same-XY drops.
 */
export function buildProfileLeadPass(
  geom: ProfileLeadGeometry,
  params: {
    z: number;
    prevZ?: number;
    feed: number;
    phase: 'rough' | 'finish';
    settings: CamSettings;
    link: 'retract' | 'direct';
  }
): Pass {
  const { z, prevZ, feed, phase, settings: s, link } = params;
  const contourRole: MotionRole = phase === 'finish' ? 'finish' : 'cut';
  const leadInFeed = s.leadFeed ?? s.feed;
  const leadOutFeed = s.leadOutFeed ?? leadInFeed;
  const transitionFeed = s.transitionFeed ?? s.feed;

  const pts: Vec3[] = [];
  const feeds: number[] = [];
  const roles: MotionRole[] = [];

  if (link === 'direct') {
    if (prevZ === undefined) throw new Error('Direct lead pass requires prevZ');
    pts.push([geom.leadStart.x, geom.leadStart.y, prevZ]);
    feeds.push(transitionFeed);
    roles.push('link');
    pts.push([geom.leadStart.x, geom.leadStart.y, z]);
    feeds.push(s.plungeFeed);
    roles.push('plunge');
  } else {
    pts.push([geom.leadStart.x, geom.leadStart.y, z]);
    feeds.push(s.plungeFeed);
    roles.push('plunge');
  }

  for (const q of geom.leadIn.slice(1)) {
    pts.push([q.x, q.y, z]);
    feeds.push(leadInFeed);
    roles.push('lead-in');
  }
  // Entry point P finishes the tangent lead-in arc so fitArcs emits a full 90-deg G2/G3 arc.
  const entry = geom.lap[0]!;
  pts.push([entry.x, entry.y, z]);
  feeds.push(leadInFeed);
  roles.push('lead-in');

  for (const q of geom.lap.slice(1)) {
    pts.push([q.x, q.y, z]);
    feeds.push(feed);
    roles.push(contourRole);
  }

  for (const q of geom.leadOut) {
    pts.push([q.x, q.y, z]);
    feeds.push(leadOutFeed);
    roles.push('lead-out');
  }

  return {
    pts,
    feeds,
    roles,
    phase,
    materialSide: s.climb ? 'right' : 'left',
    link,
    ...(link === 'retract' ? { entry: 'plunge' as const } : {}),
  };
}
