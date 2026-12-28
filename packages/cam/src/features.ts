import { areaD, type PathsD } from 'clipper2-ts';
import {
  bounds2,
  cleanRegion,
  difference,
  intersect,
  offset,
  polyArea,
  PRECISION,
  triangle,
  triangleNormal2A,
  union,
  unionMany,
  type Mesh,
  type PathD,
} from './geom';
import { components } from './passPlanning';
import { kSlopeSurfaceMargin, type SlopeSurface } from './slopeFinish';
import { slopeTerraces, type SlopeTerrace } from './slopeTerraces';

/** Height of an up-facing horizontal face group and the area it covers (top view). */
export interface Level {
  z: number;
  region: PathsD;
  area: number;
}

export interface PocketFeature {
  floorZ: number;
  /** Area to clear down to floorZ. Includes deeper levels (they are cleared further afterwards) and is extended past
   * the outline where the pocket is open to the edge (by `extendOpen`, must exceed the tool radius), so the tool can
   * run off the part. */
  region: PathsD;
  /** Same, strictly inside the part (for reporting / coverage). */
  strictRegion: PathsD;
  /** Material above the floor (top view): an open pocket may be extended anywhere but into this. */
  above: PathsD;
  area: number;
}

export interface PartFeatures {
  thickness: number;
  /** Union of everything that has material (top view), with through holes as negative paths. */
  footprint: PathsD;
  /** Outer boundaries of the footprint (positive orientation). */
  outlines: PathsD;
  /** Through holes, as positive polygons. */
  throughHoles: PathsD;
  /** Distinct up-facing horizontal heights, top first. */
  levels: Level[];
  /**
   * Unsmoothed height regions for solid construction. Cleaning each CAM level separately can move a shared curved
   * boundary differently on either side, leaving seams that must never become walls in the part's mesh.
   */
  meshLevels?: Level[];
  pockets: PocketFeature[];
  /**
   * Steps that cut the up-facing sloped faces with a flat bit, top first (see `slopeTerraces`). Cut after the pockets,
   * whose floors the slopes rise from. Absent where nothing slopes.
   */
  terraces?: SlopeTerrace[];
  /** The part's surface over its sloped faces, for a ball end to finish them after the steps. Set with `terraces`. */
  slopeSurface?: SlopeSurface;
  /** Down-facing horizontal faces strictly inside the stock: features that must be cut from the bottom. */
  bottomFaces: { z: number; area: number }[];
  /** Up-facing area that is neither horizontal nor vertical (not 2.5D machinable with a flat end mill). */
  slopedArea: number;
  /** Edges the design rounds over, for a roundover bit; the levels and pockets above are as if they were sharp. */
  rounds?: PartRound[];
}

/** An edge rounded over: its loop at height `z`, the round going down from it on the top, or up on the underside. */
export interface PartRound {
  loop: PathD;
  z: number;
  down: boolean;
  radius: number;
  /** Where the part's material is: inside the loop for an outline, outside it for a hole or a pocket's opening. */
  material: 'inside' | 'outside';
}

const HORIZONTAL = 1 - 1e-6;
const Z_TOL = 0.005;

function projectTriangle(mesh: Mesh, t: number): PathD {
  const [a, b, c] = triangle(mesh, t);
  const path = [
    { x: a[0], y: a[1] },
    { x: b[0], y: b[1] },
    { x: c[0], y: c[1] },
  ];
  return areaD(path) < 0 ? path.reverse() : path;
}

/**
 * The pocket extended `ext` past the outline where it is open to the edge (rabbets, edge grooves), so the bit runs out
 * into the waste outside the part instead of stopping at the edge. Use ext > bit radius.
 */
export function openPocketRegion(
  outlines: PathsD,
  pocket: Pick<PocketFeature, 'strictRegion'>,
  ext: number,
  tolerance: { offset?: number; cleanup?: number; simplify?: number } = {}
): PathsD {
  // Only past the outer outline: not into material above the floor, and not into through holes inside the part.
  const waste = difference(offset(outlines, ext, tolerance.offset), outlines);
  const permitted = union(pocket.strictRegion, intersect(offset(pocket.strictRegion, ext, tolerance.offset), waste));
  const cleaned = cleanRegion(permitted, tolerance.cleanup ?? 0.01, 0.5, tolerance.simplify);
  // Cleanup may remove small hole loops. Preserve retained material and every supplied strict feature.
  return union(pocket.strictRegion, intersect(cleaned, permitted));
}

/**
 * Union projected CCW mesh triangles by first cancelling shared interior half-edges on Clipper's integer grid.
 * Cancelling opposite directed edges (u->v) + (v->u) preserves the exact NonZero winding number everywhere in R^2
 * while collapsing thousands of adjacent mesh triangles into a few boundary loops before Clipper2's boolean union.
 */
function unionTriangles(tris: PathsD): PathsD {
  if (tris.length <= 32) return unionMany(tris);
  const scale = 10 ** PRECISION;
  const vIds = new Map<string, number>();
  const vx: number[] = [];
  const vy: number[] = [];
  const intern = (x: number, y: number) => {
    const ix = Math.round(x * scale);
    const iy = Math.round(y * scale);
    const key = `${ix},${iy}`;
    let id = vIds.get(key);
    if (id === undefined) {
      id = vx.length;
      vIds.set(key, id);
      vx.push(ix);
      vy.push(iy);
    }
    return id;
  };
  const edgeCounts = new Map<string, number>();
  const addEdge = (u: number, v: number) => {
    if (u === v) return;
    const forward = u < v;
    const key = forward ? `${u}:${v}` : `${v}:${u}`;
    const next = (edgeCounts.get(key) ?? 0) + (forward ? 1 : -1);
    if (next === 0) edgeCounts.delete(key);
    else edgeCounts.set(key, next);
  };
  for (let i = 0; i < tris.length; i++) {
    const tri = tris[i]!;
    const a = intern(tri[0]!.x, tri[0]!.y);
    const b = intern(tri[1]!.x, tri[1]!.y);
    const c = intern(tri[2]!.x, tri[2]!.y);
    if ((vx[b]! - vx[a]!) * (vy[c]! - vy[a]!) - (vy[b]! - vy[a]!) * (vx[c]! - vx[a]!) <= 0) continue;
    addEdge(a, b);
    addEdge(b, c);
    addEdge(c, a);
  }
  const adj = new Map<number, number[]>();
  for (const [key, count] of edgeCounts) {
    const sep = key.indexOf(':');
    const u = Number(key.slice(0, sep));
    const v = Number(key.slice(sep + 1));
    const from = count > 0 ? u : v;
    const to = count > 0 ? v : u;
    const times = Math.abs(count);
    let list = adj.get(from);
    if (!list) adj.set(from, (list = []));
    for (let k = 0; k < times; k++) list.push(to);
  }
  const loops: PathsD = [];
  for (const [start, outs] of adj) {
    while (outs.length) {
      const cycle: PathD = [];
      let cur = start;
      while (true) {
        const nexts = adj.get(cur);
        if (!nexts?.length) break;
        const next = nexts.pop()!;
        cycle.push({ x: vx[cur]! / scale, y: vy[cur]! / scale });
        cur = next;
        if (cur === start) break;
      }
      if (cycle.length >= 3) loops.push(cycle);
    }
  }
  return loops.length ? unionMany(loops) : [];
}

/**
 * Derive 2.5D features from a flat-oriented mesh (Z up, stock bottom at Z=0).
 *
 * Instead of slicing at z-levels we project the up-facing faces: for a 2.5D prism every top-view point has exactly
 * one top face, so the union of up-facing horizontal triangles grouped by height is the exact height map. Slicing
 * would only add value for undercuts, which a 3-axis router can't make anyway.
 */
export function extractFeatures(mesh: Mesh, thickness: number, extendOpen = 2): PartFeatures {
  const byZ = new Map<number, PathsD>();
  const bottomByZ = new Map<number, number>();
  const sloped: PathsD = [];
  const slopedTriangles: ReturnType<typeof triangle>[] = [];
  // What a bit can touch from above: every triangle that doesn't face down.
  const upTriangles: ReturnType<typeof triangle>[] = [];
  // Which way the slopes fall, top view: their normals' spread, weighted by area (xx, xy, yy).
  const fall: [number, number, number] = [0, 0, 0];
  let steepest = 0;
  let slopedArea = 0;
  const quantize = (z: number) => +(Math.round(z / Z_TOL) * Z_TOL).toFixed(4);

  const nTri = mesh.indices.length / 3;
  for (let t = 0; t < nTri; t++) {
    const tri = triangle(mesh, t);
    const n2a = triangleNormal2A(...tri);
    const len = Math.hypot(...n2a);
    if (len < 1e-12) continue;
    const nz = n2a[2] / len;
    if (nz > -1e-4) upTriangles.push(tri);
    const z = quantize((tri[0][2] + tri[1][2] + tri[2][2]) / 3);
    if (nz > HORIZONTAL) {
      const p = projectTriangle(mesh, t);
      let list = byZ.get(z);
      if (!list) byZ.set(z, (list = []));
      list.push(p);
    } else if (nz < -HORIZONTAL) {
      if (z > Z_TOL && z < thickness - Z_TOL) bottomByZ.set(z, (bottomByZ.get(z) ?? 0) + len / 2);
    } else if (nz > 1e-4) {
      const p = projectTriangle(mesh, t);
      sloped.push(p);
      slopedTriangles.push(tri);
      slopedArea += len / 2;
      // Half the cross product's length is the area; the normal's top-view part is n2a / len.
      fall[0] += (n2a[0]! * n2a[0]!) / len;
      fall[1] += (n2a[0]! * n2a[1]!) / len;
      fall[2] += (n2a[1]! * n2a[1]!) / len;
      steepest = Math.max(steepest, (Math.acos(nz) * 180) / Math.PI);
    }
  }

  // Each height's triangles and the sloped ones merged once; the footprint is the union of those few merged regions.
  const rawByZ = [...byZ.entries()].map(([z, tris]) => [z, unionTriangles(tris)] as const);
  const slopedRegion = sloped.length ? unionTriangles(sloped) : [];
  const footprint = cleanRegion(
    union(
      rawByZ.flatMap(([, r]) => r),
      slopedRegion
    )
  );
  const outlines = footprint.filter(p => areaD(p) > 0);
  const throughHoles = footprint.filter(p => areaD(p) < 0).map(p => [...p].reverse());

  const levels: Level[] = rawByZ
    .sort((a, b) => b[0] - a[0])
    .map(([z, raw]) => {
      const region = cleanRegion(raw);
      return { z, region, area: polyArea(region) };
    })
    .filter(l => l.area > 0.5);

  const top = levels[0]?.z ?? thickness;
  const pockets: PocketFeature[] = [];
  // Cache flat-level higher unions by z-band (the set of flat levels above z) so repeated terrace steps
  // within the same band don't re-union the same levels and re-scan rawByZ holes every time.
  const flatHigherCache = new Map<number, PathsD>();
  const flatHigherAt = (z: number) => {
    const count = levels.filter(l => l.z > z + Z_TOL).length;
    let cached = flatHigherCache.get(count);
    if (!cached) {
      cached = union(levels.slice(0, count).flatMap(l => l.region));
      flatHigherCache.set(count, cached);
    }
    return cached;
  };
  // The material above `z`: the flat faces higher up, and `slopes`.
  const higherThan = (z: number, slopes: PathsD) => {
    const flatHigher = flatHigherAt(z);
    const cleanedHigher = slopes.length ? union(flatHigher, slopes) : flatHigher;
    // Restore complete raw components lost to cleanup without reintroducing noisy shared boundaries.
    const droppedMaterial = rawByZ
      .filter(([above]) => above > z + Z_TOL)
      .flatMap(([, region]) => {
        let holes: PathsD | undefined;
        return region
          .filter(path => areaD(path) > 0)
          .flatMap(outer => {
            // Almost every raw outer survives cleanup: skip pairing holes unless this outer was actually dropped.
            if (polyArea(intersect([outer], cleanedHigher)) >= 1e-8) return [];
            holes ??= region.filter(path => areaD(path) < 0);
            const component = [outer, ...holes.filter(hole => polyArea(difference([[...hole].reverse()], [outer])) < 1e-8)];
            return polyArea(intersect(component, cleanedHigher)) < 1e-8 ? component : [];
          });
      });
    return droppedMaterial.length ? union(cleanedHigher, droppedMaterial) : cleanedHigher;
  };
  for (const level of levels) {
    if (level.z >= top - Z_TOL || level.z <= Z_TOL) continue;
    // A pocket's floor stops at the foot of every slope: the slopes are cut in steps afterwards.
    const higher = higherThan(level.z, slopedRegion);
    const rawStrict = difference(cleanRegion(difference(footprint, higher), 0.01, 0.5), higher);
    // Drop standalone sub-0.5 mm² boundary slivers introduced by subtracting `higher`, while keeping <0.5 mm² boss holes paired with larger pockets.
    const strictRegion = components(rawStrict)
      .filter(c => polyArea(c) >= 0.5)
      .flat();
    if (!strictRegion.length) continue;
    const pocket = { floorZ: level.z, strictRegion, above: higher, area: polyArea(strictRegion) };
    pockets.push({ ...pocket, region: openPocketRegion(outlines, pocket, extendOpen) });
  }

  // Every terrace requires >= 0.5 mm² of new area beyond existing floors; microscopic tilted wall slivers on
  // flat prismatic STEP meshes cannot produce any terrace and would otherwise trigger 15+ full-part cleanRegion passes.
  const terraces =
    slopedTriangles.length && polyArea(slopedRegion) >= 0.5
      ? slopeTerraces(
          slopedTriangles,
          footprint,
          top,
          levels.map(level => level.z),
          pockets.map(pocket => ({ z: pocket.floorZ, region: pocket.strictRegion })),
          higherThan
        )
      : [];

  return {
    thickness,
    footprint,
    outlines,
    throughHoles,
    levels,
    pockets,
    ...(terraces.length && {
      terraces,
      slopeSurface: {
        // Only the triangles a ball end over the slopes can reach.
        triangles: (box =>
          upTriangles.filter(
            tri =>
              Math.max(tri[0][0], tri[1][0], tri[2][0]) >= box.minX - kSlopeSurfaceMargin &&
              Math.min(tri[0][0], tri[1][0], tri[2][0]) <= box.maxX + kSlopeSurfaceMargin &&
              Math.max(tri[0][1], tri[1][1], tri[2][1]) >= box.minY - kSlopeSurfaceMargin &&
              Math.min(tri[0][1], tri[1][1], tri[2][1]) <= box.maxY + kSlopeSurfaceMargin
          ))(bounds2(slopedRegion)),
        region: slopedRegion,
        // The spread's main axis: the direction most of the slopes fall in, one way or the other.
        steepest,
        fall: (angle => ({ x: Math.cos(angle), y: Math.sin(angle) }))(0.5 * Math.atan2(2 * fall[1]!, fall[0]! - fall[2]!)),
      },
    }),
    bottomFaces: [...bottomByZ.entries()].map(([z, area]) => ({ z, area })).sort((a, b) => b.z - a.z),
    slopedArea,
  };
}
