import { describe, expect, it } from 'vitest';
import { distPointSeg, polyArea, type PathD, type Pt } from './geom';
import { StockModel, sweptCapsule, type PocketTransitionPolicy } from './stock';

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
