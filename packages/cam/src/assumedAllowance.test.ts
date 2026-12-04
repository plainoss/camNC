import { describe, expect, it } from 'vitest';
import { pocketOperation } from './pocketOperation';
import { DEFAULT_SETTINGS, profileOperation } from './toolpaths';

const tool = { number: 1, diameter: 3.175, name: 'flat', stepdown: 3.5 };
// A 3 mm board, assumed 3.3 thick until measured, cut 0.3 into the spoilboard: 3.6 from the stock top.
const settings = { ...DEFAULT_SETTINGS, tools: [tool], leaveStock: 0, finalZ: -0.3, stockTop: 3.3 };
const rect = [
  { x: 0, y: 0 },
  { x: 60, y: 0 },
  { x: 60, y: 40 },
  { x: 0, y: 40 },
];
const depths = (op: { passes: { pts: number[][] }[] }) => new Set(op.passes.map(p => Math.min(...p.pts.map(q => q[2])).toFixed(2))).size;

describe('an assumed, unmeasured stock allowance', () => {
  it('adds no pass to an outline: a 3 mm board takes one 3.5 mm stepdown', () => {
    expect(depths(profileOperation('o', rect, 3.3, tool, { ...settings, unmeasuredAllowance: 0.3 }))).toBe(1);
  });

  it('still splits a measured 3.3 mm board into two passes', () => {
    expect(depths(profileOperation('o', rect, 3.3, tool, settings))).toBe(2);
  });

  it('adds no pass to a pocket from the stock top', () => {
    const op = pocketOperation('p', [rect], 3.3, -0.3, tool, { ...settings, unmeasuredAllowance: 0.3 });
    expect(depths(op)).toBe(1);
  });

  it('does not count for a pocket starting below the stock top', () => {
    const op = pocketOperation('p', [rect], 3, -0.6, tool, { ...settings, unmeasuredAllowance: 0.3 });
    expect(depths(op)).toBe(2);
  });
});
