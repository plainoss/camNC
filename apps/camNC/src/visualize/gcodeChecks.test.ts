import { describe, expect, it } from 'vitest';
import { detectGcodeModes, hasProbeOrZeroCommand } from './gcodeChecks';

describe('hasProbeOrZeroCommand', () => {
  it('detects probing moves', () => {
    expect(hasProbeOrZeroCommand('G21\nG38.2 Z-20 F100\nG0 Z5')).toBe(true);
  });

  it('detects setting a work offset', () => {
    expect(hasProbeOrZeroCommand('G10 L20 P0 Z0')).toBe(true);
    expect(hasProbeOrZeroCommand('g10 l2 p1 z0')).toBe(true);
  });

  it('returns false for plain toolpaths', () => {
    expect(hasProbeOrZeroCommand('G21\nG0 X0 Y0\nG1 Z-1 F100\nG100')).toBe(false);
  });
});

describe('detectGcodeModes', () => {
  it('ignores G20, G91, and M3 inside parenthesized or semicolon comments', () => {
    expect(
      detectGcodeModes(`
        (G20 inch comment and G91 incremental note)
        ; G91 G20 M3 S12000
        G21 G90 G91.1
        G0 X10 Y10
      `)
    ).toEqual({
      hasG20: false,
      hasG91: false,
      hasSpindleStart: false,
    });
  });

  it('does not false-positive on G91.1 arc center mode', () => {
    expect(detectGcodeModes('G21 G90 G91.1\nG2 X10 Y0 I5 J0 F500')).toEqual({
      hasG20: false,
      hasG91: false,
      hasSpindleStart: false,
    });
  });

  it('detects unspaced G20G90, zero-padded G020, and G91', () => {
    expect(detectGcodeModes('G20G90\nG0 X1')).toEqual({
      hasG20: true,
      hasG91: false,
      hasSpindleStart: false,
    });
    expect(detectGcodeModes('G020\nG91\nG1 X1 F10')).toEqual({
      hasG20: true,
      hasG91: true,
      hasSpindleStart: false,
    });
  });

  it('detects modal S + M3/M4 spindle starts and excludes M3 S0', () => {
    expect(detectGcodeModes('S15000\nM3\nG1 X10 F500')).toEqual({
      hasG20: false,
      hasG91: false,
      hasSpindleStart: true,
    });
    expect(detectGcodeModes('M3\nG1 X10 F500')).toEqual({
      hasG20: false,
      hasG91: false,
      hasSpindleStart: true,
    });
    expect(detectGcodeModes('M4 S12000\nG1 X10 F500')).toEqual({
      hasG20: false,
      hasG91: false,
      hasSpindleStart: true,
    });
    expect(detectGcodeModes('M3 S0\nG1 X10 F500')).toEqual({
      hasG20: false,
      hasG91: false,
      hasSpindleStart: false,
    });
    expect(detectGcodeModes('S0\nM3\nG1 X10 F500')).toEqual({
      hasG20: false,
      hasG91: false,
      hasSpindleStart: false,
    });
  });

  it('still reports hasSpindleStart when spindle is later stopped with M5', () => {
    expect(detectGcodeModes('M3 S12000\nG1 Z-1 F500\nM5\nG1 X20')).toEqual({
      hasG20: false,
      hasG91: false,
      hasSpindleStart: true,
    });
  });
});
