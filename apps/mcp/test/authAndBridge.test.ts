import { env, SELF } from 'cloudflare:test';
import { addRectangle, createCadDocument, createCadPart, initializeCadSolver } from '@wbcnc/cad';
import { cadScriptExamples, editCad } from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import { clerkMcpAuth } from '../src/auth';
import { BRIDGE_KEEPALIVE_PING, BRIDGE_KEEPALIVE_PONG, decodeBridgeTicket, encodeBridgeTicket } from '../src/bridge';
import type { DynamicWorkerCode, WorkerLoader } from '../src/env';
import planegcsWasmModule from '../src/generated/planegcs.wasm';
import { createHandler } from '../src/index';
import { DynamicWorkerSandbox, prepareUntrustedScriptModule } from '../src/sandbox';

function pemFromSpki(spki: ArrayBuffer): string {
  const bytes = new Uint8Array(spki);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  const b64 =
    btoa(binary)
      .match(/.{1,64}/g)
      ?.join('\n') ?? '';
  return `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----`;
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signTestJwt(params: {
  privateKey: CryptoKey;
  kid: string;
  headerTyp: string;
  payload: Record<string, unknown>;
}): Promise<string> {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: params.headerTyp, kid: params.kid }));
  const body = base64UrlEncode(JSON.stringify(params.payload));
  const signingInput = new TextEncoder().encode(`${header}.${body}`);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', params.privateKey, signingInput);
  return `${header}.${body}.${base64UrlEncode(new Uint8Array(sig))}`;
}

interface WsClient {
  ws: WebSocket;
  messages: Record<string, unknown>[];
  next: (predicate?: (msg: Record<string, unknown>) => boolean) => Promise<Record<string, unknown>>;
  send: (msg: unknown) => void;
}

async function connectBridgeWs(ticket: string, origin = 'https://run.camnc.app'): Promise<WsClient> {
  const res = await SELF.fetch(`https://mcp.test/bridge?ticket=${encodeURIComponent(ticket)}`, {
    headers: { Upgrade: 'websocket', Origin: origin },
  });
  expect(res.status).toBe(101);
  const ws = res.webSocket!;
  const messages: Record<string, unknown>[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener('message', ev => {
    if (typeof ev.data === 'string' && ev.data !== BRIDGE_KEEPALIVE_PONG) {
      messages.push(JSON.parse(ev.data) as Record<string, unknown>);
      waiters.splice(0).forEach(resolve => resolve());
    }
  });
  ws.accept();
  let cursor = 0;
  const next = async (predicate?: (msg: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
    for (;;) {
      while (cursor < messages.length) {
        const msg = messages[cursor++]!;
        if (!predicate || predicate(msg)) return msg;
      }
      await new Promise<void>(resolve => waiters.push(resolve));
    }
  };
  return { ws, messages, next, send: msg => ws.send(JSON.stringify(msg)) };
}

async function issueTicket(userId: string): Promise<{ ticket: string; expiresAt: number }> {
  const stub = env.DESIGN_BRIDGE.get(env.DESIGN_BRIDGE.idFromName(userId));
  const res = await stub.fetch('https://bridge/internal/ticket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as { ticket: string; expiresAt: number };
}

describe('OAuth 2.1 Protected Resource Metadata & Clerk auth', () => {
  it('serves PRM metadata with CORS * on both well-known paths', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const preflight = await SELF.fetch(`https://mcp.test${path}`, { method: 'OPTIONS' });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');

      const res = await SELF.fetch(`https://mcp.test${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(await res.json()).toEqual({
        resource: 'https://mcp.test/mcp',
        authorization_servers: ['https://clerk.camnc.app'],
        scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
        bearer_methods_supported: ['header'],
      });
    }
  });

  it('returns 401 with WWW-Authenticate resource_metadata when token is missing or invalid', async () => {
    const res = await SELF.fetch('https://mcp.test/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toBe(
      'Bearer resource_metadata="https://mcp.test/.well-known/oauth-protected-resource/mcp"'
    );
  });

  it('verifies Clerk at+jwt OAuth tokens, audience, tokenType, and non-empty userId', async () => {
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    )) as CryptoKeyPair;
    const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
    const pem = pemFromSpki(spki);
    const now = Math.floor(Date.now() / 1000);
    const testEnv = {
      ...env,
      CLERK_SECRET_KEY: 'sk_test_dummy',
      CLERK_JWT_KEY: pem,
      CLERK_PUBLISHABLE_KEY: 'pk_test_Y2l2aWwtY3ViLTMyLmNsZXJrLmFjY291bnRzLmRldiQ',
    };

    const validToken = await signTestJwt({
      privateKey: keyPair.privateKey,
      kid: 'kid-1',
      headerTyp: 'at+jwt',
      payload: {
        iss: 'https://clerk.camnc.app',
        sub: 'user_oauth_123',
        aud: 'https://mcp.test/mcp',
        azp: 'client_123',
        scope: 'profile email',
        iat: now - 10,
        exp: now + 300,
      },
    });
    const validReq = new Request('https://mcp.test/mcp', {
      headers: { Authorization: `Bearer ${validToken}` },
    });
    expect(await clerkMcpAuth.authenticate(validReq, testEnv)).toMatchObject({ userId: 'user_oauth_123' });

    const wrongAudienceToken = await signTestJwt({
      privateKey: keyPair.privateKey,
      kid: 'kid-1',
      headerTyp: 'at+jwt',
      payload: {
        iss: 'https://clerk.camnc.app',
        sub: 'user_oauth_123',
        aud: 'https://wrong-resource.example/mcp',
        iat: now - 10,
        exp: now + 300,
      },
    });
    const wrongAudReq = new Request('https://mcp.test/mcp', {
      headers: { Authorization: `Bearer ${wrongAudienceToken}` },
    });
    expect(await clerkMcpAuth.authenticate(wrongAudReq, testEnv)).toBeNull();

    const handler = createHandler();
    const unauthorizedRes = await handler.fetch!(wrongAudReq as never, testEnv, {} as ExecutionContext);
    expect(unauthorizedRes.status).toBe(401);
  });
});

describe('DesignBridge Durable Object', () => {
  it('encodes and decodes base64url(userId).nonce tickets', () => {
    const ticket = encodeBridgeTicket('user_abc+123/xyz', 'nonce_val_99');
    expect(decodeBridgeTicket(ticket)).toEqual({ userId: 'user_abc+123/xyz', nonce: 'nonce_val_99' });
    expect(decodeBridgeTicket('invalid')).toBeNull();
    expect(decodeBridgeTicket('a.b.c')).toBeNull();
  });

  it('rejects disallowed Origins, invalid/reused tickets, and answers keep-alive pings', async () => {
    const userId = `user-sec-${crypto.randomUUID()}`;
    const { ticket } = await issueTicket(userId);

    const badOrigin = await SELF.fetch(`https://mcp.test/bridge?ticket=${encodeURIComponent(ticket)}`, {
      headers: { Upgrade: 'websocket', Origin: 'https://evil.example' },
    });
    expect(badOrigin.status).toBe(403);

    const client = await connectBridgeWs(ticket);
    const pong = new Promise<string>(resolve => {
      client.ws.addEventListener('message', ev => {
        if (ev.data === BRIDGE_KEEPALIVE_PONG) resolve(ev.data);
      });
    });
    client.ws.send(BRIDGE_KEEPALIVE_PING);
    expect(await pong).toBe(BRIDGE_KEEPALIVE_PONG);

    // Reusing the same single-use ticket fails
    const replay = await SELF.fetch(`https://mcp.test/bridge?ticket=${encodeURIComponent(ticket)}`, {
      headers: { Upgrade: 'websocket', Origin: 'https://run.camnc.app' },
    });
    expect(replay.status).toBe(401);

    const malformed = await SELF.fetch('https://mcp.test/bridge?ticket=not-valid', {
      headers: { Upgrade: 'websocket', Origin: 'https://run.camnc.app' },
    });
    expect(malformed.status).toBe(401);

    client.ws.close(1000);
  });

  it('enforces chatLinkEnabled opt-in gating on open-design snapshots', async () => {
    const userId = `user-link-${crypto.randomUUID()}`;
    const { ticket } = await issueTicket(userId);
    const client = await connectBridgeWs(ticket);

    client.send({ t: 'tab_state', tabId: 'tab-1', chatLinkEnabled: false, documentId: 'doc-1', revision: 3 });
    await new Promise(resolve => setTimeout(resolve, 25));

    const stub = env.DESIGN_BRIDGE.get(env.DESIGN_BRIDGE.idFromName(userId));
    const denied = await (await stub.fetch('https://bridge/internal/open-design', { method: 'POST' })).json<{
      ok: boolean;
      error?: string;
    }>();
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain('Chat link');
    expect(client.messages).toHaveLength(0);

    client.send({ t: 'tab_state', tabId: 'tab-1', chatLinkEnabled: true, documentId: 'doc-1', revision: 3 });
    await new Promise(resolve => setTimeout(resolve, 25));

    const doc = createCadDocument();
    doc.id = 'doc-1';
    doc.name = 'Shelf';
    doc.revision = 3;
    doc.parts.push(createCadPart('Side'));

    const snapshotPromise = stub.fetch('https://bridge/internal/open-design', { method: 'POST' });
    const reqMsg = await client.next(msg => msg.t === 'snapshot_request');
    client.send({ t: 'snapshot_response', requestId: reqMsg.requestId, ok: true, document: doc });

    const granted = await (await snapshotPromise).json<{ ok: boolean; document?: { id: string } }>();
    expect(granted.ok).toBe(true);
    expect(granted.document?.id).toBe('doc-1');

    client.ws.close(1000);
  });
});

describe('DynamicWorkerSandbox (env.LOADER)', () => {
  it('isolates untrusted scripts with globalOutbound: null, { wasm: ArrayBuffer }, timeout, and trusted reinspection', async () => {
    const base = createCadDocument();
    const part = createCadPart('Plate');
    part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 100, height: 50, dimensioned: true, positioned: true });
    base.parts.push(part);
    const capturedSpecs: DynamicWorkerCode[] = [];

    const mockLoader: WorkerLoader = {
      get(_id, factory) {
        return {
          getEntrypoint() {
            return {
              async fetch() {
                const spec = await factory();
                capturedSpecs.push(spec);
                return Response.json({
                  ok: true,
                  document: base,
                  parts: [],
                  report: { ok: true, status: 'valid', errors: [], warnings: [], parts: [] },
                });
              },
            } as unknown as Fetcher;
          },
        };
      },
    };

    const planegcsWasm = new Uint8Array([0, 97, 115, 109]).buffer;
    const sandbox = new DynamicWorkerSandbox({
      loader: mockLoader,
      planegcsWasm,
      workerCode: 'export default {}',
    });

    const checked = await sandbox.check("import { design } from '@wbcnc/cad-script'; export default design(d => {});", base);
    expect(checked.ok).toBe(true);
    expect(capturedSpecs).toHaveLength(1);
    expect(capturedSpecs[0]!.globalOutbound).toBeNull();
    expect(capturedSpecs[0]!.modules['planegcs.wasm']).toEqual({ wasm: planegcsWasm });
    expect(typeof capturedSpecs[0]!.modules['user-script.js']).toBe('string');
    expect(typeof capturedSpecs[0]!.modules['worker.js']).toBe('string');

    // finalize never invokes env.LOADER or user JS
    const finalized = await sandbox.finalize(checked);
    expect(finalized.ok).toBe(true);
    expect(capturedSpecs).toHaveLength(1);

    // Timeout enforcement
    const slowLoader: WorkerLoader = {
      get() {
        return {
          getEntrypoint() {
            return {
              fetch() {
                return new Promise(() => {});
              },
            } as unknown as Fetcher;
          },
        };
      },
    };
    const timedSandbox = new DynamicWorkerSandbox({
      loader: slowLoader,
      planegcsWasm,
      workerCode: 'export default {}',
      timeoutMs: 30,
    });
    const timedOut = await timedSandbox.check('d => {}', base);
    expect(timedOut.ok).toBe(false);
    expect(timedOut.scriptError).toContain('exceeded');

    // Disallowed import is rejected cleanly
    expect(() => prepareUntrustedScriptModule("import fs from 'node:fs'; export default d => {};")).toThrow();
    // stepStool is whitelisted in the untrusted script sandbox module wrapper
    expect(
      prepareUntrustedScriptModule("import { design, stepStool } from '@wbcnc/cad-script'; export default design(d => stepStool()(d));")
    ).toContain('export default (design, cupboard, panelChair, frameStool, stepStool) =>');

    // Candidate document ID tampering is rejected outside the isolate
    const tamperedDoc = { ...base, id: 'tampered-id' };
    const tamperLoader: WorkerLoader = {
      get() {
        return {
          getEntrypoint() {
            return {
              async fetch() {
                return Response.json({
                  ok: true,
                  document: tamperedDoc,
                  parts: [],
                  report: { ok: true, status: 'valid', errors: [], warnings: [], parts: [] },
                });
              },
            } as unknown as Fetcher;
          },
        };
      },
    };
    const tamperSandbox = new DynamicWorkerSandbox({
      loader: tamperLoader,
      planegcsWasm,
      workerCode: 'export default {}',
    });
    const tamperedResult = await tamperSandbox.check('d => {}', base);
    expect(tamperedResult.ok).toBe(false);
    expect(tamperedResult.scriptError).toContain('same design');
  });

  it('executes a real CAD script end-to-end inside env.LOADER and blocks outbound fetch via globalOutbound: null', async () => {
    if (!env.LOADER) return;
    const base = createCadDocument();
    base.parts.push(createCadPart('Part 1'));
    const sandbox = new DynamicWorkerSandbox({ loader: env.LOADER });
    const source = `
      import { design } from '@wbcnc/cad-script';
      export default design(d => {
        d.variable('board', '18mm');
        const p = d.newPart('Plate', { thickness: 'board' });
        p.profile.rect({ at: [0, 0], w: 200, h: 120 });
      });
    `;
    const checked = await sandbox.check(source, base, { views: ['top'] });
    expect(checked.scriptError).toBeUndefined();
    expect(checked.report.errors).toEqual([]);
    expect(checked.ok).toBe(true);
    expect(checked.parts.length).toBeGreaterThan(0);

    const drawings = await sandbox.renderViews(checked.document, checked.parts, { views: ['top'] });
    expect(drawings).toHaveLength(1);
    expect(drawings[0]!.pngBase64?.startsWith('iVBORw0KGgo')).toBe(true);

    const finalized = await sandbox.finalize(checked);
    expect(finalized.ok).toBe(true);

    // Verify globalOutbound: null prevents outbound network calls from inside the isolate
    const netAttempt = await sandbox.check(
      `import { design } from '@wbcnc/cad-script'; export default design(d => { fetch('https://example.com'); });`,
      base
    );
    expect(netAttempt.ok).toBe(false);
    expect(netAttempt.scriptError).toBeTruthy();
  }, 20_000);

  it('executes pitched-dollhouse (part.rotate + part.move) and renders shaded iso PNG inside env.LOADER', async () => {
    if (!env.LOADER) return;
    const sandbox = new DynamicWorkerSandbox({ loader: env.LOADER });
    const dollhouseJs = cadScriptExamples['pitched-dollhouse']!.replace(
      /\(\s*name:\s*string,\s*offset:\s*string\s*\)/g,
      '(name, offset)'
    ).replace(/\s+as const/g, '');
    const dollhouse = await sandbox.check(dollhouseJs, createCadDocument());
    expect(dollhouse.scriptError).toBeUndefined();
    expect(dollhouse.ok).toBe(true);
    const isoDrawings = await sandbox.renderViews(dollhouse.document, dollhouse.parts, { views: ['iso'] });
    expect(isoDrawings).toHaveLength(1);
    expect(isoDrawings[0]!.name).toBe('iso');
    expect(isoDrawings[0]!.pngBase64?.startsWith('iVBORw0KGgo')).toBe(true);
  }, 20_000);

  it('surfaces structuralWarnings (unjoined-part) and fixedSizeWarnings in check & finalize, and renders shaded iso PNG for part.rotate/move', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const base = createCadDocument();
    const unjoinedEdited = await editCad(base, d => {
      const floor = d.newPart('Base', { thickness: 6 });
      floor.profile.rect({ at: [0, 0], w: 100, h: 80 });
      floor.drawOn('top', { offset: 0 });

      const loft = d.newPart('Loft', { thickness: 6 });
      loft.profile.rect({ at: [6, 6], w: 88, h: 68 });
      loft.drawOn('top', { offset: 30 });

      const roof = d.newPart('Roof', { thickness: 6 });
      roof.profile.rect({ at: [0, 0], w: 100, h: 50 });
      roof.drawOn('top', { offset: 60 });
      roof.rotate({ about: [0, 0, 60], axis: 'x', degrees: 36.87 });
      roof.move({ by: [0, 2, 0] });
    });
    expect(unjoinedEdited.ok).toBe(true);

    const mockLoader: WorkerLoader = {
      get() {
        return {
          getEntrypoint() {
            return {
              async fetch() {
                return Response.json(unjoinedEdited);
              },
            } as unknown as Fetcher;
          },
        };
      },
    };

    const sandbox = new DynamicWorkerSandbox({
      loader: mockLoader,
      workerCode: 'export default {}',
    });

    const checked = await sandbox.check('d => {}', base, { toolpaths: false });
    expect(checked.ok).toBe(true);
    expect(checked.report.warnings.some(w => w.code === 'unjoined-part' && w.part === 'Loft')).toBe(true);
    expect(checked.report.warnings.some(w => w.code === 'fixed-thickness')).toBe(true);

    const iso = await sandbox.renderViews(checked.document, checked.parts, { views: ['iso'] });
    expect(iso).toHaveLength(1);
    expect(iso[0]!.name).toBe('iso');
    expect(iso[0]!.svg).toContain('ISO ·');
    expect(iso[0]!.pngBase64?.startsWith('iVBORw0KGgo')).toBe(true);

    const finalized = await sandbox.finalize(checked, { bit: 3.175 });
    expect(finalized.ok).toBe(true);
    expect(finalized.report.warnings.some(w => w.code === 'unjoined-part' && w.part === 'Loft')).toBe(true);
    expect(finalized.report.warnings.some(w => w.code === 'fixed-thickness')).toBe(true);
  });
});
