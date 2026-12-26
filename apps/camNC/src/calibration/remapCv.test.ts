import { cv2, ensureOpenCvIsLoaded } from '@wbcnc/load-opencv';
import * as Comlink from 'comlink';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { CalibrationData } from '../store/store';
import type { MarkerScannerWorkerAPI } from '../workers/markerScanner.worker';
import markersOnWhitePngPath from '../test/data/markers_on_white.jpg';
import { Matrix3 } from 'three';
import { remapCv, remapCvWithMaps } from './remapCv';

function makeImageData(width: number, height: number, fillFn?: (x: number, y: number) => [number, number, number, number]): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const [r, g, b, a] = fillFn ? fillFn(x, y) : [(x * 17) & 255, (y * 31) & 255, ((x + y) * 7) & 255, 255];
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = a;
    }
  }
  return new ImageData(data, width, height);
}

function makeIdentityMaps(width: number, height: number): [Float32Array, Float32Array] {
  const map1 = new Float32Array(width * height);
  const map2 = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      map1[idx] = x;
      map2[idx] = y;
    }
  }
  return [map1, map2];
}

function trackMats() {
  const cv = (globalThis as any).cv;
  const OrigMat = cv.Mat;
  const records: { mat: any; deleteSpy: ReturnType<typeof vi.fn> }[] = [];

  cv.Mat = function (...args: any[]) {
    const mat = new OrigMat(...args);
    const origDelete = mat.delete.bind(mat);
    const deleteSpy = vi.fn(() => origDelete());
    mat.delete = deleteSpy;
    records.push({ mat, deleteSpy });
    return mat;
  };

  return {
    records,
    restore() {
      cv.Mat = OrigMat;
    },
  };
}

function loadImage(path: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = path;
  return new Promise((resolve, reject) => {
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image ${path}`));
  });
}

async function createVideoFrameStreamFromImage(imagePath: string, count = 2): Promise<ReadableStream<VideoFrame>> {
  const img = await loadImage(imagePath);
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not get 2D context');
  ctx.drawImage(img, 0, 0);

  const frames = Array.from({ length: count }, (_, idx) => new VideoFrame(canvas, { timestamp: idx * 33_000 }));
  return new ReadableStream<VideoFrame>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(frame);
      }
      controller.close();
    },
  });
}

describe('remapCv & remapCvWithMaps', () => {
  beforeAll(async () => {
    await ensureOpenCvIsLoaded();
  });

  it('remaps matching dimensions accurately and deletes all intermediate Mats', () => {
    const width = 4;
    const height = 3;
    const src = makeImageData(width, height);
    const [map1, map2] = makeIdentityMaps(width, height);

    const tracker = trackMats();
    let dst: cv2.Mat | null = null;
    try {
      dst = remapCv(src, [width, height], map1, map2);
      expect(dst.cols).toBe(width);
      expect(dst.rows).toBe(height);
      expect(Array.from(dst.data)).toEqual(Array.from(src.data));

      // map1Mat, map2Mat, srcMat, dstMat = 4 Mats; first 3 deleted once, dst still owned by caller
      expect(tracker.records).toHaveLength(4);
      const deletedCount = tracker.records.filter(r => r.deleteSpy.mock.calls.length === 1).length;
      const aliveCount = tracker.records.filter(r => r.deleteSpy.mock.calls.length === 0).length;
      expect(deletedCount).toBe(3);
      expect(aliveCount).toBe(1);
    } finally {
      dst?.delete();
      tracker.restore();
    }
  });

  it('resizes smaller source ImageData to target dimensions cleanly', () => {
    const src = makeImageData(2, 2, () => [10, 20, 30, 255]);
    const [map1, map2] = makeIdentityMaps(4, 4);

    const tracker = trackMats();
    let dst: cv2.Mat | null = null;
    try {
      dst = remapCv(src, [4, 4], map1, map2);
      expect(dst.cols).toBe(4);
      expect(dst.rows).toBe(4);
      expect(dst.data[0]).toBe(10);
      expect(dst.data[1]).toBe(20);
      expect(dst.data[2]).toBe(30);
      expect(dst.data[3]).toBe(255);

      // map1Mat, map2Mat, srcMat, tempMat, dstMat = 5 Mats; 4 deleted once, dst owned by caller
      expect(tracker.records).toHaveLength(5);
      for (const r of tracker.records) {
        if (r.mat !== dst) {
          expect(r.deleteSpy).toHaveBeenCalledTimes(1);
        } else {
          expect(r.deleteSpy).not.toHaveBeenCalled();
        }
      }
    } finally {
      dst?.delete();
      tracker.restore();
    }
  });

  it('validates dimensions and map lengths upfront with zero Mat allocations', () => {
    const src = makeImageData(4, 3);
    const [map1, map2] = makeIdentityMaps(4, 3);
    const tracker = trackMats();
    try {
      expect(() => remapCv(src, [0, 3], map1, map2)).toThrow(RangeError);
      expect(() => remapCv(src, [4, -1], map1, map2)).toThrow(RangeError);
      expect(() => remapCv(src, [4.5, 3], map1, map2)).toThrow(RangeError);
      expect(() => remapCv({ width: 4, height: 3, data: new Uint8ClampedArray(10) } as ImageData, [4, 3], map1, map2)).toThrow(RangeError);
      expect(() => remapCv(src, [4, 3], new Float32Array(2), map2)).toThrow(RangeError);
      expect(() => remapCv(src, [4, 3], map1, new Float32Array(2))).toThrow(RangeError);
      expect(tracker.records).toHaveLength(0);
    } finally {
      tracker.restore();
    }
  });

  it('validates cached map Mats in remapCvWithMaps before allocating any Mats', () => {
    const src = makeImageData(4, 3);
    const [map1, map2] = makeIdentityMaps(4, 3);
    const map1Mat = cv2.matFromArray(3, 4, cv2.CV_32FC1, map1);
    const map2Mat = cv2.matFromArray(3, 4, cv2.CV_32FC1, map2);
    const wrongType = new cv2.Mat(3, 4, cv2.CV_8UC1);
    const wrongSize = new cv2.Mat(2, 4, cv2.CV_32FC1);
    const deletedMat = cv2.matFromArray(3, 4, cv2.CV_32FC1, map1);
    deletedMat.delete();

    const tracker = trackMats();
    try {
      expect(() => remapCvWithMaps(src, [4, 3], deletedMat, map2Mat)).toThrow(/deleted/i);
      expect(() => remapCvWithMaps(src, [4, 3], wrongType, map2Mat)).toThrow(RangeError);
      expect(() => remapCvWithMaps(src, [4, 3], map1Mat, wrongSize)).toThrow(RangeError);
      expect(tracker.records).toHaveLength(0);

      const dst = remapCvWithMaps(src, [4, 3], map1Mat, map2Mat);
      expect(dst.cols).toBe(4);
      expect(dst.rows).toBe(3);
      expect(map1Mat.isDeleted()).toBe(false);
      expect(map2Mat.isDeleted()).toBe(false);
      dst.delete();
    } finally {
      wrongSize.delete();
      wrongType.delete();
      map2Mat.delete();
      map1Mat.delete();
      tracker.restore();
    }
  });

  it('deletes all Mats exactly once without double-delete when cv2.resize throws', () => {
    const src = makeImageData(2, 2);
    const [map1, map2] = makeIdentityMaps(4, 4);
    const cv = (globalThis as any).cv;
    const tracker = trackMats();
    const resizeSpy = vi.spyOn(cv, 'resize').mockImplementation(() => {
      throw new Error('simulated resize failure');
    });
    try {
      expect(() => remapCv(src, [4, 4], map1, map2)).toThrow('simulated resize failure');
      // map1Mat, map2Mat, srcMat, tempMat = 4 Mats, each deleted exactly once
      expect(tracker.records).toHaveLength(4);
      for (const r of tracker.records) {
        expect(r.deleteSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      resizeSpy.mockRestore();
      tracker.restore();
    }
  });

  it('deletes all intermediate Mats and dstMat exactly once when cv2.remap throws (with and without resize)', () => {
    const cv = (globalThis as any).cv;
    const [map1, map2] = makeIdentityMaps(4, 4);
    const remapSpy = vi.spyOn(cv, 'remap').mockImplementation(() => {
      throw new Error('simulated remap failure');
    });

    // Without resize
    const tracker1 = trackMats();
    try {
      expect(() => remapCv(makeImageData(4, 4), [4, 4], map1, map2)).toThrow('simulated remap failure');
      expect(tracker1.records).toHaveLength(4);
      for (const r of tracker1.records) {
        expect(r.deleteSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      tracker1.restore();
    }

    // With resize
    const tracker2 = trackMats();
    try {
      expect(() => remapCv(makeImageData(2, 2), [4, 4], map1, map2)).toThrow('simulated remap failure');
      // map1Mat, map2Mat, srcMat, tempMat (rotated to srcMat), dstMat = 5 Mats, each deleted exactly once
      expect(tracker2.records).toHaveLength(5);
      for (const r of tracker2.records) {
        expect(r.deleteSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      remapSpy.mockRestore();
      tracker2.restore();
    }
  });
});

describe('MarkerScannerWorker lifecycle', () => {
  it('scans multiple frames using cached undistortion maps and disposes idempotently', async () => {
    const worker = new Worker(new URL('../workers/markerScanner.worker.ts', import.meta.url), {
      type: 'module',
    });
    const proxy = Comlink.wrap<MarkerScannerWorkerAPI>(worker);

    try {
      const img = await loadImage(markersOnWhitePngPath);
      const stream = await createVideoFrameStreamFromImage(markersOnWhitePngPath, 2);
      const camMatrix = new Matrix3().set(img.width, 0, img.width / 2, 0, img.width, img.height / 2, 0, 0, 1);
      const calibration: CalibrationData = {
        calibration_matrix: camMatrix,
        new_camera_matrix: camMatrix.clone(),
        distortion_coefficients: [0, 0, 0, 0, 0],
      };

      await proxy.init(Comlink.transfer(stream, [stream]), calibration, [img.width, img.height]);
      const first = await proxy.scan();
      const second = await proxy.scan();
      expect(first.map(m => m.id)).toEqual([0, 1, 2, 3]);
      expect(second.map(m => m.id)).toEqual([0, 1, 2, 3]);

      await proxy.dispose();
      await proxy.dispose();
      await expect(proxy.scan()).rejects.toThrow('Worker not initialized');
    } finally {
      worker.terminate();
    }
  });
});
