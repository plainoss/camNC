import { settled } from '@/test/settled';
import { useStore } from '@/store/store';
import { parseGCode } from '@/visualize/gcodeParsing';
import type { ViewMode } from '@/visualize/viewModes';
import { cleanup, render, screen } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { Box2, Vector2, Vector3 } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Route } from './2DView';

const routerState = vi.hoisted(() => ({
  view: 'top' as ViewMode,
  navigate: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({
    options,
    useNavigate: () => routerState.navigate,
    useSearch: (opts?: { select?: (s: { view?: ViewMode }) => unknown }) =>
      opts?.select ? opts.select({ view: routerState.view }) : { view: routerState.view },
  }),
  Navigate: () => null,
}));

vi.mock('@/scene/PresentCanvas', () => ({ PresentCanvas: () => <div data-testid="present-canvas" /> }));
vi.mock('@/components/machine/MachineDock', () => ({ MachineDock: () => null }));
vi.mock('@/cam/machine/CamMachineHeader', () => ({
  CamMachineHeader: ({ tools, actions }: { tools?: ReactNode; actions?: ReactNode }) => (
    <header>
      {tools}
      {actions}
    </header>
  ),
}));
vi.mock('@/cam/machine/CamBedEditor', () => ({ CamBedEditor: () => null }));
vi.mock('@/cam/machine/CamTopViewShow', () => ({ CamTopViewShow: () => null }));
vi.mock('@/visualize/DepthInspector', () => ({
  DepthPanel: () => <div data-testid="depth-panel" />,
  DepthHoverReadout: () => null,
  DepthScene: () => null,
  kDepthSceneBackground: '#161b24',
}));
vi.mock('@/visualize/JobFollowControl', () => ({ JobFollowControl: () => <div data-testid="job-follow" /> }));
vi.mock('@/visualize/stockSim/SimTimeline', () => ({ SimTimeline: () => null }));
vi.mock('@/visualize/toolbar/VisualizeToolbar', () => ({ VisualizeToolbar: () => null }));
vi.mock('@/visualize/toolbar/ViewSwitcher', () => ({ ViewSwitcher: () => null }));
vi.mock('@/lib/demo/DemoBanner', () => ({ DemoBanner: () => null }));
vi.mock('@/hooks/useDepthBlendWorker', () => ({ DepthBlendWorker: () => null }));
vi.mock('@/hooks/useInitToolpathOffset', () => ({ useInitToolpathOffset: () => {} }));
vi.mock('@/hooks/useAutoScanMarkers', () => ({ useAutoScanMarkers: () => {} }));

const View2D = (Route as unknown as { options: { component: ComponentType } }).options.component;

beforeEach(() => {
  routerState.view = 'top';
  vi.clearAllMocks();
  useStore.setState({
    ...useStore.getInitialState(),
    machineBounds: new Box2(new Vector2(0, 0), new Vector2(1000, 1000)),
    toolpathOffset: new Vector3(10, 10, 0),
    stockHeight: 18,
  });
});

afterEach(() => {
  cleanup();
  useStore.setState(useStore.getInitialState(), true);
});

describe('2DView safety HUD banner', () => {
  it('renders no role="alert" banner for a clean toolpath', async () => {
    useStore.setState({
      toolpath: parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG1 Z-2 F400\nG1 X50 F1000\nG0 Z5\nM5'),
    });
    render(<View2D />);
    await settled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders a role="alert" safety banner for G20 inch toolpaths in both top and 3d views', async () => {
    useStore.setState({
      toolpath: parseGCode('G20 G90\nG0 X0 Y0 Z1\nG1 X2 F10'),
    });
    const { rerender } = render(<View2D />);
    await settled();
    expect(screen.getByRole('alert').textContent).toContain('G20');
    expect(screen.queryByRole('status')).toBeNull();

    routerState.view = '3d';
    rerender(<View2D />);
    await settled();
    expect(screen.getByRole('alert').textContent).toContain('G20');
    expect(screen.getByTestId('depth-panel')).toBeTruthy();
    expect(screen.getByTestId('job-follow')).toBeTruthy();
  });

  it('keeps role="alert" safety banner distinct from the Outside bed role="status" pill', async () => {
    useStore.setState({
      toolpath: parseGCode('G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG0 X20 Y20 Z-2\nG1 X50 F800\nM5'),
      toolpathOffset: new Vector3(990, 990, 0),
    });
    render(<View2D />);
    await settled();
    const alert = screen.getByRole('alert');
    const status = screen.getByRole('status');
    expect(alert.textContent).toContain('inside the stock');
    expect(status.textContent).toContain('Outside bed');
    expect(alert).not.toBe(status);
  });
});
