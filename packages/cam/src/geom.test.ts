import { PointInPolygonResult, pointInPolygonD, type PathD, type PathsD } from 'clipper2-ts';
import { describe, expect, it } from 'vitest';
import {
  PRECISION,
  buildRegionBoxes,
  insideRegionBoxes,
  maxOf,
  minOf,
  offset,
  pointInRegionBox,
  polyArea,
  segmentInsideBoxes,
  type Pt2,
} from './geom';

const square = (s: number) => [
  [
    { x: 0, y: 0 },
    { x: s, y: 0 },
    { x: s, y: s },
    { x: 0, y: s },
  ],
];

const rect = (x0: number, y0: number, x1: number, y1: number): PathD => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

const referenceInside = (p: Pt2, region: PathsD): boolean => {
  let n = 0;
  for (const path of region) {
    if (pointInPolygonD(p, path, PRECISION) === PointInPolygonResult.IsInside) n++;
  }
  return (n & 1) === 1;
};

describe('minOf and maxOf', () => {
  it('take more values than fit on the call stack, and say what Math.min and Math.max say otherwise', () => {
    const many = Array.from({ length: 1_000_000 }, (_, i) => i - 5);
    expect(() => Math.min(...many)).toThrow(RangeError);
    expect(minOf(many)).toBe(-5);
    expect(maxOf(many)).toBe(999_994);
    expect(minOf([])).toBe(Infinity);
    expect(maxOf([])).toBe(-Infinity);
  });
});

describe('offset', () => {
  it('gives the same answer when asked again, and what it hands out can be changed without changing it', () => {
    const a = offset(square(10), 1);
    a[0]![0]!.x = 999;
    a[0]!.pop();
    const b = offset(square(10), 1);
    expect(b[0]![0]!.x).not.toBe(999);
    expect(polyArea(b)).toBeCloseTo(polyArea(offset(square(10), 1.0000001)), 2);
    // Another distance or shape: not mixed up with it.
    expect(polyArea(offset(square(10), 2))).toBeGreaterThan(polyArea(b));
    expect(polyArea(offset(square(11), 1))).toBeGreaterThan(polyArea(b));
  });
});

describe('pre-scaled RegionBox containment helpers', () => {
  it('handles empty regions, degenerate empty paths, and non-finite coordinates safely', () => {
    expect(buildRegionBoxes([])).toEqual([]);
    expect(insideRegionBoxes({ x: 5, y: 5 }, [])).toBe(false);
    expect(insideRegionBoxes({ x: NaN, y: 0 }, [])).toBe(false);

    const mixed = buildRegionBoxes([[], rect(0, 0, 10, 10), []]);
    expect(mixed).toHaveLength(3);
    expect(mixed[0]).toEqual({ path: [], scaled: [], minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity });
    expect(mixed[1]).toMatchObject({ minX: 0, maxX: 10, minY: 0, maxY: 10 });
    expect(pointInRegionBox({ x: 5, y: 5 }, mixed[0]!)).toBe(PointInPolygonResult.IsOutside);
    expect(insideRegionBoxes({ x: 5, y: 5 }, mixed)).toBe(true);
    expect(insideRegionBoxes({ x: -1, y: 5 }, mixed)).toBe(false);

    expect(() =>
      buildRegionBoxes([
        [
          { x: NaN, y: 0 },
          { x: 1, y: 0 },
          { x: 0, y: 1 },
        ],
      ])
    ).toThrow(RangeError);
    expect(() =>
      buildRegionBoxes([
        [
          { x: Infinity, y: 0 },
          { x: 1, y: 0 },
          { x: 0, y: 1 },
        ],
      ])
    ).toThrow(RangeError);
    expect(() =>
      buildRegionBoxes([
        [
          { x: 1e13, y: 0 },
          { x: 1, y: 0 },
          { x: 0, y: 1 },
        ],
      ])
    ).toThrow(RangeError);

    for (const bad of [
      { x: NaN, y: 5 },
      { x: 5, y: Infinity },
      { x: -Infinity, y: 5 },
      { x: 1e13, y: 5 },
    ]) {
      expect(() => insideRegionBoxes(bad, mixed)).toThrow(RangeError);
      expect(() => pointInRegionBox(bad, mixed[1]!)).toThrow(RangeError);
      expect(() => segmentInsideBoxes(bad, { x: 5, y: 5 }, mixed)).toThrow(RangeError);
      expect(() => segmentInsideBoxes({ x: 5, y: 5 }, bad, mixed)).toThrow(RangeError);
    }
  });

  it('matches pointInPolygonD bit-for-bit across boundary, vertex, hole-nested, diagonal, and sub-precision cases', () => {
    const outer = rect(0, 0, 20, 20);
    const hole = rect(4, 4, 16, 16).reverse();
    const island = rect(8, 8, 12, 12);
    const triangle: PathD = [
      { x: 25, y: 0 },
      { x: 35, y: 0 },
      { x: 30, y: 10 },
    ];
    const concave: PathD = [
      { x: 40, y: 0 },
      { x: 50, y: 0 },
      { x: 50, y: 4 },
      { x: 44, y: 4 },
      { x: 44, y: 10 },
      { x: 40, y: 10 },
    ];
    const region: PathsD = [outer, hole, island, triangle, concave];
    const boxes = buildRegionBoxes(region);

    const probes: Pt2[] = [
      // Vertices & boundaries of outer, hole, island
      { x: 0, y: 0 },
      { x: 20, y: 20 },
      { x: 10, y: 0 },
      { x: 0, y: 10 },
      { x: 4, y: 4 },
      { x: 4, y: 10 },
      { x: 8, y: 8 },
      { x: 10, y: 8 },
      // Strict interiors of each nested ring
      { x: 2, y: 2 },
      { x: 6, y: 6 },
      { x: 10, y: 10 },
      // Diagonal triangle edges & vertex
      { x: 25, y: 0 },
      { x: 30, y: 10 },
      { x: 27.5, y: 5 },
      { x: 30, y: 5 },
      { x: 27, y: 5 },
      // Concave pocket & notch
      { x: 42, y: 2 },
      { x: 42, y: 8 },
      { x: 48, y: 2 },
      { x: 46, y: 6 },
      { x: 44, y: 4 },
      // Sub-precision rounding near 1e-4 mm (PRECISION = 4)
      { x: -0.00004, y: 5 },
      { x: -0.00005, y: 5 },
      { x: -0.00006, y: 5 },
      { x: 0.00004, y: 5 },
      { x: 0.00005, y: 5 },
      { x: 0.00006, y: 5 },
      { x: 3.99994, y: 10 },
      { x: 3.99996, y: 10 },
      { x: 4.00004, y: 10 },
      { x: 4.00006, y: 10 },
    ];

    for (const p of probes) {
      expect(insideRegionBoxes(p, boxes), `insideRegionBoxes(${p.x}, ${p.y})`).toBe(referenceInside(p, region));
      for (let i = 0; i < boxes.length; i++) {
        expect(pointInRegionBox(p, boxes[i]!), `pointInRegionBox[${i}](${p.x}, ${p.y})`).toBe(pointInPolygonD(p, region[i]!, PRECISION));
      }
    }

    // Dense deterministic sweep over nested + diagonal geometry
    for (let xi = -1; xi <= 52; xi += 1.25) {
      for (let yi = -1; yi <= 21; yi += 1.25) {
        const p = { x: xi, y: yi };
        expect(insideRegionBoxes(p, boxes)).toBe(referenceInside(p, region));
      }
    }
  });

  it('supports includeStart and includeEnd options with exact 0.5 mm segment sampling', () => {
    const boxes = buildRegionBoxes([rect(0, 0, 10, 10), rect(4.85, 4.85, 5.15, 5.15).reverse()]);

    // Endpoints on boundary (IsOn -> not IsInside), interior inside
    const startOn = { x: 0, y: 2 };
    const endInside = { x: 3, y: 2 };
    expect(segmentInsideBoxes(startOn, endInside, boxes)).toBe(false);
    expect(segmentInsideBoxes(startOn, endInside, boxes, { includeStart: true, includeEnd: true })).toBe(false);
    expect(segmentInsideBoxes(startOn, endInside, boxes, { includeStart: false, includeEnd: true })).toBe(true);
    expect(segmentInsideBoxes(startOn, endInside, boxes, { includeStart: false, includeEnd: false })).toBe(true);

    const startInside = { x: 2, y: 2 };
    const endOn = { x: 10, y: 2 };
    expect(segmentInsideBoxes(startInside, endOn, boxes)).toBe(false);
    expect(segmentInsideBoxes(startInside, endOn, boxes, { includeStart: true, includeEnd: false })).toBe(true);
    expect(segmentInsideBoxes(startInside, endOn, boxes, { includeStart: false, includeEnd: false })).toBe(true);

    const bothOnA = { x: 0, y: 2 };
    const bothOnB = { x: 10, y: 2 };
    expect(segmentInsideBoxes(bothOnA, bothOnB, boxes, { includeStart: false, includeEnd: true })).toBe(false);
    expect(segmentInsideBoxes(bothOnA, bothOnB, boxes, { includeStart: true, includeEnd: false })).toBe(false);
    expect(segmentInsideBoxes(bothOnA, bothOnB, boxes, { includeStart: false, includeEnd: false })).toBe(true);

    // Minimum 2 intervals (tests midpoint k=1 even for segment < 0.5 mm)
    expect(segmentInsideBoxes({ x: 4.8, y: 5 }, { x: 5.2, y: 5 }, boxes, { includeStart: false, includeEnd: false })).toBe(false);
    // Longer segment crossing centered hole
    expect(segmentInsideBoxes({ x: 1, y: 5 }, { x: 9, y: 5 }, boxes, { includeStart: false, includeEnd: false })).toBe(false);
    // Empty boxes returns false regardless of options
    expect(segmentInsideBoxes({ x: 1, y: 1 }, { x: 2, y: 2 }, [], { includeStart: false, includeEnd: false })).toBe(false);
  });
});
