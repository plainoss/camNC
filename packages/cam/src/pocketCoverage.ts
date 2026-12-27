import { geometryTolerances, planAccuracy } from './accuracy';
import { polyArea, type PathsD } from './geom';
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
  readonly targetOver?: PathsD;
  readonly targetUnder?: PathsD;
  readonly targetCoarseOver?: PathsD;
  readonly targetCoarseUnder?: PathsD;
}

function fastToleranceFor(radius: number, diameter: number, tolerance: number): number | undefined {
  if (radius <= 0) return undefined;
  const fastTol = Math.min(0.001, Math.max(tolerance, 0.0005), radius / 16, diameter / 32);
  if (fastTol > Math.max(tolerance * 2, 2 * pocketQueryGuard) && radius > 2 * fastTol && diameter / 2 > 2 * fastTol) {
    return fastTol;
  }
  return undefined;
}

function coarseToleranceFor(radius: number, diameter: number, fastTol: number | undefined): number | undefined {
  if (fastTol === undefined || radius <= 0) return undefined;
  const coarseTol = Math.min(0.015, Math.max(fastTol * 4, 0.005), radius / 16, diameter / 32);
  if (coarseTol > Math.max(fastTol * 2, 2 * pocketQueryGuard) && radius > 2 * coarseTol && diameter / 2 > 2 * coarseTol) {
    return coarseTol;
  }
  return undefined;
}

function reachableTarget(region: PathsD, erodeRadius: number, dilateRadius: number, tolerance: number, material?: PathsD): PathsD {
  const reachable = intersect(offset(offset(region, -erodeRadius, tolerance), dilateRadius, tolerance), region);
  return material ? intersect(reachable, material) : reachable;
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
  const fastTol = fastToleranceFor(radius, diameter, tolerance);
  const coarseTol = coarseToleranceFor(radius, diameter, fastTol);
  let targetCache: PathsD | undefined;
  let targetOverCache: PathsD | undefined;
  let targetUnderCache: PathsD | undefined;
  let targetCoarseOverCache: PathsD | undefined;
  let targetCoarseUnderCache: PathsD | undefined;
  const scope: PocketCoverageScope = {
    radius,
    tolerance,
    get target() {
      return (targetCache ??= reachableTarget(region, diameter / 2, diameter / 2, tolerance, material));
    },
  };
  if (fastTol !== undefined) {
    Object.defineProperties(scope, {
      targetOver: {
        configurable: true,
        enumerable: false,
        get() {
          return (targetOverCache ??= reachableTarget(region, diameter / 2 - 2 * fastTol, diameter / 2 + 2 * fastTol, fastTol, material));
        },
      },
      targetUnder: {
        configurable: true,
        enumerable: false,
        get() {
          return (targetUnderCache ??= reachableTarget(region, diameter / 2 + 2 * fastTol, diameter / 2 - 2 * fastTol, fastTol, material));
        },
      },
    });
  }
  if (coarseTol !== undefined) {
    Object.defineProperties(scope, {
      targetCoarseOver: {
        configurable: true,
        enumerable: false,
        get() {
          return (targetCoarseOverCache ??= reachableTarget(
            region,
            diameter / 2 - 2 * coarseTol,
            diameter / 2 + 2 * coarseTol,
            coarseTol,
            material
          ));
        },
      },
      targetCoarseUnder: {
        configurable: true,
        enumerable: false,
        get() {
          return (targetCoarseUnderCache ??= reachableTarget(
            region,
            diameter / 2 + 2 * coarseTol,
            diameter / 2 - 2 * coarseTol,
            coarseTol,
            material
          ));
        },
      },
    });
  }
  return scope;
}

function ringMinExtent(ring: PathsD): number {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const path of ring) {
    for (const pt of path) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  return minX <= maxX && minY <= maxY ? Math.min(maxX - minX, maxY - minY) : 0;
}

function ringBand(ring: PathsD, minExtent: number, radius: number, tolerance: number): PathsD {
  const outer = offset(ring, radius, tolerance);
  // On the 1e-6 query grid, coordinate rounding shifts bounds by <= 1e-6 per side, so any ring narrower than
  // 2 * radius - 2e-6 has an empty inward offset and needs no Clipper pass.
  if (minExtent <= 2 * radius - 2e-6) return outer;
  const inner = offset(ring, -radius, tolerance);
  return inner.length ? difference(outer, inner) : outer;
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
  const activeScope = scope ?? pocketCoverageScope(region, diameter, settings, material);
  const { radius, tolerance } = activeScope;
  if (radius <= 0) return false;
  const ringExtents = rings.map(ringMinExtent);
  const fastTol = fastToleranceFor(radius, diameter, tolerance);
  const coarseTol = coarseToleranceFor(radius, diameter, fastTol);
  if (coarseTol !== undefined) {
    const targetCoarseOver = activeScope.targetCoarseOver;
    if (targetCoarseOver !== undefined) {
      if (!targetCoarseOver.length) return true;
      const rUnder = radius - 2 * coarseTol;
      const bandsUnder = rings.map((ring, i) => ringBand(ring, ringExtents[i]!, rUnder, coarseTol));
      const unionUnder = unionMany(bandsUnder);
      if (difference(targetCoarseOver, unionUnder).length === 0) return true;

      const targetCoarseUnder = activeScope.targetCoarseUnder;
      if (targetCoarseUnder !== undefined && targetCoarseUnder.length) {
        const rOver = radius + 2 * coarseTol;
        const bandsOver = rings.map((ring, i) => ringBand(ring, ringExtents[i]!, rOver, coarseTol));
        const unionOver = unionMany(bandsOver);
        const uncovered = difference(targetCoarseUnder, unionOver);
        if (uncovered.length > 0 && polyArea(uncovered) > 1e-3) return false;
      }
    }
  }
  if (fastTol !== undefined) {
    const targetOver = activeScope.targetOver;
    if (targetOver !== undefined) {
      if (!targetOver.length) return true;
      const rUnder = radius - 2 * fastTol;
      const bandsUnder = rings.map((ring, i) => ringBand(ring, ringExtents[i]!, rUnder, fastTol));
      const unionUnder = unionMany(bandsUnder);
      if (difference(targetOver, unionUnder).length === 0) return true;

      const targetUnder = activeScope.targetUnder;
      let unionOver: PathsD | undefined;
      if (targetUnder !== undefined && targetUnder.length) {
        const rOver = radius + 2 * fastTol;
        const bandsOver = rings.map((ring, i) => ringBand(ring, ringExtents[i]!, rOver, fastTol));
        unionOver = unionMany(bandsOver);
        const uncovered = difference(targetUnder, unionOver);
        if (uncovered.length > 0 && polyArea(uncovered) > 1e-3) return false;
      }

      // If fast target brackets only failed on collapsed thin strips or corner fillets in targetOver/targetUnder,
      // the conservative bands can still decide directly against exact target without computing nm-scale bands.
      const exactTarget = activeScope.target;
      if (difference(exactTarget, unionUnder).length === 0) return true;
      if (unionOver) {
        const uncoveredExact = difference(exactTarget, unionOver);
        if (uncoveredExact.length > 0 && polyArea(uncoveredExact) > 1e-3) return false;
      }
    }
  }
  const bands = rings.map((ring, i) => ringBand(ring, ringExtents[i]!, radius, tolerance));
  return difference(activeScope.target, unionMany(bands)).length === 0;
}

export function pocketRowsCoverFloor(
  region: PathsD,
  lines: PathsD,
  diameter: number,
  settings: CamSettings,
  material: PathsD,
  scope?: PocketCoverageScope
): boolean {
  const activeScope = scope ?? pocketCoverageScope(region, diameter, settings, material);
  const { radius, tolerance } = activeScope;
  if (radius <= 0) return false;
  const fastTol = fastToleranceFor(radius, diameter, tolerance);
  const coarseTol = coarseToleranceFor(radius, diameter, fastTol);
  if (coarseTol !== undefined) {
    const targetCoarseOver = activeScope.targetCoarseOver;
    if (targetCoarseOver !== undefined) {
      if (!targetCoarseOver.length) return true;
      const sweptUnder = coveragePolylineSweep(lines, radius - 2 * coarseTol, coarseTol);
      if (difference(targetCoarseOver, sweptUnder).length === 0) return true;

      const targetCoarseUnder = activeScope.targetCoarseUnder;
      if (targetCoarseUnder !== undefined && targetCoarseUnder.length) {
        const sweptOver = coveragePolylineSweep(lines, radius + 2 * coarseTol, coarseTol);
        const uncovered = difference(targetCoarseUnder, sweptOver);
        if (uncovered.length > 0 && polyArea(uncovered) > 1e-3) return false;
      }
    }
  }
  if (fastTol !== undefined) {
    const targetOver = activeScope.targetOver;
    if (targetOver !== undefined) {
      if (!targetOver.length) return true;
      const sweptUnder = coveragePolylineSweep(lines, radius - 2 * fastTol, fastTol);
      if (difference(targetOver, sweptUnder).length === 0) return true;

      const targetUnder = activeScope.targetUnder;
      let sweptOver: PathsD | undefined;
      if (targetUnder !== undefined && targetUnder.length) {
        sweptOver = coveragePolylineSweep(lines, radius + 2 * fastTol, fastTol);
        const uncovered = difference(targetUnder, sweptOver);
        if (uncovered.length > 0 && polyArea(uncovered) > 1e-3) return false;
      }

      const exactTarget = activeScope.target;
      if (difference(exactTarget, sweptUnder).length === 0) return true;
      if (sweptOver) {
        const uncoveredExact = difference(exactTarget, sweptOver);
        if (uncoveredExact.length > 0 && polyArea(uncoveredExact) > 1e-3) return false;
      }
    }
  }
  const swept = coveragePolylineSweep(lines, radius, tolerance);
  return difference(activeScope.target, swept).length === 0;
}
