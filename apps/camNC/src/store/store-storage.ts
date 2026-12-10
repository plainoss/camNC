import { useCuttingData, type CuttingData } from '@/cam/cuttingData';
import { kDefaultHardware, useHoldHardware, type HoldHardware } from '@/cam/holdHardware';
import { useToolLibrary, type LibraryImportRecord, type StoredBit } from '@/cam/toolLibrary';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { saveUserSettings, SettingsConflictError } from '@/lib/settings-sync/settings-api';
import { toast } from '@wbcnc/ui/components/sonner';
import superjson from 'superjson';
import { Box2, Matrix3, Vector2, Vector3 } from 'three';
import { PersistStorage } from 'zustand/middleware';

superjson.registerCustom<Box2, { min: number[]; max: number[] }>(
  {
    isApplicable: value => value instanceof Box2,
    serialize: value => ({ min: value.min.toArray(), max: value.max.toArray() }),
    deserialize: value => new Box2(new Vector2().fromArray(value.min), new Vector2().fromArray(value.max)),
  },
  'Box2'
);
superjson.registerCustom<Vector2, number[]>(
  {
    isApplicable: value => value instanceof Vector2,
    serialize: value => value.toArray(),
    deserialize: value => new Vector2().fromArray(value),
  },
  'Vector2'
);
superjson.registerCustom<Vector3, number[]>(
  {
    isApplicable: value => value instanceof Vector3,
    serialize: value => value.toArray(),
    deserialize: value => new Vector3().fromArray(value),
  },
  'Vector3'
);
superjson.registerCustom<Matrix3, number[]>(
  {
    isApplicable: value => value instanceof Matrix3,
    serialize: value => value.toArray(),
    deserialize: value => new Matrix3().fromArray(value),
  },
  'Matrix3'
);

export interface ToolLibrarySnapshot {
  bits: StoredBit[];
  imports: LibraryImportRecord[];
}

export interface CamSyncSnapshot {
  toolLibrary?: ToolLibrarySnapshot | StoredBit[];
  cuttingData?: Record<string, Partial<CuttingData>>;
  holdHardware?: HoldHardware;
}

export type SettingsSyncStatus = { state: 'idle' } | { state: 'saving' } | { state: 'error'; message: string; conflict: boolean };

const kSyncErrorToastId = 'settings-sync-error';
const kSyncThrottleMs = 500;
const kSyncedLocalStorageKeys = ['settings', 'camnc-tool-library', 'camnc-cutting-data', 'cam-hold-hardware'] as const;

let syncStatus: SettingsSyncStatus = { state: 'idle' };
const syncListeners = new Set<() => void>();

function setSyncStatus(next: SettingsSyncStatus) {
  syncStatus = next;
  for (const listener of syncListeners) listener();
}

export function clearSettingsSyncError() {
  if (syncStatus.state === 'error') {
    toast?.dismiss?.(kSyncErrorToastId);
    setSyncStatus({ state: 'idle' });
  }
}

export function getSettingsSyncEpoch() {
  return uploadEpoch;
}

export function getLocalSettingsSaveSeq() {
  return localSaveSeq;
}

export function discardPendingSettingsUpload() {
  if (throttleTimer !== null) {
    clearTimeout(throttleTimer);
    throttleTimer = null;
  }
  pendingPayload = null;
  hasPendingPayload = false;
  queuedUpload = null;
}

export function getSettingsSyncStatus(): SettingsSyncStatus {
  return syncStatus;
}

export function subscribeSettingsSyncStatus(listener: () => void) {
  syncListeners.add(listener);
  return () => {
    syncListeners.delete(listener);
  };
}

export function readCamSyncSnapshot(): Required<CamSyncSnapshot> {
  const { bits, imports } = useToolLibrary.getState();
  return {
    toolLibrary: { bits, imports },
    cuttingData: useCuttingData.getState().saved,
    holdHardware: useHoldHardware.getState().hardware,
  };
}

let isHydrating = false;

export function runWithoutSync<T>(fn: () => T): T {
  const prev = isHydrating;
  isHydrating = true;
  try {
    return fn();
  } finally {
    isHydrating = prev;
  }
}

export async function runWithoutSyncAsync<T>(fn: () => Promise<T>): Promise<T> {
  const prev = isHydrating;
  isHydrating = true;
  try {
    return await fn();
  } finally {
    isHydrating = prev;
  }
}

export function isSyncHydrating() {
  return isHydrating;
}

export function applyCamSyncSnapshot(snapshot: CamSyncSnapshot | null | undefined) {
  if (!snapshot || typeof snapshot !== 'object') return;
  runWithoutSync(() => {
    if (snapshot.toolLibrary !== undefined) {
      if (Array.isArray(snapshot.toolLibrary)) {
        useToolLibrary.setState({ bits: snapshot.toolLibrary, imports: [] });
      } else if (snapshot.toolLibrary && typeof snapshot.toolLibrary === 'object') {
        useToolLibrary.setState({
          bits: Array.isArray(snapshot.toolLibrary.bits) ? snapshot.toolLibrary.bits : [],
          imports: Array.isArray(snapshot.toolLibrary.imports) ? snapshot.toolLibrary.imports : [],
        });
      }
    }
    if (snapshot.cuttingData && typeof snapshot.cuttingData === 'object' && !Array.isArray(snapshot.cuttingData)) {
      useCuttingData.setState({ saved: snapshot.cuttingData });
    }
    if (snapshot.holdHardware && typeof snapshot.holdHardware === 'object' && !Array.isArray(snapshot.holdHardware)) {
      useHoldHardware.setState({ hardware: snapshot.holdHardware });
    }
  });
}

let mainSettingsStorage: {
  read: () => { state: Record<string, unknown>; version: number };
  reset: () => void;
} | null = null;

export function registerMainSettingsStorage(hooks: { read: () => { state: Record<string, unknown>; version: number }; reset: () => void }) {
  mainSettingsStorage = hooks;
}

export function buildFullSyncPayload(base?: { state?: Record<string, unknown>; version?: number }) {
  const main = base?.state !== undefined ? { state: base.state, version: base.version ?? 0 } : mainSettingsStorage?.read();
  if (!main) return null;
  return {
    ...main,
    state: {
      ...main.state,
      ...readCamSyncSnapshot(),
    },
  };
}

export function resetSyncedUserStores() {
  cancelPendingSettingsSave();
  setServerSettings(null);
  setSyncStatus({ state: 'idle' });
  runWithoutSync(() => {
    mainSettingsStorage?.reset();
    useToolLibrary.setState({ bits: [], imports: [] });
    useCuttingData.setState({ saved: {} });
    useHoldHardware.setState({ hardware: kDefaultHardware });
    if (typeof localStorage !== 'undefined') {
      for (const key of kSyncedLocalStorageKeys) {
        try {
          localStorage.removeItem(key);
        } catch {
          // Storage may be unavailable.
        }
      }
    }
  });
}

// Settings loaded from the server for the signed-in user, see SettingsSyncGate.
let serverSettings: unknown = null;

/** Takes superjson-serialized settings as returned by the settings API. */
export function setServerSettings(serialized: unknown) {
  serverSettings = serialized ? superjson.deserialize(serialized as any) : null;
}

export function getServerSettingsState(): CamSyncSnapshot | null {
  const parsed = serverSettings as { state?: CamSyncSnapshot } | null;
  return parsed?.state ?? null;
}

let lastUploadAt = 0;
let throttleTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPayload: unknown = null;
let hasPendingPayload = false;
let inFlightUpload: Promise<void> | null = null;
let queuedUpload: { serialized: unknown; keepalive?: boolean } | null = null;
let uploadEpoch = 0;
let localSaveSeq = 0;
let unloadListenerAttached = false;

async function uploadSerialized(serialized: unknown, epoch: number, options?: { keepalive?: boolean }) {
  if (epoch !== uploadEpoch) return;
  setSyncStatus({ state: 'saving' });
  try {
    await saveUserSettings(serialized, options);
    if (epoch !== uploadEpoch) return;
    toast?.dismiss?.(kSyncErrorToastId);
    setSyncStatus({ state: 'idle' });
  } catch (err) {
    console.error(err);
    if (epoch !== uploadEpoch) return;
    const conflict = err instanceof SettingsConflictError;
    const message = conflict ? err.message : 'Could not save your settings to the cloud. Changes are kept on this device.';
    setSyncStatus({ state: 'error', message, conflict });
    toast?.error?.(message, {
      id: kSyncErrorToastId,
      ...(conflict ? { duration: Infinity, closeButton: true } : {}),
    });
  }
}

function enqueueUpload(serialized: unknown, options?: { keepalive?: boolean }): Promise<void> {
  if (inFlightUpload) {
    // Coalesce pending edits behind the active PUT so If-Match reads the updated ETag.
    queuedUpload = {
      serialized,
      keepalive: options?.keepalive || queuedUpload?.keepalive,
    };
    return inFlightUpload;
  }
  const epoch = uploadEpoch;
  const drain = (async () => {
    let current: { serialized: unknown; keepalive?: boolean } | null = {
      serialized,
      keepalive: options?.keepalive,
    };
    while (current) {
      if (epoch !== uploadEpoch) break;
      await uploadSerialized(current.serialized, epoch, current.keepalive ? { keepalive: true } : undefined);
      if (epoch !== uploadEpoch) break;
      current = queuedUpload;
      queuedUpload = null;
    }
  })().finally(() => {
    if (inFlightUpload === drain) inFlightUpload = null;
  });
  inFlightUpload = drain;
  return drain;
}

function scheduleUpload(value: unknown) {
  localSaveSeq++;
  const enriched = buildFullSyncPayload(value as { state?: Record<string, unknown>; version?: number }) ?? value;
  const serialized = superjson.serialize(enriched);
  const elapsed = Date.now() - lastUploadAt;
  if (elapsed >= kSyncThrottleMs && throttleTimer === null) {
    lastUploadAt = Date.now();
    void enqueueUpload(serialized);
    return;
  }
  pendingPayload = serialized;
  hasPendingPayload = true;
  if (throttleTimer === null) {
    const delay = Math.max(0, kSyncThrottleMs - elapsed);
    throttleTimer = setTimeout(() => {
      throttleTimer = null;
      if (!hasPendingPayload) return;
      const payload = pendingPayload;
      pendingPayload = null;
      hasPendingPayload = false;
      lastUploadAt = Date.now();
      void enqueueUpload(payload);
    }, delay);
  }
}

export function flushPendingSettingsSave(options?: { keepalive?: boolean }): Promise<void> {
  if (throttleTimer !== null) {
    clearTimeout(throttleTimer);
    throttleTimer = null;
  }
  if (!hasPendingPayload) return inFlightUpload ?? Promise.resolve();
  const payload = pendingPayload;
  pendingPayload = null;
  hasPendingPayload = false;
  lastUploadAt = Date.now();
  return enqueueUpload(payload, options);
}

export function cancelPendingSettingsSave() {
  if (throttleTimer !== null) {
    clearTimeout(throttleTimer);
    throttleTimer = null;
  }
  uploadEpoch++;
  inFlightUpload = null;
  queuedUpload = null;
  pendingPayload = null;
  hasPendingPayload = false;
  lastUploadAt = 0;
}

export function scheduleSyncedSettingsSave() {
  if (isDemoMode() || isHydrating) return;
  const payload = buildFullSyncPayload();
  if (!payload) return;
  scheduleUpload(payload);
}

function attachUnloadFlush() {
  if (unloadListenerAttached || typeof window === 'undefined') return;
  unloadListenerAttached = true;
  const flush = () => {
    void flushPendingSettingsSave({ keepalive: true });
  };
  window.addEventListener('pagehide', flush);
  window.addEventListener('beforeunload', flush);
}

export function createStorage() {
  attachUnloadFlush();
  const storage: PersistStorage<unknown> = {
    // The demo starts from its preset every time and never reads or writes real settings.
    getItem: name => {
      if (isDemoMode()) return null;
      if (name === 'settings' && serverSettings) {
        return serverSettings as any;
      }
      const str = localStorage.getItem(name);
      if (!str) return null;
      return superjson.parse(str);
    },
    // See https://github.com/pmndrs/zustand/discussions/2125
    setItem: (name, value) => {
      if (isDemoMode() || isHydrating) return;
      localStorage.setItem(name, superjson.stringify(value));
      if (name === 'settings') serverSettings = null;
      scheduleUpload(value);
    },
    removeItem: name => {
      if (!isDemoMode()) localStorage.removeItem(name);
    },
  };
  return storage;
}
