import { Clipper64, ClipType, EndType, FillRule, JoinType, areaD, differenceD, inflatePathsD, intersectD, unionD } from 'clipper2-ts';
import type { PathsD, Pt } from './geom';

// Proof arithmetic needs a finer grid than emitted/source polygons: coarse coincident boundaries
// can produce microscopic reversed contours that no amount of extra machining can remove.
const kQueryPrecision = 6;
const kQueryScale = 10 ** kQueryPrecision;
export const pocketQueryUnit = (Math.SQRT2 / 2) * 10 ** -kQueryPrecision;
// A JS array has fewer than 2^32 elements. Balanced unions need at most 32 levels;
// target, band and capsule construction keep a boundary below 64 stages. Reserving
// two coordinate-rounding units per stage also covers offset cleanup/Boolean rounding.
export const pocketQueryGuard = 128 * pocketQueryUnit;

/**
 * Round polygon offset on the 1e-6 proof grid.
 *
 * Clipper2's stock `ClipperOffset` emits a 3-point spike back to the input perimeter at every concave vertex.
 * When a tightly tessellated arc of radius `R` is offset inward by `delta ≈ R` (e.g. morphological opening
 * `offset(offset(region, -r, tol), +r, tol)` or wall-ring band dilation at tight `tol`), those hundreds of
 * spikes all cross at the singular corner point, causing an O(N^2) intersection star inside `Clipper64`.
 *
 * Here, smooth non-inverting concave turns use their exact miter vertex, and consecutive vertices along a
 * collapsing concave arc (`|dist(pt, C) - |delta|| <= tol`) emit Clipper2's 3-point guard only at the arc's
 * start and end, reducing O(N^2) intersections to O(1) while preserving the exact proof-grid boundary.
 */
export function coverageOffset(paths: PathsD, delta: number, tolerance: number): PathsD {
  const sDelta = delta * kQueryScale;
  if (Math.abs(sDelta) < 0.5 || !paths.length) return paths;
  const absDelta = Math.abs(sDelta);
  const arcTol = tolerance * kQueryScale > 0.01 ? tolerance * kQueryScale : absDelta * 0.002;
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
      const x = Math.round(pt.x * kQueryScale);
      const y = Math.round(pt.y * kQueryScale);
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
  const collapseTol = Math.max(2, tolerance * kQueryScale);

  const rawOut: Pt[][] = [];
  for (const path of intPaths) {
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
              // Prefer the incoming straight-wall offset p1 when prev edge is much longer than the arc chord;
              // otherwise use the midpoint of p1 and p3.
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

  const clipper = new Clipper64();
  clipper.preserveCollinear = false;
  clipper.reverseSolution = pathsReversed;
  clipper.addSubject(rawOut);
  const sol: Pt[][] = [];
  clipper.execute(ClipType.Union, pathsReversed ? FillRule.Negative : FillRule.Positive, sol);
  return sol.map(p => p.map(pt => ({ x: pt.x / kQueryScale, y: pt.y / kQueryScale })));
}

export const coverageDifference = (a: PathsD, b: PathsD): PathsD => differenceD(a, b, FillRule.NonZero, kQueryPrecision);
export const coverageIntersection = (a: PathsD, b: PathsD): PathsD => intersectD(a, b, FillRule.NonZero, kQueryPrecision);

/** Each group is a complete filled polygon set, including its negatively oriented holes. */
export function coverageUnionMany(groups: PathsD[]): PathsD {
  // Splitting raw contours could separate an outer loop from its hole: NonZero would
  // fill the isolated negative loop and invent coverage. Only split between complete sets.
  if (groups.length <= 256) return unionD(groups.flat(), [], FillRule.NonZero, kQueryPrecision);
  const middle = groups.length >> 1;
  return unionD(coverageUnionMany(groups.slice(0, middle)), coverageUnionMany(groups.slice(middle)), FillRule.NonZero, kQueryPrecision);
}

/** Round-ended inner capsule on the proof grid; stock's coarser fixed grid guard must not be charged again. */
export function coverageCapsule(from: Pt, to: Pt, radius: number, tolerance: number): PathsD {
  const inner = radius - 2 * pocketQueryUnit;
  return inner > 0 ? inflatePathsD([[from, to]], inner, JoinType.Round, EndType.Round, 2, kQueryPrecision, tolerance) : [];
}
