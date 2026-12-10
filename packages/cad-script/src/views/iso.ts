import { pointInPolygon, placePoint, rotateVector, type CadPoint } from '@wbcnc/cad';
import { intersectPaths, unionPaths } from '@wbcnc/cam';
import { svgNumber as n, svgText, type CadViewBody } from './geometry';
import type { CadDrawing } from './render';

type Vec3 = [number, number, number];
type Vec2 = [number, number];

const dot3 = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub3 = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add3 = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale3 = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const cross3 = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit3 = (v: Vec3): Vec3 => {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
};

// Front-left-top (-X, -Y, +Z) camera looking toward origin so front, left, and top/roof faces are all clearly visible.
const TO_EYE = unit3([-0.82, -1.0, 0.72]);
const CAM_RIGHT = unit3(cross3([0, 0, 1], TO_EYE));
const CAM_UP = cross3(TO_EYE, CAM_RIGHT);

const KEY_LIGHT = unit3([-0.45, -0.75, 0.9]);
const FILL_LIGHT = unit3([0.6, -0.3, 0.4]);

const WOOD_PALETTE: readonly [number, number, number][] = [
  [222, 188, 144], // warm birch
  [206, 166, 118], // honey oak
  [232, 204, 164], // pale maple
  [192, 149, 104], // light walnut
  [216, 178, 136], // beech
  [226, 194, 148], // pine
  [198, 158, 118], // alder
  [212, 170, 128], // cedar
];

const project = (p: Vec3): { uv: Vec2; depth: number } => ({
  uv: [dot3(p, CAM_RIGHT), dot3(p, CAM_UP)],
  depth: dot3(p, TO_EYE),
});

function shadeColor(base: readonly [number, number, number], normal: Vec3, scale = 1): string {
  const diffuse = Math.max(0, dot3(normal, KEY_LIGHT)) * 0.42 + Math.max(0, dot3(normal, FILL_LIGHT)) * 0.14;
  const factor = (0.56 + diffuse) * scale;
  const clamp = (c: number) => Math.max(0, Math.min(255, Math.round(c * factor)));
  return `rgb(${clamp(base[0])},${clamp(base[1])},${clamp(base[2])})`;
}

function signedArea(points: readonly CadPoint[]): number {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    area += a.x * b.y - b.x * a.y;
  }
  return area * 0.5;
}

function signedArea2d(points: readonly Vec2[]): number {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i]!;
    const b = points[(i + 1) % points.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area * 0.5;
}

function normalizeLoop(points: readonly CadPoint[], wantCcw: boolean): CadPoint[] {
  const deduped: CadPoint[] = [];
  for (const p of points) {
    const prev = deduped.at(-1);
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-7) deduped.push(p);
  }
  if (deduped.length > 1 && Math.hypot(deduped[0]!.x - deduped.at(-1)!.x, deduped[0]!.y - deduped.at(-1)!.y) <= 1e-7) {
    deduped.pop();
  }
  if (deduped.length < 3) return [];
  const simplified: CadPoint[] = [];
  for (let i = 0; i < deduped.length; i++) {
    const prev = deduped[(i - 1 + deduped.length) % deduped.length]!;
    const curr = deduped[i]!;
    const next = deduped[(i + 1) % deduped.length]!;
    const ax = curr.x - prev.x;
    const ay = curr.y - prev.y;
    const bx = next.x - curr.x;
    const by = next.y - curr.y;
    const la = Math.hypot(ax, ay);
    const lb = Math.hypot(bx, by);
    if (la > 1e-9 && lb > 1e-9 && Math.abs(ax * by - ay * bx) <= 1e-6 * la * lb && ax * bx + ay * by > 0) continue;
    simplified.push(curr);
  }
  if (simplified.length < 3) return [];
  const area = signedArea(simplified);
  if ((wantCcw && area < 0) || (!wantCcw && area > 0)) return [...simplified].reverse();
  return simplified;
}

function sharpCorners(loop: readonly CadPoint[]): boolean[] {
  return loop.map((curr, i) => {
    const prev = loop[(i - 1 + loop.length) % loop.length]!;
    const next = loop[(i + 1) % loop.length]!;
    const ax = curr.x - prev.x;
    const ay = curr.y - prev.y;
    const bx = next.x - curr.x;
    const by = next.y - curr.y;
    const la = Math.hypot(ax, ay) || 1;
    const lb = Math.hypot(bx, by) || 1;
    // Crease threshold (~12 deg): avoid dark vertical stripes across tessellated circle/fillet arcs.
    return (ax * bx + ay * by) / (la * lb) < 0.978;
  });
}

interface IsoFace {
  bodyName: string;
  kind: 'cap' | 'side';
  wasSplit?: boolean;
  splitDepth?: number;
  outer3d: Vec3[];
  holes3d: Vec3[][];
  sharpEdges3d: [Vec3, Vec3][];
  outer2d: Vec2[];
  holes2d: Vec2[][];
  bbox2d: [number, number, number, number];
  pts3d: Vec3[];
  normal: Vec3;
  planeD: number;
  eyeDotNormal: number;
  minDepth: number;
  maxDepth: number;
  avgDepth: number;
  fill: string;
  sharpEdges2d?: [Vec2, Vec2][];
}

function bboxOf(points: readonly Vec2[]): [number, number, number, number] {
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  for (const [u, v] of points) {
    if (u < minU) minU = u;
    if (v < minV) minV = v;
    if (u > maxU) maxU = u;
    if (v > maxV) maxV = v;
  }
  return [minU, minV, maxU, maxV];
}

function bboxOverlap2d(a: IsoFace, b: IsoFace): boolean {
  return !(
    a.bbox2d[2] <= b.bbox2d[0] + 1e-3 ||
    b.bbox2d[2] <= a.bbox2d[0] + 1e-3 ||
    a.bbox2d[3] <= b.bbox2d[1] + 1e-3 ||
    b.bbox2d[3] <= a.bbox2d[1] + 1e-3
  );
}

function pointStrictlyInPoly2d(p: Vec2, poly: readonly Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!;
    const b = poly[j]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;
    if (lenSq > 1e-12) {
      const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
      const dist = Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
      if (dist <= 1e-3) return false;
    }
    if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) {
      inside = !inside;
    }
  }
  return inside;
}

function segmentsProperlyCross2d(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  const sx = d[0] - c[0];
  const sy = d[1] - c[1];
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) <= 1e-9) return false;
  const qpx = c[0] - a[0];
  const qpy = c[1] - a[1];
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * ry - qpy * rx) / denom;
  return t > 1e-4 && t < 1 - 1e-4 && u > 1e-4 && u < 1 - 1e-4;
}

function polygonsOverlap2d(a: IsoFace, b: IsoFace): boolean {
  if (!bboxOverlap2d(a, b)) return false;
  const polyA = a.outer2d;
  const polyB = b.outer2d;
  for (let i = 0; i < polyA.length; i++) {
    const p = polyA[i]!;
    const next = polyA[(i + 1) % polyA.length]!;
    if (pointStrictlyInPoly2d(p, polyB) || pointStrictlyInPoly2d([(p[0] + next[0]) * 0.5, (p[1] + next[1]) * 0.5], polyB)) {
      return true;
    }
  }
  for (let i = 0; i < polyB.length; i++) {
    const p = polyB[i]!;
    const next = polyB[(i + 1) % polyB.length]!;
    if (pointStrictlyInPoly2d(p, polyA) || pointStrictlyInPoly2d([(p[0] + next[0]) * 0.5, (p[1] + next[1]) * 0.5], polyA)) {
      return true;
    }
  }
  for (let i = 0; i < polyA.length; i++) {
    const a0 = polyA[i]!;
    const a1 = polyA[(i + 1) % polyA.length]!;
    for (let j = 0; j < polyB.length; j++) {
      if (segmentsProperlyCross2d(a0, a1, polyB[j]!, polyB[(j + 1) % polyB.length]!)) return true;
    }
  }
  return false;
}

function toClipperPaths2d(face: IsoFace): CadPoint[][] {
  const outer = face.outer2d.map(([x, y]) => ({ x, y }));
  const flip = signedArea(outer) < 0;
  const normOuter = flip ? [...outer].reverse() : outer;
  const holes = face.holes2d.map(loop => {
    const pts = loop.map(([x, y]) => ({ x, y }));
    return flip ? [...pts].reverse() : pts;
  });
  return [normOuter, ...holes];
}

function intersectFaces2d(a: IsoFace, b: IsoFace): CadPoint[][] {
  const overlap = intersectPaths(toClipperPaths2d(a), toClipperPaths2d(b));
  const area = overlap.reduce((sum, loop) => sum + signedArea(loop), 0);
  if (Math.abs(area) <= 1e-3) return [];
  return overlap.filter(loop => Math.abs(signedArea(loop)) > 1e-4);
}

/** Ray depth `t` along `TO_EYE` from `(u, v)` on the view plane onto `face`'s 3D plane. */
function rayDepthAt(face: IsoFace, u: number, v: number): number {
  const p0x = u * CAM_RIGHT[0] + v * CAM_UP[0];
  const p0y = u * CAM_RIGHT[1] + v * CAM_UP[1];
  const p0z = u * CAM_RIGHT[2] + v * CAM_UP[2];
  const nDotP0 = face.normal[0] * p0x + face.normal[1] * p0y + face.normal[2] * p0z;
  return (face.planeD - nDotP0) / face.eyeDotNormal;
}

function halfSpaceRange(pts: readonly Vec3[], normal: Vec3, planeD: number): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (const p of pts) {
    const d = dot3(normal, p) - planeD;
    if (d < min) min = d;
    if (d > max) max = d;
  }
  return [min, max];
}

function clipSegmentByHalfPlane(a: Vec3, b: Vec3, normal: Vec3, planeD: number, side: 1 | -1): [Vec3, Vec3] | null {
  const eps = 1e-5;
  const da = (dot3(normal, a) - planeD) * side;
  const db = (dot3(normal, b) - planeD) * side;
  if ((da < -eps && db <= eps) || (db < -eps && da <= eps)) return null;
  let p = a;
  let q = b;
  if (da < -eps && db > eps) {
    const t = Math.max(0, Math.min(1, da / (da - db)));
    p = add3(a, scale3(sub3(b, a), t));
  } else if (db < -eps && da > eps) {
    const t = Math.max(0, Math.min(1, da / (da - db)));
    q = add3(a, scale3(sub3(b, a), t));
  }
  if (Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) <= 1e-5) return null;
  return [p, q];
}

function splitFaceByPlane(face: IsoFace, splitter: IsoFace): IsoFace[] {
  const e1 = unit3(cross3(face.normal, Math.abs(face.normal[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0]));
  const e2 = cross3(face.normal, e1);
  const origin = face.outer3d[0]!;
  const toPlane2d = (p: Vec3): CadPoint => {
    const d = sub3(p, origin);
    return { x: dot3(d, e1), y: dot3(d, e2) };
  };
  const toWorld3d = (p: CadPoint): Vec3 => add3(origin, add3(scale3(e1, p.x), scale3(e2, p.y)));

  const outerRaw = face.outer3d.map(toPlane2d);
  const flip = signedArea(outerRaw) < 0;
  const outer2d = normalizeLoop(outerRaw, true);
  if (!outer2d.length) return [face];
  const holes2d = face.holes3d
    .map(h => {
      const pts = h.map(toPlane2d);
      const wantCcw = flip ? signedArea(pts) < 0 : signedArea(pts) > 0;
      return normalizeLoop(pts, wantCcw);
    })
    .filter(h => h.length >= 3);

  const cx = dot3(splitter.normal, e1);
  const cy = dot3(splitter.normal, e2);
  const c0 = dot3(splitter.normal, origin) - splitter.planeD;
  const len = Math.hypot(cx, cy);
  if (len <= 1e-6) return [face];
  const nx = cx / len;
  const ny = cy / len;
  const d0 = c0 / len;
  const tx = -ny;
  const ty = nx;
  const px0 = -d0 * nx;
  const py0 = -d0 * ny;

  let maxR = 100;
  for (const p of outer2d) maxR = Math.max(maxR, Math.hypot(p.x - px0, p.y - py0) + 100);

  const posRect: CadPoint[] = normalizeLoop(
    [
      { x: px0 - maxR * tx, y: py0 - maxR * ty },
      { x: px0 + maxR * tx, y: py0 + maxR * ty },
      { x: px0 + maxR * tx + maxR * nx, y: py0 + maxR * ty + maxR * ny },
      { x: px0 - maxR * tx + maxR * nx, y: py0 - maxR * ty + maxR * ny },
    ],
    true
  );
  const negRect: CadPoint[] = normalizeLoop(
    [
      { x: px0 + maxR * tx, y: py0 + maxR * ty },
      { x: px0 - maxR * tx, y: py0 - maxR * ty },
      { x: px0 - maxR * tx - maxR * nx, y: py0 - maxR * ty - maxR * ny },
      { x: px0 + maxR * tx - maxR * nx, y: py0 + maxR * ty - maxR * ny },
    ],
    true
  );

  const subject = [outer2d, ...holes2d];
  const result: IsoFace[] = [];
  const nextDepth = (face.splitDepth ?? 0) + 1;

  for (const [side, clipRect] of [
    [1, posRect],
    [-1, negRect],
  ] as const) {
    const clipped = intersectPaths(subject, [clipRect]);
    const outers = clipped.filter(loop => signedArea(loop) > 1e-4).map(loop => normalizeLoop(loop, true));
    const holes = clipped.filter(loop => signedArea(loop) < -1e-4).map(loop => normalizeLoop(loop, false));
    if (!outers.length) continue;

    const sideEdges = face.sharpEdges3d
      .map(([a, b]) => clipSegmentByHalfPlane(a, b, splitter.normal, splitter.planeD, side))
      .filter((edge): edge is [Vec3, Vec3] => edge !== null);

    for (const outer of outers) {
      if (!outer.length) continue;
      const myHoles = holes.filter(hole => hole[0] && pointInPolygon(hole[0], outer));
      const myEdges =
        outers.length === 1
          ? sideEdges
          : sideEdges.filter(([a, b]) => {
              const mid = toPlane2d(scale3(add3(a, b), 0.5));
              return (
                pointInPolygon(mid, outer) ||
                outer.some((v, idx) => {
                  const nxt = outer[(idx + 1) % outer.length]!;
                  const ex = nxt.x - v.x;
                  const ey = nxt.y - v.y;
                  const l2 = ex * ex + ey * ey || 1;
                  const t = Math.max(0, Math.min(1, ((mid.x - v.x) * ex + (mid.y - v.y) * ey) / l2));
                  return Math.hypot(mid.x - (v.x + t * ex), mid.y - (v.y + t * ey)) < 0.05;
                })
              );
            });
      const built = makeFaceWithFill(
        face.bodyName,
        face.kind,
        outer.map(toWorld3d),
        myHoles.map(h => h.map(toWorld3d)),
        face.normal,
        face.fill,
        myEdges,
        true,
        nextDepth
      );
      if (built) result.push(built);
    }
  }
  return result.length ? result : [face];
}

function splitStraddlingFaces(faces: readonly IsoFace[]): IsoFace[] {
  const work = [...faces];
  const maxFaces = Math.max(256, faces.length * 8);
  const maxSplitDepth = 6;

  for (let i = 0; i < work.length && work.length < maxFaces; i++) {
    let a = work[i]!;
    for (let j = i + 1; j < work.length && work.length < maxFaces; j++) {
      const b = work[j]!;
      if (!bboxOverlap2d(a, b)) continue;
      if (Math.abs(dot3(a.normal, b.normal)) >= 1 - 1e-4) continue;
      if (a.maxDepth <= b.minDepth + 1e-3 || b.maxDepth <= a.minDepth + 1e-3) continue;

      const [aMin, aMax] = halfSpaceRange(a.pts3d, b.normal, b.planeD);
      if (!(aMin < -1e-3 && aMax > 1e-3)) continue;
      const [bMin, bMax] = halfSpaceRange(b.pts3d, a.normal, a.planeD);
      if (!(bMin < -1e-3 && bMax > 1e-3)) continue;

      const overlap = intersectFaces2d(a, b);
      if (!overlap.length) continue;
      let minDelta = Infinity;
      let maxDelta = -Infinity;
      for (const loop of overlap) {
        for (const pt of loop) {
          const delta = rayDepthAt(a, pt.x, pt.y) - rayDepthAt(b, pt.x, pt.y);
          if (delta < minDelta) minDelta = delta;
          if (delta > maxDelta) maxDelta = delta;
        }
      }
      if (!(minDelta < -1e-3 && maxDelta > 1e-3)) continue;

      const aDepth = a.splitDepth ?? 0;
      const bDepth = b.splitDepth ?? 0;
      if (aDepth >= maxSplitDepth && bDepth >= maxSplitDepth) continue;

      // Prefer splitting the face without holes or with lower split depth so mortised walls stay intact when possible.
      const splitAFirst =
        aDepth >= maxSplitDepth
          ? false
          : bDepth >= maxSplitDepth
            ? true
            : a.holes3d.length !== b.holes3d.length
              ? a.holes3d.length < b.holes3d.length
              : aDepth <= bDepth;

      const [firstTarget, firstSplitter, secondTarget, secondSplitter] = splitAFirst ? [a, b, b, a] : [b, a, a, b];
      let pieces = splitFaceByPlane(firstTarget, firstSplitter);
      let splitTargetIsA = splitAFirst;
      if (pieces.length <= 1 && (secondTarget.splitDepth ?? 0) < maxSplitDepth) {
        pieces = splitFaceByPlane(secondTarget, secondSplitter);
        splitTargetIsA = !splitAFirst;
      }
      if (pieces.length <= 1) continue;

      if (splitTargetIsA) {
        work[i] = pieces[0]!;
        for (let k = 1; k < pieces.length; k++) work.push(pieces[k]!);
        a = work[i]!;
        j = i;
      } else {
        work[j] = pieces[0]!;
        for (let k = 1; k < pieces.length; k++) work.push(pieces[k]!);
        j--;
      }
    }
  }
  return work;
}

/** Returns -1 if `a` must draw before `b`, +1 if `b` must draw before `a`, or 0 when coplanar/disjoint. */
function comparePlaneOrder(a: IsoFace, b: IsoFace): -1 | 0 | 1 {
  if (!polygonsOverlap2d(a, b)) return 0;
  if (a.maxDepth <= b.minDepth + 1e-3) return -1;
  if (b.maxDepth <= a.minDepth + 1e-3) return 1;
  const eps = 1e-3;
  const [aMin, aMax] = halfSpaceRange(a.pts3d, b.normal, b.planeD);
  if (aMax <= eps && aMin < -eps) return -1;
  if (aMin >= -eps && aMax > eps) return 1;

  const [bMin, bMax] = halfSpaceRange(b.pts3d, a.normal, a.planeD);
  if (bMin >= -eps && bMax > eps) return -1;
  if (bMax <= eps && bMin < -eps) return 1;

  const overlap = intersectFaces2d(a, b);
  if (!overlap.length) return 0;
  let minDelta = Infinity;
  let maxDelta = -Infinity;
  for (const loop of overlap) {
    for (const pt of loop) {
      const delta = rayDepthAt(a, pt.x, pt.y) - rayDepthAt(b, pt.x, pt.y);
      if (delta < minDelta) minDelta = delta;
      if (delta > maxDelta) maxDelta = delta;
    }
  }
  if (minDelta >= -eps && maxDelta > eps) return 1;
  if (maxDelta <= eps && minDelta < -eps) return -1;
  return 0;
}

function sortFacesBackToFront(rawFaces: readonly IsoFace[]): IsoFace[] {
  const faces = splitStraddlingFaces(rawFaces);
  const count = faces.length;
  if (count <= 1) return [...faces];
  const outgoing: number[][] = Array.from({ length: count }, () => []);
  const inDegree = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    for (let j = i + 1; j < count; j++) {
      const order = comparePlaneOrder(faces[i]!, faces[j]!);
      if (order < 0) {
        outgoing[i]!.push(j);
        inDegree[j]!++;
      } else if (order > 0) {
        outgoing[j]!.push(i);
        inDegree[i]!++;
      }
    }
  }
  const done = new Uint8Array(count);
  const ordered: IsoFace[] = [];
  for (let step = 0; step < count; step++) {
    let pick = -1;
    for (let i = 0; i < count; i++) {
      if (done[i] || inDegree[i]! > 0) continue;
      if (pick < 0 || faces[i]!.avgDepth < faces[pick]!.avgDepth) pick = i;
    }
    // Break any cycle (e.g. colliding/interpenetrating bodies) by deepest average view depth.
    if (pick < 0) {
      for (let i = 0; i < count; i++) {
        if (done[i]) continue;
        if (pick < 0 || faces[i]!.avgDepth < faces[pick]!.avgDepth) pick = i;
      }
    }
    done[pick] = 1;
    ordered.push(faces[pick]!);
    for (const next of outgoing[pick]!) inDegree[next]!--;
  }
  return ordered;
}

function boundaryEdgesOf(outer3d: readonly Vec3[], holes3d: readonly (readonly Vec3[])[]): [Vec3, Vec3][] {
  const edges: [Vec3, Vec3][] = [];
  for (const loop of [outer3d, ...holes3d]) {
    for (let i = 0; i < loop.length; i++) {
      edges.push([loop[i]!, loop[(i + 1) % loop.length]!]);
    }
  }
  return edges;
}

function makeFaceWithFill(
  bodyName: string,
  kind: IsoFace['kind'],
  outer3d: Vec3[],
  holes3d: Vec3[][],
  normal: Vec3,
  fill: string,
  sharpEdges3d: [Vec3, Vec3][],
  wasSplit = false,
  splitDepth = 0
): IsoFace | null {
  const eyeDotNormal = dot3(normal, TO_EYE);
  if (eyeDotNormal <= 1e-6) return null;
  const projectedOuter = outer3d.map(p => project(p));
  const outer2d = projectedOuter.map(p => p.uv);
  if (Math.abs(signedArea2d(outer2d)) < 1e-4) return null;
  const holes2d = holes3d.map(loop => loop.map(p => project(p).uv));
  const pts3d = [...outer3d, ...holes3d.flat()];
  const depths = pts3d.map(p => dot3(p, TO_EYE));
  const minDepth = Math.min(...depths);
  const maxDepth = Math.max(...depths);
  const avgDepth = depths.reduce((sum, d) => sum + d, 0) / depths.length;
  return {
    bodyName,
    kind,
    ...(wasSplit && { wasSplit }),
    ...(splitDepth && { splitDepth }),
    outer3d,
    holes3d,
    sharpEdges3d,
    outer2d,
    holes2d,
    bbox2d: bboxOf(outer2d),
    pts3d,
    normal,
    planeD: dot3(normal, outer3d[0]!),
    eyeDotNormal,
    minDepth,
    maxDepth,
    avgDepth,
    fill,
    sharpEdges2d: sharpEdges3d.map(([a, b]) => [project(a).uv, project(b).uv]),
  };
}

function makeFace(
  bodyName: string,
  kind: IsoFace['kind'],
  outer3d: Vec3[],
  holes3d: Vec3[][],
  normal: Vec3,
  baseColor: readonly [number, number, number],
  sharpEdges3d?: [Vec3, Vec3][],
  shadeScale = 1
): IsoFace | null {
  const edges = sharpEdges3d ?? boundaryEdgesOf(outer3d, holes3d);
  return makeFaceWithFill(bodyName, kind, outer3d, holes3d, normal, shadeColor(baseColor, normal, shadeScale), edges);
}

interface ClippedCut {
  side: 'top' | 'underside';
  through: boolean;
  from: number;
  to: number;
  zLow: number;
  zHigh: number;
  zFloor: number;
  zMouth: number;
  outers: CadPoint[][];
  islands: CadPoint[][];
}

function clipCutToFootprint(
  cut: NonNullable<CadViewBody['shape']['cuts']>[number],
  footprint: readonly CadPoint[][],
  thickness: number
): ClippedCut | null {
  const cutOuter = normalizeLoop(cut.outline, true);
  if (!cutOuter.length) return null;
  const cutIslands = (cut.islands ?? []).map(i => normalizeLoop(i, false)).filter(i => i.length >= 3);
  const clipped = intersectPaths([cutOuter, ...cutIslands], [...footprint]);
  const outers = clipped.filter(loop => signedArea(loop) > 1e-4).map(loop => normalizeLoop(loop, true));
  const islands = clipped.filter(loop => signedArea(loop) < -1e-4).map(loop => normalizeLoop(loop, false));
  if (!outers.length) return null;

  const from = Math.max(0, cut.from);
  const to = Math.min(thickness, cut.to);
  const through = cut.through || (from <= 1e-6 && to >= thickness - 1e-6);
  const zHigh = cut.side === 'top' ? thickness - from : through ? thickness : to;
  const zLow = cut.side === 'top' ? (through ? 0 : Math.max(0, thickness - to)) : from;
  if (zHigh - zLow <= 1e-6) return null;

  const zMouth = cut.side === 'top' ? zHigh : zLow;
  const zFloor = cut.side === 'top' ? zLow : zHigh;
  return { side: cut.side, through, from, to, zLow, zHigh, zFloor, zMouth, outers, islands };
}

function insideSolidFootprint(p: CadPoint, outline: readonly CadPoint[], holes: readonly (readonly CadPoint[])[]): boolean {
  return pointInPolygon(p, [...outline]) && !holes.some(hole => pointInPolygon(p, [...hole]));
}

function buildBodyFaces(body: CadViewBody, colorIndex: number, worldBounds: { min: Vec3; max: Vec3 }): IsoFace[] {
  const faces: IsoFace[] = [];
  const baseColor = WOOD_PALETTE[colorIndex % WOOD_PALETTE.length]!;
  const outline = normalizeLoop(body.shape.outline, true);
  if (!outline.length) return faces;
  const holes = body.shape.holes.map(hole => normalizeLoop(hole, false)).filter(hole => hole.length >= 3);
  const footprint = [outline, ...holes];
  const thickness = body.shape.thickness;
  const rot = body.placement?.rotation ?? [0, 0, 0, 1];
  const world = (p: CadPoint, z: number): Vec3 => placePoint(body.placement, [p.x, p.y, z]);
  const worldDir = (v: Vec3): Vec3 => unit3(rotateVector(rot, v));

  for (const p of outline) {
    for (const z of [0, thickness]) {
      const w = world(p, z);
      for (let axis = 0; axis < 3; axis++) {
        if (w[axis]! < worldBounds.min[axis]!) worldBounds.min[axis] = w[axis]!;
        if (w[axis]! > worldBounds.max[axis]!) worldBounds.max[axis] = w[axis]!;
      }
    }
  }

  const clippedCuts = (body.shape.cuts ?? [])
    .map(cut => clipCutToFootprint(cut, footprint, thickness))
    .filter((cut): cut is ClippedCut => cut !== null);

  // Top & underside caps (with profile holes, through cuts, and cap-reaching blind pocket openings punched out).
  for (const cap of [
    { z: thickness, side: 'top' as const, normal: worldDir([0, 0, 1]) },
    { z: 0, side: 'underside' as const, normal: worldDir([0, 0, -1]) },
  ]) {
    if (dot3(cap.normal, TO_EYE) <= 1e-6) continue;
    const capCuts = clippedCuts.filter(cut =>
      cut.through ? cut.from <= 1e-6 || cut.side !== cap.side : cut.side === cap.side && cut.from <= 1e-6
    );
    const cutHoleLoops: CadPoint[][] = [];
    if (capCuts.length) {
      const unioned = unionPaths(capCuts.flatMap(c => [...c.outers, ...c.islands]));
      for (const loop of unioned) {
        const area = signedArea(loop);
        if (area > 1e-4) cutHoleLoops.push(normalizeLoop(loop, false));
        else if (area < -1e-4) cutHoleLoops.push(normalizeLoop(loop, true));
      }
    }
    const allCapHoles = [...holes, ...cutHoleLoops].filter(loop => loop.length >= 3);
    const face = makeFace(
      body.name,
      'cap',
      outline.map(p => world(p, cap.z)),
      allCapHoles.map(hole => hole.map(p => world(p, cap.z))),
      cap.normal,
      baseColor
    );
    if (face) faces.push(face);
  }

  // Outer profile & profile hole side walls (z = 0..thickness).
  const emitSideWalls = (loop: readonly CadPoint[], z0: number, z1: number, checkNeighbor: boolean) => {
    const corners = sharpCorners(loop);
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!;
      const b = loop[(i + 1) % loop.length]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-7) continue;
      if (checkNeighbor) {
        const nx = dy / len;
        const ny = -dx / len;
        // Skip open edges where a cut runs off the part boundary into air.
        const probe = { x: (a.x + b.x) * 0.5 - nx * 0.01, y: (a.y + b.y) * 0.5 - ny * 0.01 };
        if (!insideSolidFootprint(probe, outline, holes)) continue;
      }
      const normal = worldDir([dy / len, -dx / len, 0]);
      if (dot3(normal, TO_EYE) <= 1e-6) continue;
      const a0 = world(a, z0);
      const b0 = world(b, z0);
      const b1 = world(b, z1);
      const a1 = world(a, z1);
      const edges: [Vec3, Vec3][] = [
        [a0, b0],
        [a1, b1],
      ];
      if (corners[i]) edges.push([a0, a1]);
      if (corners[(i + 1) % loop.length]) edges.push([b0, b1]);
      const face = makeFace(body.name, 'side', [a0, b0, b1, a1], [], normal, baseColor, edges);
      if (face) faces.push(face);
    }
  };

  for (const loop of [outline, ...holes]) emitSideWalls(loop, 0, thickness, false);

  // Cut cavity / pocket walls, islands, and blind pocket recessed floors.
  for (const cut of clippedCuts) {
    const capNormal = worldDir(cut.side === 'top' ? [0, 0, 1] : [0, 0, -1]);
    const capVisible = dot3(capNormal, TO_EYE) > 1e-6;
    if (!cut.through && !capVisible) continue;

    for (const cutOuter of cut.outers) {
      const cwLoop = normalizeLoop(cutOuter, false);
      if (cwLoop.length >= 3) emitSideWalls(cwLoop, cut.zLow, cut.zHigh, true);
    }
    for (const island of cut.islands) {
      const ccwIsland = normalizeLoop(island, true);
      if (ccwIsland.length >= 3) emitSideWalls(ccwIsland, cut.zLow, cut.zHigh, false);
    }

    if (!cut.through) {
      for (const floorOuter of cut.outers) {
        const floorIslands = cut.islands.filter(isl => isl[0] && pointInPolygon(isl[0], floorOuter));
        const deeperCuts = clippedCuts.filter(
          other =>
            other !== cut &&
            (other.through || other.side === cut.side) &&
            (cut.side === 'top'
              ? other.zLow < cut.zFloor - 1e-6 && other.zHigh >= cut.zFloor - 1e-6
              : other.zHigh > cut.zFloor + 1e-6 && other.zLow <= cut.zFloor + 1e-6)
        );
        const deeperHoles: CadPoint[][] = [];
        if (deeperCuts.length) {
          const floorRegion = [floorOuter, ...floorIslands];
          const deeperOnFloor = intersectPaths(
            deeperCuts.flatMap(d => [...d.outers, ...d.islands]),
            floorRegion
          );
          for (const loop of unionPaths(deeperOnFloor)) {
            const area = signedArea(loop);
            if (area > 1e-4) deeperHoles.push(normalizeLoop(loop, false));
            else if (area < -1e-4) deeperHoles.push(normalizeLoop(loop, true));
          }
        }
        const floorHoles = [...floorIslands, ...deeperHoles].filter(h => h.length >= 3);
        const floorFace = makeFace(
          body.name,
          'cap',
          floorOuter.map(p => world(p, cut.zFloor)),
          floorHoles.map(h => h.map(p => world(p, cut.zFloor))),
          capNormal,
          baseColor,
          undefined,
          0.84
        );
        if (floorFace) faces.push(floorFace);
      }
    }
  }

  return faces;
}

const loopPath = (loop: readonly Vec2[]): string => `${loop.map(([u, v], i) => `${i ? 'L' : 'M'}${n(u)} ${n(-v)}`).join('')}Z`;

/** Pure-TS shaded 3D isometric SVG view from front-left-top (-X, -Y, +Z), compatible with Node, Browser, and workerd. */
export function renderCadIsoView(bodies: readonly CadViewBody[]): CadDrawing {
  const worldBounds: { min: Vec3; max: Vec3 } = {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  };
  const faces = sortFacesBackToFront(bodies.flatMap((body, index) => buildBodyFaces(body, index, worldBounds)));
  const all2d = faces.flatMap(face => face.outer2d);
  const low: Vec2 = all2d.length ? [Math.min(...all2d.map(p => p[0])), Math.min(...all2d.map(p => p[1]))] : [0, 0];
  const high: Vec2 = all2d.length ? [Math.max(...all2d.map(p => p[0])), Math.max(...all2d.map(p => p[1]))] : [1, 1];
  const width = high[0] - low[0];
  const height = high[1] - low[1];
  const unit = Math.max(width, height) / 40;
  const margin = 3 * unit;
  const [sizeX, sizeY, sizeZ] = bodies.length
    ? ([0, 1, 2].map(i => n(worldBounds.max[i]! - worldBounds.min[i]!)) as [number, number, number])
    : [0, 0, 0];
  const title = `ISO · ${sizeX} × ${sizeY} × ${sizeZ} mm`;
  const caption = 'Shaded isometric view · front-left-top · mm';

  const renderedFaces = faces
    .map(face => {
      const bodyAttr = `data-body="${svgText(face.bodyName)}"`;
      const d = [face.outer2d, ...face.holes2d].map(loopPath).join(' ');
      if (face.kind === 'cap' && !face.wasSplit) {
        return `<g ${bodyAttr}><title>${svgText(face.bodyName)}</title><path class="iso-face iso-cap" d="${d}" fill="${face.fill}" fill-rule="evenodd" stroke="#2f261d" vector-effect="non-scaling-stroke" stroke-width="1.1" stroke-linejoin="round"/></g>`;
      }
      const edgeD = (face.sharpEdges2d ?? []).map(([a, b]) => `M${n(a[0])} ${n(-a[1])}L${n(b[0])} ${n(-b[1])}`).join('');
      const edgePath = edgeD
        ? `<path class="iso-edge" d="${edgeD}" fill="none" stroke="#2f261d" vector-effect="non-scaling-stroke" stroke-width="1.1" stroke-linecap="round"/>`
        : '';
      const faceClass = face.kind === 'cap' ? 'iso-face iso-cap' : 'iso-face iso-side';
      const fillRule = face.kind === 'cap' ? ' fill-rule="evenodd"' : '';
      return `<g ${bodyAttr}><title>${svgText(face.bodyName)}</title><path class="${faceClass}" d="${d}" fill="${face.fill}"${fillRule} stroke="${face.fill}" vector-effect="non-scaling-stroke" stroke-width="0.4" stroke-linejoin="round"/>${edgePath}</g>`;
    })
    .join('\n');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${svgText(title)}" viewBox="${n(low[0] - margin)} ${n(-high[1] - 3 * unit)} ${n(width + 2 * margin)} ${n(height + 6 * unit)}" font-family="sans-serif"><rect x="${n(low[0] - margin)}" y="${n(-high[1] - 3 * unit)}" width="${n(width + 2 * margin)}" height="${n(height + 6 * unit)}" fill="white"/><text x="${n(low[0])}" y="${n(-high[1] - 1.2 * unit)}" font-size="${n(unit)}">${svgText(title)}</text>${renderedFaces}<text x="${n(low[0])}" y="${n(-low[1] + 2 * unit)}" font-size="${n(unit * 0.7)}">${caption}</text></svg>\n`;

  return {
    name: 'iso',
    svg,
    axes: ['ISO', 'Z'],
    bounds: { at: all2d.length ? low : [0, 0], size: all2d.length ? [width, height] : [0, 0] },
  };
}
