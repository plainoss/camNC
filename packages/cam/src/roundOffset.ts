import { Clipper64, ClipType, FillRule, PointInPolygonResult, areaD, pointInPolygon } from 'clipper2-ts';
import { distPointSegSq, type PathsD, type Pt } from './geom';

const kMaxSafeCrossCoord = 67_108_863;
type Box = { x0: number; y0: number; x1: number; y1: number };
type OffsetCfg = { groupDelta: number; absDelta: number; stepsPerRad: number; stepCos: number; stepSin: number; collapseTol: number };

function pathBounds(path: readonly Pt[]): Box {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (let i = 0; i < path.length; i++) {
    const p = path[i]!;
    if (p.x < x0) x0 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.x > x1) x1 = p.x;
    if (p.y > y1) y1 = p.y;
  }
  return { x0, y0, x1, y1 };
}

function crossAndDotSigns(dx1: number, dy1: number, dx2: number, dy2: number): { cross: number; dot: number; angle: number } {
  if (Math.max(Math.abs(dx1), Math.abs(dy1), Math.abs(dx2), Math.abs(dy2)) <= kMaxSafeCrossCoord) {
    const cross = dx1 * dy2 - dy1 * dx2,
      dot = dx1 * dx2 + dy1 * dy2;
    return { cross, dot, angle: Math.atan2(cross, dot) };
  }
  const crossBig = BigInt(Math.trunc(dx1)) * BigInt(Math.trunc(dy2)) - BigInt(Math.trunc(dy1)) * BigInt(Math.trunc(dx2));
  const dotBig = BigInt(Math.trunc(dx1)) * BigInt(Math.trunc(dx2)) + BigInt(Math.trunc(dy1)) * BigInt(Math.trunc(dy2));
  return {
    cross: crossBig > 0n ? 1 : crossBig < 0n ? -1 : 0,
    dot: dotBig > 0n ? 1 : dotBig < 0n ? -1 : 0,
    angle: Math.atan2(Number(crossBig), Number(dotBig)),
  };
}

function isForwardCollinear(a: Pt, b: Pt, c: Pt): boolean {
  const { cross, dot } = crossAndDotSigns(b.x - a.x, b.y - a.y, c.x - b.x, c.y - b.y);
  return cross === 0 && dot > 0;
}

function dedupClosed<T extends Pt>(pts: readonly T[]): T[] {
  const out: T[] = [];
  for (const p of pts) {
    const prev = out[out.length - 1];
    if (!prev || prev.x !== p.x || prev.y !== p.y) out.push(p);
  }
  while (out.length > 1 && out[0]!.x === out[out.length - 1]!.x && out[0]!.y === out[out.length - 1]!.y) out.pop();
  return out;
}

function stripForwardCollinear(path: readonly Pt[]): Pt[] {
  const res: Pt[] = [];
  for (let i = 0; i < path.length; i++) {
    const pt = path[i]!;
    while (res.length >= 2 && isForwardCollinear(res[res.length - 2]!, res[res.length - 1]!, pt)) res.pop();
    res.push(pt);
  }
  let start = 0;
  while (res.length - start >= 3) {
    if (isForwardCollinear(res[res.length - 1]!, res[start]!, res[start + 1]!)) start++;
    else if (isForwardCollinear(res[res.length - 2]!, res[res.length - 1]!, res[start]!)) res.pop();
    else break;
  }
  return start > 0 ? res.slice(start) : res;
}

function segmentsIntersect(a0: Pt, a1: Pt, b0: Pt, b1: Pt): boolean {
  if (Math.max(a0.x, a1.x) < Math.min(b0.x, b1.x) || Math.max(b0.x, b1.x) < Math.min(a0.x, a1.x)) return false;
  if (Math.max(a0.y, a1.y) < Math.min(b0.y, b1.y) || Math.max(b0.y, b1.y) < Math.min(a0.y, a1.y)) return false;
  const c1 = crossAndDotSigns(a1.x - a0.x, a1.y - a0.y, b0.x - a0.x, b0.y - a0.y).cross;
  const c2 = crossAndDotSigns(a1.x - a0.x, a1.y - a0.y, b1.x - a0.x, b1.y - a0.y).cross;
  if ((c1 > 0 && c2 > 0) || (c1 < 0 && c2 < 0)) return false;
  const c3 = crossAndDotSigns(b1.x - b0.x, b1.y - b0.y, a0.x - b0.x, a0.y - b0.y).cross;
  const c4 = crossAndDotSigns(b1.x - b0.x, b1.y - b0.y, a1.x - b0.x, a1.y - b0.y).cross;
  return !((c3 > 0 && c4 > 0) || (c3 < 0 && c4 < 0));
}

function minSegDistSqGreaterThan(polyA: readonly Pt[], polyB: readonly Pt[], boxB: Box, minDistSq: number): boolean {
  const minDist = Math.sqrt(minDistSq);
  for (let i = 0, na = polyA.length; i < na; i++) {
    const a0 = polyA[i]!,
      a1 = polyA[(i + 1) % na]!;
    const ax0 = Math.min(a0.x, a1.x) - minDist,
      ax1 = Math.max(a0.x, a1.x) + minDist;
    const ay0 = Math.min(a0.y, a1.y) - minDist,
      ay1 = Math.max(a0.y, a1.y) + minDist;
    if (ax1 < boxB.x0 || ax0 > boxB.x1 || ay1 < boxB.y0 || ay0 > boxB.y1) continue;
    for (let j = 0, nb = polyB.length; j < nb; j++) {
      const b0 = polyB[j]!,
        b1 = polyB[(j + 1) % nb]!;
      if (ax1 < Math.min(b0.x, b1.x) || ax0 > Math.max(b0.x, b1.x) || ay1 < Math.min(b0.y, b1.y) || ay0 > Math.max(b0.y, b1.y)) continue;
      if (segmentsIntersect(a0, a1, b0, b1)) return false;
      const d2 = Math.min(
        distPointSegSq(a0.x, a0.y, b0.x, b0.y, b1.x, b1.y),
        distPointSegSq(a1.x, a1.y, b0.x, b0.y, b1.x, b1.y),
        distPointSegSq(b0.x, b0.y, a0.x, a0.y, a1.x, a1.y),
        distPointSegSq(b1.x, b1.y, a0.x, a0.y, a1.x, a1.y)
      );
      if (d2 <= minDistSq) return false;
    }
  }
  return true;
}

/** Verify a single non-degenerate loop is strictly convex with total turning angle ±2π matching `!pathsReversed`. */
function convexOutwardCandidate(path: Pt[], pathsReversed: boolean): Pt[] | null {
  if (areaD(path) === 0) return null;
  const stripped = stripForwardCollinear(path);
  const n = stripped.length;
  if (n < 3) return null;
  const wantPositive = !pathsReversed;
  let turnAngle = 0;
  for (let j = 0; j < n; j++) {
    const prevPt = stripped[(j + n - 1) % n]!,
      curr = stripped[j]!,
      nextPt = stripped[(j + 1) % n]!;
    const { cross, angle } = crossAndDotSigns(curr.x - prevPt.x, curr.y - prevPt.y, nextPt.x - curr.x, nextPt.y - curr.y);
    if (wantPositive ? cross <= 0 : cross >= 0) return null;
    turnAngle += angle;
  }
  return Math.abs(turnAngle - (wantPositive ? 2 * Math.PI : -2 * Math.PI)) > 1e-6 ? null : stripped;
}

/**
 * Exact inward miter bypass for a single strictly convex integer-grid polygon.
 * Validates strict convexity, non-hairpin angles (`cosA > -0.999`), pre-rounding floating-point
 * edge forward-alignment and winding, AND post-rounding `cleanOut` length, edge collapse/flip,
 * strict convexity, and non-zero same-sign area. Returns `null` on any failure to fall through to `Clipper64`.
 */
function convexInwardCandidate(path: Pt[], pathsReversed: boolean, groupDelta: number): Pt[] | null {
  const origArea = areaD(path);
  if (origArea === 0) return null;
  const stripped = stripForwardCollinear(path);
  const n = stripped.length;
  if (n < 3) return null;

  const ex = new Float64Array(n),
    ey = new Float64Array(n),
    nx = new Float64Array(n),
    ny = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p1 = stripped[i]!,
      p2 = stripped[(i + 1) % n]!;
    const dx = p2.x - p1.x,
      dy = p2.y - p1.y,
      l = Math.hypot(dx, dy);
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
  for (let j = 0, prev = n - 1; j < n; prev = j++) {
    const { cross, angle } = crossAndDotSigns(ex[prev]!, ey[prev]!, ex[j]!, ey[j]!);
    if (wantPositive ? cross <= 0 : cross >= 0) return null;
    turnAngle += angle;
    const cosA = nx[j]! * nx[prev]! + ny[j]! * ny[prev]!;
    if (!(cosA > -0.999)) return null;
    const q = groupDelta / (cosA + 1);
    const pt = stripped[j]!;
    const vx = pt.x + (nx[prev]! + nx[j]!) * q,
      vy = pt.y + (ny[prev]! + ny[j]!) * q;
    if (!Number.isFinite(vx) || !Number.isFinite(vy)) return null;
    floatVerts[j] = { x: vx, y: vy };
  }
  if (Math.abs(turnAngle - expectedTurn) > 1e-6) return null;

  for (let j = 0; j < n; j++) {
    const v0 = floatVerts[j]!,
      v1 = floatVerts[(j + 1) % n]!;
    const edx = v1.x - v0.x,
      edy = v1.y - v0.y;
    if (!(edx * edx + edy * edy > 0) || !(edx * ex[j]! + edy * ey[j]! > 0)) return null;
  }
  const floatArea = areaD(floatVerts);
  if (floatArea === 0 || Math.sign(floatArea) !== Math.sign(origArea)) return null;

  type IndexedPt = Pt & { idx: number };
  const rounded: IndexedPt[] = floatVerts.map((v, j) => ({ x: Math.round(v.x), y: Math.round(v.y), idx: j }));
  for (let j = 0; j < n; j++) {
    const r0 = rounded[j]!,
      r1 = rounded[(j + 1) % n]!;
    const rdx = r1.x - r0.x,
      rdy = r1.y - r0.y;
    if ((rdx !== 0 || rdy !== 0) && !(rdx * ex[j]! + rdy * ey[j]! > 0)) return null;
  }

  const deduped = dedupClosed(rounded);
  if (deduped.length < 3) return null;

  const cleanOut = stripForwardCollinear(deduped) as IndexedPt[];
  const m = cleanOut.length;
  if (m < 3) return null;

  let outTurn = 0;
  for (let k = 0; k < m; k++) {
    const prevPt = cleanOut[(k + m - 1) % m]!,
      curr = cleanOut[k]!,
      nextPt = cleanOut[(k + 1) % m]!;
    const edx = nextPt.x - curr.x,
      edy = nextPt.y - curr.y;
    if (!(edx * edx + edy * edy > 0)) return null;
    const orig0 = stripped[curr.idx]!,
      orig1 = stripped[nextPt.idx]!;
    if (!(crossAndDotSigns(edx, edy, orig1.x - orig0.x, orig1.y - orig0.y).dot > 0)) return null;
    const { cross, angle } = crossAndDotSigns(curr.x - prevPt.x, curr.y - prevPt.y, edx, edy);
    if (wantPositive ? cross <= 0 : cross >= 0) return null;
    outTurn += angle;
  }
  if (Math.abs(outTurn - expectedTurn) > 1e-6) return null;
  const outArea = areaD(cleanOut);
  if (outArea === 0 || Math.sign(outArea) !== Math.sign(origArea)) return null;
  return cleanOut.map(pt => ({ x: pt.x, y: pt.y }));
}

function offsetSinglePath(path: readonly Pt[], cfg: OffsetCfg): Pt[] {
  const { groupDelta, absDelta, stepsPerRad, stepCos, stepSin, collapseTol } = cfg;
  const cnt = path.length;
  const nx = new Float64Array(cnt),
    ny = new Float64Array(cnt),
    len = new Float64Array(cnt);
  for (let i = 0; i < cnt; i++) {
    const p1 = path[i]!,
      p2 = path[(i + 1) % cnt]!;
    const dx = p2.x - p1.x,
      dy = p2.y - p1.y,
      l = Math.hypot(dx, dy);
    len[i] = l;
    nx[i] = dy / l;
    ny[i] = -dx / l;
  }
  const out: Pt[] = [];
  let lastX = NaN,
    lastY = NaN;
  const pushPt = (x: number, y: number) => {
    if (x !== lastX || y !== lastY) {
      out.push({ x, y });
      lastX = x;
      lastY = y;
    }
  };
  let inCollapse = false,
    collapseX = 0,
    collapseY = 0;
  let pendingEndPt: Pt | null = null,
    pendingEndP1x = 0,
    pendingEndP1y = 0,
    pendingEndP3x = 0,
    pendingEndP3y = 0;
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
  for (let j = 0, prev = cnt - 1; j < cnt; prev = j++) {
    const nkx = nx[prev]!,
      nky = ny[prev]!,
      njx = nx[j]!,
      njy = ny[j]!;
    let sinA = njy * nkx - nky * njx;
    const cosA = njx * nkx + njy * nky;
    if (sinA > 1) sinA = 1;
    else if (sinA < -1) sinA = -1;
    const pt = path[j]!;
    if (cosA > -0.999 && sinA * groupDelta < 0) {
      const miterInset = absDelta * (Math.abs(sinA) / (1 + cosA));
      if (cosA > 0.99 && miterInset < 0.45 * Math.min(len[prev]!, len[j]!)) {
        flushCollapse();
        const q = groupDelta / (cosA + 1);
        pushPt(Math.round(pt.x + (nkx + njx) * q), Math.round(pt.y + (nky + njy) * q));
      } else {
        const p1x = Math.round(pt.x + nkx * groupDelta),
          p1y = Math.round(pt.y + nky * groupDelta);
        const p3x = Math.round(pt.x + njx * groupDelta),
          p3y = Math.round(pt.y + njy * groupDelta);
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
      let ox = nkx * groupDelta,
        oy = nky * groupDelta;
      pushPt(Math.round(pt.x + ox), Math.round(pt.y + oy));
      const steps = Math.ceil(stepsPerRad * Math.abs(Math.atan2(sinA, cosA)));
      for (let s = 1; s < steps; s++) {
        const nox = ox * stepCos - stepSin * oy;
        oy = ox * stepSin + stepCos * oy;
        ox = nox;
        pushPt(Math.round(pt.x + ox), Math.round(pt.y + oy));
      }
      pushPt(Math.round(pt.x + njx * groupDelta), Math.round(pt.y + njy * groupDelta));
    }
  }
  flushCollapse();
  return out;
}

function buildConvexOutwardLoop(path: Pt[], expectedReversed: boolean, cfg: OffsetCfg): Pt[] | null {
  const stripped = convexOutwardCandidate(path, expectedReversed);
  if (!stripped) return null;
  const cleanOut = stripForwardCollinear(dedupClosed(offsetSinglePath(stripped, cfg)));
  if (cleanOut.length < 3) return null;
  const a = areaD(cleanOut);
  return a === 0 || a < 0 !== expectedReversed ? null : cleanOut;
}

function partitionComponents(intPaths: Pt[][], pad: number): Pt[][][] {
  const n = intPaths.length,
    boxes = intPaths.map(pathBounds),
    margin = 2 * pad;
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => boxes[a]!.x0 - boxes[b]!.x0);
  const parent = Int32Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) x = parent[x] = parent[parent[x]!]!;
    return x;
  };
  for (let oi = 0; oi < n; oi++) {
    const i = order[oi]!,
      bi = boxes[i]!,
      maxX = bi.x1 + margin;
    for (let oj = oi + 1; oj < n; oj++) {
      const j = order[oj]!,
        bj = boxes[j]!;
      if (bj.x0 > maxX) break;
      if (bi.y0 <= bj.y1 + margin && bi.y1 >= bj.y0 - margin) {
        const ri = find(i),
          rj = find(j);
        if (ri !== rj) parent[rj] = ri;
      }
    }
  }
  const groups = new Map<number, Pt[][]>();
  for (let i = 0; i < n; i++) {
    const r = find(i),
      list = groups.get(r);
    if (list) list.push(intPaths[i]!);
    else groups.set(r, [intPaths[i]!]);
  }
  return [...groups.values()];
}

function validateNested(outer: Pt[], holes: Pt[][], minDistSq: number, requireDisjointBoxes: boolean): boolean {
  const outerBox = pathBounds(outer);
  const pad = Math.sqrt(minDistSq);
  const holeBoxes: Box[] = [];
  for (let i = 0; i < holes.length; i++) {
    const hole = holes[i]!,
      hb = pathBounds(hole);
    if (hb.x0 <= outerBox.x0 + pad || hb.x1 >= outerBox.x1 - pad || hb.y0 <= outerBox.y0 + pad || hb.y1 >= outerBox.y1 - pad) return false;
    for (const v of hole) if (pointInPolygon(v, outer) !== PointInPolygonResult.IsInside) return false;
    if (!minSegDistSqGreaterThan(outer, hole, hb, minDistSq)) return false;
    for (let k = 0; k < i; k++) {
      const prev = holes[k]!,
        pb = holeBoxes[k]!;
      const overlap = hb.x0 <= pb.x1 && hb.x1 >= pb.x0 && hb.y0 <= pb.y1 && hb.y1 >= pb.y0;
      if (requireDisjointBoxes && overlap) return false;
      if (
        overlap &&
        (pointInPolygon(hole[0]!, prev) !== PointInPolygonResult.IsOutside ||
          pointInPolygon(prev[0]!, hole) !== PointInPolygonResult.IsOutside)
      )
        return false;
      if (!minSegDistSqGreaterThan(prev, hole, hb, minDistSq)) return false;
    }
    holeBoxes.push(hb);
  }
  return true;
}

function tryFastComponent(comp: Pt[][], pathsReversed: boolean, sDelta: number, cfg: OffsetCfg): Pt[][] | null {
  if (comp.length === 1) {
    const loop = comp[0]!;
    const a = areaD(loop);
    if (a === 0 || a < 0 !== pathsReversed) return null;
    const res = sDelta < 0 ? convexInwardCandidate(loop, pathsReversed, cfg.groupDelta) : buildConvexOutwardLoop(loop, pathsReversed, cfg);
    return res ? [res] : null;
  }

  let outer: Pt[] | null = null;
  const holes: Pt[][] = [];
  for (const loop of comp) {
    const a = areaD(loop);
    if (a === 0) return null;
    if (a < 0 === pathsReversed) {
      if (outer !== null) return null;
      outer = loop;
    } else holes.push(loop);
  }
  if (!outer || holes.length === 0) return null;

  const offsetOuter =
    sDelta < 0 ? convexInwardCandidate(outer, pathsReversed, cfg.groupDelta) : buildConvexOutwardLoop(outer, pathsReversed, cfg);
  if (!offsetOuter) return null;

  const offsetHoles: Pt[][] = [];
  for (const hole of holes) {
    const offsetHole =
      sDelta < 0 ? buildConvexOutwardLoop(hole, !pathsReversed, cfg) : convexInwardCandidate(hole, !pathsReversed, cfg.groupDelta);
    if (!offsetHole) return null;
    offsetHoles.push(offsetHole);
  }
  if (sDelta > 0 && !validateNested(outer, holes, 0, false)) return null;
  return validateNested(offsetOuter, offsetHoles, 4, true) ? [offsetOuter, ...offsetHoles] : null;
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
  const stepAngle = (2 * Math.PI) / stepsPer360;

  const intPaths: Pt[][] = [];
  for (const path of paths) {
    const cleaned = dedupClosed(path.map(pt => ({ x: Math.round(pt.x * scale), y: Math.round(pt.y * scale) })));
    if (cleaned.length >= 3) intPaths.push(cleaned);
  }
  if (!intPaths.length) return [];

  // Match ClipperOffset.getLowestPathInfo to determine whether the group's outer contour is reversed.
  let lowY = -Infinity,
    lowX = Infinity,
    pathsReversed = false;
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
  const cfg: OffsetCfg = {
    groupDelta,
    absDelta,
    stepsPerRad: stepsPer360 / (2 * Math.PI),
    stepCos: Math.cos(stepAngle),
    stepSin: groupDelta < 0 ? -Math.sin(stepAngle) : Math.sin(stepAngle),
    // Tight collapse guard: only genuine matching-radius arcs collapse within discretization error;
    // coarse screening tolerances must not collapse tighter fillets into positive self-intersection slivers.
    collapseTol: Math.max(2, Math.min(10, tolerance * scale)),
  };

  const fastOut: Pt[][] = [],
    clipperIn: Pt[][] = [];
  const comps = intPaths.length === 1 ? [intPaths] : partitionComponents(intPaths, absDelta + 2);
  for (const comp of comps) {
    const fast = tryFastComponent(comp, pathsReversed, sDelta, cfg);
    if (fast) fastOut.push(...fast);
    else clipperIn.push(...comp);
  }

  if (clipperIn.length > 0) {
    const clipper = new Clipper64();
    clipper.preserveCollinear = false;
    clipper.reverseSolution = pathsReversed;
    clipper.addSubject(clipperIn.map(p => offsetSinglePath(p, cfg)));
    const sol: Pt[][] = [];
    clipper.execute(ClipType.Union, pathsReversed ? FillRule.Negative : FillRule.Positive, sol);
    fastOut.push(...sol);
  }
  return fastOut.map(p => p.map(pt => ({ x: pt.x / scale, y: pt.y / scale })));
}
