import { createClerkClient } from '@clerk/backend';
import { kAppUrls } from '@wbcnc/public-config/urls';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { type AgentApiOptions, handleAgentApi } from './agentApi';
import { users } from './schema';

export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  DESIGN_BRIDGE?: DurableObjectNamespace;
  CLERK_SECRET_KEY: string;
  CLERK_PUBLISHABLE_KEY: string;
  /** PEM public key of the Clerk instance, lets us verify sessions without a network call. */
  CLERK_JWT_KEY?: string;
  /** Comma-separated list of additional allowed Clerk authorizedParties (azp) origins. */
  CLERK_AUTHORIZED_PARTIES?: string;
}

const kProductionAuthorizedParties = [kAppUrls.cam, kAppUrls.main, 'https://camnc.app'];
const kPreviewOriginRe = /^https:\/\/(?:[a-z0-9-]+-)?camnc[a-z0-9-]*(?:\.[a-z0-9-]+)?\.workers\.dev$/;
const kLocalDevOriginRe = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;

export function getAuthorizedParties(env: Pick<Env, 'CLERK_AUTHORIZED_PARTIES'>, requestUrl?: string): string[] {
  const parties = new Set(kProductionAuthorizedParties);
  if (env.CLERK_AUTHORIZED_PARTIES) {
    for (const part of env.CLERK_AUTHORIZED_PARTIES.split(',')) {
      const trimmed = part.trim();
      if (trimmed) parties.add(trimmed);
    }
  }
  if (requestUrl) {
    try {
      const origin = new URL(requestUrl).origin;
      if (kPreviewOriginRe.test(origin) || kLocalDevOriginRe.test(origin)) {
        parties.add(origin);
      }
    } catch {
      // Ignore malformed URLs; Clerk will reject invalid requests.
    }
  }
  return [...parties];
}

export interface UserProfile {
  name: string;
  email: string;
}

export interface BridgeTicket {
  ticket: string;
  expiresAt: number;
}

export type BridgeTicketIssuer = (userId: string, env: Env) => Promise<BridgeTicket | null>;

/** Auth hooks, replaced in tests. */
export interface Auth {
  getUserId(request: Request, env: Env): Promise<string | null>;
  getProfile(userId: string, env: Env): Promise<UserProfile>;
  issueBridgeTicket?: BridgeTicketIssuer;
}

function clerk(env: Env) {
  return createClerkClient({
    secretKey: env.CLERK_SECRET_KEY,
    publishableKey: env.CLERK_PUBLISHABLE_KEY,
    jwtKey: env.CLERK_JWT_KEY,
  });
}

export const clerkAuth: Auth = {
  async getUserId(request, env) {
    const state = await clerk(env).authenticateRequest(request, {
      jwtKey: env.CLERK_JWT_KEY,
      authorizedParties: getAuthorizedParties(env, request.url),
    });
    return state.isAuthenticated ? state.toAuth().userId : null;
  },
  async getProfile(userId, env) {
    const user = await clerk(env).users.getUser(userId);
    return { name: user.fullName ?? '', email: user.primaryEmailAddress?.emailAddress ?? '' };
  },
};

const MAX_SETTINGS_BYTES = 1_000_000;
const textEncoder = new TextEncoder();

async function computeEtag(settings: unknown, updatedAt: string): Promise<string> {
  const payload = JSON.stringify({ settings, updatedAt });
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(payload));
  const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  return `"${hex.slice(0, 32)}"`;
}

function stripWeakPrefix(etag: string): string {
  return etag.trim().replace(/^W\//i, '');
}

function etagMatches(header: string, currentEtag: string): boolean {
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  const target = stripWeakPrefix(currentEtag);
  return trimmed.split(',').some(candidate => stripWeakPrefix(candidate) === target);
}

async function handleSettings(request: Request, env: Env, auth: Auth): Promise<Response> {
  const userId = await auth.getUserId(request, env);
  if (!userId) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const db = drizzle(env.DB);

  if (request.method === 'GET') {
    const row = await db.select({ settings: users.settings, updatedAt: users.updatedAt }).from(users).where(eq(users.id, userId)).get();
    if (!row) return Response.json({ error: 'not found' }, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    const etag = await computeEtag(row.settings, row.updatedAt);
    return Response.json({ settings: row.settings, updatedAt: row.updatedAt }, { headers: { 'Cache-Control': 'no-store', ETag: etag } });
  }

  if (request.method === 'PUT') {
    const body = await request.text();
    if (textEncoder.encode(body).byteLength > MAX_SETTINGS_BYTES) return Response.json({ error: 'too large' }, { status: 413 });
    let settings: unknown;
    try {
      settings = JSON.parse(body);
    } catch {
      return Response.json({ error: 'invalid json' }, { status: 400 });
    }
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
      return Response.json({ error: 'settings must be an object' }, { status: 400 });
    }

    const ifMatch = request.headers.get('If-Match');
    const ifNoneMatch = request.headers.get('If-None-Match');
    const existing = await db
      .select({ settings: users.settings, updatedAt: users.updatedAt })
      .from(users)
      .where(eq(users.id, userId))
      .get();

    if (ifNoneMatch?.trim() === '*' && existing) {
      return Response.json({ error: 'precondition failed' }, { status: 412 });
    }
    if (ifMatch !== null) {
      if (!existing) {
        return Response.json({ error: 'precondition failed' }, { status: 412 });
      }
      const currentEtag = await computeEtag(existing.settings, existing.updatedAt);
      if (!etagMatches(ifMatch, currentEtag)) {
        return Response.json({ error: 'precondition failed' }, { status: 412 });
      }
    }

    const nowMs = Date.now();
    const prevMs = existing ? Date.parse(existing.updatedAt) : NaN;
    // Ensure monotonic updatedAt even for concurrent writes in the same millisecond so conditional WHERE catches races.
    const nextMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
    const updatedAt = new Date(nextMs).toISOString();
    if (existing) {
      const updated = await db
        .update(users)
        .set({ settings, updatedAt })
        .where(and(eq(users.id, userId), eq(users.updatedAt, existing.updatedAt)))
        .returning({ id: users.id });
      if (updated.length === 0) {
        return Response.json({ error: 'precondition failed' }, { status: 412 });
      }
    } else {
      // First save: look up name and email once instead of on every save.
      const profile = await auth.getProfile(userId, env);
      if (ifNoneMatch?.trim() === '*') {
        const inserted = await db
          .insert(users)
          .values({ id: userId, settings, updatedAt, ...profile })
          .onConflictDoNothing()
          .returning({ id: users.id });
        if (inserted.length === 0) {
          return Response.json({ error: 'precondition failed' }, { status: 412 });
        }
      } else {
        await db
          .insert(users)
          .values({ id: userId, settings, updatedAt, ...profile })
          .onConflictDoUpdate({ target: users.id, set: { settings, updatedAt } });
      }
    }

    const etag = await computeEtag(settings, updatedAt);
    return Response.json({ updatedAt }, { status: 200, headers: { 'Cache-Control': 'no-store', ETag: etag } });
  }

  return Response.json({ error: 'method not allowed' }, { status: 405, headers: { Allow: 'GET, PUT' } });
}

export function createHandler(auth: Auth, agentOptions?: AgentApiOptions): ExportedHandler<Env> {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (url.pathname === '/api/settings') return handleSettings(request, env, auth);
      if (url.pathname === '/api/agent' || url.pathname.startsWith('/api/agent/')) {
        return handleAgentApi(request, env, auth, agentOptions);
      }
      if (url.pathname.startsWith('/api/')) return Response.json({ error: 'not found' }, { status: 404 });
      return env.ASSETS.fetch(request);
    },
  };
}

export default createHandler(clerkAuth);
