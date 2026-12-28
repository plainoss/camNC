import { projectPoints } from '@/calibration/solveP3P';
import type { IMarker } from '@/setup/detect-aruco';
import { useStore } from '@/store/store';
import { cleanup, renderHook } from '@testing-library/react';
import { Box2, Matrix3, Vector2, Vector3 } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAutoScanMarkers } from './useAutoScanMarkers';

const mocks = vi.hoisted(() => ({
  scan: vi.fn<() => Promise<IMarker[]>>(),
  init: vi.fn<() => Promise<void>>(),
  replaceStream: vi.fn<() => Promise<void>>(),
  dispose: undefined as undefined | ReturnType<typeof vi.fn<() => Promise<void>>>,
  ensureOpenCvIsLoaded: vi.fn<() => Promise<void>>(),
  realEnsureOpenCvIsLoaded: null as null | (() => Promise<void>),
  applyAutoScannedMarkers: vi.fn(),
  realSetMarkersAndRecompute: null as null | ((markers: IMarker[]) => number),
  workerTerminate: vi.fn(),
  releaseVideoSource: vi.fn(),
  acquireVideoSource: vi.fn(),
  createVideoStreamProcessor: vi.fn(),
  registerThreeJsTransferHandlers: vi.fn(),
  attachMediaStreamTrackReplacer: vi.fn(),
}));

vi.mock('comlink', async importOriginal => {
  const actual = await importOriginal<typeof import('comlink')>();
  return {
    ...actual,
    wrap: vi.fn(() => ({
      init: mocks.init,
      scan: mocks.scan,
      replaceStream: mocks.replaceStream,
      ...(mocks.dispose ? { dispose: mocks.dispose } : {}),
    })),
    transfer: vi.fn((val: unknown) => val),
  };
});

vi.mock('@wbcnc/go2webrtc/use-video-source', async importOriginal => {
  const actual = await importOriginal<typeof import('@wbcnc/go2webrtc/use-video-source')>();
  return {
    ...actual,
    acquireVideoSource: mocks.acquireVideoSource,
    releaseVideoSource: mocks.releaseVideoSource,
  };
});

vi.mock('@wbcnc/video-worker-utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@wbcnc/video-worker-utils')>();
  return {
    ...actual,
    createVideoStreamProcessor: mocks.createVideoStreamProcessor,
    registerThreeJsTransferHandlers: mocks.registerThreeJsTransferHandlers,
    attachMediaStreamTrackReplacer: mocks.attachMediaStreamTrackReplacer,
  };
});

vi.mock('@wbcnc/load-opencv', async importOriginal => {
  const actual = await importOriginal<typeof import('@wbcnc/load-opencv')>();
  mocks.realEnsureOpenCvIsLoaded = actual.ensureOpenCvIsLoaded;
  return {
    ...actual,
    ensureOpenCvIsLoaded: mocks.ensureOpenCvIsLoaded,
  };
});

vi.mock('@/store/store-p3p', async importOriginal => {
  const actual = await importOriginal<typeof import('@/store/store-p3p')>();
  mocks.realSetMarkersAndRecompute = actual.setMarkersAndRecompute;
  mocks.applyAutoScannedMarkers.mockImplementation((markers: IMarker[], expectedCamId?: string) =>
    actual.applyAutoScannedMarkers(markers, expectedCamId)
  );
  return {
    ...actual,
    applyAutoScannedMarkers: mocks.applyAutoScannedMarkers,
  };
});

const kCamMatrix = new Matrix3().set(1500, 0, 960, 0, 1500, 540, 0, 0, 1);
const kMarkerCenters = [new Vector3(50, 50, 0), new Vector3(50, 550, 0), new Vector3(550, 550, 0), new Vector3(550, 50, 0)];
const kTagSize = 30;
const kTrueR = new Matrix3().set(1, 0, 0, 0, -1, 0, 0, 0, -1);
const kTrueT = new Vector3(-300, 300, 1200);

function makeProjectedMarkers(t = kTrueT): IMarker[] {
  const as2 = kTagSize / 2;
  return kMarkerCenters.map((center, id) => {
    const corners3D = [
      new Vector3(-as2, as2, 0).add(center),
      new Vector3(as2, as2, 0).add(center),
      new Vector3(as2, -as2, 0).add(center),
      new Vector3(-as2, -as2, 0).add(center),
    ];
    return {
      id,
      corners: projectPoints(corners3D, kCamMatrix, kTrueR, t),
    };
  });
}

function seedCameras(activeCamId: string | null = 'cam-1') {
  const baseCalibration = {
    calibration_matrix: kCamMatrix.clone(),
    new_camera_matrix: kCamMatrix.clone(),
    distortion_coefficients: [0, 0, 0, 0, 0],
  };
  useStore.setState({
    ...useStore.getInitialState(),
    activeCamId,
    machineBounds: new Box2(new Vector2(0, 0), new Vector2(600, 600)),
    pnpResult: null,
    camSources: {
      'cam-1': {
        name: 'Top Camera',
        url: 'webcam:1',
        maxResolution: [1920, 1080],
        calibration: baseCalibration,
        extrinsics: { R: kTrueR.clone(), t: kTrueT.clone() },
        markerPositions: kMarkerCenters.map(v => v.clone()),
        arucoTagSize: kTagSize,
      },
      'cam-2': {
        name: 'Side Camera',
        url: 'webcam:2',
        maxResolution: [1920, 1080],
        calibration: baseCalibration,
        extrinsics: { R: kTrueR.clone(), t: kTrueT.clone() },
        markerPositions: kMarkerCenters.map(v => v.clone()),
        arucoTagSize: kTagSize,
      },
    },
  });
}

describe('useAutoScanMarkers', () => {
  const originalWorker = globalThis.Worker;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.dispose = undefined;
    await mocks.realEnsureOpenCvIsLoaded!();
    mocks.ensureOpenCvIsLoaded.mockResolvedValue(undefined);
    mocks.init.mockResolvedValue(undefined);
    mocks.replaceStream.mockResolvedValue(undefined);
    mocks.acquireVideoSource.mockImplementation(() => ({
      connectedPromise: Promise.resolve({ src: 'mock-stream' }),
    }));
    mocks.createVideoStreamProcessor.mockResolvedValue({
      cancel: vi.fn().mockResolvedValue(undefined),
    });
    mocks.attachMediaStreamTrackReplacer.mockReturnValue(vi.fn());

    globalThis.Worker = class MockWorker {
      terminate = mocks.workerTerminate;
    } as unknown as typeof Worker;

    seedCameras('cam-1');
  });

  afterEach(() => {
    cleanup();
    globalThis.Worker = originalWorker;
    useStore.setState(useStore.getInitialState(), true);
  });

  it('delegates detected markers to applyAutoScannedMarkers with activeCamId', async () => {
    const shiftedT = new Vector3(-270, 320, 1220);
    const shiftedMarkers = makeProjectedMarkers(shiftedT);
    mocks.scan.mockResolvedValue(shiftedMarkers);

    renderHook(() => useAutoScanMarkers({ intervalMs: 10_000, firstScanDelayMs: 5 }));

    await vi.waitFor(() => {
      expect(mocks.applyAutoScannedMarkers).toHaveBeenCalledTimes(1);
    });
    expect(mocks.applyAutoScannedMarkers).toHaveBeenCalledWith(shiftedMarkers, 'cam-1');
    const updatedT = useStore.getState().camSources['cam-1']?.extrinsics?.t;
    expect(updatedT?.x).toBeCloseTo(shiftedT.x, 1);
    expect(updatedT?.y).toBeCloseTo(shiftedT.y, 1);
    expect(updatedT?.z).toBeCloseTo(shiftedT.z, 1);
  });

  it('ignores stale async scan results when activeCamId changes during ensureOpenCvIsLoaded()', async () => {
    const shiftedMarkers = makeProjectedMarkers(new Vector3(-250, 280, 1180));
    mocks.scan.mockResolvedValue(shiftedMarkers);

    let resolveOpenCv!: () => void;
    mocks.ensureOpenCvIsLoaded.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolveOpenCv = resolve;
        })
    );

    renderHook(() => useAutoScanMarkers({ intervalMs: 10_000, firstScanDelayMs: 5 }));

    await vi.waitFor(() => {
      expect(mocks.ensureOpenCvIsLoaded).toHaveBeenCalledTimes(1);
    });

    const prevCam1T = useStore.getState().camSources['cam-1']!.extrinsics!.t.clone();
    const prevCam2T = useStore.getState().camSources['cam-2']!.extrinsics!.t.clone();

    // Switch active camera while ensureOpenCvIsLoaded() is still pending.
    useStore.getState().setActiveCam('cam-2');
    resolveOpenCv();
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(mocks.applyAutoScannedMarkers).not.toHaveBeenCalled();
    expect(useStore.getState().camSources['cam-1']!.extrinsics!.t.equals(prevCam1T)).toBe(true);
    expect(useStore.getState().camSources['cam-2']!.extrinsics!.t.equals(prevCam2T)).toBe(true);
  });

  it('ignores async scan results when service is disposed on the same activeCamId during ensureOpenCvIsLoaded()', async () => {
    const shiftedMarkers = makeProjectedMarkers(new Vector3(-250, 280, 1180));
    mocks.scan.mockResolvedValue(shiftedMarkers);

    let resolveOpenCv!: () => void;
    mocks.ensureOpenCvIsLoaded.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolveOpenCv = resolve;
        })
    );

    const { unmount } = renderHook(() => useAutoScanMarkers({ intervalMs: 10_000, firstScanDelayMs: 5 }));

    await vi.waitFor(() => {
      expect(mocks.ensureOpenCvIsLoaded).toHaveBeenCalledTimes(1);
    });

    const prevCam1T = useStore.getState().camSources['cam-1']!.extrinsics!.t.clone();

    // Unmount (same activeCamId, service disposed while awaiting ensureOpenCvIsLoaded)
    unmount();
    resolveOpenCv();
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(mocks.applyAutoScannedMarkers).not.toHaveBeenCalled();
    expect(useStore.getState().activeCamId).toBe('cam-1');
    expect(useStore.getState().camSources['cam-1']!.extrinsics!.t.equals(prevCam1T)).toBe(true);
  });

  it('does not corrupt existing extrinsics when scan produces > 3 px blur spike', async () => {
    const clean = makeProjectedMarkers();
    mocks.realSetMarkersAndRecompute!(clean);
    const prevExtrinsics = useStore.getState().camSources['cam-1']!.extrinsics;

    const blurred = clean.map((m, idx) => ({
      id: m.id,
      corners: m.corners.map((c, cIdx) => (idx === 0 && cIdx === 0 ? new Vector2(c.x + 30, c.y - 30) : c.clone())),
    }));
    mocks.scan.mockResolvedValue(blurred);

    renderHook(() => useAutoScanMarkers({ intervalMs: 10_000, firstScanDelayMs: 5 }));

    await vi.waitFor(() => {
      expect(mocks.applyAutoScannedMarkers).toHaveBeenCalledTimes(1);
    });
    expect(mocks.applyAutoScannedMarkers).toHaveReturnedWith('rejected-quality');
    expect(useStore.getState().camSources['cam-1']!.extrinsics).toBe(prevExtrinsics);
  });

  it('disposes worker proxy best-effort and cleans up stream/worker synchronously without blocking', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    mocks.createVideoStreamProcessor.mockResolvedValue(
      new ReadableStream({
        cancel: cancelSpy,
      })
    );
    const disposeSpy = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('worker already closed'));
    mocks.dispose = disposeSpy;
    mocks.scan.mockResolvedValue([]);

    const { unmount } = renderHook(() => useAutoScanMarkers({ intervalMs: 10_000, firstScanDelayMs: 5 }));

    await vi.waitFor(() => {
      expect(mocks.scan).toHaveBeenCalledTimes(1);
    });

    unmount();

    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(mocks.workerTerminate).toHaveBeenCalledTimes(1);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(mocks.releaseVideoSource).toHaveBeenCalledWith('webcam:1');
  });

  it('cleans up safely even when worker proxy does not expose dispose', async () => {
    mocks.dispose = undefined;
    mocks.scan.mockResolvedValue([]);

    const { unmount } = renderHook(() => useAutoScanMarkers({ intervalMs: 10_000, firstScanDelayMs: 5 }));

    await vi.waitFor(() => {
      expect(mocks.scan).toHaveBeenCalledTimes(1);
    });

    expect(() => unmount()).not.toThrow();
    expect(mocks.workerTerminate).toHaveBeenCalledTimes(1);
    expect(mocks.releaseVideoSource).toHaveBeenCalledWith('webcam:1');
  });
});
