import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Box2, Vector2 } from 'three';
import { MarkerPositionsForm } from './MarkerPositionsForm';

const setMarkerPositions = vi.fn();
const setArucoTagSize = vi.fn();

vi.mock('@/store/store', () => ({
  useArucoTagSize: () => 30,
  useCamSource: () => null,
  useSetArucoTagSize: () => setArucoTagSize,
  useSetMarkerPositions: () => setMarkerPositions,
  useMachineBoundsOrNull: () => new Box2(new Vector2(0, 0), new Vector2(600, 600)),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('MarkerPositionsForm', () => {
  it('survives intermediate invalid decimal strings ("-", ".", "") without crashing and disables pocket download', () => {
    const { container } = render(<MarkerPositionsForm onConfirmed={vi.fn()} />);

    const xInput = container.querySelector('input[name="markers.0.x"]') as HTMLInputElement;
    expect(xInput).toBeTruthy();

    fireEvent.change(xInput, { target: { value: '-' } });
    expect(screen.getByRole('button', { name: /Generate pockets G-code/i }).hasAttribute('disabled')).toBe(true);

    fireEvent.change(xInput, { target: { value: '' } });
    expect(screen.getByRole('button', { name: /Generate pockets G-code/i }).hasAttribute('disabled')).toBe(true);

    fireEvent.change(xInput, { target: { value: '-12.5' } });
    expect(screen.getByRole('button', { name: /Generate pockets G-code/i }).hasAttribute('disabled')).toBe(false);
  });

  it('submits negative/decimal marker coordinates accurately', async () => {
    const onConfirmed = vi.fn();
    const { container } = render(<MarkerPositionsForm onConfirmed={onConfirmed} />);

    const xInput = container.querySelector('input[name="markers.0.x"]') as HTMLInputElement;
    const yInput = container.querySelector('input[name="markers.0.y"]') as HTMLInputElement;
    fireEvent.change(xInput, { target: { value: '12.5' } });
    fireEvent.change(yInput, { target: { value: '-4.25' } });

    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => expect(onConfirmed).toHaveBeenCalledTimes(1));
    const submitted = setMarkerPositions.mock.calls[0]?.[0];
    expect(submitted?.[0].x).toBe(12.5);
    expect(submitted?.[0].y).toBe(-4.25);
    expect(setArucoTagSize).toHaveBeenCalledWith(30);
  });
});
