import { calculateUndistortionMapsCached } from '@/calibration/rectifyMap';
import { remapCv } from '@/calibration/remapCv';
import { computeP3P, computeReprojectionError, projectPoints } from '@/calibration/solveP3P';
import { averageVideoFrames } from '@/hooks/useStillFrameTexture';
import { detectAruco, type IMarker } from '@/setup/detect-aruco';
import { type ICamSource, getActiveCamSource, useCameraExtrinsics, useNewCameraMatrix, useStore } from '@/store/store';
import { acquireVideoSource, releaseVideoSource } from '@wbcnc/go2webrtc/use-video-source';
import { ensureOpenCvIsLoaded } from '@wbcnc/load-opencv';
import { type Vector2, Vector3 } from 'three';

function validateCamSourceForPnP() {
  const camSource = getActiveCamSource();
  if (!camSource) {
    throw new Error('No active camera source configured.');
  }
  if (!camSource.calibration?.new_camera_matrix) {
    throw new Error('Active camera is missing lens calibration.');
  }
  if (!camSource.markerPositions || camSource.markerPositions.length < kExpectedMarkerCount) {
    throw new Error(`Active camera needs at least ${kExpectedMarkerCount} marker positions.`);
  }
  if (typeof camSource.arucoTagSize !== 'number' || !Number.isFinite(camSource.arucoTagSize) || camSource.arucoTagSize <= 0) {
    throw new Error('Active camera is missing a valid ArUco tag size.');
  }
  return {
    camSource,
    calibration: camSource.calibration,
    markerPositions: camSource.markerPositions,
    arucoTagSize: camSource.arucoTagSize,
  };
}

// Get position of aruco marker corners if using aruco, calculated from center
// positions and aruco size, otherwise just marker positions themselves.
function inflateMarkerPositions(markerPositions: Vector3[], arucoTagSize: number) {
  const as2 = arucoTagSize / 2;
  // Inflate aruco marker positions CW, top left first.
  return markerPositions.flatMap(m => {
    return [new Vector3(-as2, as2, 0), new Vector3(as2, as2, 0), new Vector3(as2, -as2, 0), new Vector3(-as2, -as2, 0)].map(v => v.add(m));
  });
}

function getInflatedMarkerPositions() {
  const camSource = getActiveCamSource();
  if (!camSource) throw new Error('No active camera source configured.');
  if (!camSource.markerPositions || !camSource.arucoTagSize) return [];
  return inflateMarkerPositions(camSource.markerPositions, camSource.arucoTagSize);
}

function computeMarkerP3P() {
  const { camSource, calibration, markerPositions, arucoTagSize } = validateCamSourceForPnP();
  if (!camSource.markerPosInCam?.length) {
    throw new Error('Active camera is missing detected marker positions.');
  }
  const mp = inflateMarkerPositions(markerPositions, arucoTagSize);
  return computeP3P(mp, camSource.markerPosInCam, calibration.new_camera_matrix);
}

export function updateCameraExtrinsics() {
  const { setExtrinsics } = useStore.getState().camSourceSetters;
  const { setPnPResult } = useStore.getState();
  const { R, t, reprojectionError } = computeMarkerP3P();
  setExtrinsics({ R, t });
  setPnPResult(Date.now(), reprojectionError);
  return reprojectionError;
}

/** Number of aruco tags expected to be visible for a valid PnP solve. */
export const kExpectedMarkerCount = 4;

/** The expected aruco tags (ids 0..N-1) found among `markers`, deduped and ordered by id. */
export function getValidMarkers(markers: IMarker[]): IMarker[] {
  return markers
    .filter((m, i, arr) => m.id >= 0 && m.id < kExpectedMarkerCount && arr.findIndex(x => x.id === m.id) === i)
    .sort((a, b) => a.id - b.id);
}

/** Validate active camera configuration and solve PnP for `markers` without mutating store state. */
export function evaluateMarkersPose(markers: IMarker[]) {
  const valid = getValidMarkers(markers);
  if (valid.length !== kExpectedMarkerCount) {
    throw new Error(`Expected ${kExpectedMarkerCount} valid markers (ids 0-${kExpectedMarkerCount - 1}), got ${valid.length}.`);
  }
  const { calibration, markerPositions, arucoTagSize } = validateCamSourceForPnP();
  const mp = inflateMarkerPositions(markerPositions.slice(0, kExpectedMarkerCount), arucoTagSize);
  const corners = valid.flatMap(m => m.corners);
  const { R, t, reprojectionError } = computeP3P(mp, corners, calibration.new_camera_matrix);
  return { valid, corners, R, t, reprojectionError };
}

/** Grab a fresh still frame and detect the aruco tags visible in it. */
export async function detectMarkersInStillFrame(averageFrames = 5): Promise<IMarker[]> {
  await ensureOpenCvIsLoaded();
  const imgMat = await getRemappedStillFrame(averageFrames);
  try {
    return detectAruco(imgMat);
  } finally {
    imgMat.delete();
  }
}

/** Store detected marker corners and recompute the camera extrinsics atomically. Returns reprojection error in px. */
export function setMarkersAndRecompute(markers: IMarker[]): number {
  const { corners, R, t, reprojectionError } = evaluateMarkersPose(markers);
  const { camSourceSetters, setPnPResult } = useStore.getState();
  camSourceSetters.setMarkerPosInCam(corners);
  camSourceSetters.setExtrinsics({ R, t });
  setPnPResult(Date.now(), reprojectionError);
  return reprojectionError;
}

export const kMaxAutoScanErrorPx = 3.0;
export const kStableAutoScanErrorPx = 1.5;
export const kAutoScanDeadbandPx = 0.75;
export const kAutoScanErrorImprovementPx = 0.1;

export type AutoScanApplyResult = 'applied' | 'skipped-stale' | 'rejected-quality' | 'skipped-stable' | 'error';

export interface AutoScanPoseDecisionInput {
  reprojectionError: number;
  corners: readonly Vector2[];
  existingError?: number;
  existingCorners?: readonly Vector2[];
}

export function maxCornerShiftPx(a: readonly Vector2[], b: readonly Vector2[]): number {
  if (a.length !== b.length) return Number.POSITIVE_INFINITY;
  let maxShift = 0;
  for (let i = 0; i < a.length; i++) {
    const shift = a[i]!.distanceTo(b[i]!);
    if (!Number.isFinite(shift)) return Number.POSITIVE_INFINITY;
    if (shift > maxShift) maxShift = shift;
  }
  return maxShift;
}

export function decideAutoScanPose({
  reprojectionError,
  corners,
  existingError,
  existingCorners,
}: AutoScanPoseDecisionInput): 'applied' | 'rejected-quality' | 'skipped-stable' {
  if (!Number.isFinite(reprojectionError) || reprojectionError > kMaxAutoScanErrorPx) {
    return 'rejected-quality';
  }
  if (
    existingError !== undefined &&
    Number.isFinite(existingError) &&
    existingError <= kStableAutoScanErrorPx &&
    existingCorners &&
    existingCorners.length === corners.length
  ) {
    const shift = maxCornerShiftPx(corners, existingCorners);
    if (shift < kAutoScanDeadbandPx && reprojectionError >= existingError - kAutoScanErrorImprovementPx) {
      return 'skipped-stable';
    }
  }
  return 'applied';
}

function computeExistingCamReprojectionError(camSource: ICamSource, mp: Vector3[], expectedCornerCount: number): number | undefined {
  const { extrinsics, markerPosInCam, calibration } = camSource;
  if (!extrinsics || !calibration?.new_camera_matrix || !markerPosInCam || markerPosInCam.length !== expectedCornerCount) {
    return undefined;
  }
  if (
    !extrinsics.R?.elements?.every(Number.isFinite) ||
    !Number.isFinite(extrinsics.t?.x) ||
    !Number.isFinite(extrinsics.t?.y) ||
    !Number.isFinite(extrinsics.t?.z) ||
    !markerPosInCam.every(p => Number.isFinite(p.x) && Number.isFinite(p.y))
  ) {
    return undefined;
  }
  for (let i = 0; i < mp.length; i++) {
    const pCam = mp[i]!.clone().applyMatrix3(extrinsics.R).add(extrinsics.t);
    if (!Number.isFinite(pCam.z) || pCam.z <= 1e-3) {
      return undefined;
    }
  }
  const reprojected = projectPoints(mp, calibration.new_camera_matrix, extrinsics.R, extrinsics.t);
  const error = computeReprojectionError(reprojected, markerPosInCam);
  return Number.isFinite(error) ? error : undefined;
}

/**
 * Evaluate auto-scanned markers and apply them to the active camera only if they are
 * fresh, within quality bounds, and either improve accuracy or reflect genuine motion.
 */
export function applyAutoScannedMarkers(markers: IMarker[], expectedCamId?: string): AutoScanApplyResult {
  const state = useStore.getState();
  if (expectedCamId !== undefined && state.activeCamId !== expectedCamId) {
    return 'skipped-stale';
  }

  let evaluated: ReturnType<typeof evaluateMarkersPose>;
  try {
    evaluated = evaluateMarkersPose(markers);
  } catch {
    return 'error';
  }

  const camSource = getActiveCamSource();
  if (!camSource || !camSource.markerPositions || camSource.arucoTagSize === undefined) {
    return 'error';
  }

  const mp = inflateMarkerPositions(camSource.markerPositions.slice(0, kExpectedMarkerCount), camSource.arucoTagSize);
  const existingError = computeExistingCamReprojectionError(camSource, mp, evaluated.corners.length);
  const decision = decideAutoScanPose({
    reprojectionError: evaluated.reprojectionError,
    corners: evaluated.corners,
    existingError,
    existingCorners: camSource.markerPosInCam,
  });

  if (decision !== 'applied') {
    return decision;
  }

  const now = Date.now();
  useStore.setState(draft => {
    const activeCam = draft.activeCamId ? draft.camSources[draft.activeCamId] : undefined;
    if (!activeCam) return;
    activeCam.markerPosInCam = evaluated.corners;
    activeCam.extrinsics = { R: evaluated.R, t: evaluated.t };
    draft.pnpResult = { lastPnPTime: now, lastReprojectionError: evaluated.reprojectionError };
  });
  return 'applied';
}

/** Human-readable reprojection error for toasts. */
export function formatReprojectionError(error: number): string {
  return `Reprojection error: ${error.toFixed(2)}px (< 1px is very good)`;
}

/** Machine-space marker corners reprojected into the (undistorted) camera image. */
export function useReprojectedMarkerPositions() {
  const extrinsics = useCameraExtrinsics();
  const cameraMatrix = useNewCameraMatrix();
  if (!extrinsics || !cameraMatrix) return [];
  return projectPoints(getInflatedMarkerPositions(), cameraMatrix, extrinsics.R, extrinsics.t);
}

const kStillFrameTimeoutMs = 15_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function getRemappedStillFrame(averageFrames = 25) {
  const camSource = getActiveCamSource()!;
  const url = camSource.url;
  const resolution = camSource.maxResolution;
  const calibrationData = camSource.calibration!;
  const [mapX, mapY] = calculateUndistortionMapsCached(calibrationData, resolution[0], resolution[1]);
  const vidSrc = acquireVideoSource(url);
  const videoElem = document.createElement('video');
  videoElem.muted = true;
  const controller = new AbortController();
  let imgData: ImageData;
  try {
    const { src } = await vidSrc.connectedPromise;
    // TODO: use videoSource
    if (typeof src === 'string') {
      videoElem.src = src;
    } else {
      videoElem.srcObject = src;
    }
    await videoElem.play();
    imgData = await withTimeout(
      averageVideoFrames(videoElem, averageFrames, controller.signal),
      kStillFrameTimeoutMs,
      'Timed out capturing still frame'
    );
  } finally {
    controller.abort();
    // Stop decoding the temporary video element and drop our reference to the source.
    videoElem.pause();
    videoElem.removeAttribute('src');
    videoElem.srcObject = null;
    videoElem.load();
    releaseVideoSource(url);
  }
  return remapCv(imgData, resolution, mapX, mapY);
}
