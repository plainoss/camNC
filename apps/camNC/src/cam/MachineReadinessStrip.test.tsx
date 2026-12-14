import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Box2, Vector2 } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MachineReadinessStrip } from './MachineReadinessStrip';

const state = vi.hoisted(() => ({
  connection: 'disconnected' as 'disconnected' | 'connected',
  machineBounds: null as Box2 | null,
  probePlateThickness: null as number | null,
  cameraReady: false,
}));

vi.mock('@/lib/fluidnc/machine', () => ({
  getCncApi: () => ({ connection: { value: state.connection } }),
}));

vi.mock('@/store/store', () => ({
  selectMachineBounds: (s: { machineBounds: typeof state.machineBounds }) => s.machineBounds,
  isCameraReady: () => state.cameraReady,
  useStore: (selector: (s: unknown) => unknown) =>
    selector({
      machineBounds: state.machineBounds,
      machinePrefs: { probePlateThickness: state.probePlateThickness },
      camSources: state.cameraReady ? { cam1: { enabled: true } } : {},
    }),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

afterEach(() => {
  cleanup();
  state.connection = 'disconnected';
  state.machineBounds = null;
  state.probePlateThickness = null;
  state.cameraReady = false;
});

describe('MachineReadinessStrip', () => {
  it('renders unconfigured defaults when disconnected without saved bed bounds or probe thickness', () => {
    render(<MachineReadinessStrip />);
    expect(screen.getByText('Controller offline')).toBeTruthy();
    expect(screen.getByText('Bed: Default bed — unconfirmed')).toBeTruthy();
    expect(screen.getByText('Probe: not set')).toBeTruthy();
    expect(screen.getByText('Camera: optional')).toBeTruthy();
  });

  it('renders configured bounds, 0 mm probe thickness, and connected/camera-ready status', () => {
    state.connection = 'connected';
    state.machineBounds = new Box2(new Vector2(0, 0), new Vector2(750, 580));
    state.probePlateThickness = 0;
    state.cameraReady = true;

    render(<MachineReadinessStrip />);
    expect(screen.getByText('FluidNC connected')).toBeTruthy();
    expect(screen.getByText('Bed: 750 × 580 mm')).toBeTruthy();
    expect(screen.getByText('Probe: 0 mm')).toBeTruthy();
    expect(screen.getByText('Camera ready')).toBeTruthy();
  });

  it('renders non-zero probe plate thickness when set', () => {
    state.probePlateThickness = 19;
    render(<MachineReadinessStrip />);
    expect(screen.getByText('Probe: 19 mm')).toBeTruthy();
  });
});
