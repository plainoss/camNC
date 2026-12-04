import type { Vec3 } from '../geom';
import type { Brep } from './brep';

/**
 * A straight part's solid sheared so its top lands at `slant` rather than straight above: each point moves sideways by
 * how high it is, and the height scales to `slant`'s z. Flat faces stay flat; a curved one would no longer be a
 * cylinder, so a solid with any is left out (null).
 */
export function slantedBrep(brep: Brep, slant: Vec3, thickness: number): Brep | null {
  if (brep.faces.some(face => face.surface.kind !== 'plane') || brep.edges.some(edge => edge.circle)) return null;
  const moved = (p: Vec3): Vec3 => {
    const t = p[2] / thickness;
    return [p[0] + slant[0] * t, p[1] + slant[1] * t, slant[2] * t];
  };
  const points = brep.points.map(moved);
  const faces = brep.faces.map(face => {
    // The face's plane, from its outer loop as it now runs (Newell's method), outward as before.
    const loop = face.loops[0]!.map(({ edge, forward }) => points[forward ? brep.edges[edge]!.start : brep.edges[edge]!.end]!);
    const normal: Vec3 = [0, 0, 0];
    loop.forEach((p, i) => {
      const q = loop[(i + 1) % loop.length]!;
      normal[0] += (p[1] - q[1]) * (p[2] + q[2]);
      normal[1] += (p[2] - q[2]) * (p[0] + q[0]);
      normal[2] += (p[0] - q[0]) * (p[1] + q[1]);
    });
    const length = Math.hypot(...normal);
    return { ...face, surface: { kind: 'plane' as const, origin: loop[0]!, normal: normal.map(value => value / length) as Vec3 } };
  });
  return { ...brep, points, faces };
}
