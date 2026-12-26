import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DepthPanel } from './DepthPanel';
import { useDepthView } from './depthViewStore';
import { parseGCode } from './gcodeParsing';

const store = vi.hoisted(() => ({
  stockHeight: 0,
  stockHeightCheck: null as 'previous' | 'guessed' | null,
  hasCamera: false,
  setStockHeight: (height: number) => {
    store.stockHeight = height;
    store.stockHeightCheck = null;
  },
  confirmStockHeight: () => {
    store.stockHeightCheck = null;
  },
}));

vi.mock('@/store/store', () => ({
  useStore: (selector: (state: typeof store) => unknown) => selector(store),
  useIsCameraReady: () => store.hasCamera,
}));

afterEach(() => {
  cleanup();
  store.stockHeight = 0;
  store.stockHeightCheck = null;
  store.hasCamera = false;
  useDepthView.setState({ selected: null, hover: null, videoEnabled: true, zeroAt: null, simEnabled: false, toolShape: 'auto' });
});

describe('DepthPanel Z0 override propagation', () => {
  it('clears guessed-bottom rapid-in-stock alert when user switches Z0 to Top and restores on Use guess', () => {
    store.stockHeight = 12;
    const tp = parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z15\nG0 X10 Y10 Z8\nG1 Z2 F400\nG1 X30 F1000\nM5');

    render(<DepthPanel toolpath={tp} />);

    expect(screen.getByRole('button', { name: 'Bottom', pressed: true })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/rapid/i);
    expect(screen.queryByText(/below/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Top' }));
    expect(useDepthView.getState().zeroAt).toBe('top');
    expect(screen.getByRole('button', { name: 'Top', pressed: true })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Use guess (bottom)' }));
    expect(useDepthView.getState().zeroAt).toBeNull();
    expect(screen.getByRole('button', { name: 'Bottom', pressed: true })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/rapid/i);
  });

  it('updates both auditErrors and belowStock readout together when user overrides guessed Top to Bottom', () => {
    store.stockHeight = 12;
    const tp = parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z15\nG0 X10 Y10 Z8\nG1 Z-1.5 F400\nG1 X20 F1000\nM5');

    render(<DepthPanel toolpath={tp} />);

    expect(screen.getByRole('button', { name: 'Top', pressed: true })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/below/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Bottom' }));
    expect(useDepthView.getState().zeroAt).toBe('bottom');
    expect(screen.getByRole('button', { name: 'Bottom', pressed: true })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/rapid/i);
    expect(screen.getByText('1.50mm below Z0')).toBeTruthy();
  });
});
