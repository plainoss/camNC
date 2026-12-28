import { getCncApi } from '@/lib/fluidnc/machine';
import { Canvas } from '@react-three/fiber';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Box2, Vector2 } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DepthHoverReadout, DepthPanel, DepthScene, DepthViewPreset } from './DepthInspector';
import { useDepthView } from './depthViewStore';
import { parseGCode } from './gcodeParsing';

const store = vi.hoisted(() => ({
  stockHeight: 0,
  stockHeightCheck: null as 'previous' | 'guessed' | null,
  toolpathOffset: { x: 0, y: 0, z: 0 },
  hasCamera: false,
  setStockHeight: (height: number) => {
    store.stockHeight = height;
    store.stockHeightCheck = null;
  },
  confirmStockHeight: () => {
    store.stockHeightCheck = null;
  },
}));

// The real store pulls in server-only modules.
vi.mock('@/store/store', () => ({
  useStore: (selector: (state: typeof store) => unknown) => selector(store),
  useIsCameraReady: () => store.hasCamera,
  useMachineBounds: () => new Box2(new Vector2(0, 0), new Vector2(100, 100)),
  useShowMachinePosMarker: () => true,
  useToolDiameter: () => 6,
}));

// No machine connected by default: tests can populate machinePos/workPos when exercising MachineToolMarker.
vi.mock('@/lib/fluidnc/machine', async () => {
  const { signal } = await import('@preact/signals-react');
  const api = {
    status: signal(null),
    machinePos: signal<{ x: number; y: number; z: number } | null>(null),
    workPos: signal<{ x: number; y: number; z: number } | null>(null),
    jobProgress: signal(null),
    jobStartedAt: signal(null),
  };
  return {
    getCncApi: () => api,
  };
});
vi.mock('@/lib/machine/jobs', () => ({ isJobOfToolpath: (file: string) => file.endsWith('/camnc.gcode') }));

const gcode = `
G0 X0 Y0 Z5
G1 Z-1 F100
G1 X40
G1 Y20
G1 Z-2.5
G1 X0
G1 Y0
G0 Z5
`;

function renderPanel(code: string) {
  return render(<DepthPanel toolpath={parseGCode(code)} />);
}

afterEach(() => {
  cleanup();
  store.stockHeight = 0;
  store.stockHeightCheck = null;
  store.hasCamera = false;
  const api = getCncApi() as unknown as {
    status: { value: unknown };
    machinePos: { value: unknown };
    workPos: { value: unknown };
    jobProgress: { value: unknown };
    jobStartedAt: { value: unknown };
  };
  api.status.value = null;
  api.machinePos.value = null;
  api.workPos.value = null;
  api.jobProgress.value = null;
  api.jobStartedAt.value = null;
  useDepthView.setState({ selected: null, hover: null, videoEnabled: true, zeroAt: null, simEnabled: false, toolShape: 'auto' });
});

describe('DepthPanel', () => {
  it('lists cut levels and highlights the selected one', () => {
    renderPanel(gcode);
    expect(screen.getByRole('button', { name: /-1\.00\s*60mm/ })).toBeTruthy();
    const deepest = screen.getByRole('button', { name: /-2\.50\s*60mm/ });
    fireEvent.click(deepest);
    expect(deepest.className).toContain('bg-sky-500/25');
  });

  it('clears the selected level when another toolpath is loaded', () => {
    const { rerender } = renderPanel(gcode);
    fireEvent.click(screen.getByRole('button', { name: /-2\.50\s*60mm/ }));
    rerender(<DepthPanel toolpath={parseGCode(gcode)} />);
    expect(screen.getByRole('button', { name: /-2\.50\s*60mm/ }).className).not.toContain('bg-sky-500/25');
  });

  it('collapses to the depth summary', () => {
    renderPanel(gcode);
    fireEvent.click(screen.getByRole('button', { name: /Depth\s*-2\.50/ }));
    expect(screen.queryByRole('button', { name: /-1\.00\s*60mm/ })).toBeNull();
  });

  it('offers the stock video only with a calibrated camera', () => {
    renderPanel(gcode);
    expect(screen.queryByRole('switch', { name: 'Stock video' })).toBeNull();
    cleanup();
    store.hasCamera = true;
    renderPanel(gcode);
    expect(screen.getByRole('switch', { name: 'Stock video' })).toBeTruthy();
  });

  it('sets the Z scale from the presets', () => {
    renderPanel(gcode);
    fireEvent.click(screen.getByRole('button', { name: '5×' }));
    expect(useDepthView.getState().zScale).toBe(5);
    expect(screen.getByRole('button', { name: '5×', pressed: true })).toBeTruthy();
    act(() => useDepthView.getState().setZScale(1));
  });

  it('shows the depth summary', () => {
    store.stockHeight = 3;
    renderPanel(gcode);
    for (const [label, value] of [
      ['Min Z', '-2.50'],
      ['Max Z', '5.00'],
    ]) {
      expect(screen.getByText(label).nextElementSibling?.textContent).toBe(value);
    }
    expect(screen.getByRole<HTMLInputElement>('spinbutton', { name: 'Stock height' }).value).toBe('3');
  });

  it('asks to check a guessed stock height', () => {
    store.stockHeight = 12;
    store.stockHeightCheck = 'guessed';
    const { rerender } = renderPanel(gcode);
    expect(screen.getByText('Guessed from the deepest cut, check it')).toBeTruthy();
    // Stays visible with the panel collapsed until confirmed.
    fireEvent.click(screen.getByRole('button', { expanded: true }));
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(store.stockHeightCheck).toBeNull();
    rerender(<DepthPanel toolpath={parseGCode(gcode)} />);
    expect(screen.queryByRole('spinbutton', { name: 'Stock height' })).toBeNull();
  });

  it('asks for the stock height until it is set', () => {
    const { rerender } = renderPanel(gcode);
    expect(screen.getByText('Not set, needed for the stock')).toBeTruthy();
    // Stays visible with the panel collapsed.
    fireEvent.click(screen.getByRole('button', { expanded: true }));
    const input = screen.getByRole('spinbutton', { name: 'Stock height' });
    // The test page is not focused (document.hasFocus() is false headless), so input.focus() fires no focus events:
    // dispatch them, as a user clicking into the field would.
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '12.5' } });
    expect(store.stockHeight).toBe(12.5);
    // Not hidden mid-typing.
    rerender(<DepthPanel toolpath={parseGCode(gcode)} />);
    expect(screen.getByRole('spinbutton', { name: 'Stock height' })).toBe(input);
    fireEvent.blur(input);
    // Done, so it moves out of the way with the rest of the panel.
    expect(screen.queryByRole('spinbutton', { name: 'Stock height' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByText('Stock height')).toBeTruthy();
    expect(screen.queryByText('Not set, needed for the stock')).toBeNull();
  });

  it('warns when cutting below the stock bottom', () => {
    store.stockHeight = 1.5;
    renderPanel(gcode);
    expect(screen.getByText('1.00mm below stock')).toBeTruthy();
  });

  it('notes a small overcut below the stock bottom without warning', () => {
    store.stockHeight = 2.2;
    renderPanel(gcode);
    expect(screen.getByText('0.30mm overcut below stock')).toBeTruthy();
    expect(screen.queryByText(/mm below stock/)).toBeNull();
  });

  it('guesses Z0 at the stock bottom for toolpaths that stay above it', () => {
    store.stockHeight = 10;
    renderPanel('G0 Z15\nG1 X10 Z2 F100\nG1 X20');
    expect(screen.getByRole('button', { name: 'Bottom', pressed: true })).toBeTruthy();
    expect(screen.getByText('Guessed from the toolpath')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Top' }));
    expect(screen.getByRole('button', { name: 'Top', pressed: true })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Use guess (bottom)' }));
    expect(screen.getByRole('button', { name: 'Bottom', pressed: true })).toBeTruthy();
  });

  it('warns about cuts below Z0 with Z0 at the stock bottom', () => {
    store.stockHeight = 10;
    renderPanel('G0 Z15\nG1 X10 Z2 F100\nG1 Z-1.5\nG1 X20');
    // Cutting well below 0, so the stock top is guessed, where the same cuts are well within the stock.
    expect(screen.queryByText(/below/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Bottom' }));
    expect(screen.getByText('1.50mm below Z0')).toBeTruthy();
  });

  it('treats a small cut below Z0 as an overcut of a toolpath zeroed at the stock bottom', () => {
    store.stockHeight = 10;
    renderPanel('G0 Z15\nG1 X10 Z2 F100\nG1 Z-0.3\nG1 X20');
    expect(screen.getByRole('button', { name: 'Bottom', pressed: true })).toBeTruthy();
    expect(screen.getByText('0.30mm overcut below Z0')).toBeTruthy();
    expect(screen.queryByText(/mm below Z0/)).toBeNull();
  });

  it('shows acceleration-aware Est. time and surfaces audit errors in a compact banner', () => {
    store.stockHeight = 10;
    renderPanel('G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG1 Z-2 F1200\nG1 X120\nM5');
    const estTime = screen.getByText('Est. time').nextElementSibling?.textContent;
    expect(estTime).toMatch(/^\d+(s|m)/);
    expect(screen.queryByRole('alert')).toBeNull();

    cleanup();
    renderPanel('G20 G90\nG0 X0 Y0 Z1\nG1 X2 F20');
    expect(screen.getByRole('alert').textContent).toContain('Program uses inches (G20)');
  });
});

describe('DepthScene', () => {
  function renderScene(code: string, view: DepthViewPreset) {
    const toolpath = parseGCode(code);
    render(
      <>
        <div style={{ width: 800, height: 500 }} data-testid="scene">
          <Canvas orthographic camera={{ up: [0, 0, 1] }}>
            <DepthScene toolpath={toolpath} view={view} fitKey={0} />
          </Canvas>
        </div>
        <DepthHoverReadout toolpath={toolpath} />
      </>
    );
    return toolpath;
  }

  /**
   * Moves the pointer over the view's center until the readout shows Z -0.50: the camera takes a frame or more to get
   * into place. The event is dispatched: a real mouse move waits for rendered frames, and parallel test files that
   * draw in software can hold those back past any timeout (all pages share one GPU thread).
   */
  const hoverUntilZ = (canvas: HTMLCanvasElement) =>
    waitFor(
      () => {
        const { left, top, width, height } = canvas.getBoundingClientRect();
        fireEvent.pointerMove(canvas, { clientX: left + width / 2, clientY: top + height / 2 });
        expect(screen.getByText(/^-0\.50$/).textContent).toBe('Z -0.50');
      },
      { timeout: 25_000, interval: 50 }
    );

  it('reads out the exact position of the hovered path point', async () => {
    // Seen from the front, the diagonal plunge crosses the center of the fitted view at Z -0.50.
    renderScene('G1 X40 Z-1 F100', 'front');
    await hoverUntilZ(screen.getByTestId('scene').querySelector('canvas')!);
  }, 30_000);

  it('keeps hover working while a level is selected', async () => {
    const toolpath = renderScene('G1 X40 Z-1 F100', 'front');
    // Selecting a level recolors the path, which must not drop its pointer handlers.
    act(() => useDepthView.getState().setSelected(toolpath, -1));
    await hoverUntilZ(screen.getByTestId('scene').querySelector('canvas')!);
  }, 30_000);

  it('forgets the hovered point of a previous toolpath', () => {
    const previous = parseGCode(gcode);
    act(() => useDepthView.getState().setHover(previous, { point: previous.getBounds().min }));
    renderScene(gcode, '3d');
    expect(screen.getByText('Hover the path to read exact positions')).toBeTruthy();
  });

  it('renders DepthPanel and DepthScene cleanly with V-bit, roundover, and (Stock: ...) programs and active tool markers', async () => {
    const api = getCncApi() as unknown as {
      machinePos: { value: { x: number; y: number; z: number } | null };
      workPos: { value: { x: number; y: number; z: number } | null };
    };
    api.machinePos.value = { x: 15, y: 10, z: 12 };
    api.workPos.value = { x: 15, y: 10, z: 12 };
    store.stockHeight = 18;
    store.stockHeightCheck = 'guessed';

    const vbitGcode = [
      '(camNC CAM)',
      '(Stock: 100 x 80 x 18 mm)',
      '(Tools Table:)',
      '(T1 D=6.35 CR=0 TAPER=45deg - ZMIN=14 - 90 deg V-bit)',
      'G21 G90',
      'T1 M6',
      'G0 X0 Y0 Z23',
      'G1 Z16 F400',
      'G1 X30 Y20 F1000',
      'G0 Z23',
    ].join('\n');
    const roundoverGcode = [
      '(camNC CAM)',
      '(Stock: 100 x 80 x 18 mm)',
      '(Tools Table:)',
      '(T2 D=10 CR=0 ROUNDOVER R=3 TIP=4 - ZMIN=15 - roundover bit)',
      'G21 G90',
      'T2 M6',
      'G0 X0 Y0 Z23',
      'G1 Z15 F400',
      'G1 X40 F1000',
      'G0 Z23',
    ].join('\n');

    const vbitToolpath = renderScene(vbitGcode, '3d');
    render(<DepthPanel toolpath={vbitToolpath} />);
    expect(screen.getByRole('button', { name: 'Bottom', pressed: true })).toBeTruthy();
    expect(screen.getByText('Guessed from the deepest cut, check it')).toBeTruthy();

    act(() => useDepthView.getState().setSimEnabled(true));
    await waitFor(() => expect(screen.getByRole('group', { name: 'Tool shape' })).toBeTruthy());

    cleanup();
    const roundoverToolpath = renderScene(roundoverGcode, '3d');
    render(<DepthPanel toolpath={roundoverToolpath} />);
    expect(screen.getByRole('button', { name: 'Bottom', pressed: true })).toBeTruthy();
    expect(screen.getByTestId('scene').querySelector('canvas')).toBeTruthy();
  });
});
