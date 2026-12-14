import { createPlateDocument } from '@wbcnc/cad';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activeStudioOf, deleteJob, getJob, listJobs } from '../jobDb';
import {
  AgentDraftNotFoundError,
  AgentUnauthorizedError,
  BridgeUnavailableError,
  createAgentApiClient,
  type AgentDraftDetail,
} from './agentApiClient';
import { importAgentDraftById, importAgentDraftJob } from './agentImport';

const createdJobIds: string[] = [];

afterEach(async () => {
  await Promise.all(createdJobIds.splice(0).map(id => deleteJob(id)));
});

function sampleDraft(overrides: Partial<AgentDraftDetail> = {}): AgentDraftDetail {
  const doc = createPlateDocument({ name: 'Shelf Plate', width: 200, height: 100 });
  return {
    id: `draft-${crypto.randomUUID()}`,
    sessionId: `sess-${crypto.randomUUID()}`,
    mode: 'new',
    targetDocId: null,
    baseRevision: null,
    revisionSeq: 1,
    title: 'Shelf Plate',
    summary: '200 x 100 mm plate',
    warnings: [],
    status: 'pending',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    document: doc,
    scriptSource: 'd => { d.part("Plate"); }',
    ...overrides,
  };
}

describe('agentApiClient', () => {
  it('attaches Clerk bearer token and maps 401, 404, and 503 errors', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ drafts: [] }))
      .mockResolvedValueOnce(Response.json({ error: 'unauthorized' }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ error: 'not found' }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: 'bridge-unavailable' }, { status: 503 }));

    const client = createAgentApiClient(async () => 'tok-123', fetchMock);
    expect(await client.listDrafts()).toEqual([]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/agent/drafts');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer tok-123');

    await expect(client.getDraft('missing')).rejects.toBeInstanceOf(AgentUnauthorizedError);
    await expect(client.getDraft('missing')).rejects.toBeInstanceOf(AgentDraftNotFoundError);
    await expect(client.requestBridgeTicket()).rejects.toBeInstanceOf(BridgeUnavailableError);
  });
});

describe('agentImport', () => {
  it('validates a fetched draft with parseCadDocument + inspectCadDocument, stores it in IndexedDB, and marks it opened', async () => {
    const draft = sampleDraft();
    const updateDraftStatus = vi.fn(async () => {});
    const client = {
      listDrafts: vi.fn(async () => []),
      getDraft: vi.fn(async () => draft),
      updateDraftStatus,
      requestBridgeTicket: vi.fn(async () => ({ ticket: 't', expiresAt: 0 })),
    };

    const imported = await importAgentDraftById(draft.id, { client });
    createdJobIds.push(imported.job.id);

    expect(imported.created).toBe(true);
    expect(imported.job.origin).toEqual({ kind: 'agent', sessionId: draft.sessionId, draftId: draft.id });
    expect(activeStudioOf(imported.job.design!).draft.name).toBe('Shelf Plate');
    expect((await getJob(imported.job.id))?.origin).toEqual({ kind: 'agent', sessionId: draft.sessionId, draftId: draft.id });
    expect(updateDraftStatus).toHaveBeenCalledWith(draft.id, 'opened');
  }, 30_000);

  it('updates the existing IndexedDB job in place when origin.sessionId matches', async () => {
    const sessionId = `sess-${crypto.randomUUID()}`;
    const updateDraftStatus = vi.fn(async () => {});
    const client = {
      listDrafts: vi.fn(async () => []),
      getDraft: vi.fn(),
      updateDraftStatus,
      requestBridgeTicket: vi.fn(async () => ({ ticket: 't', expiresAt: 0 })),
    };

    const first = await importAgentDraftJob(sampleDraft({ id: 'draft-1', sessionId, title: 'V1 Plate' }), { client });
    createdJobIds.push(first.job.id);

    const v2Doc = createPlateDocument({ name: 'V2 Plate', width: 280, height: 140 });
    const second = await importAgentDraftJob(
      sampleDraft({ id: 'draft-2', sessionId, title: 'V2 Plate', revisionSeq: 2, document: v2Doc }),
      { client }
    );

    expect(second.created).toBe(false);
    expect(second.job.id).toBe(first.job.id);
    expect(second.job.origin).toEqual({ kind: 'agent', sessionId, draftId: 'draft-2' });
    expect(activeStudioOf(second.job.design!).draft.id).toBe(activeStudioOf(first.job.design!).draft.id);
    expect((await listJobs()).filter(job => job.origin?.kind === 'agent' && job.origin.sessionId === sessionId)).toHaveLength(1);
    expect(updateDraftStatus).toHaveBeenCalledWith('draft-2', 'opened');
  }, 30_000);

  it('rejects invalid draft documents without storing a job', async () => {
    const before = (await listJobs()).length;
    const bad = sampleDraft({ document: { version: 999 } });
    await expect(importAgentDraftJob(bad, { markOpened: false })).rejects.toThrow();
    expect(await listJobs()).toHaveLength(before);
  });

  it('uses draft.title for document.name and job.name when document.name is empty, Untitled, or Untitled design', async () => {
    for (const rawName of ['', 'Untitled', 'Untitled design']) {
      const sessionId = `sess-${crypto.randomUUID()}`;
      const doc = createPlateDocument({ name: rawName, width: 100, height: 100 });
      const created = await importAgentDraftJob(sampleDraft({ sessionId, title: '10cm Dollhouse', document: doc }), { markOpened: false });
      createdJobIds.push(created.job.id);

      expect(created.job.name).toBe('10cm Dollhouse');
      expect(created.job.fileName).toBe('10cm Dollhouse');
      expect(activeStudioOf(created.job.design!).draft.name).toBe('10cm Dollhouse');

      const updatedDoc = createPlateDocument({ name: 'Untitled design', width: 120, height: 100 });
      const updated = await importAgentDraftJob(
        sampleDraft({ id: 'draft-v2', sessionId, title: '12cm Dollhouse', revisionSeq: 2, document: updatedDoc }),
        { markOpened: false }
      );
      expect(updated.job.id).toBe(created.job.id);
      expect(updated.job.name).toBe('12cm Dollhouse');
      expect(activeStudioOf(updated.job.design!).draft.name).toBe('12cm Dollhouse');
    }

    const namedDoc = createPlateDocument({ name: 'Explicit Part Name', width: 100, height: 100 });
    const preserved = await importAgentDraftJob(sampleDraft({ title: 'Fallback Draft Title', document: namedDoc }), { markOpened: false });
    createdJobIds.push(preserved.job.id);
    expect(preserved.job.name).toBe('Explicit Part Name');
    expect(activeStudioOf(preserved.job.design!).draft.name).toBe('Explicit Part Name');
  }, 30_000);
});
