import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentApiOptions } from './agentApi';
import { type Auth, createHandler, type Env } from './index';

const NOW = new Date('2026-12-09T18:00:00.000Z');
const NOW_ISO = NOW.toISOString();
const FUTURE_ISO = '2026-12-16T18:00:00.000Z';
const PAST_ISO = '2026-12-09T17:59:59.000Z';

function handlerFor(userId: string | null, options?: AgentApiOptions, authOverrides?: Partial<Auth>) {
  const auth: Auth = {
    getUserId: async () => userId,
    getProfile: vi.fn(async () => ({ name: 'Ada', email: 'ada@example.com' })),
    ...authOverrides,
  };
  return {
    handler: createHandler(auth, { now: () => NOW, ...options }),
    auth,
  };
}

function call(handler: ReturnType<typeof createHandler>, path: string, init?: RequestInit, customEnv: Env = env) {
  const request = new Request(`https://run.camnc.app${path}`, init);
  return handler.fetch!(request as any, customEnv, {} as ExecutionContext);
}

interface DraftSeed {
  id: string;
  userId: string;
  sessionId?: string;
  mode?: string;
  targetDocId?: string | null;
  baseRevision?: number | null;
  revisionSeq?: number;
  title?: string;
  summary?: string;
  document?: unknown;
  scriptSource?: string;
  warnings?: unknown;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  expiresAt?: string;
}

async function seedDraft(seed: DraftSeed) {
  await env.DB.prepare(
    `INSERT INTO agent_drafts (
      id, user_id, session_id, mode, target_doc_id, base_revision, revision_seq,
      title, summary, document_json, script_source, warnings_json, status,
      created_at, updated_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      seed.id,
      seed.userId,
      seed.sessionId ?? 'sess_1',
      seed.mode ?? 'new',
      seed.targetDocId ?? null,
      seed.baseRevision ?? null,
      seed.revisionSeq ?? 1,
      seed.title ?? 'Test Design',
      seed.summary ?? 'A test summary',
      JSON.stringify(seed.document ?? { version: 1, bodies: [{ id: 'b1' }] }),
      seed.scriptSource ?? 'export default () => {};',
      typeof seed.warnings === 'string' ? seed.warnings : JSON.stringify(seed.warnings ?? []),
      seed.status ?? 'pending',
      seed.createdAt ?? '2026-12-09T17:00:00.000Z',
      seed.updatedAt ?? '2026-12-09T17:30:00.000Z',
      seed.expiresAt ?? FUTURE_ISO
    )
    .run();
}

describe('/api/agent/*', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM agent_drafts').run();
    await env.DB.prepare('DELETE FROM agent_sessions').run();
  });

  it('rejects unauthenticated requests with 401 across all agent endpoints', async () => {
    const { handler } = handlerFor(null);
    expect((await call(handler, '/api/agent/drafts')).status).toBe(401);
    expect((await call(handler, '/api/agent/drafts/draft_1')).status).toBe(401);
    expect((await call(handler, '/api/agent/drafts/draft_1', { method: 'PATCH', body: JSON.stringify({ status: 'opened' }) })).status).toBe(
      401
    );
    expect((await call(handler, '/api/agent/bridge-ticket', { method: 'POST' })).status).toBe(401);
    expect((await call(handler, '/api/agent/unknown')).status).toBe(401);
  });

  it('returns 405 for unsupported methods and 404 for unknown /api/agent paths', async () => {
    const { handler } = handlerFor('user_a');
    const postDrafts = await call(handler, '/api/agent/drafts', { method: 'POST' });
    expect(postDrafts.status).toBe(405);
    expect(postDrafts.headers.get('Allow')).toBe('GET');

    const deleteDraft = await call(handler, '/api/agent/drafts/draft_1', { method: 'DELETE' });
    expect(deleteDraft.status).toBe(405);
    expect(deleteDraft.headers.get('Allow')).toBe('GET, PATCH');

    const getTicket = await call(handler, '/api/agent/bridge-ticket', { method: 'GET' });
    expect(getTicket.status).toBe(405);
    expect(getTicket.headers.get('Allow')).toBe('POST');

    expect((await call(handler, '/api/agent')).status).toBe(404);
    expect((await call(handler, '/api/agent/unknown/path')).status).toBe(404);
  });

  it('lists non-expired, non-dismissed drafts for the signed-in user ordered by updated_at DESC without large blobs', async () => {
    await seedDraft({
      id: 'd_older',
      userId: 'user_a',
      sessionId: 's_1',
      mode: 'new',
      title: 'Older Pending',
      summary: 'Older summary',
      warnings: ['Thin wall'],
      status: 'pending',
      updatedAt: '2026-12-09T17:10:00.000Z',
      expiresAt: FUTURE_ISO,
    });
    await seedDraft({
      id: 'd_newer',
      userId: 'user_a',
      sessionId: 's_2',
      mode: 'proposal',
      targetDocId: 'doc_42',
      baseRevision: 7,
      revisionSeq: 3,
      title: 'Newer Opened',
      summary: 'Newer summary',
      warnings: [],
      status: 'opened',
      updatedAt: '2026-12-09T17:50:00.000Z',
      expiresAt: FUTURE_ISO,
    });
    await seedDraft({
      id: 'd_dismissed',
      userId: 'user_a',
      status: 'dismissed',
      updatedAt: '2026-12-09T17:55:00.000Z',
      expiresAt: FUTURE_ISO,
    });
    await seedDraft({
      id: 'd_expired',
      userId: 'user_a',
      status: 'pending',
      updatedAt: '2026-12-09T17:56:00.000Z',
      expiresAt: PAST_ISO,
    });
    await seedDraft({
      id: 'd_boundary_expired',
      userId: 'user_a',
      status: 'pending',
      updatedAt: '2026-12-09T17:57:00.000Z',
      expiresAt: NOW_ISO,
    });
    await seedDraft({
      id: 'd_other_user',
      userId: 'user_b',
      status: 'pending',
      updatedAt: '2026-12-09T17:59:00.000Z',
      expiresAt: FUTURE_ISO,
    });

    const { handler } = handlerFor('user_a');
    const resp = await call(handler, '/api/agent/drafts');
    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { drafts: Record<string, unknown>[] };
    expect(body.drafts.map(d => d.id)).toEqual(['d_newer', 'd_older']);

    expect(body.drafts[0]).toEqual({
      id: 'd_newer',
      sessionId: 's_2',
      mode: 'proposal',
      targetDocId: 'doc_42',
      baseRevision: 7,
      revisionSeq: 3,
      title: 'Newer Opened',
      summary: 'Newer summary',
      warnings: [],
      status: 'opened',
      createdAt: '2026-12-09T17:00:00.000Z',
      updatedAt: '2026-12-09T17:50:00.000Z',
      expiresAt: FUTURE_ISO,
    });
    expect(body.drafts[1].warnings).toEqual(['Thin wall']);

    for (const draft of body.drafts) {
      expect(draft).not.toHaveProperty('document');
      expect(draft).not.toHaveProperty('documentJson');
      expect(draft).not.toHaveProperty('document_json');
      expect(draft).not.toHaveProperty('scriptSource');
      expect(draft).not.toHaveProperty('script_source');
    }
  });

  it('fetches full draft detail including parsed document and scriptSource, enforcing user and TTL isolation', async () => {
    const doc = { version: 1, bodies: [{ id: 'tray', kind: 'box' }] };
    const script = 'const tray = box(100, 60, 18); export default tray;';
    await seedDraft({
      id: 'd_detail',
      userId: 'user_a',
      sessionId: 's_detail',
      mode: 'new',
      title: 'Valet Tray',
      summary: '100x60x18 mm tray',
      document: doc,
      scriptSource: script,
      warnings: ['Check corner radius'],
      expiresAt: FUTURE_ISO,
    });
    await seedDraft({
      id: 'd_expired_detail',
      userId: 'user_a',
      expiresAt: PAST_ISO,
    });
    await seedDraft({
      id: 'd_other_detail',
      userId: 'user_b',
      expiresAt: FUTURE_ISO,
    });

    const { handler } = handlerFor('user_a');
    const resp = await call(handler, '/api/agent/drafts/d_detail');
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({
      draft: {
        id: 'd_detail',
        sessionId: 's_detail',
        mode: 'new',
        targetDocId: null,
        baseRevision: null,
        revisionSeq: 1,
        title: 'Valet Tray',
        summary: '100x60x18 mm tray',
        document: doc,
        scriptSource: script,
        warnings: ['Check corner radius'],
        status: 'pending',
        createdAt: '2026-12-09T17:00:00.000Z',
        updatedAt: '2026-12-09T17:30:00.000Z',
        expiresAt: FUTURE_ISO,
      },
    });

    expect((await call(handler, '/api/agent/drafts/d_expired_detail')).status).toBe(404);
    expect((await call(handler, '/api/agent/drafts/d_other_detail')).status).toBe(404);
    expect((await call(handler, '/api/agent/drafts/missing')).status).toBe(404);
  });

  it('validates PATCH /api/agent/drafts/:id body and updates status for owned non-expired drafts', async () => {
    await seedDraft({
      id: 'd_patch',
      userId: 'user_a',
      status: 'pending',
      expiresAt: FUTURE_ISO,
    });
    await seedDraft({
      id: 'd_patch_expired',
      userId: 'user_a',
      status: 'pending',
      expiresAt: PAST_ISO,
    });
    await seedDraft({
      id: 'd_patch_other',
      userId: 'user_b',
      status: 'pending',
      expiresAt: FUTURE_ISO,
    });

    const { handler } = handlerFor('user_a');

    // Invalid payloads -> 400
    expect((await call(handler, '/api/agent/drafts/d_patch', { method: 'PATCH', body: 'not-json' })).status).toBe(400);
    expect((await call(handler, '/api/agent/drafts/d_patch', { method: 'PATCH', body: '[]' })).status).toBe(400);
    expect((await call(handler, '/api/agent/drafts/d_patch', { method: 'PATCH', body: 'null' })).status).toBe(400);
    expect((await call(handler, '/api/agent/drafts/d_patch', { method: 'PATCH', body: '{}' })).status).toBe(400);
    expect(
      (await call(handler, '/api/agent/drafts/d_patch', { method: 'PATCH', body: JSON.stringify({ status: 'pending' }) })).status
    ).toBe(400);
    expect(
      (await call(handler, '/api/agent/drafts/d_patch', { method: 'PATCH', body: JSON.stringify({ status: 'invalid' }) })).status
    ).toBe(400);

    // Expired / other user / missing -> 404
    expect(
      (await call(handler, '/api/agent/drafts/d_patch_expired', { method: 'PATCH', body: JSON.stringify({ status: 'opened' }) })).status
    ).toBe(404);
    expect(
      (await call(handler, '/api/agent/drafts/d_patch_other', { method: 'PATCH', body: JSON.stringify({ status: 'opened' }) })).status
    ).toBe(404);
    expect(
      (await call(handler, '/api/agent/drafts/does_not_exist', { method: 'PATCH', body: JSON.stringify({ status: 'opened' }) })).status
    ).toBe(404);

    // Valid status transitions -> 204
    for (const status of ['opened', 'applied', 'dismissed'] as const) {
      const res = await call(handler, '/api/agent/drafts/d_patch', {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      });
      expect(res.status).toBe(204);
      const row = await env.DB.prepare('SELECT status, updated_at FROM agent_drafts WHERE id = ?').bind('d_patch').first();
      expect(row).toEqual({ status, updated_at: NOW_ISO });
    }

    // Dismissed draft is hidden from list, but still fetchable by ID until expired
    const listResp = await call(handler, '/api/agent/drafts');
    expect(await listResp.json()).toEqual({ drafts: [] });
    expect((await call(handler, '/api/agent/drafts/d_patch')).status).toBe(200);
  });

  it('returns 503 on POST /api/agent/bridge-ticket when DESIGN_BRIDGE binding is absent', async () => {
    const { handler } = handlerFor('user_a');
    const resp = await call(handler, '/api/agent/bridge-ticket', { method: 'POST' });
    expect(resp.status).toBe(503);
    expect(await resp.json()).toEqual({ error: 'bridge-unavailable' });
  });

  it('calls DESIGN_BRIDGE DO with idFromName(userId) and POST /internal/ticket and returns 200 ticket', async () => {
    const idFromName = vi.fn((name: string) => ({ toString: () => `do_${name}` }) as unknown as DurableObjectId);
    const stubFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe('https://bridge/internal/ticket');
      expect(init?.method).toBe('POST');
      const parsed = JSON.parse(String(init?.body));
      expect(parsed).toEqual({ userId: 'user_abc' });
      const b64 = btoa('user_abc').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return Response.json({ ticket: `${b64}.nonce123`, expiresAt: 1796839230000 });
    });
    const get = vi.fn(() => ({ fetch: stubFetch }) as unknown as DurableObjectStub);
    const mockBridge = { idFromName, get } as unknown as DurableObjectNamespace;

    const { handler } = handlerFor('user_abc');
    const resp = await call(handler, '/api/agent/bridge-ticket', { method: 'POST' }, { ...env, DESIGN_BRIDGE: mockBridge });
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({ ticket: 'dXNlcl9hYmM.nonce123', expiresAt: 1796839230000 });
    expect(idFromName).toHaveBeenCalledWith('user_abc');
    expect(get).toHaveBeenCalledTimes(1);
    expect(stubFetch).toHaveBeenCalledTimes(1);
  });

  it('supports injectable issueBridgeTicket hook and returns 503 when DO or hook fails', async () => {
    const { handler } = handlerFor('user_hook', undefined, {
      issueBridgeTicket: async userId => ({
        ticket: `${btoa(userId).replace(/=+$/, '')}.hooknonce`,
        expiresAt: 1796839230000,
      }),
    });
    const okResp = await call(handler, '/api/agent/bridge-ticket', { method: 'POST' });
    expect(okResp.status).toBe(200);
    expect(await okResp.json()).toEqual({ ticket: 'dXNlcl9ob29r.hooknonce', expiresAt: 1796839230000 });

    const { handler: nullHookHandler } = handlerFor('user_hook', {
      issueBridgeTicket: async () => null,
    });
    const unavailableResp = await call(nullHookHandler, '/api/agent/bridge-ticket', { method: 'POST' });
    expect(unavailableResp.status).toBe(503);
    expect(await unavailableResp.json()).toEqual({ error: 'bridge-unavailable' });

    const failingBridge = {
      idFromName: () => ({}) as DurableObjectId,
      get: () => ({ fetch: async () => new Response('boom', { status: 500 }) }) as unknown as DurableObjectStub,
    } as unknown as DurableObjectNamespace;
    const { handler: defaultHandler } = handlerFor('user_hook');
    const doFailResp = await call(defaultHandler, '/api/agent/bridge-ticket', { method: 'POST' }, { ...env, DESIGN_BRIDGE: failingBridge });
    expect(doFailResp.status).toBe(503);
    expect(await doFailResp.json()).toEqual({ error: 'bridge-unavailable' });
  });

  it('applies agent_sessions D1 migration table and indexes cleanly', async () => {
    await env.DB.prepare(
      `INSERT INTO agent_sessions (
        id, user_id, target_doc_id, base_revision, base_doc_json, scripts_json,
        latest_script_id, latest_candidate_json, latest_report_json,
        created_at, updated_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind('sess_1', 'user_a', null, 0, '{}', '[]', null, null, null, NOW_ISO, NOW_ISO, FUTURE_ISO)
      .run();

    const row = await env.DB.prepare('SELECT id, user_id, base_revision FROM agent_sessions WHERE id = ?').bind('sess_1').first();
    expect(row).toEqual({ id: 'sess_1', user_id: 'user_a', base_revision: 0 });
  });
});
