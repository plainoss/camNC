import { geometryTolerances, planAccuracy } from './accuracy';
import { polyArea, type PathD, type PathsD } from './geom';
import {
  coverageDifference as difference,
  coverageIntersection as intersect,
  coverageOffset as offset,
  coveragePolylineSweep,
  coverageUnionMany as unionMany,
  pocketQueryGuard,
  pocketQueryUnit,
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

type Box2 = { minX: number; minY: number; maxX: number; maxY: number };
type RingMetrics = Box2 & { minExtent: number };
type RingBandCacheEntry = { input: Float64Array; band: PathsD };
type SweepCacheEntry = { input: Float64Array; swept: PathsD };
export type RowSweepCache = Map<string, SweepCacheEntry>;

const kMaxRingBandCacheEntries = 512;
const kMaxRowSweepCacheEntries = 4096;
const kSweepQuantScale = 1e6;
const scopeRingBandCache = new WeakMap<PocketCoverageScope, Map<string, RingBandCacheEntry>>();
const scopeRowSweepCache = new WeakMap<PocketCoverageScope, RowSweepCache>();

function pathsBounds2(paths: PathsD): Box2 {
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!;
    for (let j = 0; j < path.length; j++) {
      const pt = path[j]!;
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  return { minX, minY, maxX, maxY };
}

function ringMetrics(ring: PathsD): RingMetrics {
  const b = pathsBounds2(ring);
  return { ...b, minExtent: b.minX <= b.maxX && b.minY <= b.maxY ? Math.min(b.maxX - b.minX, b.maxY - b.minY) : 0 };
}

function boxesOverlapPadded(a: Box2, b: Box2, pad: number): boolean {
  return a.maxX + pad >= b.minX && a.minX - pad <= b.maxX && a.maxY + pad >= b.minY && a.minY - pad <= b.maxY;
}

function hashFloat64Array(input: Float64Array): string {
  const words = new Uint32Array(input.buffer, input.byteOffset, input.length * 2);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    h1 = Math.imul(h1 ^ word, 0x01000193);
    h2 = Math.imul(h2 ^ word, 0x5bd1e995) ^ (h2 >>> 15);
  }
  return `${input.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function encodeRingBandKey(ring: PathsD, radius: number, tolerance: number): { key: string; input: Float64Array } | undefined {
  if (!Number.isFinite(radius) || !Number.isFinite(tolerance)) return undefined;
  let totalPts = 0;
  for (let i = 0; i < ring.length; i++) totalPts += ring[i]!.length;
  const input = new Float64Array(3 + ring.length + totalPts * 2);
  let k = 0;
  input[k++] = radius;
  input[k++] = tolerance;
  input[k++] = ring.length;
  for (let i = 0; i < ring.length; i++) {
    const path = ring[i]!;
    input[k++] = path.length;
    for (let j = 0; j < path.length; j++) {
      const pt = path[j]!;
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return undefined;
      input[k++] = pt.x;
      input[k++] = pt.y;
    }
  }
  return { key: hashFloat64Array(input), input };
}

function encodeLineSweepKey(line: PathD, radius: number, tolerance: number): { key: string; input: Float64Array } | undefined {
  if (!Number.isFinite(radius) || !Number.isFinite(tolerance)) return undefined;
  const input = new Float64Array(2 + line.length * 2);
  input[0] = radius;
  input[1] = tolerance;
  let k = 2;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const words = new Uint32Array(input.buffer, input.byteOffset, 4);
  for (let i = 0; i < 4; i++) {
    const word = words[i]!;
    h1 = Math.imul(h1 ^ word, 0x01000193);
    h2 = Math.imul(h2 ^ word, 0x5bd1e995) ^ (h2 >>> 15);
  }
  for (let i = 0; i < line.length; i++) {
    const pt = line[i]!;
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return undefined;
    input[k++] = pt.x;
    input[k++] = pt.y;
    const qx = Math.round(pt.x * kSweepQuantScale) | 0;
    const qy = Math.round(pt.y * kSweepQuantScale) | 0;
    h1 = Math.imul(h1 ^ qx, 0x01000193);
    h2 = Math.imul(h2 ^ qy, 0x5bd1e995) ^ (h2 >>> 15);
  }
  return { key: `${input.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`, input };
}

function sameFloats(a: Float64Array, b: Float64Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function ringBand(ring: PathsD, minExtent: number, radius: number, tolerance: number): PathsD {
  const outer = offset(ring, radius, tolerance);
  // On the 1e-6 query grid, coordinate rounding shifts bounds by <= 1e-6 per side, so any ring narrower than
  // 2 * radius - 2e-6 has an empty inward offset and needs no Clipper pass.
  if (minExtent <= 2 * radius - 2e-6) return outer;
  const inner = offset(ring, -radius, tolerance);
  return inner.length ? difference(outer, inner) : outer;
}

function cachedRingBand(ring: PathsD, minExtent: number, radius: number, tolerance: number, scope: PocketCoverageScope): PathsD {
  const encoded = encodeRingBandKey(ring, radius, tolerance);
  if (!encoded) return ringBand(ring, minExtent, radius, tolerance);
  let cache = scopeRingBandCache.get(scope);
  if (!cache) {
    cache = new Map();
    scopeRingBandCache.set(scope, cache);
  }
  const hit = cache.get(encoded.key);
  if (hit && sameFloats(hit.input, encoded.input)) {
    cache.delete(encoded.key);
    cache.set(encoded.key, hit);
    return hit.band;
  }
  const band = ringBand(ring, minExtent, radius, tolerance);
  if (!cache.has(encoded.key) && cache.size >= kMaxRingBandCacheEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(encoded.key, { input: encoded.input, band });
  return band;
}

function unionRingBands(
  rings: PathsD[],
  metrics: RingMetrics[],
  targetBox: Box2,
  radius: number,
  tolerance: number,
  scope: PocketCoverageScope,
  pad = Math.max(0, radius) + 2 * tolerance + 0.01
): PathsD {
  const bands: PathsD[] = [];
  for (let i = 0; i < rings.length; i++) {
    const m = metrics[i]!;
    if (!boxesOverlapPadded(m, targetBox, pad)) continue;
    const band = cachedRingBand(rings[i]!, m.minExtent, radius, tolerance, scope);
    if (band.length) bands.push(band);
  }
  if (!bands.length) return [];
  return bands.length === 1 ? bands[0]! : unionMany(bands);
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
  if (rings.length === 0) return activeScope.target.length === 0;
  const metrics = rings.map(ringMetrics);
  const fastTol = fastToleranceFor(radius, diameter, tolerance);
  const coarseTol = coarseToleranceFor(radius, diameter, fastTol);
  if (coarseTol !== undefined) {
    const rUnder = radius - 2 * coarseTol;
    if (rUnder > diameter / 2) {
      const targetCoarseOver = activeScope.targetCoarseOver;
      if (targetCoarseOver !== undefined) {
        if (!targetCoarseOver.length) return true;
        const unionUnder = unionRingBands(rings, metrics, pathsBounds2(targetCoarseOver), rUnder, coarseTol, activeScope);
        if (difference(targetCoarseOver, unionUnder).length === 0) return true;
      }
    }
    const targetCoarseUnder = activeScope.targetCoarseUnder;
    if (targetCoarseUnder !== undefined) {
      if (targetCoarseUnder.length) {
        const rOver = radius + 2 * coarseTol;
        const unionOver = unionRingBands(rings, metrics, pathsBounds2(targetCoarseUnder), rOver, coarseTol, activeScope);
        const uncovered = difference(targetCoarseUnder, unionOver);
        if (uncovered.length > 0 && polyArea(uncovered) > 1e-3) return false;
      } else if (rUnder <= diameter / 2 && activeScope.targetCoarseOver !== undefined && !activeScope.targetCoarseOver.length) {
        return true;
      }
    }
  }
  // Skip the intermediate fastTol bracket when coarseTol already screened large gaps and r - 2 * fastTol cannot
  // clear a nominal diameter / 2 wall offset (falling straight to exact instead of paying both fastTol and exact).
  if (fastTol !== undefined && (coarseTol === undefined || radius - 2 * fastTol > diameter / 2)) {
    const targetOver = activeScope.targetOver;
    if (targetOver !== undefined) {
      if (!targetOver.length) return true;
      const targetOverBox = pathsBounds2(targetOver);
      const rUnder = radius - 2 * fastTol;
      const unionUnder = unionRingBands(
        rings,
        metrics,
        targetOverBox,
        rUnder,
        fastTol,
        activeScope,
        Math.max(0, rUnder) + 4 * fastTol + 0.02
      );
      if (difference(targetOver, unionUnder).length === 0) return true;

      const targetUnder = activeScope.targetUnder;
      let unionOver: PathsD | undefined;
      if (targetUnder !== undefined && targetUnder.length) {
        const rOver = radius + 2 * fastTol;
        unionOver = unionRingBands(rings, metrics, targetOverBox, rOver, fastTol, activeScope, Math.max(0, rOver) + 4 * fastTol + 0.02);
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
  const exactTarget = activeScope.target;
  if (!exactTarget.length) return true;
  const bands = unionRingBands(rings, metrics, pathsBounds2(exactTarget), radius, tolerance, activeScope);
  return difference(exactTarget, bands).length === 0;
}

function cachedLineSweep(line: PathD, radius: number, tolerance: number, cache: RowSweepCache): PathsD {
  const encoded = encodeLineSweepKey(line, radius, tolerance);
  if (!encoded) return coveragePolylineSweep([line], radius, tolerance);
  const hit = cache.get(encoded.key);
  if (hit && sameFloats(hit.input, encoded.input)) {
    cache.delete(encoded.key);
    cache.set(encoded.key, hit);
    return hit.swept;
  }
  const swept = coveragePolylineSweep([line], radius, tolerance);
  if (!cache.has(encoded.key) && cache.size >= kMaxRowSweepCacheEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(encoded.key, { input: encoded.input, swept });
  return swept;
}

function unionSweptLines(
  activeLines: { line: PathD; box: Box2 }[],
  targetBox: Box2,
  radius: number,
  tolerance: number,
  cache: RowSweepCache,
  pad = Math.max(0, radius) + 2 * tolerance + 0.01
): PathsD {
  if (radius - 2 * pocketQueryUnit <= 0 || !activeLines.length) return [];
  const sweeps: PathsD[] = [];
  for (let i = 0; i < activeLines.length; i++) {
    const item = activeLines[i]!;
    if (!boxesOverlapPadded(item.box, targetBox, pad)) continue;
    const swept = cachedLineSweep(item.line, radius, tolerance, cache);
    if (swept.length) sweeps.push(swept);
  }
  if (!sweeps.length) return [];
  return sweeps.length === 1 ? sweeps[0]! : unionMany(sweeps);
}

export function pocketRowsCoverFloor(
  region: PathsD,
  lines: PathsD,
  diameter: number,
  settings: CamSettings,
  material: PathsD,
  scope?: PocketCoverageScope,
  sweepCache?: RowSweepCache
): boolean {
  const activeScope = scope ?? pocketCoverageScope(region, diameter, settings, material);
  const { radius, tolerance } = activeScope;
  if (radius <= 0) return false;
  const activeLines: { line: PathD; box: Box2 }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length >= 2) activeLines.push({ line, box: pathsBounds2([line]) });
  }
  if (!activeLines.length) return activeScope.target.length === 0;
  let cache = sweepCache ?? scopeRowSweepCache.get(activeScope);
  if (!cache) {
    cache = new Map();
    scopeRowSweepCache.set(activeScope, cache);
  }
  const fastTol = fastToleranceFor(radius, diameter, tolerance);
  const coarseTol = coarseToleranceFor(radius, diameter, fastTol);
  if (coarseTol !== undefined) {
    const targetCoarseOver = activeScope.targetCoarseOver;
    if (targetCoarseOver !== undefined) {
      if (!targetCoarseOver.length) return true;
      const rUnder = radius - 2 * coarseTol;
      const sweptUnder = unionSweptLines(activeLines, pathsBounds2(targetCoarseOver), rUnder, coarseTol, cache);
      if (difference(targetCoarseOver, sweptUnder).length === 0) return true;

      const targetCoarseUnder = activeScope.targetCoarseUnder;
      if (targetCoarseUnder !== undefined && targetCoarseUnder.length) {
        const rOver = radius + 2 * coarseTol;
        const sweptOver = unionSweptLines(activeLines, pathsBounds2(targetCoarseUnder), rOver, coarseTol, cache);
        const uncovered = difference(targetCoarseUnder, sweptOver);
        if (uncovered.length > 0 && polyArea(uncovered) > 1e-3) return false;
      }
    }
  }
  if (fastTol !== undefined) {
    const targetOver = activeScope.targetOver;
    if (targetOver !== undefined) {
      if (!targetOver.length) return true;
      const targetOverBox = pathsBounds2(targetOver);
      const rUnder = radius - 2 * fastTol;
      const sweptUnder = unionSweptLines(activeLines, targetOverBox, rUnder, fastTol, cache, Math.max(0, rUnder) + 4 * fastTol + 0.02);
      if (difference(targetOver, sweptUnder).length === 0) return true;

      const targetUnder = activeScope.targetUnder;
      let sweptOver: PathsD | undefined;
      if (targetUnder !== undefined && targetUnder.length) {
        const rOver = radius + 2 * fastTol;
        sweptOver = unionSweptLines(activeLines, targetOverBox, rOver, fastTol, cache, Math.max(0, rOver) + 4 * fastTol + 0.02);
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
  const exactTarget = activeScope.target;
  if (!exactTarget.length) return true;
  const swept = unionSweptLines(activeLines, pathsBounds2(exactTarget), radius, tolerance, cache);
  return difference(exactTarget, swept).length === 0;
}
