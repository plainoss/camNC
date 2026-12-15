import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';

export const BRIDGE_KEEPALIVE_PING = 'ping';
export const BRIDGE_KEEPALIVE_PONG = 'pong';
export const BRIDGE_TICKET_TTL_MS = 30_000;
export const BRIDGE_STALE_AFTER_MS = 90_000;
export const BRIDGE_OPEN_DESIGN_TIMEOUT_MS = 4_000;
const MAX_BRIDGE_MESSAGE_BYTES = 4 * 1024 * 1024;

export interface BridgeTabAttachment {
  tabId: string;
  chatLinkEnabled: boolean;
  documentId?: string;
  documentName?: string;
  revision?: number;
  projectName?: string;
  studioCount?: number;
  joinedAt: number;
  updatedAt: number;
}

interface StoredTicket {
  userId: string;
  expiresAt: number;
}

interface PendingSnapshot {
  ws: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  resolve: (value: BridgeOpenDesignResponse) => void;
}

export interface BridgeOpenDesignResponse {
  ok: boolean;
  document?: unknown;
  tab?: {
    tabId: string;
    documentId?: string;
    documentName?: string;
    revision?: number;
    projectName?: string;
    studioCount?: number;
  };
  error?: string;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(encoded: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((encoded.length + 3) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function encodeBridgeTicket(userId: string, nonce: string): string {
  const encodedUser = toBase64Url(new TextEncoder().encode(userId));
  return `${encodedUser}.${nonce}`;
}

export function decodeBridgeTicket(ticket: string | null): { userId: string; nonce: string } | null {
  if (!ticket) return null;
  const dot = ticket.indexOf('.');
  if (dot <= 0 || dot >= ticket.length - 1 || ticket.indexOf('.', dot + 1) !== -1) return null;
  const encodedUser = ticket.slice(0, dot);
  const nonce = ticket.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) return null;
  const bytes = fromBase64Url(encodedUser);
  if (!bytes || bytes.length === 0) return null;
  try {
    const userId = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    return userId ? { userId, nonce } : null;
  } catch {
    return null;
  }
}

function ticketKey(nonce: string): string {
  return `ticket:${nonce}`;
}

function randomNonce(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

function attachmentOf(ws: WebSocket): BridgeTabAttachment {
  return ws.deserializeAttachment() as BridgeTabAttachment;
}

function sendJson(ws: WebSocket, payload: unknown): boolean {
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

/**
 * Per-user hibernating WebSocket bridge between camNC browser tabs and the MCP Worker.
 * Tickets are single-use and short-lived (30s). `snapshot_request` only queries tabs
 * that have explicitly opted in via `chatLinkEnabled: true`.
 */
export class DesignBridge extends DurableObject<Env> {
  private pendingSnapshots = new Map<string, PendingSnapshot>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(BRIDGE_KEEPALIVE_PING, BRIDGE_KEEPALIVE_PONG));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/internal/ticket' && request.method === 'POST') {
      return this.handleCreateTicket(request);
    }
    if (url.pathname === '/internal/notify-draft' && request.method === 'POST') {
      return this.handleNotifyDraft(request);
    }
    if (url.pathname === '/internal/notify-settings' && request.method === 'POST') {
      return this.handleNotifySettings(request);
    }
    if (url.pathname === '/internal/open-design' && request.method === 'POST') {
      return this.handleOpenDesign();
    }
    if (url.pathname === '/bridge' && request.method === 'GET') {
      return this.handleBridgeUpgrade(request, url);
    }

    return Response.json({ error: 'not_found' }, { status: 404 });
  }

  private async handleCreateTicket(request: Request): Promise<Response> {
    let body: { userId?: unknown };
    try {
      body = (await request.json()) as { userId?: unknown };
    } catch {
      return Response.json({ error: 'invalid_json' }, { status: 400 });
    }
    if (typeof body?.userId !== 'string' || !body.userId) {
      return Response.json({ error: 'invalid_user_id' }, { status: 400 });
    }
    const now = Date.now();
    await this.pruneExpiredTickets(now);

    const nonce = randomNonce();
    const expiresAt = now + BRIDGE_TICKET_TTL_MS;
    await this.ctx.storage.put<StoredTicket>(ticketKey(nonce), { userId: body.userId, expiresAt });

    return Response.json({
      ticket: encodeBridgeTicket(body.userId, nonce),
      expiresAt,
    });
  }

  private async handleBridgeUpgrade(request: Request, url: URL): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const decoded = decodeBridgeTicket(url.searchParams.get('ticket'));
    if (!decoded) {
      return Response.json({ error: 'invalid_ticket' }, { status: 401 });
    }
    const key = ticketKey(decoded.nonce);
    const stored = await this.ctx.storage.get<StoredTicket>(key);
    // Single-use: burn immediately even if expired or mismatched.
    if (stored) await this.ctx.storage.delete(key);

    if (!stored || stored.userId !== decoded.userId || stored.expiresAt <= Date.now()) {
      return Response.json({ error: 'invalid_ticket' }, { status: 401 });
    }

    this.closeStaleSockets();
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const now = Date.now();
    server.serializeAttachment({
      tabId: crypto.randomUUID(),
      chatLinkEnabled: false,
      joinedAt: now,
      updatedAt: now,
    } satisfies BridgeTabAttachment);

    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleNotifyDraft(request: Request): Promise<Response> {
    let body: { draft?: { mode?: string } };
    try {
      body = (await request.json()) as { draft?: { mode?: string } };
    } catch {
      return Response.json({ error: 'invalid_json' }, { status: 400 });
    }
    if (!body?.draft || typeof body.draft !== 'object') {
      return Response.json({ error: 'invalid_draft' }, { status: 400 });
    }
    const type = body.draft.mode === 'proposal' ? 'proposal_ready' : 'draft_ready';
    let notified = 0;
    for (const ws of this.openSockets()) {
      if (sendJson(ws, { t: type, draft: body.draft })) notified++;
    }
    return Response.json({ ok: true, notified });
  }

  private async handleNotifySettings(request: Request): Promise<Response> {
    let body: { updatedAt?: unknown; summary?: unknown };
    try {
      body = (await request.json()) as { updatedAt?: unknown; summary?: unknown };
    } catch {
      return Response.json({ error: 'invalid_json' }, { status: 400 });
    }
    if (typeof body?.updatedAt !== 'string' || !body.updatedAt) {
      return Response.json({ error: 'invalid_updated_at' }, { status: 400 });
    }
    this.closeStaleSockets();
    const payload = {
      t: 'settings_updated' as const,
      updatedAt: body.updatedAt,
      ...(typeof body.summary === 'string' && body.summary ? { summary: body.summary } : {}),
    };
    let notified = 0;
    for (const ws of this.openSockets()) {
      if (sendJson(ws, payload)) notified++;
    }
    return Response.json({ ok: true, notified });
  }

  private async handleOpenDesign(): Promise<Response> {
    this.closeStaleSockets();
    const open = this.openSockets();
    const linked = open
      .filter(ws => attachmentOf(ws).chatLinkEnabled === true)
      .sort((a, b) => attachmentOf(b).updatedAt - attachmentOf(a).updatedAt);

    const target = linked[0];
    if (!target) {
      return Response.json({
        ok: false,
        error:
          open.length > 0
            ? 'No open design is linked to chat. Enable the "Chat link" toggle in camNC first.'
            : 'No camNC browser tab is connected.',
      } satisfies BridgeOpenDesignResponse);
    }

    const tab = attachmentOf(target);
    const requestId = crypto.randomUUID();
    const response = await new Promise<BridgeOpenDesignResponse>(resolve => {
      const timer = setTimeout(() => {
        this.pendingSnapshots.delete(requestId);
        resolve({ ok: false, error: 'Timed out waiting for open design snapshot from camNC.' });
      }, BRIDGE_OPEN_DESIGN_TIMEOUT_MS);

      this.pendingSnapshots.set(requestId, { ws: target, timer, resolve });
      if (!sendJson(target, { t: 'snapshot_request', requestId })) {
        clearTimeout(timer);
        this.pendingSnapshots.delete(requestId);
        resolve({ ok: false, error: 'Failed to contact the linked camNC tab.' });
      }
    });

    if (response.ok) {
      return Response.json({
        ...response,
        tab: {
          tabId: tab.tabId,
          ...(tab.documentId !== undefined && { documentId: tab.documentId }),
          ...(tab.documentName !== undefined && { documentName: tab.documentName }),
          ...(tab.revision !== undefined && { revision: tab.revision }),
          ...(tab.projectName !== undefined && { projectName: tab.projectName }),
          ...(tab.studioCount !== undefined && { studioCount: tab.studioCount }),
        },
      } satisfies BridgeOpenDesignResponse);
    }
    return Response.json(response);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string' || message.length > MAX_BRIDGE_MESSAGE_BYTES) {
      ws.close(1009, 'message too big or binary');
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(message) as Record<string, unknown>;
    } catch {
      sendJson(ws, { t: 'error', code: 'bad-message' });
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      sendJson(ws, { t: 'error', code: 'bad-message' });
      return;
    }

    if (msg.t === 'tab_state') {
      const prev = attachmentOf(ws);
      const tabId = typeof msg.tabId === 'string' && msg.tabId ? msg.tabId : prev.tabId;
      ws.serializeAttachment({
        tabId,
        chatLinkEnabled: Boolean(msg.chatLinkEnabled),
        ...(typeof msg.documentId === 'string' && { documentId: msg.documentId }),
        ...(typeof msg.documentName === 'string' && { documentName: msg.documentName }),
        ...(typeof msg.revision === 'number' && Number.isFinite(msg.revision) && { revision: msg.revision }),
        ...(typeof msg.projectName === 'string' && { projectName: msg.projectName }),
        ...(typeof msg.studioCount === 'number' && Number.isFinite(msg.studioCount) && { studioCount: msg.studioCount }),
        joinedAt: prev.joinedAt,
        updatedAt: Date.now(),
      } satisfies BridgeTabAttachment);
      return;
    }

    if (msg.t === 'snapshot_response' && typeof msg.requestId === 'string') {
      const pending = this.pendingSnapshots.get(msg.requestId);
      if (!pending || pending.ws !== ws) return;
      clearTimeout(pending.timer);
      this.pendingSnapshots.delete(msg.requestId);
      pending.resolve({
        ok: Boolean(msg.ok),
        ...(msg.document !== undefined && { document: msg.document }),
        ...(typeof msg.error === 'string' && { error: msg.error }),
      });
      return;
    }

    sendJson(ws, { t: 'error', code: 'bad-message' });
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    this.onSocketGone(ws, code);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.onSocketGone(ws, 1011);
  }

  private onSocketGone(ws: WebSocket, code: number): void {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'closed');
    } catch {
      // Already closed.
    }
    for (const [requestId, pending] of this.pendingSnapshots) {
      if (pending.ws !== ws) continue;
      clearTimeout(pending.timer);
      this.pendingSnapshots.delete(requestId);
      pending.resolve({ ok: false, error: 'Linked camNC browser tab disconnected.' });
    }
  }

  private closeStaleSockets(): void {
    const now = Date.now();
    for (const ws of this.openSockets()) {
      const lastPing = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? attachmentOf(ws).joinedAt;
      if (now - lastPing > BRIDGE_STALE_AFTER_MS) {
        this.onSocketGone(ws, 1001);
      }
    }
  }

  private openSockets(): WebSocket[] {
    return this.ctx.getWebSockets().filter(ws => ws.readyState === WebSocket.OPEN);
  }

  private async pruneExpiredTickets(now: number): Promise<void> {
    const entries = await this.ctx.storage.list<StoredTicket>({ prefix: 'ticket:' });
    const expired: string[] = [];
    for (const [key, value] of entries) {
      if (!value || value.expiresAt <= now) expired.push(key);
    }
    if (expired.length > 0) await this.ctx.storage.delete(expired);
  }
}
