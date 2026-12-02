import { beforeAll, describe, expect, it } from 'vitest';
import type { Vec3 } from '../geom';
import { brepProblems } from '../step/brep';
import { meshBrep } from '../step/meshBrep';
import { convexSolid, loadSolidKernel, slantedExtrude, solidVolume, subtractedSolid, trimmedSolid } from './kernel';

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
