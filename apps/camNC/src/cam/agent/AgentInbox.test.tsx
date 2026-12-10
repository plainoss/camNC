import { createPlateDocument } from '@wbcnc/cad';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteJob, listJobs } from '../jobDb';
import type { AgentDraftDetail, AgentDraftSummary } from './agentApiClient';
import { resetAgentAuthSnapshot, setAgentAuthSnapshot } from './agentAuth';
import { AgentInbox } from './AgentInbox';

const navigateMock = vi.hoisted(() => vi.fn());
const listDraftsMock = vi.hoisted(() => vi.fn<() => Promise<AgentDraftSummary[]>>());
const getDraftMock = vi.hoisted(() => vi.fn<(id: string) => Promise<AgentDraftDetail>>());
const updateDraftStatusMock = vi.hoisted(() => vi.fn<(id: string, status: string) => Promise<void>>());

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateMock,
}));

vi.mock('./agentApiClient', async importOriginal => {
  const original = await importOriginal<typeof import('./agentApiClient')>();
  return {
    ...original,
    agentApiClient: {
      listDrafts: listDraftsMock,
      getDraft: getDraftMock,
      updateDraftStatus: updateDraftStatusMock,
      requestBridgeTicket: vi.fn(),
    },
  };
});

const createdIds: string[] = [];

beforeEach(() => {
  navigateMock.mockReset();
  listDraftsMock.mockReset();
  getDraftMock.mockReset();
  updateDraftStatusMock.mockReset().mockResolvedValue(undefined);
  setAgentAuthSnapshot({
    isLoaded: true,
    isSignedIn: true,
    userId: 'user_1',
    getToken: async () => 'tok_1',
  });
});

afterEach(async () => {
  cleanup();
  resetAgentAuthSnapshot();
  await Promise.all(createdIds.splice(0).map(id => deleteJob(id)));
});

function renderInbox() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AgentInbox />
    </QueryClientProvider>
  );
}

function makeDraft(overrides: Partial<AgentDraftSummary> = {}): AgentDraftSummary {
  return {
    id: 'draft-dollhouse',
    sessionId: 'sess-dollhouse',
    mode: 'new',
    targetDocId: null,
    baseRevision: null,
    revisionSeq: 1,
    title: 'Dollhouse',
    summary: '3-story birch plywood dollhouse',
    warnings: [{ code: 'toolpath-missing', message: 'Check 3 mm slots' }],
    status: 'pending',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    ...overrides,
  };
}

describe('AgentInbox', () => {
  it('renders nothing when signed out', () => {
    resetAgentAuthSnapshot();
    renderInbox();
    expect(screen.queryByRole('region', { name: 'Created from Chat' })).toBeNull();
    expect(listDraftsMock).not.toHaveBeenCalled();
  });

  it('lists pending drafts and supports 1-click Open and Dismiss', async () => {
    const first = makeDraft();
    const second = makeDraft({ id: 'draft-tray', sessionId: 'sess-tray', title: 'Pebble Tray', warnings: [] });
    listDraftsMock.mockResolvedValue([first, second]);
    const doc = createPlateDocument({ name: 'Dollhouse' });
    getDraftMock.mockResolvedValue({ ...first, document: doc, scriptSource: 'd => {}' });

    renderInbox();

    const section = await screen.findByRole('region', { name: 'Created from Chat' });
    expect(within(section).getByText('Dollhouse')).toBeTruthy();
    expect(within(section).getByText('1 warning')).toBeTruthy();
    expect(within(section).getByText('Pebble Tray')).toBeTruthy();

    // Dismiss the second draft
    listDraftsMock.mockResolvedValue([first]);
    await userEvent.click(within(section).getByRole('button', { name: 'Dismiss Pebble Tray' }));
    await waitFor(() => expect(updateDraftStatusMock).toHaveBeenCalledWith('draft-tray', 'dismissed'));
    await waitFor(() => expect(within(section).queryByText('Pebble Tray')).toBeNull());

    // Open the first draft
    const row = within(section).getByText('Dollhouse').closest('li')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const navCall = navigateMock.mock.calls[0]![0] as { to: string; params: { jobId: string } };
    createdIds.push(navCall.params.jobId);
    expect(navCall.to).toBe('/cam/$jobId/design');
    expect(updateDraftStatusMock).toHaveBeenCalledWith('draft-dollhouse', 'opened');
    expect((await listJobs()).some(job => job.id === navCall.params.jobId)).toBe(true);
  }, 30_000);
});
