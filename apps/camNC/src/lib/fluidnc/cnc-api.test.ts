import { FluidncProtocol, Realtime } from '@wbcnc/fluidnc';
import { FakeFluidnc } from '@wbcnc/fluidnc/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CncApi, overrideSteps } from './cnc-api';
import { workOffsetCommand } from './work-offset';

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
  localStorage.clear();
});

async function connected(fake: FakeFluidnc) {
  const api = new CncApi(fake.WebSocket);
  apis.push(api);
  api.connect(fake.host);
  await until(() => api.connection.value === 'connected');
  return api;
}

describe('CncApi', () => {
  it('exposes firmware, status and work zero as signals', async () => {
    const fake = new FakeFluidnc('v3-81');
    fake.wco = { x: 100, y: 200, z: -10 };
    const api = await connected(fake);
    expect(api.firmware.value?.version).toBe('3.9.9');
    expect(api.variant.value).toBe('v3-81');
    fake.pushStatus();
    await until(() => api.status.value !== null);
    expect(api.state.value).toBe('Idle');
    expect(api.machinePos.value).toEqual({ x: 3, y: 3, z: 3, extra: undefined });
    expect(api.canJog.value).toBe(true);
  });

  describe('going to XY zero', () => {
    const z = { min: -97, max: 3, softLimits: true };
    const ready = async (mposZ: number, homed: boolean, travel = true) => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      fake.mpos.z = mposZ;
      fake.pushStatus();
      await until(() => api.status.value?.mpos.z === mposZ);
      api.homed.value = homed;
      if (travel) api.travel.value = { x: null, y: null, z };
      const before = fake.received.length;
      await api.goToXYZero();
      return fake.received.slice(before);
    };

    it('lifts to just below the top of the Z travel first, once homed', async () => {
      expect(await ready(-40, true)).toEqual(['G53 G0 Z2', 'G90 G0 X0 Y0']);
    });

    it('does not lift what is already that high', async () => {
      expect(await ready(2.5, true)).toEqual(['G90 G0 X0 Y0']);
    });

    it('lifts by a fixed distance when unhomed', async () => {
      expect(await ready(-40, false)).toEqual(['G91 G0 Z10.000', 'G90', 'G90 G0 X0 Y0']);
    });

    it('lifts only as far as the travel allows when unhomed', async () => {
      expect(await ready(-2, false)).toEqual(['G91 G0 Z5.000', 'G90', 'G90 G0 X0 Y0']);
    });

    it('lifts by the fixed distance while the travel is unknown', async () => {
      expect(await ready(-40, false, false)).toEqual(['G91 G0 Z10.000', 'G90', 'G90 G0 X0 Y0']);
    });

    it.each([
      [2.95, ['G90 G0 X0 Y0']],
      [2.98, ['G90 G0 X0 Y0']],
      [3.1, ['G90 G0 X0 Y0']],
      [2.9, ['G91 G0 Z0.100', 'G90', 'G90 G0 X0 Y0']],
    ])('handles unhomed Z lift near travel.z.max at mpos.z=%s', async (mposZ, expected) => {
      expect(await ready(mposZ, false)).toEqual(expected);
    });
  });

  it('jogs, zeroes and probes with the expected commands', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    await api.jogRelative({ x: 10, z: -1 }, 3000);
    await api.jogToMachineCoordinates(50, 60);
    await api.zeroAxes(['z']);
    await api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 });
    expect(fake.received).toEqual(
      expect.arrayContaining([
        '$J=G91 G21 X10.000 Z-1.000 F3000',
        // The fake answers max_rate_mm_per_min from its recorded config: the JP2's 9000 mm/min.
        '$J=G53 G21 X50.000 Y60.000 F9000',
        'G10 L20 P0 Z0',
        'G38.2 Z-50 F100',
        'G10 L20 P0 Z0.5',
      ])
    );
    expect(fake.received.at(-1)).toBe('G90');
  });

  it('does not claim a new current zero when G10 is rejected', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    const before = { ...(await api.getCurrentZero()) };
    fake.respond = line => (line.startsWith('G21 G10 L2') ? ['error:20'] : undefined);
    await expect(api.setWorkspaceXYZero(412, 533)).rejects.toThrow();
    expect(api.currentZero.value).toEqual(before);
    expect(fake.wco).toEqual({ x: before.x, y: before.y, z: before.z });
  });

  it('jogs to a clicked point at the XY max rate', async () => {
    const fake = new FakeFluidnc('v4');
    fake.respond = line =>
      line === '$/axes/x/max_rate_mm_per_min'
        ? ['$/axes/x/max_rate_mm_per_min=9000.000', 'ok']
        : line === '$/axes/y/max_rate_mm_per_min'
          ? ['$/axes/y/max_rate_mm_per_min=8000.000', 'ok']
          : undefined;
    const api = await connected(fake);
    await api.jogToMachineCoordinates(50, 60);
    await api.jogToMachineCoordinates(70, 80);
    expect(fake.received.filter(l => l.startsWith('$J='))).toEqual([
      '$J=G53 G21 X50.000 Y60.000 F8000',
      '$J=G53 G21 X70.000 Y80.000 F8000',
    ]);
    expect(fake.received.filter(l => l.includes('max_rate'))).toHaveLength(2);
  });

  it('sets millimetre work offsets explicitly after an inch-mode program', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    await api.send('G20');
    await api.setWorkspaceXYZero(25.4, 50.8);
    expect(fake.received.at(-1)).toBe('G21 G10 L2 P0 X25.400 Y50.800');
  });

  it('probes at mm per minute after an inverse-time feed program', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    await api.send('G93');
    const beforeProbe = fake.received.length;
    await api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 });
    expect(fake.received.slice(beforeProbe)).toEqual(['G21 G91 G94', 'G38.2 Z-50 F100', 'G10 L20 P0 Z0.5', 'G0 Z5', 'G90']);
  });

  it('reports alarms and rejects queued commands', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    fake.probeContactZ = null;
    await expect(api.probeZ({ plateThickness: 0, maxTravel: 10, feed: 50 })).rejects.toThrow('ALARM:5');
    expect(api.alarm.value?.message).toContain('did not make contact');
    expect(api.consoleLines.value.some(l => l.kind === 'alarm')).toBe(true);
  });

  it('runs macros line by line', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    await api.runMacro({ id: 'm', name: 'Lift', kind: 'gcode', content: 'G91\nG0 Z10 ; lift\n\nG90' });
    await api.runMacro({ id: 's', name: 'File', kind: 'sd', content: 'missing.nc' }).catch(() => {});
    expect(fake.received.slice(-4)).toEqual(['G91', 'G0 Z10', 'G90', '$SD/Run=/missing.nc']);
  });

  it('uploads, verifies and runs the job file', async () => {
    const fake = new FakeFluidnc('v3-81');
    const api = await connected(fake);
    await api.uploadGcode('G0 X1\nG1 X2 F100\n', 'camnc.gcode', { fetchImpl: fake.fetch });
    await api.runFile('camnc.gcode');
    fake.progressJob(50);
    await until(() => api.jobProgress.value?.percent === 50);
  });

  it('keeps only the messages of the current job as the last message, not the connect-time $I reply (#915)', async () => {
    const fake = new FakeFluidnc('v4');
    fake.respond = line => (line === '$I' ? ['[VER:3.9 FluidNC v3.9.9:]', '[MSG: Machine: LowRider]', 'ok'] : undefined);
    const api = await connected(fake);
    expect(fake.received).toContain('$I');
    expect(api.lastMessage.value).toBeNull();

    fake.emit(['[MSG:Caution: Unlocked]']);
    await until(() => api.lastMessage.value !== null);
    expect(api.lastMessage.value).toContain('Unlocked');
    // A new job starts with no message: one from before (an earlier job, an unlock) does not belong to its pauses.
    await api.uploadGcode('G1 X1 F100\n', 'camnc.gcode', { fetchImpl: fake.fetch });
    await api.runFile('camnc.gcode');
    expect(api.lastMessage.value).toBeNull();
    fake.emit(['[MSG:INFO: MSG, Change to the 3 mm bit]']);
    await until(() => api.lastMessage.value !== null);
    expect(api.lastMessage.value).toContain('Change to the 3 mm bit');
  });

  it('tracks homing, Z zeroing and job start for the pre-job checklist', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    expect(api.homed.value).toBe(false);
    expect(api.zZeroedAt.value).toBeNull();
    await api.home();
    await api.zeroAxes(['x', 'y']);
    expect(api.zZeroedAt.value).toBeNull();
    await api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 });
    expect(api.homed.value).toBe(true);
    expect(api.zZeroedAt.value).not.toBeNull();

    await api.uploadGcode('G1 X1 F100\n', 'camnc.gcode', { fetchImpl: fake.fetch });
    await api.runFile('camnc.gcode');
    fake.progressJob(10);
    await until(() => api.jobStartedAt.value !== null);
    const started = api.jobStartedAt.value;
    fake.progressJob(20);
    await until(() => api.jobProgress.value?.percent === 20);
    expect(api.jobStartedAt.value).toBe(started);
    fake.progressJob(100);
    await until(() => api.jobStartedAt.value === null);

    fake.probeContactZ = null;
    await api.probeZ({ plateThickness: 0, maxTravel: 5, feed: 50 }).catch(() => {});
    expect(api.homed.value).toBe(false);
  });

  it('jogs back into the travel when homing ends a step outside it (FluidNC 3.9 then rejects every move)', async () => {
    const fake = new FakeFluidnc('v3-81');
    fake.homedMpos = { x: 2.99, y: 3, z: 3 };
    fake.respond = line => (/^\$\/axes\/[xyz]\/soft_limits$/.test(line) ? [`${line}=true`, 'ok'] : undefined);
    const api = await connected(fake);
    await api.home();
    expect(fake.received).toContain('$J=G91 G21 X0.510 F600');
    expect(fake.mpos.x).toBeCloseTo(3.5);
  });

  it('after homing, jogs only the axes that slipped a step out, never one outside without soft limits', async () => {
    const fake = new FakeFluidnc('v3-81');
    fake.homedMpos = { x: 2.99, y: 3, z: 3 };
    fake.respond = line => (/^\$\/axes\/x\/soft_limits$/.test(line) ? [`${line}=true`, 'ok'] : undefined);
    const api = await connected(fake);
    // Z left above its travel (no soft limits there): not camNC's to move unasked.
    fake.homedMpos = { x: 2.99, y: 3, z: 10 };
    await api.home();
    expect(fake.received).toContain('$J=G91 G21 X0.510 F600');
    expect(fake.mpos.z).toBe(10);
  });

  it('leaves an axis far outside the travel for the pre-job check to explain', async () => {
    const fake = new FakeFluidnc('v3-81');
    fake.homedMpos = { x: -20, y: 3, z: 3 };
    fake.respond = line => (/^\$\/axes\/[xyz]\/soft_limits$/.test(line) ? [`${line}=true`, 'ok'] : undefined);
    const api = await connected(fake);
    await api.home();
    await until(() => api.travel.value !== null);
    expect(fake.received.some(line => line.startsWith('$J='))).toBe(false);
  });

  it('rejects commands immediately while disconnected, instead of throwing', async () => {
    const api = new CncApi();
    await expect(api.jogRelative({ x: 1 }, 100)).rejects.toThrow('not connected');
    await expect(api.unlock()).rejects.toThrow('not connected');
  });

  it('lets only one instance hold the machine', async () => {
    const fake = new FakeFluidnc('v4');
    const first = await connected(fake);
    const second = new CncApi(fake.WebSocket);
    apis.push(second);
    second.connect(fake.host);
    await until(() => second.connection.value === 'other-tab');
    first.disconnect();
    await until(() => second.connection.value === 'connected');
  });

  it('never opens a connection for an attempt cancelled before it got the lock', async () => {
    const typo = new FakeFluidnc('v4');
    const fake = new FakeFluidnc('v4');
    (fake as { host: string }).host = '192.168.1.21';
    const sockets: string[] = [];
    // One WebSocket implementation for both controllers, routed by URL.
    const WebSocketImpl = function (url: string) {
      sockets.push(url);
      return new (url.includes(fake.host) ? fake : typo).WebSocket(url);
    } as unknown as typeof WebSocket;
    const api = new CncApi(WebSocketImpl);
    apis.push(api);
    const states: string[] = [];
    api.connection.subscribe(state => states.push(state));
    // Like correcting the host and pressing Connect: the first attempt's lock callback has not run yet.
    api.connect(typo.host);
    api.connect(fake.host);
    await until(() => api.connection.value === 'connected');
    expect(api.host.value).toBe(fake.host);
    expect(sockets.every(url => url.includes(fake.host))).toBe(true);
    expect(typo.openSockets).toHaveLength(0);
    expect(states).not.toContain('other-tab');
    // The lock is free again after disconnecting.
    api.disconnect();
    expect((await connected(fake)).connection.value).toBe('connected');
  });

  it('takes the machine over from another tab, which then stops using it', async () => {
    const fake = new FakeFluidnc('v4');
    const first = await connected(fake);
    const second = new CncApi(fake.WebSocket);
    apis.push(second);
    second.connect(fake.host);
    await until(() => second.connection.value === 'other-tab');
    second.takeOver();
    await until(() => second.connection.value === 'connected' && first.connection.value === 'taken-over');
    await expect(first.unlock()).rejects.toThrow('not connected');
    expect(fake.openSockets).toHaveLength(1);
    // And back again.
    first.takeOver();
    await until(() => first.connection.value === 'connected' && second.connection.value === 'taken-over');
  });

  it('does not make a simulated controller compete for the machine lock', async () => {
    const fake = new FakeFluidnc('v4');
    const real = await connected(fake);
    const simulated = new CncApi(fake.WebSocket, fake.fetch, true);
    apis.push(simulated);
    simulated.connect(fake.host);
    await until(() => simulated.connection.value === 'connected');
    expect(real.connection.value).toBe('connected');
  });

  it('reports an unreachable controller', async () => {
    const fake = new FakeFluidnc('v4');
    fake.reachable = false;
    const api = new CncApi(fake.WebSocket);
    apis.push(api);
    api.connect(fake.host);
    await until(() => api.connection.value === 'unreachable');
  });

  it('knows a hold is the Pause camNC sent until the job runs again, not a program pause after it', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    fake.state = 'Run';
    fake.job = { file: '/sd/job.gcode', percent: 88.2 };
    fake.pushStatus();
    await until(() => api.state.value === 'Run');
    api.feedHold();
    expect(api.holdRequested.value).toBe(true);
    // A report sent before the controller took the Pause does not end it.
    fake.state = 'Run';
    fake.pushStatus();
    await until(() => fake.realtime.includes(Realtime.feedHold));
    fake.state = 'Hold:0';
    fake.pushStatus();
    await until(() => api.state.value === 'Hold');
    expect(api.holdRequested.value).toBe(true);
    // Resume ends it right away, even if the Run report that follows is missed.
    await api.resume();
    expect(api.holdRequested.value).toBe(false);
    // The program's own M0 is a Hold camNC did not send.
    fake.state = 'Hold:0';
    fake.pushStatus();
    await until(() => api.state.value === 'Hold');
    expect(api.holdRequested.value).toBe(false);
  });

  it('forgets the Pause once the job ends, or runs again after a report that was not Run', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    fake.state = 'Run';
    fake.pushStatus();
    await until(() => api.state.value === 'Run');
    api.feedHold();
    fake.state = 'Idle';
    fake.pushStatus();
    await until(() => api.state.value === 'Idle');
    expect(api.holdRequested.value).toBe(false);
    fake.state = 'Run';
    fake.pushStatus();
    await until(() => api.state.value === 'Run');
    api.feedHold();
    fake.state = 'Hold:1';
    fake.pushStatus();
    await until(() => api.state.value === 'Hold');
    // Resumed from another client or the machine's button.
    fake.state = 'Run';
    fake.pushStatus();
    await until(() => api.state.value === 'Run');
    expect(api.holdRequested.value).toBe(false);
  });

  it('forgets the Pause once the controller reads on past where it held, though the Run report was missed', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    const hold = async (state: string, percent: number) => {
      fake.state = state;
      fake.job = { file: '/sd/job.gcode', percent };
      fake.pushStatus();
      await until(() => api.status.value?.state === state.split(':')[0] && api.jobProgress.value?.percent === percent);
    };
    await hold('Run', 40);
    api.feedHold();
    // Still reading into the planner while it slows down: not past the hold yet.
    await hold('Hold:1', 40.5);
    await hold('Hold:0', 41);
    await hold('Hold:0', 41);
    expect(api.holdRequested.value).toBe(true);
    // Resumed elsewhere, ran on and held again (an M0) between two reports.
    await hold('Hold:0', 63.2);
    expect(api.holdRequested.value).toBe(false);
  });

  it('a feed hold sent while Idle is not a Pause, and a new job starts with none', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    fake.pushStatus();
    await until(() => api.state.value === 'Idle');
    api.feedHold();
    expect(api.holdRequested.value).toBe(false);
    // Nor does one from an earlier job carry over to the next.
    api.holdRequested.value = true;
    api.jobReadTo.value = { file: '/sd/job.gcode', percent: 50 };
    fake.files.set('job.gcode', new TextEncoder().encode('G21\n'));
    await api.runFile('job.gcode');
    expect(api.holdRequested.value).toBe(false);
    expect(api.jobReadTo.value).toEqual({ file: '/sd/job.gcode', percent: 0 });
  });

  describe('smart Z zero detection and persistence', () => {
    it('detects external non-zero WCO.z changes without falsely marking X/Y probes or cleared Z0', async () => {
      const fake = new FakeFluidnc('v4');
      fake.wco = { x: 10, y: 20, z: -40 };
      const api = await connected(fake);
      fake.pushStatus();
      await until(() => api.status.value?.workKnown === true);
      expect(api.zZeroedAt.value).toBeNull();

      // An X/Y probe ([PRB:...:1] without changing WCO.z) must not mark Z zeroed.
      fake.emit(['[PRB:15.000,20.000,-40.000:1]']);
      await api.runMacro({ id: 'xy-probe', name: 'Probe X', kind: 'gcode', content: 'G38.2 X-10 F100' });
      expect(api.zZeroedAt.value).toBeNull();

      // External WCO.z shift (e.g. pendant / WebUI G10) marks Z as detected.
      fake.wco = { x: 10, y: 20, z: -45.5 };
      fake.pushStatus();
      await until(() => api.zZeroedAt.value !== null);
      expect(api.zZeroSource.value).toBe('detected');

      // Clearing WCO.z back to 0 externally (e.g. G92.1 / unzeroed WCS) must invalidate Z instead of marking Z0 0.00 verified.
      fake.wco = { x: 10, y: 20, z: 0 };
      fake.pushStatus();
      await until(() => api.zZeroedAt.value === null);
      expect(api.zZeroSource.value).toBeNull();
    });

    it('tracks zeroAxes, Z-setting macros, and console commands without falsely marking XY-only commands', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);

      await api.zeroAxes(['z']);
      expect(api.zZeroedAt.value).not.toBeNull();
      expect(api.zZeroSource.value).toBe('zero-here');

      api.invalidateZZero('manual');
      await api.runMacro({ id: 'lift', name: 'Lift Z', kind: 'gcode', content: 'G91\nG0 Z10\nG90' });
      expect(api.zZeroedAt.value).toBeNull();

      await api.runMacro({ id: 'probe', name: 'Probe macro', kind: 'gcode', content: 'G38.2 Z-20 F100\nG10 L20 P0 Z0.5' });
      expect(api.zZeroedAt.value).not.toBeNull();
      expect(api.zZeroSource.value).toBe('macro');

      api.invalidateZZero('manual');
      await api.sendLines('G10 L20 P0 X0 Y0');
      expect(api.zZeroedAt.value).toBeNull();

      await api.sendLines('G10 L20 P0 Z0');
      expect(api.zZeroedAt.value).not.toBeNull();
      expect(api.zZeroSource.value).toBe('console');
    });

    it('does not leak ownZOpDepth if probeZ fails on the first command and invalidates unhomed Z on home', async () => {
      const fake = new FakeFluidnc('v4');
      fake.wco = { x: 0, y: 0, z: -30 };
      const api = await connected(fake);
      fake.pushStatus();
      await until(() => api.status.value?.workKnown === true);

      // Fail on the very first command (G21 G91 G94) inside probeZ.
      fake.respond = line => (line === 'G21 G91 G94' ? ['error:9'] : undefined);
      await expect(api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 })).rejects.toThrow();
      fake.respond = undefined;

      // External WCO.z change must still be detected afterwards (ownZOpDepth returned to 0).
      fake.wco.z = -35;
      fake.pushStatus();
      await until(() => api.zZeroedAt.value !== null);
      expect(api.zZeroSource.value).toBe('detected');

      // Homing after zeroing while unhomed invalidates the pre-homing Z zero.
      await api.home();
      expect(api.homed.value).toBe(true);
      expect(api.zZeroedAt.value).toBeNull();
      expect(api.zInvalidatedReason.value).toBe('homed-after-z');
    });

    it('ignores non-WCO status frames after probeZ, keeps probe source, and restores confirmed/probed Z on reconnect', async () => {
      const fake = new FakeFluidnc('v4');
      fake.wco = { x: 10, y: 20, z: -30 };
      fake.probeContactZ = -40;
      const api = await connected(fake);
      fake.pushStatus();
      await until(() => api.status.value?.workKnown === true);

      await api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 });
      expect(api.zZeroSource.value).toBe('probe');

      // An interleaved status frame without |WCO: still reports stale -30; must NOT save -30 or clear pendingOwnWco.
      fake.emit(['<Idle|MPos:10.000,20.000,-35.000|FS:0,0>']);
      await until(() => api.status.value?.mpos.z === -35);
      expect(localStorage.getItem(`camnc-z-zero:${fake.host}`)).toBeNull();

      // Next live |WCO: frame carries the new WCO.z (-40.5) and persists 'probe'.
      fake.pushStatus();
      await until(() => Math.abs((api.status.value?.wco.z ?? 0) - -40.5) < 0.01);
      expect(api.zZeroSource.value).toBe('probe');

      // Simulate page reload / new CncApi connecting to the same controller with matching WCO.z.
      api.disconnect();
      const reloaded = await connected(fake);
      fake.pushStatus();
      await until(() => reloaded.zZeroedAt.value !== null);
      expect(reloaded.zZeroSource.value).toBe('restored');

      // If WCO.z on the controller changed before reconnect, do not restore, but Keep Z (confirmed) persists it.
      reloaded.disconnect();
      fake.wco.z = -55;
      const changed = await connected(fake);
      fake.pushStatus();
      await until(() => changed.status.value?.workKnown === true);
      expect(changed.zZeroedAt.value).toBeNull();
      changed.markZZeroed('confirmed');
      changed.disconnect();

      const afterConfirm = await connected(fake);
      fake.pushStatus();
      await until(() => afterConfirm.zZeroedAt.value !== null);
      expect(afterConfirm.zZeroSource.value).toBe('restored');

      // Explicit invalidation clears persistence so a subsequent reconnect stays invalidated.
      afterConfirm.invalidateZZero('bit-swap');
      expect(afterConfirm.zInvalidatedReason.value).toBe('bit-swap');
      afterConfirm.disconnect();

      const afterSwap = await connected(fake);
      fake.pushStatus();
      await until(() => afterSwap.status.value?.workKnown === true);
      expect(afterSwap.zZeroedAt.value).toBeNull();
    });
  });

  it('knows the spindle state of a hold only from a report sent during it', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    const frame = async (state: string, percent: number, ov: string, done: () => boolean) => {
      fake.emit([`<${state}|MPos:0.000,0.000,0.000|FS:0,0${ov}|SD:${percent.toFixed(2)},/sd/job.gcode>`]);
      await until(done);
    };
    await frame('Run', 3, '|Ov:100,100,100', () => api.status.value?.spindleOn === false && api.state.value === 'Run');
    await frame('Hold:0', 3.2, '', () => api.state.value === 'Hold');
    expect(api.spindleInHold.value).toBeUndefined();
    await frame('Hold:0', 3.2, '|Ov:100,100,100', () => api.spindleInHold.value === false);
    // Read on while still in Hold: it ran in between, so the off is from before.
    await frame('Hold:0', 4, '', () => api.jobProgress.value?.percent === 4);
    expect(api.spindleInHold.value).toBeUndefined();
    await frame('Hold:0', 4, '|Ov:100,100,100|A:S', () => api.spindleInHold.value === true);
    await frame('Run', 4.5, '', () => api.state.value === 'Run');
    expect(api.spindleInHold.value).toBeUndefined();
  });

  it('notes where the bit was when a job camNC started first reports, and not for a job found running', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    fake.state = 'Run';
    fake.job = { file: '/sd/found.gcode', percent: 20 };
    fake.pushStatus();
    await until(() => api.jobProgress.value?.file === '/sd/found.gcode');
    expect(api.jobStartPos.value).toBeNull();
    fake.state = 'Idle';
    fake.job = null;
    fake.pushStatus();
    await until(() => api.state.value === 'Idle');
    fake.mpos = { x: 3, y: 4, z: -2 };
    fake.files.set('job.gcode', new TextEncoder().encode('G21\n'));
    await api.runFile('job.gcode');
    await until(() => api.jobStartPos.value !== null);
    expect(api.jobStartPos.value).toEqual({ file: '/sd/job.gcode', mpos: { x: 3, y: 4, z: -2, extra: undefined } });
  });

  it('records the start position only for the file it started, not another job reported first', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    // The controller takes the command but another job shows first (another client started one).
    fake.respond = line => (line.startsWith('$SD/Run=') ? [] : undefined);
    const started = api.runFile('job.gcode');
    fake.emit(['<Run|MPos:1.000,1.000,1.000|FS:0,0|SD:40.00,/sd/other.gcode>']);
    await started;
    expect(api.jobStartPos.value).toBeNull();
    fake.emit(['<Run|MPos:5.000,6.000,-1.000|FS:0,0|SD:0.10,/sd/job.gcode>']);
    await until(() => api.jobStartPos.value !== null);
    expect(api.jobStartPos.value?.file).toBe('/sd/job.gcode');
    expect(api.jobStartPos.value?.mpos.x).toBe(5);
  });

  it('keeps the furthest SD position read in the job', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    fake.state = 'Run';
    for (const percent of [3.61, 12.2, 9]) {
      fake.job = { file: '/sd/job.gcode', percent };
      fake.pushStatus();
      await until(() => api.jobProgress.value?.percent === percent);
    }
    expect(api.jobReadTo.value).toEqual({ file: '/sd/job.gcode', percent: 12.2 });
    fake.job = { file: '/sd/other.gcode', percent: 1 };
    fake.pushStatus();
    await until(() => api.jobReadTo.value?.file === '/sd/other.gcode');
    expect(api.jobReadTo.value?.percent).toBe(1);
  });

  describe('probeZ post-probe Z retract safety', () => {
    it('clamps post-probe retract using probed Z from [PRB:...:1] when near zTravel.max', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      // Stale status MPos is far below zTravel.max, while [PRB:...:1] reports contact near Z_max.
      fake.mpos = { x: 0, y: 0, z: -40 };
      fake.pushStatus();
      await until(() => api.status.value?.mpos.z === -40);
      api.travel.value = { x: null, y: null, z: { min: -97, max: 3, softLimits: true } };
      fake.probeContactZ = -1;

      const before = fake.received.length;
      await api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 });
      expect(fake.received.slice(before)).toEqual(['G21 G91 G94', 'G38.2 Z-50 F100', 'G10 L20 P0 Z0.5', 'G0 Z3.9', 'G90']);
    });

    it('omits post-probe retract without emitting G0 Z0 when safeLift <= 0.05', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      api.travel.value = { x: null, y: null, z: { min: -97, max: 3, softLimits: true } };
      fake.probeContactZ = 2.9;

      const before = fake.received.length;
      await api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 });
      expect(fake.received.slice(before)).toEqual(['G21 G91 G94', 'G38.2 Z-50 F100', 'G10 L20 P0 Z0.5', 'G90']);

      fake.probeContactZ = 2.86;
      const beforeBoundary = fake.received.length;
      await api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 });
      expect(fake.received.slice(beforeBoundary)).toEqual(['G21 G91 G94', 'G38.2 Z-50 F100', 'G10 L20 P0 Z0.5', 'G90']);
    });

    it('preserves exact G0 Z5 when zTravel is unknown or safeLift >= 5', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      fake.probeContactZ = -2.1;

      // Unknown travel
      const beforeUnknown = fake.received.length;
      await api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 });
      expect(fake.received.slice(beforeUnknown)).toEqual(['G21 G91 G94', 'G38.2 Z-50 F100', 'G10 L20 P0 Z0.5', 'G0 Z5', 'G90']);

      // Roomy travel (3 - (-2.1) - 0.1 === 5.0)
      api.travel.value = { x: null, y: null, z: { min: -97, max: 3, softLimits: true } };
      const beforeRoomy = fake.received.length;
      await api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 });
      expect(fake.received.slice(beforeRoomy)).toEqual(['G21 G91 G94', 'G38.2 Z-50 F100', 'G10 L20 P0 Z0.5', 'G0 Z5', 'G90']);
    });

    it('falls back to status.mpos.z only when G38.2 resolves without a [PRB:...:1] event', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      fake.mpos = { x: 0, y: 0, z: -1 };
      fake.pushStatus();
      await until(() => api.status.value?.mpos.z === -1);
      api.travel.value = { x: null, y: null, z: { min: -97, max: 3, softLimits: true } };
      fake.respond = line => (line.startsWith('G38.2') ? ['ok'] : undefined);

      const before = fake.received.length;
      await api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 });
      expect(fake.received.slice(before)).toEqual(['G21 G91 G94', 'G38.2 Z-50 F100', 'G10 L20 P0 Z0.5', 'G0 Z3.9', 'G90']);
    });
  });

  describe('pendingAbsoluteMode G90 recovery after G91 alarm traps', () => {
    it('restores G90 on unlock() after failed probeZ leaves controller in G91', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      fake.mpos = { x: 5, y: 0, z: 0 };
      fake.probeContactZ = null;

      await expect(api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 })).rejects.toThrow('ALARM:5');

      // Unlocking sends $X and recovers G90 so subsequent G0 moves are absolute, not incremental.
      const beforeUnlock = fake.received.length;
      await api.unlock();
      expect(fake.received.slice(beforeUnlock)).toEqual(['$X', 'G90']);

      await api.send('G0 X10');
      expect(fake.mpos.x).toBe(10);

      // A subsequent unlock without pending G91 does not emit redundant G90.
      const beforeSecondUnlock = fake.received.length;
      await api.unlock();
      expect(fake.received.slice(beforeSecondUnlock)).toEqual(['$X']);
    });

    it('restores G90 on home() after failed probeZ', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      fake.probeContactZ = null;

      await expect(api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 })).rejects.toThrow('ALARM:5');

      const beforeHome = fake.received.length;
      await api.home();
      expect(fake.received.slice(beforeHome, beforeHome + 2)).toEqual(['$H', 'G90']);

      await api.send('G0 X12');
      expect(fake.mpos.x).toBe(12);
    });

    it('does not clear pendingAbsoluteMode on softReset() or passive $G modals', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      fake.mpos = { x: 5, y: 0, z: 0 };
      fake.probeContactZ = null;

      await expect(api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 })).rejects.toThrow('ALARM:5');

      api.softReset();
      // Wait for reset banner + automatic $G transcript response (which reports G90 even though FakeFluidnc keeps relative=true).
      await until(() => fake.received.filter(l => l === '$G').length >= 2);
      await until(() => api.modals.value.has('G90'));

      const beforeUnlock = fake.received.length;
      await api.unlock();
      expect(fake.received.slice(beforeUnlock)).toEqual(['$X', 'G90']);

      await api.send('G0 X10');
      expect(fake.mpos.x).toBe(10);
    });

    it('restores G90 on unlock() after failed liftClear in goToXYZero', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      fake.mpos = { x: 5, y: 0, z: -40 };
      fake.pushStatus();
      await until(() => api.status.value?.mpos.z === -40);

      fake.respond = line => {
        if (line.startsWith('G91 G0 Z')) {
          // Simulate controller entering G91 and hitting ALARM:2 during the lift move.
          (fake as unknown as { relative: boolean }).relative = true;
          fake.state = 'Alarm';
          return ['ALARM:2'];
        }
        return undefined;
      };

      await expect(api.goToXYZero()).rejects.toThrow('ALARM:2');
      fake.respond = undefined;

      const beforeUnlock = fake.received.length;
      await api.unlock();
      expect(fake.received.slice(beforeUnlock)).toEqual(['$X', 'G90']);

      await api.send('G0 X10');
      expect(fake.mpos.x).toBe(10);
    });

    it('clears pendingAbsoluteMode on disconnect/reconnect', async () => {
      const fake1 = new FakeFluidnc('v4');
      const api = await connected(fake1);
      fake1.probeContactZ = null;
      await expect(api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: 100 })).rejects.toThrow('ALARM:5');
      api.disconnect();

      const fake2 = new FakeFluidnc('v4');
      const api2 = new CncApi(fake2.WebSocket);
      apis.push(api2);
      api2.connect(fake2.host);
      await until(() => api2.connection.value === 'connected');
      const before = fake2.received.length;
      await api2.unlock();
      expect(fake2.received.slice(before)).toEqual(['$X']);
    });
  });

  describe('ensureModals', () => {
    it('queries $G once per connection while idle, skips non-idle states, and resets on reset/disconnect', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      const countG = () => fake.received.filter(l => l === '$G').length;
      const initialG = countG();

      // Not idle yet (status is null) -> does not send $G.
      api.ensureModals();
      expect(countG()).toBe(initialG);

      // Hold -> does not send $G.
      fake.state = 'Hold:0';
      fake.pushStatus();
      await until(() => api.state.value === 'Hold');
      api.ensureModals();
      expect(countG()).toBe(initialG);

      // Idle -> sends $G once, and subsequent calls in the same connection are idempotent.
      fake.state = 'Idle';
      fake.pushStatus();
      await until(() => api.state.value === 'Idle');
      fake.respond = line => (line === '$G' ? ['[GC:G0 G55 G17 G21 G90 G94 M5 M9 T0 F0 S0]', 'ok'] : undefined);
      api.ensureModals();
      api.ensureModals();
      await until(() => api.currentOffsetModal.value === 'G55');
      expect(countG()).toBe(initialG + 1);
      api.ensureModals();
      expect(countG()).toBe(initialG + 1);

      // Reset banner clears modalsRead so the next ensureModals() while Idle queries $G again.
      fake.respond = line => (line === '$G' ? ['[GC:G0 G54 G17 G21 G90 G94 M5 M9 T0 F0 S0]', 'ok'] : undefined);
      fake.emit(["Grbl 4.1 [FluidNC v4.1.1 (fake) '$' for help]"]);
      await until(() => countG() >= initialG + 2);
      const afterResetG = countG();
      api.ensureModals();
      await until(() => countG() === afterResetG + 1);
      expect(api.currentOffsetModal.value).toBe('G54');

      // Disconnect clears modalsRead so reconnecting can query $G again.
      api.disconnect();
      api.ensureModals();
      expect(countG()).toBe(afterResetG + 1);
    });

    it('clears modalsRead if $G rejects so a later call can retry', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      fake.pushStatus();
      await until(() => api.state.value === 'Idle');

      let fail = true;
      fake.respond = line => {
        if (line !== '$G') return undefined;
        return fail ? ['error:8'] : ['[GC:G0 G56 G17 G21 G90 G94 M5 M9 T0 F0 S0]', 'ok'];
      };
      const before = fake.received.filter(l => l === '$G').length;
      api.ensureModals();
      await until(() => fake.received.filter(l => l === '$G').length === before + 1);
      // Allow error rejection microtask to clear modalsRead.
      await new Promise(resolve => setTimeout(resolve, 10));

      fail = false;
      api.ensureModals();
      await until(() => api.currentOffsetModal.value === 'G56');
      expect(fake.received.filter(l => l === '$G').length).toBe(before + 2);
    });
  });
  describe('jog and override input guards', () => {
    it('rejects non-finite or non-positive jog inputs without sending commands', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      const before = fake.received.length;

      for (const badFeed of [0, -500, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(api.jogRelative({ x: 10 }, badFeed)).rejects.toThrow(RangeError);
        await expect(api.jogToMachineCoordinates(10, 20, badFeed)).rejects.toThrow(RangeError);
      }
      for (const badDelta of [{ x: Number.NaN }, { y: Number.POSITIVE_INFINITY }, { z: Number.NEGATIVE_INFINITY }]) {
        await expect(api.jogRelative(badDelta, 1000)).rejects.toThrow(RangeError);
      }
      await expect(api.jogToMachineCoordinates(Number.NaN, 10)).rejects.toThrow(RangeError);
      await expect(api.jogToMachineCoordinates(10, Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
      expect(fake.received.slice(before).filter(l => l.startsWith('$J='))).toEqual([]);
    });

    it('ignores non-finite targets in setOverride without hanging or sending realtime bytes', async () => {
      const fake = new FakeFluidnc('v4');
      const api = await connected(fake);
      const before = fake.realtime.length;
      for (const kind of ['feed', 'spindle', 'rapid'] as const) {
        api.setOverride(kind, Number.NaN);
        api.setOverride(kind, Number.POSITIVE_INFINITY);
        api.setOverride(kind, Number.NEGATIVE_INFINITY);
      }
      expect(fake.realtime.slice(before)).toEqual([]);
    });
  });

  it('does not leak post-alarm context messages from an earlier alarm into a subsequent alarm', async () => {
    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    fake.emit(['ALARM:2', '[MSG:ERR: Soft limit on X target:705.000]']);
    await until(() => api.lastAlarm.value?.code === 2 && api.lastAlarm.value.messages.length > 0);
    fake.emit(['ALARM:1', '[MSG:ERR: Limit switch tripped for X]']);
    await until(() => api.lastAlarm.value?.code === 1 && api.lastAlarm.value.messages.length > 0);
    expect(api.lastAlarm.value?.messages).toEqual(['ERR: Limit switch tripped for X']);
  });
});

describe('overrideSteps', () => {
  const bytes = { reset: Realtime.feedOvrReset, p10: 1, m10: 2, p1: 3, m1: 4 };
  it('resets and steps to the target', () => {
    expect(overrideSteps(123, bytes)).toEqual([Realtime.feedOvrReset, 1, 1, 3, 3, 3]);
    expect(overrideSteps(85, bytes)).toEqual([Realtime.feedOvrReset, 2, 4, 4, 4, 4, 4]);
    expect(overrideSteps(5, bytes).filter(b => b === 2)).toHaveLength(9);
  });

  it('throws RangeError on non-finite override targets instead of looping forever', () => {
    expect(() => overrideSteps(Number.NaN, bytes)).toThrow(RangeError);
    expect(() => overrideSteps(Number.POSITIVE_INFINITY, bytes)).toThrow(RangeError);
    expect(() => overrideSteps(Number.NEGATIVE_INFINITY, bytes)).toThrow(RangeError);
  });
});

describe('workOffsetCommand, probeZ, and stale protocol guards', () => {
  it('rejects non-finite coordinates and invalid probe parameters with RangeError before sending G-code', async () => {
    expect(() => workOffsetCommand({ x: Number.NaN, y: 0 })).toThrow(RangeError);
    expect(() => workOffsetCommand({ x: 0, y: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => workOffsetCommand({ x: 0, y: 0 }, -1)).toThrow(RangeError);

    const fake = new FakeFluidnc('v4');
    const api = await connected(fake);
    fake.pushStatus();
    await until(() => api.status.value?.workKnown === true);
    const before = fake.received.length;
    await expect(api.setWorkspaceXYZero(Number.NaN, 10)).rejects.toThrow(RangeError);
    await expect(api.setWorkspaceXYZero(10, Number.NEGATIVE_INFINITY)).rejects.toThrow(RangeError);
    await expect(api.probeZ({ plateThickness: -0.5, maxTravel: 50, feed: 100 })).rejects.toThrow(RangeError);
    await expect(api.probeZ({ plateThickness: Number.NaN, maxTravel: 50, feed: 100 })).rejects.toThrow(RangeError);
    await expect(api.probeZ({ plateThickness: 0.5, maxTravel: 0, feed: 100 })).rejects.toThrow(RangeError);
    await expect(api.probeZ({ plateThickness: 0.5, maxTravel: 50, feed: -10 })).rejects.toThrow(RangeError);
    expect(fake.received.slice(before)).toEqual([]);
    fake.wco.z = -12;
    fake.pushStatus();
    await until(() => api.zZeroedAt.value !== null);
  });

  it('ignores stale protocol events and skips post-await home mutations after reconnect', async () => {
    const fake1 = new FakeFluidnc('v4');
    const fake2 = new FakeFluidnc('v4');
    (fake2 as { host: string }).host = '192.168.1.21';
    const api = new CncApi(function (url: string) {
      return new (url.includes(fake2.host) ? fake2 : fake1).WebSocket(url);
    } as unknown as typeof WebSocket);
    apis.push(api);
    api.connect(fake1.host);
    await until(() => api.connection.value === 'connected');

    const stale = (api as unknown as { protocol: FluidncProtocol }).protocol;
    let resolveHome!: (lines: string[]) => void;
    const origSend = stale.send.bind(stale);
    vi.spyOn(stale, 'send').mockImplementation((l, o) => (l === '$H' ? new Promise(r => (resolveHome = r)) : origSend(l, o)));
    const homing = api.home();
    await until(() => typeof resolveHome === 'function');

    api.connect(fake2.host);
    await until(() => api.connection.value === 'connected' && api.host.value === fake2.host);
    const consoleBefore = api.consoleLines.value.length;
    ['<Alarm|MPos:99,99,99|FS:0,0>', 'ALARM:1', '[MSG:stale msg]', '[GC:G0 G59 G21 G90]', '[G59:77,88,0]', 'Grbl 4.1 [FluidNC]'].forEach(
      l => (stale as unknown as { onLine: (line: string) => void }).onLine(l)
    );
    resolveHome(['ok']);
    await homing;
    expect([api.homed.value, api.alarm.value, api.lastMessage.value, api.modals.value.has('G59')]).toEqual([false, null, null, false]);
    expect(api.coordinateOffsets.value.get('G59')?.x).not.toBe(77);
    expect(api.consoleLines.value.slice(consoleBefore).some(l => l.text.includes('stale'))).toBe(false);
  });
});
