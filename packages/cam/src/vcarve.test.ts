import { areaD, pointInPolygonD, PointInPolygonResult } from 'clipper2-ts';
import { describe, expect, it } from 'vitest';
import { camBoard, splitByBit, type BoardSpec } from './board';
import { distPointSeg, type PathsD } from './geom';
import { toGcode } from './gcode';
import { planBoard } from './plan';
import { checkGcodeSafety } from './safety';
import { toolIdentityKey } from './toolIdentity';
import type { Tool } from './toolpaths';
import { CamInputError } from './validation';
import { carvingOperations, carvingWork, vConeDepth, vSlope, type BoardCarving } from './vcarve';

const V90: Tool = { number: 3, diameter: 6, name: '90° V-bit', shape: 'v', angle: 90 };
const V60: Tool = { number: 4, diameter: 8, name: '60° V-bit', shape: 'v', angle: 60 };
const FLAT: Tool = { number: 1, diameter: 3.175, name: 'flat end mill 1/8"' };

const rect = (x0: number, y0: number, x1: number, y1: number) => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

/** A bar `w` wide and 60 long, at (20, 20) on the board. */
const bar = (w: number): PathsD => [rect(20, 20, 80, 20 + w)];

/** Distance from a point to the artwork's outline. */
function toOutline(region: PathsD, x: number, y: number): number {
  let d = Infinity;
  for (const loop of region)
    loop.forEach((a, i) => {
      const b = loop[(i + 1) % loop.length]!;
      d = Math.min(d, distPointSeg(x, y, a.x, a.y, b.x, b.y));
    });
  return d;
}

const carving = (region: PathsD, more: Partial<BoardCarving> = {}): BoardCarving => ({
  id: 'c1',
  name: 'Sign',
  region,
  tool: V90,
  maxDepth: 6,
  ...more,
});

describe('V-bits', () => {
  it('cut a stroke thinner than two ring steps along its centre line, as deep as it is wide', () => {
    // 0.3 mm wide: it closes up before the first ring, 0.2 mm in.
    const operations = carvingOperations(carving(bar(0.3)), 18);
    const points = operations.flatMap(op => op.passes.flatMap(pass => pass.pts));
    expect(points.length).toBeGreaterThan(0);
    // On the centre line, 0.15 mm in from each side, and a 90° bit there is 0.15 mm deep.
    for (const [x, y, z] of points) {
      expect(toOutline(bar(0.3), x, y)).toBeGreaterThan(0.13);
      expect(18 - z).toBeLessThanOrEqual(0.15 + 1e-6);
    }
    expect(Math.min(...points.map(p => p[2]))).toBeCloseTo(18 - 0.15, 1);
  });

  it('leave the hole of a thin island alone when the island sits in another outline’s hole', () => {
    // A ring with a 0.3 mm square inside its hole, and a 0.2 mm square hole in that.
    const square = (cx: number, cy: number, half: number) => rect(cx - half, cy - half, cx + half, cy + half);
    const region: PathsD = [
      square(50, 50, 20),
      [...square(50, 50, 10)].reverse(),
      square(50, 50, 0.15),
      [...square(50, 50, 0.1)].reverse(),
    ];
    const points = carvingOperations(carving(region), 18).flatMap(op => op.passes.flatMap(pass => pass.pts));
    // Nothing inside the small hole.
    expect(points.filter(([x, y]) => Math.abs(x - 50) < 0.1 && Math.abs(y - 50) < 0.1)).toEqual([]);
  });

  it('cut deeper by 1 / tan(half the angle) per mm wider, down to the top of the cone', () => {
    expect(vSlope(V90)).toBeCloseTo(1);
    expect(vSlope(V60)).toBeCloseTo(Math.sqrt(3));
    expect(vConeDepth(V90)).toBeCloseTo(3);
    expect(vConeDepth(V60)).toBeCloseTo(4 * Math.sqrt(3));
    expect(vConeDepth({ ...V90, tipDiameter: 0.2 })).toBeCloseTo(2.9);
  });

  it('are another tool than a flat bit of the same diameter, and flat bits keep their saved identity', () => {
    const flat6: Tool = { number: 3, diameter: 6 };
    expect(toolIdentityKey(flat6)).toBe(JSON.stringify([null, 3, 6, null, null, null]));
    expect(toolIdentityKey(V90)).not.toBe(toolIdentityKey(flat6));
    expect(toolIdentityKey(V90)).not.toBe(toolIdentityKey({ ...V90, angle: 60 }));
  });

  it("name their taper (half the angle) in the program's tool table", () => {
    const gcode = toGcode({ stockTop: 18, operations: carvingOperations(carving(bar(4)), 18), warnings: [] });
    expect(gcode.split('\n').find(line => line.includes('T3 D='))).toMatch(/T3 D=6 CR=0 TAPER=45deg - ZMIN=\S+ - 90° V-bit/);
  });

  it('need an angle', () => {
    expect(() => carvingOperations(carving(bar(4), { tool: { ...V90, angle: undefined } }), 18)).toThrow(CamInputError);
    expect(() => carvingOperations(carving(bar(4), { tool: FLAT }), 18)).toThrow(/V-bit/);
    expect(() => carvingOperations(carving(bar(4), { maxDepth: 18 }), 18)).toThrow(/less than the board/);
  });
});

describe('carvingOperations', () => {
  it('cuts a stroke to half its width deep with a 90° bit, never past the outline', () => {
    const region = bar(4);
    const ops = carvingOperations(carving(region), 18);
    expect(ops.map(o => o.kind)).toEqual(['vcarve']);
    const pts = ops[0]!.passes.flatMap(p => p.pts);
    expect(Math.min(...pts.map(q => q[2]))).toBeCloseTo(18 - 2, 1);
    for (const [x, y, z] of pts) {
      // The cone is (18 - z) wide each side at the surface: it reaches the outline and no further.
      expect(toOutline(region, x, y) + 1e-3).toBeGreaterThanOrEqual((18 - z) / vSlope(V90));
      expect(z).toBeLessThan(18);
    }
    expect(ops[0]!.warnings).toBeUndefined();
  });

  it('cuts a straight wall with its deepest ring alone, deep grooves in steps', () => {
    const passes = carvingOperations(carving(bar(6), { tool: V60, maxDepth: 6 }), 18)[0]!.passes;
    // The bar's centre line, 3 × √3 = 5.2 deep, in four steps no deeper than 1.5 mm.
    const depths = new Set(passes.flatMap(p => p.pts.map(q => +(18 - q[2]).toFixed(1))));
    for (const step of [1.3, 2.6, 3.9, 5.2]) expect(depths).toContain(step);
    expect(Math.max(...depths)).toBe(5.2);
    // Shallower rings only where the bar's ends round off: the whole job is a few times the centre line's length.
    const length = passes.reduce(
      (s, p) => s + p.pts.slice(1).reduce((t, q, i) => t + Math.hypot(q[0] - p.pts[i]![0], q[1] - p.pts[i]![1]), 0),
      0
    );
    expect(length).toBeLessThan(5 * 2 * 60);
    // Joined up: the bit lifts out only a few times.
    expect(passes.length).toBeLessThan(6);
  });

  it('leaves the hole of an "o" uncut', () => {
    const ring: PathsD = [rect(20, 20, 40, 40), rect(24, 24, 36, 36).reverse()];
    const [op] = carvingOperations(carving(ring), 18);
    for (const [x, y] of op!.passes.flatMap(p => p.pts)) expect(x > 24 && x < 36 && y > 24 && y < 36).toBe(false);
    // The stroke is 4 wide along the sides; the corners, where the widest circle touches the hole's corner, go deepest.
    const corner = (20 + 24 * Math.SQRT2) / (1 + Math.SQRT2) - 20;
    expect(Math.min(...op!.passes.flatMap(p => p.pts.map(q => q[2])))).toBeCloseTo(18 - corner, 1);
  });

  it('gives wider strokes a flat bottom at the depth limit, cleared first by the flat bit', () => {
    const ops = carvingOperations(carving(bar(12), { maxDepth: 2, clearTool: FLAT }), 18);
    expect(ops.map(o => [o.kind, o.tool.name])).toEqual([
      ['pocket', FLAT.name],
      ['vcarve', V90.name],
    ]);
    const [clear, v] = ops;
    expect(Math.min(...clear!.passes.flatMap(p => p.pts.map(q => q[2])))).toBeCloseTo(16);
    expect(Math.min(...v!.passes.flatMap(p => p.pts.map(q => q[2])))).toBeCloseTo(16);
    expect(v!.warnings?.[0]).toMatch(/flat bottom at 2\.0 mm/);
    // The flat bit stays inside the flat bottom (2 in from the outline, at 2 deep with a 90° bit).
    for (const [x, y] of clear!.passes.flatMap(p => p.pts))
      expect(toOutline(bar(12), x, y)).toBeGreaterThanOrEqual(2 + FLAT.diameter / 2 - 0.01);
  });

  it('stops at the top of the cone when the depth limit is deeper than the bit can cut', () => {
    const [v] = carvingOperations(carving(bar(12)), 18);
    expect(Math.min(...v!.passes.flatMap(p => p.pts.map(q => q[2])))).toBeCloseTo(15);
    expect(v!.warnings?.[0]).toMatch(/cone is only 3\.0 mm deep/);
  });

  it('clears a flat bottom with the V-bit alone when there is no flat bit', () => {
    const ops = carvingOperations(carving(bar(12), { maxDepth: 2 }), 18);
    expect(ops.map(o => o.kind)).toEqual(['vcarve']);
    const floor = ops[0]!.passes.flatMap(p => p.pts.filter(q => q[2] === 16));
    const length = floor.slice(1).reduce((s, q, i) => s + Math.hypot(q[0] - floor[i]![0], q[1] - floor[i]![1]), 0);
    // Rings right across the 8 mm flat bottom, a tenth of a mm apart, joined at the floor without lifting.
    expect(length).toBeGreaterThan(40 * 2 * 52);
    // Without lifting between the rings at the floor.
    expect(ops[0]!.passes.length).toBeLessThanOrEqual(4);
  });

  it('uses the V-bit where the flat bottom is too narrow for the flat bit', () => {
    const ops = carvingOperations(carving(bar(6), { maxDepth: 2, clearTool: { ...FLAT, diameter: 6 } }), 18);
    expect(ops.map(o => o.kind)).toEqual(['vcarve']);
  });
});

/** Deepest the passes cut at (x, y), with the V-bit's cone; ramps between depths followed in 0.02 mm steps. */
function cutDepth(passes: { pts: number[][] }[], x: number, y: number, top: number, slope: number): number {
  let best = 0;
  for (const { pts } of passes)
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i]!,
        b = pts[Math.min(i + 1, pts.length - 1)]!;
      if (a[2] === b[2]) {
        best = Math.max(best, top - a[2]! - distPointSeg(x, y, a[0]!, a[1]!, b[0]!, b[1]!) * slope);
        continue;
      }
      const n = Math.max(1, Math.ceil(Math.hypot(b[0]! - a[0]!, b[1]! - a[1]!) / 0.02));
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        const d =
          top - (a[2]! + (b[2]! - a[2]!) * t) - Math.hypot(x - a[0]! - (b[0]! - a[0]!) * t, y - a[1]! - (b[1]! - a[1]!) * t) * slope;
        if (d > best) best = d;
      }
    }
  return best;
}

describe('the carved surface', () => {
  const L: PathsD = [
    [
      { x: 0, y: 0 },
      { x: 14, y: 0 },
      { x: 14, y: 4 },
      { x: 5, y: 4 },
      { x: 5, y: 20 },
      { x: 0, y: 20 },
    ],
  ];
  const O: PathsD = [rect(0, 0, 16, 16), rect(4, 4, 12, 12).reverse()];
  for (const [name, region] of [
    ['an L with strokes 4 and 5 wide', L],
    ['an O', O],
  ] as const)
    it(`is cut to depth everywhere in ${name}, never past it`, () => {
      const [op] = carvingOperations(carving(region), 18);
      let worst = 0;
      for (let x = 0.1; x < 16; x += 0.25)
        for (let y = 0.1; y < 20; y += 0.25) {
          const target = Math.min(3, toOutline(region, x, y) * vSlope(V90));
          const cut = cutDepth(op!.passes, x, y, 18, vSlope(V90));
          if (toOutline(region, x, y) < 0.05) continue;
          // Points outside the artwork are not cut at all.
          const isInside = name === 'an O' ? !(x > 4 && x < 12 && y > 4 && y < 12) && x < 16 && y < 16 : x < 5 || y < 4;
          if (!isInside || (name !== 'an O' && x > 14) || (name === 'an O' && y > 16)) {
            expect(cut).toBeLessThan(0.02);
            continue;
          }
          expect(cut).toBeLessThan(target + 0.02);
          worst = Math.max(worst, target - cut);
        }
      // Ridges where the strokes narrow: no higher than a ring step.
      expect(worst).toBeLessThan(0.25);
    });
});

describe('carvings on a board', () => {
  const board = (carvings: BoardCarving[]): BoardSpec => ({
    id: 'b',
    name: 'A',
    w: 100,
    h: 60,
    thickness: 18,
    holdDown: 'none',
    taped: true,
    parts: [],
    carvings,
  });

  it('make one program per bit: the flat bit, then the V-bit', () => {
    const cam = camBoard(board([carving(bar(12), { maxDepth: 2, clearTool: FLAT })]), {});
    const programs = splitByBit(cam);
    expect(programs.map(p => p.operations[0]!.tool.name)).toEqual([FLAT.name, V90.name]);
    expect(cam.warnings[0]).toMatch(/^Sign: Strokes wider/);
  });

  it('plan without parts, safely, and say what each step cuts', () => {
    const plan = planBoard(
      {
        id: 'b',
        name: 'A',
        w: 100,
        h: 60,
        thickness: 18,
        stockTop: 18,
        holdDown: 'none',
        taped: true,
        tabs: { width: 6, height: 3, minCount: 2 },
        parts: [],
        carvings: [carving(bar(12), { maxDepth: 2, clearTool: FLAT })],
      },
      {},
      {
        part: () => {
          throw new Error('no parts');
        },
        underside: () => {
          throw new Error('no parts');
        },
      }
    );
    expect(plan.safety).toEqual([]);
    expect(plan.programs.map(p => p.tool)).toEqual([FLAT.number, V90.number]);
    expect(plan.ops.map(o => o.kind)).toEqual(['pocket', 'vcarve']);
    expect(plan.ops.find(o => o.kind === 'vcarve')?.tool).toMatchObject({ shape: 'v', angle: 90 });
    expect(plan.timeMin).toBeGreaterThan(0);
  });
});

describe('carvingWork', () => {
  // A 90° bit to 2 mm deep: 11 wall rings out to 2 mm, then floor rings 0.1 mm apart out to where the artwork closes up.
  const floorRings = (region: PathsD) => {
    const points = region.reduce((sum, loop) => sum + loop.length, 0);
    return (carvingWork(carving(region, { maxDepth: 2 })) - 1) / (0.07 * points) - 11;
  };
  it('counts the floor rings out to where the widest stroke closes up, found by searching outward from the walls', () => {
    expect(floorRings(bar(1))).toBe(0);
    // A 10 mm bar closes up 5 mm in: 30 floor rings, found to within four of them.
    expect(floorRings(bar(10))).toBeGreaterThanOrEqual(26);
    expect(floorRings(bar(10))).toBeLessThanOrEqual(31);
    // A 40 mm wide panel closes up 20 mm in, as far as half the artwork's size: 180 rings.
    expect(floorRings([rect(0, 0, 60, 40)])).toBeGreaterThanOrEqual(176);
    expect(floorRings([rect(0, 0, 60, 40)])).toBeLessThanOrEqual(181);
  });
});

function inNonzeroRegion(region: PathsD, x: number, y: number): boolean {
  let winding = 0;
  const pt = { x, y };
  for (const loop of region) {
    const res = pointInPolygonD(pt, loop);
    if (res === PointInPolygonResult.IsOn) return true;
    if (res === PointInPolygonResult.IsInside) winding += areaD(loop) > 0 ? 1 : -1;
  }
  return winding !== 0;
}

describe('vcarve Wave 2 regression invariants', () => {
  it('handles negative coordinates, multi-depth island closures, and nested O-in-hole + H-in-O islands', () => {
    // Disjoint bars closing at r = 0.15, 0.35, 0.7 plus a nested outer ring -> O -> H in negative coordinates.
    const thinBar = rect(-120, -80, -102, -79.7);
    const medBar = rect(-120, -76, -102, -75.3);
    const wideBar = rect(-120, -72, -102, -70.6);
    const outerRing: PathsD = [rect(-95, -80, -25, -10), rect(-89, -74, -31, -16).reverse()];
    const nestedO: PathsD = [rect(-85, -70, -35, -20), rect(-82.5, -67.5, -37.5, -22.5).reverse()];
    const nestedH: PathsD[number] = [
      { x: -78, y: -62 },
      { x: -76.2, y: -62 },
      { x: -76.2, y: -45.9 },
      { x: -43.8, y: -45.9 },
      { x: -43.8, y: -62 },
      { x: -42, y: -62 },
      { x: -42, y: -28 },
      { x: -43.8, y: -28 },
      { x: -43.8, y: -44.1 },
      { x: -76.2, y: -44.1 },
      { x: -76.2, y: -28 },
      { x: -78, y: -28 },
    ];
    const region: PathsD = [thinBar, medBar, wideBar, ...outerRing, ...nestedO, nestedH];
    const ops = carvingOperations(carving(region, { maxDepth: 6 }), 18);
    expect(ops.length).toBe(1);
    const pts = ops[0]!.passes.flatMap(p => p.pts);
    expect(pts.length).toBeGreaterThan(20);
    const slope = vSlope(V90);
    const depths = new Set<number>();
    for (const [x, y, z] of pts) {
      expect(inNonzeroRegion(region, x, y)).toBe(true);
      const coneRadius = (18 - z) / slope;
      if (x < -100) expect(toOutline(region, x, y)).toBeGreaterThanOrEqual(coneRadius - 1e-3);
      // Round-arc approximation around inner corners uses arcTol = 0.005 mm plus 1e-4 mm Clipper grid rounding.
      expect(toOutline(region, x, y)).toBeGreaterThanOrEqual(coneRadius - 1e-2);
      depths.add(+(18 - z).toFixed(2));
    }
    // Thin bar (~0.15), med bar (~0.35), wide bar (~0.70), H (~0.90), O (~1.25), outer ring (3.0)
    expect(depths.size).toBeGreaterThanOrEqual(5);
    expect(Math.min(...pts.map(p => p[2]))).toBeCloseTo(15, 1);
    expect(Math.max(...pts.map(p => p[2]))).toBeGreaterThanOrEqual(18 - 0.16);
  });

  it('chains > 10 consecutive narrowing stretches in joined() with proper feed transitions and cut depth', () => {
    // Tapered wedge with a semicircular base of radius 2.6 mm tapering down to 0.15 mm over 24 mm:
    // consecutive wall rings clip near the apex ~1.96 mm apart (< kMaxJoin = 3 mm) across 12 depths.
    const wedge: PathsD[number] = [];
    const baseR = 2.6;
    for (let i = 0; i <= 16; i++) {
      const a = Math.PI / 2 + (Math.PI * i) / 16;
      wedge.push({ x: baseR * Math.cos(a), y: baseR * Math.sin(a) });
    }
    wedge.push({ x: 24, y: -0.15 }, { x: 24, y: 0.15 });
    const region: PathsD = [wedge];
    const feed = 1200;
    const plungeFeed = 300;
    // Use stepdown: 3 so each stretch is a single-step pass and every mid-pass plunge/join is from joined().
    const ops = carvingOperations(carving(region, { maxDepth: 6, tool: { ...V90, stepdown: 3 } }), 18, { feed, plungeFeed });
    expect(ops.length).toBe(1);
    const passes = ops[0]!.passes;
    const maxDistinctZInOnePass = Math.max(...passes.map(p => new Set(p.pts.map(q => +q[2].toFixed(3))).size));
    expect(maxDistinctZInOnePass).toBeGreaterThan(10);
    const slope = vSlope(V90);
    for (const pass of passes) {
      expect(pass.pts.length).toBe(pass.feeds.length);
      expect(pass.feeds[0]).toBe(plungeFeed);
      for (let i = 1; i < pass.feeds.length; i++) {
        expect(pass.feeds[i]).toBe(feed);
      }
      for (const [x, y, z] of pass.pts) {
        expect(inNonzeroRegion(region, x, y)).toBe(true);
        expect(toOutline(region, x, y)).toBeGreaterThanOrEqual((18 - z) / slope - 1e-2);
      }
    }
  });

  it('completes cleanly and emits safe G-code on an owl-scale ~100-loop ~5000-pt pattern', () => {
    const circle = (cx: number, cy: number, r: number, n: number, ccw: boolean) => {
      const loop = Array.from({ length: n }, (_, i) => {
        const a = ((ccw ? i : n - 1 - i) * 2 * Math.PI) / n;
        return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
      });
      return loop;
    };
    const region: PathsD = [];
    // 50 rings (100 loops, 50 vertices each = 5000 pts) on a 200 x 200 board.
    for (let row = 0; row < 5; row++) {
      for (let col = 0; col < 10; col++) {
        const cx = 14 + col * 18;
        const cy = 22 + row * 38;
        region.push(circle(cx, cy, 7.5, 50, true), circle(cx, cy, 5.0, 50, false));
      }
    }
    const ops = carvingOperations(carving(region, { maxDepth: 2 }), 18);
    expect(ops.length).toBe(1);
    expect(ops[0]!.passes.length).toBeGreaterThan(0);
    expect(ops[0]!.passes.length).toBeLessThanOrEqual(600);
    const gcode = toGcode({ stockTop: 18, operations: ops, warnings: [] });
    expect(checkGcodeSafety(gcode, { stockTop: 18, size: [200, 200], minZ: 18 - 2, toolRadius: V90.diameter / 2 })).toEqual([]);
  });
});

describe('vcarve Wave 7 Milestone 1 regressions', () => {
  it('preserves <= 1e-2 mm gouge bound and G-code safety under re-anchoring on a 12,000-pt multi-island region', () => {
    // High-vertex serrated rosette (> 12,000 pts) with narrow fingers that prune below 55% points and split into islands.
    const rosette = (cx: number, cy: number, rBase: number, amp: number, lobes: number, n: number) =>
      Array.from({ length: n }, (_, i) => {
        const a = (2 * Math.PI * i) / n;
        const r = rBase + amp * Math.cos(lobes * a);
        return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
      });
    const hole = (cx: number, cy: number, r: number, n: number) =>
      Array.from({ length: n }, (_, i) => {
        const a = ((n - 1 - i) * 2 * Math.PI) / n;
        return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
      });
    // 8000-pt main rosette + 2 x 2000-pt satellite rosettes + 400-pt inner hole = 12,400 pts.
    const region: PathsD = [
      rosette(80, 80, 26, 2.2, 64, 8000),
      hole(80, 80, 12, 400),
      rosette(30, 30, 9, 1.4, 24, 2000),
      rosette(130, 130, 9, 1.4, 24, 2000),
    ];
    const seen: number[] = [];
    const job = carving(region, { maxDepth: 3 });
    const ops = carvingOperations(job, 18, {}, f => {
      expect(f).toBeGreaterThanOrEqual(seen.at(-1) ?? 0);
      expect(f).toBeLessThanOrEqual(1);
      seen.push(f);
    });
    expect(seen.at(-1)).toBe(1);
    expect(ops).toEqual(carvingOperations(job, 18));
    expect(ops.length).toBe(1);
    const slope = vSlope(V90);
    // Index region edges in a 1 mm grid so exact distance checks over > 12,000 pts stay sub-second.
    const edgeGrid = new Map<string, [number, number, number, number][]>();
    for (const loop of region) {
      for (let i = 0; i < loop.length; i++) {
        const a = loop[i]!,
          b = loop[(i + 1) % loop.length]!;
        const x0 = Math.floor(Math.min(a.x, b.x)),
          x1 = Math.floor(Math.max(a.x, b.x));
        const y0 = Math.floor(Math.min(a.y, b.y)),
          y1 = Math.floor(Math.max(a.y, b.y));
        for (let cx = x0; cx <= x1; cx++)
          for (let cy = y0; cy <= y1; cy++) {
            const k = `${cx},${cy}`;
            const list = edgeGrid.get(k);
            if (list) list.push([a.x, a.y, b.x, b.y]);
            else edgeGrid.set(k, [[a.x, a.y, b.x, b.y]]);
          }
      }
    }
    const toOutlineFast = (x: number, y: number, rBound: number) => {
      let best = Infinity;
      const cx0 = Math.floor(x - rBound),
        cx1 = Math.floor(x + rBound);
      const cy0 = Math.floor(y - rBound),
        cy1 = Math.floor(y + rBound);
      for (let cx = cx0; cx <= cx1; cx++)
        for (let cy = cy0; cy <= cy1; cy++)
          for (const [ax, ay, bx, by] of edgeGrid.get(`${cx},${cy}`) ?? []) best = Math.min(best, distPointSeg(x, y, ax, ay, bx, by));
      return best;
    };
    let maxGouge = 0;
    for (const pass of ops[0]!.passes) {
      expect(pass.pts.length).toBe(pass.feeds.length);
      for (const [x, y, z] of pass.pts) {
        const coneR = (18 - z) / slope;
        const dist = toOutlineFast(x, y, coneR + 0.5);
        maxGouge = Math.max(maxGouge, coneR - dist);
        expect(dist).toBeGreaterThanOrEqual(coneR - 1e-2);
      }
    }
    expect(maxGouge).toBeLessThanOrEqual(1e-2);
    const gcode = toGcode({ stockTop: 18, operations: ops, warnings: [] });
    expect(checkGcodeSafety(gcode, { stockTop: 18, size: [160, 160], minZ: 18 - 3, toolRadius: V90.diameter / 2 })).toEqual([]);
  });

  it('produces accurate flat-from-flat floor rings with and without clearTool', () => {
    const region: PathsD = [rect(10, 10, 50, 32), rect(22, 16, 30, 24).reverse(), rect(60, 10, 95, 28), rect(10, 42, 40, 45)];
    for (const clearTool of [undefined, FLAT]) {
      const ops = carvingOperations(carving(region, { maxDepth: 1.5, clearTool }), 18);
      const vOp = ops.find(op => op.kind === 'vcarve')!;
      expect(vOp).toBeDefined();
      const slope = vSlope(V90);
      for (const pass of vOp.passes) {
        for (const [x, y, z] of pass.pts) {
          expect(inNonzeroRegion(region, x, y)).toBe(true);
          expect(toOutline(region, x, y)).toBeGreaterThanOrEqual((18 - z) / slope - 1e-2);
        }
      }
      if (!clearTool) {
        // Verify V-bit floor rings reach across the wide bar interiors to within a ring step of maxDepth.
        expect(cutDepth(vOp.passes, 40, 21, 18, slope)).toBeGreaterThanOrEqual(1.39);
        expect(cutDepth(vOp.passes, 77, 19, 18, slope)).toBeGreaterThanOrEqual(1.39);
      } else {
        // With clearTool, the flat pocket clears the wide interiors and the V-bit cuts corner cleanup passes at floorZ.
        const pocket = ops.find(op => op.kind === 'pocket')!;
        expect(pocket).toBeDefined();
        const distToPocket = (px: number, py: number) =>
          Math.min(
            ...pocket.passes.flatMap(p => p.pts.slice(1).map((q, i) => distPointSeg(px, py, p.pts[i]![0], p.pts[i]![1], q[0], q[1])))
          );
        expect(distToPocket(40, 21)).toBeLessThanOrEqual(FLAT.diameter / 2 + 0.05);
        expect(distToPocket(77, 19)).toBeLessThanOrEqual(FLAT.diameter / 2 + 0.05);
        expect(vOp.passes.some(p => p.pts.some(q => q[2] === 18 - 1.5))).toBe(true);
      }
      for (const op of ops) {
        const gcode = toGcode({ stockTop: 18, operations: [op], warnings: [] });
        expect(checkGcodeSafety(gcode, { stockTop: 18, size: [110, 60], minZ: 18 - 1.5, toolRadius: op.tool.diameter / 2 })).toEqual([]);
      }
    }
  });

  it('reduces retracts via join-aware ordering and handles Map-fallback large boards', () => {
    // Closely spaced parallel bars connected by a wide spine so neighboring wall stretches can join inside the spine,
    // plus a distant island forcing > 262,144 cells in outlineDistance (packed Map fallback).
    const spine: PathsD[number] = [
      { x: 10, y: 10 },
      { x: 50, y: 10 },
      { x: 50, y: 14 },
      { x: 40, y: 14 },
      { x: 40, y: 30 },
      { x: 37, y: 30 },
      { x: 37, y: 14 },
      { x: 34, y: 14 },
      { x: 34, y: 30 },
      { x: 31, y: 30 },
      { x: 31, y: 14 },
      { x: 28, y: 14 },
      { x: 28, y: 30 },
      { x: 25, y: 30 },
      { x: 25, y: 14 },
      { x: 10, y: 14 },
    ];
    const region: PathsD = [spine, rect(580, 580, 594, 594)];
    const feed = 1000;
    const plungeFeed = 250;
    const ops = carvingOperations(carving(region, { maxDepth: 2, tool: { ...V90, stepdown: 2 } }), 18, { feed, plungeFeed });
    expect(ops.length).toBe(1);
    const passes = ops[0]!.passes;
    // Many individual wall stretches exist, but join-aware ordering chains nearby stretches into far fewer passes.
    const totalPts = passes.reduce((s, p) => s + p.pts.length, 0);
    expect(totalPts).toBeGreaterThan(80);
    expect(passes.length).toBeLessThan(totalPts / 3);
    const slope = vSlope(V90);
    for (const pass of passes) {
      expect(pass.link).toBe('retract');
      expect(pass.feeds[0]).toBe(plungeFeed);
      expect(pass.feeds.slice(1).every(f => f === feed)).toBe(true);
      for (const [x, y, z] of pass.pts) {
        expect(inNonzeroRegion(region, x, y)).toBe(true);
        expect(toOutline(region, x, y)).toBeGreaterThanOrEqual((18 - z) / slope - 1e-2);
      }
    }
    const gcode = toGcode({ stockTop: 18, operations: ops, warnings: [] });
    expect(checkGcodeSafety(gcode, { stockTop: 18, size: [610, 610], minZ: 18 - 2, toolRadius: V90.diameter / 2 })).toEqual([]);
  });

  it('rotates closed flat-floor loops to the nearest vertex and joins them without unnecessary retracts', () => {
    // Wide plate with a narrow tip on the right so wall passes finish near the right end, far from loop vertex 0.
    const plateWithTip: PathsD = [
      [
        { x: 10, y: 10 },
        { x: 70, y: 10 },
        { x: 86, y: 17 },
        { x: 70, y: 24 },
        { x: 10, y: 24 },
      ],
    ];
    const feed = 1100;
    const plungeFeed = 280;
    const ops = carvingOperations(carving(plateWithTip, { maxDepth: 1 }), 18, { feed, plungeFeed });
    expect(ops.length).toBe(1);
    const passes = ops[0]!.passes;
    const floorPts = passes.flatMap(p => p.pts.filter(q => q[2] === 17));
    expect(floorPts.length).toBeGreaterThan(100);
    // Floor rings (~59 closed loops) rotate to nearest vertex and join into <= 2 passes instead of ~59 retracts.
    const floorPasses = passes.filter(p => p.pts.some(q => q[2] === 17));
    expect(floorPasses.length).toBeLessThanOrEqual(2);
    expect(passes.length).toBeLessThanOrEqual(5);
    for (const pass of passes) {
      expect(pass.link).toBe('retract');
      expect(pass.feeds[0]).toBe(plungeFeed);
      expect(pass.feeds.slice(1).every(f => f === feed)).toBe(true);
    }
    const gcode = toGcode({ stockTop: 18, operations: ops, warnings: [] });
    expect(checkGcodeSafety(gcode, { stockTop: 18, size: [100, 40], minZ: 18 - 1, toolRadius: V90.diameter / 2 })).toEqual([]);
  });
});

describe('vcarve Wave 19 Milestone 1 regressions', () => {
  it.each([
    { label: 'V90 maxDepth=3', tool: V90, maxDepth: 3, region: bar(12), size: [100, 40] as [number, number], expectedDepths: [1.5, 3] },
    {
      label: 'V60 maxDepth=4.5',
      tool: V60,
      maxDepth: 4.5,
      region: [rect(10, 10, 60, 32)],
      size: [80, 50] as [number, number],
      expectedDepths: [1.5, 3, 4.5],
    },
  ])(
    'steps down flat-bottom clearing without clearTool in bounded axial steps ($label)',
    ({ tool, maxDepth, region, size, expectedDepths }) => {
      const feed = 1200;
      const plungeFeed = 300;
      const ops = carvingOperations(carving(region, { tool, maxDepth }), 18, { feed, plungeFeed });
      expect(ops.map(o => o.kind)).toEqual(['vcarve']);
      const passes = ops[0]!.passes;
      const slope = vSlope(tool);
      const rCap = maxDepth / slope;
      const floorPasses = passes.filter(p => p.pts.some(([x, y]) => toOutline(region, x, y) > rCap + 0.01));
      // Alternating inward/outward flat rings across layers join at gap=0 without redundant retracts.
      expect(floorPasses.length).toBeLessThanOrEqual(2);
      expect(passes.length).toBeLessThanOrEqual(6);

      const floorDepths = new Set<number>();
      let maxGouge = 0;
      let downwardFloorJoins = 0;

      for (const pass of passes) {
        expect(pass.pts.length).toBe(pass.feeds.length);
        expect(pass.feeds[0]).toBe(plungeFeed);
        for (let i = 0; i < pass.pts.length; i++) {
          const [x, y, z] = pass.pts[i]!;
          expect(inNonzeroRegion(region, x, y)).toBe(true);
          const dist = toOutline(region, x, y);
          const coneR = (18 - z) / slope;
          maxGouge = Math.max(maxGouge, coneR - dist);
          if (dist > rCap + 0.01) floorDepths.add(+(18 - z).toFixed(3));
          if (i > 0) {
            const dzDown = pass.pts[i - 1]![2] - z;
            if (dzDown > 1e-6) {
              expect(dzDown).toBeLessThanOrEqual(1.5 + 1e-6);
              if (dist > rCap + 0.01) {
                expect(pass.feeds[i]).toBe(plungeFeed);
                downwardFloorJoins++;
              }
            } else if (Math.abs(dzDown) <= 1e-6) {
              expect(pass.feeds[i]).toBe(feed);
            }
          }
        }
      }

      for (const d of expectedDepths) expect(floorDepths).toContain(d);
      expect(downwardFloorJoins).toBeGreaterThanOrEqual(expectedDepths.length - 1);
      expect(maxGouge).toBeLessThanOrEqual(0.01);
      const gcode = toGcode({ stockTop: 18, operations: ops, warnings: [] });
      expect(checkGcodeSafety(gcode, { stockTop: 18, size, minZ: 18 - maxDepth, toolRadius: tool.diameter / 2 })).toEqual([]);
    }
  );

  it('steps down corner cleanup (left) with clearTool at plungeFeed on downward links (V60 maxDepth=4.5, FLAT)', () => {
    const region: PathsD = [rect(10, 10, 50, 32)];
    const feed = 1200;
    const plungeFeed = 300;
    const ops = carvingOperations(carving(region, { tool: V60, maxDepth: 4.5, clearTool: FLAT }), 18, { feed, plungeFeed });
    expect(ops.map(o => o.kind)).toEqual(['pocket', 'vcarve']);
    const vOp = ops[1]!;
    expect(vOp.passes.length).toBeGreaterThan(0);
    expect(vOp.passes.length).toBeLessThanOrEqual(320);

    const slope = vSlope(V60);
    const rCap = 4.5 / slope;
    const cornerDepths = new Set<number>();
    let maxGouge = 0;

    for (const pass of vOp.passes) {
      expect(pass.pts.length).toBe(pass.feeds.length);
      expect(pass.feeds[0]).toBe(plungeFeed);
      for (let i = 0; i < pass.pts.length; i++) {
        const [x, y, z] = pass.pts[i]!;
        expect(inNonzeroRegion(region, x, y)).toBe(true);
        const dist = toOutline(region, x, y);
        const coneR = (18 - z) / slope;
        maxGouge = Math.max(maxGouge, coneR - dist);
        if (dist > rCap + 0.01) cornerDepths.add(+(18 - z).toFixed(3));
        if (i > 0) {
          const dzDown = pass.pts[i - 1]![2] - z;
          if (dzDown > 1e-6) {
            expect(dzDown).toBeLessThanOrEqual(1.5 + 1e-6);
            if (dist > rCap + 0.01) expect(pass.feeds[i]).toBe(plungeFeed);
          }
        }
      }
    }

    for (const d of [1.5, 3, 4.5]) expect(cornerDepths).toContain(d);
    expect(maxGouge).toBeLessThanOrEqual(0.01);
    for (const op of ops) {
      const gcode = toGcode({ stockTop: 18, operations: [op], warnings: [] });
      expect(checkGcodeSafety(gcode, { stockTop: 18, size: [70, 50], minZ: 18 - 4.5, toolRadius: op.tool.diameter / 2 })).toEqual([]);
    }
  });

  it('keeps single-layer parity for maxDepth <= stepdown and equal axial steps for non-multiple maxDepth', () => {
    const region: PathsD = [rect(10, 10, 50, 32)];
    for (const clearTool of [undefined, FLAT]) {
      const single = carvingOperations(carving(region, { tool: V90, maxDepth: 1.5, clearTool }), 18);
      const vOp = single.find(o => o.kind === 'vcarve')!;
      const floorZs = new Set(
        vOp.passes.flatMap(p => p.pts.filter(([x, y]) => toOutline(region, x, y) > 1.51).map(([, , z]) => +z.toFixed(4)))
      );
      expect([...floorZs]).toEqual([16.5]);
      if (!clearTool) expect(vOp.passes.length).toBeLessThanOrEqual(4);
      for (const op of single) {
        const gcode = toGcode({ stockTop: 18, operations: [op], warnings: [] });
        expect(checkGcodeSafety(gcode, { stockTop: 18, size: [70, 50], minZ: 16.5, toolRadius: op.tool.diameter / 2 })).toEqual([]);
      }
    }

    // Non-multiple depth: 4 mm with default 1.5 mm stepdown -> 3 equal steps of 4/3 mm, ending at exact floorZ = 14.
    const seen: number[] = [];
    const job = carving(region, { tool: V60, maxDepth: 4 });
    const multi = carvingOperations(job, 18, {}, f => {
      expect(f).toBeGreaterThanOrEqual(seen.at(-1) ?? 0);
      expect(f).toBeLessThanOrEqual(1);
      seen.push(f);
    });
    expect(seen.at(-1)).toBe(1);
    expect(multi).toEqual(carvingOperations(job, 18));
    const rCap = 4 / vSlope(V60);
    const floorDepths = [
      ...new Set(
        multi[0]!.passes.flatMap(p =>
          p.pts.filter(([x, y]) => toOutline(region, x, y) > rCap + 0.01).map(([, , z]) => +(18 - z).toFixed(4))
        )
      ),
    ].sort((a, b) => a - b);
    expect(floorDepths).toEqual([+(4 / 3).toFixed(4), +(8 / 3).toFixed(4), 4]);
    const gcode = toGcode({ stockTop: 18, operations: multi, warnings: [] });
    expect(checkGcodeSafety(gcode, { stockTop: 18, size: [70, 50], minZ: 14, toolRadius: V60.diameter / 2 })).toEqual([]);
  });

  it('prunes closing narrow multi-islands around 2 * step - 1e-3 without losing center-line depth or exceeding 0.01 mm gouge', () => {
    // Dense 600-pt circle triggers re-anchoring alongside thin islands bracketing 2 * kVCarveStep = 0.40 mm after first step.
    const denseDisk = Array.from({ length: 600 }, (_, i) => {
      const a = (2 * Math.PI * i) / 600;
      return { x: 40 + 4 * Math.cos(a), y: 40 + 4 * Math.sin(a) };
    });
    // Widths 0.78 mm (after first step 0.2 -> 0.38 mm < 0.399 mm) and 0.82 mm (0.42 mm > 0.399 mm).
    const barClose = rect(10, 10, 30, 10.78);
    const barSurvive = rect(10, 14, 30, 14.82);
    const region: PathsD = [denseDisk, barClose, barSurvive];
    const ops = carvingOperations(carving(region, { maxDepth: 4 }), 18);
    expect(ops).toHaveLength(1);
    const slope = vSlope(V90);
    const pts = ops[0]!.passes.flatMap(p => p.pts);
    for (const [x, y, z] of pts) {
      expect(inNonzeroRegion(region, x, y)).toBe(true);
      expect(toOutline(region, x, y)).toBeGreaterThanOrEqual((18 - z) / slope - 1e-2);
    }
    // barClose reaches ~0.39 mm deep (center-line), barSurvive reaches ~0.41 mm deep (center-line).
    const closeMinZ = Math.min(...pts.filter(([, y]) => y >= 10 && y <= 11).map(([, , z]) => z));
    const surviveMinZ = Math.min(...pts.filter(([, y]) => y >= 14 && y <= 15).map(([, , z]) => z));
    expect(18 - closeMinZ).toBeCloseTo(0.39, 1);
    expect(18 - surviveMinZ).toBeCloseTo(0.41, 1);
    const gcode = toGcode({ stockTop: 18, operations: ops, warnings: [] });
    expect(checkGcodeSafety(gcode, { stockTop: 18, size: [60, 60], minZ: 14, toolRadius: V90.diameter / 2 })).toEqual([]);
  });
});
