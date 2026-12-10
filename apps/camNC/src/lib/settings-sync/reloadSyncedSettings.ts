import {
  applyCamSyncSnapshot,
  clearSettingsSyncError,
  getLocalSettingsSaveSeq,
  getServerSettingsState,
  getSettingsSyncEpoch,
  hasPendingSettingsUpload,
  runWithoutSyncAsync,
  setServerSettings,
} from '@/store/store-storage';
import { useStore } from '@/store/store';
import { fetchUserSettingsWithEtag, setSettingsEtag } from './settings-api';

let activeReload: Promise<boolean> | null = null;
let reloadQueued = false;

/**
 * Refetches the signed-in user's settings from the server and hydrates all synced stores without echoing a PUT.
 * Coalesces concurrent notifications so rapid external updates (e.g. from Chat) always converge on the latest copy.
 * Leaves `currentEtag` and local stores untouched if the account signs out/switches or if local edits are pending/in flight.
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
      // Do not clobber unsaved local edits that are throttled, queued, or currently uploading.
      if (hasPendingSettingsUpload()) continue;
      const epoch = getSettingsSyncEpoch();
      const saveSeq = getLocalSettingsSaveSeq();
      const fetched = await fetchUserSettingsWithEtag();
      // Abort if the account signed out or switched while GET /api/settings was in flight.
      if (epoch !== getSettingsSyncEpoch()) return false;
      if (!fetched) continue;
      // Do not clobber a newer local edit (or advance currentEtag past it) if local saves started while GET was in flight.
      if (saveSeq !== getLocalSettingsSaveSeq() || hasPendingSettingsUpload()) continue;
      await runWithoutSyncAsync(async () => {
        if (epoch !== getSettingsSyncEpoch()) return;
        setSettingsEtag(fetched.etag);
        setServerSettings(fetched.settings);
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
