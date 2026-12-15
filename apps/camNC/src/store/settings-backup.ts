import superjson from 'superjson';
// Registers the superjson types for three.js values used in the settings.
import { applyCamSyncSnapshot, readCamSyncSnapshot, type CamSyncSnapshot } from './store-storage';
import { isCamSourceLike, kSettingsVersion, migrateSettings, normalizeCamSource } from './settings-migration';
import { ICamSource, useStore } from './store';

/** Marks a camNC settings backup file. */
const kBackupFormat = 'camnc-settings-backup';

/** The persisted settings. */
export type PersistedSettings = Partial<ReturnType<typeof useStore.getState>> & CamSyncSnapshot;

/** What a backup file holds, as `parseSettingsBackup` reads it. */
export type SettingsBackup =
  | { kind: 'settings'; settings: PersistedSettings }
  /** A single camera exported on its own (`cam-source.json`). */
  | { kind: 'camera'; camera: ICamSource };

/** All saved settings (cameras with their calibration, machine connection and bounds, macros, bits, cutting data, hold hardware, ...) as a file. */
export function exportSettingsBackup(): string {
  const { partialize } = useStore.persist.getOptions();
  const settings: PersistedSettings = {
    ...(partialize!(useStore.getState()) as PersistedSettings),
    ...readCamSyncSnapshot(),
  };
  return superjson.stringify({ format: kBackupFormat, version: kSettingsVersion, settings });
}

export function backupFileName(date = new Date()) {
  return `camnc-settings-${date.toISOString().slice(0, 10)}.json`;
}

/**
 * Reads a backup file: a backup made on the Backup page, the saved settings as stored by the browser
 * (`{ state, version }`), or a single camera. Throws an Error with a message for the user if it is none of them.
 */
export function parseSettingsBackup(text: string): SettingsBackup {
  let data: unknown;
  try {
    data = superjson.parse(text);
  } catch {
    throw new Error('This file is not a camNC settings backup.');
  }
  const backup = data as { format?: string; version?: number; settings?: unknown; state?: unknown } | null;
  if (backup?.format === kBackupFormat && backup.settings && typeof backup.settings === 'object') {
    return { kind: 'settings', settings: migrateSettings<PersistedSettings>(backup.settings, backup.version ?? 0) };
  }
  const state = backup?.state as { camSources?: unknown } | undefined;
  if (state && typeof state === 'object' && state.camSources && typeof state.camSources === 'object') {
    return { kind: 'settings', settings: migrateSettings<PersistedSettings>(state, backup?.version ?? 0) };
  }
  if (isCamSourceLike(data)) {
    const { machineBounds: _bounds, ...camera } = normalizeCamSource(data);
    return { kind: 'camera', camera };
  }
  throw new Error('This file is not a camNC settings backup.');
}

/** The cameras in a backup, for showing what restoring it brings. */
export function backupCameras(backup: SettingsBackup): ICamSource[] {
  return backup.kind === 'camera' ? [backup.camera] : Object.values(backup.settings.camSources ?? {});
}

/**
 * Restores a backup. A full backup replaces the saved settings; a single camera is added next to the existing ones.
 * Either way the restored camera becomes the active one, keeping its calibration and markers.
 */
export function restoreSettingsBackup(backup: SettingsBackup) {
  if (backup.kind === 'camera') {
    useStore.getState().addCamSource(backup.camera.name, backup.camera);
    return;
  }
  const { partialize } = useStore.persist.getOptions();
  const known = Object.keys(partialize!(useStore.getState()) as object);
  const settings = Object.fromEntries(Object.entries(backup.settings).filter(([key]) => known.includes(key)));
  // Apply CAM stores before useStore.setState so store-storage's synchronous upload reads the restored CAM snapshot.
  applyCamSyncSnapshot(backup.settings);
  useStore.setState(settings);
}
