import { describe, expect, it } from 'vitest';
import { readGcode } from './analyze';
import type { PartFeatures } from './features';
import { toGcode } from './gcode';
import { difference, type Vec3 } from './geom';
import { holdCheck, holdState } from './hold';
import { checkGcodeSafety } from './safety';
import { certifyStockLinks } from './stockPlan';
import { applyTabMotion, repeatTabIntervals } from './tabMotion';
import {
  camPart,
  DEFAULT_SETTINGS,
  DEFAULT_TAB_RAMP_ANGLE_DEG,
  DEFAULT_TABS,
  profileOperation,
  type PartCam,
  type Pass,
} from './toolpaths';
import { CamInputError } from './validation';

const rect = (x0: number, y0: number, x1: number, y1: number) => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

function board(): PartFeatures {
  const outline = rect(0, 0, 200, 100);
  const hole = Array.from({ length: 90 }, (_, i) => ({
    x: 150 + 5 * Math.cos((i / 90) * 2 * Math.PI),
    y: 50 + 5 * Math.sin((i / 90) * 2 * Math.PI),
  }));
  const pocket = rect(30, 40, 70, 60);
  return {
    thickness: 8,
    footprint: [outline, [...hole].reverse()],
    outlines: [outline],
    throughHoles: [hole],
    levels: [
      { z: 8, region: [outline], area: 20000 },
      { z: 4, region: [pocket], area: 800 },
    ],
    pockets: [{ floorZ: 4, region: [pocket], strictRegion: [pocket], above: difference([outline], [pocket]), area: 800 }],
    bottomFaces: [],
    slopedArea: 0,
  };
}

const path = (pts: Vec3[], feed = 1800, link: 'direct' | 'retract' = 'retract'): Pass => ({
  pts,
  feeds: pts.map(() => feed),
  link,
});

describe('tab borders', () => {
  const tabs = { ...DEFAULT_TABS, minCount: 3 };

  it('defaults to smooth 30° ramps into and out of each tab plateau with plunge feed on descent', () => {
    expect(DEFAULT_TAB_RAMP_ANGLE_DEG).toBe(30);
    const op = camPart(board(), { tabs }).operations.at(-1)!;
    const below = op.passes.filter(p => Math.min(...p.pts.map(q => q[2])) < tabs.height);
    expect(below.length).toBeGreaterThan(1);
    const maxSlope = Math.tan((DEFAULT_TAB_RAMP_ANGLE_DEG * Math.PI) / 180);
    let tabDescents = 0;
    let tabAscents = 0;
    for (const p of below) {
      expect(p.feeds).toHaveLength(p.pts.length);
      expect(p.roles).toHaveLength(p.pts.length);
      for (let i = 1; i < p.pts.length; i++) {
        const prev = p.pts[i - 1]!;
        const cur = p.pts[i]!;
        const sideways = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
        if (p.roles?.[i] === 'ramp') expect(p.feeds[i]).toBe(480);
        if (p.roles?.[i] === 'tab') {
          expect(sideways).toBeGreaterThan(1e-8);
          const slope = Math.abs(cur[2] - prev[2]) / sideways;
          expect(slope).toBeLessThanOrEqual(maxSlope + 1e-8);
          if (cur[2] < prev[2] - 1e-8) {
            expect(p.feeds[i]).toBeLessThanOrEqual(480);
            tabDescents++;
          } else {
            expect(p.feeds[i]).toBe(p.phase === 'finish' ? 900 : 1800);
            if (cur[2] > prev[2] + 1e-8) tabAscents++;
          }
        }
      }
    }
    expect(tabDescents).toBeGreaterThanOrEqual(3);
    expect(tabAscents).toBeGreaterThanOrEqual(3);
  });

  it('comes out in the G-code: smooth sloped tab ramps, F480 on descent, cutting feed on ascent/plateau, arcs fitted', () => {
    const gcode = toGcode(camPart(board(), { tabs }));
    const moves = readGcode(gcode);
    const down = moves.filter(m => !m.rapid && m.to[2] < m.from[2] - 1e-6 && m.from[2] <= tabs.height + 1e-6);
    expect(down.length).toBeGreaterThan(3);
    for (const m of down) {
      const xy = Math.hypot(m.to[0] - m.from[0], m.to[1] - m.from[1]);
      expect(xy).toBeGreaterThan(1e-6);
      expect((m.from[2] - m.to[2]) / xy).toBeLessThanOrEqual(Math.tan((30 * Math.PI) / 180) + 1e-3);
      expect(m.feed).toBeLessThanOrEqual(480);
    }
    expect(Math.max(...moves.filter(m => !m.rapid).map(m => m.feed))).toBe(1800);
    expect(gcode).toMatch(/^G[23] X/m);
    expect(checkGcodeSafety(gcode, { stockTop: 8, size: [200, 100], minZ: -0.3, toolRadius: 3.175 / 2 })).toEqual([]);
  });

  it('supports explicit rampAngleDeg: 90 vertical step fallback', () => {
    const verticalTabs = { ...tabs, rampAngleDeg: 90 };
    const op = camPart(board(), { tabs: verticalTabs }).operations.at(-1)!;
    const below = op.passes.filter(p => Math.min(...p.pts.map(q => q[2])) < tabs.height);
    let steps = 0;
    for (const p of below) {
      for (let i = 1; i < p.pts.length; i++) {
        const prev = p.pts[i - 1]!;
        const cur = p.pts[i]!;
        if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) < 1e-9 && cur[2] < prev[2]) {
          expect(p.feeds[i]).toBe(480);
          steps++;
        }
      }
    }
    expect(steps).toBeGreaterThanOrEqual(3 * below.filter(p => !p.roles?.includes('ramp')).length);
    const gcode = toGcode(camPart(board(), { tabs: verticalTabs }));
    expect(gcode).toMatch(/^G[23] X/m);
    expect(checkGcodeSafety(gcode, { stockTop: 8, size: [200, 100], minZ: -0.3, toolRadius: 3.175 / 2 })).toEqual([]);
  });
});

describe('ramped tab motion unit & integration invariants', () => {
  it('preserves roles[0] as link on direct passes even when a tab ramp crosses s=0', () => {
    const direct = applyTabMotion(
      path(
        [
          [0, 0, -0.3],
          [30, 0, -0.3],
        ],
        1800,
        'direct'
      ),
      [[2, 6]],
      2,
      480,
      { rampAngleDeg: 30 }
    );
    expect(direct.pts[0]![2]).toBeGreaterThan(-0.3);
    expect(direct.roles[0]).toBe('link');
  });

  it('clamps adjacent close tabs at a valley midpoint without eroding either plateau', () => {
    const tabbed = applyTabMotion(
      path([
        [0, 0, -0.3],
        [40, 0, -0.3],
      ]),
      [
        [10, 14],
        [17, 21],
      ],
      2,
      480,
      { rampAngleDeg: 30 }
    );
    const valley = tabbed.pts.find(p => Math.abs(p[0] - 15.5) < 1e-6);
    expect(valley).toBeDefined();
    expect(valley![2]).toBeCloseTo(2 - 1.5 * Math.tan((30 * Math.PI) / 180), 6);
    expect(valley![2]).toBeGreaterThan(1e-3);
    for (const x of [10, 12, 14, 17, 19, 21]) {
      const idx = tabbed.pts.findIndex((p, i) => p[0] >= x - 1e-8 && (i === 0 || tabbed.pts[i - 1]![0] <= x + 1e-8));
      expect(tabbed.pts[idx]![2]).toBeCloseTo(2, 6);
    }
    for (let i = 1; i < tabbed.pts.length; i++) {
      expect(Math.hypot(tabbed.pts[i]![0] - tabbed.pts[i - 1]![0], tabbed.pts[i]![1] - tabbed.pts[i - 1]![1])).toBeGreaterThan(1e-8);
    }
  });

  it('keeps close tabs separate in holdState while including ramp shoulders and valleys in bridges', () => {
    const tabbed = applyTabMotion(
      path([
        [20, 20, -0.3],
        [100, 20, -0.3],
        [100, 60, -0.3],
        [20, 60, -0.3],
        [20, 20, -0.3],
      ]),
      [
        [25, 30],
        [33, 38],
      ],
      2,
      480,
      { rampAngleDeg: 30 }
    );
    const cam: PartCam = {
      stockTop: 8,
      warnings: [],
      operations: [
        {
          name: 'Outline 1',
          kind: 'profile',
          feature: 'outline',
          tool: DEFAULT_SETTINGS.tools[0]!,
          passes: [tabbed],
        },
      ],
    };
    const state = holdState(cam, { w: 140, h: 100 });
    expect(state.parts).toHaveLength(1);
    expect(state.parts[0]!.tabs).toHaveLength(2);
    expect(state.parts[0]!.tabs[0]!.at.x).toBeCloseTo(47.5, 4);
    expect(state.parts[0]!.tabs[1]!.at.x).toBeCloseTo(55.5, 4);
    const checks = holdCheck(cam, { w: 140, h: 100 });
    expect(checks[0]!.ok).toBe(true);
  });

  it('keeps seam-crossing ramped tabs continuous across depth laps and passes certifyStockLinks', () => {
    const tool = DEFAULT_SETTINGS.tools[0]!;
    const shape = rect(20, 20, 70, 50);
    const untabbed = profileOperation('outline', shape, 8, tool, { ...DEFAULT_SETTINGS, maxStepdown: 2 });
    const seam = untabbed.passes
      .filter(p => p.phase === 'rough')
      .at(-1)!
      .pts.at(-1)!;
    const op = profileOperation('outline', shape, 8, tool, {
      ...DEFAULT_SETTINGS,
      maxStepdown: 2,
      tabs: { height: 2, width: 5, minCount: 1, spacing: 200, centers: [{ x: seam[0], y: seam[1] }] },
    });
    for (let i = 1; i < op.passes.length; i++) {
      if (op.passes[i]!.link === 'direct') expect(op.passes[i]!.pts[0]).toEqual(op.passes[i - 1]!.pts.at(-1));
    }
    const certified = certifyStockLinks({ stockTop: 8, warnings: [], operations: [op] }, { plungeFeed: 480, pathTolerance: 0.02 });
    expect(certified.retractedLinks).toBe(0);
    const gcode = toGcode({ stockTop: 8, warnings: [], operations: [op] });
    expect(checkGcodeSafety(gcode, { stockTop: 8, size: [100, 80], minZ: -0.3, toolRadius: tool.diameter / 2 })).toEqual([]);
  });

  it('preserves helical/XY arcs on curved contours with ramped tabs', () => {
    const circle = Array.from({ length: 72 }, (_, i) => ({
      x: 50 + 30 * Math.cos((i / 72) * 2 * Math.PI),
      y: 50 + 30 * Math.sin((i / 72) * 2 * Math.PI),
    }));
    const op = profileOperation('disc', circle, 8, DEFAULT_SETTINGS.tools[0]!, {
      ...DEFAULT_SETTINGS,
      tabs: { height: 2, width: 5, minCount: 3, spacing: 60 },
    });
    const gcode = toGcode({ stockTop: 8, warnings: [], operations: [op] });
    expect(gcode).toMatch(/^G[23] X/m);
    expect(checkGcodeSafety(gcode, { stockTop: 8, size: [100, 100], minZ: -0.3, toolRadius: 3.175 / 2 })).toEqual([]);
  });

  it('splits a descending entry ramp cleanly when it crosses a tab plateau', () => {
    const tabbed = applyTabMotion(
      path([
        [0, 0, 4],
        [40, 0, 0],
      ]),
      [[10, 30]],
      2,
      480,
      { rampAngleDeg: 30 }
    );
    const crossing = tabbed.pts.find(p => Math.abs(p[0] - 20) < 1e-6 && Math.abs(p[2] - 2) < 1e-6);
    expect(crossing).toBeDefined();
    expect(tabbed.pts.find(p => Math.abs(p[0] - 10) < 1e-6)![2]).toBeCloseTo(3, 6);
    expect(tabbed.pts.find(p => Math.abs(p[0] - 30) < 1e-6)![2]).toBeCloseTo(2, 6);
  });

  it('rejects invalid tabs.rampAngleDeg values', () => {
    for (const rampAngleDeg of [0, -10, 91, NaN, Infinity]) {
      expect(() =>
        camPart(board(), {
          tabs: { ...DEFAULT_TABS, rampAngleDeg },
        })
      ).toThrow(CamInputError);
    }
  });

  it('expands repeatTabIntervals only when margin > 0', () => {
    expect(repeatTabIntervals([[18, 20]], 20, 40)).toEqual([
      [-2, 0],
      [18, 20],
      [38, 40],
    ]);
    expect(repeatTabIntervals([[18, 20]], 20, 40, 3)).toEqual([
      [-2, 0],
      [18, 20],
      [38, 40],
    ]);
    expect(repeatTabIntervals([[15, 17]], 20, 40, 0)).toEqual([
      [15, 17],
      [35, 37],
    ]);
    expect(repeatTabIntervals([[15, 17]], 20, 40, 4)).toEqual([
      [-5, -3],
      [15, 17],
      [35, 37],
    ]);
  });

  it('reaches floorZ before turning a 90° corner while keeping 30° ramps on roomy straight edges', () => {
    const tool = DEFAULT_SETTINGS.tools[0]!;
    const shape = rect(0, 0, 80, 40);
    // Center at x=6 is 6 mm from the x=0 corner: half = 4.0875 mm leaves ~1.91 mm < 3.98 mm on the left side,
    // while center at x=40 has > 30 mm clearance on both sides for full 30° ramps.
    const op = profileOperation('corner-clamped', shape, 8, tool, {
      ...DEFAULT_SETTINGS,
      leaveStock: 0,
      maxStepdown: 4,
      tabs: {
        height: 2,
        width: 5,
        minCount: 2,
        spacing: 500,
        centers: [
          { x: 6, y: 0 },
          { x: 40, y: 40 },
        ],
      },
    });
    const final = op.passes.at(-1)!;
    const cornerPts = final.pts.filter(p => p[0] < 0 && p[1] < 0);
    expect(cornerPts.length).toBeGreaterThan(0);
    for (const p of cornerPts) expect(p[2]).toBeCloseTo(-0.3, 6);
    for (let i = 1; i < final.pts.length; i++) {
      const a = final.pts[i - 1]!,
        b = final.pts[i]!;
      expect(Math.hypot(b[0] - a[0], b[1] - a[1])).toBeGreaterThan(1e-8);
      if (b[2] < a[2] - 1e-8) expect(final.feeds[i]).toBeLessThanOrEqual(DEFAULT_SETTINGS.plungeFeed);
    }
    const topTabDown = final.pts.flatMap((b, i) => {
      if (!i || final.roles?.[i] !== 'tab') return [];
      const a = final.pts[i - 1]!;
      return b[2] < a[2] - 1e-8 && Math.abs(a[1] - (40 + tool.diameter / 2)) < 0.1 ? [[a, b] as const] : [];
    });
    expect(topTabDown.length).toBeGreaterThan(0);
    for (const [a, b] of topTabDown) {
      const slope = (a[2] - b[2]) / Math.hypot(b[0] - a[0], b[1] - a[1]);
      expect(slope).toBeCloseTo(Math.tan((30 * Math.PI) / 180), 6);
    }
  });

  it('supports TabInterval zero-ramp vertical side when corner distance is <= 0.05 mm', () => {
    const tabbed = applyTabMotion(
      path([
        [0, 0, -0.3],
        [30, 0, -0.3],
      ]),
      [{ start: 10, end: 14, leftRamp: 0, rightRamp: 3 }],
      2,
      480,
      { rampAngleDeg: 30 }
    );
    expect(tabbed.pts.map(p => p.map(v => +v.toFixed(9)))).toEqual([
      [0, 0, -0.3],
      [10, 0, -0.3],
      [10, 0, 2],
      [14, 0, 2],
      [17, 0, -0.3],
      [30, 0, -0.3],
    ]);
    expect(tabbed.feeds[4]).toBe(480);
  });
});
