import { describe, expect, it } from 'vitest';
import { hasProbeOrZeroCommand, parseGCode, parseToolInfo } from './index';

describe('headless gcode parser', () => {
  it('omits G53 machine moves while preserving line numbers, feeds, and modal state', () => {
    const program = `G0 X10 Y10 Z5
G1 Z-1 F100
G1 X20
G0 Z5
M5
G53 G0 Z-5
(CAMNC PAUSE done)
M0 (MSG Program done)
G0 X30
M30
`;
    const toolpath = parseGCode(program);
    expect(toolpath.pathPoints.some(p => p.z === -5)).toBe(false);
    expect(toolpath.getBounds().min.z).toBe(-1);
    expect(toolpath.gcode).toBe(program);
    expect(toolpath.lines.at(-1)).toBe(9);
    expect(toolpath.pathPoints.at(-1)).toEqual({ x: 30, y: 10, z: 5 });
    expect(toolpath.modals.at(-1)?.motion).toBe('G0');
  });

  it('discretizes G2/G3 arcs in XY/XZ/YZ planes', () => {
    const toolpath = parseGCode('G17 G0 X10 Y0 Z0\nG3 X0 Y10 I-10 J0 F500\n');
    expect(toolpath.pathPoints.length).toBeGreaterThan(10);
    expect(toolpath.pathPoints.at(-1)!.x).toBeCloseTo(0);
    expect(toolpath.pathPoints.at(-1)!.y).toBeCloseTo(10);
  });

  it('discretizes full-circle G2/G3 arcs near (-R, 0) across +-PI in G17, G18, and G19', () => {
    const r = 10;
    const eps = 5e-6;
    // G17 (XY plane): exact (-R, 0) and endpoints straddling +-PI within 1e-5 mm.
    // Note: numArcSegments = 30 places the closest vertices to +-90 deg at +-6 deg (R * cos(PI/30) ~ 9.945).
    for (const [motion, startY, endY] of [
      ['G2', 0, 0],
      ['G3', 0, 0],
      ['G2', eps, -eps],
      ['G3', -eps, eps],
    ] as const) {
      const toolpath = parseGCode(`G17 G0 X${-r} Y${startY} Z0\n${motion} X${-r} Y${endY} I${r} J${-startY} F500\n`);
      expect(toolpath.pathPoints.length).toBeGreaterThan(20);
      const { min, max } = toolpath.getBounds();
      expect(min.x).toBeLessThan(-9.9);
      expect(max.x).toBeGreaterThan(9.9);
      expect(min.y).toBeLessThan(-9.9);
      expect(max.y).toBeGreaterThan(9.9);
    }

    // G18 (XZ plane): transformed (x, y) = (z, x), so (-R, 0) is Z=-R, X=0; straddle +-PI in X.
    for (const [motion, startX, endX] of [
      ['G2', 0, 0],
      ['G3', 0, 0],
      ['G2', eps, -eps],
      ['G3', -eps, eps],
    ] as const) {
      const toolpath = parseGCode(`G18 G0 X${startX} Y0 Z${-r}\n${motion} X${endX} Y0 Z${-r} I${-startX} K${r} F500\n`);
      expect(toolpath.pathPoints.length).toBeGreaterThan(20);
      const { min, max } = toolpath.getBounds();
      expect(min.x).toBeLessThan(-9.9);
      expect(max.x).toBeGreaterThan(9.9);
      expect(min.z).toBeLessThan(-9.9);
      expect(max.z).toBeGreaterThan(9.9);
    }

    // G19 (YZ plane): transformed (x, y) = (y, z), so (-R, 0) is Y=-R, Z=0; straddle +-PI in Z.
    for (const [motion, startZ, endZ] of [
      ['G2', 0, 0],
      ['G3', 0, 0],
      ['G2', eps, -eps],
      ['G3', -eps, eps],
    ] as const) {
      const toolpath = parseGCode(`G19 G0 X0 Y${-r} Z${startZ}\n${motion} X0 Y${-r} Z${endZ} J${r} K${-startZ} F500\n`);
      expect(toolpath.pathPoints.length).toBeGreaterThan(20);
      const { min, max } = toolpath.getBounds();
      expect(min.y).toBeLessThan(-9.9);
      expect(max.y).toBeGreaterThan(9.9);
      expect(min.z).toBeLessThan(-9.9);
      expect(max.z).toBeGreaterThan(9.9);
    }
  });
});

describe('hasProbeOrZeroCommand', () => {
  it('detects probing moves and work offset writes', () => {
    expect(hasProbeOrZeroCommand('G21\nG38.2 Z-20 F100\nG0 Z5')).toBe(true);
    expect(hasProbeOrZeroCommand('G10 L20 P0 Z0')).toBe(true);
    expect(hasProbeOrZeroCommand('G21\nG0 X0 Y0\nG1 Z-1 F100')).toBe(false);
  });
});

describe('parseToolInfo', () => {
  it('parses tool table entries from G-code comments', () => {
    const gcode = [
      '(Tools Table:)',
      '(T1 D=3.175 CR=0. - ZMIN=-4. - flat end mill)',
      '(T2 D=6.35 CR=0.5 TAPER=30deg - ZMIN=-1.5 - chamfer mill)',
    ].join('\n');
    expect(parseToolInfo(gcode)).toEqual([
      { tool: 1, diameter: 3.175, name: 'flat end mill', isFlat: true },
      { tool: 2, diameter: 6.35, taper: 30, cornerRadius: 0.5, name: 'chamfer mill', isFlat: false },
    ]);
  });
});
