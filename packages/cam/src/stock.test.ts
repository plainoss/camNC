import { describe, expect, it } from 'vitest';
import { difference, distPointSeg, intersect, polyArea, type PathD, type Pt } from './geom';
import { StockModel, sweptCapsule, type PocketTransitionPolicy } from './stock';
import { selectCoveringSweeps } from './stockIndex';
import { kGridGuard, type Sweep } from './stockTypes';

const rect = (x0: number, y0: number, x1: number, y1: number): PathD => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

describe('conservative swept stock', () => {
  it('certifies a complete cutter retrace but rejects a centerline-only clearance', () => {
    const stock = new StockModel({ stockTop: 10 });
    stock.recordPath(
      [
        [0, 0, 5],
        [20, 0, 5],
      ],
      2
    );
    expect(stock.certifyLink([2, 0, 5], [18, 0, 5], 2).clear).toBe(true);
    expect(stock.certifyLink([2, 1, 5], [18, 1, 5], 2).clear).toBe(false);
    expect(stock.certifyLink([2, 1, 5], [18, 1, 5], 0.9).clear).toBe(true);
  });

  it('keeps removal depth and ramp interpolation, including a conservative sloping link', () => {
    const stock = new StockModel({ stockTop: 10 });
    stock.recordPath(
      [
        [0, 0, 10],
        [10, 0, 5],
      ],
      2
    );
    expect(stock.certifyLink([8, 0, 6], [10, 0, 6], 2).clear).toBe(true);
    expect(stock.certifyLink([0, 0, 6], [4, 0, 6], 2).clear).toBe(false);
    expect(stock.certifyLink([8, 0, 4], [10, 0, 6], 2).clear).toBe(false);
    expect(stock.certifyLink([0, 0, 11], [10, 0, 12], 2).reason).toBe('above-stock');
  });

  it('does not connect disjoint cavities through intact stock', () => {
    const stock = new StockModel({ stockTop: 10 });
    stock.recordPath(
      [
        [0, 0, 5],
        [5, 0, 5],
      ],
      2
    );
    stock.recordPath(
      [
        [12, 0, 5],
        [20, 0, 5],
      ],
      2
    );
    expect(stock.certifyLink([5, 0, 5], [12, 0, 5], 2).clear).toBe(false);
  });

  it('certifies a larger tool only when the union of previous sweeps covers its envelope', () => {
    const stock = new StockModel({ stockTop: 10 });
    for (const y of [-3, -2, -1, 0, 1, 2, 3])
      stock.recordPath(
        [
          [-5, y, 5],
          [25, y, 5],
        ],
        1
      );
    const proof = stock.certifyLink([0, 0, 5], [20, 0, 5], 2);
    expect(proof.clear).toBe(true);
    expect(proof.reason).toBe('swept-region');
    expect(stock.certifyLink([0, 0, 5], [20, 0, 5], 5).clear).toBe(false);
  });

  it('accounts for air outside the initial stock without accepting a stock crossing', () => {
    const stock = new StockModel({ stockTop: 10, footprint: [rect(0, 0, 10, 10)] });
    expect(stock.certifyLink([-5, 20, 5], [15, 20, 5], 1).clear).toBe(true);
    expect(stock.certifyLink([-5, 5, 5], [15, 5, 5], 1).clear).toBe(false);
  });

  it('reports remaining material and an upper bound on newly engaged area', () => {
    const stock = new StockModel({ stockTop: 10, footprint: [rect(-10, -10, 30, 10)] });
    const before = stock.measureMove([0, 0, 5], [20, 0, 5], 2);
    stock.recordPath(
      [
        [0, 0, 5],
        [20, 0, 5],
      ],
      2
    );
    const after = stock.measureMove([0, 0, 5], [20, 0, 5], 2);
    expect(before.newArea).toBeGreaterThan(20 * 4);
    expect(after.newArea).toBeLessThan(before.newArea * 0.01);
    expect(polyArea(stock.remainingAt(5))).toBeLessThan(800);
    expect(polyArea(stock.remainingAt(4))).toBeGreaterThanOrEqual(800);
    expect(polyArea(stock.remainingAt(4))).toBeLessThan(801);
  });

  it('reserves path uncertainty and does not mutate recorded input', () => {
    const point: [number, number, number] = [20, 0, 5];
    const stock = new StockModel({ stockTop: 10, pathTolerance: 0.01 });
    stock.recordPath([[0, 0, 5], point], 2);
    point[2] = 1;
    expect(stock.certifyLink([0, 0, 5], [20, 0, 5], 2).clear).toBe(false);
    expect(stock.certifyLink([0, 0, 5.03], [20, 0, 5.03], 1.9).clear).toBe(true);
    expect(stock.certifyLink([0, 0, 4], [20, 0, 4], 1).clear).toBe(false);
    expect(() => stock.recordPath([[NaN, 0, 0]], 1)).toThrow();
  });

  it('does not treat an intended final hole as pre-existing air in the original blank', () => {
    const stock = new StockModel({ stockTop: 12, footprint: [rect(0, 0, 30, 30)] });
    expect(stock.certifyLink([12, 15, 6], [18, 15, 6], 2).clear).toBe(false);
    stock.recordPath(
      [
        [10, 15, 6],
        [20, 15, 6],
      ],
      3
    );
    expect(stock.certifyLink([12, 15, 6], [18, 15, 6], 2).clear).toBe(true);
  });

  it('retains a material web thinner than the polygon coordinate grid', () => {
    const stock = new StockModel({ stockTop: 10, footprint: [rect(0, -1, 0.00002, 1)] });
    expect(stock.certifyLink([-1, 0, 5], [1, 0, 5], 0.1).clear).toBe(false);
  });

  it('reserves vertical uncertainty when a slightly higher ramp would leave stock at the query plane', () => {
    const nominal = new StockModel({ stockTop: 10 });
    const uncertain = new StockModel({ stockTop: 10, pathTolerance: 0.01 });
    for (const model of [nominal, uncertain])
      model.recordPath(
        [
          [0, 0, 5.001],
          [10, 0, 5],
        ],
        2
      );
    expect(nominal.certifyLink([2, 0, 5.001], [8, 0, 5.001], 1.9).clear).toBe(true);
    expect(uncertain.certifyLink([2, 0, 5.001], [8, 0, 5.001], 1.9).clear).toBe(false);
  });
});

describe('bounded pocket cutting transitions', () => {
  const from: [number, number, number] = [5, 0, 5];
  const to: [number, number, number] = [6, 0, 5];
  const policy: PocketTransitionPolicy = {
    region: [rect(-10, -10, 30, 10)],
    maximumStepover: 1.2,
    cutFeed: 1800,
    transitionFeed: 1500,
  };
  const occupied = () => {
    const stock = new StockModel({ stockTop: 10, pathTolerance: 0.01 });
    stock.recordPath([[0, 0, 5], from], 2);
    return stock;
  };

  it('anchors the current cutter disk without weakening uncertain travel clearance', () => {
    const stock = occupied();
    expect(stock.certifyLink(from, to, 2).clear).toBe(false);
    const result = stock.certifyCuttingTransition(from, to, 2, policy);
    expect(result.allowed).toBe(true);
    expect(result.maximumImmersion).toBeCloseTo(1.02);
    expect(result.maximumFrontierWidth).toBeCloseTo(4.02);
    expect(result.feed * result.maximumFrontierWidth).toBeLessThanOrEqual(policy.cutFeed * policy.maximumStepover);
    expect(result.feed).toBeLessThanOrEqual(policy.transitionFeed);
  });

  it('requires the immediately current pose and the same cutter radius', () => {
    expect(new StockModel({ stockTop: 10 }).certifyCuttingTransition(from, to, 2, policy).reason).toBe('pose-unproven');
    const stock = occupied();
    expect(stock.certifyCuttingTransition([4, 0, 5], to, 2, policy).reason).toBe('pose-unproven');
    expect(stock.certifyCuttingTransition(from, to, 1.9, policy).reason).toBe('pose-unproven');
    stock.recordPath([[20, 0, 5]], 2);
    expect(stock.certifyCuttingTransition(from, to, 2, policy).reason).toBe('pose-unproven');
  });

  it('rejects depth changes and excessive penetration including the uncertainty reserve', () => {
    const stock = occupied();
    expect(stock.certifyCuttingTransition(from, [6, 0, 4.99], 2, policy).reason).toBe('depth-change');
    expect(stock.certifyCuttingTransition(from, [6.19, 0, 5], 2, policy).reason).toBe('stepover-exceeded');
    expect(stock.certifyCuttingTransition(from, [7, 0, 5], 2, policy).reason).toBe('stepover-exceeded');
  });

  it('protects islands and the full cutter envelope, including sub-grid retained material', () => {
    const stock = occupied();
    for (const width of [0.4, 0.00002]) {
      const island = rect(5.7, 1.6, 5.7 + width, 1.8).reverse();
      expect(stock.certifyCuttingTransition(from, to, 2, { ...policy, region: [...policy.region, island] }).reason).toBe('outside-pocket');
    }
    expect(stock.certifyCuttingTransition(from, to, 2, { ...policy, region: [rect(0, -2, 20, 2)] }).reason).toBe('outside-pocket');
    expect(stock.certifyCuttingTransition(from, to, 2, { ...policy, region: [rect(-10, 20, 30, 30)] }).reason).toBe('outside-pocket');
  });

  it('also preserves a selected rough wall allowance along a cutting bridge', () => {
    const stock = occupied();
    const region = [rect(-10, -2.15, 30, 10)];
    expect(stock.certifyCuttingTransition(from, to, 2, { ...policy, region }).allowed).toBe(true);
    expect(stock.certifyCuttingTransition(from, to, 2, { ...policy, region, wallAllowance: 0.2 }).reason).toBe('outside-pocket');
  });

  it('restores the occupied pose when speculative material history is rolled back', () => {
    const stock = occupied();
    const checkpoint = stock.checkpoint();
    stock.recordPath([[20, 0, 5]], 2);
    stock.rollback(checkpoint);
    expect(stock.certifyCuttingTransition(from, to, 2, policy).allowed).toBe(true);
    stock.rollback(0);
    expect(stock.certifyCuttingTransition(from, to, 2, policy).allowed).toBe(false);
  });

  it('does not use exterior waste to excuse an enclosed pocket boundary, and rechecks changed part geometry', () => {
    const stock = occupied();
    const opening = { ...policy, region: [rect(-10, -10, 8, 10)], retainedSolid: [rect(-20, -20, 20, 20)] };
    expect(stock.certifyCuttingTransition(from, to, 2, opening).reason).toBe('outside-pocket');
    opening.retainedSolid = [rect(-20, -20, 7, 20)];
    expect(stock.certifyCuttingTransition(from, to, 2, opening).allowed).toBe(true);
    opening.retainedSolid = [rect(-20, -20, 20, 20)];
    expect(stock.certifyCuttingTransition(from, to, 2, opening).reason).toBe('outside-pocket');
    expect(stock.certifyLink(from, to, 2).clear).toBe(false);
  });

  it('prepares an immutable opening policy while fresh calls observe edited geometry', () => {
    const stock = occupied();
    const opening = { ...policy, region: [rect(-10, -10, 8, 10)], retainedSolid: [rect(-20, -20, 7, 20)] };
    const prepared = stock.prepareCuttingTransition(opening);
    expect(prepared(from, to, 2).allowed).toBe(true);
    // Mutate the original points, not just the containing arrays: the prepared traversal owns its snapshot.
    opening.retainedSolid[0]![1]!.x = 20;
    opening.retainedSolid[0]![2]!.x = 20;
    expect(prepared(from, to, 2).allowed).toBe(true);
    expect(stock.certifyCuttingTransition(from, to, 2, opening).reason).toBe('outside-pocket');
    expect(stock.prepareCuttingTransition(opening)(from, to, 2).reason).toBe('outside-pocket');
  });

  it('rechecks the actual current pose when prepared opening geometry is reused', () => {
    const stock = occupied();
    const prepared = stock.prepareCuttingTransition({
      ...policy,
      region: [rect(-10, -10, 8, 10)],
      retainedSolid: [rect(-20, -20, 7, 20)],
    });
    expect(prepared(from, to, 2).allowed).toBe(true);
    const checkpoint = stock.checkpoint();
    stock.recordPath([[20, 0, 5]], 2);
    expect(prepared(from, to, 2).reason).toBe('pose-unproven');
    stock.rollback(checkpoint);
    expect(prepared(from, to, 2).allowed).toBe(true);
  });
});

function segSegDist(a: Pt, b: Pt, c: Pt, d: Pt): number {
  const abx = b.x - a.x,
    aby = b.y - a.y;
  const cdx = d.x - c.x,
    cdy = d.y - c.y;
  const abc = abx * (c.y - a.y) - aby * (c.x - a.x);
  const abd = abx * (d.y - a.y) - aby * (d.x - a.x);
  const cda = cdx * (a.y - c.y) - cdy * (a.x - c.x);
  const cdb = cdx * (b.y - c.y) - cdy * (b.x - c.x);
  if (((abc > 0 && abd < 0) || (abc < 0 && abd > 0)) && ((cda > 0 && cdb < 0) || (cda < 0 && cdb > 0))) return 0;
  return Math.min(
    distPointSeg(a.x, a.y, c.x, c.y, d.x, d.y),
    distPointSeg(b.x, b.y, c.x, c.y, d.x, d.y),
    distPointSeg(c.x, c.y, a.x, a.y, b.x, b.y),
    distPointSeg(d.x, d.y, a.x, a.y, b.x, b.y)
  );
}

function convexHull(pts: Pt[]): PathD {
  const sorted = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Pt[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: Pt[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

describe('StockModel Wave 2 regression invariants', () => {
  it('indexes negative-coordinate cells [-1500, -1500] to [1500, 1500] across recordPath, certifyLink, measureMove, and rollback', () => {
    const stock = new StockModel({ stockTop: 10, footprint: [rect(-1600, -1600, 1600, 1600)] });
    const cp0 = stock.checkpoint();
    stock.recordPath(
      [
        [-1500, -1500, 5],
        [-1440, -1480, 5],
      ],
      3
    );
    const cp1 = stock.checkpoint();
    const beforeCross = stock.measureMove([-1500, -1500, 5], [1500, 1500, 5], 2);
    expect(beforeCross.newArea).toBeGreaterThan(8000);
    stock.recordPath(
      [
        [-1500, -1500, 5],
        [1500, 1500, 5],
      ],
      2
    );
    expect(stock.certifyLink([-1500, -1500, 5], [-1440, -1480, 5], 3)).toMatchObject({ clear: true, reason: 'previous-sweep' });
    expect(stock.certifyLink([-1500, -1500, 5], [1500, 1500, 5], 2)).toMatchObject({ clear: true, reason: 'previous-sweep' });
    expect(stock.certifyLink([-1480, -1500, 5], [-1480, -1460, 5], 2).clear).toBe(false);
    const afterCross = stock.measureMove([-1500, -1500, 5], [1500, 1500, 5], 2);
    expect(afterCross.newArea).toBeLessThan(beforeCross.newArea * 0.01);

    stock.rollback(cp1);
    expect(stock.certifyLink([-1500, -1500, 5], [1500, 1500, 5], 2).clear).toBe(false);
    expect(stock.certifyLink([-1500, -1500, 5], [-1440, -1480, 5], 3).clear).toBe(true);
    expect(stock.measureMove([-1500, -1500, 5], [1500, 1500, 5], 2).newArea).toBeGreaterThan(8000);

    stock.rollback(cp0);
    expect(stock.certifyLink([-1500, -1500, 5], [-1440, -1480, 5], 3).clear).toBe(false);
  });

  it('constructs analytic sweptCapsule matching inner containment, outer edge clearance, zero-length plunge, and convex hull', () => {
    const kGridGuard = 0.0002;
    const expectedCount = (radius: number, tol: number) =>
      Math.max(12, Math.ceil(Math.PI / Math.acos(Math.max(-1, Math.min(1, 1 - Math.min(tol, radius / 4) / radius)))));

    // Zero-length plunge capsule (from === to) matches regular count-gon.
    const center = { x: -12.5, y: 7.25 };
    for (const [radius, tol] of [
      [0.8, 0.01],
      [3.0, 0.002],
    ] as const) {
      const count = expectedCount(radius, tol);
      const innerPlunge = sweptCapsule(center, center, radius, tol, 'inner');
      const outerPlunge = sweptCapsule(center, center, radius, tol, 'outer');
      expect(innerPlunge.length).toBe(count);
      expect(outerPlunge.length).toBe(count);
      for (let i = 0; i < count; i++) {
        const pIn = innerPlunge[i]!;
        const qIn = innerPlunge[(i + 1) % count]!;
        expect(Math.hypot(pIn.x - center.x, pIn.y - center.y)).toBeCloseTo(radius - kGridGuard, 9);
        const pOut = outerPlunge[i]!;
        const qOut = outerPlunge[(i + 1) % count]!;
        expect(segSegDist(center, center, pOut, qOut)).toBeGreaterThanOrEqual(radius - 1e-12);
        // Equal chord length confirms regular polygon.
        expect(Math.hypot(qIn.x - pIn.x, qIn.y - pIn.y)).toBeCloseTo(2 * (radius - kGridGuard) * Math.sin(Math.PI / count), 8);
      }
    }

    // Non-axis-aligned swept capsules across 1°, 17°, 45°, 137° match convex hull expectations.
    for (const deg of [1, 17, 45, 137]) {
      const rad = (deg * Math.PI) / 180;
      const from = { x: -10, y: 15 };
      const to = { x: from.x + 18 * Math.cos(rad), y: from.y + 18 * Math.sin(rad) };
      for (const [radius, tol] of [
        [1.5, 0.01],
        [4.0, 0.005],
      ] as const) {
        const count = expectedCount(radius, tol);
        const inner = sweptCapsule(from, to, radius, tol, 'inner');
        const outer = sweptCapsule(from, to, radius, tol, 'outer');
        for (const p of inner) {
          expect(distPointSeg(p.x, p.y, from.x, from.y, to.x, to.y)).toBeLessThanOrEqual(radius + 1e-12);
        }
        for (let i = 0; i < outer.length; i++) {
          const p = outer[i]!;
          const q = outer[(i + 1) % outer.length]!;
          expect(segSegDist(from, to, p, q)).toBeGreaterThanOrEqual(radius - 1e-12);
        }
        const endpointCircle = (c: Pt, r: number) =>
          Array.from({ length: count }, (_, i) => {
            const a = (i * 2 * Math.PI) / count;
            return { x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) };
          });
        const rIn = radius - kGridGuard;
        const rOut = radius / Math.cos(Math.PI / count) + kGridGuard;
        const hullIn = convexHull([...endpointCircle(from, rIn), ...endpointCircle(to, rIn)]);
        const hullOut = convexHull([...endpointCircle(from, rOut), ...endpointCircle(to, rOut)]);
        expect(polyArea([inner])).toBeCloseTo(polyArea([hullIn]), 6);
        expect(polyArea([outer])).toBeCloseTo(polyArea([hullOut]), 6);
      }
    }
  });

  it('handles multi-depth > 16 overlapping sweeps with -0 normalization, footprint fast-path, rollback, and clipped ramps', () => {
    const stock = new StockModel({ stockTop: 10, footprint: [rect(0, 0, 40, 20)] });
    // Record > 16 distinct overlapping sweeps across multiple Z depths plus exact XY duplicates and -0/-0 coords.
    for (const z of [8, 6, 4]) {
      stock.recordPath(
        [
          [-0, -0, z],
          [20, -0, z],
        ],
        1
      );
    }
    for (let k = -9; k <= 9; k++) {
      const y = k === 0 ? -0 : k * 0.18;
      stock.recordPath(
        [
          [-2, y, 4],
          [22, y, 4],
        ],
        1
      );
    }
    // Exercises hashSweep5 (>16 sweeps) + -0 normalization + multi-depth dedup.
    expect(stock.certifyLink([2, 0, 4], [18, 0, 4], 1.5)).toMatchObject({ clear: true, reason: 'swept-region' });
    expect(stock.certifyLink([-0, -0, 4], [20, -0, 4], 1)).toMatchObject({ clear: true, reason: 'previous-sweep' });

    // Footprint disjoint AABB fast-path: recorded sweep outside footprint still returns 'previous-sweep';
    // unvisited region outside footprint returns 'swept-region'.
    const cpOutside = stock.checkpoint();
    stock.recordPath(
      [
        [60, 60, 5],
        [80, 60, 5],
      ],
      2
    );
    expect(stock.certifyLink([62, 60, 5], [78, 60, 5], 2)).toMatchObject({ clear: true, reason: 'previous-sweep', unclearedArea: 0 });
    expect(stock.certifyLink([100, 100, 5], [120, 100, 5], 2)).toMatchObject({ clear: true, reason: 'swept-region', unclearedArea: 0 });

    // Rollback resets spatial index cleanly and new sweeps at a different orientation are indexed accurately.
    stock.rollback(cpOutside);
    const unconstrained = new StockModel({ stockTop: 10 });
    unconstrained.recordPath(
      [
        [60, 60, 5],
        [80, 60, 5],
      ],
      2
    );
    expect(unconstrained.certifyLink([62, 60, 5], [78, 60, 5], 2).clear).toBe(true);
    unconstrained.rollback(0);
    expect(unconstrained.certifyLink([62, 60, 5], [78, 60, 5], 2).clear).toBe(false);
    unconstrained.recordPath(
      [
        [60, 60, 5],
        [60, 80, 5],
      ],
      2
    );
    expect(unconstrained.certifyLink([60, 62, 5], [60, 78, 5], 2).clear).toBe(true);
    expect(unconstrained.certifyLink([62, 60, 5], [78, 60, 5], 2).clear).toBe(false);

    // Z-clipped below() ramp segments must NOT inherit unclipped parent capsules cached on the original Sweep.
    const ramp = new StockModel({ stockTop: 10 });
    ramp.recordPath(
      [
        [0, 0, 10],
        [20, 0, 2],
      ],
      2
    );
    const areaAtTop = polyArea(ramp.clearedAt(10));
    const areaAtMid = polyArea(ramp.clearedAt(6));
    expect(areaAtMid).toBeLessThan(areaAtTop * 0.65);
    expect(ramp.certifyLink([2, 0, 6], [6, 0, 6], 2)).toMatchObject({ clear: false, reason: 'uncleared' });
    expect(ramp.certifyLink([12, 0, 6], [18, 0, 6], 2)).toMatchObject({ clear: true, reason: 'previous-sweep' });
  });

  it('matches prepareCuttingTransition and certifyCuttingTransition across > 50 island holes and rejects far malformed loops', () => {
    const holes: PathD[] = [];
    for (let i = 0; i < 8; i++) {
      for (let j = 0; j < 8; j++) {
        const x0 = 20 + i * 20;
        const y0 = 20 + j * 20;
        holes.push(rect(x0, y0, x0 + 6, y0 + 6).reverse());
      }
    }
    expect(holes.length).toBe(64);
    const policy: PocketTransitionPolicy = {
      region: [rect(0, 0, 200, 200), ...holes],
      maximumStepover: 1.5,
      cutFeed: 1800,
      transitionFeed: 1500,
      retainedSolid: [rect(-10, -10, 210, 210)],
    };

    const stock = new StockModel({ stockTop: 10, pathTolerance: 0.01 });
    stock.recordPath(
      [
        [10, 10, 5],
        [12, 12, 5],
      ],
      2
    );
    const prepared = stock.prepareCuttingTransition(policy);
    expect(prepared([12, 12, 5], [13, 12, 5], 2)).toEqual(stock.certifyCuttingTransition([12, 12, 5], [13, 12, 5], 2, policy));
    expect(prepared([12, 12, 5], [13, 12, 5], 2).reason).toBe('bounded-cut');

    // Move next to one of the 64 island holes (at x in [120, 126], y in [120, 126]) and test grazing/entering it.
    stock.recordPath([[117.5, 123, 5]], 2);
    const nearHole = stock.prepareCuttingTransition(policy);
    const hitHole = nearHole([117.5, 123, 5], [118.2, 123, 5], 2);
    expect(hitHole).toEqual(stock.certifyCuttingTransition([117.5, 123, 5], [118.2, 123, 5], 2, policy));
    expect(hitHole.reason).toBe('outside-pocket');

    // Far-away malformed loops still throw on validation even though they are outside the transition AABB.
    const tooFewPts: PocketTransitionPolicy = {
      ...policy,
      region: [
        rect(0, 0, 200, 200),
        [
          { x: 5000, y: 5000 },
          { x: 5005, y: 5000 },
        ],
      ],
    };
    const nonFinitePt: PocketTransitionPolicy = {
      ...policy,
      region: [rect(0, 0, 200, 200), rect(5000, 5000, 5010, NaN)],
    };
    expect(() => stock.certifyCuttingTransition([117.5, 123, 5], [118.2, 123, 5], 2, tooFewPts)).toThrow(/at least three points/);
    expect(() => stock.prepareCuttingTransition(tooFewPts)([117.5, 123, 5], [118.2, 123, 5], 2)).toThrow(/at least three points/);
    expect(() => stock.certifyCuttingTransition([117.5, 123, 5], [118.2, 123, 5], 2, nonFinitePt)).toThrow(/finite points/);
    expect(() => stock.prepareCuttingTransition(nonFinitePt)([117.5, 123, 5], [118.2, 123, 5], 2)).toThrow(/finite points/);
  });
});

describe('StockModel spatial certificate acceleration & parity', () => {
  const unprunedRemaining = (
    from: Pt,
    to: Pt,
    radius: number,
    tolerance: number,
    sweeps: readonly { a: Pt; b: Pt; r: number }[],
    footprint?: PathD[]
  ) => {
    const outer = [sweptCapsule(from, to, radius, tolerance, 'outer')];
    const material = footprint ? intersect(outer, footprint) : outer;
    if (!material.length) return [];
    const capsules = sweeps.map(s => sweptCapsule(s.a, s.b, s.r, tolerance, 'inner')).filter(c => c.length > 2);
    return capsules.length ? difference(material, capsules) : material;
  };

  it('matches unpruned subtraction parity across 30..280 overlapping sweeps for certifyLink and measureMove', () => {
    for (const count of [40, 280]) {
      const stock = new StockModel({ stockTop: 10 });
      const recorded: { a: Pt; b: Pt; r: number }[] = [];
      // Build overlapping transverse sweeps (r=1.2 < queryRadius=1.4) so capsuleInterval cannot short-circuit.
      for (let i = 0; i < count; i++) {
        const x = (i / (count - 1)) * 28;
        const y0 = -2.5 + (i % 5) * 0.15;
        const y1 = 2.5 - (i % 4) * 0.15;
        stock.recordPath(
          [
            [x, y0, 5],
            [x, y1, 5],
          ],
          1.2
        );
        recorded.push({ a: { x, y: y0 }, b: { x, y: y1 }, r: 1.2 });
      }
      // Fully covered link across [2, 0] -> [26, 0] with radius 1.4
      const certClear = stock.certifyLink([2, 0, 5], [26, 0, 5], 1.4);
      const refClear = unprunedRemaining({ x: 2, y: 0 }, { x: 26, y: 0 }, 1.4, stock.tolerance, recorded);
      expect(refClear).toEqual([]);
      expect(certClear).toMatchObject({ clear: true, reason: 'swept-region', unclearedArea: 0 });
      expect(stock.measureMove([2, 0, 5], [26, 0, 5], 1.4).newArea).toBeCloseTo(0, 4);

      // Partially uncovered link: leave a gap at x in [10.5..12.6] (t ~ 0.39, between witness points 0.25 and 0.5)
      // so hasUncoveredWitness is false and certifyLink exercises subtractSweeps exact area.
      const stockGap = new StockModel({ stockTop: 10 });
      const recordedGap: { a: Pt; b: Pt; r: number }[] = [];
      for (let i = 0; i < count; i++) {
        const x = (i / (count - 1)) * 28;
        if (x > 9.4 && x < 13.8) continue;
        const y0 = -2.5 + (i % 5) * 0.15;
        const y1 = 2.5 - (i % 4) * 0.15;
        stockGap.recordPath(
          [
            [x, y0, 5],
            [x, y1, 5],
          ],
          1.2
        );
        recordedGap.push({ a: { x, y: y0 }, b: { x, y: y1 }, r: 1.2 });
      }
      const certPartial = stockGap.certifyLink([2, 0, 5], [26, 0, 5], 1.4);
      const refPartial = unprunedRemaining({ x: 2, y: 0 }, { x: 26, y: 0 }, 1.4, stockGap.tolerance, recordedGap);
      const refArea = Math.max(0, polyArea(refPartial));
      expect(refArea).toBeGreaterThan(0.5);
      expect(certPartial.clear).toBe(false);
      expect(certPartial.reason).toBe('uncleared');
      expect(certPartial.unclearedArea).toBeCloseTo(refArea, 2);
      expect(stockGap.measureMove([2, 0, 5], [26, 0, 5], 1.4).newArea).toBeCloseTo(refArea, 2);
      expect(stock.measureMove([2, 0, 5], [31, 0, 5], 1.4).newArea).toBeCloseTo(
        Math.max(0, polyArea(unprunedRemaining({ x: 2, y: 0 }, { x: 31, y: 0 }, 1.4, stock.tolerance, recorded))),
        2
      );
    }
  });

  it('prunes irrelevant sweeps when footprint clips material bbox smaller than [a, b]', () => {
    // Footprint only exists in [24..34, -4..4], while link spans [-5, 0] -> [36, 0].
    const footprint = [rect(24, -4, 34, 4)];
    const stock = new StockModel({ stockTop: 10, footprint });
    const recorded: { a: Pt; b: Pt; r: number }[] = [];
    // Record 50 sweeps in [-5..20] (far from clipped material bbox) plus sweeps covering [24..31].
    for (let i = 0; i < 50; i++) {
      const x = -4 + i * 0.48;
      stock.recordPath(
        [
          [x, -3, 5],
          [x, 3, 5],
        ],
        1.5
      );
      recorded.push({ a: { x, y: -3 }, b: { x, y: 3 }, r: 1.5 });
    }
    for (let i = 0; i < 30; i++) {
      const x = 23.5 + i * 0.25;
      stock.recordPath(
        [
          [x, -3, 5],
          [x, 3, 5],
        ],
        1.5
      );
      recorded.push({ a: { x, y: -3 }, b: { x, y: 3 }, r: 1.5 });
    }
    const certPartial = stock.certifyLink([-5, 0, 5], [36, 0, 5], 1.4);
    const refPartial = unprunedRemaining({ x: -5, y: 0 }, { x: 36, y: 0 }, 1.4, stock.tolerance, recorded, footprint);
    const refArea = Math.max(0, polyArea(refPartial));
    expect(refArea).toBeGreaterThan(2);
    expect(certPartial.clear).toBe(false);
    expect(certPartial.unclearedArea).toBeCloseTo(refArea, 2);
    expect(stock.measureMove([-5, 0, 5], [36, 0, 5], 1.4).newArea).toBeCloseTo(refArea, 2);

    // Clear the remaining [31..35] end inside footprint too.
    for (let x = 31; x <= 35; x += 0.5) {
      stock.recordPath(
        [
          [x, -3, 5],
          [x, 3, 5],
        ],
        1.5
      );
    }
    expect(stock.certifyLink([-5, 0, 5], [36, 0, 5], 1.4)).toMatchObject({ clear: true, reason: 'swept-region', unclearedArea: 0 });
    expect(stock.measureMove([-5, 0, 5], [36, 0, 5], 1.4).newArea).toBeCloseTo(0, 4);
  });

  it('triggers rem.length > 0 fallback without dropping sub-grid thin leftover slivers or >256 candidate batches', () => {
    // 1. Sub-grid thin web inside footprint with >30 overlapping sweeps around both sides
    const footprint = [rect(-10, -5, 40, 5)];
    const thinWebStock = new StockModel({ stockTop: 10, footprint });
    // Leave an untouched 0.0005 mm web centered at x=15 (left cleared up to 14.99975, right from 15.00025).
    for (let i = 0; i < 20; i++) {
      const y = -2 + i * 0.2;
      thinWebStock.recordPath(
        [
          [-2, y, 5],
          [13.99975, y, 5],
        ],
        1
      );
      thinWebStock.recordPath(
        [
          [16.00025, y, 5],
          [32, y, 5],
        ],
        1
      );
    }
    const webCert = thinWebStock.certifyLink([0, 0, 5], [30, 0, 5], 0.8);
    expect(webCert.clear).toBe(false);
    expect(webCert.reason).toBe('uncleared');
    expect(webCert.unclearedArea).toBeGreaterThan(0);

    // 2. >256 overlapping sweeps (r = 0.9 < query radius 1.2 so capsuleInterval cannot short-circuit)
    const manyStock = new StockModel({ stockTop: 10 });
    for (let i = 0; i < 270; i++) {
      const x = -0.5 + (i / 269) * 21;
      const yShift = (i % 5) * 0.01;
      manyStock.recordPath(
        [
          [x, -1.5 + yShift, 5],
          [x, 1.5 + yShift, 5],
        ],
        0.9
      );
    }
    // Sweeps cover y in [-2.4, +2.4], so query radius 1.2 along y=0 is cleared via swept-region
    const manyClear = manyStock.certifyLink([1, 0, 5], [19, 0, 5], 1.2);
    expect(manyClear).toMatchObject({ clear: true, reason: 'swept-region', unclearedArea: 0 });
    // Extending x to 24 leaves an uncleared region
    const manyPartial = manyStock.certifyLink([1, 0, 5], [24, 0, 5], 1.2);
    expect(manyPartial.clear).toBe(false);
    expect(manyPartial.unclearedArea).toBeGreaterThan(1);
    // Verify soundness margin: radius > 2.4 + kGridGuard is never falsely cleared
    expect(manyStock.certifyLink([1, 0, 5], [19, 0, 5], 2.45 + 2 * kGridGuard).clear).toBe(false);
  });

  it('deterministically completes 120 dense multi-depth >200-candidate spatial certificate queries within budget', () => {
    const stock = new StockModel({ stockTop: 16, footprint: [rect(-5, -5, 65, 45)] });
    // Record 240 distinct overlapping sweeps across 8 Z levels (vertical passes + horizontal turns)
    for (let level = 0; level < 8; level++) {
      const z = 14 - level * 1.5;
      const xShift = level * 0.11;
      for (let lane = 0; lane < 22; lane++) {
        const x = 4 + lane * 2.2 + xShift;
        stock.recordPath(
          [
            [x, 0, z],
            [x, 40, z],
          ],
          1.6
        );
      }
      for (let seg = 0; seg < 8; seg++) {
        const x0 = 4 + seg * 5.8 + xShift;
        stock.recordPath(
          [
            [x0, -0.5, z],
            [x0 + 5.8, -0.5, z],
          ],
          1.6
        );
      }
    }
    const runQueries = () => {
      const out: { clear: boolean; area: number }[] = [];
      for (let q = 0; q < 120; q++) {
        const y = 2 + (q % 15) * 2.4;
        const x0 = 5 + (q % 4) * 1.5;
        const x1 = 42 - (q % 3) * 1.5;
        const cert = stock.certifyLink([x0, y, 3.5], [x1, y, 3.5], 1.4);
        const meas = stock.measureMove([x0, y, 3.5], [x1, y, 3.5], 1.4);
        out.push({ clear: cert.clear, area: +meas.newArea.toFixed(6) });
      }
      return out;
    };
    const t0 = performance.now();
    const first = runQueries();
    const elapsed = performance.now() - t0;
    const second = runQueries();
    expect(first).toEqual(second);
    expect(first.every(r => r.clear && r.area === 0)).toBe(true);
    expect(elapsed).toBeLessThan(5000);
  });

  it('selectCoveringSweeps matches brute-force greedy argmax and tie-breaking identically across dense and tied sweep sets', () => {
    const pointSegDistSq = (px: number, py: number, ax: number, ay: number, bx: number, by: number): number => {
      const dx = bx - ax,
        dy = by - ay;
      const square = dx * dx + dy * dy;
      let t = square ? ((px - ax) * dx + (py - ay) * dy) / square : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = px - (ax + t * dx),
        ey = py - (ay + t * dy);
      return ex * ex + ey * ey;
    };

    const bruteSelect = (sweeps: readonly Sweep[], pts: readonly number[], limit: number, tolerance: number) => {
      const n = sweeps.length;
      const nPts = pts.length >> 1;
      const used = new Uint8Array(n);
      const picked: Sweep[] = [];
      if (!n || !nPts || limit <= 0) return { picked, used };
      const rEff2 = sweeps.map(s => {
        const rEff = Math.max(0, s.radius - kGridGuard - Math.min(tolerance, s.radius * 0.25));
        return rEff * rEff;
      });
      const active = new Uint8Array(nPts).fill(1);
      for (let step = 0; step < limit; step++) {
        let bestIdx = -1;
        let bestGain = 0;
        for (let i = 0; i < n; i++) {
          if (used[i] || rEff2[i]! <= 0) continue;
          const s = sweeps[i]!;
          let gain = 0;
          for (let p = 0; p < nPts; p++) {
            if (!active[p]) continue;
            if (pointSegDistSq(pts[2 * p]!, pts[2 * p + 1]!, s.fx, s.fy, s.tx, s.ty) <= rEff2[i]!) gain++;
          }
          if (gain > bestGain) {
            bestGain = gain;
            bestIdx = i;
          }
        }
        if (bestIdx < 0) break;
        used[bestIdx] = 1;
        const chosen = sweeps[bestIdx]!;
        picked.push(chosen);
        for (let p = 0; p < nPts; p++) {
          if (active[p] && pointSegDistSq(pts[2 * p]!, pts[2 * p + 1]!, chosen.fx, chosen.fy, chosen.tx, chosen.ty) <= rEff2[bestIdx]!)
            active[p] = 0;
        }
      }
      return { picked, used };
    };

    // Deterministic PRNG for multi-sweep parity across ties, zero-radius, disjoint boxes, and dense overlaps.
    let seed = 0x12345678;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (const [nSweeps, nPts, limit] of [
      [1, 10, 5],
      [25, 60, 10],
      [80, 180, 24],
      [160, 250, 32],
    ] as const) {
      const sweeps: Sweep[] = [];
      for (let i = 0; i < nSweeps; i++) {
        // Include exact duplicate coordinates to force frequent tie-breaking on lowest index.
        const quantized = i % 5 === 0 ? Math.floor(rand() * 4) * 5 : rand() * 30;
        const y0 = i % 7 === 0 ? 0 : rand() * 20;
        const radius = i % 13 === 0 ? 0.0001 : 0.8 + (i % 4) * 0.4;
        sweeps.push({
          fx: quantized,
          fy: y0,
          tx: quantized + (rand() - 0.5) * 12,
          ty: y0 + (rand() - 0.5) * 12,
          fz: 5,
          tz: 5,
          oz: 5,
          radius,
          cutterRadius: radius + 0.01,
        });
      }
      const pts: number[] = [];
      for (let p = 0; p < nPts; p++) pts.push(rand() * 30, rand() * 20);

      const got = selectCoveringSweeps(sweeps, pts, limit, 0.01);
      const expected = bruteSelect(sweeps, pts, limit, 0.01);
      expect(got.picked).toEqual(expected.picked);
      expect(Array.from(got.used)).toEqual(Array.from(expected.used));
    }

    // Explicit exact tie-breaking check: identical sweeps at indices 1, 3, 5 must be picked in index order.
    const tiedPts = [0, 0, 1, 0, 2, 0, 10, 0, 11, 0];
    const tiedSweeps: Sweep[] = [
      { fx: 10, fy: 0, tx: 10, ty: 0, fz: 5, tz: 5, oz: 5, radius: 0.5, cutterRadius: 0.5 }, // covers 1 pt
      { fx: 1, fy: 0, tx: 1, ty: 0, fz: 5, tz: 5, oz: 5, radius: 1.5, cutterRadius: 1.5 }, // covers 3 pts (idx 1)
      { fx: 10.5, fy: 0, tx: 10.5, ty: 0, fz: 5, tz: 5, oz: 5, radius: 1.5, cutterRadius: 1.5 }, // covers 2 pts (idx 2)
      { fx: 1, fy: 0, tx: 1, ty: 0, fz: 5, tz: 5, oz: 5, radius: 1.5, cutterRadius: 1.5 }, // duplicate (idx 3)
      { fx: 10.5, fy: 0, tx: 10.5, ty: 0, fz: 5, tz: 5, oz: 5, radius: 1.5, cutterRadius: 1.5 }, // duplicate (idx 4)
    ];
    expect(selectCoveringSweeps(tiedSweeps, tiedPts, 3, 0.01)).toEqual(bruteSelect(tiedSweeps, tiedPts, 3, 0.01));
  });
});
