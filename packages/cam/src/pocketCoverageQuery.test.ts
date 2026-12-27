import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { machiningPart, rectangle } from '../test/machining-fixtures';
import { geometryTolerances, planAccuracy } from './accuracy';
import { openPocketRegion } from './features';
import type { PathsD } from './geom';
import { pocketCoverageRadius, pocketCoverageScope, pocketRingsCoverFloor, pocketRowsCoverFloor } from './pocketCoverage';
import { createPocketRings } from './pocketRings';
import { pocketRingSpacing } from './pocketSpacing';
import { camPart, DEFAULT_SETTINGS } from './toolpaths';
import { toGcode } from './gcode';
import { postedFloorDistance } from './testSetup';
import { coverageDifference, coverageIntersection, coverageOffset, coveragePolylineSweep, coverageUnionMany } from './pocketCoverageQuery';
import cuspRegion from '../test/pocketFloorCusp.json';
import type { CamSettings } from './toolpathTypes';

it('bounds distance to the complete reachable floor at retained-sliver cusps without endless refinement', () => {
  // Exact supplied region captured from cad-script's report-holes fixture; tiny retained
  // source contours remain intact. Target erosion incorrectly left fixed cusp residuals.
  const settings = { ...DEFAULT_SETTINGS };
  const diameter = 3.175;
  const rings = createPocketRings(cuspRegion, diameter / 2, 0, settings, pocketRingSpacing(settings, diameter));
  const before = structuredClone({ cuspRegion, rings });
  expect(rings).toHaveLength(7);
  expect(pocketRingsCoverFloor(cuspRegion, rings, diameter, settings)).toBe(true);
  expect({ cuspRegion, rings }).toEqual(before);
  // A genuine missing interior sweep still exceeds the same total distance budget.
  expect(pocketRingsCoverFloor(cuspRegion, rings.slice(0, 1), diameter, settings)).toBe(false);
});

it('preserves a ring hole when its signed contours straddle a union chunk boundary', () => {
  const fillers = Array.from({ length: 255 }, (_, i) => rectangle(100 + i * 3, 0, 101 + i * 3, 1));
  const outer = rectangle(0, 0, 20, 20);
  const hole = rectangle(5, 5, 15, 15).reverse();
  const groups = [...fillers.slice(0, 127).map(path => [path]), [outer, hole], ...fillers.slice(127).map(path => [path])];
  const union = coverageUnionMany(groups);
  expect(coverageDifference([rectangle(7, 7, 13, 13)], union)).toHaveLength(1);
  expect(coverageDifference([rectangle(1, 1, 4, 4)], union)).toHaveLength(0);
});

it('unions overlapping complete ring groups without filling their remaining holes', () => {
  const fillers = Array.from({ length: 511 }, (_, i) => [rectangle(100 + i * 3, 0, 101 + i * 3, 1)]);
  const ring = [rectangle(0, 0, 20, 20), rectangle(5, 5, 15, 15).reverse()];
  const overlap = [rectangle(10, 10, 25, 25), rectangle(17, 17, 23, 23).reverse()];
  const union = coverageUnionMany([...fillers.slice(0, 255), ring, overlap, ...fillers.slice(255)]);
  expect(coverageDifference([rectangle(6, 6, 9, 9)], union)).toHaveLength(1);
  expect(coverageDifference([rectangle(11, 11, 14, 14)], union)).toHaveLength(0);
  expect(coverageDifference([rectangle(18, 18, 19, 19)], union)).toHaveLength(0);
  expect(coverageDifference([rectangle(21, 21, 22, 22)], union)).toHaveLength(1);
});

it('proves the existing tight-tolerance small-island layout without inventing boundary residuals', () => {
  const settings = { ...DEFAULT_SETTINGS, geometryTolerance: 0.01 };
  const features = machiningPart([[rectangle(20, 20, 70, 50), rectangle(44.7, 34.7, 45.3, 35.3).reverse()]], 10.5);
  const diameter = 3.175;
  const region = openPocketRegion(
    features.outlines,
    features.pockets[0]!,
    diameter / 2 + 1,
    geometryTolerances(settings.geometryTolerance)
  );
  const rings = createPocketRings(region, diameter / 2, 0, settings, pocketRingSpacing(settings, diameter));
  const before = structuredClone({ region, rings });
  // Coarse query arithmetic previously returned four isolated negative-area contours here and triggered repeated refinement.
  expect(pocketRingsCoverFloor(region, rings, diameter, settings, features.outlines)).toBe(true);
  expect({ region, rings }).toEqual(before);
});

const declaredNearMinimum = (geometryTolerance: number) => {
  const budget = planAccuracy(geometryTolerance).budget;
  // Leave only 0.0014 mm for offset/smoothing/fitting: a valid near-minimum allocation.
  return geometryTolerance - budget.outputRounding - budget.controllerRounding - budget.polygonRounding - 0.0014;
};

// Zero-source variants exercise all three geometry tolerances across both cutters.
// Near-minimum declared-source variants all leave the same 0.0014 mm offset/smoothing/fitting budget,
// so cover both cutters across the tightest and widest geometry tolerances without repeating identical paths.
const coverageCases = [
  ...[0.007, 0.01, 0.05].flatMap(geometryTolerance =>
    [3.175, 6].map(diameter => ({ geometryTolerance, diameter, sourceTolerance: 0, source: 'zero' as const }))
  ),
  { geometryTolerance: 0.007, diameter: 3.175, sourceTolerance: declaredNearMinimum(0.007), source: 'near-minimum' as const },
  { geometryTolerance: 0.05, diameter: 6, sourceTolerance: declaredNearMinimum(0.05), source: 'near-minimum' as const },
];

// Keep each geometry/source variant a separate test so the per-test event-loop
// yield can drain Vitest's worker RPC before another expensive synchronous case.
it.each(coverageCases)(
  'keeps actual posted coverage and retained islands within $geometryTolerance mm (D$diameter, $source source uncertainty)',
  async ({ geometryTolerance, diameter, sourceTolerance }) => {
    const features = machiningPart([[rectangle(20, 20, 70, 50), rectangle(44.7, 34.7, 45.3, 35.3).reverse()]], 10.5);
    const before = structuredClone(features);
    const plan = camPart(features, {
      cutThrough: false,
      geometryTolerance,
      sourceTolerance,
      maxStepdown: 1.5,
      tools: [{ number: 1, diameter }],
    });
    expect(features).toEqual(before);
    const radius = diameter / 2;
    for (const arcs of [false, true]) {
      const distance = postedFloorDistance(toGcode(plan, { arcs }), 10.5);
      for (const [x, y] of [
        [25, 25],
        [65, 25],
        [25, 45],
        [65, 45],
        [45 - radius - 1, 35],
        [45 + radius + 1, 35],
        [45, 35 - radius - 1],
        [45, 35 + radius + 1],
      ])
        expect(distance(x!, y!), `floor at ${x},${y}; D${diameter}; source ${sourceTolerance}; arcs ${arcs}`).toBeLessThanOrEqual(
          radius + geometryTolerance
        );
      expect(distance(45, 35)).toBeGreaterThanOrEqual(radius + 0.2);
    }
    // Planning/posting and the independent missing-ring proof can each take
    // tens of seconds. Let pending worker-report acknowledgements run between
    // those blocks instead of starving Vitest's separate 60 s RPC deadline.
    await setImmediate();
    const settings = { ...DEFAULT_SETTINGS, geometryTolerance, sourceTolerance };
    const region = openPocketRegion(
      features.outlines,
      features.pockets[0]!,
      radius + 1,
      geometryTolerances(geometryTolerance, sourceTolerance)
    );
    const wallOnly = createPocketRings(region, radius, 0, settings, 100);
    expect(pocketRingsCoverFloor(region, wallOnly.slice(0, 1), diameter, settings, features.outlines)).toBe(false);
  }
);

function exactRingsCoverFloorReference(
  region: PathsD,
  rings: PathsD[],
  diameter: number,
  settings: CamSettings,
  material?: PathsD
): boolean {
  const budget = planAccuracy(settings.geometryTolerance, settings.sourceTolerance).budget;
  const tolerance = geometryTolerances(settings.geometryTolerance, settings.sourceTolerance).offset / 3;
  const guaranteedRadius = pocketCoverageRadius(diameter, settings);
  if (guaranteedRadius <= 0) return false;
  const radius = guaranteedRadius + budget.total;
  const reachable = coverageIntersection(coverageOffset(coverageOffset(region, -diameter / 2, tolerance), diameter / 2, tolerance), region);
  const target = material ? coverageIntersection(reachable, material) : reachable;
  const bands = rings.map(ring => {
    const outer = coverageOffset(ring, radius, tolerance);
    const inner = coverageOffset(ring, -radius, tolerance);
    return inner.length ? coverageDifference(outer, inner) : outer;
  });
  return coverageDifference(target, coverageUnionMany(bands)).length === 0;
}

function exactRowsCoverFloorReference(region: PathsD, lines: PathsD, diameter: number, settings: CamSettings, material: PathsD): boolean {
  const budget = planAccuracy(settings.geometryTolerance, settings.sourceTolerance).budget;
  const tolerance = geometryTolerances(settings.geometryTolerance, settings.sourceTolerance).offset / 3;
  const guaranteedRadius = pocketCoverageRadius(diameter, settings);
  if (guaranteedRadius <= 0) return false;
  const radius = guaranteedRadius + budget.total;
  const reachable = coverageIntersection(coverageOffset(coverageOffset(region, -diameter / 2, tolerance), diameter / 2, tolerance), region);
  const target = coverageIntersection(reachable, material);
  return coverageDifference(target, coveragePolylineSweep(lines, radius, tolerance)).length === 0;
}

it('agrees 100% with exact tolerance on cusps, tight-tolerance islands, near-minimum tolerances, and negative cases', () => {
  // 1. Retained-sliver cusp prefixes (positive, partial negative, and empty)
  {
    const settings = { ...DEFAULT_SETTINGS };
    const diameter = 3.175;
    const rings = createPocketRings(cuspRegion, diameter / 2, 0, settings, pocketRingSpacing(settings, diameter));
    const scope = pocketCoverageScope(cuspRegion, diameter, settings);
    for (const subset of [[], rings.slice(0, 1), rings.slice(0, 3), rings]) {
      expect(pocketRingsCoverFloor(cuspRegion, subset, diameter, settings, undefined, scope)).toBe(
        exactRingsCoverFloorReference(cuspRegion, subset, diameter, settings)
      );
    }
  }

  // 2. Tight-tolerance small-island layout (0.01 D3.175 and 0.05 D6 near-minimum)
  for (const variant of [
    { geometryTolerance: 0.01, diameter: 3.175, sourceTolerance: 0 },
    { geometryTolerance: 0.05, diameter: 6, sourceTolerance: declaredNearMinimum(0.05) },
  ]) {
    const features = machiningPart([[rectangle(20, 20, 70, 50), rectangle(44.7, 34.7, 45.3, 35.3).reverse()]], 10.5);
    const settings = { ...DEFAULT_SETTINGS, ...variant };
    const region = openPocketRegion(
      features.outlines,
      features.pockets[0]!,
      variant.diameter / 2 + 1,
      geometryTolerances(variant.geometryTolerance, variant.sourceTolerance)
    );
    const rings = createPocketRings(region, variant.diameter / 2, 0, settings, pocketRingSpacing(settings, variant.diameter));
    const scope = pocketCoverageScope(region, variant.diameter, settings, features.outlines);
    for (const subset of [rings.slice(0, 1), rings]) {
      expect(pocketRingsCoverFloor(region, subset, variant.diameter, settings, features.outlines, scope)).toBe(
        exactRingsCoverFloorReference(region, subset, variant.diameter, settings, features.outlines)
      );
    }
  }

  // 3. Open-row sweep parity (positive, boundary-touching, and missing-row negative)
  {
    const region = [rectangle(0, 0, 60, 40)];
    const lines = Array.from({ length: 18 }, (_, index) => [
      { x: -3, y: 3 + index * 2 },
      { x: 63, y: 3 + index * 2 },
    ]);
    const touching = lines.filter((_, index) => index < 8 || index > 9);
    const missing = lines.filter((_, index) => index < 8 || index > 10);
    const scope = pocketCoverageScope(region, 6, DEFAULT_SETTINGS, region);
    for (const subset of [lines, touching, missing, []]) {
      expect(pocketRowsCoverFloor(region, subset, 6, DEFAULT_SETTINGS, region, scope)).toBe(
        exactRowsCoverFloorReference(region, subset, 6, DEFAULT_SETTINGS, region)
      );
    }
  }
});

it('defers scope.target evaluation until exact fallback is actually needed', () => {
  const region = [rectangle(0, 0, 60, 40)];
  const settings = { ...DEFAULT_SETTINGS };
  const rings = createPocketRings(region, 3, 0, settings, pocketRingSpacing(settings, 6));
  const scope = pocketCoverageScope(region, 6, settings, region);
  expect(Object.keys(scope)).not.toContain('targetOver');
  expect(Object.keys(scope)).not.toContain('targetUnder');
  expect(Object.keys(scope)).not.toContain('targetCoarseOver');
  expect(Object.keys(scope)).not.toContain('targetCoarseUnder');
  expect(Object.getOwnPropertyDescriptor(scope, 'targetCoarseOver')?.enumerable).toBe(false);
  expect(Object.getOwnPropertyDescriptor(scope, 'targetCoarseUnder')?.enumerable).toBe(false);

  const origCoarseOverGetter = Object.getOwnPropertyDescriptor(scope, 'targetCoarseOver')?.get;
  const origCoarseUnderGetter = Object.getOwnPropertyDescriptor(scope, 'targetCoarseUnder')?.get;
  expect(origCoarseOverGetter).toBeTypeOf('function');
  expect(origCoarseUnderGetter).toBeTypeOf('function');
  let coarseOverReads = 0;
  let coarseUnderReads = 0;
  Object.defineProperty(scope, 'targetCoarseOver', {
    configurable: true,
    enumerable: false,
    get() {
      coarseOverReads++;
      return origCoarseOverGetter!.call(this);
    },
  });
  Object.defineProperty(scope, 'targetCoarseUnder', {
    configurable: true,
    enumerable: false,
    get() {
      coarseUnderReads++;
      return origCoarseUnderGetter!.call(this);
    },
  });

  const origGetter = Object.getOwnPropertyDescriptor(scope, 'target')?.get;
  expect(origGetter).toBeTypeOf('function');
  let exactTargetReads = 0;
  Object.defineProperty(scope, 'target', {
    configurable: true,
    enumerable: true,
    get() {
      exactTargetReads++;
      return origGetter!.call(this);
    },
  });

  expect(coarseOverReads).toBe(0);
  expect(coarseUnderReads).toBe(0);
  expect(exactTargetReads).toBe(0);

  const lines = Array.from({ length: 18 }, (_, index) => [
    { x: -3, y: 3 + index * 2 },
    { x: 63, y: 3 + index * 2 },
  ]);
  expect(pocketRowsCoverFloor(region, lines, 6, settings, region, scope)).toBe(true);
  expect(coarseOverReads).toBe(1);
  expect(coarseUnderReads).toBe(0);
  expect(pocketRowsCoverFloor(region, lines.slice(0, 4), 6, settings, region, scope)).toBe(false);
  expect(coarseUnderReads).toBe(1);

  expect(pocketRingsCoverFloor(region, rings, 6, settings, region, scope)).toBe(true);
  expect(pocketRingsCoverFloor(region, rings.slice(0, 1), 6, settings, region, scope)).toBe(false);
  expect(exactTargetReads).toBe(0);
});

it('does not invent innerOver collapse slivers on tight rounded rectangles or 12-gon island pockets', () => {
  const ngon = (cx: number, cy: number, r: number, n: number) =>
    Array.from({ length: n }, (_, i) => {
      const a = (2 * Math.PI * i) / n;
      return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
    });

  const cases = [
    {
      name: '6.57825 x 3.94164 rect (D1.5, 0.01)',
      region: [rectangle(0, 0, 6.57825, 3.94164)],
      material: undefined,
      diameter: 1.5,
      settings: { ...DEFAULT_SETTINGS, geometryTolerance: 0.01, sourceTolerance: 0 },
    },
    {
      name: '12-gon island + material (D2, 0.007)',
      region: [rectangle(0, 0, 30, 30), ngon(15, 15, 3, 12).reverse()],
      material: [rectangle(0.5, 0.5, 29.5, 29.5)],
      diameter: 2,
      settings: { ...DEFAULT_SETTINGS, geometryTolerance: 0.007, sourceTolerance: 0 },
    },
    {
      name: '12-gon small island + material (D2, 0.007)',
      region: [rectangle(0, 0, 14, 10), ngon(7, 5, 1.5, 12).reverse()],
      material: [rectangle(0.5, 0.5, 13.5, 9.5)],
      diameter: 2,
      settings: { ...DEFAULT_SETTINGS, geometryTolerance: 0.007, sourceTolerance: 0 },
    },
    {
      name: '12-gon island + material (D1.5, 0.05, source 0.04378)',
      region: [rectangle(0, 0, 12, 9), ngon(6, 4.5, 1.2, 12).reverse()],
      material: [rectangle(0.3, 0.3, 11.7, 8.7)],
      diameter: 1.5,
      settings: { ...DEFAULT_SETTINGS, geometryTolerance: 0.05, sourceTolerance: 0.04378 },
    },
  ];

  for (const c of cases) {
    const rings = createPocketRings(c.region, c.diameter / 2, 0, c.settings, pocketRingSpacing(c.settings, c.diameter));
    const scope = pocketCoverageScope(c.region, c.diameter, c.settings, c.material);
    for (const subset of [rings, rings.slice(0, 1)]) {
      const actual = pocketRingsCoverFloor(c.region, subset, c.diameter, c.settings, c.material, scope);
      const exact = exactRingsCoverFloorReference(c.region, subset, c.diameter, c.settings, c.material);
      expect(actual, `${c.name} (${subset.length} rings)`).toBe(exact);
    }
    expect(pocketRingsCoverFloor(c.region, rings, c.diameter, c.settings, c.material, scope), c.name).toBe(true);
  }
});

it('matches exact reference on narrow rings right around the 2 * r - 2e-6 inward-offset elision threshold', () => {
  const settings = { ...DEFAULT_SETTINGS, geometryTolerance: 0.01, sourceTolerance: 0 };
  const diameter = 3.175;
  const scope = pocketCoverageScope([rectangle(0, 0, 20, 20)], diameter, settings);
  const r = scope.radius;
  // Ring widths bracketing the exact 2 * r - 2e-6 threshold against a wider target where interior coverage matters.
  const region = [rectangle(0, 0, 20, 20)];
  const fullScope = pocketCoverageScope(region, diameter, settings);
  for (const width of [2 * r - 1e-3, 2 * r - 2e-6, 2 * r - 1e-6, 2 * r, 2 * r + 1e-5, 2 * r + 0.2]) {
    const ring: PathsD = [rectangle(10 - width / 2, 2, 10 + width / 2, 18)];
    // Narrow strip alone cannot cover 20x20, and with surrounding outer rings it leaves or covers the strip center.
    expect(pocketRingsCoverFloor(region, [ring], diameter, settings, undefined, fullScope)).toBe(
      exactRingsCoverFloorReference(region, [ring], diameter, settings)
    );
    // Also test on a region sized just around the ring so the inward-hole carving decision can flip true/false!
    const tightRegion = [rectangle(10 - width / 2 - r + 0.01, 2 - r + 0.01, 10 + width / 2 + r - 0.01, 18 + r - 0.01)];
    const tightScope = pocketCoverageScope(tightRegion, diameter, settings);
    expect(pocketRingsCoverFloor(tightRegion, [ring], diameter, settings, undefined, tightScope)).toBe(
      exactRingsCoverFloorReference(tightRegion, [ring], diameter, settings)
    );
  }
});

it('maintains 100% coarse-vs-fine-vs-exact differential parity across boundary, cusp, 12-gon, and open-row regimes', () => {
  const ngon = (cx: number, cy: number, r: number, n: number) =>
    Array.from({ length: n }, (_, i) => {
      const a = (2 * Math.PI * i) / n;
      return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
    });

  // Cover regimes where coarseTol is active (0.007, 0.01, near-minimum) and where it is disabled (0.05 zero-source),
  // plus open-row sweeps right at the boundary of coarse/fine tolerance brackets.
  const variants = [
    { geometryTolerance: 0.007, diameter: 3.175, sourceTolerance: 0 },
    { geometryTolerance: 0.007, diameter: 3.175, sourceTolerance: declaredNearMinimum(0.007) },
    { geometryTolerance: 0.05, diameter: 6, sourceTolerance: declaredNearMinimum(0.05) },
    { geometryTolerance: 0.05, diameter: 6, sourceTolerance: 0 },
  ];

  for (const v of variants) {
    const settings = { ...DEFAULT_SETTINGS, geometryTolerance: v.geometryTolerance, sourceTolerance: v.sourceTolerance };
    const region = [rectangle(0, 0, 14, 11), ngon(7, 5.5, 1.8, 12).reverse()];
    const material = [rectangle(0.4, 0.4, 13.6, 10.6)];
    const rings = createPocketRings(region, v.diameter / 2, 0, settings, pocketRingSpacing(settings, v.diameter));
    const scope = pocketCoverageScope(region, v.diameter, settings, material);
    for (const subset of [[], rings.slice(0, 1), rings]) {
      expect(
        pocketRingsCoverFloor(region, subset, v.diameter, settings, material, scope),
        `12-gon D${v.diameter} tol=${v.geometryTolerance} src=${v.sourceTolerance} rings=${subset.length}`
      ).toBe(exactRingsCoverFloorReference(region, subset, v.diameter, settings, material));
    }

    // Open-row sweeps bracketing coarse/fine coverage around full coverage
    const rowRegion = [rectangle(0, 0, 30, 20)];
    const rowScope = pocketCoverageScope(rowRegion, v.diameter, settings, rowRegion);
    const step = v.diameter * 0.45;
    const rows = Array.from({ length: Math.ceil(20 / step) + 1 }, (_, i) => [
      { x: -v.diameter / 2, y: Math.min(20, i * step) },
      { x: 30 + v.diameter / 2, y: Math.min(20, i * step) },
    ]);
    for (const subset of [rows, rows.slice(0, -1), rows.filter((_, i) => i !== Math.floor(rows.length / 2)), []]) {
      expect(
        pocketRowsCoverFloor(rowRegion, subset, v.diameter, settings, rowRegion, rowScope),
        `rows D${v.diameter} tol=${v.geometryTolerance} src=${v.sourceTolerance} count=${subset.length}`
      ).toBe(exactRowsCoverFloorReference(rowRegion, subset, v.diameter, settings, rowRegion));
    }
  }
});

it('maintains differential parity on multi-island convex-outer + holes pockets', () => {
  const ngon = (cx: number, cy: number, r: number, n: number) =>
    Array.from({ length: n }, (_, i) => {
      const a = (2 * Math.PI * i) / n;
      return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
    });

  const multiIslandRegion: PathsD = [rectangle(0, 0, 42, 26), ngon(13, 13, 3, 12).reverse(), ngon(29, 13, 2.5, 8).reverse()];
  const material: PathsD = [rectangle(0.4, 0.4, 41.6, 25.6)];
  for (const variant of [
    { geometryTolerance: 0.01, diameter: 2, sourceTolerance: 0 },
    { geometryTolerance: 0.05, diameter: 3.175, sourceTolerance: declaredNearMinimum(0.05) },
  ]) {
    const settings = { ...DEFAULT_SETTINGS, ...variant };
    const rings = createPocketRings(multiIslandRegion, variant.diameter / 2, 0, settings, pocketRingSpacing(settings, variant.diameter));
    const scope = pocketCoverageScope(multiIslandRegion, variant.diameter, settings, material);
    for (const subset of [[], rings.slice(0, 1), rings]) {
      expect(
        pocketRingsCoverFloor(multiIslandRegion, subset, variant.diameter, settings, material, scope),
        `multi-island D${variant.diameter} tol=${variant.geometryTolerance} rings=${subset.length}`
      ).toBe(exactRingsCoverFloorReference(multiIslandRegion, subset, variant.diameter, settings, material));
    }
  }
});

it('returns false for radius <= 0 even on empty rings/lines and handles empty rings on empty target without reading coarse getters', () => {
  const settings = { ...DEFAULT_SETTINGS, geometryTolerance: 0.05 };
  // Tiny diameter where pocketCoverageRadius <= 0
  expect(pocketRingsCoverFloor([rectangle(0, 0, 10, 10)], [], 0.001, settings)).toBe(false);
  expect(pocketRowsCoverFloor([rectangle(0, 0, 10, 10)], [], 0.001, settings, [rectangle(0, 0, 10, 10)])).toBe(false);
  expect(exactRingsCoverFloorReference([rectangle(0, 0, 10, 10)], [], 0.001, settings)).toBe(false);

  // Unreachable tiny region (target = []) with empty rings and positive radius
  const tinyRegion = [rectangle(0, 0, 1, 1)];
  const scope = pocketCoverageScope(tinyRegion, 6, settings);
  expect(scope.radius).toBeGreaterThan(0);
  expect(pocketRingsCoverFloor(tinyRegion, [], 6, settings, undefined, scope)).toBe(true);
  expect(exactRingsCoverFloorReference(tinyRegion, [], 6, settings)).toBe(true);
});

it('caches ringBand by exact value across fresh createPocketRings allocations and handles AABB disjointness accurately', () => {
  const region = [rectangle(0, 0, 40, 20)];
  const material = [rectangle(0, 0, 12, 20)];
  const settings = { ...DEFAULT_SETTINGS, geometryTolerance: 0.01 };
  const diameter = 3.175;
  const scope = pocketCoverageScope(region, diameter, settings, material);
  const ringsA = createPocketRings(region, diameter / 2, 0, settings, pocketRingSpacing(settings, diameter));
  const ringsB = createPocketRings(region, diameter / 2, 0, settings, pocketRingSpacing(settings, diameter));
  expect(ringsA[0]).not.toBe(ringsB[0]);
  expect(pocketRingsCoverFloor(region, ringsA, diameter, settings, material, scope)).toBe(true);
  expect(pocketRingsCoverFloor(region, ringsB, diameter, settings, material, scope)).toBe(true);

  // Perturb by 1e-5 mm: value-keyed cache must not return stale band from ringsA.
  const shifted = ringsB.map(ring => ring.map(path => path.map(pt => ({ x: pt.x + 1e-5, y: pt.y }))));
  expect(pocketRingsCoverFloor(region, shifted, diameter, settings, material, scope)).toBe(
    exactRingsCoverFloorReference(region, shifted, diameter, settings, material)
  );

  // Disjoint distant ring + near-boundary ring must match exact reference.
  const distantRing: PathsD = [rectangle(100, 100, 110, 110)];
  const nearBoundaryRing: PathsD = [rectangle(12 + scope.radius + 0.005, 4, 18, 16)];
  expect(pocketRingsCoverFloor(region, [distantRing, nearBoundaryRing], diameter, settings, material, scope)).toBe(
    exactRingsCoverFloorReference(region, [distantRing, nearBoundaryRing], diameter, settings, material)
  );
});

it('caches open-row sweeps by exact (radius, tolerance, coords) and culls distant segments accurately', () => {
  const region = [rectangle(0, 0, 50, 30)];
  const material = [rectangle(0, 0, 16, 30)];
  const settings = { ...DEFAULT_SETTINGS, geometryTolerance: 0.01 };
  const diameter = 3.175;
  const scope = pocketCoverageScope(region, diameter, settings, material);
  const makeRows = (dx = 0): PathsD =>
    Array.from({ length: 18 }, (_, index) => [
      { x: -2 + dx, y: 1.5 + index * 1.6 },
      { x: 52 + dx, y: 1.5 + index * 1.6 },
    ]);
  const rowsA = makeRows(0);
  const rowsB = makeRows(0);
  expect(rowsA[0]).not.toBe(rowsB[0]);
  expect(pocketRowsCoverFloor(region, rowsA, diameter, settings, material, scope)).toBe(true);
  expect(pocketRowsCoverFloor(region, rowsB, diameter, settings, material, scope)).toBe(true);

  // Perturb by 1e-5 mm: value-keyed sweep cache must miss and agree with exact reference.
  const shifted = rowsB.map(line => line.map(pt => ({ x: pt.x, y: pt.y + 1e-5 })));
  expect(pocketRowsCoverFloor(region, shifted, diameter, settings, material, scope)).toBe(
    exactRowsCoverFloorReference(region, shifted, diameter, settings, material)
  );

  // Distant off-target rows culled by padded bbox + near-boundary row must match exact reference.
  const distantRow: PathsD = [
    [
      { x: 200, y: 200 },
      { x: 220, y: 200 },
    ],
  ];
  const nearBoundaryRow: PathsD = [
    [
      { x: 16 + scope.radius + 0.005, y: 2 },
      { x: 16 + scope.radius + 0.005, y: 28 },
    ],
  ];
  expect(pocketRowsCoverFloor(region, [...distantRow, ...nearBoundaryRow], diameter, settings, material, scope)).toBe(
    exactRowsCoverFloorReference(region, [...distantRow, ...nearBoundaryRow], diameter, settings, material)
  );
});
