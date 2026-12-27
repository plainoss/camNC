import { useBedEdit } from '@/cam/machine/bedEdit';
import { useCamMachine } from '@/cam/machine/camMachine';
import { saveMachinePlacement } from '@/cam/machine/saveMachinePlacement';
import type { ManufacturingSnapshot } from '@/cam/machine/manufacturingSnapshot';
import { newBoard } from '@/cam/boards';
import { createDesignJob, getJob, saveJob } from '@/cam/jobDb';
import type { CncApi } from '@/lib/fluidnc/cnc-api';
import { setExistingCncApi } from '@/lib/fluidnc/machineInstance';
import { resetTraceBoundsState, traceBoundsState } from '@/lib/machine/traceBounds';
import { toast } from '@wbcnc/ui/components/sonner';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Box2, Box3, Vector2, Vector3 } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoundsInfo, BoundsInfoButton, formatToolSummary } from './BoundsInfo';
import { useDepthView } from './depthViewStore';
import { parseGCode } from './gcodeParsing';
import { getTimeAgoLocale } from './timeAgoLocale';
import { checkToolpathBedFit } from './toolpathTravel';

const pnpResult = vi.hoisted(() => ({ lastPnPTime: Date.now() - 120_000, lastReprojectionError: 0.2 }));
const camera = vi.hoisted(() => ({ ready: true }));
const traceSpies = vi.hoisted(() => ({
  traceJobBounds: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
  stopTraceJobBounds: vi.fn(),
}));
const placementMock = vi.hoisted(() => ({
  impl: null as ((...args: unknown[]) => Promise<void>) | null,
  calls: [] as unknown[][],
}));

vi.mock('@/cam/machine/saveMachinePlacement', async importOriginal => {
  const actual = await importOriginal<typeof import('@/cam/machine/saveMachinePlacement')>();
  return {
    ...actual,
    saveMachinePlacement: vi.fn((...args: Parameters<typeof actual.saveMachinePlacement>) => {
      placementMock.calls.push(args);
      return placementMock.impl ? placementMock.impl(...args) : actual.saveMachinePlacement(...args);
    }),
  };
});

vi.mock('@/lib/machine/traceBounds', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/machine/traceBounds')>();
  return {
    ...actual,
    traceJobBounds: (...args: unknown[]) => traceSpies.traceJobBounds(...args),
    stopTraceJobBounds: () => {
      traceSpies.stopTraceJobBounds();
      actual.stopTraceJobBounds();
    },
  };
});

interface MockStoreState {
  toolpath?: { getBounds: () => Box3; gcode?: string };
  stockHeight?: number;
  machineBounds?: Box2 | null;
  toolpathOffset?: Vector3;
  setToolpathOffset?: (offset: Vector3) => void;
}

const storeState = vi.hoisted<{ current: MockStoreState }>(() => ({
  current: { toolpath: undefined },
}));

vi.mock('@/store/store', () => ({
  useStore: (selector: (state: MockStoreState) => unknown) => selector(storeState.current),
  usePnPResult: () => pnpResult,
  useIsCameraReady: () => camera.ready,
}));
vi.mock('@tanstack/react-router', () => ({
  ClientOnly: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('./RecomputePnpButton', () => ({ RecomputePnpButton: () => null }));

afterEach(() => {
  cleanup();
  camera.ready = true;
  storeState.current = { toolpath: undefined };
  useCamMachine.setState(useCamMachine.getInitialState(), true);
  useBedEdit.setState(useBedEdit.getInitialState(), true);
  useDepthView.setState({ zeroAt: null });
  setExistingCncApi(null);
  resetTraceBoundsState();
  traceSpies.traceJobBounds.mockClear();
  traceSpies.stopTraceJobBounds.mockClear();
  placementMock.impl = null;
  placementMock.calls = [];
  vi.mocked(saveMachinePlacement).mockClear();
  vi.restoreAllMocks();
});

describe('relative-time locale', () => {
  it.each(['en-US@posix', 'en_US', ''])('falls back to English for invalid locale %s', language => {
    expect(getTimeAgoLocale(language)).toBe('en');
  });

  it('falls back to English when no browser locale is available', () => {
    expect(getTimeAgoLocale(undefined)).toBe('en');
  });

  it('preserves and canonicalizes valid non-English locales', () => {
    expect(getTimeAgoLocale('de-at')).toBe('de-AT');
  });
});

describe('BoundsInfo relative time', () => {
  it.each([
    { language: 'en-US@posix', expectedLocale: 'en' },
    { language: 'de-AT', expectedLocale: 'de-AT' },
  ])('renders real TimeAgo with browser locale $language', ({ language, expectedLocale }) => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue(language);
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue([language]);
    pnpResult.lastPnPTime = Date.now() - 120_000;

    const { container } = render(<BoundsInfo />);

    expect(container.querySelector('time')?.textContent).toBe(
      new Intl.RelativeTimeFormat(expectedLocale, { numeric: 'auto', style: 'long' }).format(-2, 'minute')
    );
  });
});

describe('BoundsInfo without a camera', () => {
  it('leaves out the camera pose, e.g. one saved before the camera was removed', () => {
    camera.ready = false;
    const { container } = render(<BoundsInfo />);
    expect(container.textContent).not.toContain('PnP');
    expect(container.textContent).toContain('No program loaded');
  });
});

describe('BoundsInfo travel bounds and quick placement', () => {
  it('shows placed bed bounds when toolpath fits inside machine bounds', () => {
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(10, 20, -2), new Vector3(110, 70, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(5, 10, 0),
      setToolpathOffset: vi.fn(),
    };

    const { container } = render(<BoundsInfo />);
    expect(container.textContent).toContain('X: [10.00, 110.00]');
    expect(container.textContent).toContain('Y: [20.00, 70.00]');
    expect(container.textContent).toContain('Z: [-2.00, 5.00]');
    expect(container.textContent).toContain('Size: 100 × 50 mm · ΔZ 7 mm');
    expect(container.textContent).toContain('Bed X: [15.00, 115.00]');
    expect(container.textContent).toContain('Bed Y: [30.00, 80.00]');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: /Move inside bed|Center on bed/ })).toBeNull();
  });

  it('shows overflow warning and moves toolpath inside bed on click while preserving Z', () => {
    const setToolpathOffset = vi.fn();
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(10, 20, -3), new Vector3(110, 70, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(-25, 40, 2.5),
      setToolpathOffset,
    };

    render(<BoundsInfo />);
    expect(screen.getByRole('alert').textContent).toContain('Out of machine travel by 15.0 mm');

    fireEvent.click(screen.getByRole('button', { name: 'Move inside bed' }));
    expect(setToolpathOffset).toHaveBeenCalledTimes(1);
    const updated = setToolpathOffset.mock.calls[0][0] as Vector3;
    expect(updated.x).toBe(-10);
    expect(updated.y).toBe(40);
    expect(updated.z).toBe(2.5);
  });

  it('offers Center on bed for oversized toolpaths and preserves Z', () => {
    const setToolpathOffset = vi.fn();
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(0, 0, -2), new Vector3(400, 100, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(10, 10, 4.5),
      setToolpathOffset,
    };

    render(<BoundsInfo />);
    expect(screen.getByRole('alert').textContent).toContain('Out of machine travel by 110.0 mm');

    fireEvent.click(screen.getByRole('button', { name: 'Center on bed' }));
    expect(setToolpathOffset).toHaveBeenCalledTimes(1);
    const updated = setToolpathOffset.mock.calls[0][0] as Vector3;
    expect(updated.x).toBe(-50);
    expect(updated.y).toBe(50);
    expect(updated.z).toBe(4.5);
  });

  it('handles empty Box3 bounds safely without warning or placement mutation', () => {
    const setToolpathOffset = vi.fn();
    storeState.current = {
      toolpath: { getBounds: () => new Box3() },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(0, 0, 0),
      setToolpathOffset,
    };

    const { container } = render(<BoundsInfo />);
    expect(container.textContent).not.toContain('Infinity');
    expect(container.textContent).not.toContain('Bed X');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(setToolpathOffset).not.toHaveBeenCalled();
  });

  it('disables placement action and guards click when setup is locked', () => {
    const setToolpathOffset = vi.fn();
    useCamMachine.setState({ preparingRun: true });
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(10, 20, -2), new Vector3(110, 70, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(-25, 40, 0),
      setToolpathOffset,
    };

    render(<BoundsInfo />);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Move inside bed' });
    expect(button.disabled).toBe(true);
    expect(button.title).toContain('Preparing a program');

    fireEvent.click(button);
    expect(setToolpathOffset).not.toHaveBeenCalled();
  });

  it('offers Center and Bed 0,0 quick placement buttons when inBounds and guards when locked', () => {
    const setToolpathOffset = vi.fn();
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(10, 20, -2), new Vector3(110, 70, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(5, 10, 3.25),
      setToolpathOffset,
    };

    const { rerender } = render(<BoundsInfo />);
    fireEvent.click(screen.getByRole('button', { name: 'Center' }));
    expect(setToolpathOffset).toHaveBeenCalledTimes(1);
    let updated = setToolpathOffset.mock.calls[0][0] as Vector3;
    expect(updated.x).toBe(90);
    expect(updated.y).toBe(55);
    expect(updated.z).toBe(3.25);

    fireEvent.click(screen.getByRole('button', { name: 'Bed 0,0' }));
    expect(setToolpathOffset).toHaveBeenCalledTimes(2);
    updated = setToolpathOffset.mock.calls[1][0] as Vector3;
    expect(updated.x).toBe(-10);
    expect(updated.y).toBe(-20);
    expect(updated.z).toBe(3.25);

    useCamMachine.setState({ preparingRun: true });
    rerender(<BoundsInfo />);
    const centerBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Center' });
    const originBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Bed 0,0' });
    expect(centerBtn.disabled).toBe(true);
    expect(originBtn.disabled).toBe(true);
    fireEvent.click(centerBtn);
    fireEvent.click(originBtn);
    expect(setToolpathOffset).toHaveBeenCalledTimes(2);
  });
});

describe('BoundsInfo program audit and indicator', () => {
  it('shows Program stats and non-alert info/warn checks without triggering alert role', () => {
    storeState.current = {
      toolpath: parseGCode('(Tools Table:)\n(T1 D=6 - 6mm flat)\nG21 G90\nG0 X0 Y0 Z5\nG1 Z-14 F400\nG1 X60 F1200\nG0 Z5'),
      stockHeight: 12,
    };

    const { container } = render(<BoundsInfo />);
    expect(container.textContent).toContain('Program');
    expect(container.textContent).toContain('Est. time:');
    expect(container.textContent).toContain('Cut:');
    expect(container.textContent).toContain('Rapid:');
    expect(container.textContent).toContain('Plunges: 1 · Z levels: 1');
    expect(container.textContent).toContain('T1 ⌀6mm');
    expect(container.textContent).toContain('Checks');
    expect(container.textContent).toContain('No M3/M4 spindle command');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('formats flat, V-bit, ball, and roundover tool summaries cleanly and shows them in Program stats', () => {
    expect(formatToolSummary({ tool: 1, diameter: 6, name: 'flat end mill', isFlat: true })).toBe('T1 ⌀6mm');
    expect(formatToolSummary({ tool: 2, diameter: 6, taper: 45, name: 'V-bit', isFlat: false })).toBe('T2 ⌀6mm 90° V');
    expect(formatToolSummary({ tool: 3, diameter: 6, cornerRadius: 3, name: 'ball end mill', isFlat: false })).toBe('T3 ⌀6mm ball');
    expect(formatToolSummary({ tool: 4, diameter: 6, roundoverRadius: 1, tipDiameter: 4, name: 'roundover bit', isFlat: false })).toBe(
      'T4 ⌀6mm R1 roundover'
    );

    storeState.current = {
      toolpath: parseGCode(
        [
          '(Tools Table:)',
          '(T1 D=6 CR=0 - ZMIN=-4 - flat end mill)',
          '(T2 D=6 CR=0 TAPER=45deg - ZMIN=-2 - 90 deg V-bit)',
          '(T3 D=6 CR=3 - ZMIN=-3 - ball end mill)',
          '(T4 D=6 CR=0 ROUNDOVER R=1 TIP=4 - ZMIN=-1 - roundover bit)',
          'G21 G90',
          'M3 S12000',
          'G0 X0 Y0 Z5',
          'G1 Z-2 F400',
          'G1 X30 F1000',
          'M5',
        ].join('\n')
      ),
      stockHeight: 12,
    };

    const { container } = render(<BoundsInfo />);
    expect(container.textContent).toContain('T1 ⌀6mm, T2 ⌀6mm 90° V, T3 ⌀6mm ball, T4 ⌀6mm R1 roundover');
    expect(container.textContent).toContain('Plunges: 1 · Z levels: 1');
  });

  it('displays fractional toolpath footprint and multi-pass plunge/Z-level counts', () => {
    storeState.current = {
      toolpath: parseGCode(
        [
          'G21 G90',
          'M3 S12000',
          'G0 X0 Y0 Z4.5',
          'G1 Z-2 F300',
          'G1 X40.5 Y0 F1000',
          'G0 Z4.5',
          'G0 X0 Y20.25',
          'G1 Z-4 F300',
          'G1 X40.5 Y20.25 F1000',
          'G0 Z4.5',
          'M5',
        ].join('\n')
      ),
      stockHeight: 12,
    };

    const { container } = render(<BoundsInfo />);
    expect(container.textContent).toContain('Size: 40.5 × 20.25 mm · ΔZ 8.5 mm');
    expect(container.textContent).toContain('Plunges: 2 · Z levels: 2');
  });

  it('uses role="alert" for error checks and shows badge on BoundsInfoButton', () => {
    storeState.current = {
      toolpath: parseGCode('G20 G90\nG0 X0 Y0 Z1\nG1 X2 F20'),
      stockHeight: 12,
    };

    render(<BoundsInfo />);
    expect(screen.getByRole('alert').textContent).toContain('Program uses inches (G20)');

    cleanup();
    render(<BoundsInfoButton />);
    expect(screen.getByTestId('bounds-info-badge').className).toContain('bg-error');
  });

  it('shows amber badge for warn-only audit and no badge for info-only or clean programs', () => {
    storeState.current = {
      toolpath: parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG1 Z-14 F400\nG1 X40 F1000\nM5'),
      stockHeight: 10,
    };
    const { rerender } = render(<BoundsInfoButton />);
    expect(screen.getByTestId('bounds-info-badge').className).toContain('bg-amber-400');

    storeState.current = {
      toolpath: parseGCode('G21 G90\nG0 X0 Y0 Z5\nG1 Z-2 F400\nG1 X40 F1000'),
      stockHeight: 12,
    };
    rerender(<BoundsInfoButton />);
    expect(screen.queryByTestId('bounds-info-badge')).toBeNull();
  });

  it('reacts to useDepthView zeroAt overrides in both BoundsInfo and BoundsInfoButton', () => {
    storeState.current = {
      toolpath: parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z15\nG0 X10 Y10 Z8\nG1 Z2 F400\nG1 X30 F1000\nM5'),
      stockHeight: 12,
    };

    render(<BoundsInfo />);
    expect(screen.getByRole('alert').textContent).toMatch(/rapid/i);

    act(() => useDepthView.getState().setZeroAt('top'));
    expect(screen.queryByRole('alert')).toBeNull();

    cleanup();
    useDepthView.setState({ zeroAt: null });
    render(<BoundsInfoButton />);
    expect(screen.getByTestId('bounds-info-badge').className).toContain('bg-error');

    act(() => useDepthView.getState().setZeroAt('top'));
    expect(screen.queryByTestId('bounds-info-badge')).toBeNull();

    // Guessed-top program overridden to bottom also surfaces error in BoundsInfo and BoundsInfoButton.
    cleanup();
    useDepthView.setState({ zeroAt: null });
    storeState.current = {
      toolpath: parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z8\nG0 X10 Y10 Z8\nG1 Z2 F400\nG1 X20 F1000\nM5'),
      stockHeight: 12,
    };

    render(<BoundsInfo />);
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => useDepthView.getState().setZeroAt('bottom'));
    expect(screen.getByRole('alert').textContent).toMatch(/rapid/i);

    cleanup();
    useDepthView.setState({ zeroAt: null });
    render(<BoundsInfoButton />);
    expect(screen.queryByTestId('bounds-info-badge')).toBeNull();
    act(() => useDepthView.getState().setZeroAt('bottom'));
    expect(screen.getByTestId('bounds-info-badge').className).toContain('bg-error');
  });
});

describe('BoundsInfo trace job bounds', () => {
  const makeMockApi = (overrides?: Partial<Record<'connected' | 'state', unknown>>) =>
    ({
      isConnected: { value: overrides?.connected ?? true },
      state: { value: overrides?.state ?? 'Idle' },
      status: { value: null },
      machinePos: { value: { x: 0, y: 0, z: 0 } },
      travel: { value: null },
      homed: { value: false },
      jobProgress: { value: null },
      jobStartedAt: { value: null },
      ensureTravel: vi.fn(),
      send: vi.fn(async () => []),
      jogToMachineCoordinates: vi.fn(async () => []),
      jogCancel: vi.fn(),
    }) as unknown as CncApi;

  it('disables Trace bounds with actionable title when disconnected, locked, or out of bounds', () => {
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(0, 0, -2), new Vector3(100, 60, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(10, 10, 0),
    };

    const { rerender } = render(<BoundsInfo />);
    let btn = screen.getByRole<HTMLButtonElement>('button', { name: 'Trace bounds' });
    expect(btn.disabled).toBe(true);
    expect(btn.title).toContain('Connect to the machine first');

    setExistingCncApi(makeMockApi());
    useCamMachine.setState({ preparingRun: true });
    rerender(<BoundsInfo />);
    btn = screen.getByRole<HTMLButtonElement>('button', { name: 'Trace bounds' });
    expect(btn.disabled).toBe(true);
    expect(btn.title).toContain('Locked');

    useCamMachine.setState({ preparingRun: false });
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(0, 0, -2), new Vector3(100, 60, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(250, 10, 0),
    };
    rerender(<BoundsInfo />);
    btn = screen.getByRole<HTMLButtonElement>('button', { name: 'Trace bounds' });
    expect(btn.disabled).toBe(true);
    expect(btn.title).toContain('outside machine bed');
  });

  it('invokes traceJobBounds on click when connected, idle, and within bounds', () => {
    const api = makeMockApi();
    setExistingCncApi(api);

    const bounds = new Box3(new Vector3(10, 20, -2), new Vector3(110, 70, 5));
    const machineBounds = new Box2(new Vector2(0, 0), new Vector2(300, 200));
    const offset = new Vector3(5, 10, 0);
    storeState.current = {
      toolpath: { getBounds: () => bounds },
      machineBounds,
      toolpathOffset: offset,
    };

    render(<BoundsInfo />);
    const btn = screen.getByRole<HTMLButtonElement>('button', { name: 'Trace bounds' });
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);

    expect(traceSpies.traceJobBounds).toHaveBeenCalledTimes(1);
    expect(traceSpies.traceJobBounds).toHaveBeenCalledWith(api, {
      localBounds: bounds,
      offset,
      machineBounds,
    });
  });

  it('renders enabled Stop trace and status without role="alert" while tracing is active', () => {
    setExistingCncApi(makeMockApi({ state: 'Jog' }));
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(0, 0, -2), new Vector3(80, 40, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(10, 10, 0),
    };
    traceBoundsState.value = {
      active: true,
      step: 2,
      total: 5,
      corners: [
        { x: 10, y: 10 },
        { x: 90, y: 10 },
        { x: 90, y: 50 },
        { x: 10, y: 50 },
        { x: 10, y: 10 },
      ],
    };

    const { container } = render(<BoundsInfo />);
    const stopBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Stop trace' });
    expect(stopBtn.disabled).toBe(false);
    expect(container.textContent).toContain('Tracing corner 2/5…');
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(stopBtn);
    expect(traceSpies.stopTraceJobBounds).toHaveBeenCalledTimes(1);
    expect(traceBoundsState.value.active).toBe(false);
  });
});

describe('BoundsInfo CAM board placement persistence', () => {
  it('keeps standalone G-code quick placement local without CAM job persistence', () => {
    const setToolpathOffset = vi.fn();
    const place = vi.fn((_at: { x: number; y: number }) => true);
    useBedEdit.getState().setPlace(place);
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(10, 20, -2), new Vector3(110, 70, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(5, 10, 1),
      setToolpathOffset,
    };

    render(<BoundsInfo />);
    fireEvent.click(screen.getByRole('button', { name: 'Center' }));
    fireEvent.click(screen.getByRole('button', { name: 'Bed 0,0' }));

    expect(setToolpathOffset).toHaveBeenCalledTimes(2);
    expect(place).not.toHaveBeenCalled();
    expect(saveMachinePlacement).not.toHaveBeenCalled();
  });

  it('uses exact useBedEdit.place in Top view across Move inside bed, Center, and Bed 0,0 without rounding drift', () => {
    const bounds = new Box3(new Vector3(10.04, 20.04, -2), new Vector3(110.04, 70.04, 5));
    const machineBounds = new Box2(new Vector2(0, 0), new Vector2(300, 200));
    const place = vi.fn((_at: { x: number; y: number }) => true);
    useBedEdit.getState().setPlace(place);
    useCamMachine.setState({
      jobId: 'job-top',
      overlay: { boardId: 'board-a', side: 'a', w: 100, h: 50, rotationDeg: 0 },
    });

    const setToolpathOffset = vi.fn((next: Vector3) => {
      storeState.current = { ...storeState.current, toolpathOffset: next };
    });
    storeState.current = {
      toolpath: { getBounds: () => bounds },
      machineBounds,
      toolpathOffset: new Vector3(200, 40, 2.5),
      setToolpathOffset,
    };

    const { rerender } = render(<BoundsInfo />);
    fireEvent.click(screen.getByRole('button', { name: 'Move inside bed' }));

    expect(place).toHaveBeenCalledTimes(1);
    const inside = place.mock.calls[0][0] as { x: number; y: number };
    expect(inside.x).toBeCloseTo(189.96, 8);
    expect(inside.y).toBe(40);
    expect(checkToolpathBedFit(bounds, inside, machineBounds)?.inBounds).toBe(true);
    expect(saveMachinePlacement).not.toHaveBeenCalled();

    rerender(<BoundsInfo />);
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Center' }));
    const centered = place.mock.calls[1][0] as { x: number; y: number };
    expect(centered.x).toBeCloseTo(89.96, 8);
    expect(centered.y).toBeCloseTo(54.96, 8);

    fireEvent.click(screen.getByRole('button', { name: 'Bed 0,0' }));
    const origin = place.mock.calls[2][0] as { x: number; y: number };
    expect(origin.x).toBeCloseTo(-10.04, 8);
    expect(origin.y).toBeCloseTo(-20.04, 8);
    expect(saveMachinePlacement).not.toHaveBeenCalled();
  });

  it('persists via saveMachinePlacement in 3D view with preserveUnsetDeg and !isManufacturingLocked stillCurrent', async () => {
    const empty = await createDesignJob('3D quick placement');
    const board = { ...newBoard([], 18, 'oak', ['p1']), id: 'board-1', bed: { a: { x: 5, y: 5, deg: 15 } } };
    const job = await saveJob({ ...empty, boards: [board] });

    useBedEdit.getState().setPlace(null);
    useCamMachine.setState({
      jobId: job.id,
      overlay: { boardId: board.id, side: 'b', w: 100, h: 50, rotationDeg: 15 },
    });

    const setToolpathOffset = vi.fn((next: Vector3) => {
      storeState.current = { ...storeState.current, toolpathOffset: next };
    });
    const bounds = new Box3(new Vector3(10, 20, -2), new Vector3(110, 70, 5));
    const machineBounds = new Box2(new Vector2(0, 0), new Vector2(300, 200));
    storeState.current = {
      toolpath: { getBounds: () => bounds },
      machineBounds,
      toolpathOffset: new Vector3(-25, 40, 1.5),
      setToolpathOffset,
    };

    const events: string[] = [];
    const onChanged = (e: Event) => events.push((e as CustomEvent<string>).detail);
    window.addEventListener('camnc-native-run-history', onChanged);
    try {
      render(<BoundsInfo />);
      fireEvent.click(screen.getByRole('button', { name: 'Move inside bed' }));

      await waitFor(async () => {
        const saved = await getJob(job.id);
        expect(saved?.boards?.[0].bed?.b).toEqual({ x: -10, y: 40 });
      });

      const saved = await getJob(job.id);
      expect(saved?.boards?.[0].bed?.a).toEqual({ x: 5, y: 5, deg: 15 });
      expect(saved?.boards?.[0].bed?.b).toEqual({ x: -10, y: 40 });
      expect('deg' in (saved?.boards?.[0].bed?.b ?? {})).toBe(false);
      expect(events).toContain(job.id);

      expect(saveMachinePlacement).toHaveBeenCalledTimes(1);
      const [, , stillCurrent, options] = placementMock.calls[0] as [number, number, () => boolean, { preserveUnsetDeg?: boolean }];
      expect(options).toEqual({ preserveUnsetDeg: true });
      expect(stillCurrent()).toBe(true);

      useCamMachine.setState({ preparingRun: true });
      expect(stillCurrent()).toBe(false);
      useCamMachine.setState({ preparingRun: false, overlay: { boardId: board.id, side: 'a', w: 100, h: 50, rotationDeg: 15 } });
      expect(stillCurrent()).toBe(false);
    } finally {
      window.removeEventListener('camnc-native-run-history', onChanged);
    }
  });

  it('handles 3D persistence rejections safely without unhandled rejections', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => '');
    useCamMachine.setState({
      jobId: 'job-err',
      overlay: { boardId: 'board-1', side: 'a', w: 100, h: 50, rotationDeg: 0 },
    });
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(10, 20, -2), new Vector3(110, 70, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(5, 10, 0),
      setToolpathOffset: vi.fn(),
    };

    let rejectFirst!: (err: Error) => void;
    placementMock.impl = () =>
      new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      });

    render(<BoundsInfo />);
    fireEvent.click(screen.getByRole('button', { name: 'Bed 0,0' }));
    useCamMachine.setState({ jobId: 'another-job' });
    rejectFirst(new Error('Stale setup'));
    await Promise.resolve();
    await Promise.resolve();
    expect(toastError).not.toHaveBeenCalled();

    useCamMachine.setState({
      jobId: 'job-err',
      overlay: { boardId: 'board-1', side: 'a', w: 100, h: 50, rotationDeg: 0 },
    });
    placementMock.impl = () => Promise.reject(new Error('Disk write failed'));
    fireEvent.click(screen.getByRole('button', { name: 'Center' }));
    await waitFor(() => {
      expect(toastError).toHaveBeenCalledWith('Unable to save board placement', { description: 'Disk write failed' });
    });
  });

  it('blocks CAM placement persistence while manufacturing is locked for review', () => {
    const setToolpathOffset = vi.fn();
    const place = vi.fn((_at: { x: number; y: number }) => true);
    useBedEdit.getState().setPlace(place);
    useCamMachine.setState({
      jobId: 'job-locked',
      overlay: { boardId: 'board-1', side: 'a', w: 100, h: 50, rotationDeg: 0 },
      runReview: 'finished',
      runSnapshot: {} as ManufacturingSnapshot,
    });
    storeState.current = {
      toolpath: { getBounds: () => new Box3(new Vector3(10, 20, -2), new Vector3(110, 70, 5)) },
      machineBounds: new Box2(new Vector2(0, 0), new Vector2(300, 200)),
      toolpathOffset: new Vector3(5, 10, 0),
      setToolpathOffset,
    };

    render(<BoundsInfo />);
    const centerBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Center' });
    const originBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Bed 0,0' });
    expect(centerBtn.disabled).toBe(true);
    expect(originBtn.disabled).toBe(true);

    fireEvent.click(centerBtn);
    fireEvent.click(originBtn);
    expect(setToolpathOffset).not.toHaveBeenCalled();
    expect(place).not.toHaveBeenCalled();
    expect(saveMachinePlacement).not.toHaveBeenCalled();
  });

  it('saveMachinePlacement guards non-finite coordinates and preserves default deg behavior when preserveUnsetDeg is omitted', async () => {
    const empty = await createDesignJob('Direct saveMachinePlacement');
    const board = { ...newBoard([], 18, 'oak', ['p1']), id: 'board-direct', bed: { a: { x: 1, y: 2 } } };
    const job = await saveJob({ ...empty, boards: [board] });

    useCamMachine.setState({
      jobId: job.id,
      overlay: { boardId: board.id, side: 'b', w: 100, h: 50, rotationDeg: 12 },
    });

    await saveMachinePlacement(Number.NaN, 10, () => true);
    await saveMachinePlacement(10, Number.POSITIVE_INFINITY, () => true);
    expect((await getJob(job.id))?.boards?.[0].bed).toEqual({ a: { x: 1, y: 2 } });

    await saveMachinePlacement(22.5, 33.75, () => true);
    expect((await getJob(job.id))?.boards?.[0].bed?.b).toEqual({ x: 22.5, y: 33.75, deg: 12 });
  });
});
