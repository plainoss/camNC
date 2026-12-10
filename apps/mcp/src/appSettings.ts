import type { LibraryTool } from '@wbcnc/cam';
import { MATERIALS } from '@wbcnc/cam/settings';
import {
  bitKey,
  kBuiltInBits,
  without,
  type CuttingData,
  type CuttingField,
  type HoldHardware,
  type MaterialKey,
} from '@wbcnc/cam-settings';
import {
  buildAppSettingsView,
  clearMetaPath,
  escapeSuperjsonSegment,
  isFiniteNumber,
  isPlainObject,
  kCuttingFieldSet,
  kMaterialKeys,
  kSettingsVersion,
  parseStoredEnvelope,
  readCleanStateField,
  readCuttingData,
  readDepthSettings,
  readHoldHardware,
  readMachine,
  readMachinePrefs,
  readMacros,
  readStateField,
  readToolLibrary,
  setMetaValue,
  type AppSettingsView,
  type DepthSettings,
  type FirmwareVariant,
  type MachineBounds,
  type MachineConnectionSettings,
  type MachinePrefs,
  type Macro,
  type MacroKind,
  type StoredBit,
  type SuperjsonEnvelope,
} from './appSettingsEnvelope';

export * from './appSettingsEnvelope';

const MAX_SETTINGS_BYTES = 1_000_000;
const kMaxWriteRetries = 3;

export type BitCuttingDefaultsPatch = Partial<
  Pick<
    LibraryTool,
    | 'feed'
    | 'plungeFeed'
    | 'rampFeed'
    | 'leadFeed'
    | 'leadOutFeed'
    | 'finishFeed'
    | 'reducedFeed'
    | 'transitionFeed'
    | 'rpm'
    | 'stepdown'
    | 'stepover'
    | 'finalFeedFactor'
  >
>;

export interface AddBitInput extends BitCuttingDefaultsPatch {
  diameter: number;
  name?: string;
  shape?: 'flat' | 'ball';
  number?: number;
  flutes?: number;
  fluteLength?: number;
  stickout?: number;
}

export interface UpdateBitInput {
  id: string;
  diameter?: number;
  name?: string;
  shape?: 'flat' | 'ball';
  number?: number;
  flutes?: number | null;
  fluteLength?: number | null;
  stickout?: number | null;
  feed?: number | null;
  plungeFeed?: number | null;
  rampFeed?: number | null;
  leadFeed?: number | null;
  leadOutFeed?: number | null;
  finishFeed?: number | null;
  reducedFeed?: number | null;
  transitionFeed?: number | null;
  rpm?: number | null;
  stepdown?: number | null;
  stepover?: number | null;
  finalFeedFactor?: number | null;
}

export interface CuttingDataSetInput {
  bitKey?: string;
  bitId?: string;
  material: MaterialKey;
  values: Partial<CuttingData>;
}

export interface CuttingDataResetInput {
  bitKey?: string;
  bitId?: string;
  material: MaterialKey;
  fields?: CuttingField[];
}

export interface AppSettingsPatch {
  bits?: {
    add?: AddBitInput[];
    update?: UpdateBitInput[];
    remove?: string[];
  };
  cuttingData?: {
    set?: CuttingDataSetInput[];
    reset?: CuttingDataResetInput[];
  };
  holdHardware?: {
    clamp?: Partial<HoldHardware['clamp']>;
    screw?: Partial<HoldHardware['screw']>;
  };
  machineBounds?: MachineBounds | null;
  machine?: { host: string; variant?: FirmwareVariant | null } | null;
  machinePrefs?: Partial<MachinePrefs>;
  macros?: {
    add?: Array<Omit<Macro, 'id'>>;
    update?: Array<{ id: string } & Partial<Omit<Macro, 'id'>>>;
    remove?: string[];
    replace?: Array<Omit<Macro, 'id'> & { id?: string }>;
  };
  toolDiameter?: number;
  toolpathOpacity?: number;
  depthBlendEnabled?: boolean;
  depthSettings?: Partial<DepthSettings>;
  camera?: {
    activeCamId?: string | null;
    update?: { id: string; name?: string; arucoTagSize?: number };
  };
}

export interface AppliedSettingsResult {
  envelope: SuperjsonEnvelope;
  changes: string[];
  addedBits: Array<StoredBit & { bitKey: string }>;
}

const kBitLibraryCuttingFields = [
  'feed',
  'plungeFeed',
  'rampFeed',
  'leadFeed',
  'leadOutFeed',
  'finishFeed',
  'reducedFeed',
  'transitionFeed',
  'rpm',
  'stepdown',
  'stepover',
  'finalFeedFactor',
] as const;

const kZeroAllowedCuttingFields = new Set<CuttingField>(['wallFinish', 'outlineFinish']);
const kTextEncoder = new TextEncoder();

function assertPositive(value: unknown, label: string, max?: number): number {
  if (!isFiniteNumber(value) || value <= 0 || (max !== undefined && value > max)) {
    throw new Error(`${label} must be a finite number > 0${max !== undefined ? ` and <= ${max}` : ''}.`);
  }
  return value;
}

function assertRange(value: unknown, label: string, min: number, max: number): number {
  if (!isFiniteNumber(value) || value < min || value > max) {
    throw new Error(`${label} must be a finite number between ${min} and ${max}.`);
  }
  return value;
}

function assertPositiveInt(value: unknown, label: string, max?: number): number {
  if (!isFiniteNumber(value) || !Number.isInteger(value) || value < 1 || (max !== undefined && value > max)) {
    throw new Error(`${label} must be an integer >= 1${max !== undefined ? ` and <= ${max}` : ''}.`);
  }
  return value;
}

function nextToolNumber(bits: LibraryTool[]): number {
  return (
    Math.max(
      0,
      ...bits
        .map(b => b.number)
        .filter(isFiniteNumber)
        .map(Math.floor)
    ) + 1
  );
}

function normalizeAndValidateMachineHost(input: string): string {
  const normalized = input
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (!normalized || normalized.length > 255 || /[\s@/?#\\]/.test(normalized) || normalized.endsWith(':')) {
    throw new Error('machine.host must be a valid host (IP address or hostname, optionally with port).');
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${normalized}`);
  } catch {
    throw new Error('machine.host must be a valid host (IP address or hostname, optionally with port).');
  }
  if (
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash ||
    (parsed.port !== '' && Number(parsed.port) < 1)
  ) {
    throw new Error('machine.host must be a valid host (IP address or hostname, optionally with port).');
  }
  return parsed.host;
}

export function applyAppSettingsPatch(inputEnvelope: SuperjsonEnvelope, patch: AppSettingsPatch): AppliedSettingsResult {
  const hasAnySection =
    patch.bits !== undefined ||
    patch.cuttingData !== undefined ||
    patch.holdHardware !== undefined ||
    patch.machineBounds !== undefined ||
    patch.machine !== undefined ||
    patch.machinePrefs !== undefined ||
    patch.macros !== undefined ||
    patch.toolDiameter !== undefined ||
    patch.toolpathOpacity !== undefined ||
    patch.depthBlendEnabled !== undefined ||
    patch.depthSettings !== undefined ||
    patch.camera !== undefined;

  if (!hasAnySection) {
    throw new Error('Provide at least one setting section to update.');
  }

  const envelope = structuredClone(inputEnvelope);
  if (envelope.json.version === 3) {
    // Normalize legacy v3 probePlateThickness: 0 or undefined (including superjson ['undefined'] markers) before bumping to v4.
    const rawPrefs = readStateField(envelope, 'machinePrefs');
    const cleanPrefs = readCleanStateField(envelope, 'machinePrefs');
    if (
      isPlainObject(rawPrefs) &&
      isPlainObject(cleanPrefs) &&
      (cleanPrefs.probePlateThickness === 0 || cleanPrefs.probePlateThickness === undefined)
    ) {
      envelope.json.state.machinePrefs = { ...rawPrefs, probePlateThickness: null };
      clearMetaPath(envelope, 'state.machinePrefs.probePlateThickness');
    }
    envelope.json.version = kSettingsVersion;
  } else if (envelope.json.version < 3) {
    // Keep version < 3 untouched so camNC still runs v0/v1/v2 camera/bounds migrations; reject mutations whose semantics
    // conflict with unmigrated legacy settings rather than skipping migrations or letting legacy fields resurrect them.
    if (patch.machinePrefs?.probePlateThickness === 0) {
      throw new Error(
        `Stored settings use a legacy schema (v${envelope.json.version}). Open camNC once while signed in to migrate them before setting probePlateThickness to 0.`
      );
    }
    if (patch.machineBounds === null) {
      throw new Error(
        `Stored settings use a legacy schema (v${envelope.json.version}). Open camNC once while signed in to migrate them before clearing machineBounds.`
      );
    }
  }

  const changes: string[] = [];
  const addedBits: Array<StoredBit & { bitKey: string }> = [];

  // 1. Bits / tool library
  const toolLibrary = readToolLibrary(envelope);
  let toolLibraryChanged = false;
  if (patch.bits) {
    const { add, update, remove } = patch.bits;
    if (!add?.length && !update?.length && !remove?.length) {
      throw new Error('bits must include at least one add, update, or remove entry.');
    }

    for (const item of add ?? []) {
      const diameter = assertPositive(item.diameter, 'bit.diameter', 25);
      const isBall = item.shape === 'ball';
      const name = item.name?.trim() || `${diameter} mm ${isBall ? 'ball end' : 'flat'}`;
      if (name.length > 120) throw new Error('bit.name must be 120 characters or fewer.');
      let number = item.number !== undefined ? assertPositiveInt(item.number, 'bit.number', 9999) : nextToolNumber(toolLibrary.bits);
      if (item.number === undefined) {
        // Avoid generating a default tool number whose bitKey would collide with a built-in or existing stored bit.
        while (
          kBuiltInBits.some(b => bitKey(b) === bitKey({ number, diameter, name })) ||
          toolLibrary.bits.some(b => bitKey(b) === bitKey({ number, diameter, name }))
        ) {
          number += 1;
        }
      } else {
        const candidateKey = bitKey({ number, diameter, name });
        if (kBuiltInBits.some(b => bitKey(b) === candidateKey) || toolLibrary.bits.some(b => bitKey(b) === candidateKey)) {
          throw new Error(`Bit key "${candidateKey}" collides with an existing bit; choose a different tool number or name.`);
        }
      }
      const newBit: StoredBit = {
        id: crypto.randomUUID(),
        source: 'custom',
        number,
        diameter,
        name,
        ...(isBall ? { shape: 'ball' as const } : {}),
        ...(item.flutes !== undefined ? { flutes: assertPositiveInt(item.flutes, 'bit.flutes', 12) } : {}),
        ...(item.fluteLength !== undefined ? { fluteLength: assertPositive(item.fluteLength, 'bit.fluteLength', 200) } : {}),
        ...(item.stickout !== undefined ? { stickout: assertPositive(item.stickout, 'bit.stickout', 200) } : {}),
      };
      for (const field of kBitLibraryCuttingFields) {
        if (item[field] !== undefined) {
          newBit[field] = assertPositive(item[field], `bit.${field}`);
        }
      }
      toolLibrary.bits.push(newBit);
      addedBits.push({ ...newBit, bitKey: bitKey(newBit) });
      changes.push(`Added bit "${newBit.name}" (⌀${newBit.diameter} mm, T${newBit.number})`);
      toolLibraryChanged = true;
    }

    for (const item of update ?? []) {
      const idx = toolLibrary.bits.findIndex(b => b.id === item.id);
      if (idx < 0) {
        throw new Error(
          `Unknown stored bit id "${item.id}". Built-in bits cannot be modified directly; add a custom bit or save cuttingData instead.`
        );
      }
      const next: StoredBit = { ...toolLibrary.bits[idx]! };
      let hasField = false;
      if (item.diameter !== undefined) {
        next.diameter = assertPositive(item.diameter, 'bit.diameter', 25);
        hasField = true;
      }
      if (item.name !== undefined) {
        const trimmed = item.name.trim();
        if (!trimmed || trimmed.length > 120) throw new Error('bit.name must be 1–120 characters.');
        next.name = trimmed;
        hasField = true;
      }
      if (item.shape !== undefined) {
        if (item.shape === 'ball') next.shape = 'ball';
        else delete next.shape;
        hasField = true;
      }
      if (item.number !== undefined) {
        next.number = assertPositiveInt(item.number, 'bit.number', 9999);
        hasField = true;
      }
      if (item.flutes === null) {
        delete next.flutes;
        hasField = true;
      } else if (item.flutes !== undefined) {
        next.flutes = assertPositiveInt(item.flutes, 'bit.flutes', 12);
        hasField = true;
      }
      if (item.fluteLength === null) {
        delete next.fluteLength;
        hasField = true;
      } else if (item.fluteLength !== undefined) {
        next.fluteLength = assertPositive(item.fluteLength, 'bit.fluteLength', 200);
        hasField = true;
      }
      if (item.stickout === null) {
        delete next.stickout;
        hasField = true;
      } else if (item.stickout !== undefined) {
        next.stickout = assertPositive(item.stickout, 'bit.stickout', 200);
        hasField = true;
      }
      for (const field of kBitLibraryCuttingFields) {
        const val = item[field];
        if (val === null) {
          delete next[field];
          hasField = true;
        } else if (val !== undefined) {
          next[field] = assertPositive(val, `bit.${field}`);
          hasField = true;
        }
      }
      if (!hasField) {
        throw new Error(`bits.update for "${item.id}" must provide at least one field to update.`);
      }
      const nextKey = bitKey(next);
      if (kBuiltInBits.some(b => bitKey(b) === nextKey) || toolLibrary.bits.some((b, j) => j !== idx && bitKey(b) === nextKey)) {
        throw new Error(`Bit key "${nextKey}" collides with an existing bit; choose a different tool number or name.`);
      }
      toolLibrary.bits[idx] = next;
      changes.push(`Updated bit "${next.name}" (⌀${next.diameter} mm)`);
      toolLibraryChanged = true;
    }

    for (const id of remove ?? []) {
      const idx = toolLibrary.bits.findIndex(b => b.id === id);
      if (idx < 0) {
        throw new Error(`Unknown stored bit id "${id}". Built-in bits cannot be removed.`);
      }
      const [removed] = toolLibrary.bits.splice(idx, 1);
      changes.push(`Removed bit "${removed!.name}"`);
      toolLibraryChanged = true;
    }

    if (toolLibraryChanged) {
      envelope.json.state.toolLibrary = toolLibrary;
      clearMetaPath(envelope, 'state.toolLibrary');
    }
  }

  // 2. Cutting data
  if (patch.cuttingData) {
    const { set: setEntries, reset: resetEntries } = patch.cuttingData;
    if (!setEntries?.length && !resetEntries?.length) {
      throw new Error('cuttingData must include at least one set or reset entry.');
    }
    const cuttingData = readCuttingData(envelope);
    let cuttingDataChanged = false;
    const allKnownBits: LibraryTool[] = [...kBuiltInBits, ...toolLibrary.bits];
    const knownBitKeys = new Set(allKnownBits.map(bitKey));

    const resolveKey = (entry: { bitKey?: string; bitId?: string; material: MaterialKey }, requireKnownBit: boolean): string => {
      if (!Object.hasOwn(MATERIALS, entry.material)) {
        throw new Error(`Invalid material "${String(entry.material)}". Valid materials: ${kMaterialKeys.join(', ')}.`);
      }
      const hasKey = Boolean(entry.bitKey);
      const hasId = Boolean(entry.bitId);
      if (hasKey === hasId) {
        throw new Error('Specify exactly one of bitKey or bitId for cuttingData.');
      }
      let identity: string;
      if (entry.bitId) {
        const found = toolLibrary.bits.find(b => b.id === entry.bitId);
        if (!found) throw new Error(`Unknown stored bitId "${entry.bitId}" in cuttingData.`);
        identity = bitKey(found);
      } else {
        identity = entry.bitKey!.trim();
        if (!identity) {
          throw new Error(`Invalid bitKey "${entry.bitKey}".`);
        }
        if (requireKnownBit) {
          if (!knownBitKeys.has(identity)) {
            throw new Error(`Unknown bitKey "${identity}". Call get_app_settings to list valid bitKey values.`);
          }
        } else if (identity.endsWith(`@${entry.material}`)) {
          throw new Error(`Invalid bitKey "${entry.bitKey}": omit the "@${entry.material}" material suffix.`);
        }
      }
      return `${identity}@${entry.material}`;
    };

    for (const item of setEntries ?? []) {
      const key = resolveKey(item, true);
      if (!isPlainObject(item.values) || Object.keys(item.values).length === 0) {
        throw new Error(`cuttingData.set for ${key} must provide at least one field.`);
      }
      const validated: Partial<CuttingData> = {};
      for (const [field, val] of Object.entries(item.values)) {
        if (!kCuttingFieldSet.has(field)) {
          throw new Error(`Unknown cuttingData field "${field}".`);
        }
        const f = field as CuttingField;
        if (kZeroAllowedCuttingFields.has(f)) {
          if (!isFiniteNumber(val) || val < 0) throw new Error(`cuttingData.${f} must be a finite number >= 0.`);
          validated[f] = val;
        } else {
          validated[f] = assertPositive(val, `cuttingData.${f}`);
        }
      }
      cuttingData[key] = { ...cuttingData[key], ...validated };
      changes.push(`Updated cutting data for ${key}`);
      cuttingDataChanged = true;
    }

    for (const item of resetEntries ?? []) {
      const key = resolveKey(item, false);
      for (const field of item.fields ?? []) {
        if (!kCuttingFieldSet.has(field)) throw new Error(`Unknown cuttingData field "${field}".`);
      }
      const existing = cuttingData[key];
      if (!existing) continue;
      if (!item.fields || item.fields.length === 0) {
        delete cuttingData[key];
        changes.push(`Reset cutting data for ${key}`);
        cuttingDataChanged = true;
      } else {
        let next = { ...existing };
        const removedFields: CuttingField[] = [];
        for (const field of item.fields) {
          if (Object.hasOwn(next, field)) {
            next = without(next, field);
            removedFields.push(field);
          }
        }
        if (removedFields.length === 0) continue;
        if (Object.keys(next).length === 0) delete cuttingData[key];
        else cuttingData[key] = next;
        changes.push(`Reset cutting data fields (${removedFields.join(', ')}) for ${key}`);
        cuttingDataChanged = true;
      }
    }

    if (cuttingDataChanged) {
      envelope.json.state.cuttingData = cuttingData;
      clearMetaPath(envelope, 'state.cuttingData');
    }
  }

  // 3. Hold hardware
  if (patch.holdHardware) {
    const current = readHoldHardware(envelope);
    const next: HoldHardware = {
      clamp: { ...current.clamp },
      screw: { ...current.screw },
    };
    let changed = false;
    if (patch.holdHardware.clamp) {
      const c = patch.holdHardware.clamp;
      if (c.d !== undefined) {
        next.clamp.d = assertPositive(c.d, 'holdHardware.clamp.d', 200);
        changed = true;
      }
      if (c.w !== undefined) {
        next.clamp.w = assertPositive(c.w, 'holdHardware.clamp.w', 200);
        changed = true;
      }
      if (c.height !== undefined) {
        next.clamp.height = assertRange(c.height, 'holdHardware.clamp.height', 0, 200);
        changed = true;
      }
    }
    if (patch.holdHardware.screw) {
      const s = patch.holdHardware.screw;
      if (s.d !== undefined) {
        next.screw.d = assertPositive(s.d, 'holdHardware.screw.d', 100);
        changed = true;
      }
      if (s.height !== undefined) {
        next.screw.height = assertRange(s.height, 'holdHardware.screw.height', 0, 100);
        changed = true;
      }
    }
    if (!changed) throw new Error('holdHardware must update at least one clamp or screw field.');
    envelope.json.state.holdHardware = next;
    clearMetaPath(envelope, 'state.holdHardware');
    changes.push('Updated hold hardware sizes');
  }

  // 4. Machine bounds (superjson Box2 custom type)
  if (patch.machineBounds !== undefined) {
    clearMetaPath(envelope, 'state.machineBounds');
    if (patch.machineBounds === null) {
      envelope.json.state.machineBounds = null;
      changes.push('Cleared machine bounds');
    } else {
      const { xmin, ymin, xmax, ymax } = patch.machineBounds;
      if (!isFiniteNumber(xmin) || !isFiniteNumber(ymin) || !isFiniteNumber(xmax) || !isFiniteNumber(ymax)) {
        throw new Error('machineBounds coordinates must be finite numbers.');
      }
      if (xmax <= xmin) throw new Error('machineBounds.xmax must be greater than xmin.');
      if (ymax <= ymin) throw new Error('machineBounds.ymax must be greater than ymin.');
      envelope.json.state.machineBounds = { min: [xmin, ymin], max: [xmax, ymax] };
      setMetaValue(envelope, 'state.machineBounds', [['custom', 'Box2']]);
      changes.push(`Updated machine bounds to X ${xmin}..${xmax} mm, Y ${ymin}..${ymax} mm`);
    }
  }

  // 5. Machine controller connection
  if (patch.machine !== undefined) {
    clearMetaPath(envelope, 'state.machine');
    if (patch.machine === null) {
      envelope.json.state.machine = null;
      changes.push('Cleared machine connection');
    } else {
      const host = normalizeAndValidateMachineHost(patch.machine.host);
      const existing = readMachine(envelope);
      const next: MachineConnectionSettings = { host };
      if (patch.machine.variant === 'v4' || patch.machine.variant === 'v3-81') {
        next.variant = patch.machine.variant;
      } else if (patch.machine.variant === undefined && existing?.host === host && existing.variant) {
        next.variant = existing.variant;
      }
      envelope.json.state.machine = next;
      changes.push(`Updated machine host to ${host}`);
    }
  }

  // 6. Machine preferences
  if (patch.machinePrefs) {
    const p = patch.machinePrefs;
    const next = readMachinePrefs(envelope);
    let changed = false;
    if (p.jogStepXY !== undefined) {
      next.jogStepXY = assertPositive(p.jogStepXY, 'machinePrefs.jogStepXY', 1000);
      changed = true;
    }
    if (p.jogStepZ !== undefined) {
      next.jogStepZ = assertPositive(p.jogStepZ, 'machinePrefs.jogStepZ', 500);
      changed = true;
    }
    if (p.jogFeedXY !== undefined) {
      next.jogFeedXY = assertPositive(p.jogFeedXY, 'machinePrefs.jogFeedXY', 50000);
      changed = true;
    }
    if (p.jogFeedZ !== undefined) {
      next.jogFeedZ = assertPositive(p.jogFeedZ, 'machinePrefs.jogFeedZ', 20000);
      changed = true;
    }
    if (p.keyboardJog !== undefined) {
      next.keyboardJog = Boolean(p.keyboardJog);
      changed = true;
    }
    if (p.probePlateThickness === null) {
      next.probePlateThickness = null;
      changed = true;
    } else if (p.probePlateThickness !== undefined) {
      next.probePlateThickness = assertRange(p.probePlateThickness, 'machinePrefs.probePlateThickness', 0, 100);
      changed = true;
    }
    if (p.probeMaxTravel !== undefined) {
      next.probeMaxTravel = assertPositive(p.probeMaxTravel, 'machinePrefs.probeMaxTravel', 500);
      changed = true;
    }
    if (p.probeFeed !== undefined) {
      next.probeFeed = assertPositive(p.probeFeed, 'machinePrefs.probeFeed', 10000);
      changed = true;
    }
    if (p.spindleSwitch !== undefined) {
      if (p.spindleSwitch !== 'hand' && p.spindleSwitch !== 'controller') {
        throw new Error('machinePrefs.spindleSwitch must be "hand" or "controller".');
      }
      next.spindleSwitch = p.spindleSwitch;
      changed = true;
    }
    if (!changed) throw new Error('machinePrefs must update at least one preference.');
    envelope.json.state.machinePrefs = next;
    clearMetaPath(envelope, 'state.machinePrefs');
    changes.push('Updated machine preferences');
  }

  // 7. Macros
  if (patch.macros) {
    const { add, update, remove, replace } = patch.macros;
    if (replace !== undefined && (add?.length || update?.length || remove?.length)) {
      throw new Error('macros.replace cannot be combined with add, update, or remove.');
    }
    if (replace === undefined && !add?.length && !update?.length && !remove?.length) {
      throw new Error('macros must specify replace or at least one add, update, or remove entry.');
    }
    const validateMacro = (m: { name: string; kind: MacroKind; content: string }) => {
      const name = m.name.trim();
      const content = m.content.trim();
      if (!name || name.length > 100) throw new Error('macro.name must be 1–100 characters.');
      if (!content || content.length > 10000) throw new Error('macro.content must be 1–10000 characters.');
      if (m.kind !== 'gcode' && m.kind !== 'sd' && m.kind !== 'localfs') {
        throw new Error('macro.kind must be "gcode", "sd", or "localfs".');
      }
      return { name, kind: m.kind, content };
    };

    let macros = readMacros(envelope);
    if (replace !== undefined) {
      const seenIds = new Set<string>();
      macros = replace.map(item => {
        const clean = validateMacro(item);
        const id = item.id?.trim() || crypto.randomUUID();
        if (seenIds.has(id)) throw new Error(`Duplicate macro id "${id}".`);
        seenIds.add(id);
        return { id, ...clean };
      });
      changes.push(`Replaced macros (${macros.length})`);
    } else {
      for (const item of add ?? []) {
        const clean = validateMacro(item);
        macros.push({ id: crypto.randomUUID(), ...clean });
        changes.push(`Added macro "${clean.name}"`);
      }
      for (const item of update ?? []) {
        const idx = macros.findIndex(m => m.id === item.id);
        if (idx < 0) throw new Error(`Unknown macro id "${item.id}".`);
        if (item.name === undefined && item.kind === undefined && item.content === undefined) {
          throw new Error(`macros.update for "${item.id}" must provide name, kind, or content.`);
        }
        const prev = macros[idx]!;
        const clean = validateMacro({
          name: item.name ?? prev.name,
          kind: item.kind ?? prev.kind,
          content: item.content ?? prev.content,
        });
        macros[idx] = { id: prev.id, ...clean };
        changes.push(`Updated macro "${clean.name}"`);
      }
      for (const id of remove ?? []) {
        const idx = macros.findIndex(m => m.id === id);
        if (idx < 0) throw new Error(`Unknown macro id "${id}".`);
        const [removed] = macros.splice(idx, 1);
        changes.push(`Removed macro "${removed!.name}"`);
      }
    }
    envelope.json.state.macros = macros;
    clearMetaPath(envelope, 'state.macros');
  }

  // 8. Visualizer & depth settings
  if (patch.toolDiameter !== undefined) {
    envelope.json.state.toolDiameter = assertPositive(patch.toolDiameter, 'toolDiameter', 50);
    clearMetaPath(envelope, 'state.toolDiameter');
    changes.push(`Set visualizer tool diameter to ${envelope.json.state.toolDiameter} mm`);
  }

  if (patch.toolpathOpacity !== undefined) {
    envelope.json.state.toolpathOpacity = assertRange(patch.toolpathOpacity, 'toolpathOpacity', 0, 1);
    clearMetaPath(envelope, 'state.toolpathOpacity');
    changes.push(`Set toolpath opacity to ${envelope.json.state.toolpathOpacity}`);
  }

  if (patch.depthBlendEnabled !== undefined) {
    envelope.json.state.depthBlendEnabled = Boolean(patch.depthBlendEnabled);
    clearMetaPath(envelope, 'state.depthBlendEnabled');
    changes.push(`${envelope.json.state.depthBlendEnabled ? 'Enabled' : 'Disabled'} depth blend`);
  }

  if (patch.depthSettings) {
    const d = patch.depthSettings;
    const next = readDepthSettings(envelope);
    let changed = false;
    if (d.frameRateLimit !== undefined) {
      next.frameRateLimit = assertRange(d.frameRateLimit, 'depthSettings.frameRateLimit', 0.01, 60);
      changed = true;
    }
    if (d.bgMargin !== undefined) {
      next.bgMargin = assertRange(d.bgMargin, 'depthSettings.bgMargin', 0, 75);
      changed = true;
    }
    if (d.renderMargin !== undefined) {
      next.renderMargin = assertRange(d.renderMargin, 'depthSettings.renderMargin', 0, 75);
      changed = true;
    }
    if (d.minMaskVal !== undefined) {
      next.minMaskVal = assertRange(d.minMaskVal, 'depthSettings.minMaskVal', 0, 0.5);
      changed = true;
    }
    if (d.thresholdOffset !== undefined) {
      next.thresholdOffset = assertRange(d.thresholdOffset, 'depthSettings.thresholdOffset', 0, 1);
      changed = true;
    }
    if (!changed) throw new Error('depthSettings must update at least one field.');
    envelope.json.state.depthSettings = next;
    clearMetaPath(envelope, 'state.depthSettings');
    changes.push('Updated depth settings');
  }

  // 9. Safe camera metadata updates (never touches calibration/extrinsics matrices)
  if (patch.camera) {
    const rawSources = readStateField(envelope, 'camSources');
    const sources = isPlainObject(rawSources) ? rawSources : {};
    let cameraChanged = false;
    if (patch.camera.activeCamId !== undefined) {
      if (
        patch.camera.activeCamId !== null &&
        (!Object.hasOwn(sources, patch.camera.activeCamId) || !isPlainObject(sources[patch.camera.activeCamId]))
      ) {
        throw new Error(`Unknown camera id "${patch.camera.activeCamId}".`);
      }
      envelope.json.state.activeCamId = patch.camera.activeCamId;
      clearMetaPath(envelope, 'state.activeCamId');
      changes.push(patch.camera.activeCamId ? `Selected active camera "${patch.camera.activeCamId}"` : 'Cleared active camera');
      cameraChanged = true;
    }
    if (patch.camera.update) {
      const { id, name, arucoTagSize } = patch.camera.update;
      if (!Object.hasOwn(sources, id)) throw new Error(`Unknown camera id "${id}".`);
      const target = sources[id];
      if (!isPlainObject(target)) throw new Error(`Unknown camera id "${id}".`);
      if (name === undefined && arucoTagSize === undefined) {
        throw new Error('camera.update must provide name or arucoTagSize.');
      }
      const escaped = escapeSuperjsonSegment(id);
      if (name !== undefined) {
        const trimmed = name.trim();
        if (!trimmed || trimmed.length > 100) throw new Error('camera.update.name must be 1–100 characters.');
        target.name = trimmed;
        clearMetaPath(envelope, `state.camSources.${escaped}.name`);
      }
      if (arucoTagSize !== undefined) {
        target.arucoTagSize = assertPositive(arucoTagSize, 'camera.update.arucoTagSize', 500);
        clearMetaPath(envelope, `state.camSources.${escaped}.arucoTagSize`);
      }
      envelope.json.state.camSources = sources;
      changes.push(`Updated camera "${id}"`);
      cameraChanged = true;
    }
    if (!cameraChanged) throw new Error('camera must provide activeCamId or update.');
  }

  const serializedBytes = kTextEncoder.encode(JSON.stringify(envelope)).byteLength;
  if (serializedBytes > MAX_SETTINGS_BYTES) {
    throw new Error('Settings payload exceeds the maximum allowed size.');
  }

  return { envelope, changes, addedBits };
}

export async function readUserAppSettings(db: D1Database, userId: string): Promise<AppSettingsView> {
  const row = await db
    .prepare('SELECT settings, updated_at FROM users WHERE id = ?')
    .bind(userId)
    .first<{ settings: string; updated_at: string }>();
  const envelope = parseStoredEnvelope(row?.settings ?? null);
  return buildAppSettingsView(envelope, {
    hasSavedSettings: Boolean(row),
    updatedAt: row?.updated_at ?? null,
  });
}

export async function updateUserAppSettings(
  db: D1Database,
  userId: string,
  patch: AppSettingsPatch
): Promise<{
  updatedAt: string | null;
  changes: string[];
  addedBits: Array<StoredBit & { bitKey: string }>;
  settings: AppSettingsView;
}> {
  for (let attempt = 0; attempt < kMaxWriteRetries; attempt++) {
    const existing = await db
      .prepare('SELECT settings, updated_at FROM users WHERE id = ?')
      .bind(userId)
      .first<{ settings: string; updated_at: string }>();

    const currentEnvelope = parseStoredEnvelope(existing?.settings ?? null);
    const applied = applyAppSettingsPatch(currentEnvelope, patch);
    if (applied.changes.length === 0) {
      const updatedAt = existing?.updated_at ?? null;
      return {
        updatedAt,
        changes: [],
        addedBits: [],
        settings: buildAppSettingsView(currentEnvelope, { hasSavedSettings: Boolean(existing), updatedAt }),
      };
    }
    const serialized = JSON.stringify(applied.envelope);

    const nowMs = Date.now();
    const prevMs = existing ? Date.parse(existing.updated_at) : NaN;
    // Monotonic updated_at matches apps/camNC/worker/index.ts so conditional WHERE catches concurrent writes.
    const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
    const updatedAt = new Date(nextMs).toISOString();

    if (existing) {
      const result = await db
        .prepare('UPDATE users SET settings = ?, updated_at = ? WHERE id = ? AND updated_at = ? RETURNING id')
        .bind(serialized, updatedAt, userId, existing.updated_at)
        .first<{ id: string }>();
      if (result) {
        return {
          updatedAt,
          changes: applied.changes,
          addedBits: applied.addedBits,
          settings: buildAppSettingsView(applied.envelope, { hasSavedSettings: true, updatedAt }),
        };
      }
    } else {
      const result = await db
        .prepare('INSERT INTO users (id, settings, name, email, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id')
        .bind(userId, serialized, '', '', updatedAt)
        .first<{ id: string }>();
      if (result) {
        return {
          updatedAt,
          changes: applied.changes,
          addedBits: applied.addedBits,
          settings: buildAppSettingsView(applied.envelope, { hasSavedSettings: true, updatedAt }),
        };
      }
    }
  }
  throw new Error('Settings were updated concurrently. Please retry.');
}
