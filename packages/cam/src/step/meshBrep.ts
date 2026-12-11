import type { Vec3 } from '../geom';
import type { Brep, BrepFace } from './brep';

/**
 * A solid the kernel made, whose faces are all flat, as a STEP shell: neighbouring triangles in one plane are one face,
 * its outline and any holes from the edges no other triangle of it shares. `indices` run counterclockwise seen from
 * outside, so outlines do too and holes run the other way, as a Brep wants.
 */
export function meshBrep(mesh: { positions: ArrayLike<number>; indices: ArrayLike<number> }): Brep {
  const point = (i: number): Vec3 => [mesh.positions[i * 3]!, mesh.positions[i * 3 + 1]!, mesh.positions[i * 3 + 2]!];
  // The same corner can come more than once; each place is one vertex.
  const vertexOf = new Map<string, number>();
  const points: Vec3[] = [];
  const vertex = (i: number) => {
    const p = point(i);
    const key = p.map(value => Math.round(value * 1e4)).join(',');
    let found = vertexOf.get(key);
    if (found === undefined) vertexOf.set(key, (found = points.push(p) - 1));
    return found;
  };
  const triangles: { v: [number, number, number]; normal: Vec3 }[] = [];
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const v = [vertex(mesh.indices[t]!), vertex(mesh.indices[t + 1]!), vertex(mesh.indices[t + 2]!)] as [number, number, number];
    if (v[0] === v[1] || v[1] === v[2] || v[2] === v[0]) continue;
    const [a, b, c] = v.map(i => points[i]!) as [Vec3, Vec3, Vec3];
    const u: Vec3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]],
      w: Vec3 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n: Vec3 = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    const length = Math.hypot(...n);
    if (length < 1e-12) continue;
    triangles.push({ v, normal: n.map(value => value / length) as Vec3 });
  }
  // Triangles sharing an edge and lying in one plane join one face.
  const parent = triangles.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const byEdge = new Map<string, number>();
  const directed = (a: number, b: number) => `${a}>${b}`;
  triangles.forEach((triangle, t) => {
    for (let k = 0; k < 3; k++) byEdge.set(directed(triangle.v[k]!, triangle.v[(k + 1) % 3]!), t);
  });
  const coplanar = (s: number, t: number) => {
    const a = triangles[s]!,
      b = triangles[t]!;
    const d = a.normal[0] * b.normal[0] + a.normal[1] * b.normal[1] + a.normal[2] * b.normal[2];
    if (d < 1 - 1e-6) return false;
    const p = points[a.v[0]]!;
    return b.v.every(i => {
      const q = points[i]!;
      return Math.abs(a.normal[0] * (q[0] - p[0]) + a.normal[1] * (q[1] - p[1]) + a.normal[2] * (q[2] - p[2])) < 1e-4;
    });
  };
  triangles.forEach((triangle, t) => {
    for (let k = 0; k < 3; k++) {
      const other = byEdge.get(directed(triangle.v[(k + 1) % 3]!, triangle.v[k]!));
      if (other !== undefined && coplanar(t, other)) parent[find(t)] = find(other);
    }
  });
  const groups = new Map<number, number[]>();
  triangles.forEach((_, t) => {
    const root = find(t);
    groups.set(root, [...(groups.get(root) ?? []), t]);
  });

  const edges: Brep['edges'] = [];
  const edgeOf = new Map<string, number>();
  const edge = (a: number, b: number) => {
    const key = a < b ? `${a}-${b}` : `${b}-${a}`;
    let found = edgeOf.get(key);
    if (found === undefined) edgeOf.set(key, (found = edges.push({ start: Math.min(a, b), end: Math.max(a, b) }) - 1));
    return { edge: found, forward: edges[found]!.start === a };
  };
  const faces: BrepFace[] = [];
  for (const members of groups.values()) {
    const inside = new Set<string>();
    for (const t of members) for (let k = 0; k < 3; k++) inside.add(directed(triangles[t]!.v[k]!, triangles[t]!.v[(k + 1) % 3]!));
    // The face's boundary: its edges no other triangle of it runs back along.
    const next = new Map<number, number[]>();
    for (const t of members)
      for (let k = 0; k < 3; k++) {
        const a = triangles[t]!.v[k]!,
          b = triangles[t]!.v[(k + 1) % 3]!;
        if (!inside.has(directed(b, a))) next.set(a, [...(next.get(a) ?? []), b]);
      }
    const loops: number[][] = [];
    for (const start of [...next.keys()]) {
      while (next.get(start)?.length) {
        const loop = [start];
        let at = next.get(start)!.pop()!;
        while (at !== start) {
          loop.push(at);
          const onward = next.get(at);
          if (!onward?.length) break;
          at = onward.pop()!;
        }
        loops.push(loop);
      }
    }
    const normal: Vec3 = [0, 0, 0];
    for (const t of members) for (let k = 0; k < 3; k++) normal[k] = normal[k]! + triangles[t]!.normal[k]!;
    const length = Math.hypot(...normal);
    // The outline is the loop enclosing the most, counted the way the face looks: holes enclose less, the other way.
    const enclosed = (loop: number[]) => {
      const total: Vec3 = [0, 0, 0];
      loop.forEach((i, j) => {
        const p = points[i]!,
          q = points[loop[(j + 1) % loop.length]!]!;
        total[0] += p[1] * q[2] - p[2] * q[1];
        total[1] += p[2] * q[0] - p[0] * q[2];
        total[2] += p[0] * q[1] - p[1] * q[0];
      });
      return (total[0] * normal[0] + total[1] * normal[1] + total[2] * normal[2]) / length;
    };
    loops.sort((a, b) => enclosed(b) - enclosed(a));
    faces.push({
      surface: { kind: 'plane', origin: points[loops[0]![0]!]!, normal: normal.map(value => value / length) as Vec3 },
      loops: loops.map(loop => loop.map((a, j) => edge(a, loop[(j + 1) % loop.length]!))),
    });
  }
  return { points, edges, faces };
}
