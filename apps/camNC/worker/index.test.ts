import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { clerkAuth, createHandler, getAuthorizedParties, type Auth, type Env } from './index';

function handlerFor(userId: string | null) {
  const auth: Auth = {
    getUserId: async () => userId,
    getProfile: vi.fn(async () => ({ name: 'Ada', email: 'ada@example.com' })),
  };
  return { handler: createHandler(auth), auth };
}

function call(handler: ReturnType<typeof createHandler>, init?: RequestInit) {
  const request = new Request('https://run.camnc.app/api/settings', init);
  return handler.fetch!(request as any, env, {} as ExecutionContext);
}

const settings = { json: { state: { toolDiameter: 6 }, version: 1 }, meta: {} };

function base64Url(input: ArrayBuffer | Uint8Array | string) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let cachedKeyPair: Promise<{ privateKey: CryptoKey; pem: string }> | null = null;
function getTestKeyPair() {
  cachedKeyPair ??= (async () => {
    const pair = (await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify']
    )) as CryptoKeyPair;
    const spki = (await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer;
    const b64 = btoa(String.fromCharCode(...new Uint8Array(spki)));
    const pem = `-----BEGIN PUBLIC KEY-----\n${b64.match(/.{1,64}/g)!.join('\n')}\n-----END PUBLIC KEY-----`;
    return { privateKey: pair.privateKey, pem };
  })();
  return cachedKeyPair;
}

async function createTestJwtEnv(azp: string, extraEnv: Partial<Env> = {}) {
  const { privateKey, pem } = await getTestKeyPair();
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ sub: 'user_jwt', azp, iat: now - 10, nbf: now - 10, exp: now + 300 }));
  const data = new TextEncoder().encode(`${header}.${payload}`);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, data);
  const token = `${header}.${payload}.${base64Url(sig)}`;
  const pk = `pk_test_${btoa('clerk.example.com$')}`;
  const mockEnv = { ...env, CLERK_SECRET_KEY: 'sk_test_dummy', CLERK_PUBLISHABLE_KEY: pk, CLERK_JWT_KEY: pem, ...extraEnv } as Env;
  return { token, mockEnv };
}

describe('/api/settings', () => {
  it('rejects requests without a signed-in user', async () => {
    const { handler } = handlerFor(null);
    expect((await call(handler)).status).toBe(401);
    expect((await call(handler, { method: 'PUT', body: JSON.stringify(settings) })).status).toBe(401);
  });

  it('returns 404 with Cache-Control: no-store before the first save', async () => {
    const { handler } = handlerFor('user_new');
    const resp = await call(handler);
    expect(resp.status).toBe(404);
    expect(resp.headers.get('Cache-Control')).toBe('no-store');
  });

  it('saves and loads settings with ETag, updatedAt, and Cache-Control: no-store, fetching profile once', async () => {
    const { handler, auth } = handlerFor('user_a');
    const put1 = await call(handler, { method: 'PUT', body: JSON.stringify(settings) });
    expect(put1.status).toBe(200);
    const etag1 = put1.headers.get('ETag');
    expect(etag1).toBeTruthy();

    const updated = { ...settings, json: { ...settings.json, state: { toolDiameter: 3 } } };
    const put2 = await call(handler, { method: 'PUT', body: JSON.stringify(updated), headers: { 'If-Match': etag1! } });
    expect(put2.status).toBe(200);
    const etag2 = put2.headers.get('ETag');
    expect(etag2).toBeTruthy();
    expect(etag2).not.toBe(etag1);
    expect(auth.getProfile).toHaveBeenCalledTimes(1);

    const resp = await call(handler);
    expect(resp.status).toBe(200);
    expect(resp.headers.get('Cache-Control')).toBe('no-store');
    expect(resp.headers.get('ETag')).toBe(etag2);
    const body = (await resp.json()) as { settings: unknown; updatedAt: string };
    expect(body.settings).toEqual(updated);
    expect(typeof body.updatedAt).toBe('string');
    const row = await env.DB.prepare('select name, email from users where id = ?').bind('user_a').first();
    expect(row).toEqual({ name: 'Ada', email: 'ada@example.com' });
  });

  it('enforces optimistic concurrency via If-Match and rejects stale writes with 412', async () => {
    const { handler } = handlerFor('user_etag');
    expect((await call(handler, { method: 'PUT', body: JSON.stringify(settings), headers: { 'If-Match': '"missing"' } })).status).toBe(412);

    const first = await call(handler, { method: 'PUT', body: JSON.stringify(settings), headers: { 'If-None-Match': '*' } });
    expect(first.status).toBe(200);
    const staleEtag = first.headers.get('ETag')!;

    expect((await call(handler, { method: 'PUT', body: JSON.stringify(settings), headers: { 'If-None-Match': '*' } })).status).toBe(412);

    const secondData = { ...settings, json: { ...settings.json, state: { toolDiameter: 8 } } };
    const second = await call(handler, { method: 'PUT', body: JSON.stringify(secondData), headers: { 'If-Match': staleEtag } });
    expect(second.status).toBe(200);

    const conflict = await call(handler, {
      method: 'PUT',
      body: JSON.stringify({ ...settings, json: { ...settings.json, state: { toolDiameter: 99 } } }),
      headers: { 'If-Match': staleEtag },
    });
    expect(conflict.status).toBe(412);

    const current = (await (await call(handler)).json()) as { settings: unknown };
    expect(current.settings).toEqual(secondData);
  });

  it('rejects one of two concurrent PUTs with the same If-Match within the same millisecond', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
    try {
      const { handler } = handlerFor('user_same_ms');
      const initial = await call(handler, { method: 'PUT', body: JSON.stringify(settings) });
      expect(initial.status).toBe(200);
      const etag = initial.headers.get('ETag')!;

      const a = { ...settings, json: { ...settings.json, state: { toolDiameter: 4 } } };
      const b = { ...settings, json: { ...settings.json, state: { toolDiameter: 10 } } };
      const [r1, r2] = await Promise.all([
        call(handler, { method: 'PUT', body: JSON.stringify(a), headers: { 'If-Match': etag } }),
        call(handler, { method: 'PUT', body: JSON.stringify(b), headers: { 'If-Match': etag } }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 412]);
      expect(r1.headers.get('ETag') ?? r2.headers.get('ETag')).not.toBe(etag);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps users apart', async () => {
    await call(handlerFor('user_b').handler, { method: 'PUT', body: JSON.stringify(settings) });
    expect((await call(handlerFor('user_c').handler)).status).toBe(404);
  });

  it('rejects invalid bodies and multi-byte UTF-8 payloads over 1 MB', async () => {
    const { handler } = handlerFor('user_d');
    expect((await call(handler, { method: 'PUT', body: 'not json' })).status).toBe(400);
    expect((await call(handler, { method: 'PUT', body: '[1]' })).status).toBe(400);
    expect((await call(handler, { method: 'PUT', body: 'x'.repeat(1_000_001) })).status).toBe(413);
    // Multi-byte UTF-8: 250,001 4-byte emoji = 500,002 UTF-16 code units (< 1_000_000), but > 1_000_000 UTF-8 bytes.
    const multibyte = JSON.stringify({ text: '😀'.repeat(250_001) });
    expect(multibyte.length).toBeLessThan(1_000_000);
    expect(new TextEncoder().encode(multibyte).byteLength).toBeGreaterThan(1_000_000);
    expect((await call(handler, { method: 'PUT', body: multibyte })).status).toBe(413);
  });

  it('rejects other methods', async () => {
    expect((await call(handlerFor('user_e').handler, { method: 'DELETE' })).status).toBe(405);
  });
});

describe('Clerk authorizedParties', () => {
  it('includes production origins, configured CLERK_AUTHORIZED_PARTIES, and safe preview/local origins', () => {
    expect(getAuthorizedParties({}, 'https://pr-42-camnc-preview.acct.workers.dev/api/settings')).toContain(
      'https://pr-42-camnc-preview.acct.workers.dev'
    );
    expect(getAuthorizedParties({}, 'https://unrelated.workers.dev/api/settings')).not.toContain('https://unrelated.workers.dev');
    expect(getAuthorizedParties({ CLERK_AUTHORIZED_PARTIES: 'https://staging.camnc.app, http://localhost:5173' })).toEqual(
      expect.arrayContaining(['https://run.camnc.app', 'https://staging.camnc.app', 'http://localhost:5173'])
    );
  });

  it('allows tokens from authorizedParties and rejects tokens with an unauthorized azp', async () => {
    const allowed = await createTestJwtEnv('https://run.camnc.app');
    const okReq = new Request('https://run.camnc.app/api/settings', { headers: { Authorization: `Bearer ${allowed.token}` } });
    expect(await clerkAuth.getUserId(okReq, allowed.mockEnv)).toBe('user_jwt');

    const disallowed = await createTestJwtEnv('https://evil.example');
    const badReq = new Request('https://run.camnc.app/api/settings', { headers: { Authorization: `Bearer ${disallowed.token}` } });
    expect(await clerkAuth.getUserId(badReq, disallowed.mockEnv)).toBeNull();

    const customAllowed = await createTestJwtEnv('https://staging.camnc.app', {
      CLERK_AUTHORIZED_PARTIES: 'https://staging.camnc.app',
    });
    const customReq = new Request('https://run.camnc.app/api/settings', { headers: { Authorization: `Bearer ${customAllowed.token}` } });
    expect(await clerkAuth.getUserId(customReq, customAllowed.mockEnv)).toBe('user_jwt');
  });
});
