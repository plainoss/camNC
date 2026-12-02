import Module, { type Manifold, type ManifoldToplevel } from 'manifold-3d/manifold';
import type { Vec3 } from '../geom';

/**
 * The solid kernel, for parts that aren't a profile extruded straight: one extruded at a slant, drafted, or cut by
 * another part's solid. It loads once, asynchronously; parts that need it are built once it has.
 */
let kernel: ManifoldToplevel | null = null;
let loading: Promise<ManifoldToplevel> | null = null;

/** Loads the kernel, once. `wasm` is where its WebAssembly is served, in a browser; Node finds it by itself. */
export function loadSolidKernel(wasm?: string): Promise<ManifoldToplevel> {
  loading ??= Module(wasm ? { locateFile: () => wasm } : undefined).then(module => {
    module.setup();
    kernel = module;
    return module;
  });
  return loading;
}

/** The kernel, once loaded; null before. */
export const solidKernel = (): ManifoldToplevel | null => kernel;

/** A closed, outward-facing triangle mesh: positions three to a vertex, indices three to a triangle. */
export interface SolidMesh {
  positions: Float64Array;
  indices: Uint32Array;
}

function required(): ManifoldToplevel {
  if (!kernel) throw new Error('The solid kernel isn’t loaded yet.');
  return kernel;
}

function toMesh(solid: Manifold): SolidMesh {
  const mesh = solid.getMesh();
  const positions = new Float64Array((mesh.vertProperties.length / mesh.numProp) * 3);
  for (let v = 0; v < positions.length / 3; v++)
    for (let k = 0; k < 3; k++) positions[v * 3 + k] = mesh.vertProperties[v * mesh.numProp + k]!;
  return { positions, indices: Uint32Array.from(mesh.triVerts) };
}

function fromMesh(mesh: SolidMesh): Manifold {
  const k = required();
  const built = new k.Mesh({ numProp: 3, vertProperties: Float32Array.from(mesh.positions), triVerts: Uint32Array.from(mesh.indices) });
  built.merge();
  return new k.Manifold(built);
}

/** Runs `work` with the kernel's objects it makes freed afterwards, whatever it returns. */
function using<T>(work: (keep: <S extends { delete(): void }>(made: S) => S) => T): T {
  const made: { delete(): void }[] = [];
  try {
    return work(object => (made.push(object), object));
  } finally {
    for (const object of made) object.delete();
  }
}

/**
 * A profile extruded along a direction that needn't be square to it: `loops` (outlines counterclockwise, holes
 * clockwise) in the profile's plane, swept by `along`, a vector in the profile's frame whose z is the height it rises.
 * Its two ends lie in the profile's plane and the one parallel to it, as a slanted leg's ends stay level.
 */
export function slantedExtrude(loops: readonly { x: number; y: number }[][], along: Vec3): SolidMesh {
  const k = required();
  if (!(along[2] > 0)) throw new Error('A slanted extrude must rise from its profile.');
  return using(keep => {
    const section = keep(
      k.CrossSection.ofPolygons(
        loops.map(loop => loop.map(p => [p.x, p.y] as [number, number])),
        'NonZero'
      )
    );
    const prism = keep(k.Manifold.extrude(section, 1));
    // Shear the unit-high prism so its top lands at `along`: z carries x and y with it.
    const shear = keep(prism.transform([1, 0, 0, 0, 0, 1, 0, 0, along[0], along[1], along[2], 0, 0, 0, 0, 1]));
    return toMesh(shear);
  });
}

/** A solid with what lies on the outer side of each plane cut away: points p with normal·p > offset go. */
export function trimmedSolid(mesh: SolidMesh, planes: readonly { normal: Vec3; offset: number }[]): SolidMesh {
  return using(keep => {
    let solid = keep(fromMesh(mesh));
    // Manifold keeps the side the normal points to, so each plane is given turned round.
    for (const { normal, offset } of planes) solid = keep(solid.trimByPlane([-normal[0], -normal[1], -normal[2]], -offset));
    return toMesh(solid);
  });
}

/**
 * What lies inside every one of `planes` (normal·p ≤ offset), within `box`: a convex solid, such as a drafted part.
 * `box` only needs to hold it.
 */
export function convexSolid(planes: readonly { normal: Vec3; offset: number }[], box: { lo: Vec3; hi: Vec3 }): SolidMesh {
  const k = required();
  return using(keep => {
    const size: Vec3 = [box.hi[0] - box.lo[0], box.hi[1] - box.lo[1], box.hi[2] - box.lo[2]];
    let solid = keep(keep(k.Manifold.cube(size)).translate(box.lo));
    for (const { normal, offset } of planes) solid = keep(solid.trimByPlane([-normal[0], -normal[1], -normal[2]], -offset));
    return toMesh(solid);
  });
}

/** `a` with `b` taken out of it. */
export function subtractedSolid(a: SolidMesh, b: SolidMesh): SolidMesh {
  return using(keep => toMesh(keep(keep(fromMesh(a)).subtract(keep(fromMesh(b))))));
}

/** The volume a closed mesh encloses. */
export function solidVolume(mesh: SolidMesh): number {
  let sum = 0;
  const p = mesh.positions;
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const [a, b, c] = [mesh.indices[t]! * 3, mesh.indices[t + 1]! * 3, mesh.indices[t + 2]! * 3];
    sum +=
      p[a]! * (p[b + 1]! * p[c + 2]! - p[b + 2]! * p[c + 1]!) -
      p[a + 1]! * (p[b]! * p[c + 2]! - p[b + 2]! * p[c]!) +
      p[a + 2]! * (p[b]! * p[c + 1]! - p[b + 1]! * p[c]!);
  }
  return sum / 6;
}
