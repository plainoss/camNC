import { cv2, ensureOpenCvIsLoaded } from '@wbcnc/load-opencv';
import * as Comlink from 'comlink';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StreamCornerFinderWorker, StreamCornerFinderWorkerAPI, type FrameEvent } from './streamCornerFinder.worker';

import imgPathBlurry from '../test_data/chessboard_blurry.jpg';
import imgPathGood from '../test_data/chessboard_good.jpg';
import imgNoChessboard from '../test_data/no_chessboard.jpg';

function loadImage(path: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load image ' + path));
    img.src = path;
  });
}

/**
 * Creates a ReadableStream<VideoFrame> from a single image for testing
 */
async function createVideoFrameStreamFromImage(imagePath: string): Promise<ReadableStream<VideoFrame>> {
  const img = await loadImage(imagePath);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not get canvas context');

  canvas.width = img.width;
  canvas.height = img.height;
  ctx.drawImage(img, 0, 0);

  // Create a VideoFrame from the canvas
  const videoFrame = new VideoFrame(canvas, {
    timestamp: 0,
  });

  // Create a readable stream that emits this single frame
  return new ReadableStream<VideoFrame>({
    start(controller) {
      controller.enqueue(videoFrame);
      controller.close();
    },
  });
}

/**
 * Helper to test worker processing with a single image and expected result
 */
async function testWorkerWithImage(
  workerProxy: Comlink.Remote<StreamCornerFinderWorkerAPI>,
  imagePath: string,
  expectedResult: FrameEvent['result'],
  additionalValidation?: (data: FrameEvent) => void
): Promise<void> {
  const stream = await createVideoFrameStreamFromImage(imagePath);
  const img = await loadImage(imagePath);

  // eslint-disable-next-line no-async-promise-executor
  return new Promise<void>(async (resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Test timeout')), 45000);

    const onFrameProcessed = (data: FrameEvent) => {
      clearTimeout(timeout);
      try {
        expect(data.result).toBe(expectedResult);
        if (additionalValidation) {
          additionalValidation(data);
        }
        resolve();
      } catch (error) {
        reject(error);
      }
    };

    await workerProxy.init(
      Comlink.transfer(stream, [stream]),
      { width: 9, height: 6 },
      { width: img.width, height: img.height },
      Comlink.proxy(onFrameProcessed)
    );

    await workerProxy.start();
  });
}

describe('StreamCornerFinderWorker', () => {
  let worker: Worker;
  let workerProxy: Comlink.Remote<StreamCornerFinderWorkerAPI>;

  beforeEach(async () => {
    worker = new Worker(new URL('./streamCornerFinder.worker.ts', import.meta.url), {
      type: 'module',
    });
    workerProxy = Comlink.wrap<StreamCornerFinderWorkerAPI>(worker);
  });

  afterEach(async () => {
    try {
      await workerProxy.dispose();
    } catch {
      /* ignore if worker already terminated */
    }
    worker.terminate();
  });

  it('should find corners in a clear chessboard image', async () => {
    await testWorkerWithImage(workerProxy, imgPathGood, 'capture', data => {
      if (data.result === 'capture') {
        expect(data.corners).not.toBeNull();
        expect(Array.isArray(data.corners)).toBe(true);
        expect(data.corners.length).toBe(9 * 6);
      }
    });
  });

  it('reports not_found for an image without a chessboard', async () => {
    await testWorkerWithImage(workerProxy, imgNoChessboard, 'not_found');
  });

  it('should detect blurry chessboard and return isBlurry true', async () => {
    await testWorkerWithImage(workerProxy, imgPathBlurry, 'blurry');
  });

  it('supports idempotent dispose() across Comlink', async () => {
    await testWorkerWithImage(workerProxy, imgNoChessboard, 'not_found');
    await workerProxy.dispose();
    await workerProxy.dispose();
    await expect(workerProxy.start()).rejects.toThrow('Worker not initialized');
  });
});

describe('StreamCornerFinderWorker resource & ROI safety', () => {
  beforeEach(async () => {
    await ensureOpenCvIsLoaded();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('cleans up partial Mats when OffscreenCanvas context creation fails during init', async () => {
    const cv = (globalThis as any).cv;
    const OrigMat = cv.Mat;
    const deleteSpies: ReturnType<typeof vi.fn>[] = [];
    cv.Mat = function (...args: any[]) {
      const mat = new OrigMat(...args);
      const origDelete = mat.delete.bind(mat);
      const spy = vi.fn(() => origDelete());
      mat.delete = spy;
      deleteSpies.push(spy);
      return mat;
    };

    const getContextSpy = vi.spyOn(OffscreenCanvas.prototype, 'getContext').mockReturnValue(null as any);
    const stream = new ReadableStream<VideoFrame>();
    const instance = new StreamCornerFinderWorker();

    try {
      await expect(instance.init(stream, { width: 9, height: 6 }, { width: 64, height: 48 }, () => {})).rejects.toThrow(
        'Could not get OffscreenCanvas 2D context'
      );
      expect(deleteSpies.length).toBeGreaterThanOrEqual(5);
      for (const spy of deleteSpies) {
        expect(spy).toHaveBeenCalledTimes(1);
      }
      // Calling dispose() again is a safe no-op
      instance.dispose();
    } finally {
      getContextSpy.mockRestore();
      cv.Mat = OrigMat;
    }
  });

  it('guards out-of-bounds chessboard ROI without throwing or leaking Mats, and frees Mats on throw', async () => {
    const cv = (globalThis as any).cv;
    const OrigMat = cv.Mat;
    const records: ReturnType<typeof vi.fn>[] = [];
    const WrappedMat = function (...args: any[]) {
      const mat = new OrigMat(...args);
      const origDelete = mat.delete.bind(mat);
      const spy = vi.fn(() => origDelete());
      mat.delete = spy;
      records.push(spy);
      return mat;
    };
    Object.setPrototypeOf(WrappedMat, OrigMat);
    cv.Mat = WrappedMat;

    const instance = new StreamCornerFinderWorker();
    const gray = new OrigMat(48, 64, cv2.CV_8UC1);
    const outOfBoundsCorners = cv2.matFromArray(4, 1, cv2.CV_32FC2, [-5, -5, 70, -5, 70, 55, -5, 55]);
    const validCorners = cv2.matFromArray(4, 1, cv2.CV_32FC2, [5, 5, 40, 5, 40, 40, 5, 40]);

    try {
      const isBlurry = (instance as any)._isChessboardBlurry.bind(instance) as (g: cv2.Mat, c: cv2.Mat) => boolean;
      const beforeOob = records.length;
      expect(isBlurry(gray, outOfBoundsCorners)).toBe(false);
      for (let i = beforeOob; i < records.length; i++) {
        expect(records[i]).toHaveBeenCalledTimes(1);
      }

      const lapSpy = vi.spyOn(cv, 'Laplacian').mockImplementation(() => {
        throw new Error('simulated laplacian failure');
      });
      const beforeThrow = records.length;
      expect(() => isBlurry(gray, validCorners)).toThrow('simulated laplacian failure');
      for (let i = beforeThrow; i < records.length; i++) {
        expect(records[i]).toHaveBeenCalledTimes(1);
      }
      lapSpy.mockRestore();
    } finally {
      outOfBoundsCorners.delete();
      validCorners.delete();
      gray.delete();
      cv.Mat = OrigMat;
    }
  });

  it('safely exits processFrame if dispose() runs while frameToImageData is awaiting', async () => {
    const stream = new ReadableStream<VideoFrame>();
    const instance = new StreamCornerFinderWorker();
    const onFrame = vi.fn();
    await instance.init(stream, { width: 9, height: 6 }, { width: 32, height: 24 }, onFrame);

    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 24;
    const frame = new VideoFrame(canvas, { timestamp: 0 });

    let resolveBitmap!: (bitmap: ImageBitmap) => void;
    const bitmap = await createImageBitmap(canvas);
    const bitmapSpy = vi.spyOn(globalThis, 'createImageBitmap').mockImplementation(
      () =>
        new Promise<ImageBitmap>(resolve => {
          resolveBitmap = resolve;
        })
    );

    const pending = (instance as any).processFrame(frame) as Promise<void>;
    instance.dispose();
    resolveBitmap(bitmap);

    await expect(pending).resolves.toBeUndefined();
    expect(onFrame).not.toHaveBeenCalled();
    bitmapSpy.mockRestore();
  });
});
