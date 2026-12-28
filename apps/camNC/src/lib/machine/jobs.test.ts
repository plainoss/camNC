import { useCamMachine } from '@/cam/machine/camMachine';
import { useDepthView } from '@/visualize/depthViewStore';
import { parseGCode, type ParsedToolpath } from '@/visualize/gcodeParsing';
import type { StateCreator } from 'zustand';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { rememberExecutionProgram } from './executionProgram';
import type { InterruptedJob } from './jobRecovery';
import { prepareResume, runResume, runningJobTitle, uploadAndRun, useJobChecklist } from './jobs';

const apiState = vi.hoisted(() => {
  const travel = {
    x: { min: 0, max: 300, softLimits: true },
    y: { min: 0, max: 300, softLimits: true },
    z: { min: -97, max: 3, softLimits: true },
  } as {
    x: { min: number; max: number; softLimits: boolean } | null;
    y: { min: number; max: number; softLimits: boolean } | null;
    z: { min: number; max: number; softLimits: boolean } | null;
  } | null;
  const status = {
    state: 'Idle' as const,
    mpos: { x: 10, y: 10, z: 2 },
    wco: { x: 0, y: 0, z: -40 },
  } as {
    state?: 'Idle';
    mpos: { x: number; y: number; z: number };
    wco: { x: number; y: number; z: number };
  } | null;

  const mockApi = {
    host: { value: 'jobs-test' },
    isConnected: { value: true },
    state: { value: 'Idle' as string | null },
    homed: { value: true },
    zZeroedAt: { value: 1000 as number | null },
    currentZero: { value: null as { x: number; y: number; z: number } | null },
    jobProgress: { value: null as unknown },
    jobStartedAt: { value: null as unknown },
    zInvalidatedReason: { value: null as string | null },
    ensureTravel: vi.fn(),
    uploadGcode: vi.fn(async () => {}),
    runFile: vi.fn(async () => {}),
    getCurrentZero: vi.fn(async () => mockApi.currentZero.value ?? mockApi.status.value?.wco ?? null),
    travel: { value: travel },
    status: { value: status },
  };
  return mockApi;
});

const storeState = vi.hoisted(() => ({
  toolpath: null as ParsedToolpath | { gcode: string } | null,
  toolpathName: 'test-job.nc' as string | null,
  toolpathOffset: { x: 0, y: 0, z: 0 },
  stockHeight: 12,
  toolDiameter: 3.175,
  setIsToolpathDragging: () => {},
  setToolpathOffset: () => {},
}));

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  const useEffect = () => {};
  const useSyncExternalStore = (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot();
  return {
    ...actual,
    default: { ...actual, useEffect, useSyncExternalStore },
    useEffect,
    useSyncExternalStore,
  };
});

vi.mock('zustand', async importOriginal => {
  const actual = await importOriginal<typeof import('zustand')>();
  const makeBound = <T>(initializer: StateCreator<T, [], []>) => {
    const store = actual.createStore<T>(initializer);
    const useBound = (selector: (s: T) => unknown = s => s) => selector(store.getState());
    return Object.assign(useBound, store);
  };
  return {
    ...actual,
    create: <T>(initializer?: StateCreator<T, [], []>) =>
      initializer ? makeBound(initializer) : (fn: StateCreator<T, [], []>) => makeBound(fn),
  };
});

vi.mock('@/lib/demo/demo-storage', () => {
  const mem = new Map<string, string>();
  return {
    demoStorage: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => mem.set(k, v),
      removeItem: (k: string) => mem.delete(k),
    },
  };
});

const jobRecordState = vi.hoisted(() => ({ stored: null as unknown }));

vi.mock('./jobRecord', async importOriginal => {
  const actual = await importOriginal<typeof import('./jobRecord')>();
  return {
    ...actual,
    readJobRecordHead: vi.fn(async () => ({ record: jobRecordState.stored, stored: jobRecordState.stored })),
    saveJobRecordAtHead: vi.fn(async (_head: unknown, next: unknown) => {
      jobRecordState.stored = next;
      return true;
    }),
    invalidateJobRecovery: vi.fn(async () => {
      jobRecordState.stored = null;
    }),
    clearJobRecord: vi.fn(async () => {
      jobRecordState.stored = null;
    }),
  };
});

vi.mock('@/store/store', () => ({
  useStore: Object.assign((selector: (s: typeof storeState) => unknown) => selector(storeState), {
    getState: () => storeState,
  }),
  getMachineBounds: () => null,
  useIsCameraReady: () => false,
}));

vi.mock('@wbcnc/ui/components/sonner', () => ({
  toast: { error: vi.fn(), promise: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/fluidnc/machine', () => ({
  getExistingCncApi: () => null,
  getCncApi: () => apiState,
}));

beforeAll(async () => {
  await vi.dynamicImportSettled();
});

afterEach(() => {
  jobRecordState.stored = null;
  useCamMachine.setState(useCamMachine.getInitialState(), true);
  useDepthView.setState({ zeroAt: null });
  vi.clearAllMocks();
  apiState.isConnected.value = true;
  apiState.state.value = 'Idle';
  apiState.homed.value = true;
  apiState.zZeroedAt.value = 1000;
  apiState.currentZero.value = null;
  apiState.jobProgress.value = null;
  apiState.jobStartedAt.value = null;
  apiState.zInvalidatedReason.value = null;
  storeState.toolpath = null;
  storeState.stockHeight = 12;
  storeState.toolpathOffset = { x: 0, y: 0, z: 0 };
  apiState.travel.value = {
    x: { min: 0, max: 300, softLimits: true },
    y: { min: 0, max: 300, softLimits: true },
    z: { min: -97, max: 3, softLimits: true },
  };
  apiState.status.value = {
    state: 'Idle',
    mpos: { x: 10, y: 10, z: 2 },
    wco: { x: 0, y: 0, z: -40 },
  };
});

describe('runningJobTitle', () => {
  it('names a job camNC uploaded after the toolpath it was started from', () => {
    rememberExecutionProgram('camnc.gcode', 'G21');
    expect(runningJobTitle('/sd/camnc.gcode', 'regal Board A side B · ⌀6.gcode')).toBe('regal Board A side B · ⌀6');
    rememberExecutionProgram('camnc-resume.gcode', 'G21');
    expect(runningJobTitle('/sd/camnc-resume.gcode', 'part.nc (from line 12)')).toBe('part.nc (from line 12)');
  });

  it('falls back to the SD file name', () => {
    expect(runningJobTitle('/sd/camnc.gcode', null)).toBe('camnc');
    expect(runningJobTitle('/sd/other.gcode', 'regal Board A · ⌀6.gcode')).toBe('other');
    expect(runningJobTitle(undefined, 'x.gcode')).toBeUndefined();
  });
});

describe('prepareResume', () => {
  const makeJob = (gcode: string): InterruptedJob =>
    ({
      reason: 'Power lost',
      record: {
        host: 'cnc.local',
        sdFile: 'camnc.gcode',
        gcode,
        toolpathName: 'high-z.nc',
        toolpathOffset: { x: 0, y: 0, z: 0 },
        stockHeight: 20,
        toolDiameter: 3.175,
        wco: { x: 0, y: 0, z: -40 },
        startedAt: 1000,
        homed: true,
        zZeroedAt: 1000,
      },
      progress: {
        host: 'cnc.local',
        file: '/sd/camnc.gcode',
        percent: 50,
        mpos: { x: 10, y: 10, z: 1 },
        wco: { x: 0, y: 0, z: -40 },
        at: 2000,
      },
    }) as InterruptedJob;

  it('clamps plunge approach Z using safeZMachine, travel.z.max, and wco.z so high-Z resumes stay within travel', () => {
    // safeZMachine = travel.z.max - 1 = 2; wco.z = -40 => maxWorkZ = 42.
    // Restarting at Z=41 would otherwise plunge from 41 + 2 = 43 (machine Z=3) or Z=42.5 -> Z=44.5 (ALARM:2).
    const job = makeJob('G21 G90 G17\nG0 X10 Y10 Z41\nG1 Z40 F300\n');
    const resume = prepareResume(job, 2);
    const preamble = resume.gcode.split('\n').slice(0, resume.preambleLines);
    expect(preamble).toContain('G0 Z42');
    expect(preamble).toContain('G1 Z41 F300');
    expect(resume.travel?.ok).toBe(true);
    expect(resume.travel?.blocking).toBeFalsy();
  });

  it('omits G0 Z approach when restart Z is already at maxWorkZ and falls back to safeZMachine when travel is null', () => {
    apiState.travel.value = null;
    apiState.status.value = { mpos: { x: 10, y: 10, z: 2 }, wco: { x: 0, y: 0, z: -40 } };
    // safeZMachine = mpos.z = 2 => maxWorkZ = 42; restart Z = 42 leaves zero headroom.
    const job = makeJob('G21 G90 G17\nG0 X10 Y10 Z42\nG1 Z40 F300\n');
    const resume = prepareResume(job, 2);
    const preamble = resume.gcode.split('\n').slice(0, resume.preambleLines);
    expect(preamble.some(l => l.startsWith('G0 Z'))).toBe(false);
    expect(preamble).toContain('G1 Z42 F300');
  });

  it('does not trigger false unknown-position or deep-pass approachZ rapid-in-stock warnings on safe resumes', () => {
    const deepJob = makeJob(
      ['G21 G90 G17', 'M3 S15000', 'G0 X0 Y0 Z5', 'G1 Z-1 F300', 'G1 X20 F1200', 'G1 Z-8 F300', 'G1 X40 F1200', 'G0 Z5', 'M5'].join('\n')
    );
    deepJob.record.stockHeight = 12;
    const resume = prepareResume(deepJob, 6);
    const preamble = resume.gcode.split('\n').slice(0, resume.preambleLines);
    // Deep pass approachZ = -8 + 2 = -6 <= 0 is an intentional in-pocket plunge approach, not a rapid-in-stock hazard.
    expect(preamble).toContain('G0 Z-6');
    expect(resume.safetyIssues).toEqual([]);
    expect(resume.safetyBlocking).toBe(false);
  });

  it('infers zeroAt=bottom from the original full gcode even when the resumed tail stays below stockHeight', () => {
    const bottomJob = makeJob(
      [
        'G21 G90 G17',
        'M3 S15000',
        'G0 X0 Y0 Z25', // above 20mm stock -> Z0 = bottom
        'G1 Z10 F300',
        'G1 X20 F1200',
        'G1 Z2 F300',
        'G0 X40 Z10', // rapid at Z10 inside 20mm stock!
        'G1 X60 F1200',
        'M5',
      ].join('\n')
    );
    bottomJob.record.stockHeight = 20;
    // Tail from line 6 onward never exceeds Z10 <= 20, yet full-program inference gives zeroAt='bottom' and catches Z10 rapid.
    const unsafeResume = prepareResume(bottomJob, 5);
    expect(unsafeResume.zeroAt).toBe('bottom');
    expect(unsafeResume.safetyBlocking).toBe(true);
    expect(unsafeResume.safetyIssues).toContainEqual(expect.objectContaining({ id: 'rapid-in-stock', severity: 'error' }));

    // Safe Z0=bottom tail (all cuts, no low rapid) passes cleanly with zeroAt='bottom'.
    const safeBottom = makeJob(
      ['G21 G90 G17', 'M3 S15000', 'G0 X0 Y0 Z25', 'G1 Z10 F300', 'G1 X20 F1200', 'G1 Z2 F300', 'G1 X40 F1200', 'M5'].join('\n')
    );
    safeBottom.record.stockHeight = 20;
    const safeResume = prepareResume(safeBottom, 6);
    expect(safeResume.zeroAt).toBe('bottom');
    expect(safeResume.safetyIssues).toEqual([]);
    expect(safeResume.safetyBlocking).toBe(false);
  });

  it.each([
    ['inch units (G20)', ['G20 G90 G17', 'M3 S15000', 'G0 X0 Y0 Z1', 'G1 Z-0.1 F10', 'G1 X1 F20', 'M5'].join('\n'), 4],
    [
      'rapid inside stock',
      ['G21 G90 G17', 'M3 S15000', 'G0 X0 Y0 Z5', 'G1 Z-2 F300', 'G1 X20 F1200', 'G0 X40 Z-1', 'G1 X50 F1200', 'M5'].join('\n'),
      4,
    ],
    ['excessive feed in continuation', ['G21 G90 G17', 'M3 S15000', 'G0 X0 Y0 Z5', 'G1 Z-2 F300', 'G1 X20 F25000', 'M5'].join('\n'), 4],
    ['excessive plunge feed in preamble', ['G21 G90 G17', 'M3 S15000', 'G0 X0 Y0 Z5', 'G1 Z-2 F25000', 'G1 X20 F1200', 'M5'].join('\n'), 4],
    ['spindle stopped mid-cut', ['G21 G90 G17', 'M3 S15000', 'G0 X0 Y0 Z5', 'G1 Z-2 F300', 'M5', 'G1 X20 F1200'].join('\n'), 5],
    [
      '>127-byte UTF-8 continuation line',
      ['G21 G90 G17', 'M3 S15000', 'G0 X0 Y0 Z5', 'G1 Z-2 F300', `G1 X20 F1200 (${'ä'.repeat(65)})`, 'M5'].join('\n'),
      4,
    ],
  ])('runResume rejects %s before receipt, upload, or setup mutation', async (_label, gcode, line) => {
    const job = makeJob(gcode);
    job.record.host = apiState.host.value;
    job.record.stockHeight = 20;
    const beforeToolpath = storeState.toolpath;

    await expect(runResume(job, line)).rejects.toThrow(/Cannot run program/);
    expect(apiState.uploadGcode).not.toHaveBeenCalled();
    expect(apiState.runFile).not.toHaveBeenCalled();
    expect(jobRecordState.stored).toBeNull();
    expect(storeState.toolpath).toBe(beforeToolpath);
    expect(useCamMachine.getState().preparingRun).toBe(false);
  });
});

describe('zeroAt override in useJobChecklist and startProgram', () => {
  // Guessed zeroAt is 'bottom' (min.z=2 >= -0.5, max.z=15 > 12), where G0 Z8 is a rapid inside 12mm stock.
  const guessedBottomRapidAtZ8 = 'G21 G90\nM3 S12000\nG0 X0 Y0 Z15\nG0 X10 Y10 Z8\nG1 Z2 F400\nG1 X30 F1000\nM5';
  // Guessed zeroAt is 'top' (max.z=8 <= 12), where G0 X10 Y10 Z8 is safe for Z0=top but rapid-in-stock for Z0=bottom.
  const guessedTopRapidAtZ8 = 'G21 G90\nM3 S12000\nG0 X0 Y0 Z8\nG0 X10 Y10 Z8\nG1 Z2 F400\nG1 X20 F1000\nM5';

  it('useJobChecklist honors useDepthView zeroAt override while keeping zeroAt=null default invariant', () => {
    expect(useJobChecklist()).toEqual([]);

    storeState.stockHeight = 12;
    storeState.toolpath = parseGCode(guessedBottomRapidAtZ8);

    // Default (zeroAt === null): guessed 'bottom' flags rapid-in-stock as blocking.
    let safetyItem = useJobChecklist().find(i => i.id === 'program-safety');
    expect(safetyItem).toMatchObject({ id: 'program-safety', ok: false, blocking: true });

    // User overrides to 'top': rapid at Z8 is above stock top (Z0), so safety block clears.
    useDepthView.getState().setZeroAt('top');
    expect(useJobChecklist().find(i => i.id === 'program-safety')).toBeUndefined();

    // Guessed 'top' overridden to 'bottom' catches rapid at Z8 inside 12mm stock.
    useDepthView.getState().setZeroAt(null);
    storeState.toolpath = parseGCode(guessedTopRapidAtZ8);
    expect(useJobChecklist().find(i => i.id === 'program-safety')).toBeUndefined();

    useDepthView.getState().setZeroAt('bottom');
    safetyItem = useJobChecklist().find(i => i.id === 'program-safety');
    expect(safetyItem).toMatchObject({ id: 'program-safety', ok: false, blocking: true });
  });

  it('startProgram (uploadAndRun) honors useDepthView zeroAt override and preserves partial { gcode } guard', async () => {
    storeState.stockHeight = 12;
    storeState.toolpath = parseGCode(guessedBottomRapidAtZ8);

    // Default (zeroAt === null): guessed 'bottom' blocks before upload/run.
    await expect(uploadAndRun()).rejects.toThrow(/Cannot run program/);
    expect(apiState.uploadGcode).not.toHaveBeenCalled();
    expect(apiState.runFile).not.toHaveBeenCalled();

    // Override to 'top': same program is safe and runs.
    useDepthView.getState().setZeroAt('top');
    await uploadAndRun();
    expect(apiState.uploadGcode).toHaveBeenCalledOnce();
    expect(apiState.runFile).toHaveBeenCalledOnce();

    vi.clearAllMocks();

    // Guessed 'top' overridden to 'bottom': blocks before upload/run.
    useDepthView.getState().setZeroAt(null);
    storeState.toolpath = parseGCode(guessedTopRapidAtZ8);
    await uploadAndRun();
    expect(apiState.runFile).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    useDepthView.getState().setZeroAt('bottom');
    await expect(uploadAndRun()).rejects.toThrow(/Cannot run program/);
    expect(apiState.uploadGcode).not.toHaveBeenCalled();
    expect(apiState.runFile).not.toHaveBeenCalled();

    // Partial { gcode } mock without getBounds() still works safely with zeroAt=null and explicit override.
    useDepthView.getState().setZeroAt(null);
    storeState.toolpath = { gcode: guessedBottomRapidAtZ8 };
    await expect(uploadAndRun()).rejects.toThrow(/Cannot run program/);
    useDepthView.getState().setZeroAt('top');
    await uploadAndRun();
    expect(apiState.runFile).toHaveBeenCalledOnce();
  });
});
