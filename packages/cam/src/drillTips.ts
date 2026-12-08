import type { Vec3 } from './geom';
import type { Brep, BrepFace } from './step/brep';

/** A blind drilled hole's point, in the mesh's frame: a cone from the hole's floor circle down (or up) to its tip. */
export interface DrillTip {
  x: number;
  y: number;
  r: number;
  /** The hole's floor: where the cone starts. */
  z: number;
  /** The hole goes down from the top, so its point is below the floor; up from the underside, above it. */
  down: boolean;
  /** The drill's point angle, in degrees: 118 for a twist drill. */
  angle: number;
}

/** How far the point reaches past the floor. */
export const tipLength = (tip: DrillTip) => tip.r / Math.tan((tip.angle * Math.PI) / 360);
const apexOf = (tip: DrillTip): Vec3 => [tip.x, tip.y, tip.z + (tip.down ? -1 : 1) * tipLength(tip)];

const kOnFloor = 1e-3;

/**
 * A mesh with each tip's floor, the flat disc a hole's triangles close it with, swapped for the cone down to its point:
 * a fan from the disc's rim to the apex, wound as the disc was so the solid stays closed and outward-facing.
 */
export function withDrillTips(
  positions: Float64Array,
  indices: Uint32Array,
  tips: readonly DrillTip[]
): { positions: Float64Array; indices: Uint32Array } {
  if (!tips.length) return { positions, indices };
  const points = Array.from(positions);
  let triangles = Array.from(indices);
  for (const tip of tips) {
    const at = (i: number): Vec3 => [points[i * 3]!, points[i * 3 + 1]!, points[i * 3 + 2]!];
    const onFloor = (i: number) => {
      const p = at(i);
      return Math.abs(p[2] - tip.z) < kOnFloor && Math.hypot(p[0] - tip.x, p[1] - tip.y) < tip.r + kOnFloor;
    };
    const floor: number[] = [],
      kept: number[] = [];
    for (let t = 0; t < triangles.length; t += 3) {
      const [a, b, c] = [triangles[t]!, triangles[t + 1]!, triangles[t + 2]!];
      const [pa, pb, pc] = [at(a), at(b), at(c)];
      const up = (pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0]);
      // The floor faces into the hole: up for a hole from the top, down for one from the underside.
      if (onFloor(a) && onFloor(b) && onFloor(c) && (tip.down ? up > 0 : up < 0)) floor.push(a, b, c);
      else kept.push(a, b, c);
    }
    if (!floor.length) continue;
    // The disc's rim: the edges only one of its triangles has, in their winding.
    // By position: the disc's triangles may each have their own copies of the points they share.
    const spot = (i: number) =>
      at(i)
        .map(value => Math.round(value * 1e6))
        .join(',');
    const key = (a: number, b: number) => `${spot(a)}>${spot(b)}`;
    const edges = new Set<string>();
    for (let t = 0; t < floor.length; t += 3) for (let k = 0; k < 3; k++) edges.add(key(floor[t + k]!, floor[t + ((k + 1) % 3)]!));
    const apex = points.length / 3;
    points.push(...apexOf(tip));
    for (let t = 0; t < floor.length; t += 3)
      for (let k = 0; k < 3; k++) {
        const a = floor[t + k]!,
          b = floor[t + ((k + 1) % 3)]!;
        if (!edges.has(key(b, a))) kept.push(a, b, apex);
      }
    triangles = kept;
  }
  return { positions: Float64Array.from(points), indices: Uint32Array.from(triangles) };
}

/**
 * A solid with each tip's floor face swapped for its cone: a conical face on the floor's circle, to a point at the apex.
 * A floor drawn as a polygon, where curves are flat facets, becomes a fan of flat triangles to the apex instead.
 */
export function brepWithDrillTips(brep: Brep, tips: readonly DrillTip[]): Brep {
  if (!tips.length) return brep;
  const points = [...brep.points],
    edges = [...brep.edges],
    faces: BrepFace[] = [];
  const pointOf = (use: { edge: number; forward: boolean }) => (use.forward ? edges[use.edge]!.start : edges[use.edge]!.end);
  for (const face of brep.faces) {
    const tip = tips.find(tip => {
      if (face.surface.kind !== 'plane' || face.loops.length !== 1) return false;
      const n = face.surface.normal;
      if (Math.abs(face.surface.origin[2] - tip.z) > kOnFloor || Math.abs(n[2] - (tip.down ? 1 : -1)) > 1e-6) return false;
      return face.loops[0]!.every(use => {
        const p = points[pointOf(use)]!;
        return Math.abs(Math.hypot(p[0] - tip.x, p[1] - tip.y) - tip.r) < 0.02;
      });
    });
    if (!tip) {
      faces.push(face);
      continue;
    }
    const apex = points.length;
    points.push(apexOf(tip));
    const loop = face.loops[0]!;
    if (loop.every(use => edges[use.edge]!.circle)) {
      faces.push({
        surface: { kind: 'cone', x: tip.x, y: tip.y, z: tip.z, r: tip.r, length: tipLength(tip), down: tip.down },
        loops: [loop],
        apex,
      });
      continue;
    }
    // Straight rim edges: a flat triangle on each, to the apex, sharing a spoke with the next.
    const spokes = new Map<number, number>();
    const spoke = (point: number) => spokes.get(point) ?? spokes.set(point, edges.push({ start: point, end: apex }) - 1).get(point)!;
    for (const use of loop) {
      const a = pointOf(use),
        b = use.forward ? edges[use.edge]!.end : edges[use.edge]!.start;
      const [pa, pb, pc] = [points[a]!, points[b]!, points[apex]!];
      const u: Vec3 = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]],
        v: Vec3 = [pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]];
      const normal: Vec3 = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      faces.push({
        surface: { kind: 'plane', origin: pa, normal: normal.map(value => value / Math.hypot(...normal)) as Vec3 },
        loops: [[use, { edge: spoke(b), forward: true }, { edge: spoke(a), forward: false }]],
      });
    }
  }
  return { ...brep, points, edges, faces };
}

/** Out of the solid at a point of a drill tip's cone: into the hole, toward its axis and back toward the floor. */
export function coneOutward(cone: Extract<BrepFace['surface'], { kind: 'cone' }>, at: Vec3): Vec3 {
  const dx = at[0] - cone.x,
    dy = at[1] - cone.y,
    across = Math.hypot(dx, dy) || 1;
  const normal: Vec3 = [(-dx / across) * cone.length, (-dy / across) * cone.length, cone.down ? cone.r : -cone.r];
  const length = Math.hypot(...normal);
  return [normal[0] / length, normal[1] / length, normal[2] / length];
}
