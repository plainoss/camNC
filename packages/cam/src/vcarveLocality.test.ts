import { areaD, pointInPolygonD, PointInPolygonResult } from 'clipper2-ts';
import { describe, expect, it } from 'vitest';
import { readGcode } from './analyze';
import { toGcode } from './gcode';
import { distPointSeg, type PathD, type PathsD } from './geom';
import { checkGcodeSafety } from './safety';
import { estimateProgramTime, LOWRIDER_V4_REFERENCE_PROFILE } from './timing';
import type { Tool } from './toolpaths';
import { carvingOperations, vSlope, type BoardCarving } from './vcarve';
import { linePass, makePass, nearestBidirectional, nearestFirst, pushOrJoinPass } from './vcarveGeometry';

const V90: Tool = { number: 3, diameter: 6, name: '90° V-bit', shape: 'v', angle: 90, stepdown: 1.5 };
const FLAT: Tool = { number: 1, diameter: 3.175, name: 'flat end mill 1/8"' };

const rect = (x0: number, y0: number, x1: number, y1: number): PathD => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

function toOutline(region: PathsD, x: number, y: number): number {
  let d = Infinity;
  for (const loop of region)
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!;
      const b = loop[(i + 1) % loop.length]!;
      d = Math.min(d, distPointSeg(x, y, a.x, a.y, b.x, b.y));
    }
  return d;
}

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

function measureVcarve(carving: BoardCarving, stockTop = 18) {
  const ops = carvingOperations(carving, stockTop, { feed: 1200, plungeFeed: 400 });
  const vOp = ops.find(o => o.kind === 'vcarve')!;
  const gcode = toGcode({ stockTop, operations: [vOp], warnings: [] });
  const moves = readGcode(gcode);
  let rapidXY = 0;
  let retracts = 0;
  for (const m of moves) {
    if (!m.rapid) continue;
    rapidXY += Math.hypot(m.to[0] - m.from[0], m.to[1] - m.from[1]);
    if (m.to[2] > m.from[2] + 1e-6) retracts++;
  }
  const estTime = estimateProgramTime(gcode, LOWRIDER_V4_REFERENCE_PROFILE).estimatedAutomaticSeconds;
  return { ops, vOp, gcode, rapidXY, retracts, estTime };
}

describe('vcarve spatial locality ordering', () => {
  // 12 wide bars (160 mm wide x 3.2..8.0 mm, maxDepth 2, V90, stepdown 1.5, feed 1200, plungeFeed 400).
  // Pre-M1 baselines on this input:
  //   clearTool=FLAT: rapidXY = 4208.8 mm, retracts = 174
  //   clearTool=none: rapidXY = 3087.0 mm, retracts = 189
  const barWidths = Array.from({ length: 12 }, (_, i) => 3.2 + (i * (8.0 - 3.2)) / 11);
  const barsRegion: PathsD = barWidths.map((w, i) => rect(10, 10 + i * 16, 170, 10 + i * 16 + w));

  it('cuts retracts and rapidXY by >= 30% on the 12-bar benchmark with clearTool and zero gouges', () => {
    const { ops, vOp, gcode, rapidXY, retracts, estTime } = measureVcarve({
      id: 'bench-clear',
      name: 'BenchClear',
      region: barsRegion,
      tool: V90,
      maxDepth: 2,
      clearTool: FLAT,
    });
    expect(ops.map(o => o.kind)).toEqual(['pocket', 'vcarve']);
    expect(retracts).toBeLessThanOrEqual(174 * 0.7);
    expect(rapidXY).toBeLessThanOrEqual(4208.8 * 0.7);
    expect(estTime).toBeLessThan(2664.2);

    const slope = vSlope(V90);
    for (const pass of vOp.passes) {
      expect(pass.feeds[0]).toBe(400);
      for (let i = 0; i < pass.pts.length; i++) {
        const [x, y, z] = pass.pts[i]!;
        expect(inNonzeroRegion(barsRegion, x, y)).toBe(true);
        const dist = toOutline(barsRegion, x, y);
        expect(dist).toBeGreaterThanOrEqual((18 - z) / slope - 1e-2);
        if (i > 0 && pass.pts[i - 1]![2] - z > 1e-6 && dist > 2.01) expect(pass.feeds[i]).toBe(400);
      }
    }
    expect(checkGcodeSafety(gcode, { stockTop: 18, size: [190, 210], minZ: 16, toolRadius: V90.diameter / 2 })).toEqual([]);
  });

  it('cuts retracts and rapidXY by >= 30% without clearTool and completes each island floor locally', () => {
    const { ops, vOp, gcode, rapidXY, retracts, estTime } = measureVcarve({
      id: 'bench-noclear',
      name: 'BenchNoClear',
      region: barsRegion,
      tool: V90,
      maxDepth: 2,
    });
    expect(ops.map(o => o.kind)).toEqual(['vcarve']);
    expect(retracts).toBeLessThanOrEqual(189 * 0.7);
    expect(rapidXY).toBeLessThanOrEqual(3087.0 * 0.7);
    expect(estTime).toBeLessThan(3803.6);

    // Every floor island completes both floorSteps (z=17 and z=16) contiguously without cross-bar revisiting.
    const floorOrder = vOp.passes
      .map(p => p.pts.find(([x, y]) => toOutline(barsRegion, x, y) > 2.01))
      .filter((pt): pt is NonNullable<typeof pt> => pt !== undefined)
      .map(pt => Math.floor((pt[1] - 10) / 16));
    expect(floorOrder.length).toBeGreaterThanOrEqual(9);
    const seen = new Set<number>();
    let prev = -1;
    for (const idx of floorOrder) {
      if (idx !== prev) {
        expect(seen.has(idx)).toBe(false);
        seen.add(idx);
        prev = idx;
      }
    }

    const slope = vSlope(V90);
    for (const pass of vOp.passes) {
      expect(pass.feeds[0]).toBe(400);
      for (const [x, y, z] of pass.pts) {
        expect(inNonzeroRegion(barsRegion, x, y)).toBe(true);
        expect(toOutline(barsRegion, x, y)).toBeGreaterThanOrEqual((18 - z) / slope - 1e-2);
      }
    }
    expect(checkGcodeSafety(gcode, { stockTop: 18, size: [190, 210], minZ: 16, toolRadius: V90.diameter / 2 })).toEqual([]);
  });

  it('reverses closer open stretches before linePass so feeds[0] stays plungeFeed while keeping nearestFirst forward', () => {
    const stretches: PathsD = [
      [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
      ],
      [
        { x: 0, y: 1 },
        { x: 10, y: 1 },
      ],
    ];
    const ordered = nearestBidirectional(stretches, { x: 0, y: 0 });
    expect(ordered[0]).toEqual([
      { x: 0, y: 0 },
      { x: 10, y: 0 },
    ]);
    // Second stretch end (10, 1) is closer to (10, 0) than start (0, 1), so it reverses cleanly.
    expect(ordered[1]).toEqual([
      { x: 10, y: 1 },
      { x: 0, y: 1 },
    ]);

    const passes: ReturnType<typeof linePass>[] = [];
    for (const path of ordered) pushOrJoinPass(passes, linePass(path, 16.5, 1200, 400), () => true, 1200, 400);
    expect(passes).toHaveLength(1);
    expect(passes[0]!.pts).toEqual([
      [0, 0, 16.5],
      [10, 0, 16.5],
      [10, 1, 16.5],
      [0, 1, 16.5],
    ]);
    expect(passes[0]!.feeds).toEqual([400, 1200, 1200, 1200]);

    // Standalone reversed pass preserves feeds[0] === plungeFeed.
    const standalone = linePass(ordered[1]!, 16.5, 1200, 400);
    expect(standalone.feeds).toEqual([400, 1200]);

    // nearestFirst on finished wall passes must never reverse cut direction.
    const wallA = makePass(
      [
        [0, 0, 17],
        [10, 0, 17],
      ],
      1200,
      400
    );
    const wallB = makePass(
      [
        [0, 1, 17],
        [10, 1, 17],
      ],
      1200,
      400
    );
    expect(nearestFirst([wallA, wallB], { x: 0, y: 0 }).map(p => p.pts[0])).toEqual([
      [0, 0, 17],
      [0, 1, 17],
    ]);
  });
});
