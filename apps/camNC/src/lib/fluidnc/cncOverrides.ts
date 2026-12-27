import { Realtime } from '@wbcnc/fluidnc';

export type OverrideKind = 'feed' | 'spindle' | 'rapid';

export interface OverrideBytes {
  reset: number;
  p10: number;
  m10: number;
  p1: number;
  m1: number;
}

const kFeedOverrideBytes: OverrideBytes = {
  reset: Realtime.feedOvrReset,
  p10: Realtime.feedOvrPlus10,
  m10: Realtime.feedOvrMinus10,
  p1: Realtime.feedOvrPlus1,
  m1: Realtime.feedOvrMinus1,
};

const kSpindleOverrideBytes: OverrideBytes = {
  reset: Realtime.spindleOvrReset,
  p10: Realtime.spindleOvrPlus10,
  m10: Realtime.spindleOvrMinus10,
  p1: Realtime.spindleOvrPlus1,
  m1: Realtime.spindleOvrMinus1,
};

/** Realtime bytes that move an override from 100 % (after reset) to `target`, in steps of 10 and 1. */
export function overrideSteps(target: number, bytes: OverrideBytes): number[] {
  if (!Number.isFinite(target)) {
    throw new RangeError('Override percentage must be a finite number.');
  }
  // FluidNC clamps feed to 10–200 % and spindle to 10–200 %.
  const clamped = Math.round(Math.min(200, Math.max(10, target)));
  const out = [bytes.reset];
  let delta = clamped - 100;
  while (Math.abs(delta) >= 10) {
    out.push(delta > 0 ? bytes.p10 : bytes.m10);
    delta += delta > 0 ? -10 : 10;
  }
  while (delta !== 0) {
    out.push(delta > 0 ? bytes.p1 : bytes.m1);
    delta += delta > 0 ? -1 : 1;
  }
  return out;
}

/** Realtime byte sequence to apply `target` percent for `kind` (`[]` if `target` is non-finite). */
export function buildOverrideBytes(kind: OverrideKind, target: number): number[] {
  if (!Number.isFinite(target)) return [];
  if (kind === 'rapid') {
    return [target >= 100 ? Realtime.rapidOvr100 : target >= 50 ? Realtime.rapidOvr50 : Realtime.rapidOvr25];
  }
  return overrideSteps(target, kind === 'feed' ? kFeedOverrideBytes : kSpindleOverrideBytes);
}
