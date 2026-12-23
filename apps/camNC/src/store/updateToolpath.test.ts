import { afterEach, describe, expect, it } from 'vitest';
import { useStore } from './store';

afterEach(() => {
  useStore.setState(useStore.getInitialState(), true);
});

describe('store updateToolpath validation', () => {
  it('throws and preserves the existing toolpath when G-code has no motion segments', () => {
    useStore.getState().updateToolpath('(Tools Table:)\n(T1 D=6 CR=0 - ZMIN=-2 - flat end mill)\nG0 X10 Y10 Z5\nG1 Z-2 F200\n', 'valid.nc');
    const before = useStore.getState();

    expect(() => useStore.getState().updateToolpath('', 'empty.nc')).toThrow(/No toolpath motion/i);
    expect(() => useStore.getState().updateToolpath('NOT VALID GCODE !@#', 'corrupt.nc')).toThrow(/No toolpath motion/i);

    const after = useStore.getState();
    expect(after.toolpath).toBe(before.toolpath);
    expect(after.toolpathName).toBe('valid.nc');
    expect(after.toolDiameter).toBe(6);
  });
});
