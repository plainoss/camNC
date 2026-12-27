import { areaD, differenceD, EndType, FillRule, inflatePathsD, JoinType, type PathD, type PathsD } from 'clipper2-ts';
import { describe, expect, it } from 'vitest';
import { distPointSeg } from './geom';
import { roundOffsetPaths } from './roundOffset';

const rect = (x0: number, y0: number, x1: number, y1: number): PathD => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

const ngon = (cx: number, cy: number, r: number, n: number): PathD =>
  Array.from({ length: n }, (_, i) => {
    const a = (2 * Math.PI * i) / n;
    return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
  });

const roundedRectApprox = (w: number, h: number, cornerR: number, arcSegs = 8): PathD => {
  const pts: PathD = [];
  const corners = [
    { cx: w - cornerR, cy: cornerR, a0: -Math.PI / 2 },
    { cx: w - cornerR, cy: h - cornerR, a0: 0 },
    { cx: cornerR, cy: h - cornerR, a0: Math.PI / 2 },
    { cx: cornerR, cy: cornerR, a0: Math.PI },
  ];
  for (const c of corners) {
    for (let i = 0; i <= arcSegs; i++) {
      const a = c.a0 + (Math.PI / 2) * (i / arcSegs);
      pts.push({ x: c.cx + cornerR * Math.cos(a), y: c.cy + cornerR * Math.sin(a) });
    }
  }
  return pts;
};

/** Force `roundOffsetPaths` through `Clipper64.execute(ClipType.Union)` by adding a far-away same-orientation dummy at low Y. */
function clipperUnionForSingleLoop(loop: PathD, delta: number, tolerance: number, precision: number): PathsD {
  const cw = areaD(loop) < 0;
  const minY = Math.min(...loop.map(p => p.y));
  const yBase = minY - 10_000;
  const dummy: PathD = cw
    ? [
        { x: 0, y: yBase },
        { x: 0, y: yBase - 10 },
        { x: 10, y: yBase - 10 },
      ]
    : [
        { x: 0, y: yBase },
        { x: 10, y: yBase - 10 },
        { x: 10, y: yBase },
      ];
  const combined = roundOffsetPaths([loop, dummy], delta, tolerance, precision);
  return combined.filter(p => p.some(pt => pt.y > yBase + 5_000));
}

function maxPointToLoopBoundaryDist(pts: PathD, target: PathD): number {
  let maxDist = 0;
  for (const p of pts) {
    let best = Infinity;
    for (let i = 0; i < target.length; i++) {
      const a = target[i]!;
      const b = target[(i + 1) % target.length]!;
      const d = distPointSeg(p.x, p.y, a.x, a.y, b.x, b.y);
      if (d < best) best = d;
    }
    if (best > maxDist) maxDist = best;
  }
  return maxDist;
}

function expectSamePolygon(actual: PathsD, expected: PathsD, precision: number, maxVertexDist = 10 ** -precision * 2, label = '') {
  expect(actual.length, label).toBe(expected.length);
  if (!actual.length) return;
  const symDiff1 = differenceD(actual, expected, FillRule.NonZero, precision);
  const symDiff2 = differenceD(expected, actual, FillRule.NonZero, precision);
  expect(symDiff1, label).toEqual([]);
  expect(symDiff2, label).toEqual([]);
  expect(Math.sign(areaD(actual[0]!)), label).toBe(Math.sign(areaD(expected[0]!)));
  expect(actual[0]!.length, label).toBe(expected[0]!.length);
  expect(maxPointToLoopBoundaryDist(actual[0]!, expected[0]!), label).toBeLessThanOrEqual(maxVertexDist);
  expect(maxPointToLoopBoundaryDist(expected[0]!, actual[0]!), label).toBeLessThanOrEqual(maxVertexDist);
}

describe('roundOffsetPaths', () => {
  it('matches full Clipper union identically on convex CCW and CW polygons across precisions', () => {
    const convexShapes: { name: string; path: PathD }[] = [
      { name: 'rectangle', path: rect(10, 20, 60, 45) },
      {
        name: 'rectangle with collinear midpoints',
        path: [
          { x: 0, y: 0 },
          { x: 15, y: 0 },
          { x: 30, y: 0 },
          { x: 30, y: 10 },
          { x: 30, y: 20 },
          { x: 0, y: 20 },
        ],
      },
      {
        name: 'triangle',
        path: [
          { x: 0, y: 0 },
          { x: 40, y: 5 },
          { x: 12, y: 33 },
        ],
      },
      { name: 'octagon', path: ngon(25, 25, 18, 8) },
      { name: 'rounded-rect approx', path: roundedRectApprox(50, 30, 6, 8) },
      { name: 'large coordinates', path: rect(100_000, 100_000, 100_080, 100_040) },
    ];

    for (const { name, path } of convexShapes) {
      for (const cw of [false, true]) {
        const poly = cw ? [...path].reverse() : path;
        for (const [precision, tolerance, delta] of [
          [4, 0.005, 3.175],
          [4, 0.001, 0.5],
          [6, 0.0005, 2.5],
          [2, 0.05, 6],
        ] as const) {
          const label = `${name} cw=${cw} p=${precision} d=${delta}`;
          const fast = roundOffsetPaths([poly], delta, tolerance, precision);
          const refClipper = clipperUnionForSingleLoop(poly, delta, tolerance, precision);
          expectSamePolygon(fast, refClipper, precision, 10 ** -precision, label);

          // Also cross-check against stock Clipper2 inflatePathsD within tolerance + quantization
          const stock = inflatePathsD([poly], delta, JoinType.Round, EndType.Polygon, 2, precision, tolerance);
          expect(fast).toHaveLength(1);
          expect(stock).toHaveLength(1);
          expect(maxPointToLoopBoundaryDist(fast[0]!, stock[0]!)).toBeLessThanOrEqual(tolerance + 1e-4);
        }
      }
    }
  });

  it('never bypasses Clipper on inward CW holes (sDelta < 0 with groupDelta > 0)', () => {
    const cwSquare = [...rect(0, 0, 20, 20)].reverse();
    expect(areaD(cwSquare)).toBeLessThan(0);

    // Moderate inward offset on CW hole shrinks it and keeps CW winding (negative area).
    const shrunk = roundOffsetPaths([cwSquare], -3, 0.005, 4);
    const refShrunk = clipperUnionForSingleLoop(cwSquare, -3, 0.005, 4);
    expectSamePolygon(shrunk, refShrunk, 4);
    expect(shrunk).toHaveLength(1);
    expect(areaD(shrunk[0]!)).toBeLessThan(0);
    expect(Math.abs(areaD(shrunk[0]!))).toBeCloseTo(14 * 14, 1);

    // Collapsing inward offset on CW hole must return [] rather than a self-inverted polygon.
    expect(roundOffsetPaths([cwSquare], -12, 0.005, 4)).toEqual([]);
  });

  it('keeps full Clipper union behavior for concave shapes, spikes, zero-area paths, multi-wrap stars, multi-islands, and inward offsets', () => {
    // 1. Concave L-shape (CCW and CW)
    const lShape: PathD = [
      { x: 0, y: 0 },
      { x: 40, y: 0 },
      { x: 40, y: 10 },
      { x: 10, y: 10 },
      { x: 10, y: 40 },
      { x: 0, y: 40 },
    ];
    for (const poly of [lShape, [...lShape].reverse()]) {
      for (const delta of [3, -2, -6]) {
        const res = roundOffsetPaths([poly], delta, 0.005, 4);
        const ref = clipperUnionForSingleLoop(poly, delta, 0.005, 4);
        expectSamePolygon(res, ref, 4);
      }
    }

    // 2. Concave C-shape whose outward offset closes the mouth into a hole
    const cShape: PathD = [
      { x: 0, y: 0 },
      { x: 30, y: 0 },
      { x: 30, y: 8 },
      { x: 8, y: 8 },
      { x: 8, y: 22 },
      { x: 30, y: 22 },
      { x: 30, y: 30 },
      { x: 0, y: 30 },
    ];
    const cOut = roundOffsetPaths([cShape], 8, 0.005, 4);
    expect(cOut.length).toBeGreaterThanOrEqual(1);
    expect(differenceD(cOut, clipperUnionForSingleLoop(cShape, 8, 0.005, 4), FillRule.NonZero, 4)).toEqual([]);

    // 3. 180-degree spike reversal (must NOT strip spike or bypass Clipper64)
    const spiked: PathD = [
      { x: 0, y: 0 },
      { x: 25, y: 0 },
      { x: 12, y: 0 },
      { x: 12, y: 15 },
      { x: 0, y: 15 },
    ];
    const spikedOut = roundOffsetPaths([spiked], 2, 0.005, 4);
    const spikedRef = clipperUnionForSingleLoop(spiked, 2, 0.005, 4);
    expectSamePolygon(spikedOut, spikedRef, 4);
    expect(Math.max(...spikedOut[0]!.map(p => p.x))).toBeGreaterThan(26.5);

    // 4. Zero-area / collinear-collapsed path (must not take fast path; matches Clipper64)
    const zeroArea = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 20, y: 0 },
    ];
    expectSamePolygon(roundOffsetPaths([zeroArea], 2, 0.005, 4), clipperUnionForSingleLoop(zeroArea, 2, 0.005, 4), 4);
    expect(roundOffsetPaths([zeroArea], -2, 0.005, 4)).toEqual([]);
    expect(
      roundOffsetPaths(
        [
          [
            { x: 0, y: 0 },
            { x: 0.00001, y: 0 },
            { x: 10, y: 0 },
          ],
        ],
        2,
        0.005,
        4
      )
    ).toEqual([]);

    // 5. Multi-wrap {5/2} pentagram (all turns have same cross sign, but total turn is +-4*PI, not +-2*PI!)
    const pentagram = Array.from({ length: 5 }, (_, i) => {
      const a = (i * 4 * Math.PI) / 5;
      return { x: 30 + 20 * Math.cos(a), y: 30 + 20 * Math.sin(a) };
    });
    for (const star of [pentagram, [...pentagram].reverse()]) {
      const starOut = roundOffsetPaths([star], 2, 0.005, 4);
      const starRef = clipperUnionForSingleLoop(star, 2, 0.005, 4);
      expect(starOut).toHaveLength(1);
      expect(differenceD(starOut, starRef, FillRule.NonZero, 4)).toEqual([]);
      expect(differenceD(starRef, starOut, FillRule.NonZero, 4)).toEqual([]);
    }

    // 6. Multi-island union (two nearby squares merge into one loop)
    const twoIslands = roundOffsetPaths([rect(0, 0, 10, 10), rect(13, 0, 23, 10)], 2.5, 0.005, 4);
    expect(twoIslands).toHaveLength(1);

    // 7. Outer + hole group
    const frame = [rect(0, 0, 40, 40), [...rect(12, 12, 28, 28)].reverse()];
    const frameInward = roundOffsetPaths(frame, -2, 0.005, 4);
    expect(frameInward).toHaveLength(2);
    const frameOutward = roundOffsetPaths(frame, 2, 0.005, 4);
    expect(frameOutward).toHaveLength(2);

    // 8. Inward offset on CCW convex polygon (shrinks and collapses cleanly)
    expect(roundOffsetPaths([rect(0, 0, 10, 10)], -6, 0.005, 4)).toEqual([]);
    const ccwShrunk = roundOffsetPaths([rect(0, 0, 20, 20)], -3, 0.005, 4);
    expect(ccwShrunk).toHaveLength(1);
    expect(areaD(ccwShrunk[0]!)).toBeCloseTo(14 * 14, 1);
  });

  it('matches forced Clipper64 union across inward convex polygons, rotated/narrow strips, near-inradius collapses, rounded-collapse cases, and multi-loop/concave inputs', () => {
    const rotate = (path: PathD, deg: number): PathD => {
      const a = (deg * Math.PI) / 180;
      const c = Math.cos(a);
      const s = Math.sin(a);
      return path.map(p => ({ x: p.x * c - p.y * s, y: p.x * s + p.y * c }));
    };

    const cases: { name: string; path: PathD; deltas: number[]; precisions?: number[] }[] = [
      {
        name: 'axis-aligned rectangle',
        path: rect(5, 10, 65, 34),
        deltas: [-0.5, -3.175, -11.9, -11.999, -12, -12.001, -15],
      },
      {
        name: 'rotated rectangle (23 deg)',
        path: rotate(rect(0, 0, 50, 18), 23),
        deltas: [-1, -4.5, -8.9, -8.995, -9.05],
      },
      {
        name: 'rotated narrow strip (37 deg, 60x2)',
        path: rotate(rect(0, 0, 60, 2), 37),
        deltas: [-0.2, -0.9, -0.99, -0.999, -1.0, -1.001, -1.5],
      },
      {
        name: 'regular triangle / pentagon / heptagon / 12-gon / 24-gon',
        path: ngon(30, 30, 15, 3),
        deltas: [-1, -5, -7.4, -7.49, -7.51],
      },
      {
        name: 'pentagon',
        path: ngon(30, 30, 15, 5),
        deltas: [-1, -6, -12.0, -12.13, -12.2],
      },
      {
        name: 'heptagon',
        path: ngon(30, 30, 15, 7),
        deltas: [-1, -8, -13.4, -13.52],
      },
      {
        name: '12-gon',
        path: ngon(30, 30, 12, 12),
        deltas: [-0.5, -4, -11.5, -11.58, -11.6],
      },
      {
        name: '24-gon near-inradius',
        path: ngon(30, 30, 10, 24),
        deltas: [-2, -9.85, -9.9, -9.92],
      },
      {
        name: 'rounded-rect corner collapse (cornerR=4)',
        path: roundedRectApprox(40, 24, 4, 10),
        deltas: [-1, -3.9, -3.999, -4, -4.001, -6, -11.9, -12.1],
      },
      {
        name: 'sharp thin wedge (near-collapse post-rounding)',
        path: [
          { x: 0, y: 0 },
          { x: 50, y: 0 },
          { x: 50, y: 0.4 },
        ],
        deltas: [-0.05, -0.19, -0.199, -0.1998, -0.19999, -0.201],
        precisions: [4, 2],
      },
      {
        name: 'near-180 hairpin triangle (cosA <= -0.999 falls through to Clipper64)',
        path: [
          { x: 0, y: 0 },
          { x: 100, y: 0 },
          { x: 50, y: 0.5 },
        ],
        deltas: [-0.05, -0.15, -0.3],
        precisions: [4],
      },
      {
        name: 'collinear midpoints convex rect',
        path: [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 30, y: 0 },
          { x: 30, y: 10 },
          { x: 30, y: 20 },
          { x: 0, y: 20 },
        ],
        deltas: [-2, -9.9, -10.1],
      },
      {
        name: 'concave L-shape (falls through to Clipper64)',
        path: [
          { x: 0, y: 0 },
          { x: 40, y: 0 },
          { x: 40, y: 10 },
          { x: 10, y: 10 },
          { x: 10, y: 40 },
          { x: 0, y: 40 },
        ],
        deltas: [-2, -4.9, -5.1],
      },
    ];

    for (const tc of cases) {
      for (const cw of [false, true]) {
        const poly = cw ? [...tc.path].reverse() : tc.path;
        for (const precision of tc.precisions ?? [4, 6]) {
          const tol = precision >= 6 ? 0.0005 : 0.005;
          // Clipper64 intersects pre-rounded (p1, p3) spike endpoints whereas convexInwardCandidate rounds exact miter V_j once;
          // on shallow polygon corners (e.g. 10-segment arcs) two-step rounding can differ by a few grid units.
          const qEps = 10 ** -precision * 5;
          for (const delta of tc.deltas) {
            const label = `${tc.name} cw=${cw} p=${precision} d=${delta}`;
            const actual = roundOffsetPaths([poly], delta, tol, precision);
            const expected = clipperUnionForSingleLoop(poly, delta, tol, precision);
            expect(actual.length, label).toBe(expected.length);
            if (actual.length > 0) {
              expect(Math.sign(areaD(actual[0]!)), label).toBe(Math.sign(areaD(expected[0]!)));
              expect(maxPointToLoopBoundaryDist(actual[0]!, expected[0]!), label).toBeLessThanOrEqual(qEps);
              expect(maxPointToLoopBoundaryDist(expected[0]!, actual[0]!), label).toBeLessThanOrEqual(qEps);
            }
          }
        }
      }
    }

    // Multi-loop outer + hole must fall through cleanly and match Clipper64 behavior
    const multiLoop: PathsD = [rect(0, 0, 50, 50), [...rect(15, 15, 35, 35)].reverse()];
    const multiIn = roundOffsetPaths(multiLoop, -3, 0.005, 4);
    const multiStock = inflatePathsD(multiLoop, -3, JoinType.Round, EndType.Polygon, 2, 4, 0.005);
    expect(multiIn).toHaveLength(2);
    expect(areaD(multiIn[0]!)).toBeCloseTo(44 * 44, 1);
    expect(areaD(multiIn[1]!)).toBeCloseTo(-(26 * 26 - (4 - Math.PI) * 9), 0);
    expect(differenceD(multiIn, multiStock, FillRule.NonZero, 4)).toEqual([]);
    expect(differenceD(multiStock, multiIn, FillRule.NonZero, 4)).toEqual([]);
  });

  it('matches Clipper64 across nested sharp <=90 deg corners, multi-hole pockets, 12-gons, and disjoint mixed-winding components', () => {
    const loopCenter = (p: PathD) => ({
      x: p.reduce((s, q) => s + q.x, 0) / p.length,
      y: p.reduce((s, q) => s + q.y, 0) / p.length,
    });
    const assertClipperParity = (paths: PathsD, delta: number, tol: number, precision: number, label: string, exact = false) => {
      const actual = roundOffsetPaths(paths, delta, tol, precision);
      const expected = inflatePathsD(paths, delta, JoinType.Round, EndType.Polygon, 2, precision, tol);
      expect(actual.length, `${label} count`).toBe(expected.length);
      if (exact) {
        expect(differenceD(actual, expected, FillRule.NonZero, precision), `${label} extra`).toEqual([]);
        expect(differenceD(expected, actual, FillRule.NonZero, precision), `${label} missing`).toEqual([]);
        return;
      }
      const maxDist = 10 ** -precision * 5;
      const used = new Set<number>();
      for (const a of actual) {
        const ac = loopCenter(a);
        const aSign = Math.sign(areaD(a));
        let bestIdx = -1;
        let bestD = Infinity;
        for (let i = 0; i < expected.length; i++) {
          if (used.has(i) || Math.sign(areaD(expected[i]!)) !== aSign) continue;
          const ec = loopCenter(expected[i]!);
          const d = Math.hypot(ac.x - ec.x, ac.y - ec.y);
          if (d < bestD) {
            bestD = d;
            bestIdx = i;
          }
        }
        expect(bestIdx, `${label} unmatched loop`).toBeGreaterThanOrEqual(0);
        used.add(bestIdx);
        const e = expected[bestIdx]!;
        expect(maxPointToLoopBoundaryDist(a, e), `${label} fwd`).toBeLessThanOrEqual(maxDist);
        expect(maxPointToLoopBoundaryDist(e, a), `${label} rev`).toBeLessThanOrEqual(maxDist);
      }
    };

    // 1. Sharp <= 90° outer corner miter near a nested hole: inward miter displaces the corner tip
    // by absDelta / sin(theta/2) > 2 * absDelta, colliding with or grazing the hole even when far from vertex (0,0).
    const sharpWedge: PathD = [
      { x: 0, y: 0 },
      { x: 120, y: 0 },
      { x: 120, y: 44 },
    ];
    const holeBoxes: [number, number, number, number][] = [
      // Collides with inward miter tip (tip moves to ~(16.9, 3.0) at delta=-3 while vertex is >13mm away)
      [13, 3.1, 18, 4.3],
      // Just grazes / near-misses shrunkOuter within 2 grid units
      [35, 3.0001, 45, 7],
      // Strictly inside shrunkOuter with >2 grid units clearance
      [60, 5, 80, 12],
    ];
    for (const holeBox of holeBoxes) {
      const hole = [...rect(...holeBox)].reverse();
      for (const cwOuter of [false, true]) {
        const group = cwOuter ? [[...sharpWedge].reverse(), [...hole].reverse()] : [sharpWedge, hole];
        for (const delta of [-3, -1.5, 1.5, 3]) {
          assertClipperParity(group, delta, 0.005, 4, `wedge cw=${cwOuter} hole=${holeBox.join(',')} d=${delta}`, true);
        }
      }
    }

    // 2. 90° corner miter near a square hole right at the 2-grid-unit post-offset boundary
    const squareOuter = rect(0, 0, 50, 50);
    for (const gap of [0, 0.0001, 0.0002, 0.0003, 0.001, -0.001]) {
      const hole = [...rect(10 + gap, 10 + gap, 25, 25)].reverse();
      assertClipperParity([squareOuter, hole], -5, 0.005, 4, `90deg boundary gap=${gap}`, true);
    }

    // 3. Multi-hole pockets: well-separated, colliding holes, diagonal overlapping bboxes, and collapsing hole
    const bigOuter = rect(0, 0, 100, 80);
    assertClipperParity(
      [bigOuter, [...ngon(25, 40, 8, 12)].reverse(), [...ngon(65, 40, 10, 8)].reverse()],
      -3,
      0.0005,
      6,
      'multi-hole separated erode p=6',
      true
    );
    assertClipperParity(
      [bigOuter, [...ngon(25, 40, 8, 12)].reverse(), [...ngon(65, 40, 10, 8)].reverse()],
      3,
      0.0005,
      6,
      'multi-hole separated dilate p=6'
    );
    // Two holes close enough that growing them by 3 merges them
    assertClipperParity(
      [bigOuter, [...rect(20, 30, 35, 50)].reverse(), [...rect(40, 30, 55, 50)].reverse()],
      -3,
      0.005,
      4,
      'multi-hole colliding',
      true
    );
    // Diagonal holes with overlapping AABBs
    assertClipperParity(
      [bigOuter, [...rect(20, 20, 45, 45)].reverse(), [...rect(40, 40, 65, 65)].reverse()],
      -1,
      0.005,
      4,
      'multi-hole overlapping diagonal bboxes',
      true
    );
    // One hole collapses on dilate while outer + second hole survive
    assertClipperParity(
      [bigOuter, [...ngon(25, 40, 1.5, 12)].reverse(), [...ngon(70, 40, 12, 12)].reverse()],
      3,
      0.005,
      4,
      'multi-hole partial collapse'
    );

    // 4. Disjoint components preserving global pathsReversed & groupDelta (isolated CW/CCW holes!)
    const farCcw = rect(0, 500, 40, 540);
    const isolatedCw = [...rect(200, 0, 220, 20)].reverse();
    assertClipperParity([farCcw, isolatedCw], -2, 0.005, 4, 'global CCW + isolated CW hole erode', true);
    assertClipperParity([farCcw, isolatedCw], 2, 0.005, 4, 'global CCW + isolated CW hole dilate', true);

    const farCw = [...rect(0, 500, 40, 540)].reverse();
    const isolatedCcw = rect(200, 0, 220, 20);
    assertClipperParity([farCw, isolatedCcw], -2, 0.005, 4, 'global CW + isolated CCW hole erode', true);
    assertClipperParity([farCw, isolatedCcw], 2, 0.005, 4, 'global CW + isolated CCW hole dilate', true);

    // Multiple disjoint nested outer+hole islands
    const twoNested: PathsD = [
      rect(0, 0, 30, 30),
      [...ngon(15, 15, 4, 12)].reverse(),
      rect(100, 0, 140, 40),
      [...ngon(120, 20, 6, 8)].reverse(),
    ];
    assertClipperParity(twoNested, -2, 0.005, 4, 'disjoint two-nested erode', true);
    const multiNested: PathsD = [...twoNested, ngon(200, 20, 15, 10)];
    assertClipperParity(multiNested, -2, 0.005, 4, 'disjoint multi-nested erode');
    assertClipperParity(multiNested, 2, 0.005, 4, 'disjoint multi-nested dilate');
  });

  it('matches Clipper64 across randomized convex outer + nested convex holes', () => {
    const loopCenter = (p: PathD) => ({
      x: p.reduce((s, q) => s + q.x, 0) / p.length,
      y: p.reduce((s, q) => s + q.y, 0) / p.length,
    });
    let seed = 0x12345678;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    for (let trial = 0; trial < 30; trial++) {
      const nOuter = 3 + Math.floor(rand() * 8);
      const rx = 30 + rand() * 40;
      const ry = 25 + rand() * 40;
      const rot = rand() * Math.PI * 2;
      const outer = Array.from({ length: nOuter }, (_, i) => {
        const a = rot + (2 * Math.PI * i) / nOuter + (rand() - 0.5) * (Math.PI / nOuter) * 0.4;
        return { x: rx * Math.cos(a), y: ry * Math.sin(a) };
      });
      const nHoles = 1 + Math.floor(rand() * 2);
      const holes: PathsD = [];
      for (let h = 0; h < nHoles; h++) {
        const cx = (rand() - 0.5) * 20;
        const cy = (rand() - 0.5) * 20;
        const hr = 2 + rand() * 8;
        const nh = 3 + Math.floor(rand() * 9);
        holes.push([...ngon(cx, cy, hr, nh)].reverse());
      }
      const paths = rand() > 0.5 ? [outer, ...holes] : [[...outer].reverse(), ...holes.map(h => [...h].reverse())];
      const delta = (rand() > 0.5 ? -1 : 1) * (0.5 + rand() * 5);
      const precision = trial % 2 === 0 ? 4 : 6;
      const tol = precision === 6 ? 0.0005 : 0.005;
      const maxDist = 10 ** -precision * 5;
      const actual = roundOffsetPaths(paths, delta, tol, precision);
      const expected = inflatePathsD(paths, delta, JoinType.Round, EndType.Polygon, 2, precision, tol);
      expect(actual.length, `trial ${trial}`).toBe(expected.length);
      const used = new Set<number>();
      for (const a of actual) {
        const ac = loopCenter(a);
        const aSign = Math.sign(areaD(a));
        let bestIdx = -1;
        let bestD = Infinity;
        for (let i = 0; i < expected.length; i++) {
          if (used.has(i) || Math.sign(areaD(expected[i]!)) !== aSign) continue;
          const ec = loopCenter(expected[i]!);
          const d = Math.hypot(ac.x - ec.x, ac.y - ec.y);
          if (d < bestD) {
            bestD = d;
            bestIdx = i;
          }
        }
        expect(bestIdx, `trial ${trial} unmatched`).toBeGreaterThanOrEqual(0);
        used.add(bestIdx);
        const e = expected[bestIdx]!;
        expect(maxPointToLoopBoundaryDist(a, e), `trial ${trial} fwd`).toBeLessThanOrEqual(maxDist);
        expect(maxPointToLoopBoundaryDist(e, a), `trial ${trial} rev`).toBeLessThanOrEqual(maxDist);
      }
    }
  });

  it('falls back to Clipper64 when input holes cross outer or overlap before dilation even if post-offset holes are nested and disjoint', () => {
    const assertExactClipperParity = (paths: PathsD, delta: number, label: string) => {
      const actual = roundOffsetPaths(paths, delta, 0.005, 4);
      const expected = inflatePathsD(paths, delta, JoinType.Round, EndType.Polygon, 2, 4, 0.005);
      expect(differenceD(actual, expected, FillRule.NonZero, 4), `${label} extra`).toEqual([]);
      expect(differenceD(expected, actual, FillRule.NonZero, 4), `${label} missing`).toEqual([]);
    };

    // 1. Pre-offset hole extends outside outer, then shrinks inside expanded offsetOuter after dilate.
    assertExactClipperParity([rect(0, 0, 20, 20), [...rect(12, 5, 25, 15)].reverse()], 3, 'crossing input hole before dilate');

    // 2. Two pre-offset holes overlap in the input, then shrink into disjoint bboxes after dilate.
    assertExactClipperParity(
      [rect(-50, -50, 50, 50), [...rect(0, 0, 12, 12)].reverse(), [...rect(8, 2, 20, 10)].reverse()],
      3,
      'overlapping input holes before dilate'
    );
  });

  it('matches Clipper64 bit-for-bit on nested concave/rounded holes and mixed-component pockets', () => {
    const assertExactClipperParity = (paths: PathsD, delta: number, tol: number, precision: number, label: string) => {
      const actual = roundOffsetPaths(paths, delta, tol, precision);
      const expected = inflatePathsD(paths, delta, JoinType.Round, EndType.Polygon, 2, precision, tol);
      expect(actual.length, `${label} count`).toBe(expected.length);
      expect(differenceD(actual, expected, FillRule.NonZero, precision), `${label} extra`).toEqual([]);
      expect(differenceD(expected, actual, FillRule.NonZero, precision), `${label} missing`).toEqual([]);
    };

    const lHole: PathD = [
      { x: 10, y: 10 },
      { x: 10, y: 30 },
      { x: 20, y: 30 },
      { x: 20, y: 20 },
      { x: 30, y: 20 },
      { x: 30, y: 10 },
    ];
    const outer = rect(0, 0, 80, 60);
    const secondHole = [...rect(45, 15, 65, 45)].reverse();
    assertExactClipperParity([outer, lHole, secondHole], 2, 0.005, 4, 'convex outer + concave L-hole + rect hole dilate');
    assertExactClipperParity([outer, lHole, secondHole], -2, 0.005, 4, 'convex outer + concave L-hole + rect hole erode');
    // Collapsing hole on dilate alongside surviving concave hole
    assertExactClipperParity([outer, lHole, [...rect(50, 25, 53, 28)].reverse()], 2, 0.005, 4, 'partial hole collapse');
    // Disjoint concave + convex components in one call
    const farC: PathD = [
      { x: 200, y: 0 },
      { x: 230, y: 0 },
      { x: 230, y: 8 },
      { x: 208, y: 8 },
      { x: 208, y: 22 },
      { x: 230, y: 22 },
      { x: 230, y: 30 },
      { x: 200, y: 30 },
    ];
    assertExactClipperParity([outer, lHole, farC], 3, 0.005, 4, 'mixed nested + disjoint concave dilate');
  });
});
