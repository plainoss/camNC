import { afterEach, describe, expect, it } from 'vitest';
import { useStore } from './store';

afterEach(() => {
  useStore.setState(useStore.getInitialState(), true);
});

describe('useStore.updateToolpath', () => {
  it('hydrates stockHeight from (Stock: W x H x T mm) on Z0=bottom programs', () => {
    const gcode = [
      '(camNC CAM)',
      '(Stock: 400 x 300 x 18.5 mm)',
      '(X0 Y0 = lower left corner of the stock. Z0 = stock bottom)',
      '( Tools Table:)',
      '(  T1 D=6 CR=0 - ZMIN=0 - flat end mill )',
      'G21 G90',
      'G0 X0 Y0 Z23.5',
      'G1 Z12 F400',
      'G1 X40 F1000',
      'G0 Z23.5',
    ].join('\n');

    useStore.getState().updateToolpath(gcode, 'camnc.gcode');

    const state = useStore.getState();
    expect(state.stockHeight).toBe(18.5);
    expect(state.stockHeightCheck).toBe('guessed');
    expect(state.toolDiameter).toBe(6);
    expect(state.toolpathName).toBe('camnc.gcode');
  });

  it('keeps previous stockHeight and marks stockHeightCheck="previous" when no header or deep cut exists', () => {
    useStore.setState({ stockHeight: 15, toolDiameter: 3 });

    useStore.getState().updateToolpath('G21 G90\nG0 X0 Y0 Z20\nG1 Z10 F400\nG1 X20', 'plain.gcode');

    const state = useStore.getState();
    expect(state.stockHeight).toBe(15);
    expect(state.stockHeightCheck).toBe('previous');
    expect(state.toolDiameter).toBe(3);
  });

  it('ignores (Stock: ...) header in G20 inch programs', () => {
    useStore.setState({ stockHeight: 12 });

    useStore.getState().updateToolpath('(Stock: 400 x 300 x 18 mm)\nG20 G90\nG0 X0 Y0 Z1\nG1 Z0.2 F20', 'inch.gcode');

    const state = useStore.getState();
    expect(state.stockHeight).toBe(12);
    expect(state.stockHeightCheck).toBe('previous');
  });

  it('updates toolDiameter for V-bit, ball-end, roundover, and flat tools, while ignoring invalid diameters', () => {
    useStore.getState().updateToolpath('(Tools Table:)\n(T1 D=6.35 CR=0 TAPER=45deg - ZMIN=-2 - 90 deg V-bit)\nG21\nG0 X0', 'vbit.gcode');
    expect(useStore.getState().toolDiameter).toBe(6.35);

    useStore.getState().updateToolpath('(Tools Table:)\n(T2 D=8 CR=4 - ZMIN=-4 - ball end mill)\nG21\nG0 X0', 'ball.gcode');
    expect(useStore.getState().toolDiameter).toBe(8);

    useStore
      .getState()
      .updateToolpath('(Tools Table:)\n(T3 D=10 CR=0 ROUNDOVER R=3 TIP=4 - ZMIN=-3 - roundover bit)\nG21\nG0 X0', 'roundover.gcode');
    expect(useStore.getState().toolDiameter).toBe(10);

    useStore.getState().updateToolpath('(Tools Table:)\n(T4 D=0 CR=0 - ZMIN=-1 - invalid tool)\nG21\nG0 X0', 'invalid.gcode');
    expect(useStore.getState().toolDiameter).toBe(10);
  });
});
