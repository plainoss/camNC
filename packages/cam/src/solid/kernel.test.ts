import { beforeAll, expect, it } from 'vitest';
import { loadSolidKernel, slantedExtrude, solidVolume, subtractedSolid, trimmedSolid } from './kernel';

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
