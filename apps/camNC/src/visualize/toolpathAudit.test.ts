import { describe, expect, it } from 'vitest';
import { ParsedToolpath, parseGCode } from './gcodeParsing';
import { auditGcodeSafety, auditToolpath, formatAuditDuration, inferZeroAtFromGcode } from './toolpathAudit';

describe('formatAuditDuration', () => {
  it('formats seconds, minutes, and hours cleanly', () => {
    expect(formatAuditDuration(0)).toBe('0s');
    expect(formatAuditDuration(0.2)).toBe('<1s');
    expect(formatAuditDuration(42)).toBe('42s');
    expect(formatAuditDuration(84)).toBe('1m 24s');
    expect(formatAuditDuration(120)).toBe('2m');
    expect(formatAuditDuration(3725)).toBe('1h 2m');
  });
});

describe('auditToolpath', () => {
  it('returns null safely for missing or empty toolpaths', () => {
    expect(auditToolpath(null, 12)).toBeNull();
    expect(auditToolpath(undefined, 12)).toBeNull();
    expect(auditToolpath(new ParsedToolpath(), 12)).toBeNull();
    expect(auditToolpath({ getBounds: () => new ParsedToolpath().getBounds() } as ParsedToolpath, 12)).toBeNull();
  });

  it('audits a clean Z0=top program with tool info, timing, and zero false-positive rapids', () => {
    const gcode = [
      '(Tools Table:)',
      '(T1 D=3.175 - 1/8 flat)',
      'G21 G90 G94',
      'M3 S15000',
      'G0 X0 Y0 Z2',
      'G1 Z-6 F300',
      'G1 X40 F1200',
      'G1 Y30',
      'G0 Z5',
      'M5',
      'M30',
    ].join('\n');
    const tp = parseGCode(gcode);
    const audit = auditToolpath(tp, 12);

    expect(audit).not.toBeNull();
    expect(audit?.zeroAt).toBe('top');
    expect(audit?.tools).toHaveLength(1);
    expect(audit?.tools[0]?.diameter).toBeCloseTo(3.175);
    expect(audit?.cutLengthMm).toBeCloseTo(78, 3);
    expect(audit?.rapidLengthMm).toBeGreaterThan(0);
    expect(audit?.plunges).toBe(1);
    expect(audit?.zLevelsCount).toBe(1);
    expect(audit?.estimatedSeconds).toBeGreaterThan(audit!.motionLowerBoundSeconds);
    expect(audit?.complete).toBe(true);
    expect(audit?.warnings).toEqual([]);
  });

  it('flags G0 rapid below stock top as an error for Z0=top', () => {
    const tp = parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG0 X20 Y20 Z-1\nG1 X40 F800\nM5');
    const audit = auditToolpath(tp, 12);
    expect(audit?.warnings.some(w => w.id === 'rapid-in-stock' && w.severity === 'error')).toBe(true);
  });

  it('supports Z0=bottom programs without false-positive rapids and catches low rapids below stockTop', () => {
    const ok = parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z15\nG1 Z2 F400\nG1 X30 F1000\nG0 Z15\nM5');
    const okAudit = auditToolpath(ok, 12);
    expect(okAudit?.zeroAt).toBe('bottom');
    expect(okAudit?.warnings).toEqual([]);

    const bad = parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z15\nG0 X10 Y10 Z8\nG1 Z2 F400\nG1 X30 F1000\nM5');
    const badAudit = auditToolpath(bad, 12);
    expect(badAudit?.zeroAt).toBe('bottom');
    expect(badAudit?.warnings.some(w => w.id === 'rapid-in-stock' && w.severity === 'error')).toBe(true);
  });

  it('surfaces too-deep as warn when stockHeight > 0', () => {
    const tp = parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG1 Z-14 F400\nG1 X20 F800\nM5');
    const audit = auditToolpath(tp, 10);
    expect(audit?.warnings).toContainEqual(expect.objectContaining({ id: 'too-deep', severity: 'warn' }));
  });

  it('skips rapid-in-stock and too-deep when stockHeight <= 0 or non-finite, while keeping bad-feed, line-too-long, and spindle-off', () => {
    const longLine = `G1 X10 F500 (${'a'.repeat(130)})`;
    const tp = parseGCode(`G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG0 X5 Z-1\nG1 Z-20 F20000\nM5\n${longLine}`);

    const zeroStock = auditToolpath(tp, 0);
    expect(zeroStock?.warnings.some(w => w.id === 'rapid-in-stock')).toBe(false);
    expect(zeroStock?.warnings.some(w => w.id === 'too-deep')).toBe(false);
    expect(zeroStock?.warnings.some(w => w.id === 'bad-feed' && w.severity === 'error')).toBe(true);
    expect(zeroStock?.warnings.some(w => w.id === 'line-too-long' && w.severity === 'error')).toBe(true);
    expect(zeroStock?.warnings.some(w => w.id === 'spindle-off' && w.severity === 'error')).toBe(true);

    // Negative / NaN stockHeight coerces to 0 and hits the same cached entry.
    expect(auditToolpath(tp, -5)).toBe(zeroStock);
    expect(auditToolpath(tp, Number.NaN)).toBe(zeroStock);
  });

  it('distinguishes manual-router programs (info) from M5 mid-cut spindle stops (error)', () => {
    const manual = parseGCode('G21 G90\nG0 X0 Y0 Z5\nG1 Z-2 F400\nG1 X30 F1000\nG0 Z5');
    const manualAudit = auditToolpath(manual, 12);
    expect(manualAudit?.warnings).toEqual([
      { id: 'manual-spindle', severity: 'info', message: 'No M3/M4 spindle command (manual router?)' },
    ]);

    const stoppedMidCut = parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG1 Z-2 F400\nM5\nG1 X30 F1000');
    const stoppedAudit = auditToolpath(stoppedMidCut, 12);
    expect(stoppedAudit?.warnings.some(w => w.id === 'spindle-off' && w.severity === 'error')).toBe(true);
    expect(stoppedAudit?.warnings.some(w => w.id === 'manual-spindle')).toBe(false);
  });

  it('emits G20/G91 warnings and skips mm-assumed spatial/feed checks while keeping line-too-long', () => {
    const longComment = `(${'x'.repeat(130)})`;
    const tp = parseGCode(`G20 G91\nG0 X0 Y0 Z1\nG0 X1 Z-0.1\nG1 X2 F10\n${longComment}`);
    const audit = auditToolpath(tp, 12);

    expect(audit?.warnings.map(w => ({ id: w.id, severity: w.severity }))).toEqual([
      { id: 'inch-units', severity: 'error' },
      { id: 'incremental-mode', severity: 'warn' },
      { id: 'line-too-long', severity: 'error' },
    ]);
  });

  it('caches results per (toolpath, coerced stockHeight) in WeakMap', () => {
    const tp = parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG1 Z-2 F500\nG1 X20\nM5');
    const first = auditToolpath(tp, 12);
    const second = auditToolpath(tp, 12);
    const otherStock = auditToolpath(tp, 18);

    expect(first).toBe(second);
    expect(otherStock).not.toBe(first);
  });

  it('handles partial { gcode } toolpath mocks without getBounds() gracefully', () => {
    const gcode = 'G21 G90\nM3 S12000\nG0 X0 Y0 Z15\nG0 X10 Y10 Z8\nG1 Z2 F400\nG1 X30 F1000\nM5';
    const partial = { gcode } as ParsedToolpath;
    const full = parseGCode(gcode);
    const partialAudit = auditToolpath(partial, 12);
    const fullAudit = auditToolpath(full, 12);

    expect(partialAudit?.zeroAt).toBe('bottom');
    expect(partialAudit?.warnings).toEqual(fullAudit?.warnings);
  });

  it('honors explicit zeroAtOverride and caches auto, top, and bottom independently', () => {
    // G0 Z8 is safe when Z0=top (stock top is Z0), but rapid-in-stock when Z0=bottom (stock top is Z12).
    const tp = parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z15\nG0 X10 Y10 Z8\nG1 Z2 F400\nG1 X30 F1000\nM5');

    const autoAudit = auditToolpath(tp, 12);
    const nullAudit = auditToolpath(tp, 12, null);
    const bottomAudit = auditToolpath(tp, 12, 'bottom');
    const topAudit = auditToolpath(tp, 12, 'top');

    expect(autoAudit?.zeroAt).toBe('bottom');
    expect(autoAudit?.warnings.some(w => w.id === 'rapid-in-stock' && w.severity === 'error')).toBe(true);
    expect(nullAudit).toBe(autoAudit);

    expect(bottomAudit?.zeroAt).toBe('bottom');
    expect(bottomAudit?.warnings.some(w => w.id === 'rapid-in-stock' && w.severity === 'error')).toBe(true);

    expect(topAudit?.zeroAt).toBe('top');
    expect(topAudit?.warnings.some(w => w.id === 'rapid-in-stock')).toBe(false);

    // Cache separation & hit identity across modes.
    expect(topAudit).not.toBe(bottomAudit);
    expect(topAudit).not.toBe(autoAudit);
    expect(bottomAudit).not.toBe(autoAudit);
    expect(auditToolpath(tp, 12, 'top')).toBe(topAudit);
    expect(auditToolpath(tp, 12, 'bottom')).toBe(bottomAudit);

    // Partial { gcode } mock without getBounds() also honors zeroAtOverride.
    const partial = { gcode: tp.gcode } as ParsedToolpath;
    expect(auditToolpath(partial, 12, 'top')?.zeroAt).toBe('top');
    expect(auditToolpath(partial, 12, 'top')?.warnings.some(w => w.id === 'rapid-in-stock')).toBe(false);
  });
});

describe('auditGcodeSafety', () => {
  it('flags G20, G91, and line-too-long even when checkMotionSafety is false', () => {
    const longLine = `G1 X10 (${'a'.repeat(130)})`;
    const warnings = auditGcodeSafety({
      gcode: `G20 G91\nG1 X10\n${longLine}`,
      checkMotionSafety: false,
    });
    expect(warnings.map(w => ({ id: w.id, severity: w.severity }))).toEqual([
      { id: 'inch-units', severity: 'error' },
      { id: 'incremental-mode', severity: 'warn' },
      { id: 'line-too-long', severity: 'error' },
    ]);
  });

  it('skips missing feed on G1 X10 when checkMotionSafety is false or stockHeight is omitted', () => {
    expect(auditGcodeSafety({ gcode: 'G1 X10' })).toEqual([]);
    expect(auditGcodeSafety({ gcode: 'G1 X10', checkMotionSafety: false })).toEqual([]);
    expect(auditGcodeSafety({ gcode: 'G1 X10', checkMotionSafety: true }).some(w => w.id === 'bad-feed' && w.severity === 'error')).toBe(
      true
    );
  });

  it('detects rapid-in-stock, bad-feed, and spindle-off vs manual router cleanly', () => {
    const rapidInStock = auditGcodeSafety({
      gcode: 'G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG0 X10 Z-1\nG1 X20 F800\nM5',
      stockHeight: 18,
    });
    expect(rapidInStock.some(w => w.id === 'rapid-in-stock' && w.severity === 'error')).toBe(true);

    const badFeed = auditGcodeSafety({
      gcode: 'G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG1 X20 F99999\nM5',
      stockHeight: 18,
    });
    expect(badFeed.some(w => w.id === 'bad-feed' && w.severity === 'error')).toBe(true);

    const spindleStopped = auditGcodeSafety({
      gcode: 'G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG1 Z-2 F400\nM5\nG1 X20 F800',
      stockHeight: 18,
    });
    expect(spindleStopped.some(w => w.id === 'spindle-off' && w.severity === 'error')).toBe(true);

    const manualRouter = auditGcodeSafety({
      gcode: 'G21 G90\nG0 X0 Y0 Z5\nG1 Z-2 F400\nG1 X20 F800',
      stockHeight: 18,
    });
    expect(manualRouter.some(w => w.id === 'spindle-off')).toBe(false);
  });

  it('handles empty/whitespace G-code, NaN/Infinity stockHeight, and 127-byte UTF-8 line boundaries cleanly', () => {
    const encoder = new TextEncoder();
    expect(auditGcodeSafety({ gcode: '', stockHeight: 12 })).toEqual([]);
    expect(auditGcodeSafety({ gcode: '   \n\t  ', stockHeight: 12 })).toEqual([]);
    expect(auditToolpath({ gcode: '   \n\t  ', getBounds: () => new ParsedToolpath().getBounds() } as ParsedToolpath, 12)).toBeNull();

    // NaN / Infinity stockHeight skips rapid-in-stock and too-deep while still catching bad-feed and line-too-long.
    const nanStock = auditGcodeSafety({
      gcode: 'G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG0 X5 Z-1\nG1 Z-50 F25000',
      stockHeight: Number.NaN,
    });
    expect(nanStock.some(w => w.id === 'rapid-in-stock')).toBe(false);
    expect(nanStock.some(w => w.id === 'too-deep')).toBe(false);
    expect(nanStock.some(w => w.id === 'bad-feed' && w.severity === 'error')).toBe(true);

    const infStock = auditGcodeSafety({
      gcode: 'G21 G90\nG0 X0 Y0 Z5\nG0 X5 Z-1\nG1 X10 F25000',
      stockHeight: Number.POSITIVE_INFINITY,
    });
    expect(infStock.some(w => w.id === 'rapid-in-stock')).toBe(false);
    expect(infStock.some(w => w.id === 'bad-feed' && w.severity === 'error')).toBe(true);

    // Exact 127-byte UTF-8 comment (62 * 2-byte 'ä' + 1 'a' + 2 parens = 127 bytes) passes; 128 bytes fails.
    const line127 = `(${'ä'.repeat(62)}a)`;
    const line128 = `(${'ä'.repeat(63)})`;
    expect(encoder.encode(line127).length).toBe(127);
    expect(encoder.encode(line128).length).toBe(128);
    expect(auditGcodeSafety({ gcode: `G21 G90\n${line127}`, checkMotionSafety: false })).toEqual([]);
    expect(auditGcodeSafety({ gcode: `G21 G90\n${line128}`, checkMotionSafety: false })).toEqual([
      expect.objectContaining({ id: 'line-too-long', severity: 'error' }),
    ]);

    expect(inferZeroAtFromGcode('', 12)).toBe('top');
    expect(inferZeroAtFromGcode('G0 Z15\nG1 Z2 F400', Number.NaN)).toBe('top');
    expect(inferZeroAtFromGcode('G0 Z15\nG1 Z2 F400', 12)).toBe('bottom');
    expect(inferZeroAtFromGcode('G0 Z5\nG1 Z-2 F400', 12)).toBe('top');
  });
});
