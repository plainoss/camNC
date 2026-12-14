import { getCncApi } from '@/lib/fluidnc/machine';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlarmCard } from './AlarmCard';

beforeAll(() => {
  const api = getCncApi();
  vi.spyOn(api.isConnected, 'value', 'get').mockReturnValue(true);
  vi.spyOn(api.state, 'value', 'get').mockReturnValue('Alarm');
});

beforeEach(() => {
  const api = getCncApi();
  api.homed.value = true;
  api.lastAlarm.value = null;
});

afterEach(() => {
  cleanup();
  const api = getCncApi();
  api.homed.value = false;
  api.lastAlarm.value = null;
});

describe('AlarmCard', () => {
  it('ranks Reset first and shows Position kept badge for a homed soft-limit alarm', () => {
    const api = getCncApi();
    api.lastAlarm.value = {
      code: 2,
      at: Date.now(),
      messages: ['INFO: Soft limit on X target:1230'],
      mpos: { x: 1200, y: 100, z: -5 },
      job: null,
    };

    render(<AlarmCard />);
    expect(screen.getByText('Position kept')).toBeTruthy();
    const buttons = screen.getAllByRole('button').map(b => b.textContent?.trim());
    expect(buttons.slice(0, 3)).toEqual(['Reset', 'Home all', 'Unlock']);
    expect(screen.getByRole('button', { name: 'Reset' }).className).toContain('bg-white');
    expect(screen.getByRole('list', { name: 'Recovery steps' }).textContent).toContain('Click Reset');
  });

  it('ranks Home all first and omits Position kept for a hard-limit alarm', () => {
    const api = getCncApi();
    api.lastAlarm.value = {
      code: 1,
      at: Date.now(),
      messages: ['Limit switch tripped for X'],
      mpos: { x: 0, y: 100, z: -5 },
      job: null,
    };

    render(<AlarmCard />);
    expect(screen.queryByText('Position kept')).toBeNull();
    const buttons = screen.getAllByRole('button').map(b => b.textContent?.trim());
    expect(buttons.slice(0, 3)).toEqual(['Home all', 'Reset', 'Unlock']);
    expect(screen.getByRole('button', { name: 'Home all' }).className).toContain('bg-white');
  });
});
