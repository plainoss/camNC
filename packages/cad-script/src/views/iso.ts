import { placePoint, rotateVector, type CadPoint } from '@wbcnc/cad';
import { svgNumber as n, svgText, type CadViewBody } from './geometry';
import type { CadDrawing } from './render';

type Vec3 = [number, number, number];
type Vec2 = [number, number];

const dot3 = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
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

function shadeColor(base: readonly [number, number, number], normal: Vec3): string {
  const diffuse = Math.max(0, dot3(normal, KEY_LIGHT)) * 0.42 + Math.max(0, dot3(normal, FILL_LIGHT)) * 0.14;
  const factor = 0.56 + diffuse;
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
  outer2d: Vec2[];
  holes2d: Vec2[][];
  cutContours2d: Vec2[][];
  bbox2d: [number, number, number, number];
  pts3d: Vec3[];
  normal: Vec3;
  planeD: number;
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
  if (
    a.bbox2d[2] <= b.bbox2d[0] + 1e-3 ||
    b.bbox2d[2] <= a.bbox2d[0] + 1e-3 ||
    a.bbox2d[3] <= b.bbox2d[1] + 1e-3 ||
    b.bbox2d[3] <= a.bbox2d[1] + 1e-3
  ) {
    return false;
  }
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

/** Returns -1 if `a` must draw before `b`, +1 if `b` must draw before `a`, or 0 when coplanar/straddling. */
function comparePlaneOrder(a: IsoFace, b: IsoFace): -1 | 0 | 1 {
  if (!polygonsOverlap2d(a, b)) return 0;
  if (a.maxDepth <= b.minDepth + 1e-3) return -1;
  if (b.maxDepth <= a.minDepth + 1e-3) return 1;
  const eps = 1e-3;
  let aMin = Infinity;
  let aMax = -Infinity;
  for (const p of a.pts3d) {
    const d = dot3(b.normal, p) - b.planeD;
    if (d < aMin) aMin = d;
    if (d > aMax) aMax = d;
  }
  if (aMax <= eps && aMin < -eps) return -1;
  if (aMin >= -eps && aMax > eps) return 1;

  let bMin = Infinity;
  let bMax = -Infinity;
  for (const p of b.pts3d) {
    const d = dot3(a.normal, p) - a.planeD;
    if (d < bMin) bMin = d;
    if (d > bMax) bMax = d;
  }
  if (bMin >= -eps && bMax > eps) return -1;
  if (bMax <= eps && bMin < -eps) return 1;
  return 0;
}

function sortFacesBackToFront(faces: readonly IsoFace[]): IsoFace[] {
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

function makeFace(
  bodyName: string,
  kind: IsoFace['kind'],
  outer3d: Vec3[],
  holes3d: Vec3[][],
  cutContours3d: Vec3[][],
  normal: Vec3,
  baseColor: readonly [number, number, number],
  sharpEdges3d?: [Vec3, Vec3][]
): IsoFace | null {
  const projectedOuter = outer3d.map(p => project(p));
  const outer2d = projectedOuter.map(p => p.uv);
  if (Math.abs(signedArea2d(outer2d)) < 1e-4) return null;
  const holes2d = holes3d.map(loop => loop.map(p => project(p).uv));
  const cutContours2d = cutContours3d.map(loop => loop.map(p => project(p).uv));
  const pts3d = [...outer3d, ...holes3d.flat()];
  const depths = pts3d.map(p => dot3(p, TO_EYE));
  const minDepth = Math.min(...depths);
  const maxDepth = Math.max(...depths);
  const avgDepth = depths.reduce((sum, d) => sum + d, 0) / depths.length;
  return {
    bodyName,
    kind,
    outer2d,
    holes2d,
    cutContours2d,
    bbox2d: bboxOf(outer2d),
    pts3d,
    normal,
    planeD: dot3(normal, outer3d[0]!),
    minDepth,
    maxDepth,
    avgDepth,
    fill: shadeColor(baseColor, normal),
    ...(sharpEdges3d && {
      sharpEdges2d: sharpEdges3d.map(([a, b]) => [project(a).uv, project(b).uv]),
    }),
  };
}

function buildBodyFaces(body: CadViewBody, colorIndex: number, worldBounds: { min: Vec3; max: Vec3 }): IsoFace[] {
  const faces: IsoFace[] = [];
  const baseColor = WOOD_PALETTE[colorIndex % WOOD_PALETTE.length]!;
  const outline = normalizeLoop(body.shape.outline, true);
  if (!outline.length) return faces;
  const holes = body.shape.holes.map(hole => normalizeLoop(hole, false)).filter(hole => hole.length >= 3);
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

  for (const cap of [
    { z: thickness, side: 'top' as const, normal: worldDir([0, 0, 1]) },
    { z: 0, side: 'underside' as const, normal: worldDir([0, 0, -1]) },
  ]) {
    if (dot3(cap.normal, TO_EYE) <= 1e-6) continue;
    const cutsOnFace = (body.shape.cuts ?? [])
      .filter(cut => !cut.through && cut.side === cap.side && cut.from <= 1e-6 && cut.outline.length >= 3)
      .map(cut => cut.outline.map(p => world(p, cap.z)));
    const face = makeFace(
      body.name,
      'cap',
      outline.map(p => world(p, cap.z)),
      holes.map(hole => hole.map(p => world(p, cap.z))),
      cutsOnFace,
      cap.normal,
      baseColor
    );
    if (face) faces.push(face);
  }

  for (const loop of [outline, ...holes]) {
    const corners = sharpCorners(loop);
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!;
      const b = loop[(i + 1) % loop.length]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-7) continue;
      const normal = worldDir([dy / len, -dx / len, 0]);
      if (dot3(normal, TO_EYE) <= 1e-6) continue;
      const a0 = world(a, 0);
      const b0 = world(b, 0);
      const b1 = world(b, thickness);
      const a1 = world(a, thickness);
      const edges: [Vec3, Vec3][] = [
        [a0, b0],
        [a1, b1],
      ];
      if (corners[i]) edges.push([a0, a1]);
      if (corners[(i + 1) % loop.length]) edges.push([b0, b1]);
      const face = makeFace(body.name, 'side', [a0, b0, b1, a1], [], [], normal, baseColor, edges);
      if (face) faces.push(face);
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
      if (face.kind === 'cap') {
        const cuts = face.cutContours2d
          .map(
            contour =>
              `<path class="iso-cut" d="${loopPath(contour)}" fill="none" stroke="#5a4532" vector-effect="non-scaling-stroke" stroke-width="0.8"/>`
          )
          .join('');
        return `<g ${bodyAttr}><title>${svgText(face.bodyName)}</title><path class="iso-face iso-cap" d="${d}" fill="${face.fill}" fill-rule="evenodd" stroke="#2f261d" vector-effect="non-scaling-stroke" stroke-width="1.1" stroke-linejoin="round"/>${cuts}</g>`;
      }
      const edgeD = (face.sharpEdges2d ?? []).map(([a, b]) => `M${n(a[0])} ${n(-a[1])}L${n(b[0])} ${n(-b[1])}`).join('');
      const edgePath = edgeD
        ? `<path class="iso-edge" d="${edgeD}" fill="none" stroke="#2f261d" vector-effect="non-scaling-stroke" stroke-width="1.1" stroke-linecap="round"/>`
        : '';
      return `<g ${bodyAttr}><title>${svgText(face.bodyName)}</title><path class="iso-face iso-side" d="${d}" fill="${face.fill}" stroke="${face.fill}" vector-effect="non-scaling-stroke" stroke-width="0.4" stroke-linejoin="round"/>${edgePath}</g>`;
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
