import { useCuttingData } from '@/cam/cuttingData';
import { useHoldHardware } from '@/cam/holdHardware';
import { useToolLibrary } from '@/cam/toolLibrary';
import { DefaultLoadingOverlay } from '@/components/DefaultLoadingOverlay';
import {
  applyCamSyncSnapshot,
  buildFullSyncPayload,
  getServerSettingsState,
  resetSyncedUserStores,
  runWithoutSyncAsync,
  scheduleSyncedSettingsSave,
  setServerSettings,
} from '@/store/store-storage';
import { useStore } from '@/store/store';
import { useAuth } from '@clerk/clerk-react';
import { toast } from '@wbcnc/ui/components/sonner';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import superjson from 'superjson';
import { fetchUserSettings, saveUserSettings, setSettingsAuth } from './settings-api';

/**
 * Loads the signed-in user's settings from the server into the store before rendering the app.
 * Signed-out users keep using the settings from localStorage. `onReady` runs once, after the first
 * sync and before the children render.
 */
export function SettingsSyncGate({ children, onReady }: { children: ReactNode; onReady?: () => void }) {
  const { isLoaded, isSignedIn, userId, getToken } = useAuth();
  const [syncedUserId, setSyncedUserId] = useState<string | null | undefined>(undefined);
  const previousUserId = useRef<string | null | undefined>(undefined);
  const isFirstSync = useRef(true);
  const readyCalled = useRef(false);

  useEffect(() => {
    if (!isLoaded) return;
    const currentUserId = isSignedIn ? userId : null;
    if (currentUserId === syncedUserId) return;

    const priorUser = previousUserId.current;
    const switchedOrSignedOut = typeof priorUser === 'string' && priorUser !== currentUserId;
    if (switchedOrSignedOut) {
      // Clear any previous account's server cache, pending uploads, and persisted stores so nothing leaks across accounts.
      resetSyncedUserStores();
    }
    previousUserId.current = currentUserId;

    setSettingsAuth(currentUserId ? () => getToken() : null);
    if (!currentUserId) {
      setServerSettings(null);
      setSyncedUserId(null);
      isFirstSync.current = false;
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const uploadLocal = !isFirstSync.current && !switchedOrSignedOut;
    syncSettings({ uploadLocal, signal: controller.signal })
      .catch(err => {
        if (cancelled || controller.signal.aborted) return;
        console.error(err);
        toast.error('Could not load your saved settings, using the settings on this device.');
      })
      .finally(() => {
        if (cancelled || controller.signal.aborted) return;
        isFirstSync.current = false;
        setSyncedUserId(currentUserId);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isLoaded, isSignedIn, userId, getToken, syncedUserId]);

  // Keep CAM tool library, cutting data, and hold hardware in sync with the account while signed in.
  useEffect(() => {
    if (!syncedUserId) return;
    const unsubTools = useToolLibrary.subscribe(() => scheduleSyncedSettingsSave());
    const unsubCutting = useCuttingData.subscribe(() => scheduleSyncedSettingsSave());
    const unsubHardware = useHoldHardware.subscribe(() => scheduleSyncedSettingsSave());
    return () => {
      unsubTools();
      unsubCutting();
      unsubHardware();
    };
  }, [syncedUserId]);

  useEffect(() => {
    if (syncedUserId === undefined || readyCalled.current) return;
    readyCalled.current = true;
    onReady?.();
  }, [syncedUserId, onReady]);

  if (syncedUserId === undefined) return <DefaultLoadingOverlay />;
  return children;
}

/**
 * Applies the server copy if there is one. Otherwise, on sign-in during the session, uploads the
 * settings from this device so they are kept for the account.
 */
async function syncSettings({ uploadLocal, signal }: { uploadLocal: boolean; signal: AbortSignal }) {
  const serialized = await fetchUserSettings({ signal });
  if (signal.aborted) return;
  if (serialized) {
    // Run rehydrate + CAM snapshot inside runWithoutSyncAsync so migrating legacy versions (< kSettingsVersion) does not echo a PUT.
    await runWithoutSyncAsync(async () => {
      if (signal.aborted) return;
      setServerSettings(serialized);
      applyCamSyncSnapshot(getServerSettingsState());
      await useStore.persist.rehydrate();
    });
  } else if (uploadLocal) {
    if (signal.aborted) return;
    const payload = buildFullSyncPayload();
    if (payload) {
      await saveUserSettings(superjson.serialize(payload));
    }
  }
}
