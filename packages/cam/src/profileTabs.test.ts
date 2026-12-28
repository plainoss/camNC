import { describe, expect, it } from 'vitest';
import { rectangle } from '../test/machining-fixtures';
import { DepthMap, readGcode } from './analyze';
import { toGcode } from './gcode';
import { pathLength } from './geom';
import { checkGcodeSafety } from './safety';
import { certifyStockLinks } from './stockPlan';
import { DEFAULT_SETTINGS, DEFAULT_TABS, placeTabs, profileOperation, type PartCam } from './toolpaths';

const tool = { ...DEFAULT_SETTINGS.tools[0]!, diameter: 6 };
const settings = { ...DEFAULT_SETTINGS, tools: [tool], cornerFeed: false as const };
const program = (operation: ReturnType<typeof profileOperation>): PartCam => ({ stockTop: 12, warnings: [], operations: [operation] });

function rotateLoopToMidpoint(loop: { x: number; y: number }[], edgeIndex = 0) {
  const a = loop[edgeIndex]!;
  const b = loop[(edgeIndex + 1) % loop.length]!;
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  return [mid, ...loop.slice(edgeIndex + 1), ...loop.slice(0, edgeIndex + 1)];
}

describe('placeTabs collinear wrap-around and seam separation', () => {
  it.each([
    { w: 40, h: 30, tabs: DEFAULT_TABS, expectBottom: true },
    { w: 120, h: 80, tabs: DEFAULT_TABS, expectBottom: true },
    { w: 200, h: 100, tabs: { ...DEFAULT_TABS, spacing: 150, minCount: 4 }, expectBottom: true },
  ])('matches unrotated placeTabs on midpoint-rotated $w×$h rectangle', ({ w, h, tabs, expectBottom }) => {
    const unrotated = rectangle(0, 0, w, h);
    const rotated = rotateLoopToMidpoint(unrotated, 0);
    const expected = placeTabs(unrotated, tabs, tool);
    const actual = placeTabs(rotated, tabs, tool);
    expect(actual).toHaveLength(expected.length);
    for (let i = 0; i < expected.length; i++) {
      expect(actual[i]!.x).toBeCloseTo(expected[i]!.x, 6);
      expect(actual[i]!.y).toBeCloseTo(expected[i]!.y, 6);
    }
    if (expectBottom) expect(actual.some(c => Math.abs(c.y) < 1e-6)).toBe(true);
  });

  it.each([
    {
      label: '40x30 default tabs',
      shape: rectangle(10, 10, 50, 40),
      size: [60, 50] as [number, number],
      tabCheckY: 10 - 3,
      tabs: DEFAULT_TABS,
    },
    {
      label: '120x80 default tabs',
      shape: rectangle(10, 10, 130, 90),
      size: [140, 100] as [number, number],
      tabCheckY: 10 - 3,
      tabs: DEFAULT_TABS,
    },
    {
      label: '60x30 trapezoid single tab',
      shape: [
        { x: 10, y: 10 },
        { x: 70, y: 10 },
        { x: 62, y: 40 },
        { x: 18, y: 40 },
      ],
      size: [80, 50] as [number, number],
      tabCheckY: 10 - 3,
      tabs: { ...DEFAULT_TABS, spacing: 500, minCount: 1 },
    },
  ])('moves the entry seam off auto-placed tab+ramp zones for $label without mutating loopCache', ({ shape, size, tabCheckY, tabs }) => {
    const untabbedBefore = profileOperation('untabbed-before', shape, 12, tool, { ...settings, tabs: false });
    const defaultSeam = untabbedBefore.passes[0]!.pts[0]!;

    const tabbed = profileOperation('tabbed', shape, 12, tool, { ...settings, tabs });
    const roughPasses = tabbed.passes.filter(pass => pass.phase === 'rough');
    const finishPasses = tabbed.passes.filter(pass => pass.phase === 'finish');
    const entryStart = roughPasses[0]!.pts[0]!;

    // Entry seam moved off the bottom edge midpoint onto a clear straight edge.
    expect(Math.hypot(entryStart[0] - defaultSeam[0], entryStart[1] - defaultSeam[1])).toBeGreaterThan(5);
    expect(roughPasses[0]!.pts[0]![2]).toBe(12);
    for (let i = 1; i < roughPasses.length; i++) {
      expect(roughPasses[i]!.link).toBe('direct');
      expect(roughPasses[i]!.pts[0]).toEqual(roughPasses[i - 1]!.pts.at(-1));
    }

    // Finish seam also moved off the tab plateau.
    const finishStart = finishPasses[0]!.pts[0]!;
    expect(Math.hypot(finishStart[0] - entryStart[0], finishStart[1] - entryStart[1])).toBeLessThan(settings.leaveStock + 0.2);

    // Every tab plateau is intact at tabs.height in the final pass and G-code.
    const finalLap = tabbed.passes.at(-1)!;
    expect(finalLap.pts.some(p => Math.abs(p[2] - tabs.height) < 1e-6)).toBe(true);
    const certified = certifyStockLinks(program(tabbed), { plungeFeed: settings.plungeFeed, pathTolerance: 0.02 });
    expect(certified.retractedLinks).toBe(0);
    const gcode = toGcode(program(tabbed), { arcs: false });
    expect(checkGcodeSafety(gcode, { stockTop: 12, size, minZ: settings.finalZ, toolRadius: tool.diameter / 2 })).toEqual([]);

    // Confirm tab plateau height on the bottom edge (where the default seam used to collide).
    const cx = defaultSeam[0];
    const grid = new DepthMap(cx - 2, tabCheckY - 1, cx + 2, tabCheckY + 1, 0.1);
    grid.sweep(readGcode(gcode), tool.diameter / 2, 12);
    const ix = Math.round((cx - grid.x0) / grid.res);
    const iy = Math.round((tabCheckY - grid.y0) / grid.res);
    expect(grid.data[iy * grid.w + ix]).toBeGreaterThanOrEqual(tabs.height - 0.01);

    // Cached untabbed loops must remain completely unchanged.
    const untabbedAfter = profileOperation('untabbed-after', shape, 12, tool, { ...settings, tabs: false });
    expect(untabbedAfter.passes[0]!.pts[0]).toEqual(defaultSeam);
  });

  it('threads moved seam into finishAtRelease when outlineFinishAtRelease is enabled', () => {
    const shape = rectangle(10, 10, 130, 90);
    const op = profileOperation('skin-release', shape, 12, tool, {
      ...settings,
      outlineFloor: 1,
      outlineFinishAtRelease: true,
      tabs: { ...DEFAULT_TABS, height: 3 },
    });
    expect(op.finishAtRelease).toBeDefined();
    const roughStart = op.passes[0]!.pts[0]!;
    expect(Math.hypot(op.finishAtRelease!.approach[0] - roughStart[0], op.finishAtRelease!.approach[1] - roughStart[1])).toBeLessThan(1e-6);
    expect(
      Math.hypot(
        op.finishAtRelease!.loop[0]![0] - op.finishAtRelease!.approach[0],
        op.finishAtRelease!.loop[0]![1] - op.finishAtRelease!.approach[1]
      )
    ).toBeLessThan(settings.leaveStock + 0.2);
  });

  it('keeps seam unchanged when 200x60 already clears all auto-placed tabs', () => {
    const shape = rectangle(0, 0, 200, 60);
    const untabbed = profileOperation('untabbed', shape, 12, tool, { ...settings, tabs: false });
    const tabbed = profileOperation('tabbed', shape, 12, tool, {
      ...settings,
      tabs: { ...DEFAULT_TABS, spacing: 150, minCount: 4 },
    });
    expect(tabbed.passes[0]!.pts[0]).toEqual(untabbed.passes[0]!.pts[0]);
  });

  it('falls back to widest clear gap midpoint when corners and ramps leave no straight non-corner spot', () => {
    // 25x25 square -> 25mm straight edges with R=3 rounded corners (per ≈ 118.85mm). With minCount=4, all 4 edges get
    // a tab at midpoint (29.7mm apart). At rampAngleDeg=18, rampMargin ≈ 7.08, half+rampMargin ≈ 12.58 (total width 25.16 < 29.7),
    // while cornerClear ≈ 7.13 leaves no straight non-corner spot, falling back to a clear ~4.5mm corner gap.
    const shape = rectangle(10, 10, 35, 35);
    const untabbed = profileOperation('untabbed', shape, 12, tool, { ...settings, tabs: false });
    const tabbed = profileOperation('tight-square', shape, 12, tool, {
      ...settings,
      finalZ: -0.3,
      tabs: { height: 2, width: 5, spacing: 500, minCount: 4, rampAngleDeg: 18 },
    });
    const start = tabbed.passes[0]!.pts[0]!;
    expect(Math.hypot(start[0] - untabbed.passes[0]!.pts[0]![0], start[1] - untabbed.passes[0]!.pts[0]![1])).toBeGreaterThan(5);
    // Entry and finish-entry seams both start at the clear corner gap below tab height, and the finish lap reaches finalZ.
    const finishEntry = tabbed.passes.find(p => p.phase === 'finish')!;
    expect(finishEntry.pts[0]![2]).toBeLessThan(2);
    expect(Math.min(...tabbed.passes.at(-1)!.pts.map(p => p[2]))).toBeCloseTo(settings.finalZ, 5);
  });

  it('leaves tiny loops unchanged when tab+ramp zones cover the entire perimeter', () => {
    // 24x24 square -> offset 30x30 (per=120). With minCount=4 and shallow 8° ramp (rampMargin=16.4),
    // half + rampMargin = 21.9 > 15 -> tab intervals overlap around every corner, leaving no clear gap.
    const shape = rectangle(10, 10, 34, 34);
    const untabbed = profileOperation('untabbed', shape, 12, tool, { ...settings, tabs: false });
    const tabbed = profileOperation('tiny', shape, 12, tool, {
      ...settings,
      tabs: { height: 2, width: 5, spacing: 500, minCount: 4, rampAngleDeg: 8 },
    });
    expect(tabbed.passes[0]!.pts[0]).toEqual(untabbed.passes[0]!.pts[0]);
    expect(
      pathLength(
        tabbed.passes.at(-1)!.pts.map(p => ({ x: p[0], y: p[1] })),
        false
      )
    ).toBeGreaterThan(100);
  });
});
