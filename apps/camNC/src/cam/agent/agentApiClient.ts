import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';
import { getAgentAuthSnapshot, type AgentTokenGetter } from './agentAuth';

export type AgentDraftStatus = 'pending' | 'opened' | 'applied' | 'dismissed';
export type AgentDraftMode = 'new' | 'proposal';

export interface AgentDraftSummary {
  id: string;
  sessionId: string;
  mode: AgentDraftMode;
  targetDocId: string | null;
  baseRevision: number | null;
  revisionSeq: number;
  title: string;
  summary: string;
  warnings: unknown[];
  status: AgentDraftStatus;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

export interface AgentDraftDetail extends AgentDraftSummary {
  document: unknown;
  scriptSource: string;
}

export interface BridgeTicketResponse {
  ticket: string;
  expiresAt: number | string;
}

export class AgentApiError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'AgentApiError';
    this.status = status;
    this.code = code;
  }
}

export class AgentUnauthorizedError extends AgentApiError {
  constructor(message = 'Sign in to access chat drafts.') {
    super(message, 401, 'unauthorized');
    this.name = 'AgentUnauthorizedError';
  }
}

export class AgentDraftNotFoundError extends AgentApiError {
  constructor(message = 'This chat draft is missing or has expired.') {
    super(message, 404, 'not-found');
    this.name = 'AgentDraftNotFoundError';
  }
}

export class BridgeUnavailableError extends AgentApiError {
  constructor(message = 'Live chat bridge is unavailable.') {
    super(message, 503, 'bridge-unavailable');
    this.name = 'BridgeUnavailableError';
  }
}

export interface AgentApiClient {
  listDrafts(): Promise<AgentDraftSummary[]>;
  getDraft(id: string): Promise<AgentDraftDetail>;
  updateDraftStatus(id: string, status: Exclude<AgentDraftStatus, 'pending'>): Promise<void>;
  requestBridgeTicket(): Promise<BridgeTicketResponse>;
}

async function readErrorBody(response: Response): Promise<{ error?: string }> {
  try {
    return (await response.json()) as { error?: string };
  } catch {
    return {};
  }
}

/** Creates a typed HTTP client for `/api/agent/*` endpoints authenticated via Clerk bearer tokens. */
export function createAgentApiClient(
  getToken: AgentTokenGetter | (() => Promise<string | null>) = () => getAgentAuthSnapshot().getToken?.() ?? Promise.resolve(null),
  fetchFn: typeof fetch = fetch
): AgentApiClient {
  async function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
    if (isDemoMode() || isDesktopApp()) {
      throw new AgentUnauthorizedError('Chat drafts require a signed-in camNC web account.');
    }
    const token = await getToken();
    if (!token) throw new AgentUnauthorizedError();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    const response = await fetchFn(path, { ...init, headers });
    if (response.status === 401) throw new AgentUnauthorizedError();
    if (response.status === 404) throw new AgentDraftNotFoundError();
    if (response.status === 503) {
      const body = await readErrorBody(response);
      if (body.error === 'bridge-unavailable' || path === '/api/agent/bridge-ticket') {
        throw new BridgeUnavailableError();
      }
    }
    if (!response.ok) {
      const body = await readErrorBody(response);
      throw new AgentApiError(body.error || `Request failed (${response.status}).`, response.status, body.error);
    }
    return response;
  }

  return {
    async listDrafts() {
      const response = await authedFetch('/api/agent/drafts');
      const body = (await response.json()) as { drafts?: AgentDraftSummary[] };
      return Array.isArray(body.drafts) ? body.drafts : [];
    },

    async getDraft(id: string) {
      const response = await authedFetch(`/api/agent/drafts/${encodeURIComponent(id)}`);
      const body = (await response.json()) as { draft: AgentDraftDetail };
      return body.draft;
    },

    async updateDraftStatus(id: string, status: Exclude<AgentDraftStatus, 'pending'>) {
      await authedFetch(`/api/agent/drafts/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        keepalive: true,
        body: JSON.stringify({ status }),
      });
    },

    async requestBridgeTicket() {
      const response = await authedFetch('/api/agent/bridge-ticket', { method: 'POST' });
      return (await response.json()) as BridgeTicketResponse;
    },
  };
}

export const agentDraftsQueryKey = ['agent', 'drafts'] as const;

export const agentApiClient = createAgentApiClient();
