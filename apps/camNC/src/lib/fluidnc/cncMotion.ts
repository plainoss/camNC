import type { FluidncProtocol, ProbeResult } from '@wbcnc/fluidnc';
import { kIntoTravel, OutsideTravel } from '../machine/workflow';
import { computeSafeProbeLift } from './cncLocks';
import { buildOverrideBytes } from './cncOverrides';
import { workOffsetCommand } from './work-offset';

export { buildOverrideBytes, computeSafeProbeLift, workOffsetCommand };

export const kFallbackJogFeed = 3000;
export const kLiftUnhomed = 10;
export const kIntoTravelFeed = 600;
/** Step-rounding margin outside soft limits right after homing that camNC automatically jogs back inside. */
export const kHomingSlip = 0.1;

export function validateMachineJogCoordinates(x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new RangeError('Jog coordinates must be finite numbers.');
}

export function validatePositiveFeed(feed: number, message = 'Jog feed must be a positive number'): void {
  if (!Number.isFinite(feed) || feed <= 0) throw new RangeError(message);
}

export function buildMachineJogCommand(x: number, y: number, feed: number): string {
  validateMachineJogCoordinates(x, y);
  validatePositiveFeed(feed);
  return `$J=G53 G21 X${x.toFixed(3)} Y${y.toFixed(3)} F${feed}`;
}

export function buildRelativeJogCommand(delta: { x?: number; y?: number; z?: number }, feed: number): string | null {
  validatePositiveFeed(feed);
  for (const axis of ['x', 'y', 'z'] as const) {
    const value = delta[axis];
    if (value !== undefined && !Number.isFinite(value)) throw new RangeError(`Jog ${axis.toUpperCase()} distance must be a finite number.`);
  }
  const words = (['x', 'y', 'z'] as const)
    .filter(axis => delta[axis])
    .map(axis => `${axis.toUpperCase()}${delta[axis]!.toFixed(3)}`)
    .join(' ');
  return words ? `$J=G91 G21 ${words} F${feed}` : null;
}

export function buildJogIntoTravelCommand(outside: OutsideTravel[], feed = kIntoTravelFeed): string | null {
  const delta: { x?: number; y?: number; z?: number } = {};
  for (const o of outside) delta[o.axis] = o.jog;
  return buildRelativeJogCommand(delta, feed);
}

export function shouldAutoPullIntoTravel(outside: OutsideTravel[]): OutsideTravel[] {
  const soft = outside.filter(o => o.softLimits);
  return !soft.length || soft.some(o => Math.abs(o.jog) > kHomingSlip + kIntoTravel + 1e-6) ? [] : soft;
}

export function computeLiftClearCommand(
  zTravel: { max: number } | null | undefined,
  mposZ: number | undefined,
  homed: boolean
): { command: string | null; usesRelativeMode: boolean } {
  if (homed && zTravel && mposZ !== undefined) {
    const safe = zTravel.max - 1;
    return mposZ < safe ? { command: `G53 G0 Z${safe}`, usesRelativeMode: false } : { command: null, usesRelativeMode: false };
  }
  if (zTravel && mposZ !== undefined && zTravel.max - mposZ <= 0.05) return { command: null, usesRelativeMode: false };
  const lift = Math.min(kLiftUnhomed, zTravel && mposZ !== undefined ? zTravel.max - mposZ : kLiftUnhomed);
  return lift <= 0 ? { command: null, usesRelativeMode: false } : { command: `G91 G0 Z${lift.toFixed(3)}`, usesRelativeMode: true };
}

export function validateProbeZParams(p: { plateThickness: number; maxTravel: number; feed: number }): void {
  if (!Number.isFinite(p.plateThickness) || p.plateThickness < 0) {
    throw new RangeError('Touch plate thickness must be a non-negative finite number.');
  }
  if (!Number.isFinite(p.maxTravel) || p.maxTravel <= 0) throw new RangeError('Probe max travel must be a positive finite number.');
  if (!Number.isFinite(p.feed) || p.feed <= 0) throw new RangeError('Probe feed must be a positive finite number.');
}

export async function withAbsoluteModeRecovery(
  api: FluidncProtocol,
  isCurrent: () => boolean,
  setPendingG90: (pending: boolean) => void,
  fn: () => Promise<void>
): Promise<void> {
  setPendingG90(true);
  try {
    await fn();
  } finally {
    try {
      await api.send('G90');
      if (isCurrent()) setPendingG90(false);
    } catch {
      // Kept true on alarm/error:8 so unlock()/home() restores G90 once cleared.
    }
  }
}

export async function runGoToXYZero(
  api: FluidncProtocol,
  zTravel: { max: number } | null | undefined,
  mposZ: number | undefined,
  homed: boolean,
  isCurrent: () => boolean,
  setPendingG90: (p: boolean) => void
): Promise<string[]> {
  const { command, usesRelativeMode } = computeLiftClearCommand(zTravel, mposZ, homed);
  if (command) {
    if (!usesRelativeMode) await api.send(command);
    else await withAbsoluteModeRecovery(api, isCurrent, setPendingG90, () => api.send(command).then(() => {}));
  }
  return api.send('G90 G0 X0 Y0');
}

export async function runProbeZSequence(
  api: FluidncProtocol,
  opts: {
    plateThickness: number;
    maxTravel: number;
    feed: number;
    zTravel: { max: number } | null | undefined;
    getMposZ: () => number | undefined;
    isCurrent: () => boolean;
    onZeroed: () => void;
    setPendingG90: (pending: boolean) => void;
  }
): Promise<void> {
  let probedZ: number | undefined;
  const onProbe = (probe: ProbeResult) => {
    if (probe.success) probedZ = probe.position.z;
  };
  api.on('probe', onProbe);
  try {
    await withAbsoluteModeRecovery(api, opts.isCurrent, opts.setPendingG90, async () => {
      await api.send('G21 G91 G94');
      if (!opts.isCurrent()) return;
      await api.send(`G38.2 Z-${Math.abs(opts.maxTravel)} F${opts.feed}`, { timeoutMs: 0 });
      if (!opts.isCurrent()) return;
      await api.send(`G10 L20 P0 Z${opts.plateThickness}`);
      if (!opts.isCurrent()) return;
      opts.onZeroed();
      const mposZ = probedZ !== undefined && Number.isFinite(probedZ) ? probedZ : opts.getMposZ();
      const retract = computeSafeProbeLift(mposZ, opts.zTravel);
      if (retract.warning) console.warn(retract.warning);
      if (retract.command) await api.send(retract.command);
    });
  } finally {
    api.off('probe', onProbe);
  }
}
