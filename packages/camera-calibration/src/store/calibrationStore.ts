import { toast } from '@wbcnc/ui/components/sonner';
import { attachMediaStreamTrackReplacer, createVideoStreamProcessor } from '@wbcnc/video-worker-utils';
import * as Comlink from 'comlink';
import { v4 as uuidv4 } from 'uuid';
import { create, StateCreator } from 'zustand';
import { GridHeatmapTracker } from '../components/CoverageHeatmap';
import { CalibrateInWorker } from '../lib/calibrateInWorker';
import { CalibrationResult, CapturedFrame, Corner, PatternSize } from '../lib/calibrationTypes';
import { createImageBlob } from '../lib/imageUtils';
import type { FrameEvent, FrameRejectedEvent, StreamCornerFinderWorkerAPI } from '../workers/streamCornerFinder.worker';

// -----------------------------------------------------------------------------
// Constants
// -----------------------------------------------------------------------------

// Constants section now empty, can be removed if no other constants are added

// -----------------------------------------------------------------------------
// Calibration‑settings interface (stability fields permanently removed)
// -----------------------------------------------------------------------------

export interface Resolution {
  width: number;
  height: number;
}

export interface CalibrationSettings {
  patternSize?: PatternSize;
  squareSize?: number;
  autoCapture?: boolean;
  zeroTangentDist?: boolean;
}

// -----------------------------------------------------------------------------
// Slice interfaces – only uniqueness retained
// -----------------------------------------------------------------------------

interface CameraSlice {
  videoElement: HTMLVideoElement | null;
  frameWidth: number;
  frameHeight: number;
  isStreaming: boolean;
  cornerWorker: Comlink.Remote<StreamCornerFinderWorkerAPI> | null;
  workerCleanup: (() => void) | null;
  // Promise for an in-flight startCamera call
  startPromise: Promise<void> | null;
  // Flag to indicate a stop was requested during start
  stopRequested: boolean;
  // Video element of an in-flight startCamera, so a stop can abort its play() (which waits for the first frame)
  startingElement: HTMLVideoElement | null;

  startCamera: (source: MediaStream | string, resolution?: Resolution) => Promise<void>;
  stopCamera: () => void;
  pauseProcessing: () => Promise<void>;
  resumeProcessing: () => Promise<void>;
  onLoadedMetadata: (el: HTMLVideoElement, maxResolution?: Resolution) => void;
}

type RejectedReason = FrameRejectedEvent['result'];

interface ProcessingSlice {
  currentCorners: Corner[] | null;
  currentFrameImageData: ImageData | null;
  heatmapTracker: GridHeatmapTracker | null;
  heatmapTick: number;
  rejectedReason: RejectedReason | null;
  // FPS from worker
  detectionFps: number;
  onFrameProcessed: (data: FrameEvent) => void;
}

interface CaptureSlice {
  capturedFrames: CapturedFrame[];
  showGallery: boolean;
  captureFrame: () => Promise<string | undefined>;
  deleteFrame: (id: string) => void;
  setShowGallery: (show: boolean) => void;
}

interface SettingsSlice {
  patternSize: PatternSize;
  squareSize: number;
  isAutoCaptureEnabled: boolean;
  zeroTangentDist: boolean;
  initializeSettings: (settings: CalibrationSettings) => void;
}

interface CalibrationResultSlice {
  isCalibrating: boolean;
  calibrationResult: CalibrationResult | null;
  calibrationStale: boolean;
  calibrationError: string | null;
  runCalibration: () => Promise<void>;
  resetCalibration: () => void;
  dropHighErrorFrames: () => number;
}

// -----------------------------------------------------------------------------
// Combined store type
// -----------------------------------------------------------------------------

type CalibrationState = CameraSlice & ProcessingSlice & CaptureSlice & SettingsSlice & CalibrationResultSlice;

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function getAspectRatio({ width, height }: Resolution) {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const d = gcd(width, height);
  return `${width / d}:${height / d}`;
}

// -----------------------------------------------------------------------------
// Camera slice (unchanged except for import removal)
// -----------------------------------------------------------------------------

const createCameraSlice: StateCreator<CalibrationState, [], [], CameraSlice> = (set, get) => ({
  videoElement: null,
  frameWidth: 0,
  frameHeight: 0,
  isStreaming: false,
  cornerWorker: null,
  workerCleanup: null,
  startPromise: null,
  stopRequested: false,
  startingElement: null,

  onLoadedMetadata: (el: HTMLVideoElement, maxResolution?: Resolution) => {
    if (get().stopRequested) return;

    const vidRes = { width: el.videoWidth, height: el.videoHeight };
    if (maxResolution && getAspectRatio(maxResolution) !== getAspectRatio(vidRes)) {
      toast.error('Aspect‑ratio mismatch', {
        description: `Expected ${getAspectRatio(maxResolution)}, got ${getAspectRatio(vidRes)}. Make sure to lock device in portrait mode.`,
        duration: Infinity,
        closeButton: true,
      });
      throw new Error('Aspect‑ratio mismatch between provided and video element');
    }
    const frameRes = maxResolution ?? vidRes;
    set({
      frameWidth: frameRes.width,
      frameHeight: frameRes.height,
      heatmapTracker: new GridHeatmapTracker(10, 10, frameRes.width, frameRes.height),
    });
  },

  startCamera: async (source, resolution) => {
    // Wait for any in-flight startCamera to complete
    const prev = get().startPromise;
    if (prev) await prev;

    // Stop any active camera (resets state)
    get().stopCamera();

    // Create new startPromise and reset stopRequested
    let resolveStart!: () => void;
    const startPromise = new Promise<void>(res => {
      resolveStart = res;
    });
    const el = document.createElement('video');
    el.autoplay = true;
    el.playsInline = true;
    el.muted = true;
    set({
      startPromise,
      stopRequested: false,
      startingElement: el,
      calibrationResult: null,
      calibrationStale: false,
      calibrationError: null,
    });
    let worker: Worker | null = null;

    // Everything below must be inside try so that startPromise always settles; otherwise every later
    // startCamera call would wait on it forever.
    try {
      el.addEventListener(
        'loadedmetadata',
        () => {
          get().onLoadedMetadata(el, resolution);
        },
        { once: true }
      );

      if (typeof source === 'string') {
        el.src = source;
        el.crossOrigin = 'anonymous';
      } else {
        if (!source.active || source.getVideoTracks().length === 0) {
          throw new Error('Invalid MediaStream provided to startCamera');
        }
        el.srcObject = source;
      }

      await el.play();

      const { patternSize } = get();
      const frameSize = resolution || {
        width: el.videoWidth,
        height: el.videoHeight,
      };

      const videoStream = await createVideoStreamProcessor(source);

      worker = new Worker(new URL('../workers/streamCornerFinder.worker.ts', import.meta.url), { type: 'module' });
      const workerProxy = Comlink.wrap<StreamCornerFinderWorkerAPI>(worker);

      await workerProxy.init(
        Comlink.transfer(videoStream as any, [videoStream as any]),
        // Comlink.transfer(videoStream, []),
        patternSize,
        frameSize,
        Comlink.proxy(get().onFrameProcessed)
      );

      await workerProxy.start();

      // Attach automatic track-replacement if the source is a live MediaStream
      let replacerCleanup: (() => void) | null = null;
      if (source instanceof MediaStream) {
        replacerCleanup = attachMediaStreamTrackReplacer(source, workerProxy);
      }

      const startedWorker = worker;
      const cleanup = () => {
        console.log('[CalibrationStore] Cleaning up corner worker');
        workerProxy.stop().catch(console.error);
        startedWorker.terminate();
        replacerCleanup?.();
        // if (source instanceof MediaStream)
        //   source.getVideoTracks().forEach((t) => t.stop());
      };

      if (!get().stopRequested) {
        set({
          videoElement: el,
          isStreaming: true,
          capturedFrames: [],
          currentCorners: null,
          currentFrameImageData: null,
          rejectedReason: null,
          detectionFps: 0,
          calibrationResult: null,
          calibrationStale: false,
          calibrationError: null,
          cornerWorker: workerProxy,
          workerCleanup: cleanup,
        });
      } else {
        cleanup();
        el.pause();
      }
    } catch (error) {
      worker?.terminate();
      el.pause();
      // stopCamera() aborted this start; nothing failed.
      if (get().stopRequested && error instanceof DOMException && error.name === 'AbortError') return;
      console.error('[CalibrationStore] Failed to start camera:', error);
      throw error;
    } finally {
      resolveStart();
      set({ startPromise: null, startingElement: null });
    }
  },

  stopCamera: () => {
    const { videoElement, workerCleanup, startingElement } = get();
    // Signal any in-flight startCamera to abort
    set({ stopRequested: true });
    // A start waits in play() until the first frame, forever if none ever arrives (e.g. a stream the browser cannot
    // decode); pausing rejects that play(), so the next startCamera does not wait behind it.
    startingElement?.pause();

    // Clean up active worker if any
    if (workerCleanup) {
      workerCleanup();
    }

    // Clean up video element
    if (videoElement) {
      videoElement.pause();
      videoElement.srcObject = null;
    }

    set({
      videoElement: null,
      isStreaming: false,
      frameWidth: 0,
      frameHeight: 0,
      rejectedReason: null,
      currentCorners: null,
      currentFrameImageData: null,
      detectionFps: 0,
      cornerWorker: null,
      workerCleanup: null,
    });
  },

  pauseProcessing: async () => {
    const { cornerWorker } = get();
    if (cornerWorker) {
      try {
        await cornerWorker.pause();
        console.log('[CalibrationStore] Processing paused');
      } catch (error) {
        console.error('[CalibrationStore] Failed to pause processing:', error);
      }
    }
  },

  resumeProcessing: async () => {
    const { cornerWorker } = get();
    if (cornerWorker) {
      try {
        await cornerWorker.resume();
        console.log('[CalibrationStore] Processing resumed');
      } catch (error) {
        console.error('[CalibrationStore] Failed to resume processing:', error);
      }
    }
  },
});

// Processing slice
const createProcessingSlice: StateCreator<CalibrationState, [], [], ProcessingSlice> = (set, get) => ({
  currentCorners: null,
  currentFrameImageData: null,
  detectionFps: 0,
  heatmapTracker: null,
  heatmapTick: 0,
  rejectedReason: null,
  onFrameProcessed: (data: FrameEvent) => {
    if (data.result === 'capture') {
      set({
        currentCorners: data.corners,
        currentFrameImageData: data.imageData,
        detectionFps: data.fps,
        rejectedReason: null,
      });
      if (get().isAutoCaptureEnabled) {
        get()
          .captureFrame()
          .catch(e => console.error('Auto‑capture failed', e));
      }
    } else {
      set({
        currentCorners: data.corners,
        currentFrameImageData: null,
        rejectedReason: data.result,
        detectionFps: data.fps,
      });
    }
  },
});

// Capture slice (unchanged except for uniqueness reset after delete)

const createCaptureSlice: StateCreator<CalibrationState, [], [], CaptureSlice> = (set, get) => ({
  capturedFrames: [],
  showGallery: false,

  captureFrame: async () => {
    const { currentCorners, currentFrameImageData, heatmapTracker } = get();
    if (!currentCorners) {
      toast.warning('No chessboard detected to capture', {
        id: 'no-chessboard-detected',
      });
      return;
    }
    if (!currentFrameImageData) {
      throw new Error('No ImageData available for capture');
    }
    if (!heatmapTracker) {
      throw new Error('No heatmap tracker available for capture');
    }
    heatmapTracker.addCorners(currentCorners);
    set({ heatmapTick: get().heatmapTick + 1 });

    try {
      const blob = await createImageBlob(currentFrameImageData, 'image/jpeg', 0.9);
      const id = uuidv4();
      const frame: CapturedFrame = {
        id,
        imageBlob: blob,
        corners: currentCorners,
        timestamp: Date.now(),
      };
      set(s => ({
        capturedFrames: [...s.capturedFrames, frame],
        calibrationStale: s.calibrationResult !== null ? true : s.calibrationStale,
      }));
      return id;
    } catch (err) {
      console.error('Error creating image blob', err);
    }
  },

  deleteFrame: id => {
    removeFramesFromStore(get, set, new Set([id]));
  },

  setShowGallery: show => set({ showGallery: show }),
});

// Settings slice
const createSettingsSlice: StateCreator<CalibrationState, [], [], SettingsSlice> = set => ({
  patternSize: { width: 9, height: 6 },
  squareSize: 1.0,
  isAutoCaptureEnabled: true,
  zeroTangentDist: false,
  initializeSettings: s =>
    set(st => ({
      patternSize: s.patternSize ?? st.patternSize,
      squareSize: s.squareSize ?? st.squareSize,
      isAutoCaptureEnabled: s.autoCapture ?? st.isAutoCaptureEnabled,
      zeroTangentDist: !!s.zeroTangentDist,
    })),
});

function removeFramesFromStore(
  get: () => CalibrationState,
  set: (partial: Partial<CalibrationState> | ((state: CalibrationState) => Partial<CalibrationState>)) => void,
  ids: ReadonlySet<string>
): number {
  const { capturedFrames, heatmapTracker, cornerWorker } = get();
  const nextFrames = capturedFrames.filter(f => !ids.has(f.id));
  const removed = capturedFrames.length - nextFrames.length;
  if (removed === 0) {
    return 0;
  }

  const remainingCorners = nextFrames.map(f => f.corners);
  heatmapTracker?.rebuild(remainingCorners);
  cornerWorker?.syncPoses(remainingCorners).catch(console.error);

  set(state => {
    if (nextFrames.length < 3) {
      return {
        capturedFrames: nextFrames.map(f => (f.perViewError !== undefined ? { ...f, perViewError: undefined } : f)),
        calibrationResult: null,
        calibrationStale: false,
        heatmapTick: state.heatmapTick + 1,
      };
    }
    return {
      capturedFrames: nextFrames,
      calibrationStale: state.calibrationResult !== null ? true : state.calibrationStale,
      heatmapTick: state.heatmapTick + 1,
    };
  });

  return removed;
}

// Calibration‑result slice
const createCalibrationResultSlice: StateCreator<CalibrationState, [], [], CalibrationResultSlice> = (set, get) => ({
  calibrationResult: null,
  isCalibrating: false,
  calibrationStale: false,
  calibrationError: null,
  runCalibration: async () => {
    if (get().isCalibrating) {
      return;
    }

    const { capturedFrames, patternSize, frameWidth, frameHeight, squareSize, zeroTangentDist } = get();
    if (capturedFrames.length < 3) {
      set({ calibrationError: 'At least 3 frames are required for calibration' });
      return;
    }
    if (frameWidth <= 0 || frameHeight <= 0) {
      set({ calibrationError: 'Camera frame dimensions must be positive for calibration' });
      return;
    }

    const frames = capturedFrames.map(f => ({
      ...f,
      // Blob not needed for calibration, don't sent to worker
      imageBlob: null,
    }));
    const calibratedIds = frames.map(f => f.id);

    set({ isCalibrating: true, calibrationError: null });
    let worker: CalibrateInWorker | null = null;
    try {
      worker = new CalibrateInWorker();
      const result = await worker.calibrate(frames, patternSize, { width: frameWidth, height: frameHeight }, squareSize, zeroTangentDist);
      const errorById = new Map<string, number>();
      calibratedIds.forEach((id, idx) => {
        const err = result.perViewErrors[idx];
        if (err !== undefined) {
          errorById.set(id, err);
        }
      });

      set(state => {
        const changedDuringRun =
          state.capturedFrames.length !== calibratedIds.length || state.capturedFrames.some((f, i) => f.id !== calibratedIds[i]);
        const updatedFrames = state.capturedFrames.map(f => ({
          ...f,
          perViewError: errorById.get(f.id),
        }));
        return {
          calibrationResult: result,
          capturedFrames: updatedFrames,
          calibrationStale: changedDuringRun,
        };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ calibrationError: message || 'Calibration failed' });
    } finally {
      set({ isCalibrating: false });
      await worker?.terminate();
    }
  },

  resetCalibration: () => {
    const { cornerWorker, heatmapTracker } = get();
    // The worker only accepts poses that differ from all previously accepted ones; forget them as well.
    cornerWorker?.resetPoses().catch(console.error);
    heatmapTracker?.clear();
    set(state => ({
      capturedFrames: [],
      calibrationResult: null,
      calibrationStale: false,
      calibrationError: null,
      heatmapTick: state.heatmapTick + 1,
    }));
  },

  dropHighErrorFrames: () => {
    const { calibrationResult, capturedFrames } = get();
    if (!calibrationResult) {
      return 0;
    }
    const threshold = calibrationResult.rms * 1.5;
    const outlierIds = new Set(capturedFrames.filter(f => f.perViewError !== undefined && f.perViewError > threshold).map(f => f.id));
    if (outlierIds.size === 0 || capturedFrames.length - outlierIds.size < 3) {
      return 0;
    }
    return removeFramesFromStore(get, set, outlierIds);
  },
});

// -----------------------------------------------------------------------------
// Store factory – combine slices
// -----------------------------------------------------------------------------

export const useCalibrationStore = create<CalibrationState>()((...a) => ({
  ...createCameraSlice(...a),
  ...createProcessingSlice(...a),
  ...createCaptureSlice(...a),
  ...createSettingsSlice(...a),
  ...createCalibrationResultSlice(...a),
}));
