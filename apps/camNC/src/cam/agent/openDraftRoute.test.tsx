import { createPlateDocument } from '@wbcnc/cad';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteJob, getJob } from '../jobDb';
import { AgentDraftNotFoundError } from './agentApiClient';
import { Route } from '@/routes/cam/open.$draftId';

const authState = vi.hoisted(() => ({
  isLoaded: true,
  isSignedIn: false,
  getToken: async () => 'clerk-token',
}));
const navigateMock = vi.hoisted(() => vi.fn());
const paramsMock = vi.hoisted(() => ({ draftId: 'draft-abc' }));
const getDraftMock = vi.hoisted(() => vi.fn());
const updateDraftStatusMock = vi.hoisted(() => vi.fn());

vi.mock('@clerk/clerk-react', () => ({
  useAuth: () => authState,
  SignInButton: ({ children, forceRedirectUrl }: { children: ReactNode; forceRedirectUrl?: string }) => (
    <div data-testid="clerk-sign-in" data-redirect={forceRedirectUrl}>
      {children}
    </div>
  ),
}));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  useParams: () => paramsMock,
  useNavigate: () => navigateMock,
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

vi.mock('@/components/page-header', () => ({ PageHeader: ({ title }: { title: string }) => <header>{title}</header> }));

vi.mock('@/cam/agent/agentApiClient', async importOriginal => {
  const original = await importOriginal<typeof import('@/cam/agent/agentApiClient')>();
  return {
    ...original,
    createAgentApiClient: () => ({
      listDrafts: vi.fn(),
      getDraft: getDraftMock,
      updateDraftStatus: updateDraftStatusMock,
      requestBridgeTicket: vi.fn(),
    }),
  };
});

const OpenAgentDraftRoute = (Route as unknown as { options: { component: ComponentType } }).options.component;
const createdIds: string[] = [];

beforeEach(() => {
  authState.isLoaded = true;
  authState.isSignedIn = false;
  paramsMock.draftId = 'draft-abc';
  navigateMock.mockReset();
  getDraftMock.mockReset();
  updateDraftStatusMock.mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  cleanup();
  await Promise.all(createdIds.splice(0).map(id => deleteJob(id)));
});

function renderRoute() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <OpenAgentDraftRoute />
    </QueryClientProvider>
  );
}

describe('/cam/open/$draftId', () => {
  it('shows a sign-in prompt redirecting back when Clerk is signed out', () => {
    renderRoute();
    expect(screen.getByRole('heading', { name: 'Sign in to open chat design' })).toBeTruthy();
    const wrapper = screen.getByTestId('clerk-sign-in');
    expect(wrapper.getAttribute('data-redirect')).toBe('/cam/open/draft-abc');
    expect(getDraftMock).not.toHaveBeenCalled();
  });

  it('fetches, validates, imports the draft, and navigates to /cam/$jobId/design once signed in', async () => {
    authState.isSignedIn = true;
    const doc = createPlateDocument({ name: 'Corner Bracket' });
    getDraftMock.mockResolvedValue({
      id: 'draft-abc',
      sessionId: 'sess-bracket',
      mode: 'new',
      targetDocId: null,
      baseRevision: null,
      revisionSeq: 1,
      title: 'Corner Bracket',
      summary: 'Bracket',
      warnings: [],
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      document: doc,
      scriptSource: 'd => {}',
    });

    renderRoute();

    await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const navCall = navigateMock.mock.calls[0]![0] as { to: string; params: { jobId: string }; replace: boolean };
    createdIds.push(navCall.params.jobId);
    expect(navCall.to).toBe('/cam/$jobId/design');
    expect(navCall.replace).toBe(true);
    expect(updateDraftStatusMock).toHaveBeenCalledWith('draft-abc', 'opened');
    expect((await getJob(navCall.params.jobId))?.origin).toEqual({
      kind: 'agent',
      sessionId: 'sess-bracket',
      draftId: 'draft-abc',
    });
  }, 30_000);

  it('shows error recovery if the draft is missing or expired', async () => {
    authState.isSignedIn = true;
    getDraftMock.mockRejectedValue(new AgentDraftNotFoundError());

    renderRoute();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('missing or has expired');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to Projects' }).getAttribute('href')).toBe('/cam');
  });

  it('uses draft.title for job.name and document.name when the draft document is Untitled design', async () => {
    authState.isSignedIn = true;
    const doc = createPlateDocument({ name: 'Untitled design' });
    getDraftMock.mockResolvedValue({
      id: 'draft-dollhouse',
      sessionId: 'sess-dollhouse',
      mode: 'new',
      targetDocId: null,
      baseRevision: null,
      revisionSeq: 1,
      title: '10cm Dollhouse',
      summary: 'Dollhouse',
      warnings: [],
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      document: doc,
      scriptSource: 'd => {}',
    });

    renderRoute();

    await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const navCall = navigateMock.mock.calls[0]![0] as { params: { jobId: string } };
    createdIds.push(navCall.params.jobId);
    const saved = await getJob(navCall.params.jobId);
    expect(saved?.name).toBe('10cm Dollhouse');
    expect(saved?.design && saved.design.studios[0]?.draft.name).toBe('10cm Dollhouse');
  }, 30_000);
});
