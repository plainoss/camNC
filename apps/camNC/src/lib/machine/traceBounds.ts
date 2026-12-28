import { isManufacturingLocked } from '@/cam/machine/camMachine';
import { checkToolpathBedFit, getPlacedToolpathBounds, hasFiniteXYBounds, kTravelTol, type XYBounds } from '@/visualize/toolpathTravel';
import { effect, signal } from '@preact/signals-react';
import type { MachineStatus, MachineTravel, Position } from '@wbcnc/fluidnc';

export const kTraceBoundsFeedMmMin = 2400;
const kMaxRateQueryTimeoutMs = 2000;
const kJogGraceTimeoutMs = 350;
const kJogArrivalTolMm = 1.0;
const kUnhomedLiftMm = 10;
const kLineTolMm = 1e-3;

export interface TracePoint {
  x: number;
  y: number;
}

export interface TraceBoundsState {
  active: boolean;
  step: number;
  total: number;
  corners: TracePoint[] | null;
}

const kInitialTraceBoundsState: TraceBoundsState = {
  active: false,
  step: 0,
  total: 0,
  corners: null,
};

export const traceBoundsState = signal<TraceBoundsState>({ ...kInitialTraceBoundsState });

export function resetTraceBoundsState() {
  traceBoundsState.value = { ...kInitialTraceBoundsState };
}

let activeTraceController: AbortController | null = null;

export function stopTraceJobBounds() {
  if (activeTraceController) {
    activeTraceController.abort();
  } else {
    resetTraceBoundsState();
  }
}

export function computeTraceBoundsCorners(
  localBounds: XYBounds | null | undefined,
  offset: { x: number; y: number } | null | undefined
): TracePoint[] | null {
  if (!hasFiniteXYBounds(localBounds)) return null;
  if (!offset || !Number.isFinite(offset.x) || !Number.isFinite(offset.y)) return null;

  const { minX, maxX, minY, maxY } = getPlacedToolpathBounds(localBounds, offset);
  const width = maxX - minX;
  const height = maxY - minY;

  if (width > kLineTolMm && height > kLineTolMm) {
    return [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: maxY },
      { x: minX, y: minY },
    ];
  }
  if (width > kLineTolMm || height > kLineTolMm) {
    return [
      { x: minX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: minY },
    ];
  }
  return [{ x: minX, y: minY }];
}

export interface ValidateTraceBoundsInput {
  localBounds: XYBounds | null | undefined;
  offset: { x: number; y: number } | null | undefined;
  machineBounds?: XYBounds | null;
  travel?: MachineTravel | null;
  isConnected: boolean;
  machineState: string | null | undefined;
  isLocked?: boolean;
  hasActiveJob?: boolean;
}

export type ValidateTraceBoundsResult = { ok: true; corners: TracePoint[] } | { ok: false; blocking: true; reason: string };

export function validateTraceBounds(input: ValidateTraceBoundsInput): ValidateTraceBoundsResult {
  if (input.isLocked) {
    return { ok: false, blocking: true, reason: 'Locked while a machine job is active or pending review.' };
  }
  if (!input.isConnected) {
    return { ok: false, blocking: true, reason: 'Connect to the machine first.' };
  }
  if (input.machineState !== 'Idle' || input.hasActiveJob) {
    return { ok: false, blocking: true, reason: 'Wait until the machine is Idle before tracing bounds.' };
  }
  const corners = computeTraceBoundsCorners(input.localBounds, input.offset);
  if (!corners) {
    return { ok: false, blocking: true, reason: 'No finite toolpath bounds to trace.' };
  }
  if (input.machineBounds) {
    const fit = checkToolpathBedFit(input.localBounds, input.offset, input.machineBounds);
    if (!fit?.inBounds) {
      return { ok: false, blocking: true, reason: 'Toolpath extends outside machine bed.' };
    }
  }
  if (input.travel) {
    for (const c of corners) {
      if (input.travel.x && (c.x < input.travel.x.min - kTravelTol || c.x > input.travel.x.max + kTravelTol)) {
        return { ok: false, blocking: true, reason: 'Trace path leaves machine travel limits.' };
      }
      if (input.travel.y && (c.y < input.travel.y.min - kTravelTol || c.y > input.travel.y.max + kTravelTol)) {
        return { ok: false, blocking: true, reason: 'Trace path leaves machine travel limits.' };
      }
    }
  }
  return { ok: true, corners };
}

export interface TraceBoundsApi {
  readonly isConnected: { readonly value: boolean };
  readonly state: { readonly value: string | null };
  readonly status: { readonly value: MachineStatus | null };
  readonly machinePos: { readonly value: Position | undefined };
  readonly travel: { readonly value: MachineTravel | null };
  readonly homed: { readonly value: boolean };
  readonly alarm?: { readonly value: { code: number; message: string } | null };
  readonly jobProgress: { readonly value: unknown | null };
  readonly jobStartedAt: { readonly value: number | null };
  ensureTravel?: () => void | Promise<unknown>;
  send: (line: string, timeoutMs?: number) => Promise<string[]>;
  jogToMachineCoordinates: (x: number, y: number, feed?: number) => Promise<string[]>;
  jogCancel: () => void;
}

export interface TraceJobBoundsOptions {
  localBounds: XYBounds | null | undefined;
  offset: { x: number; y: number } | null | undefined;
  machineBounds?: XYBounds | null;
  signal?: AbortSignal;
  feedMmMin?: number;
  isLocked?: boolean;
}

const maxRateXYCache = new WeakMap<object, Promise<number>>();

function makeAbortError(): DOMException {
  return new DOMException('Trace bounds cancelled', 'AbortError');
}

function safeJogCancel(api: TraceBoundsApi) {
  try {
    api.jogCancel();
  } catch {
    // Ignore if already disconnected while cancelling.
  }
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(makeAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(makeAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      val => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function parseConfigNumber(lines: string[] | undefined, path: string): number | null {
  if (!Array.isArray(lines)) return null;
  const prefix = `$/${path}=`.toLowerCase();
  const match = lines.find(l => l.toLowerCase().startsWith(prefix));
  if (!match) return null;
  const value = Number(match.slice(prefix.length).trim());
  return Number.isFinite(value) && value > 0 ? value : null;
}

async function sendWithTimeout(api: TraceBoundsApi, line: string, timeoutMs: number): Promise<string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      api.send(line, timeoutMs),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${line}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function queryMaxRateXY(api: TraceBoundsApi): Promise<number | null> {
  const rates: number[] = [];
  for (const axis of ['x', 'y'] as const) {
    const path = `axes/${axis}/max_rate_mm_per_min`;
    try {
      const lines = await sendWithTimeout(api, `$/${path}`, kMaxRateQueryTimeoutMs);
      const parsed = parseConfigNumber(lines, path);
      if (parsed !== null) rates.push(parsed);
    } catch {
      if (!api.isConnected.value) return null;
    }
  }
  return rates.length > 0 ? Math.min(...rates) : null;
}

async function resolveTraceFeed(api: TraceBoundsApi, requestedFeedMmMin: number | undefined, signal: AbortSignal): Promise<number> {
  if (requestedFeedMmMin !== undefined && Number.isFinite(requestedFeedMmMin) && requestedFeedMmMin > 0) {
    return requestedFeedMmMin;
  }
  let pending = maxRateXYCache.get(api);
  if (!pending) {
    pending = queryMaxRateXY(api).then(rate => {
      if (rate === null && !api.isConnected.value) {
        maxRateXYCache.delete(api);
      }
      return rate ?? kTraceBoundsFeedMmMin;
    });
    maxRateXYCache.set(api, pending);
  }
  const maxRateXY = await raceAbort(pending, signal);
  return Math.min(kTraceBoundsFeedMmMin, maxRateXY);
}

async function liftZClearance(api: TraceBoundsApi, signal: AbortSignal): Promise<void> {
  const zTravel = api.travel.value?.z ?? null;
  const machinePos = api.machinePos.value ?? api.status.value?.mpos;
  const currentZ = machinePos?.z;

  if (api.homed.value && zTravel && currentZ !== undefined) {
    const safeZ = zTravel.max - 1;
    if (currentZ < safeZ) {
      await raceAbort(api.send(`G53 G0 Z${safeZ.toFixed(3)}`), signal);
    }
    return;
  }

  const room = zTravel && currentZ !== undefined ? zTravel.max - currentZ : kUnhomedLiftMm;
  const lift = Math.min(kUnhomedLiftMm, room);
  if (lift <= 0) return;
  try {
    await raceAbort(api.send(`G91 G0 Z${lift.toFixed(3)}`), signal);
  } finally {
    // Always restore absolute mode even if the lift fails or is aborted mid-move.
    await api.send('G90').catch(() => {});
  }
}

function readMachineState(api: TraceBoundsApi): string | null {
  return api.state.value ?? api.status.value?.state ?? null;
}

function readMachinePos(api: TraceBoundsApi): Position | undefined {
  return api.machinePos.value ?? api.status.value?.mpos;
}

function atTargetXY(pos: Position | undefined, target: TracePoint): boolean {
  return !!pos && Math.hypot(pos.x - target.x, pos.y - target.y) <= kJogArrivalTolMm;
}

function waitForJogCompletion(api: TraceBoundsApi, target: TracePoint, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    safeJogCancel(api);
    return Promise.reject(makeAbortError());
  }
  if (!api.isConnected.value) {
    return Promise.reject(new Error('Machine disconnected while tracing bounds.'));
  }
  const initialState = readMachineState(api);
  if (initialState === 'Alarm' || !!api.alarm?.value) {
    return Promise.reject(new Error('Machine entered Alarm state while tracing bounds.'));
  }
  if (atTargetXY(readMachinePos(api), target) && initialState !== 'Jog') {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    let done = false;
    let sawJog = initialState === 'Jog';
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const stopRef: { fn?: () => void } = {};

    const cleanup = () => {
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      signal.removeEventListener('abort', onAbort);
      stopRef.fn?.();
    };

    const succeed = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    };

    const fail = (err: Error) => {
      if (done) return;
      done = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      safeJogCancel(api);
      fail(makeAbortError());
    };

    signal.addEventListener('abort', onAbort, { once: true });

    const armGraceTimer = () => {
      if (graceTimer !== undefined) return;
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        if (done) return;
        if (signal.aborted) {
          safeJogCancel(api);
          fail(makeAbortError());
          return;
        }
        if (!api.isConnected.value) {
          fail(new Error('Machine disconnected while tracing bounds.'));
          return;
        }
        const lateState = readMachineState(api);
        if (lateState === 'Alarm' || !!api.alarm?.value) {
          fail(new Error('Machine entered Alarm state while tracing bounds.'));
          return;
        }
        if (!sawJog && lateState !== 'Jog') {
          succeed();
        }
      }, kJogGraceTimeoutMs);
    };

    stopRef.fn = effect(() => {
      if (done) return;
      if (signal.aborted) {
        safeJogCancel(api);
        fail(makeAbortError());
        return;
      }
      if (!api.isConnected.value) {
        fail(new Error('Machine disconnected while tracing bounds.'));
        return;
      }
      const curState = readMachineState(api);
      if (curState === 'Alarm' || !!api.alarm?.value) {
        fail(new Error('Machine entered Alarm state while tracing bounds.'));
        return;
      }
      if (curState === 'Jog') {
        sawJog = true;
        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }
      }
      const curPos = readMachinePos(api);
      if ((sawJog && curState === 'Idle') || (atTargetXY(curPos, target) && curState !== 'Jog')) {
        succeed();
        return;
      }
      if (!sawJog && (curState === 'Idle' || curState === null)) {
        armGraceTimer();
      }
    });
    if (done) stopRef.fn();
  });
}

function waitForTravelSignals(api: TraceBoundsApi, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(makeAbortError());
  if (api.travel.value !== null) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const stopRef: { fn?: () => void } = {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal.removeEventListener('abort', onAbort);
      stopRef.fn?.();
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(makeAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      resolve();
    }, 500);
    stopRef.fn = effect(() => {
      if (!done && api.travel.value !== null) {
        done = true;
        cleanup();
        resolve();
      }
    });
    if (done) stopRef.fn();
  });
}

export async function traceJobBounds(api: TraceBoundsApi, options: TraceJobBoundsOptions): Promise<void> {
  if (options.signal?.aborted) {
    throw makeAbortError();
  }
  if (activeTraceController) {
    throw new Error('Trace bounds is already running.');
  }

  const checkAt = () =>
    validateTraceBounds({
      localBounds: options.localBounds,
      offset: options.offset,
      machineBounds: options.machineBounds,
      travel: api.travel.value,
      isConnected: api.isConnected.value,
      machineState: readMachineState(api),
      isLocked: options.isLocked ?? isManufacturingLocked(),
      hasActiveJob: api.jobProgress.value !== null || api.jobStartedAt.value !== null,
    });

  // Validate before sending any query (including ensureTravel) so refused calls emit zero commands.
  const preCheck = checkAt();
  if (!preCheck.ok) {
    throw new Error(preCheck.reason);
  }

  const controller = new AbortController();
  activeTraceController = controller;

  const onExternalAbort = () => controller.abort();
  const onControllerAbort = () => safeJogCancel(api);
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  controller.signal.addEventListener('abort', onControllerAbort, { once: true });

  try {
    traceBoundsState.value = {
      active: true,
      step: 0,
      total: preCheck.corners.length,
      corners: preCheck.corners,
    };

    if (api.isConnected.value && readMachineState(api) === 'Idle' && api.ensureTravel) {
      const maybePromise = api.ensureTravel();
      if (maybePromise && typeof (maybePromise as PromiseLike<unknown>).then === 'function') {
        await raceAbort(Promise.resolve(maybePromise), controller.signal);
      } else if (api.homed.value && !api.travel.value) {
        await waitForTravelSignals(api, controller.signal);
      }
      if (controller.signal.aborted) throw makeAbortError();
    }

    const initial = checkAt();
    if (!initial.ok) {
      throw new Error(initial.reason);
    }
    const corners = initial.corners;
    traceBoundsState.value = { active: true, step: 0, total: corners.length, corners };

    const feed = await resolveTraceFeed(api, options.feedMmMin, controller.signal);
    if (controller.signal.aborted) throw makeAbortError();

    await liftZClearance(api, controller.signal);
    if (controller.signal.aborted) throw makeAbortError();

    for (let i = 0; i < corners.length; i++) {
      if (controller.signal.aborted) throw makeAbortError();
      const stepCheck = checkAt();
      if (!stepCheck.ok) {
        throw new Error(stepCheck.reason);
      }
      const corner = corners[i]!;
      traceBoundsState.value = { active: true, step: i + 1, total: corners.length, corners };
      await raceAbort(api.jogToMachineCoordinates(corner.x, corner.y, feed), controller.signal);
      if (controller.signal.aborted) throw makeAbortError();
      await waitForJogCompletion(api, corner, controller.signal);
    }
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort);
    controller.signal.removeEventListener('abort', onControllerAbort);
    if (activeTraceController === controller) {
      activeTraceController = null;
      resetTraceBoundsState();
    }
  }
}
