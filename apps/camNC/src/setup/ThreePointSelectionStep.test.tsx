import { settled } from '@/test/settled';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Vector2 } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IMarker } from './detect-aruco';

const mocks = vi.hoisted(() => ({
  detectMarkersInStillFrame: vi.fn<() => Promise<IMarker[]>>(),
  setMarkersAndRecompute: vi.fn<(markers: IMarker[]) => number>(),
  navigate: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/calibration/UnskewTsl', () => ({
  UnskewedVideoMesh: () => null,
}));

vi.mock('@/components/page-header', () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

vi.mock('@/scene/PresentCanvas', () => ({
  PresentCanvas: ({ children }: { children: ReactNode }) => <div data-testid="present-canvas">{children}</div>,
}));

vi.mock('@react-three/drei', () => ({
  Line: () => null,
  Text: ({ children, position }: { children: ReactNode; position?: [number, number, number] }) => (
    <span data-testid="marker-label" data-x={position?.[0]} data-y={position?.[1]}>
      {children}
    </span>
  ),
}));

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
}));

vi.mock('@wbcnc/ui/components/sonner', () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}));

vi.mock('@/store/store-p3p', () => ({
  kExpectedMarkerCount: 4,
  getValidMarkers: (markers: IMarker[]) =>
    markers.filter((m, i, arr) => m.id >= 0 && m.id < 4 && arr.findIndex(x => x.id === m.id) === i).sort((a, b) => a.id - b.id),
  detectMarkersInStillFrame: mocks.detectMarkersInStillFrame,
  setMarkersAndRecompute: mocks.setMarkersAndRecompute,
  formatReprojectionError: (error: number) => `Reprojection error: ${error.toFixed(2)}px (< 1px is very good)`,
  useReprojectedMarkerPositions: () => [],
}));

import { ArucoPointsScene, ThreePointSelectionStep } from './ThreePointSelectionStep';

function makeMarker(id: number, xOffset = id * 100): IMarker {
  return {
    id,
    corners: [new Vector2(xOffset, 100), new Vector2(xOffset + 20, 100), new Vector2(xOffset + 20, 120), new Vector2(xOffset, 120)],
  };
}

describe('ThreePointSelectionStep', () => {
  beforeEach(() => {
    mocks.detectMarkersInStillFrame.mockReset();
    mocks.setMarkersAndRecompute.mockReset();
    mocks.navigate.mockReset();
    mocks.toastSuccess.mockReset();
    mocks.toastError.mockReset();
  });

  afterEach(cleanup);

  it('labels markers by marker.id rather than array index and falls back for unknown ids', async () => {
    const markers = [makeMarker(3, 300), makeMarker(1, 100), makeMarker(9, 900)];
    render(<ArucoPointsScene markers={markers} />);
    await settled();

    const labels = screen.getAllByTestId('marker-label');
    expect(labels.map(el => [el.textContent, el.getAttribute('data-x')])).toEqual([
      ['Marker 3: near (xmax, ymin)', '300'],
      ['Marker 1: near (xmin, ymax)', '100'],
      ['Marker 9', '900'],
    ]);
  });

  it('surfaces toast.error and does not crash or toast success when setMarkersAndRecompute throws', async () => {
    const detected = [makeMarker(2), makeMarker(0), makeMarker(3), makeMarker(1)];
    mocks.detectMarkersInStillFrame.mockResolvedValue(detected);
    mocks.setMarkersAndRecompute.mockImplementation(() => {
      throw new Error('solvePnP failed to find a valid pose.');
    });

    render(<ThreePointSelectionStep />);
    await settled();

    fireEvent.click(screen.getByRole('button', { name: /Detect Arucos/i }));
    await waitFor(() => expect(screen.getAllByTestId('marker-label')).toHaveLength(4));

    mocks.toastSuccess.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith('Could not solve camera pose', {
      description: 'solvePnP failed to find a valid pose.',
    });
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it('toasts success when setMarkersAndRecompute succeeds', async () => {
    const detected = [makeMarker(0), makeMarker(1), makeMarker(2), makeMarker(3)];
    mocks.detectMarkersInStillFrame.mockResolvedValue(detected);
    mocks.setMarkersAndRecompute.mockReturnValue(0.42);

    render(<ThreePointSelectionStep />);
    await settled();

    fireEvent.click(screen.getByRole('button', { name: /Detect Arucos/i }));
    await waitFor(() => expect(screen.getAllByTestId('marker-label')).toHaveLength(4));

    mocks.toastSuccess.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess.mock.calls[0]?.[0]).toBe('Updated camera extrinsics');
  });
});
