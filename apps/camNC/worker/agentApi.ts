import { and, desc, eq, gt, ne } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import type { Auth, BridgeTicket, BridgeTicketIssuer, Env } from './index';
import { agentDrafts } from './schema';

export interface AgentApiOptions {
  issueBridgeTicket?: BridgeTicketIssuer;
  now?: () => Date;
}

export interface AgentDraftSummary {
  id: string;
  sessionId: string;
  mode: string;
  targetDocId: string | null;
  baseRevision: number | null;
  revisionSeq: number;
  title: string;
  summary: string;
  warnings: unknown[];
  status: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface AgentDraftDetail extends AgentDraftSummary {
  document: unknown;
  scriptSource: string;
}

const PATCHABLE_STATUSES = new Set(['opened', 'applied', 'dismissed']);

function parseWarnings(warningsJson: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(warningsJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseDraftId(pathname: string): string | null {
  const prefix = '/api/agent/drafts/';
  if (!pathname.startsWith(prefix)) return null;
  const raw = pathname.slice(prefix.length);
  if (!raw || raw.includes('/')) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function toDraftSummary(row: {
  id: string;
  sessionId: string;
  mode: string;
  targetDocId: string | null;
  baseRevision: number | null;
  revisionSeq: number;
  title: string;
  summary: string;
  warningsJson: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}): AgentDraftSummary {
  return {
    id: row.id,
    sessionId: row.sessionId,
    mode: row.mode,
    targetDocId: row.targetDocId,
    baseRevision: row.baseRevision,
    revisionSeq: row.revisionSeq,
    title: row.title,
    summary: row.summary,
    warnings: parseWarnings(row.warningsJson),
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
  };
}

async function handleListDrafts(env: Env, userId: string, nowIso: string): Promise<Response> {
  const db = drizzle(env.DB);
  const rows = await db
    .select({
      id: agentDrafts.id,
      sessionId: agentDrafts.sessionId,
      mode: agentDrafts.mode,
      targetDocId: agentDrafts.targetDocId,
      baseRevision: agentDrafts.baseRevision,
      revisionSeq: agentDrafts.revisionSeq,
      title: agentDrafts.title,
      summary: agentDrafts.summary,
      warningsJson: agentDrafts.warningsJson,
      status: agentDrafts.status,
      createdAt: agentDrafts.createdAt,
      updatedAt: agentDrafts.updatedAt,
      expiresAt: agentDrafts.expiresAt,
    })
    .from(agentDrafts)
    .where(and(eq(agentDrafts.userId, userId), gt(agentDrafts.expiresAt, nowIso), ne(agentDrafts.status, 'dismissed')))
    .orderBy(desc(agentDrafts.updatedAt));

  return Response.json({ drafts: rows.map(toDraftSummary) });
}

async function handleGetDraft(env: Env, userId: string, draftId: string, nowIso: string): Promise<Response> {
  const db = drizzle(env.DB);
  const row = await db
    .select()
    .from(agentDrafts)
    .where(and(eq(agentDrafts.id, draftId), eq(agentDrafts.userId, userId), gt(agentDrafts.expiresAt, nowIso)))
    .get();

  if (!row) return Response.json({ error: 'not found' }, { status: 404 });

  let document: unknown;
  try {
    document = JSON.parse(row.documentJson);
  } catch {
    return Response.json({ error: 'invalid draft document' }, { status: 500 });
  }

  const draft: AgentDraftDetail = {
    ...toDraftSummary(row),
    document,
    scriptSource: row.scriptSource,
  };
  return Response.json({ draft });
}

async function handlePatchDraft(request: Request, env: Env, userId: string, draftId: string, nowIso: string): Promise<Response> {
  let body: unknown;
  try {
    body = JSON.parse(await request.text());
  } catch {
    return Response.json({ error: 'invalid json' }, { status: 400 });
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return Response.json({ error: 'invalid body' }, { status: 400 });
  }

  const status = (body as Record<string, unknown>).status;
  if (typeof status !== 'string' || !PATCHABLE_STATUSES.has(status)) {
    return Response.json({ error: 'invalid status' }, { status: 400 });
  }

  const db = drizzle(env.DB);
  const updated = await db
    .update(agentDrafts)
    .set({ status, updatedAt: nowIso })
    .where(and(eq(agentDrafts.id, draftId), eq(agentDrafts.userId, userId), gt(agentDrafts.expiresAt, nowIso)))
    .returning({ id: agentDrafts.id });

  if (updated.length === 0) return Response.json({ error: 'not found' }, { status: 404 });
  return new Response(null, { status: 204 });
}

function isBridgeTicket(value: unknown): value is BridgeTicket {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.ticket === 'string' && candidate.ticket.length > 0 && typeof candidate.expiresAt === 'number';
}

async function handleBridgeTicket(env: Env, auth: Auth, userId: string, options?: AgentApiOptions): Promise<Response> {
  const issuer = options?.issueBridgeTicket ?? auth.issueBridgeTicket;
  if (issuer) {
    const issued = await issuer(userId, env);
    if (!issued) return Response.json({ error: 'bridge-unavailable' }, { status: 503 });
    return Response.json(issued, { status: 200 });
  }

  if (!env.DESIGN_BRIDGE) {
    return Response.json({ error: 'bridge-unavailable' }, { status: 503 });
  }

  try {
    const id = env.DESIGN_BRIDGE.idFromName(userId);
    const stub = env.DESIGN_BRIDGE.get(id);
    const response = await stub.fetch('https://bridge/internal/ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId }),
    });
    if (!response.ok) return Response.json({ error: 'bridge-unavailable' }, { status: 503 });
    const data: unknown = await response.json();
    if (!isBridgeTicket(data)) return Response.json({ error: 'bridge-unavailable' }, { status: 503 });
    return Response.json({ ticket: data.ticket, expiresAt: data.expiresAt }, { status: 200 });
  } catch {
    return Response.json({ error: 'bridge-unavailable' }, { status: 503 });
  }
}

export async function handleAgentApi(request: Request, env: Env, auth: Auth, options?: AgentApiOptions): Promise<Response> {
  const userId = await auth.getUserId(request, env);
  if (!userId) return Response.json({ error: 'unauthorized' }, { status: 401 });

  const url = new URL(request.url);
  const nowIso = (options?.now?.() ?? new Date()).toISOString();

  if (url.pathname === '/api/agent/drafts') {
    if (request.method === 'GET') return handleListDrafts(env, userId, nowIso);
    return Response.json({ error: 'method not allowed' }, { status: 405, headers: { Allow: 'GET' } });
  }

  if (url.pathname === '/api/agent/bridge-ticket') {
    if (request.method === 'POST') return handleBridgeTicket(env, auth, userId, options);
    return Response.json({ error: 'method not allowed' }, { status: 405, headers: { Allow: 'POST' } });
  }

  const draftId = parseDraftId(url.pathname);
  if (draftId) {
    if (request.method === 'GET') return handleGetDraft(env, userId, draftId, nowIso);
    if (request.method === 'PATCH') return handlePatchDraft(request, env, userId, draftId, nowIso);
    return Response.json({ error: 'method not allowed' }, { status: 405, headers: { Allow: 'GET, PATCH' } });
  }

  return Response.json({ error: 'not found' }, { status: 404 });
}
