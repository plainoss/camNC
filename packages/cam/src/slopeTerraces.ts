import { areaD, type PathD, type PathsD } from 'clipper2-ts';
import { cleanRegion, difference, polyArea, union, unionMany, type Vec3 } from './geom';

/**
 * One step of a sloped face cut with a flat bit: everywhere the part's top is at or below `z`, the bit's flat end may
 * go down to `z`. Cut top-down, the steps follow the slope, leaving at most one step of material above it.
 */
export interface SlopeTerrace {
  z: number;
  /** Where the bit may cut down to `z`, strictly inside the part (top view). Includes the deeper steps and floors. */
  strictRegion: PathsD;
}

/** Height of each step up a sloped face, mm: what a flat bit leaves of the slope at most. */
export const kTerraceStep = 0.5;
/** At most this many steps per part, however tall its slopes: the step grows instead. */
const kMaxTerraces = 200;
const Z_TOL = 0.005;

/** The part of a triangle above height `z`, seen from the top, counter-clockwise; empty if none of it is. */
function aboveZ(tri: [Vec3, Vec3, Vec3], z: number): PathD {
  const out: PathD = [];
  for (let i = 0; i < 3; i++) {
    const a = tri[i]!,
      b = tri[(i + 1) % 3]!;
    const inA = a[2] > z,
      inB = b[2] > z;
    if (inA) out.push({ x: a[0], y: a[1] });
    if (inA !== inB) {
      const t = (z - a[2]) / (b[2] - a[2]);
      out.push({ x: a[0] + t * (b[0] - a[0]), y: a[1] + t * (b[1] - a[1]) });
    }
  }
  if (out.length < 3) return [];
  return areaD(out) < 0 ? out.reverse() : out;
}

/**
 * The steps that cut a part's up-facing sloped faces, top first. `higherThan(z, sloped)` is the material above `z`
 * from the part's flat faces together with `sloped`, as the pockets see it; `floors` are the pockets' own floors, so a
 * step that adds nothing to the floors below it is left out.
 */
export function slopeTerraces(
  sloped: [Vec3, Vec3, Vec3][],
  footprint: PathsD,
  top: number,
  flatLevels: number[],
  floors: { z: number; region: PathsD }[],
  higherThan: (z: number, sloped: PathsD) => PathsD,
  step = kTerraceStep
): SlopeTerrace[] {
  if (!sloped.length) return [];
  const spans = sloped
    .map(tri => ({
      tri,
      low: Math.min(tri[0][2], tri[1][2], tri[2][2]),
      high: Math.max(tri[0][2], tri[1][2], tri[2][2]),
    }))
    .sort((a, b) => b.low - a.low);
  // Not Math.min(...): an imported part can have more sloped triangles than a call takes arguments.
  const low = spans.reduce((min, s) => Math.min(min, s.low), Infinity);
  const high = Math.min(
    top,
    spans.reduce((max, s) => Math.max(max, s.high), -Infinity)
  );
  if (high - low <= Z_TOL) return [];
  const dz = Math.max(step, (high - low) / kMaxTerraces);
  // From the bottom of the slopes up, so the lowest step meets the floor a slope rises from. A flat face's own height
  // is its pocket's, not a step's.
  const heights: number[] = [];
  for (let z = low + dz; z < high - Z_TOL; z += dz)
    if (z > Z_TOL && !flatLevels.some(level => Math.abs(level - z) < 2 * Z_TOL)) heights.push(+z.toFixed(4));
  heights.reverse();

  // Pre-bucket floors by distinct z and build descending-Z cumulative suffix unions once.
  const floorBuckets = new Map<number, PathsD>();
  for (const floor of floors) {
    if (!floor.region.length) continue;
    let list = floorBuckets.get(floor.z);
    if (!list) floorBuckets.set(floor.z, (list = []));
    list.push(...floor.region);
  }
  const sortedFloorBuckets = [...floorBuckets.entries()].sort((a, b) => b[0] - a[0]);
  const floorSuffixes: { z: number; union: PathsD }[] = new Array(sortedFloorBuckets.length);
  let cumulativeFloor: PathsD = [];
  for (let i = sortedFloorBuckets.length - 1; i >= 0; i--) {
    const [fz, region] = sortedFloorBuckets[i]!;
    cumulativeFloor = cumulativeFloor.length ? union(cumulativeFloor, region) : union(region);
    floorSuffixes[i] = { z: fz, union: cumulativeFloor };
  }

  // The sloped faces above each height, built up top-down: triangles wholly above z (s.low >= z) are absorbed once
  // into `doneAbove`, and only active straddling triangles (s.low < z && s.high > z) are clipped and unioned at z.
  let doneAbove: PathsD = [];
  let absorbIdx = 0;
  let floorIdx = 0;
  const terraces: SlopeTerrace[] = [];
  for (const z of heights) {
    const newlyDone: PathsD = [];
    while (absorbIdx < spans.length && spans[absorbIdx]!.low >= z) {
      const s = spans[absorbIdx++]!;
      if (s.high > z) {
        const p = aboveZ(s.tri, z);
        if (p.length) newlyDone.push(p);
      }
    }
    if (newlyDone.length) {
      const mergedNew = unionMany(newlyDone);
      doneAbove = doneAbove.length ? union(doneAbove, mergedNew) : mergedNew;
    }
    const active: PathsD = [];
    for (let i = absorbIdx; i < spans.length; i++) {
      const s = spans[i]!;
      if (s.high > z) {
        const p = aboveZ(s.tri, z);
        if (p.length) active.push(p);
      }
    }
    const above = active.length ? (doneAbove.length ? union(doneAbove, unionMany(active)) : unionMany(active)) : doneAbove;
    const higher = higherThan(z, above);
    const strictRegion = difference(cleanRegion(difference(footprint, higher), 0.01, 0.5), higher);
    if (!strictRegion.length) continue;
    // What this step adds to the floors below it: nothing, and it is no step of a slope.
    while (floorIdx < floorSuffixes.length && floorSuffixes[floorIdx]!.z >= z - Z_TOL) floorIdx++;
    const below = floorIdx < floorSuffixes.length ? floorSuffixes[floorIdx]!.union : [];
    if (polyArea(below.length ? difference(strictRegion, below) : strictRegion) < 0.5) continue;
    terraces.push({ z, strictRegion });
  }
  return terraces;
}
