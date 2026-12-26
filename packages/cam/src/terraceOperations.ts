import type { PathsD } from 'clipper2-ts';
import { geometryTolerances } from './accuracy';
import { openPocketRegion, type PartFeatures } from './features';
import { difference, offset, union } from './geom';
import { offsetToleranceFor } from './passPlanning';
import { pocketOperation } from './pocketOperation';
import type { CamSettings, Operation, Tool } from './toolpathTypes';

const round2 = (v: number) => +v.toFixed(2);

/**
 * The operations that cut a part's sloped faces in steps (`features.terraces`), top first, each one step deep. A step
 * cuts only what is left of its slope: the floors the slopes rise from are cleared by the pockets, so it stays out of
 * them but for a bit's width, where it meets them. Every step is cut within the previous one's region, so the steps
 * are right whether they run before the pockets or after them. A step starts at the previous step's height only when
 * that step was cut the same way with the same bit: operations are later sorted smallest bit first, so a step cut
 * with another bit, or kept inside the part, may run before the steps above it, and starts at the stock top.
 * `keptInside` tells whether any step was kept inside the part: past its edge, the stock is then still there.
 */
export function terraceOperations(
  features: PartFeatures,
  top: number,
  tools: Tool[],
  s: CamSettings,
  clashes: ((operation: Operation) => boolean) | undefined,
  warnings: string[]
): { ops: Operation[]; keptInside: boolean } {
  const terraces = features.terraces ?? [];
  const tolerance = offsetToleranceFor(s);
  const openTolerances = geometryTolerances(s.geometryTolerance, s.sourceTolerance);
  // Precompute cumulative pocket floor unions per distinct floorZ threshold (strict < terrace.z).
  const floorBuckets = new Map<number, PathsD>();
  for (const pocket of features.pockets) {
    if (!pocket.strictRegion.length) continue;
    let list = floorBuckets.get(pocket.floorZ);
    if (!list) floorBuckets.set(pocket.floorZ, (list = []));
    list.push(...pocket.strictRegion);
  }
  const sortedFloorBuckets = [...floorBuckets.entries()].sort((a, b) => b[0] - a[0]);
  const floorSuffixes: { floorZ: number; union: PathsD }[] = new Array(sortedFloorBuckets.length);
  let cumulativeFloor: PathsD = [];
  for (let i = sortedFloorBuckets.length - 1; i >= 0; i--) {
    const [floorZ, region] = sortedFloorBuckets[i]!;
    cumulativeFloor = cumulativeFloor.length ? union(cumulativeFloor, region) : union(region);
    floorSuffixes[i] = { floorZ, union: cumulativeFloor };
  }
  const floorsBelow = (z: number): PathsD => {
    for (let i = 0; i < floorSuffixes.length; i++) {
      if (floorSuffixes[i]!.floorZ < z) return floorSuffixes[i]!.union;
    }
    return [];
  };
  const clearCache = new Map<PathsD, Map<number, PathsD>>();
  const clearFor = (floors: PathsD, tool: Tool): PathsD => {
    if (!floors.length) return [];
    let byDiameter = clearCache.get(floors);
    if (!byDiameter) clearCache.set(floors, (byDiameter = new Map()));
    let cached = byDiameter.get(tool.diameter);
    if (!cached) {
      cached = offset(floors, -tool.diameter, tolerance);
      byDiameter.set(tool.diameter, cached);
    }
    return cached;
  };
  const ops: Operation[] = [];
  let keptInside = false;
  let from = top;
  let previous: string | undefined;
  terraces.forEach((terrace, i) => {
    if (terrace.z >= from) return;
    // The pockets' floors under this step are clear down to below it.
    const floors = floorsBelow(terrace.z);
    // Over the floors the step only has the bit's width to cut: there it is open, as a pocket is past the part's edge.
    const left = (region: PathsD, tool: Tool) => (floors.length ? difference(region, clearFor(floors, tool)) : region);
    const open = (tool: Tool) => openPocketRegion(features.outlines, terrace, tool.diameter / 2 + 1, openTolerances);
    const fits = (region: PathsD, tool: Tool) => offset(region, -tool.diameter / 2, tolerance).length > 0;
    const leftOpenCache = new Map<Tool, PathsD>();
    const leftOpen = (tool: Tool) => {
      let cached = leftOpenCache.get(tool);
      if (!cached) {
        cached = left(open(tool), tool);
        leftOpenCache.set(tool, cached);
      }
      return cached;
    };
    const tool = tools.find(t => fits(leftOpen(t), t));
    // Nothing to warn about: where no bit fits (the bottom of a V, the foot of a fillet) the step is narrower than any
    // bit, and what stays is no more than the steps leave everywhere.
    if (!tool) return;
    const depth = round2(features.thickness - terrace.z);
    const named = (region: PathsD, contained: boolean): Operation => {
      const way = `${tool.diameter}${contained ? ' inside' : ''}`;
      return {
        ...pocketOperation(`Slope ${i + 1} z=${terrace.z}`, region, way === previous ? from : top, terrace.z, tool, s),
        title: `Sloped faces, step ${i + 1} of ${terraces.length}, ${depth} deep`,
      };
    };
    let op = named(leftOpen(tool), false);
    let contained = false;
    // Past an open edge the bit would reach a neighboring part: keep it inside the part, as a contained pocket does.
    if (clashes?.(op)) {
      const inside = left(terrace.strictRegion, tool);
      if (!fits(inside, tool)) return;
      op = named(inside, true);
      contained = true;
      if (clashes(op)) return warnings.push(`slope z=${terrace.z}: the path reaches a neighboring part; move the parts farther apart`);
    }
    ops.push(op);
    if (contained) keptInside = true;
    from = terrace.z;
    previous = `${tool.diameter}${contained ? ' inside' : ''}`;
  });
  return { ops, keptInside };
}
