import { projectPoints } from '@/calibration/solveP3P';
import type { IMarker } from '@/setup/detect-aruco';
import { ensureOpenCvIsLoaded } from '@wbcnc/load-opencv';
import { Box2, Matrix3, Vector2, Vector3 } from 'three';
import { beforeEach, describe, expect, it } from 'vitest';
import { useStore } from './store';
import { evaluateMarkersPose, getValidMarkers, kExpectedMarkerCount, setMarkersAndRecompute } from './store-p3p';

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
  });
});
