import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GridHeatmapTracker } from '../components/CoverageHeatmap';
import { CalibrationResult, CapturedFrame, Corner } from '../lib/calibrationTypes';
import { useCalibrationStore } from './calibrationStore';

const workerMocks = vi.hoisted(() => ({
  calibrate: vi.fn(),
  terminate: vi.fn(async () => {}),
}));

vi.mock('../lib/calibrateInWorker', () => ({
  CalibrateInWorker: class {
    calibrate = workerMocks.calibrate;
    terminate = workerMocks.terminate;
  },
}));

function makeFrame(id: string, corners: Corner[], perViewError?: number): CapturedFrame {
  return {
    id,
    imageBlob: null,
    corners,
    timestamp: 1000,
    perViewError,
  };
}

function makeResult(rms: number, perViewErrors: number[]): CalibrationResult {
  return {
    rms,
    cameraMatrix: [
      [500, 0, 320],
      [0, 500, 240],
      [0, 0, 1],
    ],
    distCoeffs: [0, 0, 0, 0, 0],
    newCameraMatrix: [
      [500, 0, 320],
      [0, 500, 240],
      [0, 0, 1],
    ],
    perViewErrors,
  };
}

function resetStore() {
  useCalibrationStore.setState({
    videoElement: null,
    frameWidth: 640,
    frameHeight: 480,
    isStreaming: false,
    cornerWorker: null,
    workerCleanup: null,
    startPromise: null,
    stopRequested: false,
    startingElement: null,
    currentCorners: null,
    currentFrameImageData: null,
    heatmapTracker: new GridHeatmapTracker(10, 10, 640, 480),
    heatmapTick: 0,
    rejectedReason: null,
    detectionFps: 0,
    capturedFrames: [],
    showGallery: false,
    patternSize: { width: 9, height: 6 },
    squareSize: 1.0,
    isAutoCaptureEnabled: true,
    zeroTangentDist: false,
    isCalibrating: false,
    calibrationResult: null,
    calibrationStale: false,
    calibrationError: null,
  });
}

describe('calibrationStore', () => {
  beforeEach(() => {
    resetStore();
    workerMocks.calibrate.mockReset();
    workerMocks.terminate.mockClear();
  });

  afterEach(() => {
    resetStore();
  });

  it('rebuilds heatmap, syncs worker poses, and preserves perViewError/stale when >= 3 frames remain after deleteFrame', () => {
    const syncPoses = vi.fn(async () => {});
    const tracker = new GridHeatmapTracker(10, 10, 100, 100);
    const c1 = [{ x: 5, y: 5 }];
    const c2 = [{ x: 25, y: 25 }];
    const c3 = [{ x: 55, y: 55 }];
    const c4 = [{ x: 85, y: 85 }];
    tracker.rebuild([c1, c2, c3, c4]);

    useCalibrationStore.setState({
      heatmapTracker: tracker,
      heatmapTick: 1,
      cornerWorker: { syncPoses } as any,
      capturedFrames: [makeFrame('f1', c1, 0.2), makeFrame('f2', c2, 0.3), makeFrame('f3', c3, 0.4), makeFrame('f4', c4, 2.0)],
      calibrationResult: makeResult(0.5, [0.2, 0.3, 0.4, 2.0]),
      calibrationStale: false,
    });

    useCalibrationStore.getState().deleteFrame('f1');

    const state = useCalibrationStore.getState();
    expect(state.capturedFrames.map(f => f.id)).toEqual(['f2', 'f3', 'f4']);
    expect(state.capturedFrames.map(f => f.perViewError)).toEqual([0.3, 0.4, 2.0]);
    expect(state.calibrationResult).not.toBeNull();
    expect(state.calibrationStale).toBe(true);
    expect(state.heatmapTick).toBe(2);
    expect(tracker.bins[0]).toBe(0);
    expect(tracker.coverage()).toBeCloseTo(0.03);
    expect(syncPoses).toHaveBeenCalledWith([c2, c3, c4]);
  });

  it('clears calibrationResult and calibrationStale when deleteFrame drops capturedFrames below 3', () => {
    const tracker = new GridHeatmapTracker(10, 10, 100, 100);
    const c1 = [{ x: 5, y: 5 }];
    const c2 = [{ x: 25, y: 25 }];
    const c3 = [{ x: 55, y: 55 }];
    tracker.rebuild([c1, c2, c3]);

    useCalibrationStore.setState({
      heatmapTracker: tracker,
      capturedFrames: [makeFrame('f1', c1, 0.2), makeFrame('f2', c2, 0.3), makeFrame('f3', c3, 0.4)],
      calibrationResult: makeResult(0.3, [0.2, 0.3, 0.4]),
      calibrationStale: false,
    });

    useCalibrationStore.getState().deleteFrame('f2');

    const state = useCalibrationStore.getState();
    expect(state.capturedFrames.map(f => f.id)).toEqual(['f1', 'f3']);
    expect(state.calibrationResult).toBeNull();
    expect(state.calibrationStale).toBe(false);
    expect(state.capturedFrames.every(f => f.perViewError === undefined)).toBe(true);
    expect(tracker.coverage()).toBeCloseTo(0.02);
  });

  it('marks calibrationStale when captureFrame adds a frame after calibration', async () => {
    useCalibrationStore.setState({
      currentCorners: [{ x: 10, y: 10 }],
      currentFrameImageData: new ImageData(16, 16),
      calibrationResult: makeResult(0.2, [0.2, 0.2, 0.2]),
      calibrationStale: false,
    });

    const id = await useCalibrationStore.getState().captureFrame();
    expect(id).toBeTruthy();
    expect(useCalibrationStore.getState().capturedFrames).toHaveLength(1);
    expect(useCalibrationStore.getState().calibrationStale).toBe(true);
  });

  it('resets calibrationResult, calibrationStale, and calibrationError on startCamera and resetCalibration', async () => {
    useCalibrationStore.setState({
      calibrationResult: makeResult(0.4, [0.4, 0.4, 0.4]),
      calibrationStale: true,
      calibrationError: 'stale error',
    });

    useCalibrationStore.getState().resetCalibration();
    expect(useCalibrationStore.getState().calibrationResult).toBeNull();
    expect(useCalibrationStore.getState().calibrationStale).toBe(false);
    expect(useCalibrationStore.getState().calibrationError).toBeNull();

    useCalibrationStore.setState({
      calibrationResult: makeResult(0.4, [0.4, 0.4, 0.4]),
      calibrationStale: true,
      calibrationError: 'old error',
    });

    // Empty MediaStream rejects immediately after startCamera initializes/clears session state.
    await expect(useCalibrationStore.getState().startCamera(new MediaStream())).rejects.toThrow('Invalid MediaStream');
    expect(useCalibrationStore.getState().calibrationResult).toBeNull();
    expect(useCalibrationStore.getState().calibrationStale).toBe(false);
    expect(useCalibrationStore.getState().calibrationError).toBeNull();
  });

  it('dropHighErrorFrames removes outliers when >= 3 non-outliers remain (including after manual delete) and refuses otherwise', () => {
    const syncPoses = vi.fn(async () => {});
    const tracker = new GridHeatmapTracker(10, 10, 100, 100);
    const c1 = [{ x: 5, y: 5 }];
    const c2 = [{ x: 15, y: 15 }];
    const c3 = [{ x: 25, y: 25 }];
    const c4 = [{ x: 35, y: 35 }];
    const c5 = [{ x: 75, y: 75 }];
    tracker.rebuild([c1, c2, c3, c4, c5]);

    useCalibrationStore.setState({
      heatmapTracker: tracker,
      cornerWorker: { syncPoses } as any,
      capturedFrames: [
        makeFrame('f1', c1, 0.2),
        makeFrame('f2', c2, 0.3),
        makeFrame('f3', c3, 0.4),
        makeFrame('f4', c4, 0.35),
        makeFrame('f5', c5, 1.5), // > 0.5 * 1.5 = 0.75
      ],
      calibrationResult: makeResult(0.5, [0.2, 0.3, 0.4, 0.35, 1.5]),
      calibrationStale: false,
    });

    // Delete one good frame manually first -> 4 remain (3 good + 1 outlier).
    useCalibrationStore.getState().deleteFrame('f4');
    expect(useCalibrationStore.getState().calibrationStale).toBe(true);

    const dropped = useCalibrationStore.getState().dropHighErrorFrames();
    expect(dropped).toBe(1);
    expect(useCalibrationStore.getState().capturedFrames.map(f => f.id)).toEqual(['f1', 'f2', 'f3']);
    expect(tracker.coverage()).toBeCloseTo(0.03);
    expect(syncPoses).toHaveBeenLastCalledWith([c1, c2, c3]);

    // Now simulate 3 frames with 1 outlier: dropping would leave 2 < 3, so must return 0.
    useCalibrationStore.setState({
      capturedFrames: [makeFrame('f1', c1, 0.2), makeFrame('f2', c2, 0.3), makeFrame('f3', c3, 2.0)],
      calibrationResult: makeResult(0.5, [0.2, 0.3, 2.0]),
    });
    expect(useCalibrationStore.getState().dropHighErrorFrames()).toBe(0);
    expect(useCalibrationStore.getState().capturedFrames).toHaveLength(3);
  });

  it('guards runCalibration on < 3 frames, invalid dimensions, concurrent calls, and worker failures', async () => {
    // < 3 frames
    useCalibrationStore.setState({
      capturedFrames: [makeFrame('f1', []), makeFrame('f2', [])],
      frameWidth: 640,
      frameHeight: 480,
    });
    await useCalibrationStore.getState().runCalibration();
    expect(useCalibrationStore.getState().calibrationError).toMatch(/At least 3 frames/i);
    expect(workerMocks.calibrate).not.toHaveBeenCalled();

    // zero dimensions
    useCalibrationStore.setState({
      capturedFrames: [makeFrame('f1', []), makeFrame('f2', []), makeFrame('f3', [])],
      frameWidth: 0,
      frameHeight: 480,
    });
    await useCalibrationStore.getState().runCalibration();
    expect(useCalibrationStore.getState().calibrationError).toMatch(/dimensions/i);
    expect(workerMocks.calibrate).not.toHaveBeenCalled();

    // worker error handling + concurrency guard
    let rejectCalibration!: (err: Error) => void;
    workerMocks.calibrate.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectCalibration = reject;
        })
    );
    useCalibrationStore.setState({ frameWidth: 640, frameHeight: 480 });
    const first = useCalibrationStore.getState().runCalibration();
    const second = useCalibrationStore.getState().runCalibration();
    expect(workerMocks.calibrate).toHaveBeenCalledTimes(1);
    expect(useCalibrationStore.getState().isCalibrating).toBe(true);

    rejectCalibration(new Error('solver exploded'));
    await Promise.all([first, second]);

    const state = useCalibrationStore.getState();
    expect(state.isCalibrating).toBe(false);
    expect(state.calibrationError).toBe('solver exploded');
    expect(workerMocks.terminate).toHaveBeenCalledTimes(1);
  });

  it('maps perViewError by frame id and preserves calibrationStale when frames change mid-calibration', async () => {
    let resolveCalibration!: (res: CalibrationResult) => void;
    workerMocks.calibrate.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveCalibration = resolve;
        })
    );

    const frames = [makeFrame('a', []), makeFrame('b', []), makeFrame('c', [])];
    useCalibrationStore.setState({
      capturedFrames: frames,
      frameWidth: 640,
      frameHeight: 480,
      calibrationStale: false,
    });

    const pending = useCalibrationStore.getState().runCalibration();

    // Mutate capturedFrames while calibration is running: delete 'b' and append 'd'.
    useCalibrationStore.setState({
      capturedFrames: [makeFrame('a', []), makeFrame('c', []), makeFrame('d', [])],
    });

    resolveCalibration(makeResult(0.42, [0.11, 0.22, 0.33]));
    await pending;

    const state = useCalibrationStore.getState();
    expect(state.calibrationResult?.rms).toBe(0.42);
    expect(state.calibrationStale).toBe(true);
    expect(state.capturedFrames.map(f => ({ id: f.id, perViewError: f.perViewError }))).toEqual([
      { id: 'a', perViewError: 0.11 },
      { id: 'c', perViewError: 0.33 },
      { id: 'd', perViewError: undefined },
    ]);
  });
});
