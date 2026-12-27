import { Clipper64, ClipType, FillRule, areaD } from 'clipper2-ts';
import type { PathsD, Pt } from './geom';

const kMaxSafeCrossCoord = 67_108_863;

function crossAndDotSigns(dx1: number, dy1: number, dx2: number, dy2: number): { cross: number; dot: number; angle: number } {
  if (
    Math.abs(dx1) <= kMaxSafeCrossCoord &&
    Math.abs(dy1) <= kMaxSafeCrossCoord &&
    Math.abs(dx2) <= kMaxSafeCrossCoord &&
    Math.abs(dy2) <= kMaxSafeCrossCoord
  ) {
    const cross = dx1 * dy2 - dy1 * dx2;
    const dot = dx1 * dx2 + dy1 * dy2;
    return { cross, dot, angle: Math.atan2(cross, dot) };
  }
  const bx1 = BigInt(Math.trunc(dx1));
  const by1 = BigInt(Math.trunc(dy1));
  const bx2 = BigInt(Math.trunc(dx2));
  const by2 = BigInt(Math.trunc(dy2));
  const crossBig = bx1 * by2 - by1 * bx2;
  const dotBig = bx1 * bx2 + by1 * by2;
  const cross = crossBig > 0n ? 1 : crossBig < 0n ? -1 : 0;
  const dot = dotBig > 0n ? 1 : dotBig < 0n ? -1 : 0;
  return { cross, dot, angle: Math.atan2(Number(crossBig), Number(dotBig)) };
}

function isForwardCollinear(a: Pt, b: Pt, c: Pt): boolean {
  const { cross, dot } = crossAndDotSigns(b.x - a.x, b.y - a.y, c.x - b.x, c.y - b.y);
  return cross === 0 && dot > 0;
}

function stripForwardCollinear(path: readonly Pt[]): Pt[] {
  const res: Pt[] = [];
  for (let i = 0; i < path.length; i++) {
    const pt = path[i]!;
    while (res.length >= 2 && isForwardCollinear(res[res.length - 2]!, res[res.length - 1]!, pt)) {
      res.pop();
    }
    res.push(pt);
  }
  let start = 0;
  while (res.length - start >= 3) {
    if (isForwardCollinear(res[res.length - 1]!, res[start]!, res[start + 1]!)) {
      start++;
    } else if (isForwardCollinear(res[res.length - 2]!, res[res.length - 1]!, res[start]!)) {
      res.pop();
    } else {
      break;
    }
  }
  return start > 0 ? res.slice(start) : res;
}

/**
 * Verify a single non-degenerate loop is strictly convex with total turning angle ±2π matching `!pathsReversed`.
 * Returns the collinear-stripped loop when eligible for the outward Clipper64 bypass, or `null` otherwise.
 */
function convexOutwardCandidate(path: Pt[], pathsReversed: boolean): Pt[] | null {
  if (areaD(path) === 0) return null;
  const stripped = stripForwardCollinear(path);
  const n = stripped.length;
  if (n < 3) return null;
  const wantPositive = !pathsReversed;
  let turnAngle = 0;
  for (let j = 0; j < n; j++) {
    const prevPt = stripped[(j + n - 1) % n]!;
    const curr = stripped[j]!;
    const nextPt = stripped[(j + 1) % n]!;
    const { cross, angle } = crossAndDotSigns(curr.x - prevPt.x, curr.y - prevPt.y, nextPt.x - curr.x, nextPt.y - curr.y);
    if (wantPositive ? cross <= 0 : cross >= 0) return null;
    turnAngle += angle;
  }
  const expectedTurn = wantPositive ? 2 * Math.PI : -2 * Math.PI;
  if (Math.abs(turnAngle - expectedTurn) > 1e-6) return null;
  return stripped;
}

/**
 * Exact inward miter bypass for a single strictly convex integer-grid polygon (`sDelta < 0`).
 * Validates strict convexity, non-hairpin angles (`cosA > -0.999`), pre-rounding floating-point
 * edge forward-alignment and winding, AND post-rounding `cleanOut` length, edge collapse/flip,
 * strict convexity (`totalTurn === expectedTurn`), and non-zero same-sign area. Returns `null` on
 * any failure so the caller falls through cleanly to `Clipper64`.
 */
function convexInwardCandidate(path: Pt[], pathsReversed: boolean, groupDelta: number): Pt[] | null {
  const origArea = areaD(path);
  if (origArea === 0) return null;
  const stripped = stripForwardCollinear(path);
  const n = stripped.length;
  if (n < 3) return null;

  const ex = new Float64Array(n);
  const ey = new Float64Array(n);
  const nx = new Float64Array(n);
  const ny = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p1 = stripped[i]!;
    const p2 = stripped[(i + 1) % n]!;
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const l = Math.hypot(dx, dy);
    if (!(l > 0)) return null;
    ex[i] = dx;
    ey[i] = dy;
    nx[i] = dy / l;
    ny[i] = -dx / l;
  }

  const wantPositive = !pathsReversed;
  const expectedTurn = wantPositive ? 2 * Math.PI : -2 * Math.PI;
  let turnAngle = 0;
  const floatVerts: Pt[] = new Array(n);
  let prev = n - 1;
  for (let j = 0; j < n; j++) {
    const { cross, angle } = crossAndDotSigns(ex[prev]!, ey[prev]!, ex[j]!, ey[j]!);
    if (wantPositive ? cross <= 0 : cross >= 0) return null;
    turnAngle += angle;
    const nkx = nx[prev]!;
    const nky = ny[prev]!;
    const njx = nx[j]!;
    const njy = ny[j]!;
    const cosA = njx * nkx + njy * nky;
    if (!(cosA > -0.999)) return null;
    const q = groupDelta / (cosA + 1);
    const pt = stripped[j]!;
    const vx = pt.x + (nkx + njx) * q;
    const vy = pt.y + (nky + njy) * q;
    if (!Number.isFinite(vx) || !Number.isFinite(vy)) return null;
    floatVerts[j] = { x: vx, y: vy };
    prev = j;
  }
  if (Math.abs(turnAngle - expectedTurn) > 1e-6) return null;

  // Pre-rounding collapse & inversion check on exact miter vertices.
  for (let j = 0; j < n; j++) {
    const v0 = floatVerts[j]!;
    const v1 = floatVerts[(j + 1) % n]!;
    const edx = v1.x - v0.x;
    const edy = v1.y - v0.y;
    if (!(edx * edx + edy * edy > 0)) return null;
    if (!(edx * ex[j]! + edy * ey[j]! > 0)) return null;
  }
  const floatArea = areaD(floatVerts);
  if (floatArea === 0 || Math.sign(floatArea) !== Math.sign(origArea)) return null;

  // Round to integer grid and check uncollapsed raw edges against original edge direction.
  type IndexedPt = Pt & { idx: number };
  const rounded: IndexedPt[] = new Array(n);
  for (let j = 0; j < n; j++) {
    const v = floatVerts[j]!;
    rounded[j] = { x: Math.round(v.x), y: Math.round(v.y), idx: j };
  }
  for (let j = 0; j < n; j++) {
    const r0 = rounded[j]!;
    const r1 = rounded[(j + 1) % n]!;
    const rdx = r1.x - r0.x;
    const rdy = r1.y - r0.y;
    if ((rdx !== 0 || rdy !== 0) && !(rdx * ex[j]! + rdy * ey[j]! > 0)) {
      return null;
    }
  }

  // Deduplicate adjacent coincident rounded vertices, then strip forward-collinear vertices.
  const deduped: IndexedPt[] = [];
  for (let j = 0; j < n; j++) {
    const pt = rounded[j]!;
    const last = deduped[deduped.length - 1];
    if (!last || last.x !== pt.x || last.y !== pt.y) deduped.push(pt);
  }
  while (deduped.length > 1 && deduped[0]!.x === deduped[deduped.length - 1]!.x && deduped[0]!.y === deduped[deduped.length - 1]!.y) {
    deduped.pop();
  }
  if (deduped.length < 3) return null;

  const cleanOut = stripForwardCollinear(deduped) as IndexedPt[];
  const m = cleanOut.length;
  if (m < 3) return null;

  // Post-rounding validation on cleanOut: positive edge length, forward alignment, strict convexity, winding/area.
  let outTurn = 0;
  for (let k = 0; k < m; k++) {
    const prevPt = cleanOut[(k + m - 1) % m]!;
    const curr = cleanOut[k]!;
    const nextPt = cleanOut[(k + 1) % m]!;
    const edx = nextPt.x - curr.x;
    const edy = nextPt.y - curr.y;
    if (!(edx * edx + edy * edy > 0)) return null;
    const orig0 = stripped[curr.idx]!;
    const orig1 = stripped[nextPt.idx]!;
    const odx = orig1.x - orig0.x;
    const ody = orig1.y - orig0.y;
    const { dot: alignDot } = crossAndDotSigns(edx, edy, odx, ody);
    if (!(alignDot > 0)) return null;

    const { cross, angle } = crossAndDotSigns(curr.x - prevPt.x, curr.y - prevPt.y, edx, edy);
    if (wantPositive ? cross <= 0 : cross >= 0) return null;
    outTurn += angle;
  }
  if (Math.abs(outTurn - expectedTurn) > 1e-6) return null;
  const outArea = areaD(cleanOut);
  if (outArea === 0 || Math.sign(outArea) !== Math.sign(origArea)) return null;

  return cleanOut.map(pt => ({ x: pt.x, y: pt.y }));
}

/**
 * Round polygon offset at a given decimal precision.
 *
 * Clipper2's stock `ClipperOffset` emits a 3-point spike back to the input perimeter at every concave vertex.
 * When a tightly tessellated arc of radius `R` is offset inward by `delta ≈ R` (morphological opening/closing
 * in `pocketCoverage`, `summary`, `outlineReach`, `pocketRings`, `hold`, etc.), those hundreds of spikes all
 * cross at the singular corner point, causing an O(N^2) intersection star inside `Clipper64`.
 *
 * Here, smooth non-inverting concave turns use their exact miter vertex, and consecutive vertices along a
 * collapsing concave arc (`|dist(pt, C) - |delta|| <= tol`) emit Clipper2's 3-point guard only at the arc's
 * start and end (routed through the arc collapse center), reducing O(N^2) intersections to O(1).
 */
export function roundOffsetPaths(paths: PathsD, delta: number, tolerance: number, precision: number): PathsD {
  const scale = 10 ** precision;
  const sDelta = delta * scale;
  if (Math.abs(sDelta) < 0.5 || !paths.length) return paths;
  const absDelta = Math.abs(sDelta);
  const arcTol = tolerance * scale > 0.01 ? tolerance * scale : absDelta * 0.002;
  const stepsPer360 = Math.PI / Math.acos(Math.max(-1, Math.min(1, 1 - arcTol / absDelta)));
  const stepsPerRad = stepsPer360 / (2 * Math.PI);
  const stepAngle = (2 * Math.PI) / stepsPer360;
  const stepCos = Math.cos(stepAngle);
  const stepSinBase = Math.sin(stepAngle);

  const intPaths: Pt[][] = [];
  for (const path of paths) {
    const cleaned: Pt[] = [];
    for (let i = 0; i < path.length; i++) {
      const pt = path[i]!;
      const x = Math.round(pt.x * scale);
      const y = Math.round(pt.y * scale);
      const prev = cleaned[cleaned.length - 1];
      if (!prev || prev.x !== x || prev.y !== y) cleaned.push({ x, y });
    }
    while (cleaned.length > 1 && cleaned[0]!.x === cleaned[cleaned.length - 1]!.x && cleaned[0]!.y === cleaned[cleaned.length - 1]!.y) {
      cleaned.pop();
    }
    if (cleaned.length >= 3) intPaths.push(cleaned);
  }
  if (!intPaths.length) return [];

  // Match ClipperOffset.getLowestPathInfo to determine whether the group's outer contour is reversed.
  let lowY = -Infinity;
  let lowX = Infinity;
  let pathsReversed = false;
  for (const p of intPaths) {
    let a: number | undefined;
    for (let i = 0; i < p.length; i++) {
      const pt = p[i]!;
      if (pt.y < lowY || (pt.y === lowY && pt.x >= lowX)) continue;
      if (a === undefined) {
        a = areaD(p);
        if (a === 0) break;
      }
      lowX = pt.x;
      lowY = pt.y;
      pathsReversed = a < 0;
    }
  }
  const groupDelta = pathsReversed ? -sDelta : sDelta;
  const stepSin = groupDelta < 0 ? -stepSinBase : stepSinBase;
  // Tight collapse guard: only genuine matching-radius arcs collapse within discretization error;
  // coarse screening tolerances must not collapse tighter fillets into positive self-intersection slivers.
  const collapseTol = Math.max(2, Math.min(10, tolerance * scale));

  if (sDelta < 0 && intPaths.length === 1) {
    const convexInward = convexInwardCandidate(intPaths[0]!, pathsReversed, groupDelta);
    if (convexInward) {
      return [convexInward.map(pt => ({ x: pt.x / scale, y: pt.y / scale }))];
    }
  }

  const convexPath = sDelta > 0 && intPaths.length === 1 ? convexOutwardCandidate(intPaths[0]!, pathsReversed) : null;
  const activePaths = convexPath ? [convexPath] : intPaths;

  const rawOut: Pt[][] = [];
  for (const path of activePaths) {
    const cnt = path.length;
    const nx = new Float64Array(cnt);
    const ny = new Float64Array(cnt);
    const len = new Float64Array(cnt);
    for (let i = 0; i < cnt; i++) {
      const p1 = path[i]!;
      const p2 = path[(i + 1) % cnt]!;
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const l = Math.hypot(dx, dy);
      len[i] = l;
      nx[i] = dy / l;
      ny[i] = -dx / l;
    }
    const out: Pt[] = [];
    let lastX = NaN;
    let lastY = NaN;
    const pushPt = (x: number, y: number) => {
      if (x !== lastX || y !== lastY) {
        out.push({ x, y });
        lastX = x;
        lastY = y;
      }
    };
    let inCollapse = false;
    let collapseX = 0;
    let collapseY = 0;
    let pendingEndPt: Pt | null = null;
    let pendingEndP1x = 0;
    let pendingEndP1y = 0;
    let pendingEndP3x = 0;
    let pendingEndP3y = 0;
    const flushCollapse = () => {
      if (pendingEndPt) {
        // Route through the arc's exact collapse center before the closing guard so the closing
        // segment cannot bevel diagonally across the corner by the chord-normal offset r*tan(dθ/2).
        pushPt(Math.round(collapseX), Math.round(collapseY));
        pushPt(pendingEndP1x, pendingEndP1y);
        pushPt(pendingEndPt.x, pendingEndPt.y);
        pushPt(pendingEndP3x, pendingEndP3y);
        pendingEndPt = null;
      }
      inCollapse = false;
    };
    let prev = cnt - 1;
    for (let j = 0; j < cnt; j++) {
      const nkx = nx[prev]!,
        nky = ny[prev]!;
      const njx = nx[j]!,
        njy = ny[j]!;
      let sinA = njy * nkx - nky * njx;
      const cosA = njx * nkx + njy * nky;
      if (sinA > 1) sinA = 1;
      else if (sinA < -1) sinA = -1;
      const pt = path[j]!;
      if (cosA > -0.999 && sinA * groupDelta < 0) {
        const tanHalf = Math.abs(sinA) / (1 + cosA);
        const miterInset = absDelta * tanHalf;
        const minHalfEdge = 0.5 * Math.min(len[prev]!, len[j]!);
        if (cosA > 0.99 && miterInset < minHalfEdge * 0.9) {
          flushCollapse();
          const q = groupDelta / (cosA + 1);
          pushPt(Math.round(pt.x + (nkx + njx) * q), Math.round(pt.y + (nky + njy) * q));
        } else {
          const p1x = Math.round(pt.x + nkx * groupDelta);
          const p1y = Math.round(pt.y + nky * groupDelta);
          const p3x = Math.round(pt.x + njx * groupDelta);
          const p3y = Math.round(pt.y + njy * groupDelta);
          if (inCollapse && cosA > 0.99 && Math.abs(Math.hypot(pt.x - collapseX, pt.y - collapseY) - absDelta) <= collapseTol) {
            pendingEndPt = pt;
            pendingEndP1x = p1x;
            pendingEndP1y = p1y;
            pendingEndP3x = p3x;
            pendingEndP3y = p3y;
          } else {
            flushCollapse();
            pushPt(p1x, p1y);
            pushPt(pt.x, pt.y);
            pushPt(p3x, p3y);
            if (cosA > 0.99) {
              inCollapse = true;
              if (len[prev]! > len[j]! * 4) {
                collapseX = p1x;
                collapseY = p1y;
              } else {
                collapseX = 0.5 * (p1x + p3x);
                collapseY = 0.5 * (p1y + p3y);
              }
            }
          }
        }
      } else {
        flushCollapse();
        let ox = nkx * groupDelta;
        let oy = nky * groupDelta;
        pushPt(Math.round(pt.x + ox), Math.round(pt.y + oy));
        const steps = Math.ceil(stepsPerRad * Math.abs(Math.atan2(sinA, cosA)));
        for (let s = 1; s < steps; s++) {
          const nox = ox * stepCos - stepSin * oy;
          const noy = ox * stepSin + stepCos * oy;
          ox = nox;
          oy = noy;
          pushPt(Math.round(pt.x + ox), Math.round(pt.y + oy));
        }
        pushPt(Math.round(pt.x + njx * groupDelta), Math.round(pt.y + njy * groupDelta));
      }
      prev = j;
    }
    flushCollapse();
    rawOut.push(out);
  }

  if (convexPath) {
    const out = rawOut[0]!;
    while (out.length > 1 && out[0]!.x === out[out.length - 1]!.x && out[0]!.y === out[out.length - 1]!.y) {
      out.pop();
    }
    const cleanOut = stripForwardCollinear(out);
    if (cleanOut.length >= 3) {
      return [cleanOut.map(pt => ({ x: pt.x / scale, y: pt.y / scale }))];
    }
  }

  const clipper = new Clipper64();
  clipper.preserveCollinear = false;
  clipper.reverseSolution = pathsReversed;
  clipper.addSubject(rawOut);
  const sol: Pt[][] = [];
  clipper.execute(ClipType.Union, pathsReversed ? FillRule.Negative : FillRule.Positive, sol);
  return sol.map(p => p.map(pt => ({ x: pt.x / scale, y: pt.y / scale })));
}
