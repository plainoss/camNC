import { projectPoints } from '@/calibration/solveP3P';
import type { IMarker } from '@/setup/detect-aruco';
import { ensureOpenCvIsLoaded } from '@wbcnc/load-opencv';
import { Box2, Matrix3, Vector2, Vector3 } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stillFrameMocks = vi.hoisted(() => ({
  acquireVideoSource: null as null | ((url: string) => { connectedPromise: Promise<{ src: string | MediaStream }> }),
  releaseVideoSource: null as null | ((url: string) => void),
  averageVideoFrames: null as null | ((video: HTMLVideoElement, count?: number, signal?: AbortSignal) => Promise<ImageData>),
}));

vi.mock('@wbcnc/go2webrtc/use-video-source', async importOriginal => {
  const actual = await importOriginal<typeof import('@wbcnc/go2webrtc/use-video-source')>();
  return {
    ...actual,
    acquireVideoSource: (url: string) =>
      stillFrameMocks.acquireVideoSource ? stillFrameMocks.acquireVideoSource(url) : actual.acquireVideoSource(url),
    releaseVideoSource: (url: string) =>
      stillFrameMocks.releaseVideoSource ? stillFrameMocks.releaseVideoSource(url) : actual.releaseVideoSource(url),
  };
});

vi.mock('@/hooks/useStillFrameTexture', async importOriginal => {
  const actual = await importOriginal<typeof import('@/hooks/useStillFrameTexture')>();
  return {
    ...actual,
    averageVideoFrames: (video: HTMLVideoElement, count?: number, signal?: AbortSignal) =>
      stillFrameMocks.averageVideoFrames
        ? stillFrameMocks.averageVideoFrames(video, count, signal)
        : actual.averageVideoFrames(video, count, signal),
  };
});

import { useStore } from './store';
import {
  applyAutoScannedMarkers,
  decideAutoScanPose,
  evaluateMarkersPose,
  getRemappedStillFrame,
  getValidMarkers,
  kAutoScanDeadbandPx,
  kExpectedMarkerCount,
  kMaxAutoScanErrorPx,
  kStableAutoScanErrorPx,
  setMarkersAndRecompute,
} from './store-p3p';

const kCamMatrix = new Matrix3().set(1500, 0, 960, 0, 1500, 540, 0, 0, 1);
const kMarkerCenters = [new Vector3(50, 50, 0), new Vector3(50, 550, 0), new Vector3(550, 550, 0), new Vector3(550, 50, 0)];
const kTagSize = 30;
const kTrueR = new Matrix3().set(1, 0, 0, 0, -1, 0, 0, 0, -1);
const kTrueT = new Vector3(-300, 300, 1200);

function makeProjectedMarkers(): IMarker[] {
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
      corners: projectPoints(corners3D, kCamMatrix, kTrueR, kTrueT),
    };
  });
}

function seedCameraStore() {
  useStore.setState({
    activeCamId: 'cam-1',
    machineBounds: new Box2(new Vector2(0, 0), new Vector2(600, 600)),
    pnpResult: null,
    camSources: {
      'cam-1': {
        name: 'Top Camera',
        url: 'webcam:',
        maxResolution: [1920, 1080],
        calibration: {
          calibration_matrix: kCamMatrix.clone(),
          new_camera_matrix: kCamMatrix.clone(),
          distortion_coefficients: [0, 0, 0, 0, 0],
        },
        markerPositions: kMarkerCenters.map(v => v.clone()),
        arucoTagSize: kTagSize,
      },
    },
  });
}

describe('store-p3p', () => {
  beforeEach(async () => {
    await ensureOpenCvIsLoaded();
    seedCameraStore();
  });

  afterEach(() => {
    stillFrameMocks.acquireVideoSource = null;
    stillFrameMocks.releaseVideoSource = null;
    stillFrameMocks.averageVideoFrames = null;
    vi.restoreAllMocks();
  });

  describe('getValidMarkers', () => {
    it('sorts out-of-order valid markers by ascending id without mutating input', () => {
      const markers = makeProjectedMarkers();
      const shuffled = [markers[2]!, markers[0]!, markers[3]!, markers[1]!];
      const result = getValidMarkers(shuffled);

      expect(result.map(m => m.id)).toEqual([0, 1, 2, 3]);
      expect(result[0]).toBe(markers[0]);
      expect(result[1]).toBe(markers[1]);
      expect(result[2]).toBe(markers[2]);
      expect(result[3]).toBe(markers[3]);
      expect(shuffled.map(m => m.id)).toEqual([2, 0, 3, 1]);
    });

    it('dedupes duplicate ids (keeping first) and filters out out-of-range ids', () => {
      const markers = makeProjectedMarkers();
      const duplicateTwo: IMarker = {
        id: 2,
        corners: [new Vector2(1, 1), new Vector2(2, 2), new Vector2(3, 3), new Vector2(4, 4)],
      };
      const result = getValidMarkers([
        { id: -1, corners: markers[0]!.corners },
        { id: kExpectedMarkerCount, corners: markers[0]!.corners },
        markers[3]!,
        markers[2]!,
        duplicateTwo,
        markers[0]!,
        markers[1]!,
      ]);

      expect(result.map(m => m.id)).toEqual([0, 1, 2, 3]);
      expect(result[2]).toBe(markers[2]);
    });
  });

  describe('evaluateMarkersPose', () => {
    it('evaluates pose for unsorted markers without mutating store state', () => {
      const markers = makeProjectedMarkers();
      const result = evaluateMarkersPose([markers[3]!, markers[1]!, markers[0]!, markers[2]!]);

      expect(result.valid.map(m => m.id)).toEqual([0, 1, 2, 3]);
      expect(result.reprojectionError).toBeLessThan(0.5);
      expect(useStore.getState().camSources['cam-1']?.markerPosInCam).toBeUndefined();
      expect(useStore.getState().camSources['cam-1']?.extrinsics).toBeUndefined();
      expect(useStore.getState().pnpResult).toBeNull();
    });

    it('throws descriptive errors when camera config or markers are invalid', () => {
      const markers = makeProjectedMarkers();
      expect(() => evaluateMarkersPose(markers.slice(0, 3))).toThrow(/Expected 4 valid markers/);

      useStore.getState().updateCamSource('cam-1', { arucoTagSize: 0 });
      expect(() => evaluateMarkersPose(markers)).toThrow(/ArUco tag size/i);

      useStore.getState().updateCamSource('cam-1', { arucoTagSize: kTagSize, markerPositions: kMarkerCenters.slice(0, 2) });
      expect(() => evaluateMarkersPose(markers)).toThrow(/at least 4 marker positions/i);

      useStore.getState().updateCamSource('cam-1', { markerPositions: kMarkerCenters, calibration: undefined });
      expect(() => evaluateMarkersPose(markers)).toThrow(/missing lens calibration/i);

      useStore.setState({ activeCamId: null });
      expect(() => evaluateMarkersPose(markers)).toThrow(/No active camera source/i);
    });
  });

  describe('setMarkersAndRecompute', () => {
    it('commits sorted marker corners, extrinsics, and pnpResult atomically on success', () => {
      const markers = makeProjectedMarkers();
      const unsorted = [markers[2]!, markers[3]!, markers[0]!, markers[1]!];

      const error = setMarkersAndRecompute(unsorted);
      expect(error).toBeLessThan(0.5);

      const cam = useStore.getState().camSources['cam-1']!;
      const expectedSortedCorners = [0, 1, 2, 3].flatMap(i => markers[i]!.corners);
      expect(cam.markerPosInCam?.map(p => [p.x, p.y])).toEqual(expectedSortedCorners.map(p => [p.x, p.y]));
      expect(cam.extrinsics).toBeDefined();
      expect(useStore.getState().pnpResult?.lastReprojectionError).toBe(error);
    });

    it('leaves existing markerPosInCam, extrinsics, and pnpResult untouched when PnP fails', () => {
      const savedCorners = [new Vector2(10, 20), new Vector2(30, 40)];
      const savedExtrinsics = { R: new Matrix3().identity(), t: new Vector3(1, 2, 3) };
      useStore.getState().updateCamSource('cam-1', {
        markerPosInCam: savedCorners,
        extrinsics: savedExtrinsics,
      });
      useStore.setState({ pnpResult: { lastPnPTime: 12345, lastReprojectionError: 0.25 } });

      // Degenerate all-zero corners cause solvePnP to fail.
      const degenerateMarkers: IMarker[] = [0, 1, 2, 3].map(id => ({
        id,
        corners: [new Vector2(0, 0), new Vector2(0, 0), new Vector2(0, 0), new Vector2(0, 0)],
      }));

      expect(() => setMarkersAndRecompute(degenerateMarkers)).toThrow();

      const cam = useStore.getState().camSources['cam-1']!;
      expect(cam.markerPosInCam).toBe(savedCorners);
      expect(cam.extrinsics).toBe(savedExtrinsics);
      expect(useStore.getState().pnpResult).toEqual({ lastPnPTime: 12345, lastReprojectionError: 0.25 });
    });

    it('commits valid poses for manual calibration even when error exceeds auto-scan threshold or shift is tiny', () => {
      const baseline = makeProjectedMarkers();
      const firstErr = setMarkersAndRecompute(baseline);
      expect(firstErr).toBeLessThan(0.5);

      const slightlyShifted = baseline.map((m, idx) => ({
        id: m.id,
        corners: m.corners.map((c, cIdx) => (idx === 0 && cIdx === 0 ? new Vector2(c.x + 0.1, c.y) : c.clone())),
      }));
      const secondErr = setMarkersAndRecompute(slightlyShifted);
      expect(secondErr).toBeGreaterThanOrEqual(0);
      expect(useStore.getState().camSources['cam-1']?.markerPosInCam?.[0]?.x).toBeCloseTo(baseline[0]!.corners[0]!.x + 0.1, 6);
    });
  });

  describe('decideAutoScanPose', () => {
    const baseCorners = Array.from({ length: 16 }, (_, i) => new Vector2(i * 10, i * 10));

    it('rejects poses exceeding kMaxAutoScanErrorPx', () => {
      expect(
        decideAutoScanPose({
          reprojectionError: kMaxAutoScanErrorPx + 0.01,
          corners: baseCorners,
        })
      ).toBe('rejected-quality');
    });

    it('applies valid poses when uncalibrated', () => {
      expect(
        decideAutoScanPose({
          reprojectionError: kMaxAutoScanErrorPx,
          corners: baseCorners,
        })
      ).toBe('applied');
    });

    it('suppresses subpixel jitter when existing pose is stable and improvement is < 0.1 px', () => {
      const jittered = baseCorners.map((c, i) => (i === 0 ? new Vector2(c.x + kAutoScanDeadbandPx - 0.1, c.y) : c.clone()));
      expect(
        decideAutoScanPose({
          reprojectionError: 0.95,
          corners: jittered,
          existingError: 1.0,
          existingCorners: baseCorners,
        })
      ).toBe('skipped-stable');
    });

    it('applies when corner shift < deadband but reprojection error improves by > 0.1 px', () => {
      const jittered = baseCorners.map((c, i) => (i === 0 ? new Vector2(c.x + 0.2, c.y) : c.clone()));
      expect(
        decideAutoScanPose({
          reprojectionError: 0.85,
          corners: jittered,
          existingError: kStableAutoScanErrorPx,
          existingCorners: baseCorners,
        })
      ).toBe('applied');
    });

    it('accepts genuine camera bumps (>= deadband) with valid reprojection error', () => {
      const shifted = baseCorners.map((c, i) => (i === 0 ? new Vector2(c.x + kAutoScanDeadbandPx, c.y) : c.clone()));
      expect(
        decideAutoScanPose({
          reprojectionError: 2.5,
          corners: shifted,
          existingError: 0.5,
          existingCorners: baseCorners,
        })
      ).toBe('applied');
    });
  });

  describe('applyAutoScannedMarkers', () => {
    it('returns skipped-stale without mutating store when expectedCamId mismatches activeCamId', () => {
      const markers = makeProjectedMarkers();
      expect(applyAutoScannedMarkers(markers, 'other-cam')).toBe('skipped-stale');
      expect(useStore.getState().camSources['cam-1']?.extrinsics).toBeUndefined();
      expect(useStore.getState().pnpResult).toBeNull();
    });

    it('returns error without mutating store when markers are incomplete or degenerate', () => {
      const markers = makeProjectedMarkers();
      setMarkersAndRecompute(markers);
      const prevCam = useStore.getState().camSources['cam-1']!;
      const prevPnP = useStore.getState().pnpResult;

      expect(applyAutoScannedMarkers(markers.slice(0, 3), 'cam-1')).toBe('error');
      expect(useStore.getState().camSources['cam-1']?.extrinsics).toBe(prevCam.extrinsics);
      expect(useStore.getState().pnpResult).toBe(prevPnP);
    });

    it('rejects > 3 px blur spikes and preserves existing calibration', () => {
      const clean = makeProjectedMarkers();
      setMarkersAndRecompute(clean);
      const prevExtrinsics = useStore.getState().camSources['cam-1']!.extrinsics;
      const prevCorners = useStore.getState().camSources['cam-1']!.markerPosInCam;
      const prevPnP = useStore.getState().pnpResult;

      // Perturb corners heavily to induce > 3 px reprojection error
      const blurred = clean.map((m, idx) => ({
        id: m.id,
        corners: m.corners.map((c, cIdx) => (idx === 0 && cIdx === 0 ? new Vector2(c.x + 25, c.y - 25) : c.clone())),
      }));
      expect(evaluateMarkersPose(blurred).reprojectionError).toBeGreaterThan(kMaxAutoScanErrorPx);

      expect(applyAutoScannedMarkers(blurred, 'cam-1')).toBe('rejected-quality');
      expect(useStore.getState().camSources['cam-1']!.extrinsics).toBe(prevExtrinsics);
      expect(useStore.getState().camSources['cam-1']!.markerPosInCam).toBe(prevCorners);
      expect(useStore.getState().pnpResult).toBe(prevPnP);
    });

    it('suppresses < 0.75 px static jitter on an already-stable calibration', () => {
      const clean = makeProjectedMarkers();
      setMarkersAndRecompute(clean);
      const prevExtrinsics = useStore.getState().camSources['cam-1']!.extrinsics;
      const prevCorners = useStore.getState().camSources['cam-1']!.markerPosInCam;
      const prevPnP = useStore.getState().pnpResult;

      const jittered = clean.map((m, idx) => ({
        id: m.id,
        corners: m.corners.map((c, cIdx) => (idx === 0 && cIdx === 0 ? new Vector2(c.x + 0.3, c.y + 0.2) : c.clone())),
      }));

      expect(applyAutoScannedMarkers(jittered, 'cam-1')).toBe('skipped-stable');
      expect(useStore.getState().camSources['cam-1']!.extrinsics).toBe(prevExtrinsics);
      expect(useStore.getState().camSources['cam-1']!.markerPosInCam).toBe(prevCorners);
      expect(useStore.getState().pnpResult).toBe(prevPnP);
    });

    it('accepts genuine camera shift (>= 0.75 px) with low reprojection error', () => {
      const clean = makeProjectedMarkers();
      setMarkersAndRecompute(clean);

      // Simulate a genuine camera shift: re-project from a translated camera pose.
      const shiftedT = new Vector3(-280, 315, 1210);
      const as2 = kTagSize / 2;
      const shiftedMarkers: IMarker[] = kMarkerCenters.map((center, id) => ({
        id,
        corners: projectPoints(
          [
            new Vector3(-as2, as2, 0).add(center),
            new Vector3(as2, as2, 0).add(center),
            new Vector3(as2, -as2, 0).add(center),
            new Vector3(-as2, -as2, 0).add(center),
          ],
          kCamMatrix,
          kTrueR,
          shiftedT
        ),
      }));

      expect(applyAutoScannedMarkers(shiftedMarkers, 'cam-1')).toBe('applied');
      const cam = useStore.getState().camSources['cam-1']!;
      expect(cam.extrinsics?.t.x).toBeCloseTo(shiftedT.x, 1);
      expect(cam.extrinsics?.t.y).toBeCloseTo(shiftedT.y, 1);
      expect(cam.extrinsics?.t.z).toBeCloseTo(shiftedT.z, 1);
    });

    it('ignores global pnpResult.lastReprojectionError from another camera when active camera is uncalibrated', () => {
      // Simulate cam-2 existing in store with no calibration extrinsics/corners, while global pnpResult holds cam-1's 0.1px error.
      const cam1 = useStore.getState().camSources['cam-1']!;
      useStore.setState(draft => {
        draft.camSources['cam-2'] = {
          ...cam1,
          name: 'Second Camera',
          extrinsics: undefined,
          markerPosInCam: undefined,
        };
        draft.activeCamId = 'cam-2';
        draft.pnpResult = { lastPnPTime: 99999, lastReprojectionError: 0.05 };
      });

      // Perturb slightly so error is ~2.0 px (<= 3.0 px, > 1.5 px); must still apply because cam-2 is uncalibrated!
      const clean = makeProjectedMarkers();
      const perturbed = clean.map((m, idx) => ({
        id: m.id,
        corners: m.corners.map((c, cIdx) => (idx === 0 && cIdx === 0 ? new Vector2(c.x + 15, c.y) : c.clone())),
      }));
      const err = evaluateMarkersPose(perturbed).reprojectionError;
      expect(err).toBeGreaterThan(kStableAutoScanErrorPx);
      expect(err).toBeLessThanOrEqual(kMaxAutoScanErrorPx);

      expect(applyAutoScannedMarkers(perturbed, 'cam-2')).toBe('applied');
      expect(useStore.getState().camSources['cam-2']?.extrinsics).toBeDefined();
    });
  });

  describe('getRemappedStillFrame', () => {
    it('forwards averageFrames and an AbortSignal to averageVideoFrames and aborts in finally on completion or failure', async () => {
      useStore.getState().updateCamSource('cam-1', { maxResolution: [8, 6] });
      const releaseSpy = vi.fn();
      stillFrameMocks.acquireVideoSource = () => ({
        connectedPromise: Promise.resolve({ src: 'mock-stream' }),
      });
      stillFrameMocks.releaseVideoSource = releaseSpy;
      vi.spyOn(HTMLVideoElement.prototype, 'play').mockResolvedValue();
      vi.spyOn(HTMLVideoElement.prototype, 'pause').mockImplementation(() => {});
      vi.spyOn(HTMLVideoElement.prototype, 'load').mockImplementation(() => {});

      let capturedCount: number | undefined;
      let capturedSignal: AbortSignal | undefined;
      stillFrameMocks.averageVideoFrames = async (_video, count, signal) => {
        capturedCount = count;
        capturedSignal = signal;
        expect(signal?.aborted).toBe(false);
        return new ImageData(new Uint8ClampedArray(8 * 6 * 4).fill(200), 8, 6);
      };

      const mat = await getRemappedStillFrame(5);
      try {
        expect(capturedCount).toBe(5);
        expect(capturedSignal).toBeInstanceOf(AbortSignal);
        expect(capturedSignal?.aborted).toBe(true);
        expect(mat.cols).toBe(8);
        expect(mat.rows).toBe(6);
        expect(releaseSpy).toHaveBeenCalledTimes(1);
      } finally {
        mat.delete();
      }

      // Error / timeout path also aborts the signal and releases video source
      let rejectedSignal: AbortSignal | undefined;
      stillFrameMocks.averageVideoFrames = async (_video, count, signal) => {
        expect(count).toBe(7);
        rejectedSignal = signal;
        throw new Error('simulated timeout');
      };

      await expect(getRemappedStillFrame(7)).rejects.toThrow('simulated timeout');
      expect(rejectedSignal?.aborted).toBe(true);
      expect(releaseSpy).toHaveBeenCalledTimes(2);
    });
  });
});
