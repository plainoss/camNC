import { signal } from '@preact/signals-react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MachinePanelContent } from './MachinePanelContent';

const h = vi.hoisted(() => ({
  api: null as unknown as {
    isConnected: { value: boolean };
    state: { value: string | null };
    firmware: { value: { version: string } | null };
    jobProgress: { value: { file: string; percent: number } | null };
    jobStartedAt: { value: number | null };
  },
}));

vi.mock('@/lib/fluidnc/machine', () => ({ getCncApi: () => h.api }));
vi.mock('@/lib/fluidnc/machine-support', () => ({ machineSupport: () => ({ supported: true }) }));
vi.mock('@/store/store', () => ({
  useStore: (selector: (s: { machine: { host: string } }) => unknown) => selector({ machine: { host: 'demo-machine.local' } }),
}));
vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: ReactNode }) => <a>{children}</a> }));
vi.mock('./ConfigView', () => ({ ConfigView: () => null }));
vi.mock('./ConsolePanel', () => ({ ConsolePanel: () => null }));
vi.mock('./controls', () => ({ PositionLine: () => null }));
vi.mock('./FileManager', () => ({ FileManager: () => null }));
vi.mock('./MachineStatusBar', () => ({
  ConnectionBadge: () => null,
  JobProgressBadge: () => null,
  MachineStateBadge: () => null,
  RealtimeButtons: () => null,
}));
vi.mock('./macros', () => ({ MacroManager: () => null }));
vi.mock('./SetupView', () => ({ SetupView: () => <div data-testid="setup-view" /> }));
vi.mock('./RunningView', () => ({ RunningView: () => <div data-testid="running-view" /> }));

function makeApi(state: string | null, jobProgress: { file: string; percent: number } | null = null) {
  return {
    isConnected: signal(true),
    state: signal(state),
    firmware: signal(null),
    jobProgress: signal(jobProgress),
    jobStartedAt: signal(jobProgress ? 1 : null),
  };
}

afterEach(() => {
  cleanup();
});

describe('MachinePanelContent Running tab guard', () => {
  it('disables the Running tab and stays in Setup when Idle with no active job', () => {
    h.api = makeApi('Idle', null);
    render(<MachinePanelContent />);

    const runningTab = screen.getByRole('tab', { name: 'Running' }) as HTMLButtonElement;
    expect(runningTab.disabled).toBe(true);
    expect(screen.getByTestId('setup-view')).toBeTruthy();
    expect(screen.queryByTestId('running-view')).toBeNull();

    fireEvent.click(runningTab);
    expect(screen.getByTestId('setup-view')).toBeTruthy();
    expect(screen.queryByTestId('running-view')).toBeNull();
  });

  it('enables Running when a job is active and returns to Setup when Idle again', () => {
    h.api = makeApi('Run', { file: '/sd/test.gcode', percent: 10 });
    const { rerender } = render(<MachinePanelContent />);

    const runningTab = screen.getByRole('tab', { name: 'Running' }) as HTMLButtonElement;
    expect(runningTab.disabled).toBe(false);
    expect(screen.getByTestId('running-view')).toBeTruthy();

    // User can inspect Setup while running, then transition back to Idle switches back to Setup.
    fireEvent.click(screen.getByRole('tab', { name: 'Setup' }));
    expect(screen.getByTestId('setup-view')).toBeTruthy();

    h.api.state.value = 'Idle';
    h.api.jobProgress.value = null;
    h.api.jobStartedAt.value = null;
    rerender(<MachinePanelContent />);
    expect((screen.getByRole('tab', { name: 'Running' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('setup-view')).toBeTruthy();
  });
});
