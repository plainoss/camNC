import { projectPoints } from '@/calibration/solveP3P';
import type { IMarker } from '@/setup/detect-aruco';
import { useStore } from '@/store/store';
import { ensureOpenCvIsLoaded } from '@wbcnc/load-opencv';
import { Matrix3, Vector2, Vector3 } from 'three';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  detectMarkersInStillFrame: vi.fn<() => Promise<IMarker[]>>(),
}));

vi.mock('@/store/store-p3p', async importOriginal => {
  const actual = await importOriginal<typeof import('@/store/store-p3p')>();
  return {
    ...actual,
    detectMarkersInStillFrame: mocks.detectMarkersInStillFrame,
  };
});

import { checkSetupAgainstPicture, kGoodReprojectionErrorPx } from './check-setup';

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

function seedCameras() {
  const savedCorners = [new Vector2(101, 102), new Vector2(103, 104)];
  const savedExtrinsics = { R: new Matrix3().identity(), t: new Vector3(7, 8, 9) };
  const camConfig = {
    url: 'webcam:',
    maxResolution: [1920, 1080] as [number, number],
    calibration: {
      calibration_matrix: kCamMatrix.clone(),
      new_camera_matrix: kCamMatrix.clone(),
      distortion_coefficients: [0, 0, 0, 0, 0],
    },
    markerPositions: kMarkerCenters.map(v => v.clone()),
    arucoTagSize: kTagSize,
    markerPosInCam: savedCorners,
    extrinsics: savedExtrinsics,
  };

  useStore.setState({
    activeCamId: 'cam-1',
    pnpResult: { lastPnPTime: 1000, lastReprojectionError: 0.4 },
    camSources: {
      'cam-1': { ...camConfig, name: 'Cam 1' },
      'cam-2': { ...camConfig, name: 'Cam 2' },
    },
  });

  return { savedCorners, savedExtrinsics };
}

describe('checkSetupAgainstPicture', () => {
  beforeEach(async () => {
    await ensureOpenCvIsLoaded();
    mocks.detectMarkersInStillFrame.mockReset();
  });

  it('commits new pose when markers fit within threshold (state === "good")', async () => {
    const { savedCorners, savedExtrinsics } = seedCameras();
    const markers = makeProjectedMarkers();
    mocks.detectMarkersInStillFrame.mockResolvedValue([markers[3]!, markers[1]!, markers[0]!, markers[2]!]);

    const result = await checkSetupAgainstPicture();
    expect(result.state).toBe('good');
    if (result.state === 'good') {
      expect(result.error).toBeLessThanOrEqual(kGoodReprojectionErrorPx);
    }

    const cam = useStore.getState().camSources['cam-1']!;
    expect(cam.markerPosInCam).not.toBe(savedCorners);
    expect(cam.markerPosInCam).toHaveLength(16);
    expect(cam.extrinsics).not.toBe(savedExtrinsics);
  });

  it('preserves saved markerPosInCam and extrinsics when reprojection error exceeds threshold (state === "off")', async () => {
    const { savedCorners, savedExtrinsics } = seedCameras();
    const markers = makeProjectedMarkers();
    // Perturb one marker's corner heavily so PnP solves with > 3px reprojection error.
    markers[0]!.corners[0] = markers[0]!.corners[0]!.clone().add(new Vector2(60, 60));
    mocks.detectMarkersInStillFrame.mockResolvedValue(markers);

    const result = await checkSetupAgainstPicture();
    expect(result.state).toBe('off');
    if (result.state === 'off') {
      expect(result.error).toBeGreaterThan(kGoodReprojectionErrorPx);
    }

    const cam = useStore.getState().camSources['cam-1']!;
    expect(cam.markerPosInCam).toBe(savedCorners);
    expect(cam.extrinsics).toBe(savedExtrinsics);
    expect(useStore.getState().pnpResult).toEqual({ lastPnPTime: 1000, lastReprojectionError: 0.4 });
  });

  it('returns "missing" without mutating store when fewer than 4 markers are visible', async () => {
    const { savedCorners, savedExtrinsics } = seedCameras();
    const markers = makeProjectedMarkers().slice(0, 3);
    mocks.detectMarkersInStillFrame.mockResolvedValue(markers);

    const result = await checkSetupAgainstPicture();
    expect(result).toEqual({ state: 'missing', found: 3 });

    const cam = useStore.getState().camSources['cam-1']!;
    expect(cam.markerPosInCam).toBe(savedCorners);
    expect(cam.extrinsics).toBe(savedExtrinsics);
  });

  it('returns "failed" and does not commit if activeCamId changes while detection is in flight', async () => {
    const { savedCorners, savedExtrinsics } = seedCameras();
    const markers = makeProjectedMarkers();
    let resolveDetection!: (value: IMarker[]) => void;
    mocks.detectMarkersInStillFrame.mockReturnValue(
      new Promise(resolve => {
        resolveDetection = resolve;
      })
    );

    const pendingCheck = checkSetupAgainstPicture();
    useStore.getState().setActiveCam('cam-2');
    resolveDetection(markers);

    const result = await pendingCheck;
    expect(result).toEqual({ state: 'failed', message: 'Active camera changed while checking.' });
    expect(useStore.getState().camSources['cam-1']!.markerPosInCam).toBe(savedCorners);
    expect(useStore.getState().camSources['cam-1']!.extrinsics).toBe(savedExtrinsics);
    expect(useStore.getState().camSources['cam-2']!.markerPosInCam).toBe(savedCorners);
    expect(useStore.getState().camSources['cam-2']!.extrinsics).toBe(savedExtrinsics);
  });

  it('returns "failed" when marker detection rejects', async () => {
    const { savedCorners } = seedCameras();
    mocks.detectMarkersInStillFrame.mockRejectedValue(new Error('Timed out capturing still frame'));

    const result = await checkSetupAgainstPicture();
    expect(result).toEqual({ state: 'failed', message: 'Timed out capturing still frame' });
    expect(useStore.getState().camSources['cam-1']!.markerPosInCam).toBe(savedCorners);
  });
});
