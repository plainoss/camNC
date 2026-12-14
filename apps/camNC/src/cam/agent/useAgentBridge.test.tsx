import { useEffect, useState } from 'react';
import {
  createCadDocument,
  createCadPart,
  createPlateDocument,
  isCamncProjectFile,
  serializeCamncProjectFile,
  type CadDocument,
} from '@wbcnc/cad';
import { cadSession, commitCadSession, endCadSession } from '@wbcnc/cad-editor/session';
import { QueryClient } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StudioProposals } from '@/cad/StudioProposals';
import { useAssistantProposal } from '@/cad/assistant/useAssistantProposal';
import { deleteJob, importProjectJob, listJobs } from '../jobDb';
import { BridgeUnavailableError, createAgentApiClient, type AgentApiClient, type AgentDraftDetail } from './agentApiClient';
import { getAgentBridgeStatus, resetAgentBridgeStore, setActiveBridgeDesign } from './agentBridgeStore';
import { resolveBridgeUrl, useAgentBridge, type WebSocketLike } from './useAgentBridge';

const toastShow = vi.hoisted(() => vi.fn());
const toastError = vi.hoisted(() => vi.fn());
const workspaceMounts = vi.hoisted(() => ({ count: 0 }));

vi.mock('@wbcnc/ui/components/sonner', () => ({
  toast: Object.assign(toastShow, { error: toastError }),
}));

vi.mock('@/cad/WorkspaceView', () => ({
  default: function MockWorkspaceView({ document }: { document: CadDocument }) {
    useEffect(() => {
      workspaceMounts.count += 1;
    }, []);
    return <output aria-label="Preview name">{document.name}</output>;
  },
}));

class FakeWebSocket implements WebSocketLike {
  readyState: number = WebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  sent: string[] = [];

  open() {
    this.readyState = WebSocket.OPEN;
    this.onopen?.(new Event('open'));
  }

  receive(payload: unknown) {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.onmessage?.(new MessageEvent('message', { data }));
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = WebSocket.CLOSED;
  }

  sentJson(): Record<string, unknown>[] {
    return this.sent.filter(item => item !== 'ping').map(item => JSON.parse(item) as Record<string, unknown>);
  }
}

const sessionIdsToCleanup: string[] = [];
const jobIdsToCleanup: string[] = [];

beforeEach(() => {
  toastShow.mockReset();
  toastError.mockReset();
  workspaceMounts.count = 0;
  resetAgentBridgeStore();
});

afterEach(async () => {
  cleanup();
  resetAgentBridgeStore();
  sessionIdsToCleanup.splice(0).forEach(endCadSession);
  await Promise.all(jobIdsToCleanup.splice(0).map(id => deleteJob(id)));
});

function makeClient(overrides: Partial<AgentApiClient> = {}): AgentApiClient {
  return {
    listDrafts: vi.fn(async () => []),
    getDraft: vi.fn(),
    updateDraftStatus: vi.fn(async () => {}),
    requestBridgeTicket: vi.fn(async () => ({ ticket: 'user1.nonce1', expiresAt: Date.now() + 30_000 })),
    ...overrides,
  };
}

function makeDraft(doc: CadDocument, overrides: Partial<AgentDraftDetail> = {}): AgentDraftDetail {
  return {
    id: `draft-${crypto.randomUUID()}`,
    sessionId: `sess-${crypto.randomUUID()}`,
    mode: 'new',
    targetDocId: null,
    baseRevision: null,
    revisionSeq: 1,
    title: doc.name,
    summary: 'Updated plate',
    warnings: [],
    status: 'pending',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    document: doc,
    scriptSource: 'd => {}',
    ...overrides,
  };
}

function makeResizedPlate(base: CadDocument, widthMm: number, name: string): CadDocument {
  const candidate = structuredClone(base);
  candidate.name = name;
  const dim = candidate.parts[0]!.sketch.constraints.find(c => c.label === 'Width')!;
  if ('value' in dim) dim.value = widthMm;
  return candidate;
}

function mountBridge({
  client = makeClient(),
  pathname = '/cam',
  navigate = vi.fn(),
  reloadSettings,
}: {
  client?: AgentApiClient;
  pathname?: string;
  navigate?: ReturnType<typeof vi.fn>;
  reloadSettings?: () => Promise<boolean>;
} = {}) {
  const sockets: FakeWebSocket[] = [];
  const queryClient = new QueryClient();
  const Host = ({ path }: { path: string }) => {
    useAgentBridge({
      auth: { isLoaded: true, isSignedIn: true, userId: 'user_1', getToken: async () => 'tok' },
      client,
      pathname: path,
      navigate,
      queryClient,
      reloadSettings,
      createWebSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      unavailableBackoffMs: 100_000,
    });
    return null;
  };
  const view = render(<Host path={pathname} />);
  return {
    sockets,
    navigate,
    client,
    rerenderPath: (nextPath: string) => view.rerender(<Host path={nextPath} />),
  };
}

describe('resolveBridgeUrl', () => {
  it('derives wss://mcp.camnc.app/bridge on run.camnc.app and supports env, preview, and localhost', () => {
    expect(resolveBridgeUrl('a.b', undefined, { protocol: 'https:', hostname: 'run.camnc.app', port: '' })).toBe(
      'wss://mcp.camnc.app/bridge?ticket=a.b'
    );
    expect(resolveBridgeUrl('a.b', undefined, { protocol: 'https:', hostname: 'preview.camnc.app', port: '' })).toBe(
      'wss://camnc-mcp-preview.plainoss.workers.dev/bridge?ticket=a.b'
    );
    expect(resolveBridgeUrl('a.b', undefined, { protocol: 'http:', hostname: 'localhost', port: '5173' })).toBe(
      'ws://localhost:8788/bridge?ticket=a.b'
    );
    expect(resolveBridgeUrl('a.b', 'https://custom.example.com/bridge')).toBe('wss://custom.example.com/bridge?ticket=a.b');
  });
});

describe('useAgentBridge', () => {
  it('silently backs off when bridge-ticket returns 503 bridge-unavailable', async () => {
    const client = makeClient({
      requestBridgeTicket: vi.fn(async () => {
        throw new BridgeUnavailableError();
      }),
    });
    const { sockets } = mountBridge({ client });
    await waitFor(() => expect(getAgentBridgeStatus()).toBe('unavailable'));
    expect(sockets).toHaveLength(0);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('auto-opens draft_ready on /cam/ and shows toast with Open button while editing another job', async () => {
    const { sockets, navigate, rerenderPath } = mountBridge({ pathname: '/cam/' });
    await waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0]!;
    ws.open();

    const doc1 = createPlateDocument({ name: 'Dollhouse', width: 200, height: 120 });
    ws.receive({ t: 'draft_ready', draft: makeDraft(doc1, { title: 'Dollhouse' }) });

    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    const firstNav = navigate.mock.calls[0]![0] as { to: string; params: { jobId: string } };
    jobIdsToCleanup.push(firstNav.params.jobId);
    expect(firstNav.to).toBe('/cam/$jobId/design');

    // Now user is actively editing another non-blank job
    rerenderPath('/cam/busy-job/design');
    const busyDoc = createPlateDocument({ name: 'Busy Job' });
    setActiveBridgeDesign({
      jobId: 'busy-job',
      document: busyDoc,
      isBlank: false,
      getSnapshot: () => busyDoc,
    });

    const doc2 = createPlateDocument({ name: 'Dollhouse 2', width: 220, height: 120 });
    ws.receive({ t: 'draft_ready', draft: makeDraft(doc2, { title: 'Dollhouse' }) });

    await waitFor(() => expect(toastShow).toHaveBeenCalledWith('Dollhouse ready from Chat', expect.any(Object)), { timeout: 10_000 });
    expect(navigate).toHaveBeenCalledTimes(1);

    const toastOpts = toastShow.mock.calls[0]![1] as { action: { label: string; onClick: () => void } };
    expect(toastOpts.action.label).toBe('Open');
    toastOpts.action.onClick();

    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    const secondNav = navigate.mock.calls[1]![0] as { params: { jobId: string } };
    jobIdsToCleanup.push(secondNav.params.jobId);
    expect((await listJobs()).some(j => j.id === secondNav.params.jobId)).toBe(true);
  }, 30_000);

  it('auto-opens draft_ready when user is on an untouched blank design', async () => {
    const blankDoc = createCadDocument('Untitled design');
    blankDoc.parts.push(createCadPart('Part 1'));
    setActiveBridgeDesign({
      jobId: 'blank-job',
      document: blankDoc,
      isBlank: true,
      getSnapshot: () => blankDoc,
    });

    const { sockets, navigate } = mountBridge({ pathname: '/cam/blank-job/design' });
    await waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0]!.open();

    const doc = createPlateDocument({ name: 'Coaster' });
    sockets[0]!.receive({ t: 'draft_ready', draft: makeDraft(doc, { title: 'Coaster' }) });

    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const navCall = navigate.mock.calls[0]![0] as { params: { jobId: string } };
    jobIdsToCleanup.push(navCall.params.jobId);
  }, 30_000);

  it('enforces opt-in gating on snapshot_request via AgentChatLinkToggle', async () => {
    const doc = createPlateDocument({ name: 'Linked Plate' });
    sessionIdsToCleanup.push(doc.id);
    const session = cadSession(doc);
    setActiveBridgeDesign({
      jobId: 'job-link',
      document: doc,
      isBlank: false,
      getSnapshot: () => doc,
    });

    const { sockets } = mountBridge({ pathname: '/cam/job-link/design' });
    function LinkHarness() {
      const checkedProposal = useAssistantProposal(doc);
      return (
        <div className="cad-editor">
          <StudioProposals document={doc} session={session} checkedProposal={checkedProposal} onApply={() => {}} />
        </div>
      );
    }
    render(<LinkHarness />);
    await waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0]!;
    ws.open();

    ws.receive({ t: 'snapshot_request', requestId: 'req-1' });
    await waitFor(() =>
      expect(ws.sentJson().some(m => m.t === 'snapshot_response' && m.requestId === 'req-1' && m.ok === false)).toBe(true)
    );
    const denied = ws.sentJson().find(m => m.t === 'snapshot_response' && m.requestId === 'req-1')!;
    expect(denied.error).toBe('Open design is not linked to chat.');

    // User clicks "Chat link" opt-in toggle
    const toggle = screen.getByRole('button', { name: 'Chat link' });
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(ws.sentJson().some(m => m.t === 'tab_state' && m.chatLinkEnabled === true)).toBe(true));

    ws.receive({ t: 'snapshot_request', requestId: 'req-2' });
    await waitFor(() =>
      expect(ws.sentJson().some(m => m.t === 'snapshot_response' && m.requestId === 'req-2' && m.ok === true)).toBe(true)
    );
    const allowed = ws.sentJson().find(m => m.t === 'snapshot_response' && m.requestId === 'req-2')!;
    expect((allowed.document as CadDocument).id).toBe(doc.id);
  }, 30_000);

  it('updates ProposalReview live without remounting WebGL on draft_ready for an already-open sessionId, and handles proposal_ready + stale-revision refusal', async () => {
    const start = createPlateDocument({ name: 'Base Plate', width: 120, height: 80 });
    sessionIdsToCleanup.push(start.id);
    const session = cadSession(start);
    const onApply = vi.fn();

    function EditorHarness() {
      const [doc, setDoc] = useState(session.document);
      const checkedProposal = useAssistantProposal(doc);
      useEffect(() => {
        setActiveBridgeDesign({
          jobId: 'job-open',
          sessionId: 'sess-live',
          document: doc,
          isBlank: false,
          getSnapshot: () => doc,
        });
      }, [doc]);
      return (
        <div className="cad-editor">
          <StudioProposals
            document={doc}
            session={session}
            checkedProposal={checkedProposal}
            onApply={next => {
              onApply(next);
              setDoc(next);
            }}
          />
        </div>
      );
    }

    const { sockets } = mountBridge({ pathname: '/cam/job-open/design' });
    render(<EditorHarness />);
    await waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0]!;
    ws.open();

    // 1. Live refinement update on the same sessionId
    const v1 = makeResizedPlate(start, 180, 'Refined V1');
    ws.receive({ t: 'draft_ready', draft: makeDraft(v1, { id: 'd-v1', sessionId: 'sess-live', title: 'Refined V1' }) });

    const review = await screen.findByRole('dialog', { name: 'Review design change' }, { timeout: 20_000 });
    await within(review).findByLabelText('Preview name', {}, { timeout: 10_000 });
    expect(within(review).getByLabelText('Preview name').textContent).toBe('Refined V1');
    expect(workspaceMounts.count).toBe(1);

    // 2. Second live refinement updates ProposalReview in place without remounting WorkspaceView
    const v2 = makeResizedPlate(start, 240, 'Refined V2');
    ws.receive({ t: 'draft_ready', draft: makeDraft(v2, { id: 'd-v2', sessionId: 'sess-live', title: 'Refined V2', revisionSeq: 2 }) });

    await waitFor(() => expect(within(review).getByLabelText('Preview name').textContent).toBe('Refined V2'));
    expect(workspaceMounts.count).toBe(1);

    // 3. Apply as one undo step works cleanly
    await userEvent.click(within(review).getByRole('button', { name: 'Apply as one undo step' }));
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(session.past).toHaveLength(1);

    // 4. Stale proposal_ready (baseRevision behind current session.document.revision) is refused
    const current = session.document;
    commitCadSession(session, { ...current, name: 'Local Edit' });
    const staleCandidate = makeResizedPlate(current, 300, 'Stale Candidate');
    ws.receive({
      t: 'proposal_ready',
      draft: makeDraft(staleCandidate, {
        id: 'd-stale',
        mode: 'proposal',
        targetDocId: current.id,
        baseRevision: 0,
      }),
    });

    const staleReview = await screen.findByRole('dialog', { name: 'Review design change' }, { timeout: 20_000 });
    await waitFor(() => expect(within(staleReview).getByRole('button', { name: 'Apply as one undo step' })).toBeDisabled());
    expect(staleReview.textContent).toContain('The design has changed');
  }, 30_000);

  it('fetches summary-only draft_ready/proposal_ready notifications and handles getDraft failures without unhandled rejections', async () => {
    const doc = createPlateDocument({ name: 'Summary Plate' });
    const detail = makeDraft(doc, { id: 'draft-sum', title: 'Summary Plate' });
    const { document: _doc, scriptSource: _src, ...summary } = detail;

    const getDraft = vi
      .fn<(id: string) => Promise<AgentDraftDetail>>()
      .mockRejectedValueOnce(new Error('Transient fetch failure'))
      .mockRejectedValueOnce(new Error('Proposal fetch failure'))
      .mockResolvedValueOnce(detail);

    const { sockets, navigate } = mountBridge({
      client: makeClient({ getDraft }),
      pathname: '/cam/',
    });
    await waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0]!;
    ws.open();

    // 1. Failing draft_ready summary surfaces toast.error cleanly
    ws.receive({ t: 'draft_ready', draft: summary });
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Transient fetch failure'));

    // 2. Failing proposal_ready summary surfaces toast.error cleanly
    ws.receive({ t: 'proposal_ready', draft: { ...summary, mode: 'proposal', targetDocId: doc.id } });
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Proposal fetch failure'));

    // 3. Succeeding summary-only draft_ready fetches detail and opens
    ws.receive({ t: 'draft_ready', draft: summary });
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const navCall = navigate.mock.calls[0]![0] as { params: { jobId: string } };
    jobIdsToCleanup.push(navCall.params.jobId);
  }, 30_000);

  it('deduplicates repeated (draftId, revisionSeq) bridge events and sets keepalive on PATCH status updates', async () => {
    const doc = createPlateDocument({ name: 'Dedup Plate' });
    const draft = makeDraft(doc, { id: 'draft-dedup', revisionSeq: 1, title: 'Dedup Plate' });
    const client = makeClient();
    const { sockets, navigate } = mountBridge({ client, pathname: '/cam/' });
    await waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0]!;
    ws.open();

    // Send the same (draftId, revisionSeq) twice concurrently; only one import/PATCH/navigate runs.
    ws.receive({ t: 'draft_ready', draft });
    ws.receive({ t: 'draft_ready', draft });
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(client.updateDraftStatus).toHaveBeenCalledTimes(1);
    const firstNav = navigate.mock.calls[0]![0] as { params: { jobId: string } };
    jobIdsToCleanup.push(firstNav.params.jobId);

    // Newer revisionSeq on the same draftId is processed normally.
    ws.receive({ t: 'draft_ready', draft: { ...draft, revisionSeq: 2 } });
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    expect(client.updateDraftStatus).toHaveBeenCalledTimes(2);
    const secondNav = navigate.mock.calls[1]![0] as { params: { jobId: string } };
    jobIdsToCleanup.push(secondNav.params.jobId);

    // HTTP client passes keepalive: true so PATCH survives navigation transitions.
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    const httpClient = createAgentApiClient(async () => 'tok', fetchMock as unknown as typeof fetch);
    await httpClient.updateDraftStatus('draft-dedup', 'opened');
    expect(fetchMock).toHaveBeenCalledWith('/api/agent/drafts/draft-dedup', expect.objectContaining({ method: 'PATCH', keepalive: true }));
  }, 30_000);

  it('auto-links agent-origin jobs, pushes tab_state promptly on switch, and resets to false on non-agent jobs', async () => {
    const { sockets } = mountBridge({ pathname: '/cam/' });
    await waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0]!;
    ws.open();

    const agentDoc = createPlateDocument({ name: '10cm Dollhouse' });
    sessionIdsToCleanup.push(agentDoc.id);
    setActiveBridgeDesign({
      jobId: 'job-agent-1',
      sessionId: 'sess-agent-1',
      isAgentOrigin: true,
      document: agentDoc,
      isBlank: false,
      getSnapshot: () => agentDoc,
    });

    await waitFor(() =>
      expect(ws.sentJson().some(m => m.t === 'tab_state' && m.documentId === agentDoc.id && m.chatLinkEnabled === true)).toBe(true)
    );

    ws.receive({ t: 'snapshot_request', requestId: 'req-agent' });
    await waitFor(() =>
      expect(ws.sentJson().some(m => m.t === 'snapshot_response' && m.requestId === 'req-agent' && m.ok === true)).toBe(true)
    );

    const normalDoc = createPlateDocument({ name: 'Manual Bracket' });
    sessionIdsToCleanup.push(normalDoc.id);
    setActiveBridgeDesign({
      jobId: 'job-manual-1',
      isAgentOrigin: false,
      document: normalDoc,
      isBlank: false,
      getSnapshot: () => normalDoc,
    });

    await waitFor(() =>
      expect(ws.sentJson().some(m => m.t === 'tab_state' && m.documentId === normalDoc.id && m.chatLinkEnabled === false)).toBe(true)
    );

    ws.receive({ t: 'snapshot_request', requestId: 'req-manual' });
    await waitFor(() =>
      expect(ws.sentJson().some(m => m.t === 'snapshot_response' && m.requestId === 'req-manual' && m.ok === false)).toBe(true)
    );
  }, 30_000);

  it('reloads synced app settings and shows a toast when settings_updated arrives over the bridge', async () => {
    const reloadSettings = vi.fn(async () => true);
    const { sockets } = mountBridge({ pathname: '/cam/', reloadSettings });
    await waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0]!;
    ws.open();

    ws.receive({ t: 'settings_updated', updatedAt: '2026-12-10T10:00:00Z', summary: 'Added bit "3 mm upcut"' });
    await waitFor(() => expect(reloadSettings).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toastShow).toHaveBeenCalledWith('Settings updated from Chat: Added bit "3 mm upcut"'));

    reloadSettings.mockRejectedValueOnce(new Error('network down'));
    ws.receive({ t: 'settings_updated', updatedAt: '2026-12-10T10:01:00Z' });
    await waitFor(() => expect(reloadSettings).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Settings were updated from Chat. Reload to sync.'));
  });

  it('sends multi-studio project snapshots on snapshot_request and imports multi-studio draft_ready', async () => {
    const navigate = vi.fn();
    const { sockets } = mountBridge({ pathname: '/cam/', navigate });
    await waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0]!;
    ws.open();

    const doc1 = createPlateDocument({ name: 'Tree' });
    const doc2 = createPlateDocument({ name: 'Snowflake' });
    const projectSnapshot = serializeCamncProjectFile({
      name: 'Ornaments',
      studios: [doc1, doc2],
      activeStudioId: doc1.id,
    });

    setActiveBridgeDesign({
      jobId: 'job-multi-1',
      sessionId: 'sess-multi-1',
      isAgentOrigin: true,
      document: doc1,
      projectName: 'Ornaments',
      studioCount: 2,
      studioIds: [doc1.id, doc2.id],
      activeStudioId: doc1.id,
      isBlank: false,
      getSnapshot: () => projectSnapshot,
    });

    await waitFor(() =>
      expect(
        ws.sentJson().some(m => m.t === 'tab_state' && m.studioCount === 2 && m.projectName === 'Ornaments' && m.chatLinkEnabled === true)
      ).toBe(true)
    );

    ws.receive({ t: 'snapshot_request', requestId: 'req-multi' });
    await waitFor(() =>
      expect(
        ws
          .sentJson()
          .some(m => m.t === 'snapshot_response' && m.requestId === 'req-multi' && m.ok === true && isCamncProjectFile(m.document))
      ).toBe(true)
    );

    const updatedProject = serializeCamncProjectFile({
      name: 'Ornaments Updated',
      studios: [doc1, doc2],
      activeStudioId: doc2.id,
    });
    ws.receive({
      t: 'draft_ready',
      draft: {
        ...makeDraft(doc1, { sessionId: 'sess-multi-1', title: 'Ornaments Updated' }),
        document: updatedProject,
      },
    });

    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const navCall = navigate.mock.calls[0]![0] as { params: { jobId: string } };
    jobIdsToCleanup.push(navCall.params.jobId);
  }, 30_000);

  it('protects unsaved multi-studio edits on draft_ready, blocks stale proposal_ready, and updates linked non-agent jobs in place', async () => {
    const navigate = vi.fn();
    const { sockets } = mountBridge({ pathname: '/cam/job-manual/design', navigate });
    await waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0]!;
    ws.open();

    const doc1 = createPlateDocument({ name: 'Tree' });
    doc1.revision = 4;
    const doc2 = createPlateDocument({ name: 'Snowflake' });
    doc2.revision = 2;
    const createdJob = await importProjectJob(
      serializeCamncProjectFile({ name: 'Manual Project', studios: [doc1, doc2], activeStudioId: doc1.id }),
      'Manual Project'
    );
    jobIdsToCleanup.push(createdJob.id);

    setActiveBridgeDesign({
      jobId: createdJob.id,
      sessionId: 'sess-dirty-multi',
      isAgentOrigin: true,
      document: doc1,
      projectName: 'Manual Project',
      studioCount: 2,
      studioIds: [doc1.id, doc2.id],
      studioRevisions: { [doc1.id]: 4, [doc2.id]: 2 },
      activeStudioId: doc1.id,
      hasUnsavedChanges: true,
      isBlank: false,
      getSnapshot: () => serializeCamncProjectFile({ name: 'Manual Project', studios: [doc1, doc2], activeStudioId: doc1.id }),
    });

    const updatedProject = serializeCamncProjectFile({ name: 'Chat Project v2', studios: [doc1, doc2], activeStudioId: doc1.id });
    ws.receive({
      t: 'draft_ready',
      draft: {
        ...makeDraft(doc1, { sessionId: 'sess-dirty-multi', title: 'Chat Project v2' }),
        document: updatedProject,
      },
    });

    // Unsaved edits are NOT overwritten silently; user gets an interactive toast with Open.
    await waitFor(() =>
      expect(
        toastShow.mock.calls.some(call => call[0] === 'Chat Project v2 update ready from Chat' && call[1]?.action?.label === 'Open')
      ).toBe(true)
    );
    expect(navigate).not.toHaveBeenCalled();

    // Stale baseRevision proposal is rejected without overwriting open job.
    ws.receive({
      t: 'proposal_ready',
      draft: {
        ...makeDraft(doc1, { mode: 'proposal', targetDocId: doc1.id, baseRevision: 1, title: 'Stale Project' }),
        document: updatedProject,
      },
    });
    await waitFor(() => expect(toastError.mock.calls.some(call => String(call[0]).includes('out of date'))).toBe(true));

    // Matching baseRevision proposal offers Apply and updates createdJob.id in place (no duplicate job).
    ws.receive({
      t: 'proposal_ready',
      draft: {
        ...makeDraft(doc1, {
          mode: 'proposal',
          sessionId: 'new-prop-sess',
          targetDocId: doc1.id,
          baseRevision: 4,
          title: 'Fresh Proposal',
        }),
        document: updatedProject,
      },
    });
    await waitFor(() =>
      expect(
        toastShow.mock.calls.some(call => call[0] === 'Fresh Proposal update ready from Chat' && call[1]?.action?.label === 'Apply')
      ).toBe(true)
    );
    const applyCall = toastShow.mock.calls.find(
      call => call[0] === 'Fresh Proposal update ready from Chat' && call[1]?.action?.label === 'Apply'
    )!;
    applyCall[1].action.onClick();

    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect((navigate.mock.calls[0]![0] as { params: { jobId: string } }).params.jobId).toBe(createdJob.id);
    const allJobs = await listJobs();
    expect(allJobs.filter(j => j.id === createdJob.id)).toHaveLength(1);
  }, 30_000);
});
