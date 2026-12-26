import { signal } from '@preact/signals-react';
import type { ConsoleLine, MachineTravel } from '@wbcnc/fluidnc';
import type { AlarmRecord } from '@/lib/machine/alarms';
import { cleanup, render, screen } from '@testing-library/react';
import { Box2, Vector2 } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlarmCard } from './AlarmCard';

const h = vi.hoisted(() => ({
  api: null as unknown as {
    isConnected: ReturnType<typeof signal<boolean>>;
    state: ReturnType<typeof signal<string | null>>;
    lastAlarm: ReturnType<typeof signal<AlarmRecord | null>>;
    travel: ReturnType<typeof signal<MachineTravel | null>>;
    consoleLines: ReturnType<typeof signal<ConsoleLine[]>>;
    softReset: ReturnType<typeof vi.fn>;
    home: ReturnType<typeof vi.fn>;
    unlock: ReturnType<typeof vi.fn>;
  },
  bounds: null as Box2 | null,
}));

vi.mock('@/lib/fluidnc/machine', () => ({ getCncApi: () => h.api, getExistingCncApi: () => h.api }));
vi.mock('@/lib/fluidnc/machineInstance', () => ({ getExistingCncApi: () => h.api }));
vi.mock('@/store/store', () => ({ useMachineBoundsOrNull: () => h.bounds }));

beforeEach(() => {
  h.bounds = null;
  h.api = {
    isConnected: signal(true),
    state: signal<string | null>('Alarm'),
    lastAlarm: signal<AlarmRecord | null>({
      code: 2,
      at: 1_700_000_000_000,
      messages: ['INFO: Soft limit on Z target:-102.500', 'INFO: ALARM: Soft Limit'],
      mpos: { x: 10, y: 20, z: -20 },
      job: { file: '/sd/part.gcode', percent: 12.5 },
    }),
    travel: signal<MachineTravel | null>({
      x: { min: 3, max: 1223, softLimits: true },
      y: { min: 3, max: 2443, softLimits: true },
      z: { min: -97, max: 3, softLimits: true },
    }),
    consoleLines: signal<ConsoleLine[]>([]),
    softReset: vi.fn(),
    home: vi.fn().mockResolvedValue([]),
    unlock: vi.fn().mockResolvedValue([]),
  };
});

afterEach(() => {
  cleanup();
});

describe('AlarmCard travel bounds', () => {
  it('explains Z soft-limit alarms using api.travel.value.z even when bounds is null', () => {
    render(<AlarmCard />);
    const card = screen.getByTestId('alarm-card');
    expect(card.textContent).toContain('outside the Z travel -97 to 3');
    expect(card.textContent).toContain('Move the Z zero at least 5.51 mm away from the minimum');
  });

  it('falls back to api.travel.value for X/Y when bounds is null, and handles both null safely', () => {
    h.api.lastAlarm.value = {
      code: 2,
      at: 1_700_000_000_000,
      messages: ['INFO: Soft limit on X target:1.500'],
      mpos: { x: 10, y: 20, z: -20 },
      job: null,
    };

    const { rerender } = render(<AlarmCard />);
    expect(screen.getByTestId('alarm-card').textContent).toContain('outside the X travel 3 to 1223');

    h.bounds = new Box2(new Vector2(0, 0), new Vector2(500, 600));
    rerender(<AlarmCard />);
    expect(screen.getByTestId('alarm-card').textContent).toContain('outside the X travel 0 to 500');

    h.bounds = null;
    h.api.travel.value = null;
    rerender(<AlarmCard />);
    const card = screen.getByTestId('alarm-card');
    expect(card.textContent).toContain('moved X to 1.5');
    expect(card.textContent).not.toContain('outside the X travel');
  });
});
