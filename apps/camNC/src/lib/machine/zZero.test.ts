import { afterEach, describe, expect, it } from 'vitest';
import { setDemoModeForTest } from '../demo/demo-mode';
import {
  clearZZero,
  commandSetsZZero,
  formatWcoZ,
  formatZZeroAge,
  kZZeroMaxAgeMs,
  loadZZero,
  resolveZZeroTier,
  saveZZero,
  zZeroSourceLabel,
} from './zZero';

afterEach(() => {
  localStorage.clear();
  setDemoModeForTest(false);
});

describe('commandSetsZZero', () => {
  it('matches commands that probe or set Z zero', () => {
    expect(commandSetsZZero('G21\nG38.2 Z-20 F100\nG0 Z5')).toBe(true);
    expect(commandSetsZZero('G10 L20 P0 Z0.5')).toBe(true);
    expect(commandSetsZZero('g10 l2 p1 z-85.07')).toBe(true);
    expect(commandSetsZZero('G10L20P0Z0')).toBe(true);
    expect(commandSetsZZero('G92 Z0')).toBe(true);
  });

  it('ignores XY-only commands, comments, and G92.1 resets', () => {
    expect(commandSetsZZero('G10 L2 P0 X100 Y200')).toBe(false);
    expect(commandSetsZZero('G10 L20 P0 X0 Y0')).toBe(false);
    expect(commandSetsZZero('G92.1')).toBe(false);
    expect(commandSetsZZero('G92.2 Z0')).toBe(false);
    expect(commandSetsZZero('(G38.2 Z-20 F100)\n; G10 L20 P0 Z0\nG0 Z5')).toBe(false);
    expect(commandSetsZZero('G38.2 X10 F100')).toBe(false);
  });
});

describe('Z zero storage', () => {
  it('saves, loads, and clears records per host', () => {
    const now = 1_700_000_000_000;
    saveZZero('cnc.local', { wcoZ: -85.07, at: now - 5_000, source: 'probe' });
    expect(loadZZero('cnc.local', now)).toEqual({ wcoZ: -85.07, at: now - 5_000, source: 'probe' });
    expect(loadZZero('other.local', now)).toBeNull();
    clearZZero('cnc.local');
    expect(loadZZero('cnc.local', now)).toBeNull();
  });

  it('rejects expired or corrupted records', () => {
    const now = 1_700_000_000_000;
    saveZZero('cnc.local', { wcoZ: -10, at: now - kZZeroMaxAgeMs - 1, source: 'probe' });
    expect(loadZZero('cnc.local', now)).toBeNull();

    localStorage.setItem('camnc-z-zero:cnc.local', '{not json');
    expect(loadZZero('cnc.local', now)).toBeNull();

    localStorage.setItem('camnc-z-zero:cnc.local', JSON.stringify({ wcoZ: -10, at: now, source: 'bogus' }));
    expect(loadZZero('cnc.local', now)).toBeNull();
  });

  it('does not persist in demo mode', () => {
    setDemoModeForTest(true);
    saveZZero('cnc.local', { wcoZ: -20, at: 1_700_000_000_000, source: 'probe' });
    setDemoModeForTest(false);
    expect(loadZZero('cnc.local', 1_700_000_000_100)).toBeNull();
  });
});

describe('resolveZZeroTier', () => {
  it('returns verified when zZeroedAt or gcodeSetsZ is present', () => {
    expect(resolveZZeroTier({ zZeroedAt: 123, gcodeSetsZ: false, wcoZ: 0, workKnown: true, invalidatedReason: 'bit-swap' })).toBe(
      'verified'
    );
    expect(resolveZZeroTier({ zZeroedAt: null, gcodeSetsZ: true, wcoZ: 0, workKnown: false, invalidatedReason: 'bit-swap' })).toBe(
      'verified'
    );
  });

  it('returns prior only for non-zero known WCO.z without invalidation', () => {
    expect(resolveZZeroTier({ zZeroedAt: null, gcodeSetsZ: false, wcoZ: -85.07, workKnown: true, invalidatedReason: null })).toBe('prior');
    expect(resolveZZeroTier({ zZeroedAt: null, gcodeSetsZ: false, wcoZ: -85.07, workKnown: false, invalidatedReason: null })).toBe(
      'needed'
    );
    expect(resolveZZeroTier({ zZeroedAt: null, gcodeSetsZ: false, wcoZ: 0, workKnown: true, invalidatedReason: null })).toBe('needed');
    expect(resolveZZeroTier({ zZeroedAt: null, gcodeSetsZ: false, wcoZ: -85.07, workKnown: true, invalidatedReason: 'bit-swap' })).toBe(
      'needed'
    );
  });
});

describe('formatting helpers', () => {
  it('formats relative age, source labels, and WCO Z', () => {
    const now = 1_700_000_000_000;
    expect(formatZZeroAge(now - 10_000, now)).toBe('just now');
    expect(formatZZeroAge(now - 2 * 60_000, now)).toBe('2m ago');
    expect(formatZZeroAge(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatZZeroAge(now - 25 * 3_600_000, now)).toBe('earlier');
    expect(zZeroSourceLabel('zero-here')).toBe('zeroed here');
    expect(zZeroSourceLabel(null)).toBe('set');
    expect(formatWcoZ(-85.07)).toBe('−85.07');
    expect(formatWcoZ(-0.001)).toBe('0.00');
  });
});
