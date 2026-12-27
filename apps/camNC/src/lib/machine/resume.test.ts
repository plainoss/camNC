import { describe, expect, it } from 'vitest';
import { pauseHint } from './pauseHints';
import {
  buildResumeProgram,
  findRestartLine,
  parseProgram,
  passContaining,
  passStarts,
  programBounds,
  resumeWarnings,
  wcsOffsetNumber,
} from './resume';

// A small external CAM-style program: tool change, spindle on with a pause, two passes around a 20 x 10 rectangle.
const kJob = [
  '%',
  '(T1 D=3.175 CR=0 - ZMIN=-2 - flat end mill)',
  'G90 G94 G17',
  'G21',
  'T1 M6',
  'S18000 M3',
  'G54',
  'G0 X0 Y0',
  'G0 Z5',
  'G1 Z-1 F300', // 9: plunge
  'G1 X20 F1200', // 10
  'Y10', // 11
  'X0', // 12
  'Y0', // 13
  'Z-2 F300', // 14: second pass plunge
  'X20 F1200', // 15
  'Y10', // 16
  'X0', // 17
  'Y0', // 18
  'G0 Z5',
  'M5',
  'M30',
  '',
].join('\n');

const byteAfter = (gcode: string, line: number) =>
  new TextEncoder().encode(
    gcode
      .split('\n')
      .slice(0, line + 1)
      .join('\n') + '\n'
  ).length;

describe('parseProgram', () => {
  it('tracks the modal state and positions', () => {
    const program = parseProgram(kJob);
    const l16 = program.lines[16]!;
    expect(l16.before).toMatchObject({
      units: 'G21',
      distance: 'G90',
      motion: 'G1',
      feed: 1200,
      speed: 18000,
      spindle: 'M3',
      tool: 1,
      wcs: 'G54',
    });
    expect(l16.start).toEqual({ x: 20, y: 0, z: -2 });
    expect(l16.end).toEqual({ x: 20, y: 10, z: -2 });
    expect(l16.motion).toBe(true);
    expect(program.lines[20]!.motion).toBe(false);
  });

  it('converts inches and follows incremental moves', () => {
    const program = parseProgram('G20 G91\nG1 X1 F10\nX1\n');
    expect(program.lines[2]!.end.x).toBeCloseTo(50.8);
  });

  it('keeps the physical feed rate when the program changes units', () => {
    const program = parseProgram('G21 G1 X10 F254\nG20\nX1\nG21\nX30');
    expect(program.lines[2]!.before.feed).toBeCloseTo(10);
    expect(program.lines[4]!.before.feed).toBeCloseTo(254);
  });

  it('forgets axes moved in machine coordinates', () => {
    const program = parseProgram('G0 X1 Y2 Z3\nG53 G0 Z-1\nG0 X5\n');
    expect(program.lines[1]!.motion).toBe(false);
    expect(program.lines[2]!.start.z).toBeNaN();
    expect(program.lines[2]!.start.x).toBe(1);
  });

  it('samples arcs so that a point on the arc is close', () => {
    // Quarter circle from (10,0) to (0,10) around the origin.
    const program = parseProgram('G0 X10 Y0 Z-1\nG3 X0 Y10 I-10 J0 F500\nG0 Z5\nG0 X50\n');
    const onArc = { x: 10 * Math.cos(Math.PI / 4), y: 10 * Math.sin(Math.PI / 4), z: -1 };
    const restart = findRestartLine(program, 100, onArc);
    expect(restart).toEqual({ line: 1, distance: expect.closeTo(0, 1) });
  });

  it('samples R-format arcs on the right side', () => {
    const program = parseProgram('G0 X10 Y0 Z-1\nG2 X-10 Y0 R10 F500\n');
    // Clockwise from +X to -X goes through -Y.
    const ys = program.lines[1]!.path.map(p => p.y);
    expect(Math.min(...ys)).toBeCloseTo(-10, 0);
  });

  it('samples G18 (XZ) CW and CCW arcs with I/K and R', () => {
    const ccw = parseProgram('G18\nG0 X0 Y0 Z10\nG3 X0 Z-10 I0 K-10 F500\n');
    const cw = parseProgram('G18\nG0 X0 Y0 Z10\nG2 X0 Z-10 I0 K-10 F500\n');
    // Right-hand rule around +Y: from +Z to -Z, CCW (G3) passes through +X and CW (G2) through -X.
    expect(programBounds(ccw).max.x).toBeCloseTo(10, 0);
    expect(programBounds(ccw).min.x).toBeCloseTo(0, 1);
    expect(programBounds(cw).min.x).toBeCloseTo(-10, 0);
    expect(programBounds(cw).max.x).toBeCloseTo(0, 1);

    const rArc = parseProgram('G18\nG0 X0 Y0 Z10\nG3 X0 Z-10 R10 F500\n');
    expect(programBounds(rArc).max.x).toBeCloseTo(10, 0);
    const onG18Arc = { x: 10 * Math.sin(Math.PI / 4), y: 0, z: 10 * Math.cos(Math.PI / 4) };
    expect(findRestartLine(ccw, 100, onG18Arc)).toEqual({ line: 2, distance: expect.closeTo(0, 1) });
  });

  it('samples G19 (YZ) CW and CCW arcs with J/K and R', () => {
    const ccw = parseProgram('G19\nG0 X0 Y10 Z0\nG3 Y-10 Z0 J-10 K0 F500\n');
    const cw = parseProgram('G19\nG0 X0 Y10 Z0\nG2 Y-10 Z0 J-10 K0 F500\n');
    // Right-hand rule around +X: from +Y to -Y, CCW (G3) passes through +Z and CW (G2) through -Z.
    expect(programBounds(ccw).max.z).toBeCloseTo(10, 0);
    expect(programBounds(ccw).min.z).toBeCloseTo(0, 1);
    expect(programBounds(cw).min.z).toBeCloseTo(-10, 0);
    expect(programBounds(cw).max.z).toBeCloseTo(0, 1);

    const rArc = parseProgram('G19\nG0 X0 Y10 Z0\nG2 Y-10 Z0 R10 F500\n');
    expect(programBounds(rArc).min.z).toBeCloseTo(-10, 0);
    const onG19Arc = { x: 0, y: 10 * Math.cos(Math.PI / 4), z: 10 * Math.sin(Math.PI / 4) };
    expect(findRestartLine(ccw, 100, onG19Arc)).toEqual({ line: 2, distance: expect.closeTo(0, 1) });
  });

  it('detects full-circle G2/G3 near (-R, 0) straddling ±π and zero-axis G2 I10', () => {
    const straddleCcw = parseProgram('G0 X-10 Y0.00001 Z-1\nG3 X-10 Y-0.00001 I10 J-0.00001 F500\n');
    expect(programBounds(straddleCcw).max.x).toBeCloseTo(10, 0);
    expect(programBounds(straddleCcw).min.y).toBeCloseTo(-10, 0);
    expect(programBounds(straddleCcw).max.y).toBeCloseTo(10, 0);

    const straddleCw = parseProgram('G0 X-10 Y-0.00001 Z-1\nG2 X-10 Y0.00001 I10 J0.00001 F500\n');
    expect(programBounds(straddleCw).max.x).toBeCloseTo(10, 0);
    expect(programBounds(straddleCw).min.y).toBeCloseTo(-10, 0);
    expect(programBounds(straddleCw).max.y).toBeCloseTo(10, 0);

    const noAxis = parseProgram('G0 X-10 Y0 Z-1\nG2 I10 F500\n');
    expect(noAxis.lines[1]!.motion).toBe(true);
    expect(noAxis.lines[1]!.end).toEqual({ x: -10, y: 0, z: -1 });
    expect(programBounds(noAxis).max.x).toBeCloseTo(10, 0);
    expect(programBounds(noAxis).min.y).toBeCloseTo(-10, 0);
    expect(programBounds(noAxis).max.y).toBeCloseTo(10, 0);
  });

  it('does not treat non-modal G10/G4 lines as motion when arc mode is active', () => {
    const program = parseProgram('G0 X0 Y0 Z0\nG2 X10 Y0 I5 J0 F500\nG10 L2 P1 I5\nG4 P1\n');
    expect(program.lines[1]!.motion).toBe(true);
    expect(program.lines[2]!.motion).toBe(false);
    expect(program.lines[3]!.motion).toBe(false);
  });

  it('tracks wcsExplicit only once G54-G59 or G59.x appears', () => {
    const implicit = parseProgram('G21 G90\nG0 X0 Y0 Z5\n');
    expect(implicit.lines[0]!.before.wcs).toBe('G54');
    expect(implicit.lines[0]!.before.wcsExplicit).toBe(false);
    expect(implicit.lines[1]!.before.wcsExplicit).toBe(false);

    const switched = parseProgram('G21 G90\nG55\nG0 X0 Y0\nG59.2\nG1 X5 F300\n');
    expect(switched.lines[1]!.before).toMatchObject({ wcs: 'G54', wcsExplicit: false });
    expect(switched.lines[2]!.before).toMatchObject({ wcs: 'G55', wcsExplicit: true });
    expect(switched.lines[4]!.before).toMatchObject({ wcs: 'G59.2', wcsExplicit: true });
  });
});

describe('wcsOffsetNumber', () => {
  it('maps G54-G59 to P1-P6 and returns null for extended or invalid WCS', () => {
    expect(['G54', 'G55', 'G56', 'G57', 'G58', 'G59'].map(wcsOffsetNumber)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(wcsOffsetNumber(' g55 ')).toBe(2);
    for (const invalid of ['G59.1', 'G59.2', 'G59.3', 'G53', 'G92', 'G540', '']) {
      expect(wcsOffsetNumber(invalid)).toBeNull();
    }
  });
});

describe('findRestartLine', () => {
  const program = parseProgram(kJob);

  it('finds the move the tool was on, behind the read position', () => {
    // Planner read ahead to line 18, but the tool was half way along line 16 (second pass, X20 Y5).
    const percent = (byteAfter(kJob, 18) / program.totalBytes) * 100;
    expect(findRestartLine(program, percent, { x: 20, y: 5, z: -2 })).toEqual({ line: 16, distance: 0 });
  });

  it('tells the passes apart by depth', () => {
    const percent = (byteAfter(kJob, 18) / program.totalBytes) * 100;
    expect(findRestartLine(program, percent, { x: 20, y: 5, z: -1 })!.line).toBe(11);
  });

  it('does not look past what was read', () => {
    // Only up to line 12 was read: the second pass cannot be the restart point.
    const percent = (byteAfter(kJob, 12) / program.totalBytes) * 100;
    expect(findRestartLine(program, percent, { x: 20, y: 5, z: -2 })!.line).toBe(11);
  });

  it('prefers the earliest of equally close moves', () => {
    // (0,0,-2) is the end of line 14 (plunge) and the start of line 15: the earlier one re-cuts rather than skips.
    const percent = (byteAfter(kJob, 18) / program.totalBytes) * 100;
    expect(findRestartLine(program, percent, { x: 0, y: 0, z: -2 })!.line).toBe(14);
  });

  it('finds a post-G53 vertical plunge/rapid with finite distance and skips ramped/unknown-XY moves', () => {
    const toolChange = [
      'G21 G90 G17',
      'G0 X0 Y0 Z5',
      'G53 G0 Z0',
      'T2 M6',
      'S18000 M3',
      'G0 X30 Y40', // 5: XY move while Z is NaN
      'G0 Z5', // 6: vertical rapid down, start.z is NaN
      'G1 Z-2 F300', // 7: plunge
    ].join('\n');
    const parsed = parseProgram(toolChange);
    const restart = findRestartLine(parsed, 100, { x: 30, y: 40, z: 12 });
    expect(restart).not.toBeNull();
    expect(restart!.line).toBe(6);
    expect(Number.isFinite(restart!.distance)).toBe(true);
    expect(restart!.distance).toBe(0);

    // Ramped move after G53 (start.x !== end.x while start.z is NaN) is skipped, never yielding NaN distance.
    const rampedOnly = parseProgram('G21 G90 G17\nG0 X0 Y0 Z5\nG53 G0 Z0\nG0 X10 Y10\nG1 X20 Z-1 F300\n');
    const fallback = findRestartLine(rampedOnly, 100, { x: 20, y: 10, z: -1 });
    expect(fallback?.line).toBe(1);
    expect(Number.isFinite(fallback?.distance)).toBe(true);
  });
});

describe('buildResumeProgram', () => {
  const program = parseProgram(kJob);

  it('retracts, moves over the restart point, starts the spindle, plunges and continues', () => {
    const resume = buildResumeProgram(program, { line: 16, safeZMachine: -1, name: 'pocket' });
    const lines = resume.gcode.split('\n');
    expect(resume.preambleLines).toBe(11);
    expect(lines.slice(0, resume.preambleLines)).toEqual([
      '(camNC resume of pocket from line 17)',
      'G21 G90 G17 G94 G54',
      'G53 G0 Z-1',
      'G0 X20 Y0',
      'M0 (MSG,Resume: check the bit is clear and the right tool is in, then Resume)',
      'M3 S18000',
      'G4 P5',
      'G0 Z0',
      'G1 Z-2 F300',
      'G21 G90 G17 G94 F1200',
      '(camNC resume: original program continues)',
    ]);
    // `Y10` relied on the modal G1.
    expect(lines[resume.preambleLines]).toBe('G1 Y10');
    expect(lines.slice(resume.preambleLines + 1)).toEqual(kJob.split('\n').slice(17));
    expect(resume.start).toEqual({ x: 20, y: 0, z: -2 });
  });

  it('surfaces the resume checklist via pauseHint at the M0 line', () => {
    const resume = buildResumeProgram(program, { line: 16, safeZMachine: -1, name: 'pocket' });
    const lines = resume.gcode.split('\n');
    const m0Line = lines.findIndex(l => l.startsWith('M0 '));
    expect(m0Line).toBe(4);
    const totalBytes = new TextEncoder().encode(resume.gcode).length;
    const pctAtM0 = (byteAfter(resume.gcode, m0Line) / totalBytes) * 100;
    const hint = pauseHint(resume.gcode, pctAtM0);
    expect(hint?.line).toBe(m0Line + 1);
    expect(hint?.reason).toContain('Resume: check the bit is clear and the right tool is in, then Resume');
  });

  it('continues along the same path as the original', () => {
    const resume = buildResumeProgram(program, { line: 16, safeZMachine: -1 });
    const resumed = parseProgram(resume.gcode);
    const tail = (p: ReturnType<typeof parseProgram>, from: number) =>
      p.lines
        .slice(from)
        .filter(l => l.motion)
        .map(l => l.end);
    expect(tail(resumed, resume.preambleLines)).toEqual(tail(program, 16));
  });

  it('warns about a tool change before the restart point', () => {
    expect(resumeWarnings(program, 16)).toEqual([expect.stringContaining('T1 is in the spindle')]);
  });

  it('warns about G92 and incremental moves', () => {
    const p = parseProgram('G92 X0 Y0\nG91\nG1 X1 F100\nG1 X1\n');
    const warnings = resumeWarnings(p, 3);
    expect(warnings.some(w => w.includes('G92'))).toBe(true);
    expect(warnings.some(w => w.includes('G91'))).toBe(true);
  });

  it('refuses a restart where the position is unknown', () => {
    const p = parseProgram('G0 X1 Y1 Z1\nG28\nG1 X5 F100\n');
    expect(() => buildResumeProgram(p, { line: 2, safeZMachine: -1 })).toThrow(/not known/);
  });

  it('allows vertical XY-stationary G90 restarts after G53/G28/G30 and keeps ramped, helical, G91, or unknown-XY moves refused', () => {
    const afterG53 = parseProgram(
      ['G21 G90 G17', 'G0 X0 Y0 Z5', 'G53 G0 Z0', 'T2 M6', 'S18000 M3', 'G0 X30 Y40', 'G1 Z-2 F300', 'G1 X50 F1200'].join('\n')
    );
    const resumePlunge = buildResumeProgram(afterG53, { line: 6, safeZMachine: -1 });
    expect(resumePlunge.start).toEqual({ x: 30, y: 40, z: -2 });
    expect(resumePlunge.gcode.split('\n').slice(0, resumePlunge.preambleLines)).toContain('G0 Z0');
    expect(resumePlunge.gcode.split('\n').slice(0, resumePlunge.preambleLines)).toContain('G1 Z-2 F300');

    // Horizontal move after post-G53 vertical plunge inherits that plunge's F300 feed rather than F1200.
    const resumeCut = buildResumeProgram(afterG53, { line: 7, safeZMachine: -1 });
    expect(resumeCut.gcode.split('\n').slice(0, resumeCut.preambleLines)).toContain('G1 Z-2 F300');

    // G28 followed by G90 XY positioning then vertical rapid/plunge works.
    const afterG28 = parseProgram('G21 G90 G17\nG1 Z-1 F250\nG28\nG90 G0 X12 Y15\nG0 Z5\nG1 Z-1 F250\n');
    expect(buildResumeProgram(afterG28, { line: 4, safeZMachine: -1 }).start).toEqual({ x: 12, y: 15, z: 5 });
    const directG28Plunge = parseProgram('G21 G90 G17\nG28\nG90 G0 X12 Y15\nG1 Z-1 F250\n');
    expect(buildResumeProgram(directG28Plunge, { line: 3, safeZMachine: -1 }).start).toEqual({ x: 12, y: 15, z: -1 });

    // Ramped, helical (even full-circle), G91, and unknown-XY moves while Z or XY is NaN remain refused.
    const ramped = parseProgram('G21 G90 G17\nG0 X0 Y0 Z5\nG53 G0 Z0\nG1 X10 Z-1 F300\n');
    expect(() => buildResumeProgram(ramped, { line: 3, safeZMachine: -1 })).toThrow(/not known/);

    const helical = parseProgram('G21 G90 G17\nG0 X10 Y0 Z5\nG53 G0 Z0\nG2 X10 Y0 Z-1 I-10 J0 F300\n');
    expect(() => buildResumeProgram(helical, { line: 3, safeZMachine: -1 })).toThrow(/not known/);

    const incremental = parseProgram('G21 G90 G17\nG0 X10 Y10 Z5\nG53 G0 Z0\nG91 G1 Z-1 F300\n');
    expect(() => buildResumeProgram(incremental, { line: 3, safeZMachine: -1 })).toThrow(/not known/);

    const unknownXy = parseProgram('G21 G90 G17\nG0 X10 Y10 Z5\nG30\nG1 Z-1 F300\n');
    expect(() => buildResumeProgram(unknownXy, { line: 3, safeZMachine: -1 })).toThrow(/not known/);
  });

  it('clamps plunge approach Z to maxWorkZ and omits G0 Z when headroom is <= 1e-6', () => {
    const p = parseProgram('G21 G90 G17\nG0 X0 Y0 Z41\nG1 Z40 F300\n');
    // Clamped from 41 + 2 = 43 down to maxWorkZ = 42.
    const clamped = buildResumeProgram(p, { line: 2, safeZMachine: 2, maxWorkZ: 42 });
    const clampedPreamble = clamped.gcode.split('\n').slice(0, clamped.preambleLines);
    expect(clampedPreamble).toContain('G0 Z42');
    expect(clampedPreamble).toContain('G1 Z41 F300');

    // Zero or negative headroom above resumeZ: omit G0 Z entirely.
    const zeroHeadroom = buildResumeProgram(p, { line: 2, safeZMachine: 2, maxWorkZ: 41 });
    const zeroPreamble = zeroHeadroom.gcode.split('\n').slice(0, zeroHeadroom.preambleLines);
    expect(zeroPreamble.some(l => l.startsWith('G0 Z'))).toBe(false);
    expect(zeroPreamble).toContain('G1 Z41 F300');

    const negativeHeadroom = buildResumeProgram(p, { line: 2, safeZMachine: 2, maxWorkZ: 40 });
    const negPreamble = negativeHeadroom.gcode.split('\n').slice(0, negativeHeadroom.preambleLines);
    expect(negPreamble.some(l => l.startsWith('G0 Z'))).toBe(false);
    expect(negPreamble).toContain('G1 Z41 F300');
  });

  it('includes the resume moves in the bounds', () => {
    const resume = buildResumeProgram(program, { line: 16, safeZMachine: -1 });
    const bounds = programBounds(parseProgram(resume.gcode));
    expect(bounds.min).toEqual({ x: 0, y: 0, z: -2 });
    expect(bounds.max.x).toBe(20);
  });

  it('uses the feed on the restart line for the first cutting move', () => {
    const program = parseProgram('G21 G90\nG0 X10 Y20 Z5\nG1 Z-1 F300\nX30 F1200');
    const resume = buildResumeProgram(program, { line: 2, safeZMachine: -1 });
    expect(resume.gcode.split('\n').slice(0, resume.preambleLines)).toContain('G1 Z5 F300');
  });

  it('converts the first cutting feed to mm when the restart line sets inches', () => {
    const program = parseProgram('G21 G90\nG0 X10 Y20 Z5\nG20 G1 Z-0.1 F10');
    const resume = buildResumeProgram(program, { line: 2, safeZMachine: -1 });
    expect(resume.gcode.split('\n').slice(0, resume.preambleLines)).toContain('G1 Z5 F254');
  });

  it.each([
    { first: 'G21 G1 Z-1 F254', rest: 'G20\nG1 X1 F20', feed: 254 },
    { first: 'G20 G1 Z-0.1 F10', rest: 'G21\nG1 X30 F500', feed: 254 },
  ])('keeps the last plunge feed in its own units: $first', ({ first, rest, feed }) => {
    const program = parseProgram(`G90\nG0 X0 Y0 Z5\n${first}\n${rest}`);
    const resume = buildResumeProgram(program, { line: 4, safeZMachine: -1 });
    const plunge = resume.gcode
      .split('\n')
      .slice(0, resume.preambleLines)
      .find(line => line.startsWith('G1 Z'));
    expect(plunge).toMatch(new RegExp(` F${feed}$`));
  });

  it.each(['G1 Z-1', 'G1 Z-1 F0', 'G93 G1 Z-1 F10'])('refuses an unknown or unusable plunge feed: %s', move => {
    const program = parseProgram(`G21 G90\nG0 X0 Y0 Z5\n${move}`);
    expect(() => buildResumeProgram(program, { line: 2, safeZMachine: -1 })).toThrow(/known.*feed rate/);
  });

  it('caps long and multibyte UTF-8 job-name header comments at <= 127 UTF-8 bytes', () => {
    const encoder = new TextEncoder();
    const longAscii = 'a'.repeat(160);
    const resumeAscii = buildResumeProgram(program, { line: 16, safeZMachine: -1, name: longAscii });
    for (const l of resumeAscii.gcode.split('\n')) {
      expect(encoder.encode(l).length).toBeLessThanOrEqual(127);
    }

    const multibyte = `${'ä'.repeat(50)}${'🔥'.repeat(30)}(bad);comment\nnext`;
    const resumeUtf8 = buildResumeProgram(program, { line: 16, safeZMachine: -1, name: multibyte });
    const header = resumeUtf8.gcode.split('\n')[0]!;
    expect(encoder.encode(header).length).toBeLessThanOrEqual(127);
    expect(header.startsWith('(camNC resume of ')).toBe(true);
    expect(header.endsWith(' from line 17)')).toBe(true);
    // No inner parentheses, semicolons, or unpaired surrogates.
    expect(header.slice(1, -1)).not.toMatch(/[();]/);
    expect(() => decodeURIComponent(encodeURIComponent(header))).not.toThrow();
  });

  it('uses the most recent helical or ramped descent feed instead of horizontal cutting feed', () => {
    const helical = parseProgram(
      [
        'G21 G90 G17',
        'G0 X0 Y0 Z5',
        'G1 Z-1 F200', // earlier operation plunge
        'G1 X20 F1200',
        'G0 Z5',
        'G3 X10 Y0 Z-3 I-5 J0 F420', // latest helical entry
        'G1 X60 F1800', // 6: fast horizontal cut
        'G0 Z5', // 7: rapid after helical cut
      ].join('\n')
    );
    const resumeCut = buildResumeProgram(helical, { line: 6, safeZMachine: -1 });
    expect(resumeCut.gcode.split('\n').slice(0, resumeCut.preambleLines)).toContain('G1 Z-3 F420');
    const resumeRapid = buildResumeProgram(helical, { line: 7, safeZMachine: -1 });
    expect(resumeRapid.gcode.split('\n').slice(0, resumeRapid.preambleLines)).toContain('G1 Z-3 F420');

    const ramped = parseProgram('G21 G90 G17\nG0 X0 Y0 Z5\nG1 X20 Y0 Z-3 F420\nG1 X60 F1800\n');
    const resumeRamp = buildResumeProgram(ramped, { line: 3, safeZMachine: -1 });
    expect(resumeRamp.gcode.split('\n').slice(0, resumeRamp.preambleLines)).toContain('G1 Z-3 F420');

    const helicalG2 = parseProgram('G21 G90 G17\nG0 X10 Y0 Z5\nG2 X10 Y0 Z-2 I-10 J0 F360\nG0 Z5\n');
    const resumeG2 = buildResumeProgram(helicalG2, { line: 3, safeZMachine: -1 });
    expect(resumeG2.gcode.split('\n').slice(0, resumeG2.preambleLines)).toContain('G1 Z-2 F360');
  });
});

// Shaped like camNC's own CAM output (packages/cam toGcode): OP and PASS markers, retract passes and a linked pass.
const kCamJob = [
  'G21 G90 G17', // 0
  'G0 Z5', // 1
  'M0 (MSG Turn ON spindle 18000RPM)', // 2
  '(OP 1/2 left: Outline 1 - T1 D=3.175)', // 3
  '(PASS 1/2 Z-1)', // 4
  'G0 X0 Y0', // 5
  'Z1', // 6
  'G1 Z-1 F300', // 7: first cut of pass 1
  'X20 F1200', // 8
  'Y10', // 9
  '(PASS 2/2 Z-2)', // 10
  'G1 X20 Y10 Z-2 F300', // 11: linked straight down
  'X0 F1200', // 12
  'Y0', // 13
  '(OP 2/2 Pocket 1 z=3.8 - T1 D=3.175)', // 14
  '(PASS 1/1 Z-0.5)', // 15
  'G0 Z2', // 16
  'X5 Y5', // 17
  'Z1', // 18
  'G1 Z-0.5 F300', // 19
  'X6 F1200', // 20
  'G0 Z5', // 21
  'X0 Y0', // 22
  '',
].join('\n');

describe('passStarts', () => {
  const program = parseProgram(kCamJob);
  const passes = passStarts(program);

  it('lists the passes with the first cutting move of each', () => {
    expect(passes).toEqual([
      { op: 1, opCount: 2, opName: 'left: Outline 1', pass: 1, passCount: 2, z: -1, markerLine: 4, line: 7 },
      { op: 1, opCount: 2, opName: 'left: Outline 1', pass: 2, passCount: 2, z: -2, markerLine: 10, line: 11 },
      { op: 2, opCount: 2, opName: 'Pocket 1 z=3.8', pass: 1, passCount: 1, z: -0.5, markerLine: 15, line: 19 },
    ]);
  });

  it('finds nothing in a program without markers', () => {
    expect(passStarts(parseProgram(kJob))).toEqual([]);
  });

  it('finds the pass a line belongs to', () => {
    expect(passContaining(passes, 2)).toBe(-1);
    expect(passContaining(passes, 4)).toBe(0);
    expect(passContaining(passes, 9)).toBe(0);
    expect(passContaining(passes, 12)).toBe(1);
    // The final retract belongs to the last pass.
    expect(passContaining(passes, 22)).toBe(2);
  });

  it('resumes at a pass start with that pass’s first move', () => {
    for (const pass of passes) {
      const resume = buildResumeProgram(program, { line: pass.line, safeZMachine: -1 });
      const lines = resume.gcode.split('\n');
      expect(resume.start).toEqual(program.lines[pass.line]!.start);
      expect(lines[resume.preambleLines]).toBe(program.lines[pass.line]!.raw);
      expect(lines.slice(resume.preambleLines + 1)).toEqual(kCamJob.split('\n').slice(pass.line + 1));
    }
    // The pocket's opening rapids are left to the resume moves: it goes down over X5 Y5, just above the material.
    expect(buildResumeProgram(program, { line: passes[2]!.line, safeZMachine: -1 }).start).toEqual({ x: 5, y: 5, z: 1 });
    // The linked pass starts where the previous one ended.
    expect(buildResumeProgram(program, { line: passes[1]!.line, safeZMachine: -1 }).start).toEqual({ x: 20, y: 10, z: -1 });
  });
});

describe('resuming a camNC CAM program', () => {
  // What the CAM emits now: a confirm pause, M3 with a dwell, passes, then M5 and M30.
  const gcode = [
    '(camNC CAM)',
    '(X0 Y0 = lower left corner of board A, 600 x 300 mm. Z0 = stock bottom)',
    'G21 G90 G94 G17',
    'G0 Z13',
    'M0 (MSG Spindle starts at 15000 RPM next. Manual spindle: turn it on now)',
    'M3 S15000',
    'G4 P3',
    '(OP 1/1 Outline - T1 D=3.175)',
    '(PASS 1/2 Z4)',
    'G0 X0 Y0',
    'Z9',
    'G1 Z4 F480',
    'X20 F1800',
    '(PASS 2/2 Z0)',
    'G1 Z0 F480',
    'X0 F1800',
    'G0 Z13',
    'M5',
    'X0 Y0',
    'M30',
    '',
  ].join('\n');

  it('starts the spindle again before plunging and keeps the program end', () => {
    const program = parseProgram(gcode);
    const [, second] = passStarts(program);
    const resume = buildResumeProgram(program, { line: second!.line, safeZMachine: -1 });
    const lines = resume.gcode.split('\n');
    const m3 = lines.indexOf('M3 S15000');
    expect(m3).toBeGreaterThan(0);
    expect(m3).toBeLessThan(resume.preambleLines);
    expect(lines.slice(-4)).toEqual(['M5', 'X0 Y0', 'M30', '']);
    expect(resume.warnings).toEqual([]);
  });

  it('sets a plunge feed before restarting the first pass', () => {
    const program = parseProgram(gcode);
    const [first] = passStarts(program);
    const resume = buildResumeProgram(program, { line: first!.line, safeZMachine: -1 });
    expect(resume.gcode.split('\n').slice(0, resume.preambleLines)).toContain('G1 Z9 F480');
  });
});
