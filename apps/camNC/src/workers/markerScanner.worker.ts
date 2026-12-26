import { cv2, ensureOpenCvIsLoaded } from '@wbcnc/load-opencv';
import { ensureReadableStream, registerThreeJsTransferHandlers } from '@wbcnc/video-worker-utils';
import * as Comlink from 'comlink';
import { calculateUndistortionMapsCached } from '../calibration/rectifyMap';
import { remapCvWithMaps } from '../calibration/remapCv';
import { detectAruco, IMarker } from '../setup/detect-aruco';
import type { CalibrationData } from '../store/store';

registerThreeJsTransferHandlers();

/**
 * Worker API exposed via Comlink.
 */
export interface MarkerScannerWorkerAPI {
  init(
    stream: ReadableStream<VideoFrame> | MediaStreamTrack,
    calibrationData: CalibrationData,
    resolution: [number, number]
  ): Promise<void>;
  replaceStream(stream: ReadableStream<VideoFrame> | MediaStreamTrack): Promise<void>;
  scan(): Promise<IMarker[]>;
  dispose(): void;
}

/**
 * Converts a VideoFrame to ImageData using OffscreenCanvas
 */
async function frameToImageData(
  frame: VideoFrame,
  width: number,
  height: number,
  ctx: OffscreenCanvasRenderingContext2D
): Promise<ImageData> {
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(frame);
    ctx.drawImage(bitmap, 0, 0, width, height);
    return ctx.getImageData(0, 0, width, height);
  } finally {
    bitmap?.close();
    frame.close();
  }
}

/*
function simplifyMarkerResults(markers: any[]): { id: number; origin: { x: number; y: number } }[] {
  return markers.map((m) => ({ id: m.id, origin: { x: m.origin.x, y: m.origin.y } }));
}
*/

export class MarkerScannerWorker implements MarkerScannerWorkerAPI {
  private reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  private mapX: Float32Array | null = null;
  private mapY: Float32Array | null = null;
  private map1Mat: cv2.Mat | null = null;
  private map2Mat: cv2.Mat | null = null;
  private width = 0;
  private height = 0;
  private ctx: OffscreenCanvasRenderingContext2D | null = null;

  async init(stream: ReadableStream<VideoFrame> | MediaStreamTrack, calibrationData: CalibrationData, resolution: [number, number]) {
    await ensureOpenCvIsLoaded();

    const prevReader = this.reader;
    this.dispose();
    if (prevReader) {
      try {
        await prevReader.cancel();
      } catch {
        /* ignore */
      }
    }

    const [width, height] = resolution;
    let map1Mat: cv2.Mat | null = null;
    let map2Mat: cv2.Mat | null = null;
    let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;

    try {
      const offscreen = new OffscreenCanvas(width, height);
      const ctx = offscreen.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Could not get OffscreenCanvas 2D context');

      const [map1, map2] = calculateUndistortionMapsCached(calibrationData, width, height);
      map1Mat = cv2.matFromArray(height, width, cv2.CV_32FC1, map1);
      map2Mat = cv2.matFromArray(height, width, cv2.CV_32FC1, map2);
      reader = ensureReadableStream(stream).getReader();

      this.width = width;
      this.height = height;
      this.ctx = ctx;
      this.mapX = map1;
      this.mapY = map2;
      this.map1Mat = map1Mat;
      this.map2Mat = map2Mat;
      this.reader = reader;
      map1Mat = null;
      map2Mat = null;
      reader = null;
    } catch (err) {
      void reader?.cancel().catch(() => {});
      if (map2Mat && !map2Mat.isDeleted()) map2Mat.delete();
      if (map1Mat && !map1Mat.isDeleted()) map1Mat.delete();
      this.dispose();
      throw err;
    }
  }

  async replaceStream(stream: ReadableStream<VideoFrame> | MediaStreamTrack): Promise<void> {
    if (this.reader) {
      try {
        await this.reader.cancel();
      } catch {
        /* ignore */
      }
    }
    this.reader = ensureReadableStream(stream).getReader();
  }

  async scan(): Promise<IMarker[]> {
    const reader = this.reader;
    if (!reader || !this.mapX || !this.mapY || !this.map1Mat || !this.map2Mat || !this.ctx) {
      throw new Error('Worker not initialized');
    }

    const { value: frame, done } = await reader.read();
    if (done || !frame) return [];
    if (!this.ctx || !this.map1Mat || !this.map2Mat || this.reader !== reader) {
      frame.close();
      return [];
    }
    const imageData = await frameToImageData(frame, this.width, this.height, this.ctx);
    if (!this.map1Mat || !this.map2Mat || this.map1Mat.isDeleted() || this.map2Mat.isDeleted() || this.reader !== reader) {
      return [];
    }

    const undistortedMat = remapCvWithMaps(imageData, [this.width, this.height], this.map1Mat, this.map2Mat);
    try {
      // Detect markers
      return detectAruco(undistortedMat);
    } finally {
      undistortedMat.delete();
    }
  }

  dispose(): void {
    const reader = this.reader;
    this.reader = null;
    if (reader) {
      void reader.cancel().catch(() => {});
    }
    if (this.map1Mat && !this.map1Mat.isDeleted()) {
      this.map1Mat.delete();
    }
    if (this.map2Mat && !this.map2Mat.isDeleted()) {
      this.map2Mat.delete();
    }
    this.map1Mat = null;
    this.map2Mat = null;
    this.mapX = null;
    this.mapY = null;
    this.ctx = null;
    this.width = 0;
    this.height = 0;
  }
}

const worker = new MarkerScannerWorker();
Comlink.expose(worker);

(self as any).onerror = (e: ErrorEvent) => console.error('[MarkerScannerWorker] uncaught:', e);
