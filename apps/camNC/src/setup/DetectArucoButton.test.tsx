import { settled } from '@/test/settled';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Vector2 } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMarker } from './detect-aruco';

const mocks = vi.hoisted(() => ({
  detectMarkersInStillFrame: vi.fn<() => Promise<IMarker[]>>(),
  toastError: vi.fn(),
}));

vi.mock('@/store/store-p3p', () => ({
  detectMarkersInStillFrame: mocks.detectMarkersInStillFrame,
}));

vi.mock('@wbcnc/ui/components/sonner', () => ({
  toast: {
    error: mocks.toastError,
  },
}));

import { DetectArucosButton } from './DetectArucoButton';

function makeMarker(id: number): IMarker {
  return {
    id,
    corners: [new Vector2(0, 0), new Vector2(10, 0), new Vector2(10, 10), new Vector2(0, 10)],
  };
}

describe('DetectArucosButton', () => {
  beforeEach(() => {
    mocks.detectMarkersInStillFrame.mockReset();
    mocks.toastError.mockReset();
  });

  afterEach(cleanup);

  it('disables button while detecting and passes detected markers on success', async () => {
    let resolveDetect!: (markers: IMarker[]) => void;
    mocks.detectMarkersInStillFrame.mockReturnValue(
      new Promise(resolve => {
        resolveDetect = resolve;
      })
    );
    const onMarkersDetected = vi.fn();

    render(<DetectArucosButton onMarkersDetected={onMarkersDetected} />);
    await settled();

    const button = screen.getByRole('button', { name: /Detect Arucos/i }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);

    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(true));

    const markers = [makeMarker(0), makeMarker(1), makeMarker(2), makeMarker(3)];
    resolveDetect(markers);

    await waitFor(() => expect(button.disabled).toBe(false));
    expect(onMarkersDetected).toHaveBeenCalledExactlyOnceWith(markers);
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('surfaces toast.error and clears detecting state when detection rejects', async () => {
    mocks.detectMarkersInStillFrame.mockRejectedValue(new Error('Camera stream timed out'));
    const onMarkersDetected = vi.fn();

    render(<DetectArucosButton onMarkersDetected={onMarkersDetected} />);
    await settled();

    const button = screen.getByRole('button', { name: /Detect Arucos/i }) as HTMLButtonElement;
    fireEvent.click(button);

    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledTimes(1));
    expect(mocks.toastError).toHaveBeenCalledWith('Could not detect ArUco markers', {
      description: 'Camera stream timed out',
    });
    expect(button.disabled).toBe(false);
    expect(onMarkersDetected).not.toHaveBeenCalled();
  });

  it('does not invoke detection when disabled by parent video readiness gating', async () => {
    render(<DetectArucosButton onMarkersDetected={vi.fn()} disabled />);
    await settled();

    const button = screen.getByRole('button', { name: /Detect Arucos/i }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(mocks.detectMarkersInStillFrame).not.toHaveBeenCalled();
  });
});
