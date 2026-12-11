// Client for the settings API served by the camNC Worker (worker/index.ts).
import { isDemoMode } from '@/lib/demo/demo-mode';

type TokenGetter = () => Promise<string | null>;

let getToken: TokenGetter | null = null;
let currentEtag: string | null = null;

export class SettingsConflictError extends Error {
  readonly status = 412;
  constructor(message = 'Your settings were updated on another device. Reload to load the latest settings.') {
    super(message);
    this.name = 'SettingsConflictError';
  }
}

/** Set by SettingsSyncGate while a user is signed in, null otherwise. */
export function setSettingsAuth(getter: TokenGetter | null) {
  getToken = getter;
  if (!getter) currentEtag = null;
}

export function clearSettingsSyncState() {
  currentEtag = null;
}

export function getSettingsEtag() {
  return currentEtag;
}

export function setSettingsEtag(etag: string | null) {
  currentEtag = etag;
}

async function authHeaders(): Promise<Record<string, string> | null> {
  // Last line of defence: the demo must never read or write a real user's settings.
  if (isDemoMode()) return null;
  const token = await getToken?.();
  return token ? { Authorization: `Bearer ${token}` } : null;
}

const textEncoder = new TextEncoder();

/** Fetches the signed-in user's serialized settings and ETag without mutating `currentEtag`. */
export async function fetchUserSettingsWithEtag(options?: {
  signal?: AbortSignal;
}): Promise<{ settings: unknown; etag: string | null } | null> {
  const headers = await authHeaders();
  if (!headers || options?.signal?.aborted) return null;
  const resp = await fetch('/api/settings', { headers, cache: 'no-store', signal: options?.signal });
  if (options?.signal?.aborted) return null;
  if (resp.status === 404) {
    return null;
  }
  if (!resp.ok) throw new Error(`Loading settings failed: ${resp.status}`);
  const etag = resp.headers?.get('ETag') ?? null;
  const body = (await resp.json()) as { settings: unknown };
  return { settings: body.settings, etag };
}

/** Returns the signed-in user's serialized settings, or null if signed out or none saved yet. */
export async function fetchUserSettings(options?: { signal?: AbortSignal }): Promise<unknown | null> {
  const fetched = await fetchUserSettingsWithEtag(options);
  if (options?.signal?.aborted) return null;
  if (!fetched) {
    currentEtag = null;
    return null;
  }
  currentEtag = fetched.etag;
  return fetched.settings;
}

/** Saves serialized settings for the signed-in user, no-op when signed out. */
export async function saveUserSettings(settings: unknown, options?: { keepalive?: boolean }) {
  const headers = await authHeaders();
  if (!headers) return;
  const requestHeaders: Record<string, string> = { ...headers, 'Content-Type': 'application/json' };
  if (currentEtag) requestHeaders['If-Match'] = currentEtag;
  const body = JSON.stringify(settings);
  // Browsers enforce a ~64 KiB UTF-8 byte limit on keepalive requests.
  const keepalive = options?.keepalive === true && textEncoder.encode(body).byteLength <= 60_000;
  const resp = await fetch('/api/settings', {
    method: 'PUT',
    headers: requestHeaders,
    body,
    ...(keepalive ? { keepalive: true } : {}),
  });
  if (resp.status === 412) {
    throw new SettingsConflictError();
  }
  if (!resp.ok) throw new Error(`Saving settings failed: ${resp.status}`);
  const nextEtag = resp.headers?.get('ETag');
  if (nextEtag) currentEtag = nextEtag;
}
