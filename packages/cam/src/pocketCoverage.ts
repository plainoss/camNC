import { geometryTolerances, planAccuracy } from './accuracy';
import type { PathsD } from './geom';
import {
  coverageDifference as difference,
  coverageIntersection as intersect,
  coverageOffset as offset,
  coveragePolylineSweep,
  coverageUnionMany as unionMany,
  pocketQueryGuard,
} from './pocketCoverageQuery';
import type { CamSettings } from './toolpathTypes';

export interface PocketCoverageScope {
  radius: number;
  target: PathsD;
  tolerance: number;
}

/** Cutter radius remaining after the same full-path uncertainty used to certify the floor sweep. */
export function pocketCoverageRadius(diameter: number, settings: CamSettings): number {
  const budget = planAccuracy(settings.geometryTolerance, settings.sourceTolerance).budget;
  const tolerance = geometryTolerances(settings.geometryTolerance, settings.sourceTolerance).offset;
  const deviation = budget.fitting + budget.outputRounding + budget.controllerRounding;
  // Shrink the proved sweep for fitting, polygon/offset quantization and the capsule approximation.
  return diameter / 2 - budget.import - deviation - budget.polygonRounding - 2 * tolerance - pocketQueryGuard;
}

/** Precompute the reachable-floor target and proof radius so refinement loops don't repeat the morphological opening. */
export function pocketCoverageScope(region: PathsD, diameter: number, settings: CamSettings, material?: PathsD): PocketCoverageScope {
  const budget = planAccuracy(settings.geometryTolerance, settings.sourceTolerance).budget;
  // At most six target/band offset or capsule chord approximations affect comparison.
  // This third-sized query tolerance therefore fits within the unchanged two-source-offset reserve above.
  const tolerance = geometryTolerances(settings.geometryTolerance, settings.sourceTolerance).offset / 3;
  const guaranteedRadius = pocketCoverageRadius(diameter, settings);
  // Every nominal reachable point must be within the unchanged total tolerance of
  // the conservative physical sweep. Dilating that sweep by total is a distance
  // bound; eroding the target is not equivalent at cusps between retained islands.
  const radius = guaranteedRadius > 0 ? guaranteedRadius + budget.total : guaranteedRadius;
  const reachable = intersect(offset(offset(region, -diameter / 2, tolerance), diameter / 2, tolerance), region);
  const target = material ? intersect(reachable, material) : reachable;
  return { radius, target, tolerance };
}

/** Check actual rounded ring geometry, not only nominal spacing between parallel offsets. */
export function pocketRingsCoverFloor(
  region: PathsD,
  rings: PathsD[],
  diameter: number,
  settings: CamSettings,
  material?: PathsD,
  scope?: PocketCoverageScope
): boolean {
  const { radius, target, tolerance } = scope ?? pocketCoverageScope(region, diameter, settings, material);
  if (radius <= 0) return false;
  const bands = rings.map(ring => {
    const outer = offset(ring, radius, tolerance);
    const inner = offset(ring, -radius, tolerance);
    return inner.length ? difference(outer, inner) : outer;
  });
  return difference(target, unionMany(bands)).length === 0;
}

export function pocketRowsCoverFloor(
  region: PathsD,
  lines: PathsD,
  diameter: number,
  settings: CamSettings,
  material: PathsD,
  scope?: PocketCoverageScope
): boolean {
  const { radius, target, tolerance } = scope ?? pocketCoverageScope(region, diameter, settings, material);
  if (radius <= 0) return false;
  const swept = coveragePolylineSweep(lines, radius, tolerance);
  return difference(target, swept).length === 0;
}
