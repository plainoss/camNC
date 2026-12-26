import { useStore } from '@/store/store';
import {
  detectMarkersInStillFrame,
  evaluateMarkersPose,
  getValidMarkers,
  kExpectedMarkerCount,
  setMarkersAndRecompute,
} from '@/store/store-p3p';

/** Below this, a setup matches the live picture well enough to use it as it is. */
export const kGoodReprojectionErrorPx = 3;

export type SetupCheck =
  | { state: 'good'; error: number }
  /** All markers found, but the setup doesn't fit the picture well. */
  | { state: 'off'; error: number }
  | { state: 'missing'; found: number }
  | { state: 'failed'; message: string };

/**
 * Checks the active camera's setup against its live picture: finds the markers and, when all are visible, stores
 * their positions in the picture and recomputes the camera pose from them only if the fit is good.
 */
export async function checkSetupAgainstPicture(): Promise<SetupCheck> {
  const targetCamId = useStore.getState().activeCamId;
  try {
    const markers = getValidMarkers(await detectMarkersInStillFrame());
    if (useStore.getState().activeCamId !== targetCamId) {
      return { state: 'failed', message: 'Active camera changed while checking.' };
    }
    if (markers.length < kExpectedMarkerCount) return { state: 'missing', found: markers.length };
    const { reprojectionError } = evaluateMarkersPose(markers);
    if (reprojectionError > kGoodReprojectionErrorPx) {
      return { state: 'off', error: reprojectionError };
    }
    const error = setMarkersAndRecompute(markers);
    return { state: 'good', error };
  } catch (e) {
    return { state: 'failed', message: e instanceof Error ? e.message : String(e) };
  }
}
