import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Vec3 } from '../geom';
import { brepProblems } from '../step/brep';
import { meshBrep } from '../step/meshBrep';
import { convexSolid, loadSolidKernel, revolvedSolid, slantedExtrude, solidVolume, subtractedSolid, trimmedSolid } from './kernel';

beforeAll(async () => {
  await loadSolidKernel();
});

const square = (size: number, x = 0, y = 0) => [
  [
    { x, y },
    { x: x + size, y },
    { x: x + size, y: y + size },
    { x, y: y + size },
  ],
];

it('extrudes a profile along a slanted direction as a sheared prism, its ends level', () => {
  const tilt = (9 * Math.PI) / 180;
  const leg = slantedExtrude(square(44), [488 * Math.sin(tilt), 0, 488 * Math.cos(tilt)]);
  // A sheared prism keeps its base area times its height: 44 × 44 × 488 cos 9°.
  expect(solidVolume(leg) / (44 * 44 * 488 * Math.cos(tilt))).toBeCloseTo(1, 6);
  const zs = Array.from({ length: leg.positions.length / 3 }, (_, i) => leg.positions[i * 3 + 2]!);
  expect(Math.min(...zs)).toBeCloseTo(0, 9);
  expect(Math.max(...zs)).toBeCloseTo(488 * Math.cos(tilt), 4);
});

it('trims a solid by planes and subtracts one solid from another', () => {
  const block = slantedExtrude(square(10), [0, 0, 10]);
  expect(solidVolume(trimmedSolid(block, [{ normal: [1, 0, 0], offset: 4 }]))).toBeCloseTo(400, 6);
  const hole = slantedExtrude(square(2, 4, 4), [0, 0, 20]);
  expect(solidVolume(subtractedSolid(block, hole))).toBeCloseTo(1000 - 40, 6);
});

describe('a convex solid and its STEP faces', () => {
  const box = { lo: [-100, -100, -100] as Vec3, hi: [100, 100, 100] as Vec3 };
  const slab = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number) => [
    { normal: [-1, 0, 0] as Vec3, offset: -x0 },
    { normal: [1, 0, 0] as Vec3, offset: x1 },
    { normal: [0, -1, 0] as Vec3, offset: -y0 },
    { normal: [0, 1, 0] as Vec3, offset: y1 },
    { normal: [0, 0, -1] as Vec3, offset: -z0 },
    { normal: [0, 0, 1] as Vec3, offset: z1 },
  ];

  it('is what lies inside every plane, and writes as one face per plane', () => {
    const solid = convexSolid(slab(0, 10, 0, 20, 0, 30), box);
    expect(solidVolume(solid)).toBeCloseTo(6000, 1);
    const brep = meshBrep(solid);
    expect(brep.faces).toHaveLength(6);
    expect(brepProblems(brep)).toEqual([]);
  });

  it('tapers where a plane leans in, and a hole through it is a face with a hole', () => {
    const tilt = (5 * Math.PI) / 180;
    const planes = slab(0, 10, 0, 10, 0, 50);
    // The +x face leans in by 5° as it rises, about its foot.
    planes[1] = { normal: [Math.cos(tilt), 0, Math.sin(tilt)], offset: 10 * Math.cos(tilt) };
    const tapered = convexSolid(planes, box);
    const shrink = 50 * Math.tan(tilt);
    expect(solidVolume(tapered)).toBeCloseTo(10 * 50 * (10 - shrink / 2), 0);
    const plate = convexSolid(slab(-20, 30, -20, 30, 0, 5), box);
    const holed = subtractedSolid(plate, convexSolid(slab(2, 8, 2, 8, -10, 60), box));
    const brep = meshBrep(holed);
    expect(brepProblems(brep)).toEqual([]);
    expect(brep.faces.filter(face => face.loops.length === 2)).toHaveLength(2);
  });
});

describe('a revolved profile', () => {
  // A 20 × 60 rectangle, 20 to 40 from the y axis: a tube when turned all the way round.
  const ring = [
    [
      { x: 20, y: 10 },
      { x: 40, y: 10 },
      { x: 40, y: 70 },
      { x: 20, y: 70 },
    ],
  ];
  const yAxis = { origin: { x: 0, y: 0 }, direction: { x: 0, y: 1 } };
  const tube = Math.PI * (40 ** 2 - 20 ** 2) * 60;
  const zs = (mesh: { positions: Float64Array }) => Array.from({ length: mesh.positions.length / 3 }, (_, i) => mesh.positions[i * 3 + 2]!);

  it('makes a tube about a line in its plane, the axis kept where it was drawn', () => {
    const solid = revolvedSolid(ring, yAxis, 360, { segments: 256 });
    expect(solidVolume(solid) / tube).toBeCloseTo(1, 3);
    const ys = Array.from({ length: solid.positions.length / 3 }, (_, i) => solid.positions[i * 3 + 1]!);
    expect(Math.min(...ys)).toBeCloseTo(10, 9);
    expect(Math.max(...ys)).toBeCloseTo(70, 9);
    expect(brepProblems(meshBrep(solid))).toEqual([]);
  });

  it('turns part way towards +z, or -z with opposite, or both ways when symmetric', () => {
    const quarter = revolvedSolid(ring, yAxis, 90, { segments: 256 });
    expect(solidVolume(quarter) / (tube / 4)).toBeCloseTo(1, 3);
    expect(Math.min(...zs(quarter))).toBeGreaterThan(-1e-9);
    expect(Math.max(...zs(quarter))).toBeCloseTo(40, 6);
    const back = revolvedSolid(ring, yAxis, 90, { segments: 256, opposite: true });
    expect(solidVolume(back)).toBeGreaterThan(0);
    expect(Math.max(...zs(back))).toBeLessThan(1e-9);
    const symmetric = revolvedSolid(ring, yAxis, 90, { segments: 256, startDegrees: -45 });
    expect(Math.max(...zs(symmetric))).toBeCloseTo(-Math.min(...zs(symmetric)), 6);
  });

  it('revolves a profile on the other side of the axis, and about a slanted axis', () => {
    const mirrored = [ring[0]!.map(p => ({ x: -p.x, y: p.y })).reverse()];
    expect(solidVolume(revolvedSolid(mirrored, yAxis, 360, { segments: 256 })) / tube).toBeCloseTo(1, 3);
    const turned = (p: { x: number; y: number }) => ({ x: (p.x - p.y) / Math.SQRT2, y: (p.x + p.y) / Math.SQRT2 });
    const slanted = revolvedSolid([ring[0]!.map(turned)], { origin: { x: 0, y: 0 }, direction: turned({ x: 0, y: 1 }) }, 360, {
      segments: 256,
    });
    expect(solidVolume(slanted) / tube).toBeCloseTo(1, 3);
  });

  it('makes a solid cylinder from a profile with an edge on the axis', () => {
    const disc = [
      [
        { x: 0, y: 0 },
        { x: 40, y: 0 },
        { x: 40, y: 60 },
        { x: 0, y: 60 },
      ],
    ];
    const cylinder = revolvedSolid(disc, yAxis, 360, { segments: 256 });
    expect(solidVolume(cylinder) / (Math.PI * 40 ** 2 * 60)).toBeCloseTo(1, 3);
    expect(brepProblems(meshBrep(cylinder))).toEqual([]);
  });

  it('refuses a profile across the axis, and an angle of 0 or over 360', () => {
    const across = [ring[0]!.map(p => ({ x: p.x - 30, y: p.y }))];
    expect(() => revolvedSolid(across, yAxis, 360)).toThrow('The profile crosses the revolve axis.');
    expect(() => revolvedSolid(ring, yAxis, 0)).toThrow();
    expect(() => revolvedSolid(ring, yAxis, 400)).toThrow();
  });
});

describe('loadSolidKernel retry', () => {
  it('clears cached loading promise on rejection so subsequent calls can retry and succeed', async () => {
    vi.resetModules();
    const setup = vi.fn();
    const fakeModule = { setup };
    const loader = vi.fn().mockRejectedValueOnce(new Error('transient wasm failure')).mockResolvedValueOnce(fakeModule);
    vi.doMock('manifold-3d/manifold', () => ({ default: loader }));
    try {
      const fresh = await import('./kernel');
      await expect(fresh.loadSolidKernel('/bad.wasm')).rejects.toThrow('transient wasm failure');
      expect(fresh.solidKernel()).toBeNull();
      await expect(fresh.loadSolidKernel('/good.wasm')).resolves.toBe(fakeModule);
      expect(setup).toHaveBeenCalledTimes(1);
      expect(fresh.solidKernel()).toBe(fakeModule);
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      vi.doUnmock('manifold-3d/manifold');
      vi.resetModules();
    }
  });

  it('clears cached loading promise if setup throws synchronously', async () => {
    vi.resetModules();
    const setup = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('setup failed');
      })
      .mockImplementationOnce(() => {});
    const fakeModule = { setup };
    const loader = vi.fn().mockResolvedValue(fakeModule);
    vi.doMock('manifold-3d/manifold', () => ({ default: loader }));
    try {
      const fresh = await import('./kernel');
      await expect(fresh.loadSolidKernel()).rejects.toThrow('setup failed');
      expect(fresh.solidKernel()).toBeNull();
      await expect(fresh.loadSolidKernel()).resolves.toBe(fakeModule);
      expect(setup).toHaveBeenCalledTimes(2);
      expect(fresh.solidKernel()).toBe(fakeModule);
    } finally {
      vi.doUnmock('manifold-3d/manifold');
      vi.resetModules();
    }
  });
});
