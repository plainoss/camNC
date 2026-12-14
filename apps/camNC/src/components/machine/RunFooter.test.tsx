import { useCamMachine } from '@/cam/machine/camMachine';
import { getCncApi } from '@/lib/fluidnc/machine';
import { useStore } from '@/store/store';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { RunFooter } from './RunFooter';

let stateSpy: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
  const api = getCncApi();
  vi.spyOn(api.isConnected, 'value', 'get').mockReturnValue(true);
  stateSpy = vi.spyOn(api.state, 'value', 'get').mockReturnValue('Idle');
});

afterEach(() => {
  cleanup();
  const api = getCncApi();
  api.homed.value = false;
  api.status.value = null;
  api.lastAlarm.value = null;
  api.invalidateZZero(null);
  stateSpy.mockReturnValue('Idle');
  useCamMachine.setState(useCamMachine.getInitialState(), true);
  useStore.setState(useStore.getInitialState(), true);
  localStorage.clear();
});

// The test build has no signals transform, unlike the app: render again to see a signal's new value.
const view = () => <RunFooter />;

const priorStatus = {
  state: 'Idle',
  mpos: { x: 0, y: 0, z: -75.07 },
  wpos: { x: 0, y: 0, z: 10 },
  wco: { x: 0, y: 0, z: -85.07 },
  workKnown: true,
  feed: 0,
  spindle: 0,
  overrides: { feed: 100, rapid: 100, spindle: 100 },
  overridesReported: false,
  spindleOn: false,
};

describe('the run footer', () => {
  it('shows Home machine then keeps Run job visible while Z strip shows Probe Z and Zero Z here when needed', () => {
    const api = getCncApi();
    const { rerender } = render(view());
    expect(screen.getByRole('button', { name: 'Home machine' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Probe Z' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Zero Z here' })).toBeTruthy();

    api.homed.value = true;
    rerender(view());
    const runBtnWhenNeeded = screen.getByRole('button', { name: 'Run job' });
    expect(runBtnWhenNeeded.className).toContain('bg-secondary');
    expect(screen.getByRole('button', { name: 'Probe Z' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Zero Z here' })).toBeTruthy();

    api.markZZeroed('probe');
    rerender(view());
    const runBtnWhenVerified = screen.getByRole('button', { name: 'Run job' });
    expect(runBtnWhenVerified.className).toContain('bg-primary');
    expect(screen.queryByRole('button', { name: 'Probe Z' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Re-zero Z' })).toBeTruthy();
  });

  it('triggers Zero Z here directly from the needed Z strip', async () => {
    const api = getCncApi();
    api.homed.value = true;
    const zero = vi.spyOn(api, 'zeroAxes').mockResolvedValue([]);
    render(view());
    fireEvent.click(screen.getByRole('button', { name: 'Zero Z here' }));
    await waitFor(() => expect(zero).toHaveBeenCalledWith(['z']));
    zero.mockRestore();
  });

  it('never starts a probe without asking for the plate', async () => {
    const api = getCncApi();
    api.homed.value = true;
    useStore.getState().setMachinePrefs({ probePlateThickness: 0.5 });
    const probe = vi.spyOn(api, 'probeZ').mockResolvedValue(undefined);
    render(view());
    fireEvent.click(await screen.findByRole('button', { name: 'Probe Z' }));
    expect(probe).not.toHaveBeenCalled();
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Probe' }));
    await waitFor(() => expect(probe).toHaveBeenCalledWith({ plateThickness: 0.5, maxTravel: 50, feed: 100 }));
    probe.mockRestore();
  });

  it('requires entering a plate thickness when unconfigured before probing', async () => {
    const api = getCncApi();
    api.homed.value = true;
    useStore.getState().setMachinePrefs({ probePlateThickness: null });
    const probe = vi.spyOn(api, 'probeZ').mockResolvedValue(undefined);
    render(view());
    fireEvent.click(await screen.findByRole('button', { name: 'Probe Z' }));
    expect(await screen.findByText('Set up Z probe plate')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Enter thickness' }) as HTMLButtonElement).disabled).toBe(true);
    expect(probe).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '19 mm' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save & Probe (19 mm)' }));
    await waitFor(() => expect(probe).toHaveBeenCalledWith({ plateThickness: 19, maxTravel: 50, feed: 100 }));
    probe.mockRestore();
  });

  it('surfaces a prior controller Z0 with 1-click Keep Z, Probe Z, Zero Z, and Run note', () => {
    const api = getCncApi();
    api.homed.value = true;
    api.status.value = priorStatus;
    useStore.getState().updateToolpath('G21 G90\nG1 X20 F300', 'Test');
    const { rerender } = render(view());
    expect(screen.getByText(/Controller Z0 is/)).toBeTruthy();
    expect(screen.getByText('−85.07 mm')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Keep Z' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Probe Z' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Zero Z' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Run job' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain("Using the controller's existing Z0 (−85.07 mm)");
    expect(within(dialog).getByRole('button', { name: 'Run' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    fireEvent.click(screen.getByRole('button', { name: 'Keep Z' }));
    rerender(view());
    expect(api.zZeroedAt.value).not.toBeNull();
    expect(api.zZeroSource.value).toBe('confirmed');
    expect(screen.getByText(/confirmed/)).toBeTruthy();
  });

  it('forces the needed Z strip after a bit swap even with a non-zero controller WCO.z', () => {
    const api = getCncApi();
    api.homed.value = true;
    api.status.value = priorStatus;
    useStore.getState().setToolDiameter(3.175);
    api.invalidateZZero('bit-swap');
    render(view());
    expect(screen.getByText(/Bit changed \(⌀3\.175 mm\) — set Z0/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Keep Z' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Probe Z' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Zero Z here' })).toBeTruthy();
  });

  it('shows Z set by the G-code with no Z warning in Run job dialog', () => {
    const api = getCncApi();
    api.homed.value = true;
    useStore.getState().updateToolpath('G21 G90\nG38.2 Z-20 F100\nG10 L20 P0 Z0\nG1 X20 F300', 'AutoProbe');
    render(view());
    expect(screen.getByText('Z set by the G-code')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Re-zero Z' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Run job' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).not.toContain('Z zero has not been set');
    expect(within(dialog).getByRole('button', { name: 'Run' })).toBeTruthy();
  });

  it('warns in Run job dialog when Z is needed and switches cleanly to Probe Z dialog', async () => {
    const api = getCncApi();
    api.homed.value = true;
    useStore.getState().updateToolpath('G21 G90\nG1 X20 F300', 'Test');
    render(view());
    fireEvent.click(screen.getByRole('button', { name: 'Run job' }));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).toContain('Z zero has not been set yet');
    expect(within(dialog).getByRole('button', { name: 'Run anyway' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Probe Z instead' }));
    await waitFor(() => expect(screen.getByRole('alertdialog').textContent).toMatch(/Probe Z\?|Set up Z probe plate/));
  });

  it('marks home as done and can mark verified Z as not done from Re-zero menu', async () => {
    const api = getCncApi();
    api.status.value = priorStatus;
    api.markZZeroed('probe');
    const { rerender } = render(view());
    const pick = async (trigger: string, item: string) => {
      fireEvent.keyDown(screen.getByRole('button', { name: trigger, hidden: true }), { key: 'Enter' });
      fireEvent.click(await screen.findByRole('menuitem', { name: item }));
      rerender(view());
    };
    await pick('Home: not done, options', 'Already done before');
    expect(api.homed.value).toBe(true);

    await pick('Re-zero Z', 'Mark as not done');
    expect(api.zZeroedAt.value).toBeNull();
    expect(screen.getByText(/Z0 marked not done \(controller has −85\.07\)/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Probe Z', hidden: true })).toBeTruthy();
  });

  it('shows Z0: spoilboard badge for CAM jobs and hides competing Home CTA during Alarm', () => {
    const api = getCncApi();
    api.homed.value = true;
    useCamMachine.getState().start('job-1');
    const { rerender } = render(view());
    expect(screen.getByText('Z0: spoilboard')).toBeTruthy();

    stateSpy.mockReturnValue('Alarm');
    api.lastAlarm.value = { code: 2, at: Date.now(), messages: [], mpos: null, job: null };
    rerender(view());
    expect(screen.queryByRole('button', { name: 'Run job' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Home machine' })).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('machine position stays valid');
  });
});
