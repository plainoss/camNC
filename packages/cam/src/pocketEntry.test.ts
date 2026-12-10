import { describe, expect, it } from 'vitest';
import type { PathD } from './geom';
import { pocketOperation } from './pocketOperation';
import { DEFAULT_SETTINGS } from './toolpaths';

/** A slot hardly wider than the bit, as a mortise for a 3 mm tenon: rounded ends, 3.2 × 10.2 mm. */
function slot(width: number, length: number): PathD {
  const r = width / 2,
    pts: PathD = [];
  for (let i = 0; i <= 16; i++) {
    const a = -Math.PI / 2 + (Math.PI * i) / 16;
    pts.push({ x: length - r + r * Math.cos(a), y: r + r * Math.sin(a) });
  }
  for (let i = 0; i <= 16; i++) {
    const a = Math.PI / 2 + (Math.PI * i) / 16;
    pts.push({ x: r + r * Math.cos(a), y: r + r * Math.sin(a) });
  }
  return pts;
}

const tool = { number: 1, diameter: 3.175, name: 'flat', stepdown: 4 };
const settings = { ...DEFAULT_SETTINGS, tools: [tool] };
const descent = (op: ReturnType<typeof pocketOperation>) =>
  op.passes.flatMap(p =>
    p.pts.slice(1).map((q, i) => ({ dz: p.pts[i]![2] - q[2], xy: Math.hypot(q[0] - p.pts[i]![0], q[1] - p.pts[i]![1]) }))
  );

describe('pocket entry', () => {
  it('ramps into a 3 mm deep slot by default, walking back and forth to reach depth', () => {
    const op = pocketOperation('slot', [slot(3.2, 10.2)], 3, -0.3, tool, settings);
    const ramp = descent(op).filter(d => d.dz > 1e-6);
    expect(ramp.reduce((sum, d) => sum + d.xy, 0)).toBeGreaterThan(50);
  });

  it('plunges straight to depth and cuts the slot in one pass when asked', () => {
    const op = pocketOperation('slot', [slot(3.2, 10.2)], 3, -0.3, tool, { ...settings, pocketEntry: 'plunge' });
    expect(op.passes).toHaveLength(1);
    const first = op.passes[0]!;
    expect(first.entry).toBe('plunge');
    // Straight down from the top to the floor, then nothing descends along the slot.
    const [start, bottom] = first.pts;
    expect([start![0], start![1], start![2]]).toEqual([bottom![0], bottom![1], 3]);
    expect(bottom![2]).toBeCloseTo(-0.3);
    expect(first.pts.slice(1).every(p => Math.abs(p[2] + 0.3) < 1e-9)).toBe(true);
    // Reached straight down, at the plunge feed.
    expect(first.link).toBe('retract');
  });
});
