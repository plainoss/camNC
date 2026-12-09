import { Box2, Matrix3, Vector2, Vector3 } from 'three';
import type { ICamSource } from './store';

/**
 * Version of the persisted settings.
 * v1: the WebUI extension relay (`fluidncToken`) was replaced by a direct connection (`machine`).
 * v2: machine bounds moved from the camera source to the machine (`machineBounds`).
 * v3: settings of any earlier version are loaded through `migrateSettings` again (builds between Nov 10 and Dec 3
 *     2026 saved version 0 and discarded settings with another version).
 * v4: untouched default `probePlateThickness: 0` becomes `null` so users are prompted once before probing.
 */
export const kSettingsVersion = 4;

type Plain = Record<string, unknown>;

function numbers(value: unknown, length: number): number[] | undefined {
  // Three.js values written without the superjson type: plain arrays, or a Matrix3 as `{ elements }`.
  const array = Array.isArray(value) ? value : (value as { elements?: unknown } | null)?.elements;
  if (Array.isArray(array) && array.length === length && array.every(n => typeof n === 'number')) return array;
  if (value && typeof value === 'object' && length <= 3 && 'x' in value) {
    const v = value as { x: number; y: number; z?: number };
    return length === 2 ? [v.x, v.y] : [v.x, v.y, v.z ?? 0];
  }
  return undefined;
}

function toMatrix3(value: unknown): Matrix3 | undefined {
  if (value instanceof Matrix3) return value;
  const array = numbers(value, 9);
  return array && new Matrix3().fromArray(array);
}

function toVector2(value: unknown): Vector2 | undefined {
  if (value instanceof Vector2) return value;
  const array = numbers(value, 2);
  return array && new Vector2().fromArray(array);
}

function toVector3(value: unknown): Vector3 | undefined {
  if (value instanceof Vector3) return value;
  const array = numbers(value, 3);
  return array && new Vector3().fromArray(array);
}

function toBox2(value: unknown): Box2 | undefined {
  if (value instanceof Box2) return value;
  const box = value as { min?: unknown; max?: unknown } | null;
  const min = toVector2(box?.min);
  const max = toVector2(box?.max);
  return min && max ? new Box2(min, max) : undefined;
}

function toList<T>(value: unknown, convert: (item: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.map(convert);
  return items.every(item => item !== undefined) ? (items as T[]) : undefined;
}

/** Whether `value` looks like a camera source (`cam-source.json` exported from a camera, or one in the settings). */
export function isCamSourceLike(value: unknown): value is Plain {
  const cam = value as Partial<ICamSource> | null;
  return !!cam && typeof cam === 'object' && typeof cam.url === 'string' && Array.isArray(cam.maxResolution);
}

/**
 * A camera source with its three.js values as three.js objects, also when they were saved without their superjson
 * type (as plain arrays, or a matrix as `{ elements }`). A value that can't be read is dropped rather than kept broken.
 */
export function normalizeCamSource(value: Plain): ICamSource & { machineBounds?: Box2 } {
  const cam: Plain = { ...value };
  const calibration = cam.calibration as Plain | undefined;
  if (calibration) {
    const calibration_matrix = toMatrix3(calibration.calibration_matrix);
    const new_camera_matrix = toMatrix3(calibration.new_camera_matrix);
    const distortion_coefficients = calibration.distortion_coefficients;
    cam.calibration =
      calibration_matrix && new_camera_matrix && Array.isArray(distortion_coefficients)
        ? { calibration_matrix, new_camera_matrix, distortion_coefficients: [...distortion_coefficients] }
        : undefined;
  }
  const extrinsics = cam.extrinsics as Plain | undefined;
  if (extrinsics) {
    const R = toMatrix3(extrinsics.R);
    const t = toVector3(extrinsics.t);
    cam.extrinsics = R && t ? { R, t } : undefined;
  }
  if (cam.markerPosInCam !== undefined) cam.markerPosInCam = toList(cam.markerPosInCam, toVector2);
  if (cam.markerPositions !== undefined) cam.markerPositions = toList(cam.markerPositions, toVector3);
  if (cam.machineBounds !== undefined) cam.machineBounds = toBox2(cam.machineBounds);
  for (const key of Object.keys(cam)) if (cam[key] === undefined) delete cam[key];
  return cam as unknown as ICamSource & { machineBounds?: Box2 };
}

/**
 * Brings settings saved by any build up to date. Settings saved by a newer build are kept as they are instead of
 * discarded: the fields this build knows stay compatible, and unknown ones are dropped on its next save. Without a
 * migrate function, zustand would start from the defaults, and the next change would save those over the user's synced
 * settings.
 */
export function migrateSettings<T>(persistedState: unknown, version = 0): T {
  const state: Plain = { ...((persistedState ?? {}) as Plain) };
  delete state.fluidncToken;
  if (version < 4 && typeof state.machinePrefs === 'object' && state.machinePrefs !== null) {
    const prefs = state.machinePrefs as Plain;
    if (prefs.probePlateThickness === 0 || prefs.probePlateThickness === undefined) {
      state.machinePrefs = { ...prefs, probePlateThickness: null };
    }
  }
  const cams = state.camSources as Record<string, unknown> | undefined;
  const normalized: Record<string, ICamSource & { machineBounds?: Box2 }> = {};
  for (const [id, cam] of Object.entries(cams ?? {})) if (isCamSourceLike(cam)) normalized[id] = normalizeCamSource(cam);
  if (cams) state.camSources = normalized;
  if (typeof state.activeCamId === 'string' && !normalized[state.activeCamId]) state.activeCamId = null;
  // Machine bounds used to live on the camera; all cameras look at the same machine.
  const machineBounds =
    toBox2(state.machineBounds) ??
    (typeof state.activeCamId === 'string' ? normalized[state.activeCamId]?.machineBounds : undefined) ??
    Object.values(normalized).find(cam => cam.machineBounds)?.machineBounds;
  if (machineBounds) state.machineBounds = machineBounds;
  for (const cam of Object.values(normalized)) delete cam.machineBounds;
  return state as T;
}
