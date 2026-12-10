import {
  applyCamSyncSnapshot,
  getLocalSettingsSaveSeq,
  getServerSettingsSnapshot,
  getServerSettingsState,
  getSettingsSyncEpoch,
  getSettingsSyncStatus,
  hasPendingSettingsUpload,
  restoreServerSettingsSnapshot,
  runWithoutSyncAsync,
  setServerSettings,
} from '@/store/store-storage';
import { useStore } from '@/store/store';
import { fetchUserSettingsWithEtag, setSettingsEtag } from './settings-api';

type QueuedReload = {
  epoch: number;
  resolve: (reloaded: boolean) => void;
  reject: (err: unknown) => void;
};

let inFlight: Promise<void> | null = null;
let queued: QueuedReload | null = null;

function hasUnsavedLocalChanges(): boolean {
  // Include sync error state (412 conflict or offline failure) because inFlightUpload clears on failure while unsaved local edits remain.
  return hasPendingSettingsUpload() || getSettingsSyncStatus().state === 'error';
}

async function runSingleReload(expectedEpoch: number): Promise<boolean> {
  // Abort before fetching if this queued reload belongs to an earlier auth session or unsaved local edits exist.
  if (expectedEpoch !== getSettingsSyncEpoch() || hasUnsavedLocalChanges()) return false;
  const saveSeq = getLocalSettingsSaveSeq();
  const fetched = await fetchUserSettingsWithEtag();
  // Abort if the account signed out or switched while GET /api/settings was in flight.
  if (expectedEpoch !== getSettingsSyncEpoch()) return false;
  if (!fetched) return false;
  // Do not clobber a newer local edit (or advance currentEtag past it) if local saves started or failed while GET was in flight.
  if (saveSeq !== getLocalSettingsSaveSeq() || hasUnsavedLocalChanges()) return false;
  let applied = false;
  await runWithoutSyncAsync(async () => {
    if (expectedEpoch !== getSettingsSyncEpoch()) return;
    const prevServerSettings = getServerSettingsSnapshot();
    setServerSettings(fetched.settings);
    try {
      await useStore.persist.rehydrate();
    } catch (err) {
      // Restore previous serverSettings snapshot if rehydrate fails in the same auth session so getItem() is not poisoned.
      if (expectedEpoch === getSettingsSyncEpoch()) {
        restoreServerSettingsSnapshot(prevServerSettings);
      }
      throw err;
    }
    // Apply CAM stores and advance currentEtag only after deserialization and rehydration succeed for the same auth session.
    if (expectedEpoch !== getSettingsSyncEpoch()) return;
    applyCamSyncSnapshot(getServerSettingsState());
    setSettingsEtag(fetched.etag);
    applied = true;
  });
  return applied;
}

/**
 * Refetches the signed-in user's settings from the server and hydrates all synced stores without echoing a PUT.
 * Coalesces concurrent notifications so rapid external updates (e.g. from Chat) always converge on the latest copy,
 * while resolving each invocation with whether its own reload pass applied (superseded queued calls resolve `false`).
 * Leaves `currentEtag` and local stores untouched if the account signs out/switches or if local edits are pending,
 * in flight, or in an unsaved error/conflict state.
 */
export function reloadSyncedSettings(): Promise<boolean> {
  const epoch = getSettingsSyncEpoch();
  return new Promise<boolean>((resolve, reject) => {
    if (inFlight) {
      // Supersede any unstarted queued waiter so only one follow-up pass runs and only the latest caller resolves `true`.
      if (queued) {
        queued.resolve(false);
      }
      queued = { epoch, resolve, reject };
      return;
    }
    const startPass = (current: QueuedReload) => {
      const pass = runSingleReload(current.epoch)
        .then(current.resolve, current.reject)
        .finally(() => {
          if (inFlight !== pass) return;
          const next = queued;
          queued = null;
          if (next) {
            startPass(next);
          } else {
            inFlight = null;
          }
        });
      inFlight = pass;
    };
    startPass({ epoch, resolve, reject });
  });
}
