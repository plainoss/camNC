import { useCamMachine } from '@/cam/machine/camMachine';
import { CncApi } from '@/lib/fluidnc/cnc-api';
import { Realtime } from '@wbcnc/fluidnc';
import { FakeFluidnc } from '@wbcnc/fluidnc/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeTraceBoundsCorners,
  kTraceBoundsFeedMmMin,
  resetTraceBoundsState,
  stopTraceJobBounds,
  traceBoundsState,
  traceJobBounds,
  validateTraceBounds,
} from './traceBounds';

const until = async (predicate: () => boolean, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

const apis: CncApi[] = [];

afterEach(() => {
  apis.splice(0).forEach(api => api.disconnect());
  resetTraceBoundsState();
  if (useCamMachine.getState().preparingRun) {
    useCamMachine.setState({ preparingRun: false });
  }
});

async function connected(fake: FakeFluidnc) {
  const api = new CncApi(fake.WebSocket);
  apis.push(api);
  api.connect(fake.host);
  await until(() => api.connection.value === 'connected');
  fake.pushStatus();
  await until(() => api.status.value !== null);
  return api;
}

const kLocalBounds = { min: { x: 0, y: 0 }, max: { x: 60, y: 40 } };
const kOffset = { x: 20, y: 30 };
const kMachineBounds = { min: { x: 0, y: 0 }, max: { x: 500, y: 500 } };

describe('computeTraceBoundsCorners', () => {
  it('computes a 5-corner closed loop for non-degenerate placed bounds', () => {
    expect(computeTraceBoundsCorners(kLocalBounds, kOffset)).toEqual([
      { x: 20, y: 30 },
      { x: 80, y: 30 },
      { x: 80, y: 70 },
      { x: 20, y: 70 },
      { x: 20, y: 30 },
    ]);
  });

  it('computes 3-point out-and-back for degenerate horizontal or vertical lines', () => {
    expect(computeTraceBoundsCorners({ min: { x: 0, y: 5 }, max: { x: 50, y: 5 } }, { x: 10, y: 0 })).toEqual([
      { x: 10, y: 5 },
      { x: 60, y: 5 },
      { x: 10, y: 5 },
    ]);
    expect(computeTraceBoundsCorners({ min: { x: 5, y: 0 }, max: { x: 5, y: 25 } }, { x: 0, y: 10 })).toEqual([
      { x: 5, y: 10 },
      { x: 5, y: 35 },
      { x: 5, y: 10 },
    ]);
  });

  it('computes single point for zero-size bounds and null for invalid/empty bounds', () => {
    expect(computeTraceBoundsCorners({ min: { x: 10, y: 20 }, max: { x: 10, y: 20 } }, { x: 5, y: -5 })).toEqual([{ x: 15, y: 15 }]);
    expect(computeTraceBoundsCorners(null, kOffset)).toBeNull();
    expect(computeTraceBoundsCorners({ min: { x: Infinity, y: 0 }, max: { x: 10, y: 10 } }, kOffset)).toBeNull();
    expect(computeTraceBoundsCorners(kLocalBounds, { x: Number.NaN, y: 0 })).toBeNull();
  });
});

describe('validateTraceBounds', () => {
  const base = {
    localBounds: kLocalBounds,
    offset: kOffset,
    machineBounds: kMachineBounds,
    travel: {
      x: { min: 0, max: 500, softLimits: true },
      y: { min: 0, max: 500, softLimits: true },
      z: { min: -100, max: 5, softLimits: true },
    },
    isConnected: true,
    machineState: 'Idle',
    isLocked: false,
    hasActiveJob: false,
  };

  it('passes when connected, idle, unlocked, and within bed and travel limits', () => {
    const res = validateTraceBounds(base);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.corners).toHaveLength(5);
  });

  it('refuses locked, disconnected, busy, invalid bounds, out-of-bed, and out-of-travel', () => {
    expect(validateTraceBounds({ ...base, isLocked: true })).toEqual({
      ok: false,
      blocking: true,
      reason: 'Locked while a machine job is active or pending review.',
    });
    expect(validateTraceBounds({ ...base, isConnected: false })).toEqual({
      ok: false,
      blocking: true,
      reason: 'Connect to the machine first.',
    });
    expect(validateTraceBounds({ ...base, machineState: 'Run' })).toEqual({
      ok: false,
      blocking: true,
      reason: 'Wait until the machine is Idle before tracing bounds.',
    });
    expect(validateTraceBounds({ ...base, hasActiveJob: true })).toEqual({
      ok: false,
      blocking: true,
      reason: 'Wait until the machine is Idle before tracing bounds.',
    });
    expect(validateTraceBounds({ ...base, localBounds: null })).toEqual({
      ok: false,
      blocking: true,
      reason: 'No finite toolpath bounds to trace.',
    });
    expect(validateTraceBounds({ ...base, offset: { x: 460, y: 10 } })).toEqual({
      ok: false,
      blocking: true,
      reason: 'Toolpath extends outside machine bed.',
    });
    expect(
      validateTraceBounds({
        ...base,
        machineBounds: null,
        travel: { x: { min: 0, max: 70, softLimits: false }, y: { min: 0, max: 500, softLimits: false }, z: null },
      })
    ).toEqual({
      ok: false,
      blocking: true,
      reason: 'Trace path leaves machine travel limits.',
    });
  });
});

describe('traceJobBounds', () => {
  it('refuses disconnected, non-Idle, locked, or out-of-travel without sending any commands', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    const baseline = fake.received.length;

    await expect(
      traceJobBounds(new CncApi(), { localBounds: kLocalBounds, offset: kOffset, machineBounds: kMachineBounds })
    ).rejects.toThrow('Connect to the machine first.');

    fake.state = 'Run';
    fake.pushStatus();
    await until(() => api.state.value === 'Run');
    await expect(traceJobBounds(api, { localBounds: kLocalBounds, offset: kOffset, machineBounds: kMachineBounds })).rejects.toThrow(
      'Idle'
    );

    fake.state = 'Idle';
    fake.pushStatus();
    await until(() => api.state.value === 'Idle');

    useCamMachine.setState({ preparingRun: true });
    await expect(traceJobBounds(api, { localBounds: kLocalBounds, offset: kOffset, machineBounds: kMachineBounds })).rejects.toThrow(
      'Locked'
    );
    useCamMachine.setState({ preparingRun: false });

    await expect(
      traceJobBounds(api, { localBounds: kLocalBounds, offset: { x: 480, y: 0 }, machineBounds: kMachineBounds })
    ).rejects.toThrow('outside machine bed');

    api.travel.value = { x: { min: 0, max: 75, softLimits: true }, y: { min: 0, max: 500, softLimits: true }, z: null };
    await expect(traceJobBounds(api, { localBounds: kLocalBounds, offset: kOffset, machineBounds: kMachineBounds })).rejects.toThrow(
      'travel limits'
    );

    expect(fake.received.slice(baseline)).toEqual([]);
    expect(traceBoundsState.value.active).toBe(false);
  });

  it.each(['v3-81', 'v4'] as const)('traces all 5 corners on homed FakeFluidnc (%s) with safe Z lift and capped feed', async variant => {
    const fake = new FakeFluidnc(variant);
    const api = await connected(fake);
    await api.home();
    fake.mpos = { x: 5, y: 5, z: -20 };
    fake.pushStatus();
    await until(() => api.machinePos.value?.z === -20);

    const before = fake.received.length;
    await traceJobBounds(api, {
      localBounds: kLocalBounds,
      offset: kOffset,
      machineBounds: kMachineBounds,
    });

    const sent = fake.received.slice(before);
    expect(sent).toContain('$/axes/x/max_rate_mm_per_min');
    expect(sent).toContain('$/axes/y/max_rate_mm_per_min');

    const zLiftIdx = sent.findIndex(line => line === 'G53 G0 Z2.000');
    const firstJogIdx = sent.findIndex(line => line.startsWith('$J='));
    expect(zLiftIdx).toBeGreaterThanOrEqual(0);
    expect(firstJogIdx).toBeGreaterThan(zLiftIdx);

    const jogs = sent.filter(line => line.startsWith('$J='));
    expect(jogs).toEqual([
      `$J=G53 G21 X20.000 Y30.000 F${kTraceBoundsFeedMmMin}`,
      `$J=G53 G21 X80.000 Y30.000 F${kTraceBoundsFeedMmMin}`,
      `$J=G53 G21 X80.000 Y70.000 F${kTraceBoundsFeedMmMin}`,
      `$J=G53 G21 X20.000 Y70.000 F${kTraceBoundsFeedMmMin}`,
      `$J=G53 G21 X20.000 Y30.000 F${kTraceBoundsFeedMmMin}`,
    ]);

    expect(sent.some(line => /\b(M3|M4|M5|G10|G92|M0)\b/i.test(line))).toBe(false);
    expect(fake.mpos.x).toBeCloseTo(20);
    expect(fake.mpos.y).toBeCloseTo(30);
    expect(fake.mpos.z).toBeCloseTo(2);
    expect(traceBoundsState.value.active).toBe(false);
  });

  it('uses safe relative G91 Z lift + G90 when unhomed, and caches lower max_rate_mm_per_min per api', async () => {
    const fake = new FakeFluidnc('v4');
    fake.mpos = { x: 10, y: 10, z: -25 };
    fake.respond = line =>
      line === '$/axes/x/max_rate_mm_per_min'
        ? ['$/axes/x/max_rate_mm_per_min=1500.000', 'ok']
        : line === '$/axes/y/max_rate_mm_per_min'
          ? ['$/axes/y/max_rate_mm_per_min=1800.000', 'ok']
          : undefined;
    const api = await connected(fake);

    const beforeFirst = fake.received.length;
    await traceJobBounds(api, { localBounds: kLocalBounds, offset: kOffset, machineBounds: kMachineBounds });
    const firstSent = fake.received.slice(beforeFirst);

    const g91Idx = firstSent.indexOf('G91 G0 Z10.000');
    const g90Idx = firstSent.indexOf('G90');
    const firstJogIdx = firstSent.findIndex(line => line.startsWith('$J='));
    expect(g91Idx).toBeGreaterThanOrEqual(0);
    expect(g90Idx).toBeGreaterThan(g91Idx);
    expect(firstJogIdx).toBeGreaterThan(g90Idx);
    expect(firstSent.filter(line => line.startsWith('$J='))).toEqual([
      '$J=G53 G21 X20.000 Y30.000 F1500',
      '$J=G53 G21 X80.000 Y30.000 F1500',
      '$J=G53 G21 X80.000 Y70.000 F1500',
      '$J=G53 G21 X20.000 Y70.000 F1500',
      '$J=G53 G21 X20.000 Y30.000 F1500',
    ]);
    expect(fake.mpos.z).toBeCloseTo(-15);

    const beforeSecond = fake.received.length;
    await traceJobBounds(api, { localBounds: kLocalBounds, offset: kOffset, machineBounds: kMachineBounds });
    const secondSent = fake.received.slice(beforeSecond);
    expect(secondSent.some(line => line.includes('max_rate_mm_per_min'))).toBe(false);
    expect(secondSent.filter(line => line.startsWith('$J=')).every(line => line.endsWith('F1500'))).toBe(true);
  });

  it('restores G90 in finally when aborted mid unhomed Z lift', async () => {
    const fake = new FakeFluidnc('v4');
    fake.mpos = { x: 10, y: 10, z: -25 };
    const api = await connected(fake);
    const controller = new AbortController();
    const origRespond = fake.respond;
    fake.respond = line => {
      if (line.startsWith('G91 G0 Z')) {
        controller.abort();
      }
      return origRespond?.(line);
    };

    await expect(
      traceJobBounds(api, { localBounds: kLocalBounds, offset: kOffset, machineBounds: kMachineBounds, signal: controller.signal })
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(fake.received).toContain('G90');
    expect(fake.received.some(line => line.startsWith('$J='))).toBe(false);
    expect(traceBoundsState.value.active).toBe(false);
  });

  it('waits for Jog -> Idle transitions and does not finish prematurely at t=0', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    await api.home();
    fake.mpos = { x: 20, y: 30, z: 2 };
    fake.pushStatus();
    await until(() => api.machinePos.value?.x === 20);

    const singleCornerBounds = { min: { x: 0, y: 0 }, max: { x: 100, y: 0 } };
    const origRespond = fake.respond;
    let jogCount = 0;
    fake.respond = line => {
      if (line.startsWith('$J=')) {
        jogCount++;
        const words = Object.fromEntries([...line.matchAll(/([XY])(-?[\d.]+)/g)].map(m => [m[1]!, Number(m[2])]));
        const targetX = words.X ?? fake.mpos.x;
        const targetY = words.Y ?? fake.mpos.y;
        const prevX = fake.mpos.x;
        fake.state = 'Jog';
        fake.mpos = { ...fake.mpos, x: (prevX + targetX) / 2, y: targetY };
        setTimeout(() => {
          fake.pushStatus();
        }, 30);
        setTimeout(() => {
          fake.state = 'Idle';
          fake.mpos = { ...fake.mpos, x: targetX, y: targetY };
          fake.pushStatus();
        }, 420);
        return ['ok'];
      }
      return origRespond?.(line);
    };

    const start = Date.now();
    await traceJobBounds(api, { localBounds: singleCornerBounds, offset: { x: 100, y: 30 }, machineBounds: kMachineBounds });
    const elapsed = Date.now() - start;

    expect(jogCount).toBe(3);
    // Corner 1 (100->100) arrives immediately; corners 2 and 3 each waited >=400ms through Jog -> Idle.
    expect(elapsed).toBeGreaterThanOrEqual(750);
  });

  it('sends 0x85 jogCancel on mid-trace abort and clears traceBoundsState', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    await api.home();
    const controller = new AbortController();

    const origRespond = fake.respond;
    let jogsSeen = 0;
    fake.respond = line => {
      if (line.startsWith('$J=')) {
        jogsSeen++;
        if (jogsSeen === 2) {
          fake.state = 'Jog';
          setTimeout(() => {
            fake.pushStatus();
            setTimeout(() => controller.abort(), 20);
          }, 10);
          return ['ok'];
        }
      }
      return origRespond?.(line);
    };

    await expect(
      traceJobBounds(api, {
        localBounds: kLocalBounds,
        offset: kOffset,
        machineBounds: kMachineBounds,
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(fake.realtime).toContain(Realtime.jogCancel);
    expect(traceBoundsState.value).toEqual({ active: false, step: 0, total: 0, corners: null });
  });

  it('aborts immediately on Alarm and prevents concurrent runs', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    await api.home();

    const origRespond = fake.respond;
    fake.respond = line => {
      if (line.startsWith('$J=')) {
        setTimeout(() => {
          fake.state = 'Alarm';
          fake.emit(['ALARM:2']);
        }, 20);
        return ['ok'];
      }
      return origRespond?.(line);
    };

    const first = traceJobBounds(api, { localBounds: kLocalBounds, offset: kOffset, machineBounds: kMachineBounds });
    const second = traceJobBounds(api, { localBounds: kLocalBounds, offset: kOffset, machineBounds: kMachineBounds });
    await expect(second).rejects.toThrow('already running');
    await expect(first).rejects.toThrow('Alarm');
    expect(traceBoundsState.value.active).toBe(false);
  });

  it('falls back to 2400 mm/min when max_rate_mm_per_min query fails', async () => {
    const send = vi.fn(async (line: string) => {
      if (line.includes('max_rate_mm_per_min')) throw new Error('error:3');
      return [];
    });
    const jogToMachineCoordinates = vi.fn(async () => []);
    const fakeApi = {
      isConnected: { value: true },
      state: { value: 'Idle' },
      status: { value: null },
      machinePos: { value: { x: 20, y: 30, z: 2 } },
      travel: { value: null },
      homed: { value: true },
      jobProgress: { value: null },
      jobStartedAt: { value: null },
      send,
      jogToMachineCoordinates,
      jogCancel: vi.fn(),
    };

    await traceJobBounds(fakeApi, {
      localBounds: { min: { x: 0, y: 0 }, max: { x: 0, y: 0 } },
      offset: { x: 20, y: 30 },
    });

    expect(jogToMachineCoordinates).toHaveBeenCalledWith(20, 30, kTraceBoundsFeedMmMin);
  });

  it('prevents concurrent runs and allows stopTraceJobBounds while ensureTravel is still pending', async () => {
    let resolveTravel!: () => void;
    const ensureTravel = vi.fn(
      () =>
        new Promise<void>(resolve => {
          resolveTravel = resolve;
        })
    );
    const send = vi.fn(async (line: string) => {
      if (line.includes('max_rate_mm_per_min')) return [`${line}=2400`];
      return [];
    });
    const jogToMachineCoordinates = vi.fn(async () => []);
    const jogCancel = vi.fn();
    const fakeApi = {
      isConnected: { value: true },
      state: { value: 'Idle' },
      status: { value: null },
      machinePos: { value: { x: 20, y: 30, z: 2 } },
      travel: { value: null },
      homed: { value: true },
      jobProgress: { value: null },
      jobStartedAt: { value: null },
      ensureTravel,
      send,
      jogToMachineCoordinates,
      jogCancel,
    };

    const first = traceJobBounds(fakeApi, {
      localBounds: { min: { x: 0, y: 0 }, max: { x: 0, y: 0 } },
      offset: { x: 20, y: 30 },
    });
    expect(traceBoundsState.value.active).toBe(true);
    expect(ensureTravel).toHaveBeenCalledTimes(1);

    // Rapid second call while ensureTravel is pending must reject immediately without invoking ensureTravel again.
    await expect(
      traceJobBounds(fakeApi, {
        localBounds: { min: { x: 0, y: 0 }, max: { x: 0, y: 0 } },
        offset: { x: 20, y: 30 },
      })
    ).rejects.toThrow('already running');
    expect(ensureTravel).toHaveBeenCalledTimes(1);
    expect(jogToMachineCoordinates).not.toHaveBeenCalled();

    // Resolving ensureTravel lets the single active trace finish cleanly.
    resolveTravel();
    await first;
    expect(jogToMachineCoordinates).toHaveBeenCalledTimes(1);
    expect(traceBoundsState.value.active).toBe(false);

    // Calling stopTraceJobBounds() while ensureTravel is pending cancels cleanly and clears active state.
    let resolveSecondTravel!: () => void;
    ensureTravel.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveSecondTravel = resolve;
        })
    );
    const abortable = traceJobBounds(fakeApi, {
      localBounds: { min: { x: 0, y: 0 }, max: { x: 0, y: 0 } },
      offset: { x: 20, y: 30 },
    });
    expect(traceBoundsState.value.active).toBe(true);

    stopTraceJobBounds();
    await expect(abortable).rejects.toMatchObject({ name: 'AbortError' });
    expect(traceBoundsState.value).toEqual({ active: false, step: 0, total: 0, corners: null });
    expect(jogCancel).toHaveBeenCalled();
    expect(jogToMachineCoordinates).toHaveBeenCalledTimes(1);

    // Verify activeTraceController was cleared (another run can start after settling the old promise).
    resolveSecondTravel();
    ensureTravel.mockResolvedValueOnce(undefined);
    await traceJobBounds(fakeApi, {
      localBounds: { min: { x: 0, y: 0 }, max: { x: 0, y: 0 } },
      offset: { x: 20, y: 30 },
    });
    expect(jogToMachineCoordinates).toHaveBeenCalledTimes(2);
    expect(traceBoundsState.value.active).toBe(false);
  });
});
