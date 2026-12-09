import { describe, expect, it } from 'vitest';
import { parseGCode } from '@/visualize/gcodeParsing';
import { entriesApart, opSegments } from './toolpathSegments';

// A slot: rapid over, ramp down back and forth to the floor, then one pass along it at depth.
const gcode = ['G21 G90', 'G0 Z5', 'G0 X0 Y0', 'G1 Z3 F500', 'G1 X7 Z2 F800', 'G1 X0 Z1', 'G1 X7 Z0', 'G1 X0 Z0', 'G0 Z5'].join('\n');

describe('toolpath layers', () => {
  it('draws the way into a slot apart from its one pass at depth', () => {
    const toolpath = parseGCode(gcode);
    const { cuts, entries } = opSegments(toolpath, { from: 1, to: toolpath.pathPoints.length - 1 }, true);
    // The plunge to the top and the three ramp legs go down; only the pass along the floor cuts at a depth.
    expect(entries.length / 2).toBe(4);
    expect(cuts.length / 2).toBe(1);
    expect(cuts.every(p => p[2] === 0)).toBe(true);
  });

  it('keeps sloped cuts as cuts for bits that follow surfaces', () => {
    const toolpath = parseGCode(gcode);
    const { cuts, entries } = opSegments(toolpath, { from: 1, to: toolpath.pathPoints.length - 1 }, false);
    expect(entries).toEqual([]);
    expect(cuts.length / 2).toBe(5);
    expect(entriesApart({ kind: 'pocket', tool: { number: 1, diameter: 3.175 } })).toBe(true);
    expect(entriesApart({ kind: 'profile', tool: { number: 2, diameter: 6, shape: 'ball' } })).toBe(false);
    expect(entriesApart({ kind: 'vcarve', tool: { number: 3, diameter: 6, shape: 'v', angle: 60 } })).toBe(false);
  });
});
