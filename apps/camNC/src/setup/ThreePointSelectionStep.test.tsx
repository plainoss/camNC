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
  videoMode: 'ready' as 'ready' | 'loading' | 'error',
  videoErrorMessage: 'Stream timed out',
  activeCamId: 'cam-1' as string | null,
  camSources: {
    'cam-1': { name: 'Top Cam', hasSetup: true },
  } as Record<string, { name: string; hasSetup: boolean }>,
}));

const kNeverSettles = new Promise<void>(() => {});

vi.mock('@/calibration/UnskewTsl', () => ({
  UnskewedVideoMesh: () => {
    if (mocks.videoMode === 'loading') {
      throw kNeverSettles;
    }
    if (mocks.videoMode === 'error') {
      throw new Error(mocks.videoErrorMessage);
    }
    return null;
  },
}));

vi.mock('@/components/page-header', () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

vi.mock('@/components/AddCameraSteps', () => ({
  AddCameraSteps: ({ current, showReuse }: { current: string; showReuse: boolean }) => (
    <div data-testid="add-camera-steps" data-current={current} data-show-reuse={String(showReuse)} />
  ),
}));

vi.mock('@/components/LoadingVideoOverlay', () => ({
  LoadingVideoOverlay: () => <div data-testid="loading-video-overlay">Loading Video...</div>,
}));

vi.mock('@/store/cam-import', () => ({
  hasSetup: (camera: { hasSetup?: boolean }) => Boolean(camera?.hasSetup),
}));

vi.mock('@/store/store', () => ({
  useCamSource: () => (mocks.activeCamId ? (mocks.camSources[mocks.activeCamId] ?? null) : null),
  useStore: (selector: (s: { camSources: typeof mocks.camSources; activeCamId: string | null }) => unknown) =>
    selector({ camSources: mocks.camSources, activeCamId: mocks.activeCamId }),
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
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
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
    mocks.videoMode = 'ready';
    mocks.videoErrorMessage = 'Stream timed out';
    mocks.activeCamId = 'cam-1';
    mocks.camSources = {
      'cam-1': { name: 'Top Cam', hasSetup: true },
    };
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

  it('links Back to /setup/marker-positions, excludes activeCamId from showReuse, and disables Reset when markers are empty', async () => {
    render(<ThreePointSelectionStep />);
    await settled();

    const backLink = screen.getByRole('link', { name: 'Back' });
    expect(backLink.getAttribute('href')).toBe('/setup/marker-positions');

    const steps = screen.getByTestId('add-camera-steps');
    expect(steps.getAttribute('data-current')).toBe('markers');
    expect(steps.getAttribute('data-show-reuse')).toBe('false');

    const resetButton = screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement;
    expect(resetButton.disabled).toBe(true);

    const detected = [makeMarker(0), makeMarker(1), makeMarker(2), makeMarker(3)];
    mocks.detectMarkersInStillFrame.mockResolvedValue(detected);
    fireEvent.click(screen.getByRole('button', { name: /Detect Arucos/i }));
    await waitFor(() => expect(resetButton.disabled).toBe(false));

    fireEvent.click(resetButton);
    await waitFor(() => expect(resetButton.disabled).toBe(true));
  });

  it('shows Reuse setup step when another camera besides activeCamId has setup', async () => {
    mocks.camSources = {
      'cam-1': { name: 'Top Cam', hasSetup: true },
      'cam-2': { name: 'Side Cam', hasSetup: true },
    };
    render(<ThreePointSelectionStep />);
    await settled();

    expect(screen.getByTestId('add-camera-steps').getAttribute('data-show-reuse')).toBe('true');
  });

  it('shows LoadingVideoOverlay and disables Detect Arucos while video is loading', async () => {
    mocks.videoMode = 'loading';
    render(<ThreePointSelectionStep />);
    await settled();

    await waitFor(() => expect(screen.getByTestId('loading-video-overlay')).toBeDefined());
    const detectButton = screen.getByRole('button', { name: /Detect Arucos/i }) as HTMLButtonElement;
    expect(detectButton.disabled).toBe(true);
  });

  it('shows stream error and disables Detect Arucos when video fails to load', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.videoMode = 'error';
      mocks.videoErrorMessage = 'Camera disconnected';
      render(<ThreePointSelectionStep />);
      await settled();

      await waitFor(() => expect(screen.getByText(/Error loading camera video: Camera disconnected/)).toBeDefined());
      const detectButton = screen.getByRole('button', { name: /Detect Arucos/i }) as HTMLButtonElement;
      expect(detectButton.disabled).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
