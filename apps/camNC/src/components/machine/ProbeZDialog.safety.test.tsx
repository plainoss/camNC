import { signal } from '@preact/signals-react';
import type { MachineStatus, MachineTravel } from '@wbcnc/fluidnc';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '@/store/store';
import { ProbeZDialog } from './ProbeZDialog';

const h = vi.hoisted(() => ({
  api: null as unknown as {
    isConnected: ReturnType<typeof signal<boolean>>;
    travel: ReturnType<typeof signal<MachineTravel | null>>;
    status: ReturnType<typeof signal<MachineStatus | null>>;
    homed: ReturnType<typeof signal<boolean>>;
    ensureTravel: ReturnType<typeof vi.fn>;
  },
}));

vi.mock('@/lib/fluidnc/machine', () => ({ getCncApi: () => h.api, getExistingCncApi: () => h.api }));
vi.mock('@/lib/fluidnc/machineInstance', () => ({ getExistingCncApi: () => h.api }));

function makeStatus(z: number): MachineStatus {
  return {
    state: 'Idle',
    mpos: { x: 0, y: 0, z },
    wpos: { x: 0, y: 0, z },
    wco: { x: 0, y: 0, z: 0 },
  };
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState(), true);
  useStore.getState().setMachinePrefs({ probePlateThickness: 0.5, probeMaxTravel: 50, probeFeed: 100 });
  h.api = {
    isConnected: signal(true),
    travel: signal<MachineTravel | null>({ x: null, y: null, z: { min: -97, max: 3, softLimits: true } }),
    status: signal<MachineStatus | null>(makeStatus(-20)),
    homed: signal(true),
    ensureTravel: vi.fn(),
  };
});

afterEach(() => {
  cleanup();
  useStore.setState(useStore.getInitialState(), true);
});

describe('ProbeZDialog Z-travel safety warnings', () => {
  it('calls ensureTravel when open transitions to true', () => {
    const { rerender } = render(<ProbeZDialog open={false} onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={vi.fn()} />);
    expect(h.api.ensureTravel).not.toHaveBeenCalled();

    rerender(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={vi.fn()} />);
    expect(h.api.ensureTravel).toHaveBeenCalledTimes(1);
  });

  it('emits zero role="alert" warnings when disconnected, travel is null, status is null, or unhomed', () => {
    h.api.travel.value = { x: null, y: null, z: { min: -50, max: 3, softLimits: true } };
    h.api.status.value = makeStatus(2.9);

    h.api.isConnected.value = false;
    const { rerender } = render(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={vi.fn()} />);
    expect(screen.queryAllByRole('alert')).toHaveLength(0);

    h.api.isConnected.value = true;
    h.api.travel.value = null;
    rerender(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={vi.fn()} />);
    expect(screen.queryAllByRole('alert')).toHaveLength(0);

    h.api.travel.value = { x: null, y: null, z: { min: -50, max: 3, softLimits: true } };
    h.api.status.value = null;
    rerender(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={vi.fn()} />);
    expect(screen.queryAllByRole('alert')).toHaveLength(0);

    h.api.status.value = makeStatus(2.9);
    h.api.homed.value = false;
    rerender(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={vi.fn()} />);
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
  });

  it('shows non-blocking soft-limit warning when G38.2 exceeds remaining Z travel and softLimits is true', () => {
    h.api.travel.value = { x: null, y: null, z: { min: -60, max: 3, softLimits: true } };
    h.api.status.value = makeStatus(-20);
    useStore.getState().setMachinePrefs({ probePlateThickness: 0.5, probeMaxTravel: 50, probeFeed: 100 });
    const onProbe = vi.fn();

    render(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={onProbe} onZeroHere={vi.fn()} />);

    const alert = screen.getByTestId('probe-z-soft-limit-warning');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toMatch(/ALARM:2/i);
    expect(alert.textContent).toMatch(/G38\.2 Z-50/);
    expect(screen.queryByTestId('probe-z-retract-warning')).toBeNull();

    // Never disables Probe.
    const probeBtn = screen.getByRole('button', { name: 'Probe' }) as HTMLButtonElement;
    expect(probeBtn.disabled).toBe(false);

    // Reducing max travel clears the warning dynamically.
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Max travel (mm)'), { target: { value: '30' } });
    expect(screen.queryByTestId('probe-z-soft-limit-warning')).toBeNull();

    fireEvent.click(probeBtn);
    expect(onProbe).toHaveBeenCalledWith(0.5);
  });

  it('does not show soft-limit warning when zTravel.softLimits is false', () => {
    h.api.travel.value = { x: null, y: null, z: { min: -60, max: 3, softLimits: false } };
    h.api.status.value = makeStatus(-20);
    useStore.getState().setMachinePrefs({ probePlateThickness: 0.5, probeMaxTravel: 50, probeFeed: 100 });

    render(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={vi.fn()} />);
    expect(screen.queryByTestId('probe-z-soft-limit-warning')).toBeNull();
  });

  it('warns when post-probe retract will be clamped or skipped near Z max without disabling Probe', () => {
    h.api.travel.value = { x: null, y: null, z: { min: -97, max: 3, softLimits: true } };
    h.api.status.value = makeStatus(-1);
    useStore.getState().setMachinePrefs({ probePlateThickness: 0.5, probeMaxTravel: 20, probeFeed: 100 });

    const { rerender } = render(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={vi.fn()} />);
    const clamped = screen.getByTestId('probe-z-retract-warning');
    expect(clamped.getAttribute('role')).toBe('alert');
    expect(clamped.textContent).toMatch(/clamped.*3\.9\s*mm/i);
    expect((screen.getByRole('button', { name: 'Probe' }) as HTMLButtonElement).disabled).toBe(false);

    h.api.status.value = makeStatus(2.9);
    rerender(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={vi.fn()} />);
    const skipped = screen.getByTestId('probe-z-retract-warning');
    expect(skipped.textContent).toMatch(/skipped/i);
    expect(skipped.textContent).toMatch(/0\.05\s*mm/i);
    expect((screen.getByRole('button', { name: 'Probe' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
