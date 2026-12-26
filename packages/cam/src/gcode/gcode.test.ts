import { describe, expect, it } from 'vitest';
import { resolveArcGeometry } from '../arcGeometry';
import { kMaxGcodeLine, toGcode } from '../gcode';
import type { PartCam, Tool } from '../toolpathTypes';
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

  it('resolves rounded R-arcs within RS-274NGC slack without NaN vertices', () => {
    const toolpath = parseGCode(['G90 G17', 'G0 X0 Y0 Z1', 'G1 Z-1 F200', 'G2 X10 Y0 R4.9999 F400'].join('\n'));
    expect(toolpath.pathPoints.length).toBeGreaterThan(20);
    for (const pt of toolpath.pathPoints) {
      expect(Number.isFinite(pt.x)).toBe(true);
      expect(Number.isFinite(pt.y)).toBe(true);
      expect(Number.isFinite(pt.z)).toBe(true);
    }
    const arcPoints = toolpath.pathPoints.slice(3);
    const mid = arcPoints[Math.floor(arcPoints.length / 2)]!;
    expect(mid.x).toBeCloseTo(5, 6);
    expect(mid.y).toBeCloseTo(5, 6);
    expect(mid.z).toBe(-1);

    const bounds = toolpath.getBounds();
    expect(bounds.min.x).toBeCloseTo(0, 6);
    expect(bounds.max.x).toBeCloseTo(10, 6);
    expect(bounds.min.y).toBeCloseTo(0, 6);
    expect(bounds.max.y).toBeCloseTo(5, 6);
    expect(bounds.min.z).toBe(-1);
    expect(bounds.max.z).toBe(1);
  });

  it('agrees differentially with resolveArcGeometry for R > 0, R < 0, G17/G18/G19, G91, and G20', () => {
    const cases: Array<{
      plane: 'G17' | 'G18' | 'G19';
      units: 'G20' | 'G21';
      distance: 'G90' | 'G91';
      motion: 'G2' | 'G3';
      start: [number, number, number];
      endWord: [number, number, number];
      rWord: number;
    }> = [
      { plane: 'G17', units: 'G21', distance: 'G90', motion: 'G2', start: [2, 3, -1], endWord: [12, 13, -1], rWord: 10 },
      { plane: 'G17', units: 'G21', distance: 'G90', motion: 'G3', start: [2, 3, -1], endWord: [12, 13, -1], rWord: -10 },
      { plane: 'G18', units: 'G21', distance: 'G90', motion: 'G2', start: [0, 1, 0], endWord: [10, 1, 10], rWord: 10 },
      { plane: 'G18', units: 'G21', distance: 'G91', motion: 'G3', start: [4, 2, 5], endWord: [10, 0, 10], rWord: -10 },
      { plane: 'G19', units: 'G21', distance: 'G90', motion: 'G2', start: [3, 0, 0], endWord: [3, 10, 10], rWord: 10 },
      { plane: 'G19', units: 'G21', distance: 'G91', motion: 'G3', start: [3, 5, 5], endWord: [0, 10, 10], rWord: -10 },
      { plane: 'G17', units: 'G20', distance: 'G90', motion: 'G2', start: [0, 0, 0], endWord: [1, 1, 0], rWord: 1 },
      { plane: 'G17', units: 'G20', distance: 'G91', motion: 'G3', start: [1, 1, 0], endWord: [1, 0, 0], rWord: -0.75 },
    ];

    for (const c of cases) {
      const unitScale = c.units === 'G20' ? 25.4 : 1;
      const gcode = [
        `${c.units} G90 ${c.plane}`,
        `G0 X${c.start[0]} Y${c.start[1]} Z${c.start[2]}`,
        `${c.distance}`,
        `${c.motion} X${c.endWord[0]} Y${c.endWord[1]} Z${c.endWord[2]} R${c.rWord} F400`,
      ].join('\n');
      const tp = parseGCode(gcode);
      expect(tp.pathPoints.length).toBeGreaterThan(20);
      for (const p of tp.pathPoints) {
        expect(Number.isFinite(p.x)).toBe(true);
        expect(Number.isFinite(p.y)).toBe(true);
        expect(Number.isFinite(p.z)).toBe(true);
      }

      const startMm = c.start.map(v => v * unitScale) as [number, number, number];
      const endMm = (
        c.distance === 'G91'
          ? [startMm[0] + c.endWord[0] * unitScale, startMm[1] + c.endWord[1] * unitScale, startMm[2] + c.endWord[2] * unitScale]
          : [c.endWord[0] * unitScale, c.endWord[1] * unitScale, c.endWord[2] * unitScale]
      ) as [number, number, number];
      const dx = endMm[0] - startMm[0];
      const dy = endMm[1] - startMm[1];
      const dz = endMm[2] - startMm[2];
      const [su, sv] =
        c.plane === 'G17' ? [startMm[0], startMm[1]] : c.plane === 'G18' ? [startMm[2], startMm[0]] : [startMm[1], startMm[2]];
      const [du, dv] = c.plane === 'G17' ? [dx, dy] : c.plane === 'G18' ? [dz, dx] : [dy, dz];

      const resolved = resolveArcGeometry({
        motion: c.motion === 'G2' ? 2 : 3,
        du,
        dv,
        hasIJK: false,
        radiusWord: c.rWord * unitScale,
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) continue;

      const expectedMidAngle = resolved.arc.beginAngle + resolved.arc.sweep * 0.5;
      const expectedMidU = su + resolved.arc.centerU + resolved.arc.radius * Math.cos(expectedMidAngle);
      const expectedMidV = sv + resolved.arc.centerV + resolved.arc.radius * Math.sin(expectedMidAngle);

      // Arc points begin right after the initial G0 point (at index 1).
      const arcPoints = tp.pathPoints.slice(1);
      const midPt = arcPoints[Math.floor(arcPoints.length / 2)]!;
      const [midU, midV] = c.plane === 'G17' ? [midPt.x, midPt.y] : c.plane === 'G18' ? [midPt.z, midPt.x] : [midPt.y, midPt.z];
      expect(midU).toBeCloseTo(expectedMidU, 3);
      expect(midV).toBeCloseTo(expectedMidV, 3);

      const lastPt = arcPoints.at(-1)!;
      expect(lastPt.x).toBeCloseTo(endMm[0], 4);
      expect(lastPt.y).toBeCloseTo(endMm[1], 4);
      expect(lastPt.z).toBeCloseTo(endMm[2], 4);
    }
  });

  it('handles malformed R-arcs, mixed IJK+R, non-finite words, and degenerate IJK arcs without NaN while keeping lines & bounds intact', () => {
    const zeroChord = parseGCode(['G90 G17', 'G0 X10 Y0 Z0', 'G2 X10 Y0 R5 F400', 'G1 X20 Y5'].join('\n'));
    expect(zeroChord.pathPoints.every(p => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z))).toBe(true);
    expect(zeroChord.pathPoints).toEqual([
      { x: 0, y: 0, z: 0 },
      { x: 10, y: 0, z: 0 },
      { x: 20, y: 5, z: 0 },
    ]);
    expect(zeroChord.lines.at(-1)).toBe(4);
    expect(zeroChord.getBounds()).toEqual({ min: { x: 0, y: 0, z: 0 }, max: { x: 20, y: 5, z: 0 } });

    for (const badLine of ['G2 X10 Y0 R0 F400', 'G2 X100 Y0 R5 F400', 'G2 X10 Y0 I5 J0 R5 F400', 'G2 X10 Y0 I0 J0 F400']) {
      const tp = parseGCode(['G90 G17', 'G0 X0 Y0 Z0', badLine, 'G1 X120 Y15'].join('\n'));
      expect(tp.pathPoints.length).toBeGreaterThanOrEqual(2);
      for (const p of tp.pathPoints) {
        expect(Number.isFinite(p.x)).toBe(true);
        expect(Number.isFinite(p.y)).toBe(true);
        expect(Number.isFinite(p.z)).toBe(true);
      }
      expect(tp.lines.at(-1)).toBe(4);
      expect(tp.pathPoints.at(-1)).toEqual({ x: 120, y: 15, z: 0 });
      const b = tp.getBounds();
      expect(b.min.x).toBe(0);
      expect(b.min.y).toBe(0);
      expect(b.max.x).toBe(120);
      expect(b.max.y).toBe(15);
    }

    const nonFiniteWord = parseGCode(['G90 G17', 'G0 X0 Y0 Z0', 'G2 X1e999 Y10 R5 F400', 'G1 X30 Y20'].join('\n'));
    for (const p of nonFiniteWord.pathPoints) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
      expect(Number.isFinite(p.z)).toBe(true);
    }
    expect(nonFiniteWord.lines.at(-1)).toBe(4);
    expect(nonFiniteWord.pathPoints.at(-1)).toEqual({ x: 30, y: 20, z: 0 });
  });

  it('preserves G92 offsets across valid R-arcs and linear R-arc fallbacks', () => {
    const tp = parseGCode(['G90 G17', 'G0 X10 Y0 Z0', 'G92 X0 Y0', 'G2 X10 Y0 R5 F400', 'G2 X20 Y0 R0'].join('\n'));
    expect(tp.pathPoints.every(p => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z))).toBe(true);
    expect(tp.pathPoints.at(-1)).toEqual({ x: 30, y: 0, z: 0 });
    expect(tp.modals.at(-1)?.motion).toBe('G2');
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

  const makeCam = (tool: Tool, z = 18): PartCam => ({
    stockTop: 20,
    operations: [
      {
        name: 'Round over',
        kind: 'profile',
        feature: 'outline',
        tool,
        passes: [
          {
            pts: [
              [0, 0, z],
              [20, 0, z],
            ],
            feeds: [800, 800],
            link: 'retract',
          },
        ],
      },
    ],
    warnings: [],
  });

  it('emits and parses roundover radius and tip diameter including explicit TIP=0 and long UTF-8 names', () => {
    const zeroTip = toGcode(makeCam({ number: 2, diameter: 6, shape: 'roundover', radius: 2, tipDiameter: 0, name: 'Pointed roundover' }));
    expect(zeroTip).toContain('ROUNDOVER R=2 TIP=0');
    expect(parseToolInfo(zeroTip)).toEqual([
      { tool: 2, diameter: 6, roundoverRadius: 2, tipDiameter: 0, name: 'Pointed roundover', isFlat: false },
    ]);

    const longName = `R1.5 corner-rounding bit ⌀12.7 — ${'extra-long-description-'.repeat(4)}`;
    const withTip = toGcode(makeCam({ number: 3, diameter: 12.7, shape: 'roundover', radius: 1.5, tipDiameter: 3, name: longName }));
    expect(withTip).toContain('ROUNDOVER R=1.5 TIP=3');
    const encoder = new TextEncoder();
    for (const line of withTip.split('\n')) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(kMaxGcodeLine);
    }
    const parsedLong = parseToolInfo(withTip);
    expect(parsedLong).toHaveLength(1);
    expect(parsedLong[0]).toMatchObject({
      tool: 3,
      diameter: 12.7,
      roundoverRadius: 1.5,
      tipDiameter: 3,
      isFlat: false,
    });
  });

  it('parses external roundover tool tables without TIP= and scans all multi-program tool tables (first wins)', () => {
    const external = ['(Tools Table:)', '(T5 D=10 CR=0 ROUNDOVER R=3 - ZMIN=-3 - external roundover)'].join('\n');
    expect(parseToolInfo(external)).toEqual([{ tool: 5, diameter: 10, roundoverRadius: 3, name: 'external roundover', isFlat: false }]);

    const p1 = toGcode(makeCam({ number: 1, diameter: 6, name: 'flat end mill' }, 0));
    const p2 = toGcode(makeCam({ number: 2, diameter: 8, shape: 'roundover', radius: 2, tipDiameter: 4, name: 'R2 roundover' }, 18));
    const p3 = toGcode(makeCam({ number: 1, diameter: 6, name: 'duplicate flat bit' }, 0));
    const p4 = toGcode(makeCam({ number: 4, diameter: 6, shape: 'ball', name: 'ball end mill' }, 16));
    const combined = [p1, p2, p3, p4].join('\n');
    expect(parseToolInfo(combined)).toEqual([
      { tool: 1, diameter: 6, name: 'flat end mill', isFlat: true },
      { tool: 2, diameter: 8, roundoverRadius: 2, tipDiameter: 4, name: 'R2 roundover', isFlat: false },
      { tool: 4, diameter: 6, cornerRadius: 3, name: 'ball end mill', isFlat: false },
    ]);
  });
});
