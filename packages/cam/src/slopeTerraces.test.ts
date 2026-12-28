import { describe, expect, it } from 'vitest';
import { areaD } from 'clipper2-ts';
import { extractFeatures } from './features';
import { cleanRegion, cross, difference, polyArea, sub, union, unionMany, type Mesh, type PathD, type PathsD, type Vec3 } from './geom';
import { camBoard, splitByBit } from './board';
import { toGcode } from './gcode';
import { checkGcodeSafety } from './safety';
import { kTerraceStep, slopeTerraces } from './slopeTerraces';
import { terraceOperations } from './terraceOperations';
import { camPart, DEFAULT_SETTINGS } from './toolpaths';
import type { Tool } from './toolpathTypes';

/**
 * A board's end profile (x across, z up) pushed out 80 mm along y, as a part lies when it is milled: 120 × 16 with
 * two grooves in its top, each with one wall sloping down to a 10 mm deep floor and one straight wall.
 */
const kProfile: [number, number][] = [
  [0, 0],
  [120, 0],
  [120, 16],
  [110, 16],
  [100, 6],
  [70, 6],
  [70, 16],
  [59, 16],
  [51, 6],
  [21, 6],
  [21, 16],
  [0, 16],
];
const kLength = 80;

/** The top of the part at `x`, where it slopes or not. */
function surface(x: number): number {
  const pts = kProfile.slice(2);
  let z = -Infinity;
  for (let i = 0; i + 1 < pts.length; i++) {
    const [[x0, z0], [x1, z1]] = [pts[i]!, pts[i + 1]!];
    const [lo, hi] = [Math.min(x0, x1), Math.max(x0, x1)];
    if (x < lo || x > hi) continue;
    z = Math.max(z, x0 === x1 ? Math.max(z0, z1) : z0 + ((x - x0) / (x1 - x0)) * (z1 - z0));
  }
  return z;
}

/** The profile's walls as a mesh, each facing out; the end caps face along y and don't matter to the features. */
function extruded(profile: [number, number][], length: number): Mesh {
  const positions: number[] = [];
  const indices: number[] = [];
  profile.forEach(([ax, az], i) => {
    const [bx, bz] = profile[(i + 1) % profile.length]!;
    const quad: Vec3[] = [
      [ax, 0, az],
      [bx, 0, bz],
      [bx, length, bz],
      [ax, length, az],
    ];
    // Counter-clockwise in x/z: the outside is to the right of each edge.
    const out: Vec3 = [bz - az, 0, -(bx - ax)];
    const n = cross(sub(quad[1]!, quad[0]!), sub(quad[2]!, quad[0]!));
    const order = n[0] * out[0] + n[2] * out[2] > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2];
    const base = positions.length / 3;
    positions.push(...quad.flat());
    indices.push(...order.map(k => base + k));
  });
  return { positions: Float64Array.from(positions), indices: Uint32Array.from(indices), faceRanges: [] };
}

describe('sloped faces', () => {
  const features = extractFeatures(extruded(kProfile, kLength), 16);

  it('steps down each sloped wall from the top to its floor, half a millimetre at a time', () => {
    expect(features.pockets.map(pocket => pocket.floorZ)).toEqual([6]);
    const heights = (features.terraces ?? []).map(terrace => terrace.z);
    expect(heights.length).toBeGreaterThan(15);
    expect(heights).toEqual([...heights].sort((a, b) => b - a));
    expect(heights[0]).toBeGreaterThan(15.4);
    expect(heights.at(-1)).toBeLessThan(6.6);
    for (let i = 1; i < heights.length; i++) expect(heights[i - 1]! - heights[i]!).toBeLessThanOrEqual(0.5 + 1e-6);
  });

  it('cuts the grooves along their slopes, not as pockets with straight walls', () => {
    const cam = camPart(features, {});
    expect(cam.warnings.filter(w => w.includes('sloped'))).toEqual([]);
    const r = cam.operations.find(op => op.feature === 'pocket')!.tool.diameter / 2;
    // Where the bit's flat end has been at each x across the part, sampled along every move inside the part.
    const step = 0.1;
    const lowest = new Map<number, number>();
    for (const op of cam.operations.filter(o => o.feature === 'pocket'))
      for (const pass of op.passes)
        pass.pts.forEach((b, i) => {
          const a = pass.pts[i - 1] ?? b;
          const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.2));
          for (let k = 0; k <= n; k++) {
            const [x, y, z] = [0, 1, 2].map(j => a[j]! + ((b[j]! - a[j]!) * k) / n);
            if (y! < 1 || y! > kLength - 1) continue;
            for (let cx = Math.ceil((x! - r) / step) * step; cx <= x! + r; cx += step) {
              const key = Math.round(cx / step);
              lowest.set(key, Math.min(lowest.get(key) ?? Infinity, z!));
            }
          }
        });
    let left = 0;
    for (const [key, z] of lowest) {
      const x = key * step;
      if (x < 1 || x > 119) continue;
      // Never below the part's top, and nowhere more than a step above it.
      // At a straight wall the bit's edge just touches it: the floor's height counts there.
      expect(z, `x=${x.toFixed(1)}`).toBeGreaterThanOrEqual(Math.min(surface(x - 0.05), surface(x + 0.05)) - 0.02);
      left = Math.max(left, z - surface(x));
    }
    // Both sloped walls: the bit went down on them all the way from the top to the floor.
    for (const x of [101, 105, 109, 52, 55, 58]) expect(lowest.get(Math.round(x / step)), `x=${x}`).toBeLessThan(surface(x) + 0.01 + 0.5);
    expect(left).toBeLessThan(0.6);
  });

  it('starts a step cut with a smaller bit at the stock top: it runs before the bigger bit has cut the steps above it', () => {
    // A 45° V 6 deep in a 60 × 16 profile: its bottom steps are too narrow for the 6 mm bit.
    const v = extractFeatures(
      extruded(
        [
          [0, 0],
          [60, 0],
          [60, 16],
          [36, 16],
          [30, 10],
          [24, 16],
          [0, 16],
        ],
        kLength
      ),
      16
    );
    const cam = camPart(v, {
      tools: [
        { number: 1, diameter: 6, name: '6 mm' },
        { number: 2, diameter: 3.175, name: '3.175 mm' },
      ],
    });
    const steps = cam.operations.filter(op => op.name.startsWith('Slope'));
    expect(new Set(steps.map(op => op.tool.diameter))).toEqual(new Set([6, 3.175]));
    const highest = (op: (typeof steps)[number]) => Math.max(...op.passes.flatMap(pass => pass.pts.map(p => p[2])));
    const lowest = (op: (typeof steps)[number]) => Math.min(...op.passes.flatMap(pass => pass.pts.map(p => p[2])));
    // The smaller bit's steps run first. Its first step goes down from the stock top in several passes, not one step
    // below the bigger bit's last step, which hasn't been cut yet.
    expect(steps[0]!.tool.diameter).toBe(3.175);
    expect(highest(steps[0]!) - lowest(steps[0]!)).toBeGreaterThan(0.5 + 1e-6);
    // Afterwards each step takes off one step under the one before it with the same bit.
    for (const op of steps.slice(1)) expect(highest(op) - lowest(op), op.name).toBeLessThan(0.5 + 1e-6);
    expect(cam.warnings.filter(w => w.includes('slope'))).toEqual([]);
  });
});

describe('sloped faces finished with a ball end', () => {
  const features = extractFeatures(extruded(kProfile, kLength), 16);
  const ball: Tool = { number: 21, diameter: 6, shape: 'ball', name: '6 mm ball end' };
  const cam = camPart(features, { roundBall: ball });
  const finish = cam.operations.filter(op => op.surfaceFinish);
  const r = ball.diameter / 2;

  /** The ball's centre at every 0.1 mm along every move, across the part (x) and up (z), away from the ends. */
  const centres = finish.flatMap(op =>
    op.passes.flatMap(pass =>
      pass.pts.flatMap((b, i) => {
        const a = pass.pts[i - 1] ?? b;
        const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 0.1));
        return Array.from({ length: n + 1 }, (_, k) => [0, 1, 2].map(j => a[j]! + ((b[j]! - a[j]!) * k) / n)).filter(
          ([, y]) => y! > r && y! < kLength - r
        );
      })
    )
  );

  /** How far a point (x, z) is from the part's profile, across and up. */
  function toProfile(x: number, z: number): number {
    let best = Infinity;
    kProfile.forEach(([ax, az], i) => {
      const [bx, bz] = kProfile[(i + 1) % kProfile.length]!;
      const [dx, dz] = [bx - ax, bz - az];
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz)));
      best = Math.min(best, Math.hypot(ax + t * dx - x, az + t * dz - z));
    });
    return best;
  }

  it('runs once, after the flat bits have cut the steps and before the outline', () => {
    expect(finish).toHaveLength(1);
    const at = cam.operations.indexOf(finish[0]!);
    const steps = cam.operations.filter(op => op.name.startsWith('Slope ') && !op.surfaceFinish);
    expect(steps.length).toBeGreaterThan(15);
    for (const op of steps) expect(cam.operations.indexOf(op)).toBeLessThan(at);
    for (const op of cam.operations.filter(o => o.feature === 'outline')) expect(cam.operations.indexOf(op)).toBeGreaterThan(at);
  });

  it('never cuts into the part', () => {
    expect(centres.length).toBeGreaterThan(1000);
    for (const [x, , z] of centres) expect(toProfile(x!, z! + r), `x=${x!.toFixed(2)} z=${z!.toFixed(3)}`).toBeGreaterThan(r - 0.01);
  });

  it('stays off the stock past the part ends, which the steps cleared only a bit radius and a millimetre out', () => {
    const steps = cam.operations.filter(op => op.title?.startsWith('Sloped faces, step'));
    const cleared = Math.min(...steps.map(op => op.tool.diameter / 2)) + 1;
    const ys = finish.flatMap(op => op.passes.flatMap(pass => pass.pts.map(p => p[1])));
    expect(Math.min(...ys) - r).toBeGreaterThanOrEqual(-cleared);
    expect(Math.max(...ys) + r).toBeLessThanOrEqual(kLength + cleared);
  });

  it('leaves the sloped walls smooth, not in stairs', () => {
    // The lowest the ball's surface reaches at each x on the slopes, away from their top and foot.
    for (const [from, to] of [
      [101, 109],
      [52, 58],
    ] as const)
      for (let x = from; x <= to; x += 0.1) {
        let reached = Infinity;
        for (const [cx, , cz] of centres)
          if (Math.abs(cx! - x) < r) reached = Math.min(reached, cz! + r - Math.sqrt(r * r - (cx! - x) ** 2));
        expect(reached - surface(x), `x=${x.toFixed(1)}`).toBeLessThan(0.05);
      }
  });

  it('on a board, comes after every step and before the outlines, and makes G-code', () => {
    const flat: Tool = { number: 1, diameter: 6, name: '6 mm' };
    const small: Tool = { number: 2, diameter: 3.175, name: '3.175 mm' };
    const board = camBoard(
      {
        id: 'b',
        name: 'Board',
        w: 140,
        h: 100,
        thickness: 16,
        holdDown: 'fixture-tape',
        parts: [{ id: 'p', name: 'profile', features, size: [120, kLength, 16], x: 10, y: 10, rotated: false }],
      },
      { tools: [flat, small], roundBall: ball }
    );
    const at = board.operations.findIndex(op => op.surfaceFinish);
    expect(at).toBeGreaterThan(0);
    expect(board.operations.slice(0, at).filter(op => op.title?.startsWith('Sloped faces, step')).length).toBeGreaterThan(15);
    expect(board.operations.slice(at + 1).some(op => op.title?.startsWith('Sloped faces, step'))).toBe(false);
    expect(board.operations.slice(0, at).some(op => op.feature === 'outline')).toBe(false);
    const programs = splitByBit(board);
    expect(programs.some(program => program.operations[0]!.tool.shape === 'ball')).toBe(true);
    for (const program of programs) expect(() => toGcode(program)).not.toThrow();
  });

  it('is left out without a ball end', () => {
    expect(camPart(features, {}).operations.some(op => op.surfaceFinish)).toBe(false);
  });

  it('chains continuous arms on a 100x100x16 ring bevel with <= 8 retracts, zero gouges, and safe G-code', () => {
    // 100x100x16 mm block with a 4-sided bevelled pocket: top 10..90 at z=16 sloping down to 16..84 at z=10.
    const pos: number[] = [];
    const idx: number[] = [];
    const quad = (a: Vec3, b: Vec3, c: Vec3, d: Vec3, outward: Vec3) => {
      const n = cross(sub(b, a), sub(c, a));
      const order = n[0] * outward[0] + n[1] * outward[1] + n[2] * outward[2] > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2];
      const base = pos.length / 3;
      pos.push(...a, ...b, ...c, ...d);
      idx.push(...order.map(k => base + k));
    };
    const [T, B, ZT, ZB] = [10, 16, 16, 10];
    // Bottom & outer walls
    quad([0, 0, 0], [100, 0, 0], [100, 100, 0], [0, 100, 0], [0, 0, -1]);
    quad([0, 0, 0], [100, 0, 0], [100, 0, ZT], [0, 0, ZT], [0, -1, 0]);
    quad([100, 0, 0], [100, 100, 0], [100, 100, ZT], [100, 0, ZT], [1, 0, 0]);
    quad([100, 100, 0], [0, 100, 0], [0, 100, ZT], [100, 100, ZT], [0, 1, 0]);
    quad([0, 100, 0], [0, 0, 0], [0, 0, ZT], [0, 100, ZT], [-1, 0, 0]);
    // Top rim (4 strips around 10..90)
    quad([0, 0, ZT], [100, 0, ZT], [90, T, ZT], [T, T, ZT], [0, 0, 1]);
    quad([100, 0, ZT], [100, 100, ZT], [90, 90, ZT], [90, T, ZT], [0, 0, 1]);
    quad([100, 100, ZT], [0, 100, ZT], [T, 90, ZT], [90, 90, ZT], [0, 0, 1]);
    quad([0, 100, ZT], [0, 0, ZT], [T, T, ZT], [T, 90, ZT], [0, 0, 1]);
    // 4 bevelled walls
    quad([T, T, ZT], [90, T, ZT], [84, B, ZB], [B, B, ZB], [0, 1, 1]);
    quad([90, T, ZT], [90, 90, ZT], [84, 84, ZB], [84, B, ZB], [-1, 0, 1]);
    quad([90, 90, ZT], [T, 90, ZT], [B, 84, ZB], [84, 84, ZB], [0, -1, 1]);
    quad([T, 90, ZT], [T, T, ZT], [B, B, ZB], [B, 84, ZB], [1, 0, 1]);
    // Pocket floor
    quad([B, B, ZB], [84, B, ZB], [84, 84, ZB], [B, 84, ZB], [0, 0, 1]);

    const ringFeatures = extractFeatures({ positions: Float64Array.from(pos), indices: Uint32Array.from(idx), faceRanges: [] }, 16);
    const ringCam = camPart(ringFeatures, { roundBall: ball });
    const ringFinish = ringCam.operations.filter(op => op.surfaceFinish);
    expect(ringFinish).toHaveLength(1);
    const retracts = ringFinish[0]!.passes.filter(p => p.link === 'retract').length;
    expect(retracts).toBeLessThanOrEqual(8);

    // Exact surface gouge check against the 4-sided ring bevel profile.
    const profileDist = (s: number, z: number) => {
      const segs: [number, number, number, number][] = [
        [0, ZT, T, ZT],
        [T, ZT, B, ZB],
        [B, ZB, 84, ZB],
        [84, ZB, 90, ZT],
        [90, ZT, 100, ZT],
      ];
      let best = Infinity;
      for (const [ax, az, bx, bz] of segs) {
        const [dx, dz] = [bx - ax, bz - az];
        const t = Math.max(0, Math.min(1, ((s - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz)));
        best = Math.min(best, Math.hypot(ax + t * dx - s, az + t * dz - z));
      }
      return best;
    };
    for (const pass of ringFinish[0]!.passes) {
      for (let i = 0; i < pass.pts.length; i++) {
        const a = pass.pts[i === 0 ? 0 : i - 1]!;
        const b = pass.pts[i]!;
        const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 0.2));
        for (let k = 0; k <= n; k++) {
          const x = a[0] + ((b[0] - a[0]) * k) / n;
          const y = a[1] + ((b[1] - a[1]) * k) / n;
          const z = a[2] + ((b[2] - a[2]) * k) / n;
          // Nearest distance to the ring bevel walls in cross-section: symmetry around center (50, 50)
          const d = Math.max(Math.abs(x - 50), Math.abs(y - 50));
          expect(profileDist(50 - d, z + r)).toBeGreaterThan(r - 0.02);
        }
      }
    }

    const gcode = toGcode(splitByBit(ringCam).find(p => p.operations.some(op => op.surfaceFinish))!, {
      stockSize: [100, 100, 16],
    });
    expect(checkGcodeSafety(gcode, { stockTop: 16, size: [100, 100], minZ: 10, toolRadius: r })).toEqual([]);
  });
});

function referenceAboveZ(tri: [Vec3, Vec3, Vec3], z: number): PathD {
  const out: PathD = [];
  for (let i = 0; i < 3; i++) {
    const a = tri[i]!;
    const b = tri[(i + 1) % 3]!;
    const inA = a[2] > z;
    const inB = b[2] > z;
    if (inA) out.push({ x: a[0], y: a[1] });
    if (inA !== inB) {
      const t = (z - a[2]) / (b[2] - a[2]);
      out.push({ x: a[0] + t * (b[0] - a[0]), y: a[1] + t * (b[1] - a[1]) });
    }
  }
  if (out.length < 3) return [];
  return areaD(out) < 0 ? out.reverse() : out;
}

function referenceSlopeTerraces(
  sloped: [Vec3, Vec3, Vec3][],
  footprint: PathsD,
  top: number,
  flatLevels: number[],
  floors: { z: number; region: PathsD }[],
  higherThan: (z: number, sloped: PathsD) => PathsD,
  step = kTerraceStep
) {
  const Z_TOL = 0.005;
  if (!sloped.length) return [];
  const spans = sloped.map(tri => ({
    tri,
    low: Math.min(tri[0][2], tri[1][2], tri[2][2]),
    high: Math.max(tri[0][2], tri[1][2], tri[2][2]),
  }));
  const low = spans.reduce((min, s) => Math.min(min, s.low), Infinity);
  const high = Math.min(
    top,
    spans.reduce((max, s) => Math.max(max, s.high), -Infinity)
  );
  if (high - low <= Z_TOL) return [];
  const dz = Math.max(step, (high - low) / 200);
  const heights: number[] = [];
  for (let z = low + dz; z < high - Z_TOL; z += dz)
    if (z > Z_TOL && !flatLevels.some(level => Math.abs(level - z) < 2 * Z_TOL)) heights.push(+z.toFixed(4));
  heights.reverse();

  let above: PathsD = [];
  let previous = Infinity;
  const terraces: { z: number; strictRegion: PathsD }[] = [];
  for (const z of heights) {
    const added = spans.filter(s => s.high > z && s.low < previous).map(s => referenceAboveZ(s.tri, z));
    above = unionMany([...above, ...added.filter(path => path.length)]);
    previous = z;
    const higher = higherThan(z, above);
    const strictRegion = difference(cleanRegion(difference(footprint, higher), 0.01, 0.5), higher);
    if (!strictRegion.length) continue;
    const below = union(floors.filter(floor => floor.z < z - Z_TOL).flatMap(floor => floor.region));
    if (polyArea(below.length ? difference(strictRegion, below) : strictRegion) < 0.5) continue;
    terraces.push({ z, strictRegion });
  }
  return terraces;
}

describe('incremental terrace parity', () => {
  it('matches unbucketed cumulative slopeTerraces across multiple floors and boundary-aligned triangle spans', () => {
    // Stepped profile with floors at z=12 and z=4, plus sloped segments ending directly on z=12 and z=8.
    const footprint: PathsD = [
      [
        { x: 0, y: 0 },
        { x: 140, y: 0 },
        { x: 140, y: kLength },
        { x: 0, y: kLength },
      ],
    ];
    const rectPath = (x0: number, x1: number): PathD => [
      { x: x0, y: 0 },
      { x: x1, y: 0 },
      { x: x1, y: kLength },
      { x: x0, y: kLength },
    ];
    const sloped: [Vec3, Vec3, Vec3][] = [];
    for (const [ax, az, bx, bz] of [
      [126, 16, 118, 12],
      [84, 16, 76, 8],
      [76, 8, 68, 4],
    ] as const) {
      sloped.push(
        [
          [ax, 0, az],
          [bx, 0, bz],
          [bx, kLength, bz],
        ],
        [
          [ax, 0, az],
          [bx, kLength, bz],
          [ax, kLength, az],
        ]
      );
    }
    const floors = [
      { z: 12, region: [rectPath(96, 118)] },
      { z: 4, region: [rectPath(34, 68)] },
    ];
    const flatLevels = [16, 12, 4];
    const higherThan = (z: number, s: PathsD) => {
      const flat: PathsD = [];
      if (16 > z + 0.005) flat.push(rectPath(0, 34), rectPath(84, 96), rectPath(126, 140));
      if (12 > z + 0.005) flat.push(rectPath(96, 118));
      return s.length ? union(flat, s) : flat;
    };

    const actual = slopeTerraces(sloped, footprint, 16, flatLevels, floors, higherThan, 0.5);
    const expected = referenceSlopeTerraces(sloped, footprint, 16, flatLevels, floors, higherThan, 0.5);
    expect(actual.map(t => t.z)).toEqual(expected.map(t => t.z));
    for (let i = 0; i < actual.length; i++) {
      expect(difference(actual[i]!.strictRegion, expected[i]!.strictRegion)).toEqual([]);
      expect(difference(expected[i]!.strictRegion, actual[i]!.strictRegion)).toEqual([]);
    }
  });

  it('preserves strict floorZ < terrace.z filtering and keptInside fallback in terraceOperations', () => {
    const multiProfile: [number, number][] = [
      [0, 0],
      [140, 0],
      [140, 16],
      [126, 16],
      [118, 12],
      [96, 12],
      [96, 16],
      [84, 16],
      [76, 8],
      [68, 4],
      [34, 4],
      [34, 16],
      [0, 16],
    ];
    const rawFeatures = extractFeatures(extruded(multiProfile, kLength), 16);
    const features = { ...rawFeatures, terraces: rawFeatures.terraces?.filter((_, i) => i % 4 === 0) };
    const tools: Tool[] = [
      { number: 1, diameter: 6, name: '6 mm' },
      { number: 2, diameter: 3.175, name: '3.175 mm' },
    ];
    const warningsA: string[] = [];
    const resNormal = terraceOperations(features, 16, tools, DEFAULT_SETTINGS, undefined, warningsA);
    expect(resNormal.keptInside).toBe(false);
    expect(resNormal.ops.length).toBeGreaterThanOrEqual(4);
    expect(warningsA).toEqual([]);

    const warningsB: string[] = [];
    // Simulate a neighboring part blocking open extensions while keeping interior cuts valid.
    const resContained = terraceOperations(
      features,
      16,
      tools,
      DEFAULT_SETTINGS,
      op => op.passes.some(pass => pass.pts.some(([x, y]) => x < -0.5 || x > 140.5 || y < -0.5 || y > kLength + 0.5)),
      warningsB
    );
    expect(resContained.keptInside).toBe(true);
    expect(resContained.ops.length).toBeGreaterThanOrEqual(2);
    expect(warningsB).toEqual([]);
  });
});
