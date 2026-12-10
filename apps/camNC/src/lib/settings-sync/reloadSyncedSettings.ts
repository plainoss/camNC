import {
  applyCamSyncSnapshot,
  clearSettingsSyncError,
  discardPendingSettingsUpload,
  getLocalSettingsSaveSeq,
  getServerSettingsState,
  getSettingsSyncEpoch,
  runWithoutSyncAsync,
  setServerSettings,
} from '@/store/store-storage';
import { useStore } from '@/store/store';
import { fetchUserSettings } from './settings-api';

let activeReload: Promise<boolean> | null = null;
let reloadQueued = false;

/**
 * Refetches the signed-in user's settings from the server and hydrates all synced stores without echoing a PUT.
 * Coalesces concurrent notifications so rapid external updates (e.g. from Chat) always converge on the latest copy.
 */
export function reloadSyncedSettings(): Promise<boolean> {
  if (activeReload) {
    reloadQueued = true;
    return activeReload;
  }
  const run = (async () => {
    let reloaded = false;
    do {
      reloadQueued = false;
      const epoch = getSettingsSyncEpoch();
      const saveSeq = getLocalSettingsSaveSeq();
      const serialized = await fetchUserSettings();
      // Abort if the account signed out or switched while GET /api/settings was in flight.
      if (epoch !== getSettingsSyncEpoch()) return false;
      if (!serialized) continue;
      // Do not clobber a newer local edit made while the reload fetch was in flight.
      if (saveSeq !== getLocalSettingsSaveSeq()) continue;
      // Drop any older throttled local payload so it cannot overwrite the newer server settings with the refreshed ETag.
      discardPendingSettingsUpload();
      await runWithoutSyncAsync(async () => {
        if (epoch !== getSettingsSyncEpoch()) return;
        setServerSettings(serialized);
        applyCamSyncSnapshot(getServerSettingsState());
        await useStore.persist.rehydrate();
        clearSettingsSyncError();
      });
      if (epoch !== getSettingsSyncEpoch()) return false;
      reloaded = true;
    } while (reloadQueued);
    return reloaded;
  })().finally(() => {
    if (activeReload === run) activeReload = null;
  });
  activeReload = run;
  return run;
}
