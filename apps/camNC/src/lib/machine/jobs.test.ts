import { afterEach, describe, expect, it, vi } from 'vitest';
import { rememberExecutionProgram } from './executionProgram';
import type { InterruptedJob } from './jobRecovery';
import { prepareResume, runningJobTitle } from './jobs';

const apiState = vi.hoisted(() => ({
  travel: {
    x: { min: 0, max: 300, softLimits: true },
    y: { min: 0, max: 300, softLimits: true },
    z: { min: -97, max: 3, softLimits: true },
  } as {
    x: { min: number; max: number; softLimits: boolean } | null;
    y: { min: number; max: number; softLimits: boolean } | null;
    z: { min: number; max: number; softLimits: boolean } | null;
  } | null,
  status: {
    mpos: { x: 10, y: 10, z: 2 },
    wco: { x: 0, y: 0, z: -40 },
  } as {
    mpos: { x: number; y: number; z: number };
    wco: { x: number; y: number; z: number };
  } | null,
}));

vi.mock('@/lib/fluidnc/machine', () => ({
  getCncApi: () => ({
    travel: { value: apiState.travel },
    status: { value: apiState.status },
  }),
}));

afterEach(() => {
  apiState.travel = {
    x: { min: 0, max: 300, softLimits: true },
    y: { min: 0, max: 300, softLimits: true },
    z: { min: -97, max: 3, softLimits: true },
  };
  apiState.status = {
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
    apiState.travel = null;
    apiState.status = { mpos: { x: 10, y: 10, z: 2 }, wco: { x: 0, y: 0, z: -40 } };
    // safeZMachine = mpos.z = 2 => maxWorkZ = 42; restart Z = 42 leaves zero headroom.
    const job = makeJob('G21 G90 G17\nG0 X10 Y10 Z42\nG1 Z40 F300\n');
    const resume = prepareResume(job, 2);
    const preamble = resume.gcode.split('\n').slice(0, resume.preambleLines);
    expect(preamble.some(l => l.startsWith('G0 Z'))).toBe(false);
    expect(preamble).toContain('G1 Z42 F300');
  });
});
