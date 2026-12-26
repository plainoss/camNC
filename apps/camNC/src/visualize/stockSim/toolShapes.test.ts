import { describe, expect, it } from 'vitest';
import { resolveToolShape, shapeFromToolInfo, sweptToolDepth, toolProfile, ToolShape } from './toolShapes';

const flat: ToolShape = { kind: 'flat', radius: 3 };
const ball: ToolShape = { kind: 'ball', radius: 3 };
const vbit: ToolShape = { kind: 'vbit', radius: 3, halfAngle: 45 };
const roundover: ToolShape = { kind: 'roundover', radius: 5, roundoverRadius: 3, tipRadius: 2 };

describe('tool shapes', () => {
  it('guesses shapes from the tool table', () => {
    expect(shapeFromToolInfo({ tool: 1, diameter: 6, name: 'flat end mill', isFlat: true })).toEqual({ kind: 'flat', radius: 3 });
    expect(shapeFromToolInfo({ tool: 2, diameter: 6, name: 'ball end mill', isFlat: false })).toEqual({ kind: 'ball', radius: 3 });
    // A corner radius of half the diameter is a ball end, whatever its name: camNC's own programs say CR=.
    expect(shapeFromToolInfo({ tool: 3, diameter: 6, cornerRadius: 3, name: '6mm sorotec', isFlat: false })).toEqual({
      kind: 'ball',
      radius: 3,
    });
    expect(shapeFromToolInfo({ tool: 3, diameter: 6, taper: 30, name: 'engrave', isFlat: false })).toEqual({
      kind: 'vbit',
      radius: 3,
      halfAngle: 30,
    });
    expect(
      shapeFromToolInfo({ tool: 4, diameter: 10, roundoverRadius: 3, tipDiameter: 0, name: 'pointed roundover', isFlat: false })
    ).toEqual({
      kind: 'roundover',
      radius: 5,
      roundoverRadius: 3,
      tipRadius: 0,
    });
    expect(
      shapeFromToolInfo({ tool: 5, diameter: 10, roundoverRadius: 3, tipDiameter: 4, name: 'tipped roundover', isFlat: false })
    ).toEqual({
      kind: 'roundover',
      radius: 5,
      roundoverRadius: 3,
      tipRadius: 2,
    });
    // External G-code omitting TIP= falls back to D/2 - R.
    expect(shapeFromToolInfo({ tool: 6, diameter: 10, roundoverRadius: 3, name: 'external roundover', isFlat: false })).toEqual({
      kind: 'roundover',
      radius: 5,
      roundoverRadius: 3,
      tipRadius: 2,
    });
  });

  it('uses the tool table diameter, the setting otherwise, and the chosen shape', () => {
    const tools = [{ tool: 2, diameter: 4, name: 'flat', isFlat: true }];
    expect(resolveToolShape(2, tools, 6, 'auto')).toEqual({ kind: 'flat', radius: 2 });
    expect(resolveToolShape(5, [], 6, 'auto')).toEqual({ kind: 'flat', radius: 3 });
    expect(resolveToolShape(5, [], 6, 'vbit60')).toEqual({ kind: 'vbit', radius: 3, halfAngle: 30 });
  });
});

describe('swept tool depth', () => {
  const a = { x: 0, y: 0, z: -2 };
  const b = { x: 10, y: 0, z: -2 };

  it('cuts a flat bottomed slot as wide as the tool', () => {
    expect(sweptToolDepth(flat, a, b, 5, 2.9)).toBeCloseTo(-2);
    expect(sweptToolDepth(flat, a, b, 5, 3.1)).toBe(Infinity);
    // Round end beyond the segment.
    expect(sweptToolDepth(flat, a, b, 12.5, 0)).toBeCloseTo(-2);
    expect(sweptToolDepth(flat, a, b, 12.5, 2)).toBe(Infinity);
  });

  it('cuts a round bottomed slot with a ball end', () => {
    expect(sweptToolDepth(ball, a, b, 5, 0)).toBeCloseTo(-2);
    expect(sweptToolDepth(ball, a, b, 5, 3)).toBeCloseTo(1);
    expect(sweptToolDepth(ball, a, b, 5, 1.5)).toBeCloseTo(-2 + 3 - Math.sqrt(9 - 2.25));
  });

  it('cuts a V groove with a V-bit', () => {
    expect(sweptToolDepth(vbit, a, b, 5, 0)).toBeCloseTo(-2);
    expect(sweptToolDepth(vbit, a, b, 5, 1)).toBeCloseTo(-1);
  });

  it('takes the deepest point of a ramp', () => {
    const ramp = { x: 10, y: 0, z: -4 };
    expect(sweptToolDepth(flat, a, ramp, 5, 0)).toBeCloseTo(-3.6);
    expect(sweptToolDepth(ball, a, ramp, 10, 0)).toBeCloseTo(-4, 1);
  });

  it('cuts a round hole when plunging', () => {
    const top = { x: 0, y: 0, z: 1 };
    const bottom = { x: 0, y: 0, z: -5 };
    expect(sweptToolDepth(flat, top, bottom, 2, 2)).toBeCloseTo(-5);
    expect(sweptToolDepth(flat, top, bottom, 3, 3)).toBe(Infinity);
  });

  it('cuts a smooth quarter-round bevel matching ideal circle math with a roundover tool', () => {
    const R = 3;
    const tipRadius = 2;
    const stockTop = 20;
    // Flat at the tip (d <= tipRadius), quarter-round for tipRadius < d < tipRadius + R, flange R beyond, Infinity outside radius.
    expect(toolProfile(roundover, 0)).toBe(0);
    expect(toolProfile(roundover, tipRadius)).toBe(0);
    expect(toolProfile(roundover, tipRadius + R)).toBe(R);
    expect(toolProfile(roundover, 5.1)).toBe(Infinity);
    expect(toolProfile({ kind: 'roundover', radius: 6, roundoverRadius: 3, tipRadius: 2 }, 5.5)).toBe(R);

    // Roundover pass running at X = 0 (edge at y = tipRadius = 2; part extends into y > 2), at z = stockTop - R.
    const passA = { x: 0, y: 0, z: stockTop - R };
    const passB = { x: 20, y: 0, z: stockTop - R };
    expect(sweptToolDepth(roundover, passA, passB, 10, 1.5)).toBeCloseTo(stockTop - R, 6);
    for (let into = 0.05; into <= R; into += 0.1) {
      const expected = stockTop - R + Math.sqrt(Math.max(0, R * R - (R - into) * (R - into)));
      expect(sweptToolDepth(roundover, passA, passB, 10, tipRadius + into)).toBeCloseTo(expected, 6);
    }
    expect(sweptToolDepth(roundover, passA, passB, 10, 5.1)).toBe(Infinity);
    const flangedRoundover: ToolShape = { kind: 'roundover', radius: 6, roundoverRadius: R, tipRadius };
    expect(sweptToolDepth(flangedRoundover, passA, passB, 10, tipRadius + R + 0.5)).toBeCloseTo(stockTop, 6);
  });
});
