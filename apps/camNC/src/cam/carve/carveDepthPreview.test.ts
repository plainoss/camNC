import { describe, expect, it } from 'vitest';
import { carveDepthAt, carveFlatBottoms, vCarveMetrics, type Loop } from './carveDepthPreview';

const rect = (x0: number, y0: number, x1: number, y1: number, cw = false): Loop =>
  cw
    ? [
        { x: x0, y: y0 },
        { x: x0, y: y1 },
        { x: x1, y: y1 },
        { x: x1, y: y0 },
      ]
    : [
        { x: x0, y: y0 },
        { x: x1, y: y0 },
        { x: x1, y: y1 },
        { x: x0, y: y1 },
      ];

const v90 = { angle: 90, diameter: 12 };
const v60 = { angle: 60, diameter: 12 };

describe('carveDepthPreview', () => {
  describe('carveFlatBottoms', () => {
    it('returns empty for empty regions, non-positive maxDepth, or narrow strokes (width <= 2 * rCap)', () => {
      const wide = [rect(0, 0, 20, 20)];
      expect(carveFlatBottoms([], v90, 3)).toEqual([]);
      expect(carveFlatBottoms(wide, v90, 0)).toEqual([]);
      expect(carveFlatBottoms(wide, v90, -1)).toEqual([]);

      // 90 deg V-bit at depth 3 has rCap = 3 mm -> strokes <= 6 mm have no flat bottom.
      const narrow = [rect(0, 0, 40, 6)];
      expect(carveFlatBottoms(narrow, v90, 3)).toEqual([]);
    });

    it('returns interior flat-bottom loops for wide shapes and respects angle, maxDepth, and tipDiameter', () => {
      // 10 mm tall bar: 90 deg at depth 3 -> rCap = 3 -> surviving flat bottom height = 10 - 6 = 4 mm.
      const bar = [rect(0, 0, 30, 10)];
      const flat90 = carveFlatBottoms(bar, v90, 3);
      expect(flat90.length).toBeGreaterThan(0);
      const ys90 = flat90.flat().map(p => p.y);
      expect(Math.max(...ys90) - Math.min(...ys90)).toBeCloseTo(4, 1);

      // Same 10 mm bar with 60 deg V-bit at depth 3: slope = sqrt(3), rCap = 3 / sqrt(3) ~ 1.732 -> wider flat bottom.
      const flat60 = carveFlatBottoms(bar, v60, 3);
      expect(flat60.length).toBeGreaterThan(0);
      const ys60 = flat60.flat().map(p => p.y);
      expect(Math.max(...ys60) - Math.min(...ys60)).toBeCloseTo(10 - (2 * 3) / Math.sqrt(3), 1);

      // Deeper maxDepth increases rCap and shrinks/eliminates the flat bottom.
      expect(carveFlatBottoms(bar, v90, 5)).toEqual([]);

      // Larger tipDiameter increases rCap (tipR + cap / slope), eliminating a borderline flat bottom.
      // At depth 3 with 90 deg and tipDiameter 4 (tipR = 2): rCap = 2 + 3 = 5 -> 10 mm bar closes completely.
      expect(carveFlatBottoms(bar, { angle: 90, diameter: 16, tipDiameter: 4 }, 3)).toEqual([]);
    });

    it('respects holes (letter O counter) when computing flat bottoms', () => {
      // Outer 30x30 with 20x20 hole: ring wall thickness is 5 mm everywhere (< 2 * rCap = 6 mm at depth 3).
      const letterO = [rect(0, 0, 30, 30), rect(5, 5, 25, 25, true)];
      expect(carveFlatBottoms(letterO, v90, 3)).toEqual([]);

      // Outer 40x40 with 10x10 hole: wall thickness is 15 mm (> 6 mm), so flat bottom remains around the hole.
      const thickO = [rect(0, 0, 40, 40), rect(15, 15, 25, 25, true)];
      expect(carveFlatBottoms(thickO, v90, 3).length).toBeGreaterThan(0);
    });
  });

  describe('carveDepthAt', () => {
    it('returns null outside the shape, inside holes, or when maxDepth <= 0', () => {
      const letterO = [rect(0, 0, 30, 30), rect(8, 8, 22, 22, true)];
      expect(carveDepthAt(letterO, v90, 3, { x: -5, y: 15 })).toBeNull();
      expect(carveDepthAt(letterO, v90, 3, { x: 15, y: 15 })).toBeNull();
      expect(carveDepthAt(letterO, v90, 0, { x: 4, y: 15 })).toBeNull();
      expect(carveDepthAt([], v90, 3, { x: 4, y: 15 })).toBeNull();
    });

    it('computes exact V-wall depth, width, and flatBottom flag', () => {
      // 10 mm wide bar (x in [0, 40], y in [0, 10])
      const bar = [rect(0, 0, 40, 10)];

      // Center at y = 5 -> d = 5 mm, widthMm = 10 mm. With 90 deg V-bit & maxDepth = 3: capped at 3 mm, flatBottom = true.
      const capped = carveDepthAt(bar, v90, 3, { x: 20, y: 5 });
      expect(capped).not.toBeNull();
      expect(capped!.widthMm).toBeCloseTo(10, 5);
      expect(capped!.depthMm).toBeCloseTo(3, 5);
      expect(capped!.flatBottom).toBe(true);

      // With maxDepth = 5, 90 deg (45 deg half-angle, slope = 1), at y = 3.5 -> d = 3.5 mm -> depthMm = 3.5, flatBottom = false.
      const wall = carveDepthAt(bar, v90, 5, { x: 20, y: 3.5 });
      expect(wall).not.toBeNull();
      expect(wall!.widthMm).toBeCloseTo(7, 5);
      expect(wall!.depthMm).toBeCloseTo(3.5, 5);
      expect(wall!.flatBottom).toBe(false);
    });

    it('caps depth at vConeDepth when maxDepth exceeds cone depth and accounts for tipDiameter', () => {
      const wide = [rect(0, 0, 40, 40)];
      // 90 deg, diameter 6 -> vConeDepth = 3 mm. Even with maxDepth = 6, cap = 3 mm.
      const shallowBit = { angle: 90, diameter: 6 };
      expect(vCarveMetrics(shallowBit, 6).cap).toBeCloseTo(3, 5);
      const center = carveDepthAt(wide, shallowBit, 6, { x: 20, y: 20 });
      expect(center).not.toBeNull();
      expect(center!.depthMm).toBeCloseTo(3, 5);
      expect(center!.widthMm).toBeCloseTo(40, 5);
      expect(center!.flatBottom).toBe(true);

      // Tip diameter 2 -> tipR = 1 mm -> at d = 2.5 mm with 90 deg, coneDepth = (2.5 - 1) * 1 = 1.5 mm.
      const tipped = carveDepthAt(wide, { angle: 90, diameter: 12, tipDiameter: 2 }, 5, { x: 20, y: 2.5 });
      expect(tipped).not.toBeNull();
      expect(tipped!.depthMm).toBeCloseTo(1.5, 5);
      expect(tipped!.widthMm).toBeCloseTo(5, 5);
      expect(tipped!.flatBottom).toBe(false);
    });

    it('prunes distant loops accurately and measures nearest edge across multiple loops', () => {
      const multi = [rect(0, 0, 10, 10), rect(100, 100, 130, 130), rect(110, 110, 120, 120, true)];
      // Inside first small square at (2, 5): nearest edge is x=0 (d=2).
      const r1 = carveDepthAt(multi, v90, 5, { x: 2, y: 5 });
      expect(r1?.depthMm).toBeCloseTo(2, 5);
      // Inside second square ring near hole at (107, 115): nearest edge is hole x=110 (d=3).
      const r2 = carveDepthAt(multi, v90, 5, { x: 107, y: 115 });
      expect(r2?.depthMm).toBeCloseTo(3, 5);
    });
  });
});
