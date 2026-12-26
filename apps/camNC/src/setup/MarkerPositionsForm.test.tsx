import { useStore } from '@/store/store';
import { settled } from '@/test/settled';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Box2, Vector2 } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MarkerPositionsForm } from './MarkerPositionsForm';

function seedStore({ withBounds = true, arucoTagSize = 30 }: { withBounds?: boolean; arucoTagSize?: number } = {}) {
  useStore.setState({
    machineBounds: withBounds ? new Box2(new Vector2(0, 0), new Vector2(600, 400)) : null,
    activeCamId: 'cam-1',
    camSources: {
      'cam-1': {
        name: 'Top Cam',
        url: 'webcam:',
        maxResolution: [1920, 1080],
        arucoTagSize,
      },
    },
  });
}

describe('MarkerPositionsForm', () => {
  beforeEach(() => {
    seedStore();
  });

  afterEach(cleanup);

  it('renders an alert when machine bounds are not configured instead of throwing', async () => {
    seedStore({ withBounds: false });

    render(<MarkerPositionsForm onConfirmed={vi.fn()} />);
    await settled();

    expect(screen.getByRole('alert').textContent).toBe('No machine bounds configured.');
  });

  it('preserves decimal arucoTagSize (30.5) for gcode guard, margin default, and submission', async () => {
    seedStore({ withBounds: true, arucoTagSize: 30 });
    const onConfirmed = vi.fn();

    render(<MarkerPositionsForm onConfirmed={onConfirmed} />);
    await settled();

    const gcodeButton = screen.getByRole('button', { name: /Generate pockets gcode/i }) as HTMLButtonElement;
    expect(gcodeButton.disabled).toBe(false);

    const tagSizeInput = screen.getByLabelText(/ArUco tag size \(mm\)/i) as HTMLInputElement;
    fireEvent.input(tagSizeInput, { target: { value: '30.5' } });
    fireEvent.change(tagSizeInput, { target: { value: '30.5' } });

    await waitFor(() => {
      const btn = screen.getByRole('button', { name: /Generate pockets gcode/i }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      expect(btn.textContent).toContain('(30mm only)');
    });

    // Opening the machine-bounds margin dialog uses 30.5 / 2 + 5 = 20.25mm (not 20mm from parseInt('30.5')).
    fireEvent.click(screen.getByRole('button', { name: /Use machine bounds \+ margin/i }));
    await waitFor(() => {
      expect(screen.getByText(/Default: 20\.25mm/)).toBeDefined();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await settled();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledTimes(1));
    expect(useStore.getState().camSources['cam-1']?.arucoTagSize).toBe(30.5);
  });
});
