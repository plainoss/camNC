import type { LibraryTool } from '@wbcnc/cam';
import { MATERIALS } from '@wbcnc/cam/settings';
import {
  bitKey,
  kBuiltInBits,
  kCuttingFields,
  kDefaultHardware,
  type CuttingData,
  type CuttingField,
  type HoldHardware,
  type MaterialKey,
} from '@wbcnc/cam-settings';

export const kSettingsVersion = 4;

export type FirmwareVariant = 'v4' | 'v3-81';

export interface StoredBit extends LibraryTool {
  id: string;
  source: 'library' | 'custom';
  library?: string;
}

export interface LibraryImportRecord {
  file: string;
  at: number;
  added: number;
  updated: number;
}

export interface MachineBounds {
  xmin: number;
  ymin: number;
  xmax: number;
  ymax: number;
}

export interface MachineConnectionSettings {
  host: string;
  variant?: FirmwareVariant;
}

export interface MachinePrefs {
  jogStepXY: number;
  jogStepZ: number;
  jogFeedXY: number;
  jogFeedZ: number;
  keyboardJog: boolean;
  probePlateThickness: number | null;
  probeMaxTravel: number;
  probeFeed: number;
  spindleSwitch: 'hand' | 'controller';
}

export type MacroKind = 'gcode' | 'sd' | 'localfs';

export interface Macro {
  id: string;
  name: string;
  kind: MacroKind;
  content: string;
}

export interface DepthSettings {
  frameRateLimit: number;
  bgMargin: number;
  renderMargin: number;
  minMaskVal: number;
  thresholdOffset: number;
}

export interface CameraSummary {
  id: string;
  name: string;
  url: string;
  arucoTagSize: number;
  calibrated: boolean;
}

export const kMaterialKeys = Object.keys(MATERIALS) as MaterialKey[];
export const kCuttingFieldSet = new Set<string>(kCuttingFields);

export const kDefaultMachinePrefs: MachinePrefs = {
  jogStepXY: 10,
  jogStepZ: 1,
  jogFeedXY: 3000,
  jogFeedZ: 600,
  keyboardJog: false,
  probePlateThickness: null,
  probeMaxTravel: 50,
  probeFeed: 100,
  spindleSwitch: 'hand',
};

export const kDefaultMacros: Macro[] = [
  { id: 'lift-z', name: 'Lift Z 10 mm', kind: 'gcode', content: 'G91\nG0 Z10\nG90' },
  { id: 'retract-xy0', name: 'Retract & go to XY zero', kind: 'gcode', content: 'G53 G0 Z-5\nG90 G0 X0 Y0' },
  { id: 'park-front', name: 'Park (retract, front left)', kind: 'gcode', content: 'G53 G0 Z-5\nG53 G0 X10 Y10' },
];

export const kDefaultDepthSettings: DepthSettings = {
  frameRateLimit: 1,
  bgMargin: 20,
  renderMargin: 5,
  minMaskVal: 0.1,
  thresholdOffset: 0.2,
};

export const kDefaultToolDiameter = 3.0;
export const kDefaultToolpathOpacity = 1;
export const kDefaultDepthBlendEnabled = false;

export interface SuperjsonEnvelope {
  json: {
    state: Record<string, unknown>;
    version: number;
  };
  meta?: {
    values?: Record<string, unknown>;
    referentialEqualities?: Record<string, unknown>;
  };
}

export interface BitSummary extends LibraryTool {
  bitKey: string;
  builtIn: boolean;
  id?: string;
  source?: 'library' | 'custom';
  library?: string;
}

export interface AppSettingsView {
  hasSavedSettings: boolean;
  updatedAt: string | null;
  builtInBits: BitSummary[];
  bits: BitSummary[];
  cuttingData: Record<string, Partial<CuttingData>>;
  materials: MaterialKey[];
  holdHardware: HoldHardware;
  machine: MachineConnectionSettings | null;
  machineBounds: MachineBounds | null;
  machinePrefs: MachinePrefs;
  macros: Macro[];
  toolDiameter: number;
  toolpathOpacity: number;
  depthBlendEnabled: boolean;
  depthSettings: DepthSettings;
  cameras: {
    activeCamId: string | null;
    items: CameraSummary[];
  };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function escapeSuperjsonSegment(segment: string): string {
  return segment.replace(/\./g, '\\.');
}

export function parseSuperjsonPath(path: string): string[] {
  const result: string[] = [];
  let segment = '';
  for (let i = 0; i < path.length; i++) {
    const char = path.charAt(i);
    if (char === '\\' && path.charAt(i + 1) === '.') {
      segment += '.';
      i++;
      continue;
    }
    if (char === '.') {
      result.push(segment);
      segment = '';
      continue;
    }
    segment += char;
  }
  result.push(segment);
  return result;
}

function isSuperjsonUndefined(envelope: SuperjsonEnvelope, path: string): boolean {
  const marker = envelope.meta?.values?.[path];
  return Array.isArray(marker) && marker[0] === 'undefined';
}

/**
 * Removes properties marked as `['undefined']` in `envelope.meta.values` from a cloned JSON subtree.
 * Without this, reading a subtree and clearing its `meta.values` entries turns superjson `null` placeholders
 * for `undefined` fields (e.g. `bit.shape`, `bit.feed`, `preset.feed`) into literal `null` values on client reload.
 */
function stripSuperjsonUndefineds<T>(envelope: SuperjsonEnvelope, rootPath: string, value: T): T {
  const values = envelope.meta?.values;
  if (!values || !isPlainObject(values)) return value;
  const prefix = `${rootPath}.`;
  for (const [metaPath, descriptor] of Object.entries(values)) {
    if (!metaPath.startsWith(prefix)) continue;
    if (!Array.isArray(descriptor) || descriptor[0] !== 'undefined') continue;
    const segments = parseSuperjsonPath(metaPath.slice(prefix.length));
    if (segments.length === 0) continue;
    let cursor: unknown = value;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      if (Array.isArray(cursor)) {
        const idx = Number(seg);
        if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) {
          cursor = undefined;
          break;
        }
        cursor = cursor[idx];
      } else if (isPlainObject(cursor) && Object.hasOwn(cursor, seg)) {
        cursor = cursor[seg];
      } else {
        cursor = undefined;
        break;
      }
    }
    const leaf = segments[segments.length - 1]!;
    if (isPlainObject(cursor) && Object.hasOwn(cursor, leaf)) {
      delete cursor[leaf];
    }
  }
  return value;
}

export function clearMetaPath(envelope: SuperjsonEnvelope, path: string): void {
  const values = envelope.meta?.values;
  if (values && isPlainObject(values)) {
    const prefix = `${path}.`;
    for (const key of Object.keys(values)) {
      if (key === path || key.startsWith(prefix)) {
        delete values[key];
      }
    }
    if (Object.keys(values).length === 0) {
      delete envelope.meta!.values;
    }
  }
  const refs = envelope.meta?.referentialEqualities;
  if (refs && isPlainObject(refs)) {
    const prefix = `${path}.`;
    for (const key of Object.keys(refs)) {
      if (key === path || key.startsWith(prefix)) {
        delete refs[key];
      } else if (Array.isArray(refs[key])) {
        const filtered = (refs[key] as unknown[]).filter(item => typeof item !== 'string' || (item !== path && !item.startsWith(prefix)));
        if (filtered.length === 0) delete refs[key];
        else refs[key] = filtered;
      }
    }
    if (Object.keys(refs).length === 0) {
      delete envelope.meta!.referentialEqualities;
    }
  }
  if (envelope.meta && Object.keys(envelope.meta).length === 0) {
    delete envelope.meta;
  }
}

export function setMetaValue(envelope: SuperjsonEnvelope, path: string, descriptor: unknown): void {
  envelope.meta ??= {};
  envelope.meta.values ??= {};
  envelope.meta.values[path] = descriptor;
}

export function readStateField(envelope: SuperjsonEnvelope, key: string): unknown {
  if (isSuperjsonUndefined(envelope, `state.${key}`)) return undefined;
  return envelope.json.state[key];
}

export function readCleanStateField(envelope: SuperjsonEnvelope, key: string): unknown {
  const raw = readStateField(envelope, key);
  if (raw === undefined || raw === null || typeof raw !== 'object') return raw;
  return stripSuperjsonUndefineds(envelope, `state.${key}`, structuredClone(raw));
}

export function parseStoredEnvelope(raw: string | null): SuperjsonEnvelope {
  if (!raw) {
    return { json: { state: {}, version: kSettingsVersion } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Stored user settings are corrupted JSON.');
  }
  if (!isPlainObject(parsed)) {
    return { json: { state: {}, version: kSettingsVersion } };
  }
  if (isPlainObject(parsed.json)) {
    const jsonObj = parsed.json;
    const state = isPlainObject(jsonObj.state) ? structuredClone(jsonObj.state) : {};
    const version = isFiniteNumber(jsonObj.version) ? jsonObj.version : 0;
    const meta = isPlainObject(parsed.meta) ? (structuredClone(parsed.meta) as SuperjsonEnvelope['meta']) : undefined;
    return {
      json: { state, version },
      ...(meta && Object.keys(meta).length > 0 ? { meta } : {}),
    };
  }
  if (isPlainObject(parsed.state)) {
    const version = isFiniteNumber(parsed.version) ? parsed.version : 0;
    return {
      json: { state: structuredClone(parsed.state), version },
    };
  }
  return { json: { state: {}, version: kSettingsVersion } };
}

export function readToolLibrary(envelope: SuperjsonEnvelope): { bits: StoredBit[]; imports: LibraryImportRecord[] } {
  const raw = readCleanStateField(envelope, 'toolLibrary');
  if (Array.isArray(raw)) {
    return { bits: raw.filter(isPlainObject) as unknown as StoredBit[], imports: [] };
  }
  if (isPlainObject(raw)) {
    return {
      bits: Array.isArray(raw.bits) ? (raw.bits.filter(isPlainObject) as unknown as StoredBit[]) : [],
      imports: Array.isArray(raw.imports) ? (raw.imports.filter(isPlainObject) as unknown as LibraryImportRecord[]) : [],
    };
  }
  return { bits: [], imports: [] };
}

export function readCuttingData(envelope: SuperjsonEnvelope): Record<string, Partial<CuttingData>> {
  const raw = readCleanStateField(envelope, 'cuttingData');
  if (!isPlainObject(raw)) return {};
  const out: Record<string, Partial<CuttingData>> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (isPlainObject(v)) {
      const entry: Partial<CuttingData> = {};
      for (const [field, num] of Object.entries(v)) {
        if (kCuttingFieldSet.has(field) && isFiniteNumber(num)) {
          entry[field as CuttingField] = num;
        }
      }
      if (Object.keys(entry).length > 0) out[k] = entry;
    }
  }
  return out;
}

export function readHoldHardware(envelope: SuperjsonEnvelope): HoldHardware {
  const raw = readCleanStateField(envelope, 'holdHardware');
  if (!isPlainObject(raw)) return structuredClone(kDefaultHardware);
  const rawClamp = isPlainObject(raw.clamp) ? raw.clamp : {};
  const rawScrew = isPlainObject(raw.screw) ? raw.screw : {};
  return {
    clamp: {
      d: isFiniteNumber(rawClamp.d) ? rawClamp.d : kDefaultHardware.clamp.d,
      w: isFiniteNumber(rawClamp.w) ? rawClamp.w : kDefaultHardware.clamp.w,
      height: isFiniteNumber(rawClamp.height) ? rawClamp.height : kDefaultHardware.clamp.height,
    },
    screw: {
      d: isFiniteNumber(rawScrew.d) ? rawScrew.d : kDefaultHardware.screw.d,
      height: isFiniteNumber(rawScrew.height) ? rawScrew.height : kDefaultHardware.screw.height,
    },
  };
}

function readPoint2(value: unknown): [number, number] | null {
  if (Array.isArray(value) && value.length === 2 && isFiniteNumber(value[0]) && isFiniteNumber(value[1])) {
    return [value[0], value[1]];
  }
  if (isPlainObject(value) && isFiniteNumber(value.x) && isFiniteNumber(value.y)) {
    return [value.x, value.y];
  }
  return null;
}

export function readMachineBounds(envelope: SuperjsonEnvelope): MachineBounds | null {
  const raw = readCleanStateField(envelope, 'machineBounds');
  if (!isPlainObject(raw)) return null;
  const min = readPoint2(raw.min);
  const max = readPoint2(raw.max);
  if (!min || !max) return null;
  return { xmin: min[0], ymin: min[1], xmax: max[0], ymax: max[1] };
}

export function readMachine(envelope: SuperjsonEnvelope): MachineConnectionSettings | null {
  const raw = readCleanStateField(envelope, 'machine');
  if (!isPlainObject(raw) || typeof raw.host !== 'string' || !raw.host.trim()) return null;
  const variant = raw.variant === 'v4' || raw.variant === 'v3-81' ? raw.variant : undefined;
  return { host: raw.host, ...(variant ? { variant } : {}) };
}

export function readMachinePrefs(envelope: SuperjsonEnvelope): MachinePrefs {
  const raw = readCleanStateField(envelope, 'machinePrefs');
  if (!isPlainObject(raw)) return { ...kDefaultMachinePrefs };
  const version = envelope.json.version;
  let probePlateThickness: number | null;
  if (raw.probePlateThickness === null || raw.probePlateThickness === undefined) {
    probePlateThickness = null;
  } else if (isFiniteNumber(raw.probePlateThickness)) {
    // Match settings-migration.ts v4: legacy default 0 becomes null.
    probePlateThickness = version < 4 && raw.probePlateThickness === 0 ? null : raw.probePlateThickness;
  } else {
    probePlateThickness = kDefaultMachinePrefs.probePlateThickness;
  }
  return {
    jogStepXY: isFiniteNumber(raw.jogStepXY) ? raw.jogStepXY : kDefaultMachinePrefs.jogStepXY,
    jogStepZ: isFiniteNumber(raw.jogStepZ) ? raw.jogStepZ : kDefaultMachinePrefs.jogStepZ,
    jogFeedXY: isFiniteNumber(raw.jogFeedXY) ? raw.jogFeedXY : kDefaultMachinePrefs.jogFeedXY,
    jogFeedZ: isFiniteNumber(raw.jogFeedZ) ? raw.jogFeedZ : kDefaultMachinePrefs.jogFeedZ,
    keyboardJog: typeof raw.keyboardJog === 'boolean' ? raw.keyboardJog : kDefaultMachinePrefs.keyboardJog,
    probePlateThickness,
    probeMaxTravel: isFiniteNumber(raw.probeMaxTravel) ? raw.probeMaxTravel : kDefaultMachinePrefs.probeMaxTravel,
    probeFeed: isFiniteNumber(raw.probeFeed) ? raw.probeFeed : kDefaultMachinePrefs.probeFeed,
    spindleSwitch:
      raw.spindleSwitch === 'controller' || raw.spindleSwitch === 'hand' ? raw.spindleSwitch : kDefaultMachinePrefs.spindleSwitch,
  };
}

export function readMacros(envelope: SuperjsonEnvelope): Macro[] {
  const raw = readCleanStateField(envelope, 'macros');
  if (!Array.isArray(raw)) return structuredClone(kDefaultMacros);
  const out: Macro[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    if (
      typeof item.id === 'string' &&
      typeof item.name === 'string' &&
      typeof item.content === 'string' &&
      (item.kind === 'gcode' || item.kind === 'sd' || item.kind === 'localfs')
    ) {
      out.push({ id: item.id, name: item.name, kind: item.kind, content: item.content });
    }
  }
  return out;
}

export function readDepthSettings(envelope: SuperjsonEnvelope): DepthSettings {
  const raw = readCleanStateField(envelope, 'depthSettings');
  if (!isPlainObject(raw)) return { ...kDefaultDepthSettings };
  return {
    frameRateLimit: isFiniteNumber(raw.frameRateLimit) ? raw.frameRateLimit : kDefaultDepthSettings.frameRateLimit,
    bgMargin: isFiniteNumber(raw.bgMargin) ? raw.bgMargin : kDefaultDepthSettings.bgMargin,
    renderMargin: isFiniteNumber(raw.renderMargin) ? raw.renderMargin : kDefaultDepthSettings.renderMargin,
    minMaskVal: isFiniteNumber(raw.minMaskVal) ? raw.minMaskVal : kDefaultDepthSettings.minMaskVal,
    thresholdOffset: isFiniteNumber(raw.thresholdOffset) ? raw.thresholdOffset : kDefaultDepthSettings.thresholdOffset,
  };
}

export function readCameras(envelope: SuperjsonEnvelope): { activeCamId: string | null; items: CameraSummary[] } {
  const rawSources = readStateField(envelope, 'camSources');
  const rawActive = readStateField(envelope, 'activeCamId');
  const activeCamId = typeof rawActive === 'string' && rawActive ? rawActive : null;
  if (!isPlainObject(rawSources)) return { activeCamId: null, items: [] };
  const items: CameraSummary[] = [];
  for (const [id, cam] of Object.entries(rawSources)) {
    if (!isPlainObject(cam)) continue;
    items.push({
      id,
      name: typeof cam.name === 'string' ? cam.name : id,
      url: typeof cam.url === 'string' ? cam.url : '',
      arucoTagSize: isFiniteNumber(cam.arucoTagSize) ? cam.arucoTagSize : 30,
      calibrated: Boolean(cam.calibration && cam.extrinsics),
    });
  }
  return {
    activeCamId: activeCamId && items.some(item => item.id === activeCamId) ? activeCamId : null,
    items,
  };
}

function toBuiltInBitSummary(b: LibraryTool): BitSummary {
  return { ...b, bitKey: bitKey(b), builtIn: true };
}

function toStoredBitSummary(b: StoredBit): BitSummary {
  return { ...b, bitKey: bitKey(b), builtIn: false };
}

export function buildAppSettingsView(
  envelope: SuperjsonEnvelope,
  meta: { hasSavedSettings: boolean; updatedAt: string | null }
): AppSettingsView {
  const toolLibrary = readToolLibrary(envelope);
  const rawToolDiameter = readStateField(envelope, 'toolDiameter');
  const rawOpacity = readStateField(envelope, 'toolpathOpacity');
  const rawDepthBlend = readStateField(envelope, 'depthBlendEnabled');
  return {
    hasSavedSettings: meta.hasSavedSettings,
    updatedAt: meta.updatedAt,
    builtInBits: kBuiltInBits.map(toBuiltInBitSummary),
    bits: toolLibrary.bits.map(toStoredBitSummary),
    cuttingData: readCuttingData(envelope),
    materials: [...kMaterialKeys],
    holdHardware: readHoldHardware(envelope),
    machine: readMachine(envelope),
    machineBounds: readMachineBounds(envelope),
    machinePrefs: readMachinePrefs(envelope),
    macros: readMacros(envelope),
    toolDiameter: isFiniteNumber(rawToolDiameter) ? rawToolDiameter : kDefaultToolDiameter,
    toolpathOpacity: isFiniteNumber(rawOpacity) ? rawOpacity : kDefaultToolpathOpacity,
    depthBlendEnabled: typeof rawDepthBlend === 'boolean' ? rawDepthBlend : kDefaultDepthBlendEnabled,
    depthSettings: readDepthSettings(envelope),
    cameras: readCameras(envelope),
  };
}
