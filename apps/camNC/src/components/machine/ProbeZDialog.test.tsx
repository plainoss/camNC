import { getCncApi } from '@/lib/fluidnc/machine';
import { migrateSettings } from '@/store/settings-migration';
import { useStore } from '@/store/store';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProbeSettings } from './controls';
import { ProbeZDialog } from './ProbeZDialog';
import { useProbeZ } from './useProbeZ';

afterEach(() => {
  cleanup();
  useStore.setState(useStore.getInitialState(), true);
});

describe('ProbeZDialog', () => {
  it('blocks probing when plate thickness is not configured, and saves + probes once entered', () => {
    useStore.getState().setMachinePrefs({ probePlateThickness: null });
    const onOpenChange = vi.fn();
    const onProbe = vi.fn();
    const onZeroHere = vi.fn();

    render(<ProbeZDialog open onOpenChange={onOpenChange} onProbe={onProbe} onZeroHere={onZeroHere} />);

    expect(screen.getByText('Set up Z probe plate')).toBeTruthy();
    const action = screen.getByRole('button', { name: 'Enter thickness' }) as HTMLButtonElement;
    expect(action.disabled).toBe(true);

    // Cancelling before saving leaves probePlateThickness null.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(useStore.getState().machinePrefs.probePlateThickness).toBeNull();
    expect(onProbe).not.toHaveBeenCalled();

    const input = screen.getByLabelText('Touch plate thickness');
    fireEvent.change(input, { target: { value: '19' } });

    const saveAndProbe = screen.getByRole('button', { name: 'Save & Probe (19 mm)' }) as HTMLButtonElement;
    expect(saveAndProbe.disabled).toBe(false);

    fireEvent.click(saveAndProbe);
    expect(useStore.getState().machinePrefs.probePlateThickness).toBe(19);
    expect(onProbe).toHaveBeenCalledWith(19);
    expect(onZeroHere).not.toHaveBeenCalled();
  });

  it('offers "Zero Z here instead" when unconfigured without probing', () => {
    useStore.getState().setMachinePrefs({ probePlateThickness: null });
    const onOpenChange = vi.fn();
    const onProbe = vi.fn();
    const onZeroHere = vi.fn();

    render(<ProbeZDialog open onOpenChange={onOpenChange} onProbe={onProbe} onZeroHere={onZeroHere} />);

    fireEvent.click(screen.getByRole('button', { name: 'Zero Z here instead' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onZeroHere).toHaveBeenCalledOnce();
    expect(onProbe).not.toHaveBeenCalled();
  });

  it('confirms quickly when configured and supports inline Edit', () => {
    useStore.getState().setMachinePrefs({ probePlateThickness: 0.5, probeMaxTravel: 50, probeFeed: 100 });
    const onProbe = vi.fn();

    render(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={onProbe} onZeroHere={vi.fn()} />);

    expect(screen.getByText('Probe Z?')).toBeTruthy();
    expect(screen.queryByLabelText('Touch plate thickness')).toBeNull();
    const probeBtn = screen.getByRole('button', { name: 'Probe' }) as HTMLButtonElement;
    expect(probeBtn.disabled).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Touch plate thickness'), { target: { value: '1.5' } });
    fireEvent.change(screen.getByLabelText('Max travel (mm)'), { target: { value: '40' } });
    fireEvent.change(screen.getByLabelText('Feed (mm/min)'), { target: { value: '80' } });

    expect(useStore.getState().machinePrefs.probePlateThickness).toBe(1.5);
    expect(useStore.getState().machinePrefs.probeMaxTravel).toBe(40);
    expect(useStore.getState().machinePrefs.probeFeed).toBe(80);

    fireEvent.click(screen.getByRole('button', { name: 'Probe' }));
    expect(onProbe).toHaveBeenCalledWith(1.5);
  });

  it('warns when 0 mm (direct metal) is selected and still allows probing', () => {
    useStore.getState().setMachinePrefs({ probePlateThickness: 0 });
    const onProbe = vi.fn();

    render(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={onProbe} onZeroHere={vi.fn()} />);

    expect(screen.getByText(/0 mm plate:/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Probe' }));
    expect(onProbe).toHaveBeenCalledWith(0);
  });

  it('keeps the saved plate enabled if the user clears the thickness input during Edit and clicks Done', () => {
    useStore.getState().setMachinePrefs({ probePlateThickness: 19 });
    const onProbe = vi.fn();

    render(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={onProbe} onZeroHere={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Touch plate thickness'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    const probeBtn = screen.getByRole('button', { name: 'Probe' }) as HTMLButtonElement;
    expect(probeBtn.disabled).toBe(false);
    fireEvent.click(probeBtn);
    expect(onProbe).toHaveBeenCalledWith(19);
  });

  it('disables "Zero Z here instead" when dialog is disabled', () => {
    useStore.getState().setMachinePrefs({ probePlateThickness: null });
    const onZeroHere = vi.fn();

    render(<ProbeZDialog open disabled onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={onZeroHere} />);

    const zeroBtn = screen.getByRole('button', { name: 'Zero Z here instead' }) as HTMLButtonElement;
    expect(zeroBtn.disabled).toBe(true);
    fireEvent.click(zeroBtn);
    expect(onZeroHere).not.toHaveBeenCalled();
  });
});

describe('ProbeSettings', () => {
  it('shows "Not set" when null, accepts decimal typing, presets, and clearing', () => {
    useStore.getState().setMachinePrefs({ probePlateThickness: null });
    render(<ProbeSettings />);

    const input = screen.getByLabelText('Plate (mm)') as HTMLInputElement;
    expect(input.placeholder).toBe('Not set');
    expect(input.value).toBe('');

    input.focus();
    fireEvent.change(input, { target: { value: '0.' } });
    expect(input.value).toBe('0.');
    fireEvent.change(input, { target: { value: '0.5' } });
    expect(useStore.getState().machinePrefs.probePlateThickness).toBe(0.5);

    fireEvent.click(screen.getByRole('button', { name: '19 mm' }));
    expect(useStore.getState().machinePrefs.probePlateThickness).toBe(19);
    expect(input.value).toBe('19');

    fireEvent.change(input, { target: { value: '' } });
    expect(useStore.getState().machinePrefs.probePlateThickness).toBeNull();
  });

  it('shows Spoilboard datum diagram and copy when locked to spoilboard for CAM jobs', () => {
    useStore.getState().setMachinePrefs({ probePlateThickness: 19 });
    render(<ProbeZDialog open datum="spoilboard" datumLocked onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={vi.fn()} />);
    expect(screen.getByText(/CAM job datum: Z0 = spoilboard/)).toBeTruthy();
    expect(screen.getByText(/Place the 19 mm touch plate directly on the spoilboard/)).toBeTruthy();
    expect(screen.getByLabelText('Touch plate thickness diagram').textContent).toContain('Spoilboard');
    expect(screen.getByLabelText('Touch plate thickness diagram').textContent).not.toContain('Stock');
    expect(screen.queryByRole('group', { name: 'Z0 surface' })).toBeNull();
  });

  it('allows switching Z0 surface between Top of stock and Spoilboard for direct G-code', () => {
    useStore.getState().setMachinePrefs({ probePlateThickness: 0.5 });
    render(<ProbeZDialog open onOpenChange={vi.fn()} onProbe={vi.fn()} onZeroHere={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Top of stock' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Spoilboard' }));
    expect(screen.getByRole('button', { name: 'Spoilboard' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/Place the 0.5 mm touch plate directly on the spoilboard/)).toBeTruthy();
    expect(screen.getByLabelText('Touch plate thickness diagram').textContent).toContain('Spoilboard');
  });
});

describe('useProbeZ', () => {
  it('refuses to call api.probeZ when thickness is null or non-finite', async () => {
    const api = getCncApi();
    const spy = vi.spyOn(api, 'probeZ').mockResolvedValue(undefined);
    let probeFn!: (override?: number) => Promise<void>;
    function ProbeHarness() {
      probeFn = useProbeZ().probe;
      return null;
    }
    try {
      useStore.getState().setMachinePrefs({ probePlateThickness: null });
      render(<ProbeHarness />);
      await probeFn();
      await probeFn(Infinity);
      await probeFn(-1);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('migrateSettings probePlateThickness v4', () => {
  it('migrates pre-v4 untouched probePlateThickness: 0 to null, preserves non-zero and v4', () => {
    expect(migrateSettings({ machinePrefs: { probePlateThickness: 0, jogStepZ: 1 } }, 3)).toEqual({
      machinePrefs: { probePlateThickness: null, jogStepZ: 1 },
    });
    expect(migrateSettings({ machinePrefs: { probePlateThickness: 19, jogStepZ: 1 } }, 3)).toEqual({
      machinePrefs: { probePlateThickness: 19, jogStepZ: 1 },
    });
    expect(migrateSettings({ machinePrefs: { probePlateThickness: 0, jogStepZ: 1 } }, 4)).toEqual({
      machinePrefs: { probePlateThickness: 0, jogStepZ: 1 },
    });
  });
});
