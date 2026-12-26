import { describe, expect, it } from 'vitest';
import { readGcode } from './analyze';
import { validateFluidNCOutput, toGcode } from './gcode';
import type { PathD } from './geom';
import { minRampPerimeter, rampLoop, scheduledPass } from './passPlanning';
import { pocketOperation } from './pocketOperation';
import { profileOperation } from './profileOperation';
import { programStatistics } from './programStatistics';
import { checkGcodeSafety } from './safety';
import { DEFAULT_SETTINGS, type Tool } from './toolpaths';
import { CamInputError } from './validation';

const circle = (cx: number, cy: number, radius: number, segments: number, cw = false): PathD =>
  Array.from({ length: segments }, (_, i) => {
    const idx = cw ? -i : i;
    const angle = (2 * Math.PI * idx) / segments;
    return { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) };
  });

const rect = (x0: number, y0: number, x1: number, y1: number): PathD => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

describe('small-hole helical entry and arc-wall centerline feed compensation', () => {
  it('computes minRampPerimeter as max(1.0, 0.25 * tool.diameter)', () => {
    expect(minRampPerimeter({ number: 1, diameter: 6 })).toBe(1.5);
    expect(minRampPerimeter({ number: 1, diameter: 3.175 })).toBe(1.0);
    expect(minRampPerimeter({ number: 1, diameter: 2 })).toBe(1.0);
    expect(minRampPerimeter({ number: 1, diameter: 8 })).toBe(2.0);
  });

  it('compensates 8 mm dowel hole centerline speed to keep cutting perimeter <= target feed with G2/G3 arcs intact', () => {
    const tool: Tool = { number: 1, diameter: 6 };
    const hole = circle(25, 25, 4, 64);
    const op = profileOperation(
      '8mm dowel',
      hole,
      12,
      tool,
      {
        ...DEFAULT_SETTINGS,
        tools: [tool],
        feed: 1800,
        plungeFeed: 300,
        leaveStock: 0,
        finalZ: 0,
        profileStepdown: 3,
      },
      true
    );
    const lapPasses = op.passes.filter(p => p.pts.every(pt => Math.abs(pt[2] - p.pts[0]![2]) < 1e-8));
    expect(lapPasses.length).toBeGreaterThan(0);
    for (const lap of lapPasses) {
      expect(lap.roles?.slice(1).every(r => r === 'corner')).toBe(true);
      // Rw = 4, Rt = 3 -> Rc = 1 -> Rc / (Rc + Rt) = 0.25 -> <= 450 mm/min (perimeter <= 1800 mm/min).
      for (const feed of lap.feeds.slice(1)) {
        expect(feed).toBeGreaterThanOrEqual(440);
        expect(feed).toBeLessThanOrEqual(450);
        expect((feed * 4) / 1).toBeLessThanOrEqual(1800 + 1e-6);
      }
    }
    const gcode = toGcode({ stockTop: 12, operations: [op], warnings: [] }, { stockSize: [50, 50, 12] });
    expect(() => validateFluidNCOutput(gcode)).not.toThrow();
    expect(checkGcodeSafety(gcode, { stockTop: 12, size: [50, 50], minZ: 0, toolRadius: 3 })).toEqual([]);
    expect(programStatistics(gcode).arcBlocks).toBeGreaterThan(0);
    const xyCutMoves = readGcode(gcode).filter(m => !m.rapid && Math.abs(m.from[2] - m.to[2]) < 1e-6);
    expect(xyCutMoves.length).toBeGreaterThan(0);
    for (const m of xyCutMoves) {
      expect(m.feed).toBeGreaterThanOrEqual(440);
      expect(m.feed).toBeLessThanOrEqual(450);
    }

    // Exact analytic Rc = 1 centerline emits exact F450 across G2/G3 arcs.
    const exactCenterline = circle(25, 25, 1, 64);
    const exactPts = [...exactCenterline, exactCenterline[0]!].map(p => [p.x, p.y, 6] as [number, number, number]);
    const exactPass = scheduledPass(
      { pts: exactPts, feeds: exactPts.map((_, i) => (i === 0 ? 300 : 1800)), link: 'retract', materialSide: 'right' },
      { ...DEFAULT_SETTINGS, tools: [tool], feed: 1800, plungeFeed: 300 },
      tool,
      'cut',
      { compensateArcWallFeed: true }
    );
    expect(exactPass.feeds.slice(1).every(f => Math.abs(f - 450) < 1e-6)).toBe(true);
    const exactGcode = toGcode(
      { stockTop: 12, operations: [{ name: 'exact 8mm', kind: 'profile', feature: 'hole', tool, passes: [exactPass] }], warnings: [] },
      { stockSize: [50, 50, 12] }
    );
    expect(programStatistics(exactGcode).arcBlocks).toBeGreaterThan(0);
    const exactArcLines = exactGcode.split('\n').filter(line => /^G[23]\b/.test(line));
    expect(exactArcLines.length).toBeGreaterThan(0);
    expect(exactArcLines[0]).toContain('F450');
    const exactXyMoves = readGcode(exactGcode).filter(m => !m.rapid && Math.abs(m.from[2] - m.to[2]) < 1e-6);
    expect(exactXyMoves.length).toBeGreaterThan(0);
    expect(exactXyMoves.every(m => m.feed === 450)).toBe(true);
  });

  it('compensates coarse-chord 4 mm holes (chord angle >= 30 deg) instead of falling back to factor 0.5', () => {
    const tool: Tool = { number: 1, diameter: 3.175 };
    const rt = tool.diameter / 2;
    const rw = 2;
    const rc = rw - rt; // 0.4125 mm
    // 10-sided polygon -> 36 deg per vertex (>= minAngleDeg 30).
    const coarseCenterline = circle(20, 20, rc, 10);
    const closedPts = [...coarseCenterline, coarseCenterline[0]!].map(p => [p.x, p.y, 5] as [number, number, number]);
    const planned = scheduledPass(
      {
        pts: closedPts,
        feeds: closedPts.map((_, i) => (i === 0 ? 200 : 1800)),
        link: 'retract',
        materialSide: 'right',
      },
      { ...DEFAULT_SETTINGS, tools: [tool], feed: 1800, plungeFeed: 200 },
      tool,
      'cut',
      { compensateArcWallFeed: true }
    );
    const expectedFactor = rc / (rc + rt); // 0.4125 / 2 = 0.20625
    expect(planned.roles?.slice(1).every(r => r === 'corner')).toBe(true);
    for (const feed of planned.feeds.slice(1)) {
      expect(feed).toBeCloseTo(1800 * expectedFactor, 1);
      expect(feed).toBeLessThan(900);
    }

    // Through profileOperation with coarse 10-sided 4 mm hole.
    const coarseWall = circle(20, 20, rw, 10);
    const op = profileOperation(
      '4mm coarse hole',
      coarseWall,
      10,
      tool,
      { ...DEFAULT_SETTINGS, tools: [tool], feed: 1800, plungeFeed: 200, leaveStock: 0, finalZ: 0 },
      true
    );
    const cutFeeds = op.passes.flatMap(p =>
      p.pts.flatMap((pt, i) => (i > 0 && Math.abs(pt[2] - p.pts[i - 1]![2]) < 1e-8 ? [p.feeds[i]!] : []))
    );
    expect(cutFeeds.length).toBeGreaterThan(0);
    for (const feed of cutFeeds) {
      expect(feed).toBeLessThan(500);
    }
  });

  it('helically ramps a 7 mm hole with a 6 mm bit and falls back to plunge below 1.0 mm perimeter', () => {
    const d6: Tool = { number: 1, diameter: 6 };
    // 7 mm hole: Rw = 3.5, Rt = 3 -> Rc = 0.5, centerline perimeter = pi * 1 = 3.14 >= 1.5 mm.
    const hole7 = circle(25, 25, 3.5, 64);
    const op7 = profileOperation(
      '7mm hole',
      hole7,
      10,
      d6,
      { ...DEFAULT_SETTINGS, tools: [d6], leaveStock: 0, finalZ: 0, profileStepdown: 3 },
      true
    );
    expect(op7.warnings ?? []).toEqual([]);
    expect(op7.passes.some(p => p.entry === 'ramp')).toBe(true);
    expect(op7.passes.some(p => p.roles?.includes('ramp'))).toBe(true);

    // 3.4 mm hole with D=3.175: Rw = 1.7, Rt = 1.5875 -> Rc = 0.1125, perimeter = 0.707 < 1.0 mm.
    const d3175: Tool = { number: 1, diameter: 3.175 };
    const tinyHole = circle(25, 25, 1.7, 64);
    const opTiny = profileOperation(
      'tiny hole',
      tinyHole,
      10,
      d3175,
      { ...DEFAULT_SETTINGS, tools: [d3175], leaveStock: 0, finalZ: 0, profileStepdown: 3 },
      true
    );
    expect(opTiny.warnings).toContain('Contour entry loop is too small for a ramp; using a bounded plunge');
    expect(opTiny.passes.some(p => p.entry === 'plunge')).toBe(true);
  });

  it('retains the 100_000-segment CamInputError bound under lowered minRampPerimeter', () => {
    const tool: Tool = { number: 1, diameter: 6 };
    // Perimeter = 2 * pi * 0.25 = 1.5708 >= minRampPerimeter(6) = 1.5 mm.
    const loop = circle(10, 10, 0.25, 64);
    const per = Math.PI * 0.5;
    // zFrom - zTo = 10; segments = ceil(10 / tan(a) / per) * 64 > 100_000 when a = 0.1 deg (ceil(5729.5 / 1.57) * 64 = 233,472).
    expect(() => rampLoop(loop, 10, 0, { ...DEFAULT_SETTINGS, tools: [tool], rampAngleDeg: 0.1 }, tool)).toThrowError(CamInputError);
    // Just below boundary: ceil(rampLen / per) * 64 <= 100_000 -> rampLen / per <= 1562 -> rampLen <= 2453 -> angle >= 0.24 deg.
    const safeAngleDeg = (Math.atan(10 / (Math.floor(100_000 / 64) * per * 0.9)) * 180) / Math.PI;
    const ok = rampLoop(loop, 10, 0, { ...DEFAULT_SETTINGS, tools: [tool], rampAngleDeg: safeAngleDeg }, tool);
    expect(ok.pts.length).toBeGreaterThan(64);
  });

  it('keeps pocket roughing innerCornerRadius rings at cornerFeed factor 0.5', () => {
    const tool: Tool = { number: 1, diameter: 6 };
    const region = [rect(10, 10, 70, 50)];
    const op = pocketOperation(
      'Pocket 1',
      region,
      10,
      7,
      tool,
      { ...DEFAULT_SETTINGS, tools: [tool], feed: 1800, plungeFeed: 300, innerCornerRadius: 0.3, pocketWallAllowance: 0.5 },
      [rect(0, 0, 80, 60)]
    );
    const roughCornerFeeds = op.passes.filter(p => p.phase === 'rough').flatMap(p => p.feeds.filter((_, i) => p.roles?.[i] === 'corner'));
    expect(roughCornerFeeds.length).toBeGreaterThan(0);
    for (const feed of roughCornerFeeds) {
      expect(feed).toBe(900);
    }
  });
});
