import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MaterialPanel } from './MaterialPanel';

afterEach(cleanup);

describe('MaterialPanel', () => {
  it('initializes to Library for undefined or exact library materials, and assigns a picked library material', async () => {
    const onAssign = vi.fn();
    const { rerender } = render(<MaterialPanel partName="Side" onAssign={onAssign} onClose={() => {}} />);

    expect(screen.getByRole('tab', { name: 'Library' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Custom' }).getAttribute('aria-selected')).toBe('false');
    expect(screen.getByText('No material assigned')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: '- None -' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Search by material or category' }), 'oak');
    await userEvent.click(screen.getByRole('option', { name: /Oak, White/ }));

    const props = screen.getByLabelText('Material properties').textContent;
    expect(props).toContain('Oak, White');
    expect(props).toContain('770');

    await userEvent.click(screen.getByRole('button', { name: 'OK' }));
    await expect.poll(() => onAssign.mock.calls.at(-1)?.[0]).toEqual({ name: 'Oak, White', density: 770 });

    rerender(<MaterialPanel partName="Side" material={{ name: 'Oak, White', density: 770 }} onAssign={onAssign} onClose={() => {}} />);
    expect(screen.getByRole('tab', { name: 'Library' }).getAttribute('aria-selected')).toBe('true');
  });

  it('initializes to Custom when existing material is not an exact match in kMaterialLibrary', () => {
    render(<MaterialPanel partName="Side" material={{ name: 'Baltic Birch', density: 680 }} onAssign={() => {}} onClose={() => {}} />);

    expect(screen.getByRole('tab', { name: 'Custom' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'Library' }).getAttribute('aria-selected')).toBe('false');
    expect((screen.getByRole('textbox', { name: 'Material name' }) as HTMLInputElement).value).toBe('Baltic Birch');
    expect((screen.getByRole('textbox', { name: 'Density (kg/m³)' }) as HTMLInputElement).value).toBe('680');
    expect(screen.getByLabelText('Material properties').textContent).toContain('Baltic Birch');
  });

  it('treats matching library name with modified density as Custom', () => {
    render(<MaterialPanel partName="Side" material={{ name: 'Oak, White', density: 750 }} onAssign={() => {}} onClose={() => {}} />);
    expect(screen.getByRole('tab', { name: 'Custom' }).getAttribute('aria-selected')).toBe('true');
  });

  it('enforces the Custom tab validation state machine and Clear behavior', async () => {
    const onAssign = vi.fn();
    render(<MaterialPanel partName="Shelf" material={{ name: 'Steel', density: 7850 }} onAssign={onAssign} onClose={() => {}} />);

    await userEvent.click(screen.getByRole('tab', { name: 'Custom' }));
    const ok = screen.getByRole('button', { name: 'OK' }) as HTMLButtonElement;
    const nameInput = screen.getByRole('textbox', { name: 'Material name' }) as HTMLInputElement;
    const densityInput = screen.getByRole('textbox', { name: 'Density (kg/m³)' }) as HTMLInputElement;
    expect(densityInput.inputMode).toBe('decimal');

    // Both empty -> unassigned, OK enabled, no alert.
    expect(ok.disabled).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('No material assigned')).toBeTruthy();

    // Partial (name only) -> alert + OK disabled.
    await userEvent.fill(nameInput, 'Walnut');
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(ok.disabled).toBe(true);

    // Invalid densities (0, negative, non-numeric, Infinity) -> alert + OK disabled.
    for (const bad of ['0', '-12', 'abc', 'Infinity']) {
      await userEvent.fill(densityInput, bad);
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(ok.disabled).toBe(true);
    }

    // Valid name + density -> live properties preview, no alert, OK enabled.
    await userEvent.fill(nameInput, '  Baltic Birch  ');
    await userEvent.fill(densityInput, '680.5');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(ok.disabled).toBe(false);
    const dl = screen.getByLabelText('Material properties');
    expect(within(dl).getByText('Baltic Birch')).toBeTruthy();
    expect(within(dl).getByText('680.5')).toBeTruthy();

    await userEvent.click(ok);
    await expect.poll(() => onAssign.mock.calls.at(-1)?.[0]).toEqual({ name: 'Baltic Birch', density: 680.5 });

    // Partial (density only) -> alert + OK disabled.
    await userEvent.fill(nameInput, '');
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(ok.disabled).toBe(true);

    // Clear resets inputs to '', sets chosen to null, re-enables OK, and assigns null on OK.
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(nameInput.value).toBe('');
    expect(densityInput.value).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(ok.disabled).toBe(false);

    await userEvent.click(ok);
    await expect.poll(() => onAssign.mock.calls.at(-1)?.[0]).toBeNull();
  });

  it('re-enables OK with chosen library material when switching back from invalid Custom draft', async () => {
    const onAssign = vi.fn();
    render(<MaterialPanel partName="Shelf" material={{ name: 'Oak, White', density: 770 }} onAssign={onAssign} onClose={() => {}} />);

    await userEvent.click(screen.getByRole('tab', { name: 'Custom' }));
    await userEvent.fill(screen.getByRole('textbox', { name: 'Material name' }), 'Incomplete');
    const ok = screen.getByRole('button', { name: 'OK' }) as HTMLButtonElement;
    expect(ok.disabled).toBe(true);

    await userEvent.click(screen.getByRole('tab', { name: 'Library' }));
    expect(ok.disabled).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();

    await userEvent.click(ok);
    await expect.poll(() => onAssign.mock.calls.at(-1)?.[0]).toEqual({ name: 'Oak, White', density: 770 });
  });

  it('preserves FeatureDialog Enter/Escape handling on Custom inputs while stopping propagation past the dialog', async () => {
    const onAssign = vi.fn();
    const onClose = vi.fn();
    const outerKeyDown = vi.fn();

    render(
      <div onKeyDown={outerKeyDown}>
        <MaterialPanel partName="Side" onAssign={onAssign} onClose={onClose} />
      </div>
    );

    await userEvent.click(screen.getByRole('tab', { name: 'Custom' }));
    const nameInput = screen.getByRole('textbox', { name: 'Material name' });
    const densityInput = screen.getByRole('textbox', { name: 'Density (kg/m³)' });

    await userEvent.fill(nameInput, 'HDPE');
    await userEvent.fill(densityInput, '950');
    densityInput.focus();
    await userEvent.keyboard('{Enter}{Enter}');
    await expect.poll(() => onAssign.mock.calls.at(-1)?.[0]).toEqual({ name: 'HDPE', density: 950 });

    nameInput.focus();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(outerKeyDown).not.toHaveBeenCalled();
  });
});
