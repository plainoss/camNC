import { cv2, ensureOpenCvIsLoaded } from '@wbcnc/load-opencv';
import { ensureReadableStream } from '@wbcnc/video-worker-utils';
import * as Comlink from 'comlink';
import { convertCorners } from '../lib/calibrationCore';
import { Corner } from '../lib/calibrationTypes';
import { PoseUniquenessGate } from './poseUniquenessGate';

const BOARD_BLUR_THRESH = 80;

export interface FrameCaptureEvent {
  corners: Corner[];
  imageData: ImageData;
  fps: number;
  result: 'capture';
}

export interface FrameRejectedEvent {
  corners?: Corner[];
  result: 'blurry' | 'not_unique' | 'not_found';
  fps: number;
}

export type FrameEvent = FrameCaptureEvent | FrameRejectedEvent;

/**
 * Converts a VideoFrame to ImageData using OffscreenCanvas
 */
async function frameToImageData(
  frame: VideoFrame,
  width: number,
  height: number,
  ctx: OffscreenCanvasRenderingContext2D
): Promise<ImageData> {
  try {
    const bitmap = await createImageBitmap(frame);
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
  } finally {
    // Always release the frame, camera pipelines only have a small pool of them.
    frame.close();
  }
  return ctx.getImageData(0, 0, width, height);
}

export class StreamCornerFinderWorker {
  private reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  private isProcessing = false;
  private isPaused = false;
  private isInitialized = false;

  // OpenCV-related state
  private srcMat: cv2.Mat | null = null;
  private grayMat: cv2.Mat | null = null;
  private cornersMatFull: cv2.Mat | null = null;
  private patternSizeCv: cv2.Size | null = null;
  private poseGate: PoseUniquenessGate | null = null;

  // Canvas for video frame processing
  private offscreenCanvas: OffscreenCanvas | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;

  // Frame dimensions
  private frameWidth = 0;
  private frameHeight = 0;

  // FPS tracking
  private lastFrameTime: number = 0;
  private currentFps: number = 0;

  // Event handlers (set during init)
  private onFrameProcessed?: (data: FrameEvent) => void;

  private _lapVariance(mat: cv2.Mat, mask?: cv2.Mat): number {
    let lap: cv2.Mat | null = null;
    let mean: cv2.Mat | null = null;
    let std: cv2.Mat | null = null;
    try {
      lap = new cv2.Mat();
      cv2.Laplacian(mat, lap, cv2.CV_64F);

      mean = new cv2.Mat();
      std = new cv2.Mat();
      if (mask) {
        cv2.meanStdDev(lap, mean, std, mask);
      } else {
        cv2.meanStdDev(lap, mean, std);
      }
      return std.data64F[0]! ** 2;
    } finally {
      std?.delete();
      mean?.delete();
      lap?.delete();
    }
  }

  private _isChessboardBlurry(grayPreview: cv2.Mat, cornersPreview: cv2.Mat): boolean {
    let pts: cv2.Mat | null = null;
    let hull: cv2.Mat | null = null;
    let roiGray: cv2.Mat | null = null;
    let roiMask: cv2.Mat | null = null;
    let shiftedHull: cv2.Mat | null = null;
    try {
      pts = new cv2.Mat();
      cornersPreview.convertTo(pts, cv2.CV_32SC2);
      hull = new cv2.Mat();
      cv2.convexHull(pts, hull, false, true);
      pts.delete();
      pts = null;

      if (hull.rows < 3) {
        return true;
      }

      const bbox = cv2.boundingRect(hull);
      if (
        bbox.width <= 0 ||
        bbox.height <= 0 ||
        bbox.x < 0 ||
        bbox.y < 0 ||
        bbox.x + bbox.width > grayPreview.cols ||
        bbox.y + bbox.height > grayPreview.rows
      ) {
        return false;
      }

      roiGray = grayPreview.roi(bbox);
      roiMask = cv2.Mat.zeros(bbox.height, bbox.width, cv2.CV_8UC1);
      shiftedHull = new cv2.Mat();
      hull.convertTo(shiftedHull, cv2.CV_32S);

      for (let i = 0; i < shiftedHull.rows; i++) {
        shiftedHull.data32S[2 * i]! -= bbox.x;
        shiftedHull.data32S[2 * i + 1]! -= bbox.y;
      }
      cv2.fillConvexPoly(roiMask, shiftedHull, new cv2.Scalar(255));

      const varLap = this._lapVariance(roiGray, roiMask);
      return varLap < BOARD_BLUR_THRESH;
    } finally {
      shiftedHull?.delete();
      roiMask?.delete();
      roiGray?.delete();
      hull?.delete();
      pts?.delete();
    }
  }

  async init(
    stream: ReadableStream<VideoFrame> | MediaStreamTrack,
    patternSize: { width: number; height: number },
    frameSize: { width: number; height: number },
    onFrameProcessed: (data: FrameEvent) => void
  ): Promise<void> {
    if (this.isInitialized) {
      throw new Error('Worker already initialized');
    }

    // Initialize OpenCV
    await ensureOpenCvIsLoaded();

    try {
      // Set up frame dimensions and pattern
      this.frameWidth = frameSize.width;
      this.frameHeight = frameSize.height;

      // Initialize OpenCV matrices
      this.srcMat = new cv2.Mat(this.frameHeight, this.frameWidth, cv2.CV_8UC4);
      this.grayMat = new cv2.Mat(this.frameHeight, this.frameWidth, cv2.CV_8UC1);
      this.patternSizeCv = new cv2.Size(patternSize.width, patternSize.height);

      const count = patternSize.width * patternSize.height;
      this.cornersMatFull = new cv2.Mat(count, 1, cv2.CV_32FC2);

      // Initialize pose uniqueness gate
      this.poseGate?.destroy();
      this.poseGate = new PoseUniquenessGate(patternSize, 1.0);

      // Set up offscreen canvas for video frame processing
      this.offscreenCanvas = new OffscreenCanvas(this.frameWidth, this.frameHeight);
      this.ctx = this.offscreenCanvas.getContext('2d', {
        willReadFrequently: true,
      });
      if (!this.ctx) {
        throw new Error('Could not get OffscreenCanvas 2D context');
      }

      // Set up stream reader
      this.reader = ensureReadableStream(stream).getReader();

      this.isInitialized = true;
      this.onFrameProcessed = onFrameProcessed;
      console.log('[StreamCornerFinderWorker] Initialized successfully');
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  async start(): Promise<void> {
    if (!this.isInitialized || !this.reader) {
      throw new Error('Worker not initialized');
    }

    if (this.isProcessing) {
      console.warn('[StreamCornerFinderWorker] Already processing, ignoring start request');
      return;
    }

    this.isProcessing = true;
    this.isPaused = false;
    console.log('[StreamCornerFinderWorker] Starting processing loop');

    // Start the processing loop
    this.processFrameLoop().catch(error => {
      console.error('[StreamCornerFinderWorker] Processing loop error:', error);
      this.isProcessing = false;
    });
  }

  async stop(): Promise<void> {
    console.log('[StreamCornerFinderWorker] Stopping processing loop');
    this.isProcessing = false;
    this.isPaused = false;
  }

  /** Forget all accepted poses, so that previously captured views can be captured again. */
  async resetPoses(): Promise<void> {
    this.poseGate?.reset();
  }

  /** Rebuild accepted poses from the surviving captured frames. */
  async syncPoses(frames: readonly Corner[][]): Promise<void> {
    if (!this.isInitialized || !this.poseGate || this.frameWidth <= 0 || this.frameHeight <= 0) {
      return;
    }
    this.poseGate.syncPoses(frames, this.frameWidth, this.frameHeight);
  }

  async pause(): Promise<void> {
    console.log('[StreamCornerFinderWorker] Pausing processing');
    this.isPaused = true;
  }

  async resume(): Promise<void> {
    console.log('[StreamCornerFinderWorker] Resuming processing');
    this.isPaused = false;
  }

  private async processFrameLoop(): Promise<void> {
    while (this.isProcessing && this.reader) {
      try {
        // Skip processing if paused, but continue reading frames to avoid blocking the stream
        if (this.isPaused) {
          const { value: frame, done } = await this.reader.read();
          if (done || !frame) {
            console.log('[StreamCornerFinderWorker] Stream ended');
            break;
          }
          // Close the frame without processing to free resources
          frame.close();
          continue;
        }

        const { value: frame, done } = await this.reader.read();
        if (done || !frame) {
          console.log('[StreamCornerFinderWorker] Stream ended');
          break;
        }

        await this.processFrame(frame);
      } catch (error) {
        console.error('[StreamCornerFinderWorker] Error in processing loop:', error);
        // Continue processing on errors to maintain robustness
      }
    }

    console.log('[StreamCornerFinderWorker] Processing loop ended');
    this.isProcessing = false;
  }

  private async processFrame(frame: VideoFrame): Promise<void> {
    const t0 = performance.now();

    // Calculate FPS
    if (this.lastFrameTime > 0) {
      const deltaTime = t0 - this.lastFrameTime;
      this.currentFps = deltaTime > 0 ? 1000 / deltaTime : 0;
    }
    this.lastFrameTime = t0;

    if (
      !this.isInitialized ||
      !this.ctx ||
      !this.srcMat ||
      !this.grayMat ||
      !this.cornersMatFull ||
      !this.patternSizeCv ||
      !this.poseGate
    ) {
      frame.close();
      return;
    }

    try {
      // Convert VideoFrame to ImageData
      const imageData = await frameToImageData(frame, this.frameWidth, this.frameHeight, this.ctx);

      if (!this.isInitialized || !this.srcMat || !this.grayMat || !this.cornersMatFull || !this.patternSizeCv || !this.poseGate) {
        return;
      }

      // Set up OpenCV matrices
      this.srcMat.data.set(imageData.data);
      cv2.cvtColor(this.srcMat, this.grayMat, cv2.COLOR_RGBA2GRAY);

      // Find chessboard corners
      const found = cv2.findChessboardCornersSB(this.grayMat, this.patternSizeCv, this.cornersMatFull, 0);

      if (!found) {
        this.onFrameProcessed!({
          result: 'not_found',
          fps: this.currentFps,
        });
        return;
      }

      const corners = convertCorners(this.cornersMatFull);

      // Check if chessboard is blurry
      if (this._isChessboardBlurry(this.grayMat, this.cornersMatFull)) {
        this.onFrameProcessed!({
          corners,
          result: 'blurry',
          fps: this.currentFps,
        });
        return;
      }

      // Check uniqueness
      const isUnique = this.poseGate.isUnique(this.cornersMatFull, this.frameWidth, this.frameHeight);

      if (!isUnique) {
        this.onFrameProcessed!({
          corners,
          result: 'not_unique',
          fps: this.currentFps,
        });
        return;
      }

      this.onFrameProcessed!({
        result: 'capture',
        corners,
        imageData,
        fps: this.currentFps,
      });
    } catch (error) {
      console.error('[StreamCornerFinderWorker] Error processing frame:', error);
      // No-op if already closed.
      frame.close();
    }
  }

  /**
   * Replaces the currently-consumed VideoFrame stream with a new one.
   * It is totally fine if a few frames are missed during the switch.
   */
  async replaceStream(stream: ReadableStream<VideoFrame> | MediaStreamTrack): Promise<void> {
    if (!this.isInitialized) {
      throw new Error('Worker not initialized – cannot replace stream');
    }

    // Cancel the current reader so any pending read() promises reject.
    if (this.reader) {
      try {
        await this.reader.cancel();
      } catch {
        /* Ignore cancellation errors */
      }
    }

    if (!this.isInitialized) {
      return;
    }

    // Swap to the new reader. The processing loop will continue; on the next
    // iteration it will pick up this.reader and read from the new track.
    this.reader = ensureReadableStream(stream).getReader();
    this.isProcessing = true;
    this.processFrameLoop().catch(error => {
      console.error('[StreamCornerFinderWorker] Processing loop error:', error);
      this.isProcessing = false;
    });

    console.log('[StreamCornerFinderWorker] Replaced video stream reader');
  }

  /** Idempotently release OpenCV Mats, pose gate, and stream reader resources. */
  dispose(): void {
    this.isProcessing = false;
    this.isPaused = false;
    this.isInitialized = false;

    const reader = this.reader;
    this.reader = null;
    if (reader) {
      void reader.cancel().catch(() => {});
    }

    if (this.srcMat && !this.srcMat.isDeleted()) {
      this.srcMat.delete();
    }
    if (this.grayMat && !this.grayMat.isDeleted()) {
      this.grayMat.delete();
    }
    if (this.cornersMatFull && !this.cornersMatFull.isDeleted()) {
      this.cornersMatFull.delete();
    }
    this.srcMat = null;
    this.grayMat = null;
    this.cornersMatFull = null;
    this.patternSizeCv = null;

    this.poseGate?.destroy();
    this.poseGate = null;

    this.offscreenCanvas = null;
    this.ctx = null;
    this.onFrameProcessed = undefined;
    this.frameWidth = 0;
    this.frameHeight = 0;
  }
}

const worker = new StreamCornerFinderWorker();
Comlink.expose(worker);

export type StreamCornerFinderWorkerAPI = typeof worker;

(self as any).onerror = (e: ErrorEvent) => console.error('[StreamCornerFinderWorker] uncaught:', e);
