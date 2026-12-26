import { cv2, ensureOpenCvIsLoaded } from '@wbcnc/load-opencv';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import markersPngPath from '../test/data/markers.png';
import markersOnWhitePngPath from '../test/data/markers_on_white.jpg';
import { detectAruco } from './detect-aruco';
// Avoid dynamic import of ensureOpenCvIsLoaded

function loadImage(path: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = path;
  return new Promise((resolve, reject) => {
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load image'));
  });
}

function imgAsMat(img: HTMLImageElement) {
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Failed to get canvas context');
  ctx.drawImage(img, 0, 0);
  return cv2.imread(canvas);
}

describe('detectAruco', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await ensureOpenCvIsLoaded();
  });

  it('should detect arucos', async () => {
    const img = imgAsMat(await loadImage(markersPngPath));
    const markers = detectAruco(img);
    img.delete();
    expect(markers.map(m => m.id)).toEqual([0, 1, 2, 3]);
    expect(markers[0].corners[0].x).toBeCloseTo(53.5, 0.1);
    expect(markers[0].corners[0].y).toBeCloseTo(204.7, 0.1);
    expect(markers[1].corners[0].x).toBeCloseTo(3308.8, 0.1);
    expect(markers[1].corners[0].y).toBeCloseTo(43.8, 0.1);
    expect(markers[2].corners[0].x).toBeCloseTo(3380.4, 0.1);
    expect(markers[2].corners[0].y).toBeCloseTo(1689.0, 0.1);
    expect(markers[3].corners[0].x).toBeCloseTo(139.0, 0.1);
  });

  it('should detect arucos on white', async () => {
    const img = imgAsMat(await loadImage(markersOnWhitePngPath));
    const markers = detectAruco(img);
    img.delete();
    expect(markers.map(m => m.id)).toEqual([0, 1, 2, 3]);
    expect(markers[0].corners[0].x).toBeCloseTo(11.5, 0.1);
    expect(markers[0].corners[0].y).toBeCloseTo(112.3, 0.1);
    expect(markers[1].corners[0].x).toBeCloseTo(111.7, 0.1);
    expect(markers[1].corners[0].y).toBeCloseTo(108.7, 0.1);
    expect(markers[2].corners[0].x).toBeCloseTo(215.6, 0.1);
  });

  it('disposes all OpenCV handles on success, including detectorParams, refineParams, dictionary, and corner Mats', async () => {
    const cv = (globalThis as any).cv;
    const handles: { name: string; deleteSpy: ReturnType<typeof vi.fn> }[] = [];
    const track = (name: string, obj: any) => {
      const origDelete = obj.delete.bind(obj);
      const deleteSpy = vi.fn(() => origDelete());
      obj.delete = deleteSpy;
      handles.push({ name, deleteSpy });
      return obj;
    };

    const OrigMat = cv.Mat;
    const OrigMatVector = cv.MatVector;
    const OrigParams = cv.aruco_DetectorParameters;
    const OrigRefine = cv.aruco_RefineParameters;
    const OrigDetector = cv.aruco_ArucoDetector;
    const origGetDict = cv.getPredefinedDictionary;

    const img = imgAsMat(await loadImage(markersOnWhitePngPath));

    cv.Mat = function (...args: any[]) {
      return track('Mat', new OrigMat(...args));
    };
    cv.MatVector = function (...args: any[]) {
      const mv = new OrigMatVector(...args);
      const origGet = mv.get.bind(mv);
      mv.get = (i: number) => track('cornerPoints', origGet(i));
      return track('MatVector', mv);
    };
    cv.aruco_DetectorParameters = function (...args: any[]) {
      return track('DetectorParameters', new OrigParams(...args));
    };
    cv.aruco_RefineParameters = function (...args: any[]) {
      return track('RefineParameters', new OrigRefine(...args));
    };
    cv.getPredefinedDictionary = function (...args: any[]) {
      return track('Dictionary', origGetDict.apply(this, args));
    };
    cv.aruco_ArucoDetector = function (...args: any[]) {
      return track('ArucoDetector', new OrigDetector(...args));
    };

    try {
      const markers = detectAruco(img);
      expect(markers).toHaveLength(4);
      expect(handles.length).toBeGreaterThanOrEqual(12);
      for (const h of handles) {
        expect(h.deleteSpy, `${h.name} should be deleted exactly once`).toHaveBeenCalledTimes(1);
      }
    } finally {
      cv.Mat = OrigMat;
      cv.MatVector = OrigMatVector;
      cv.aruco_DetectorParameters = OrigParams;
      cv.aruco_RefineParameters = OrigRefine;
      cv.getPredefinedDictionary = origGetDict;
      cv.aruco_ArucoDetector = OrigDetector;
      img.delete();
    }
  });

  it('disposes allocated OpenCV handles without double-deleting when cvtColor throws early', () => {
    const cv = (globalThis as any).cv;
    const deleteSpies: ReturnType<typeof vi.fn>[] = [];
    const OrigMat = cv.Mat;
    cv.Mat = function (...args: any[]) {
      const mat = new OrigMat(...args);
      const origDelete = mat.delete.bind(mat);
      const spy = vi.fn(() => origDelete());
      mat.delete = spy;
      deleteSpies.push(spy);
      return mat;
    };
    const cvtSpy = vi.spyOn(cv, 'cvtColor').mockImplementation(() => {
      throw new Error('simulated cvtColor failure');
    });
    const img = new OrigMat();
    try {
      expect(() => detectAruco(img)).toThrow('simulated cvtColor failure');
      expect(deleteSpies).toHaveLength(1);
      expect(deleteSpies[0]).toHaveBeenCalledTimes(1);
    } finally {
      cvtSpy.mockRestore();
      cv.Mat = OrigMat;
      img.delete();
    }
  });

  it('disposes all OpenCV handles including detector and params when detectMarkers throws', async () => {
    const cv = (globalThis as any).cv;
    const handles: { name: string; deleteSpy: ReturnType<typeof vi.fn> }[] = [];
    const track = (name: string, obj: any) => {
      const origDelete = obj.delete.bind(obj);
      const deleteSpy = vi.fn(() => origDelete());
      obj.delete = deleteSpy;
      handles.push({ name, deleteSpy });
      return obj;
    };

    const OrigMat = cv.Mat;
    const OrigMatVector = cv.MatVector;
    const OrigParams = cv.aruco_DetectorParameters;
    const OrigRefine = cv.aruco_RefineParameters;
    const OrigDetector = cv.aruco_ArucoDetector;
    const origGetDict = cv.getPredefinedDictionary;

    const img = imgAsMat(await loadImage(markersOnWhitePngPath));

    cv.Mat = function (...args: any[]) {
      return track('Mat', new OrigMat(...args));
    };
    cv.MatVector = function (...args: any[]) {
      return track('MatVector', new OrigMatVector(...args));
    };
    cv.aruco_DetectorParameters = function (...args: any[]) {
      return track('DetectorParameters', new OrigParams(...args));
    };
    cv.aruco_RefineParameters = function (...args: any[]) {
      return track('RefineParameters', new OrigRefine(...args));
    };
    cv.getPredefinedDictionary = function (...args: any[]) {
      return track('Dictionary', origGetDict.apply(this, args));
    };
    cv.aruco_ArucoDetector = function (...args: any[]) {
      const det = track('ArucoDetector', new OrigDetector(...args));
      det.detectMarkers = () => {
        throw new Error('simulated detectMarkers failure');
      };
      return det;
    };

    try {
      expect(() => detectAruco(img)).toThrow('simulated detectMarkers failure');
      // gray, corners, ids, rejected, detectorParams, refineParams, dictionary, detector
      expect(handles).toHaveLength(8);
      for (const h of handles) {
        expect(h.deleteSpy, `${h.name} should be deleted once on throw`).toHaveBeenCalledTimes(1);
      }
    } finally {
      cv.Mat = OrigMat;
      cv.MatVector = OrigMatVector;
      cv.aruco_DetectorParameters = OrigParams;
      cv.aruco_RefineParameters = OrigRefine;
      cv.getPredefinedDictionary = origGetDict;
      cv.aruco_ArucoDetector = OrigDetector;
      img.delete();
    }
  });
});
