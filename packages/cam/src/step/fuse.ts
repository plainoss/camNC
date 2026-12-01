import type { Vec3 } from '../geom';
import type { Brep, BrepFace } from './brep';

type Solid = { brep: Brep; matrix?: readonly number[] };
const kIdentity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const kSame = 1e-6;

/** Column-major 4×4 matrix product and rigid inverse. */
const multiply = (a: readonly number[], b: readonly number[]) =>
  Array.from({ length: 16 }, (_, i) => {
    const column = Math.floor(i / 4),
      row = i % 4;
    let sum = 0;
    for (let k = 0; k < 4; k++) sum += a[k * 4 + row]! * b[column * 4 + k]!;
    return sum;
  });
function inverseRigid(m: readonly number[]) {
  const r = [m[0]!, m[4]!, m[8]!, m[1]!, m[5]!, m[9]!, m[2]!, m[6]!, m[10]!];
  const t = [m[12]!, m[13]!, m[14]!];
  const tx = -(r[0]! * t[0]! + r[3]! * t[1]! + r[6]! * t[2]!),
    ty = -(r[1]! * t[0]! + r[4]! * t[1]! + r[7]! * t[2]!),
    tz = -(r[2]! * t[0]! + r[5]! * t[1]! + r[8]! * t[2]!);
  return [r[0]!, r[1]!, r[2]!, 0, r[3]!, r[4]!, r[5]!, 0, r[6]!, r[7]!, r[8]!, 0, tx, ty, tz, 1];
}
const apply = (m: readonly number[], p: Vec3): Vec3 =>
  [0, 1, 2].map(r => m[r]! * p[0] + m[4 + r]! * p[1] + m[8 + r]! * p[2] + m[12 + r]!) as Vec3;
const turn = (m: readonly number[], d: Vec3): Vec3 => [0, 1, 2].map(r => m[r]! * d[0] + m[4 + r]! * d[1] + m[8 + r]! * d[2]) as Vec3;

/**
 * `brep` moved by `m`. A curved one only by a turn about z and a move, which keeps its cylinders and arcs vertical as
 * they are written; null for any other turn.
 */
function moved(brep: Brep, m: readonly number[]): Brep | null {
  // Any turn will do for flat faces and straight edges, as a board laid on its side for milling has.
  const curved = brep.edges.some(edge => edge.circle) || brep.faces.some(face => face.surface.kind !== 'plane');
  if (curved && Math.abs(m[10]! - 1) > kSame) return null;
  const points = brep.points.map(p => apply(m, p));
  const circle = <C extends { x: number; y: number }>(c: C): C => {
    const [x, y] = apply(m, [c.x, c.y, 0]);
    return { ...c, x, y };
  };
  return {
    ...brep,
    points,
    edges: brep.edges.map(edge =>
      edge.circle ? { ...edge, circle: { ...circle(edge.circle), z: apply(m, [0, 0, edge.circle.z])[2] } } : edge
    ),
    faces: brep.faces.map((face): BrepFace => {
      const s = face.surface;
      if (s.kind === 'plane') return { ...face, surface: { ...s, origin: apply(m, s.origin), normal: turn(m, s.normal) } };
      if (s.kind === 'cylinder') return { ...face, surface: { ...s, circle: circle(s.circle) } };
      const [x, y, z] = apply(m, [s.x, s.y, s.z]);
      return { ...face, surface: { ...s, x, y, z } };
    }),
  };
}

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

function insidePolygon(p: Vec3, polygon: Vec3[], u: Vec3, v: Vec3) {
  const x = dot(p, u),
    y = dot(p, v);
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [ax, ay] = [dot(polygon[i]!, u), dot(polygon[i]!, v)],
      [bx, by] = [dot(polygon[j]!, u), dot(polygon[j]!, v)];
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}
function distanceToPolygon(p: Vec3, polygon: Vec3[], u: Vec3, v: Vec3) {
  const x = dot(p, u),
    y = dot(p, v);
  let best = Infinity;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i]!,
      b = polygon[(i + 1) % polygon.length]!;
    const [ax, ay, bx, by] = [dot(a, u), dot(a, v), dot(b, u), dot(b, v)];
    const dx = bx - ax,
      dy = by - ay,
      span = dx * dx + dy * dy;
    const t = span ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / span)) : 0;
    best = Math.min(best, Math.hypot(x - ax - dx * t, y - ay - dy * t));
  }
  return best;
}

/**
 * One solid of two that meet face to face, the second standing on a face of the first entirely inside it: a leg
 * under a table top. The first's face gets the second's footprint as a hole, the second loses its own face there, and
 * the two shells join along the footprint's edges. Null when they don't meet so.
 */
function fused(a: Brep, b: Brep): Brep | null {
  const loopPoints = (brep: Brep, face: BrepFace, loop = 0) =>
    face.loops[loop]!.map(use => brep.points[use.forward ? brep.edges[use.edge]!.start : brep.edges[use.edge]!.end]!);
  for (let bi = 0; bi < b.faces.length; bi++) {
    const top = b.faces[bi]!;
    if (top.surface.kind !== 'plane' || top.loops.length !== 1) continue;
    const n = top.surface.normal,
      at = dot(top.surface.origin, n);
    const footprint = loopPoints(b, top);
    if (footprint.some(p => Math.abs(dot(p, n) - at) > 1e-4)) continue;
    for (let ai = 0; ai < a.faces.length; ai++) {
      const face = a.faces[ai]!;
      if (face.surface.kind !== 'plane' || dot(face.surface.normal, n) > -1 + kSame) continue;
      if (Math.abs(dot(face.surface.origin, n) - at) > 1e-4) continue;
      const u: Vec3 = Math.abs(n[0]) < 0.9 ? [0, n[2], -n[1]] : [-n[2], 0, n[0]];
      const length = Math.hypot(...u);
      const uu = u.map(value => value / length) as Vec3;
      const vv: Vec3 = [n[1] * uu[2] - n[2] * uu[1], n[2] * uu[0] - n[0] * uu[2], n[0] * uu[1] - n[1] * uu[0]];
      const outer = loopPoints(a, face, 0),
        holes = face.loops.slice(1).map((_, k) => loopPoints(a, face, k + 1));
      // Strictly inside its outer loop and clear of its holes: an edge in common would need splitting.
      const clear = footprint.every(
        p =>
          insidePolygon(p, outer, uu, vv) &&
          distanceToPolygon(p, outer, uu, vv) > 1e-3 &&
          holes.every(hole => !insidePolygon(p, hole, uu, vv) && distanceToPolygon(p, hole, uu, vv) > 1e-3)
      );
      if (!clear) continue;
      const pointOffset = a.points.length,
        edgeOffset = a.edges.length;
      const edges = [...a.edges, ...b.edges.map(edge => ({ ...edge, start: edge.start + pointOffset, end: edge.end + pointOffset }))];
      // Its edges used as its own face used them: seen from outside the first, that runs clockwise, as a hole does, and
      // the second's walls still use each the other way.
      const hole = top.loops[0]!.map(use => ({ edge: use.edge + edgeOffset, forward: use.forward }));
      const faces = [
        ...a.faces.map((f, i) => (i === ai ? { ...f, loops: [...f.loops, hole] } : f)),
        ...b.faces
          .filter((_, i) => i !== bi)
          .map(f => ({
            ...f,
            loops: f.loops.map(loop => loop.map(use => ({ ...use, edge: use.edge + edgeOffset }))),
            ...(f.apex !== undefined && { apex: f.apex + pointOffset }),
          })),
      ];
      return { points: [...a.points, ...b.points], edges, faces };
    }
  }
  return null;
}

/**
 * A part's solids with those that meet face to face joined into one, as the part's own body is one piece of material:
 * a leg added under a table top is written as one solid with it. Solids that only touch otherwise stay apart.
 */
export function fusedSolids(solids: readonly Solid[]): Solid[] {
  const out = solids.map(solid => ({ ...solid }));
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < out.length && !changed; i++)
      for (let j = 0; j < out.length && !changed; j++) {
        if (i === j) continue;
        const a = out[i]!,
          b = out[j]!;
        const relative = multiply(inverseRigid(a.matrix ?? kIdentity), b.matrix ?? kIdentity);
        const inA = moved(b.brep, relative);
        const joined = inA && fused(a.brep, inA);
        if (!joined) continue;
        out[i] = { ...a, brep: joined };
        out.splice(j, 1);
        changed = true;
      }
  }
  return out;
}
