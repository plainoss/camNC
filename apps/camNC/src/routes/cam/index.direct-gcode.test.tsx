import { useCamMachine } from '@/cam/machine/camMachine';
import { pickFile, useOpenFile } from '@/visualize/useOpenFile';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Route } from './index';

const navigate = vi.hoisted(() => vi.fn());
const locked = vi.hoisted(() => ({ value: false }));
const openFileMock = vi.hoisted(() => vi.fn(async () => true));
const pickFileMock = vi.hoisted(() => vi.fn(async () => new File(['G0 X0 Y0'], 'part.gcode') as File | null));
const leave = vi.hoisted(() => vi.fn());
const toastInfo = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(() => ({
  bounds: {} as object | null,
}));
const camMachineState = vi.hoisted(() => ({
  jobId: 'active-job' as string | null,
  leave,
}));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
  useNavigate: () => navigate,
  useSearch: () => ({}),
}));

vi.mock('@/cam/camQueries', () => ({
  camKeys: { jobs: ['cam', 'jobs'] },
  useCamJobs: () => ({ data: [], isLoading: false }),
}));

vi.mock('@/cam/machine/camMachine', () => ({
  isManufacturingLocked: () => locked.value,
  useCamMachine: Object.assign((selector: (s: typeof camMachineState) => unknown) => selector(camMachineState), {
    getState: () => camMachineState,
  }),
}));

vi.mock('@/store/store', () => ({
  selectMachineBounds: (s: typeof storeState) => s.bounds,
  useStore: (selector: (s: typeof storeState) => unknown) => selector(storeState),
}));

vi.mock('@/visualize/useOpenFile', async importOriginal => ({
  ...(await importOriginal<typeof import('@/visualize/useOpenFile')>()),
  pickFile: pickFileMock,
  useOpenFile: () => openFileMock,
}));

vi.mock('@/components/page-header', () => ({ PageHeader: () => null }));
vi.mock('@/cam/agent/AgentInbox', () => ({ AgentInbox: () => null }));
vi.mock('@/cam/MachineReadinessStrip', () => ({ MachineReadinessStrip: () => null }));
vi.mock('@wbcnc/ui/components/sonner', () => ({
  toast: { info: toastInfo, error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

const ProjectsPage = (Route as unknown as { options: { component: ComponentType } }).options.component;

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <ProjectsPage />
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  locked.value = false;
  storeState.bounds = {};
  camMachineState.jobId = 'active-job';
  openFileMock.mockImplementation(async () => true);
  pickFileMock.mockImplementation(async () => new File(['G0 X0 Y0'], 'part.gcode'));
  void useCamMachine;
  void pickFile;
  void useOpenFile;
});

describe('Projects page direct G-code shortcut', () => {
  it('blocks opening direct G-code while a manufacturing job is locked', async () => {
    locked.value = true;
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Open G-code…' }));

    await waitFor(() => expect(toastInfo).toHaveBeenCalled());
    expect(pickFileMock).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('picks only G-code files, leaves active CAM job state when unlocked, and navigates to /visualize/2DView', async () => {
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Open G-code…' }));

    await waitFor(() => expect(pickFileMock).toHaveBeenCalledWith('.gcode,.nc,.ngc,.tap,.txt'));
    expect(leave).toHaveBeenCalledTimes(1);
    expect(openFileMock).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({ to: '/visualize/2DView' });
  });

  it('does not leave CAM job or navigate when user cancels file picking or G-code load returns false', async () => {
    pickFileMock.mockResolvedValueOnce(null);
    renderPage();

    fireEvent.click(screen.getByRole('button', { name: 'Open G-code…' }));

    await waitFor(() => expect(pickFileMock).toHaveBeenCalledTimes(1));
    expect(leave).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();

    openFileMock.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: 'Open G-code…' }));

    await waitFor(() => expect(openFileMock).toHaveBeenCalledTimes(1));
    expect(leave).toHaveBeenCalledTimes(1);
    expect(navigate).not.toHaveBeenCalled();
  });
});
