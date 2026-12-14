import { env } from 'cloudflare:test';
import { createCadDocument, createCadPart, initializeCadSolver, type CadDocument } from '@wbcnc/cad';
import type { CadSandbox } from '@wbcnc/cad-assistant-core';
import { editCad, type CadDrawing, type CadEditResult } from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import { BRIDGE_KEEPALIVE_PONG } from '../src/bridge';
import planegcsWasmModule from '../src/generated/planegcs.wasm';
import { createHandler } from '../src/index';
import { resolveEffectiveCheckBit } from '../src/finalizeDraft';
import { MCP_PREVIEW_MIME_TYPE, MCP_PREVIEW_RESOURCE_URI } from '../src/previewWidget';

function validReport(doc: CadDocument, width = 400, height = 300, thickness = 18) {
  return {
    ok: true,
    status: 'valid' as const,
    errors: [],
    warnings: [{ code: 'demo-warn', message: 'Check edge grain orientation.' }],
    parts: doc.parts.map(part => ({
      id: part.id,
      ref: part.id.slice(0, 6),
      name: part.name,
      thickness,
      outline: { at: [0, 0] as [number, number], size: [width, height] as [number, number] },
      holes: 0,
      cuts: [],
      sketches: [],
    })),
    assembly: {
      collisions: [],
      parts: [
        {
          name: doc.parts[0]?.name ?? 'Board',
          ref: 'b1',
          at: [0, 0, 0] as [number, number, number],
          size: [width, height, thickness] as [number, number, number],
        },
      ],
    },
  };
}

function makeSandboxFactory(
  options: {
    onCheck?: (source: string) => void;
    onFinalize?: (bit: number | undefined) => void;
    onRenderViews?: (views: unknown) => void;
  } = {}
) {
  return (): CadSandbox => ({
    async check(source, base): Promise<CadEditResult> {
      options.onCheck?.(source);
      const doc = structuredClone(base);
      const match = source.match(/\/\/\s*size:\s*(\d+)x(\d+)/);
      const width = match ? Number(match[1]) : 200;
      const height = match ? Number(match[2]) : 150;

      if (source.includes('// seating-loose')) {
        const extra = createCadPart('Loose leg');
        doc.parts.push(extra);
      } else if (source.includes('// mortise-cut')) {
        doc.partCuts = [
          {
            id: 'cut-1',
            operation: 'subtract',
            targets: [doc.parts[0]!.id],
            tools: [doc.parts[0]!.id],
            clearance: 0.2,
          },
        ];
      } else if (source.includes('// named-plate')) {
        const plate = createCadPart('Dollhouse Base', 6);
        doc.parts.push(plate);
      }

      const part = doc.parts[0]!;
      const evaluated = {
        partId: part.id,
        name: part.name,
        thickness: 18,
        outline: [
          { x: 0, y: 0 },
          { x: width, y: 0 },
          { x: width, y: height },
          { x: 0, y: height },
        ],
        holes: [],
        cuts: [],
        loops: [],
      };

      return {
        ok: true,
        document: doc,
        parts: [evaluated],
        report: validReport(doc, width, height, 18),
      };
    },
    async finalize(checked, finalizeOptions): Promise<CadEditResult> {
      options.onFinalize?.(finalizeOptions?.bit);
      return {
        ...checked,
        ok: true,
      };
    },
    renderViews(_document, _parts, viewOptions): CadDrawing[] {
      options.onRenderViews?.(viewOptions?.views);
      const selected = Array.isArray(viewOptions?.views) ? viewOptions.views : ['top'];
      return selected.map(name => ({
        name,
        axes: name === 'iso' ? ['ISO', 'Z'] : ['X', 'Y'],
        bounds: { at: [0, 0], size: [400, 300] },
        svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300"><rect x="10" y="10" width="380" height="280" fill="none" stroke="#222" stroke-width="2"/><text x="20" y="30">${name.toUpperCase()}</text></svg>`,
      }));
    },
  });
}

function createAuthedHandler(deps: Parameters<typeof createHandler>[0] = {}) {
  return createHandler({
    auth: {
      async authenticate(request) {
        const auth = request.headers.get('Authorization');
        if (!auth?.startsWith('Bearer ')) return null;
        return { userId: auth.slice('Bearer '.length).trim() };
      },
    },
    ...deps,
  });
}

function firstText(res: { result?: Record<string, unknown> }): string {
  const content = res.result?.content as Array<{ text?: string }> | undefined;
  return content?.[0]?.text ?? '';
}

async function rpc(handler: ExportedHandler<typeof env>, userId: string, method: string, params: Record<string, unknown> = {}, id = 1) {
  const req = new Request('https://mcp.test/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${userId}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const res = await handler.fetch!(req as never, env, {} as ExecutionContext);
  expect(res.status).toBe(200);
  return (await res.json()) as {
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };
}

async function connectWs(userId: string, handler: ExportedHandler<typeof env>) {
  const stub = env.DESIGN_BRIDGE.get(env.DESIGN_BRIDGE.idFromName(userId));
  const ticketRes = await stub.fetch('https://bridge/internal/ticket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId }),
  });
  const { ticket } = (await ticketRes.json()) as { ticket: string };
  const res = await handler.fetch!(
    new Request(`https://mcp.test/bridge?ticket=${encodeURIComponent(ticket)}`, {
      headers: { Upgrade: 'websocket', Origin: 'https://run.camnc.app' },
    }) as never,
    env,
    {} as ExecutionContext
  );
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
  return { ws, next, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

describe('MCP Server tools, D1 state, annotations, and preview widget', () => {
  it('exposes instructions, exact Gemini/ChatGPT annotations, and ui://camnc/preview resource', async () => {
    const handler = createAuthedHandler({ createSandbox: makeSandboxFactory() });
    const init = await rpc(handler, 'user-meta', 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    expect(init.result?.instructions).toContain('plain JavaScript');
    expect(init.result?.instructions).toContain('Never generate G-code');

    const toolsList = await rpc(handler, 'user-meta', 'tools/list');
    const tools = toolsList.result?.tools as Array<{
      name: string;
      annotations?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    }>;
    const byName = new Map(tools.map(t => [t.name, t]));

    for (const name of ['cad_script_guide', 'cad_script_example', 'get_open_design', 'check_design', 'read_design', 'read_design_report']) {
      expect(byName.get(name)?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
    }

    expect(byName.get('finalize_design')?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.get('finalize_design')?._meta).toEqual({
      ui: { resourceUri: MCP_PREVIEW_RESOURCE_URI },
      'ui/resourceUri': MCP_PREVIEW_RESOURCE_URI,
    });

    const resourcesList = await rpc(handler, 'user-meta', 'resources/list');
    const resources = resourcesList.result?.resources as Array<{ uri: string; mimeType: string }>;
    expect(resources).toEqual(
      expect.arrayContaining([expect.objectContaining({ uri: MCP_PREVIEW_RESOURCE_URI, mimeType: MCP_PREVIEW_MIME_TYPE })])
    );

    const readRes = await rpc(handler, 'user-meta', 'resources/read', { uri: MCP_PREVIEW_RESOURCE_URI });
    const contents = readRes.result?.contents as Array<{ uri: string; mimeType: string; text: string }>;
    expect(contents[0]?.mimeType).toBe(MCP_PREVIEW_MIME_TYPE);
    expect(contents[0]?.text).toContain('ui/initialize');
    expect(contents[0]?.text).toContain('ui/notifications/initialized');
    expect(contents[0]?.text).toContain('ui/notifications/tool-result');
    expect(contents[0]?.text).toContain('textContent');
    expect(contents[0]?.text).not.toContain('innerHTML');
  });

  it('runs full MCP session: guide -> check_design -> patch repair with PNG views -> finalize_design -> D1 + WS notify', async () => {
    const userId = `user-flow-${crypto.randomUUID()}`;
    let checkCalls = 0;
    let finalizeCalls = 0;
    const handler = createAuthedHandler({
      createSandbox: makeSandboxFactory({
        onCheck: () => {
          checkCalls++;
        },
        onFinalize: () => {
          finalizeCalls++;
        },
      }),
    });

    const wsClient = await connectWs(userId, handler);

    // 1. Guide & example
    const guideRes = await rpc(handler, userId, 'tools/call', { name: 'cad_script_guide', arguments: {} });
    const guideText = firstText(guideRes);
    expect(guideText).toContain('d.folder');

    const exRes = await rpc(handler, userId, 'tools/call', {
      name: 'cad_script_example',
      arguments: { name: 'pebble-tray' },
    });
    expect(firstText(exRes)).toContain('Pebble');

    // 2. Initial check_design fails requirements (width 200 != 400)
    const initialSource = `// size: 200x150\nexport default d => {};`;
    const check1 = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: initialSource,
        requirements: { width: 400, height: 300 },
      },
    });
    const parsed1 = JSON.parse(firstText(check1)) as {
      ok: boolean;
      sessionId: string;
      scriptId: string;
      hash: string;
    };
    expect(parsed1.ok).toBe(false);
    expect(parsed1.sessionId).toBeTruthy();
    expect(parsed1.scriptId).toBeTruthy();
    expect(parsed1.hash).toMatch(/^sha256:/);

    // 3. read_design & read_design_report work across requests
    const readDesign = await rpc(handler, userId, 'tools/call', {
      name: 'read_design',
      arguments: { sessionId: parsed1.sessionId },
    });
    expect(firstText(readDesign)).toBe(initialSource);

    const readReport = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_report',
      arguments: { sessionId: parsed1.sessionId, section: 'warnings' },
    });
    expect(firstText(readReport)).toContain('demo-warn');

    // 4. User isolation: another user cannot read or patch this session
    const crossUser = await rpc(handler, 'other-user', 'tools/call', {
      name: 'read_design',
      arguments: { sessionId: parsed1.sessionId },
    });
    expect(crossUser.result?.isError).toBe(true);

    // 5. Patch repair + PNG view rendering via resvg-wasm
    const check2 = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: parsed1.sessionId,
        scriptId: parsed1.scriptId,
        expectedHash: parsed1.hash,
        patches: [{ oldText: '// size: 200x150', newText: '// size: 400x300' }],
        views: ['top'],
      },
    });
    const content2 = check2.result?.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    const parsed2 = JSON.parse(content2[0]!.text!) as { ok: boolean; scriptId: string; hash: string };
    expect(parsed2.ok).toBe(true);
    expect(parsed2.scriptId).not.toBe(parsed1.scriptId);
    const imageBlock = content2.find(block => block.type === 'image');
    expect(imageBlock).toBeDefined();
    expect(imageBlock?.mimeType).toBe('image/png');
    expect(imageBlock?.data?.startsWith('iVBORw0KGgo')).toBe(true);

    // 6. finalize_design runs trusted finalize (no check re-exec), persists D1 draft, notifies WS
    const checksBeforeFinalize = checkCalls;
    const fin1 = await rpc(handler, userId, 'tools/call', {
      name: 'finalize_design',
      arguments: { sessionId: parsed1.sessionId, title: 'Custom Plate' },
    });
    expect(checkCalls).toBe(checksBeforeFinalize);
    expect(finalizeCalls).toBe(1);

    const finPayload1 = JSON.parse(firstText(fin1)) as {
      ok: boolean;
      draftId: string;
      revisionSeq: number;
      openUrl: string;
      mode: string;
    };
    expect(finPayload1.ok).toBe(true);
    expect(finPayload1.mode).toBe('new');
    expect(finPayload1.revisionSeq).toBe(1);
    expect(finPayload1.openUrl).toBe(`https://run.camnc.app/cam/open/${finPayload1.draftId}`);

    const draftRow = await env.DB.prepare(
      'SELECT id, user_id, session_id, mode, revision_seq, title, status, expires_at FROM agent_drafts WHERE id = ?'
    )
      .bind(finPayload1.draftId)
      .first<{
        id: string;
        user_id: string;
        session_id: string;
        mode: string;
        revision_seq: number;
        title: string;
        status: string;
        expires_at: string;
      }>();
    expect(draftRow).toMatchObject({
      id: finPayload1.draftId,
      user_id: userId,
      session_id: parsed1.sessionId,
      mode: 'new',
      revision_seq: 1,
      title: 'Custom Plate',
      status: 'pending',
    });
    expect(Date.parse(draftRow!.expires_at)).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);

    const sessionRow = await env.DB.prepare('SELECT id, user_id, latest_script_id FROM agent_sessions WHERE id = ?')
      .bind(parsed1.sessionId)
      .first<{ id: string; user_id: string; latest_script_id: string }>();
    expect(sessionRow).toEqual({
      id: parsed1.sessionId,
      user_id: userId,
      latest_script_id: parsed2.scriptId,
    });

    const notified = await wsClient.next(msg => msg.t === 'draft_ready');
    expect((notified.draft as { id: string }).id).toBe(finPayload1.draftId);

    // 7. Calling finalize_design again increments revision_seq on the same draft
    const fin2 = await rpc(handler, userId, 'tools/call', {
      name: 'finalize_design',
      arguments: { sessionId: parsed1.sessionId, title: 'Custom Plate v2' },
    });
    const finPayload2 = JSON.parse(firstText(fin2)) as {
      draftId: string;
      revisionSeq: number;
    };
    expect(finPayload2.draftId).toBe(finPayload1.draftId);
    expect(finPayload2.revisionSeq).toBe(2);

    wsClient.ws.close(1000);
  });

  it('enforces seatingGate and cutterFit checks and handles open-design proposal mode', async () => {
    const userId = `user-gates-${crypto.randomUUID()}`;
    const handler = createAuthedHandler({ createSandbox: makeSandboxFactory() });

    // Seating gate blocks loose chair pieces
    const seatingRes = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: '// seating-loose\nexport default d => {};',
        requestText: 'build a wooden chair',
      },
    });
    const seatingParsed = JSON.parse(firstText(seatingRes)) as {
      ok: boolean;
      requirements: { checks: Array<{ requirement: string; passed: boolean }> };
    };
    expect(seatingParsed.ok).toBe(false);
    expect(seatingParsed.requirements.checks).toEqual(
      expect.arrayContaining([expect.objectContaining({ requirement: 'seating construction', passed: false })])
    );

    // Cutter-fit gate catches conflicting bit (3.175 when user asked for 6 mm) and auto-infers 6 mm when bit is omitted.
    const cutterMiss = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: '// mortise-cut\nexport default d => {};',
        requestText: 'make a mortise and tenon box with a 6 mm end mill',
        bit: 3.175,
      },
    });
    const cutterMissParsed = JSON.parse(firstText(cutterMiss)) as {
      ok: boolean;
      sessionId: string;
      scriptId: string;
      hash: string;
    };
    expect(cutterMissParsed.ok).toBe(false);

    const cutterPass = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: cutterMissParsed.sessionId,
        scriptId: cutterMissParsed.scriptId,
        expectedHash: cutterMissParsed.hash,
        bit: 6,
      },
    });
    const cutterPassParsed = JSON.parse(firstText(cutterPass)) as {
      ok: boolean;
    };
    expect(cutterPassParsed.ok).toBe(true);

    const cutterInferred = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: '// mortise-cut\nexport default d => {};',
        requestText: 'make a mortise and tenon box with a 6 mm end mill',
      },
    });
    expect(JSON.parse(firstText(cutterInferred)).ok).toBe(true);

    // Open-design proposal mode via get_open_design -> proposal_ready broadcast
    const wsClient = await connectWs(userId, handler);
    wsClient.send({ t: 'tab_state', tabId: 'tab-prop', chatLinkEnabled: true, documentId: 'doc-prop', revision: 7 });
    await new Promise(resolve => setTimeout(resolve, 25));

    const openDoc = createCadDocument();
    openDoc.id = 'doc-prop';
    openDoc.name = 'Workbench';
    openDoc.revision = 7;
    openDoc.parts.push(createCadPart('Top'));

    const openPromise = rpc(handler, userId, 'tools/call', { name: 'get_open_design', arguments: {} });
    const reqMsg = await wsClient.next(msg => msg.t === 'snapshot_request');
    wsClient.send({ t: 'snapshot_response', requestId: reqMsg.requestId, ok: true, document: openDoc });

    const openRes = await openPromise;
    const openParsed = JSON.parse(firstText(openRes)) as {
      sessionId: string;
      mode: string;
    };
    expect(openParsed.mode).toBe('proposal');

    await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: { sessionId: openParsed.sessionId, source: '// size: 400x300\nexport default d => {};' },
    });
    const finProp = await rpc(handler, userId, 'tools/call', {
      name: 'finalize_design',
      arguments: { sessionId: openParsed.sessionId },
    });
    const finPropParsed = JSON.parse(firstText(finProp)) as {
      mode: string;
      draftId: string;
    };
    expect(finPropParsed.mode).toBe('proposal');

    const propMsg = await wsClient.next(msg => msg.t === 'proposal_ready');
    expect((propMsg.draft as { targetDocId: string; baseRevision: number }).targetDocId).toBe('doc-prop');
    expect((propMsg.draft as { baseRevision: number }).baseRevision).toBe(7);

    // Miniature/dollhouse seating exemption works via shared cad-assistant-core seatingGate
    const dollhouseChairRes = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: '// seating-loose\nexport default d => {};',
        requestText: 'Build a dollhouse chair.',
      },
    });
    expect(JSON.parse(firstText(dollhouseChairRes)).ok).toBe(true);

    wsClient.ws.close(1000);
  });

  it('auto-renders iso PNG when views omitted on passing check, honors views:false, accepts 4 views, enforces default bit 3.175mm, sets non-Untitled document.name, and preserves refinement IDs', async () => {
    const userId = `user-quality-${crypto.randomUUID()}`;
    const renderedCalls: unknown[] = [];
    const finalizeBits: Array<number | undefined> = [];
    const handler = createAuthedHandler({
      createSandbox: makeSandboxFactory({
        onRenderViews: views => renderedCalls.push(views),
        onFinalize: bit => finalizeBits.push(bit),
      }),
    });

    // 1. Passing check_design with views omitted automatically renders ['iso'] PNG
    const passAutoIso = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: { source: '// named-plate\nexport default d => {};' },
    });
    const contentAuto = passAutoIso.result?.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    const parsedAuto = JSON.parse(contentAuto[0]!.text!) as { ok: boolean; sessionId: string };
    expect(parsedAuto.ok).toBe(true);
    expect(renderedCalls).toEqual([['iso']]);
    expect(contentAuto.filter(b => b.type === 'image')).toHaveLength(1);
    expect(contentAuto[1]!.mimeType).toBe('image/png');
    expect(contentAuto[1]!.data?.startsWith('iVBORw0KGgo')).toBe(true);

    // 2. views: false suppresses rendering even when passing
    renderedCalls.length = 0;
    const passNoViews = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: parsedAuto.sessionId,
        source: '// named-plate\nexport default d => {};',
        views: false,
      },
    });
    const contentNoViews = passNoViews.result?.content as Array<{ type: string }>;
    expect(renderedCalls).toEqual([]);
    expect(contentNoViews.filter(b => b.type === 'image')).toHaveLength(0);

    // 3. Failed check with views omitted does NOT auto-render iso
    const failNoIso = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: '// size: 200x150\nexport default d => {};',
        requirements: { width: 400 },
      },
    });
    expect(JSON.parse(firstText(failNoIso)).ok).toBe(false);
    expect(renderedCalls).toEqual([]);

    // 4. Schema allows all 4 views ['iso', 'top', 'front', 'right']
    const allFour = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: parsedAuto.sessionId,
        source: '// named-plate\nexport default d => {};',
        views: ['iso', 'top', 'front', 'right'],
      },
    });
    const allFourContent = allFour.result?.content as Array<{ type: string }>;
    expect(renderedCalls).toEqual([['iso', 'top', 'front', 'right']]);
    expect(allFourContent.filter(b => b.type === 'image')).toHaveLength(4);

    // 5. finalize_design passes kDefaultCheckBit (3.175) when candidate.bit is undefined,
    //    sets non-"Untitled" document.name, and stores fixedSizeWarnings
    const finDefault = await rpc(handler, userId, 'tools/call', {
      name: 'finalize_design',
      arguments: { sessionId: parsedAuto.sessionId },
    });
    const finDefaultParsed = JSON.parse(firstText(finDefault)) as {
      ok: boolean;
      draftId: string;
      title: string;
      warnings: Array<{ code?: string; message: string }>;
    };
    expect(finDefaultParsed.ok).toBe(true);
    expect(finDefaultParsed.title).toBe('Dollhouse Base');
    expect(finalizeBits).toEqual([3.175]);
    expect(finDefaultParsed.warnings.some(w => w.code === 'fixed-thickness')).toBe(true);

    const storedDraft1 = await env.DB.prepare('SELECT title, document_json FROM agent_drafts WHERE id = ?')
      .bind(finDefaultParsed.draftId)
      .first<{ title: string; document_json: string }>();
    const storedDoc1 = JSON.parse(storedDraft1!.document_json) as CadDocument;
    expect(storedDoc1.name).toBe('Dollhouse Base');
    const firstPassPlateId = storedDoc1.parts.find(p => p.name === 'Dollhouse Base')!.id;

    // 6. Same-session mode:'new' refinement with fresh source preserves stable part IDs across finalize_design
    await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: parsedAuto.sessionId,
        source: '// named-plate\n// refined\nexport default d => {};',
        views: false,
      },
    });
    const finRefined = await rpc(handler, userId, 'tools/call', {
      name: 'finalize_design',
      arguments: { sessionId: parsedAuto.sessionId },
    });
    const finRefinedParsed = JSON.parse(firstText(finRefined)) as { draftId: string; revisionSeq: number };
    expect(finRefinedParsed.revisionSeq).toBe(2);

    const storedDraft2 = await env.DB.prepare('SELECT document_json FROM agent_drafts WHERE id = ?')
      .bind(finRefinedParsed.draftId)
      .first<{ document_json: string }>();
    const storedDoc2 = JSON.parse(storedDraft2!.document_json) as CadDocument;
    expect(storedDoc2.parts.find(p => p.name === 'Dollhouse Base')!.id).toBe(firstPassPlateId);

    // 7. Custom bit is preserved in finalize_design and noted in summary & warnings
    const customBitCheck = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: '// named-plate\nexport default d => {};',
        bit: 6,
        views: false,
      },
    });
    const customSessionId = (JSON.parse(firstText(customBitCheck)) as { sessionId: string }).sessionId;
    const finCustom = await rpc(handler, userId, 'tools/call', {
      name: 'finalize_design',
      arguments: { sessionId: customSessionId, title: 'Custom Bit Piece' },
    });
    const finCustomParsed = JSON.parse(firstText(finCustom)) as {
      ok: boolean;
      summary: string;
      warnings: Array<{ code?: string; message: string }>;
      cutterFitNotes?: string[];
    };
    expect(finCustomParsed.ok).toBe(true);
    expect(finalizeBits).toEqual([3.175, 3.175, 6]);
    expect(finCustomParsed.summary).toContain('6 mm');
    expect(finCustomParsed.warnings.some(w => w.message.includes('6 mm'))).toBe(true);
    expect(finCustomParsed.cutterFitNotes?.some(n => n.includes('6 mm'))).toBe(true);
  });

  it('persists lastBit across patch repairs, blocks open-joint-notch with flat PNG & retry escape, and strips unused starter Part 1 on finalize', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const userId = `user-stability-${crypto.randomUUID()}`;
    const seenCheckBits: Array<number | undefined> = [];
    const seenFinalizeBits: Array<number | undefined> = [];

    const realSandboxFactory = (): CadSandbox => ({
      async check(source, base, opts): Promise<CadEditResult> {
        seenCheckBits.push(opts?.bit);
        const isFixed = source.includes('// fixed');
        return editCad(
          structuredClone(base),
          d => {
            d.folder('Frame', f => {
              f.variable('board', '6mm');
              const end = f.newPart('End', { thickness: 'board' });
              end.profile.rect({ at: [0, 0], w: 60, h: 40 });
              end.drawOn('front', { offset: 0, inward: true });
              const rail = f.newPart('Rail', { thickness: 'board' });
              rail.profile.rect({ at: [6, 10], w: 50, h: 16 });
              rail.drawOn('right', { offset: isFixed ? 12 : 0 });
              f.joint(rail, end, { style: 'tabs', count: 1, shoulder: 2 });
            });
          },
          { toolpaths: false, ...(opts?.bit !== undefined && { bit: opts.bit }) }
        );
      },
      async finalize(checked, opts): Promise<CadEditResult> {
        seenFinalizeBits.push(opts?.bit);
        return { ...checked, ok: true };
      },
      renderViews(_document, _parts, viewOptions): CadDrawing[] {
        const selected = Array.isArray(viewOptions?.views) ? viewOptions.views : ['iso'];
        return selected.map(name => ({
          name,
          axes: ['ISO', 'Z'],
          bounds: { at: [0, 0], size: [100, 100] },
          svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="5" y="5" width="90" height="90" fill="none" stroke="#222"/></svg>',
        }));
      },
    });

    const handler = createAuthedHandler({ createSandbox: realSandboxFactory });

    // 1. Open edge notch is blocked, sets bit: 6, and attaches 2D flat PNG showing the notch.
    const fail1 = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: { source: '// broken-1\nexport default d => {};', bit: 6 },
    });
    const content1 = fail1.result?.content as Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
    const parsed1 = JSON.parse(content1[0]!.text!) as {
      ok: boolean;
      sessionId: string;
      scriptId: string;
      hash: string;
      next: string;
      requirements: { checks: Array<{ requirement: string }> };
    };
    expect(parsed1.ok).toBe(false);
    expect(parsed1.requirements.checks.some(c => c.requirement === 'stability:open-joint-notch')).toBe(true);
    expect(parsed1.next).not.toContain('interlocking-frame');
    // Flat PNG was automatically attached for the open notch!
    expect(content1.some(block => block.type === 'image' && block.mimeType === 'image/png')).toBe(true);

    // Finalize is refused because failed candidate was not cached.
    const finBlocked = await rpc(handler, userId, 'tools/call', {
      name: 'finalize_design',
      arguments: { sessionId: parsed1.sessionId },
    });
    expect(finBlocked.result?.isError).toBe(true);

    // 2. Patch repair WITHOUT re-passing bit: still uses persisted lastBit=6, and 2nd failure triggers retry escape!
    const fail2 = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: parsed1.sessionId,
        scriptId: parsed1.scriptId,
        expectedHash: parsed1.hash,
        patches: [{ oldText: '// broken-1', newText: '// broken-2' }],
        views: false,
      },
    });
    const parsed2 = JSON.parse(firstText(fail2)) as { ok: boolean; scriptId: string; hash: string; next: string };
    expect(parsed2.ok).toBe(false);
    expect(parsed2.next).toContain('interlocking-frame');
    expect(seenCheckBits).toEqual([6, 6]);

    // 3. Repair topology via patch (still omitting bit) with finalize: false -> passes geometry-only with lastBit=6 preserved!
    const pass3 = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: parsed1.sessionId,
        scriptId: parsed2.scriptId,
        expectedHash: parsed2.hash,
        patches: [{ oldText: '// broken-2', newText: '// fixed' }],
        views: false,
        finalize: false,
      },
    });
    expect(JSON.parse(firstText(pass3)).ok).toBe(true);
    expect(seenCheckBits).toEqual([6, 6, 6]);

    // 4. Finalize preserves bit=6 AND strips untouched starter Part 1 + its empty-sketch warning.
    const finOk = await rpc(handler, userId, 'tools/call', {
      name: 'finalize_design',
      arguments: { sessionId: parsed1.sessionId },
    });
    const finParsed = JSON.parse(firstText(finOk)) as {
      ok: boolean;
      draftId: string;
      warnings: Array<{ code?: string; part?: string }>;
    };
    expect(finParsed.ok).toBe(true);
    expect(seenFinalizeBits).toEqual([6]);
    expect(finParsed.warnings.some(w => w.code === 'empty-sketch' && w.part === 'Part 1')).toBe(false);

    const row = await env.DB.prepare('SELECT document_json FROM agent_drafts WHERE id = ?')
      .bind(finParsed.draftId)
      .first<{ document_json: string }>();
    const savedDoc = JSON.parse(row!.document_json) as CadDocument;
    expect(savedDoc.parts.map(p => p.name)).toEqual(['End', 'Rail']);
  });

  it('preserves consecutiveStabilityFailures across geometry-only passes so repeated complete-stage CAM failures trigger retry escape', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const userId = `u-cam-retry-${crypto.randomUUID()}`;

    const makeFrame = (relieved: boolean) =>
      editCad(
        createCadDocument(),
        d => {
          const post = d.newPart('Post', { thickness: 18 });
          post.profile.rect({ at: [0, 0], w: 60, h: 120 });
          post.drawOn('right', { offset: 0 });
          const rail = d.newPart('Rail', { thickness: 18 });
          rail.profile.rect({ at: [18, 40], w: 80, h: 30 });
          rail.drawOn('front', { offset: '-21', inward: true });
          d.joint(rail, post, {
            style: 'tabs',
            count: 1,
            shoulder: 5,
            fit: 0.1,
            cornerRelief: relieved ? { dogbone: 1.5 } : 'off',
          });
        },
        { toolpaths: false }
      );

    let finalizeAttempt = 0;
    const camSandboxFactory = (): CadSandbox => ({
      async check(source): Promise<CadEditResult> {
        return makeFrame(!source.includes('// fixed-chiseled'));
      },
      async finalize(checked): Promise<CadEditResult> {
        finalizeAttempt++;
        if (finalizeAttempt === 2) {
          // Simulate a scriptError on finalize: must NOT reset consecutiveStabilityFailures!
          return { ...checked, ok: false, scriptError: 'transient finalize error' };
        }
        const isFixed = finalizeAttempt >= 4;
        const { inspectCadDocument } = await import('@wbcnc/cad-script');
        const inspected = await inspectCadDocument(structuredClone(checked.document), new Map(), {
          toolpaths: true,
          bit: isFixed ? 3.175 : 6,
        });
        return { ...inspected, ok: inspected.report.ok };
      },
      renderViews(): CadDrawing[] {
        return [];
      },
    });

    const handler = createAuthedHandler({ createSandbox: camSandboxFactory });

    // Attempt 1: check_design (finalize: false) passes geometry-only -> finalize_design fails CAM corner-unreachable (count -> 1).
    const c1 = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: { source: '// cam-fail-1\nexport default d => {};', bit: 6, views: false, finalize: false },
        })
      )
    ) as { ok: boolean; sessionId: string };
    expect(c1.ok).toBe(true);
    const f1 = JSON.parse(
      firstText(await rpc(handler, userId, 'tools/call', { name: 'finalize_design', arguments: { sessionId: c1.sessionId } }))
    ) as { ok: boolean; next: string; requirements: { checks: Array<{ requirement: string }> } };
    expect(f1.ok).toBe(false);
    expect(f1.requirements.checks.some(c => c.requirement === 'stability:corner-unreachable')).toBe(true);
    expect(f1.next).not.toContain('interlocking-frame');

    // Attempt 2: geometry-only pass MUST NOT reset count (stays 1); finalize scriptError MUST NOT reset count (stays 1).
    const c2 = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: { sessionId: c1.sessionId, source: '// cam-fail-2\nexport default d => {};', bit: 6, views: false, finalize: false },
        })
      )
    ) as { ok: boolean };
    expect(c2.ok).toBe(true);
    const f2 = await rpc(handler, userId, 'tools/call', { name: 'finalize_design', arguments: { sessionId: c1.sessionId } });
    expect(f2.result?.isError).toBe(true);

    // Attempt 3: geometry-only pass MUST NOT reset count (stays 1); finalize CAM failure increments 1 -> 2 -> triggers retry escape!
    const c3 = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: { sessionId: c1.sessionId, source: '// cam-fail-3\nexport default d => {};', bit: 6, views: false, finalize: false },
        })
      )
    ) as { ok: boolean };
    expect(c3.ok).toBe(true);
    const f3 = JSON.parse(
      firstText(await rpc(handler, userId, 'tools/call', { name: 'finalize_design', arguments: { sessionId: c1.sessionId } }))
    ) as { ok: boolean; next: string };
    expect(f3.ok).toBe(false);
    expect(f3.next).toContain('interlocking-frame');

    // Attempt 4: passing complete check resets counter to 0.
    const c4 = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: {
            sessionId: c1.sessionId,
            source: '// fixed-chiseled\nexport default d => {};',
            bit: 3.175,
            views: false,
            finalize: false,
          },
        })
      )
    ) as { ok: boolean };
    expect(c4.ok).toBe(true);
    const f4 = JSON.parse(
      firstText(await rpc(handler, userId, 'tools/call', { name: 'finalize_design', arguments: { sessionId: c1.sessionId } }))
    ) as { ok: boolean };
    expect(f4.ok).toBe(true);
  });

  it('allows explicit custom glued/flush chairs with disclaimer and enforces single-sided milling by default until confirmed', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const userId = `user-freedom-${crypto.randomUUID()}`;

    const customSandboxFactory = (): CadSandbox => ({
      async check(source, base): Promise<CadEditResult> {
        if (source.includes('// custom-chair')) {
          return editCad(
            structuredClone(base),
            d => {
              d.folder('ModernChair', f => {
                f.variable('board', '18mm');
                const side = f.newPart('Side', { thickness: 'board' });
                side.profile.rect({ at: [0, 0], w: 400, h: 800 });
                side.drawOn('right', { offset: 0 });
                const rail = f.newPart('Seat rail', { thickness: 'board' });
                rail.profile.rect({ at: [18, 420], w: 360, h: 60 });
                rail.drawOn('front', { offset: '-160', inward: true });
                f.joint(rail, side, { style: 'tenon', count: 1, shoulder: 10 });
              });
            },
            { toolpaths: false }
          );
        }
        return editCad(
          structuredClone(base),
          d => {
            const divider = d.newPart('Divider', { thickness: 18 });
            divider.profile.rect({ at: [0, 0], w: 300, h: 200 });
            const top = divider.sketchOn('top');
            top.rect({ at: [50, 50], w: 100, h: 20 });
            divider.cut(top.regionAt(100, 60), { depth: 6 });
            const under = divider.sketchOn('underside');
            under.rect({ at: [-150, 120], w: 100, h: 20 });
            divider.cut(under.regionAt(-100, 130), { depth: 6 });
          },
          { toolpaths: false }
        );
      },
      async finalize(checked): Promise<CadEditResult> {
        return { ...checked, ok: true };
      },
      renderViews(): CadDrawing[] {
        return [];
      },
    });

    const handler = createAuthedHandler({ createSandbox: customSandboxFactory });

    // 1. Generic chair request still blocks unplanned custom chair pieces.
    const genericChair = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: { source: '// custom-chair\nexport default d => {};', requestText: 'Build a chair.', views: false },
        })
      )
    ) as { ok: boolean; requirements?: { checks: Array<{ requirement: string }> } };
    expect(genericChair.ok).toBe(false);
    expect(genericChair.requirements?.checks.some(c => c.requirement === 'seating construction')).toBe(true);

    // 2. Explicit glued, non-overlapping / flush blind mortise-and-tenon modern chair succeeds with disclaimer.
    const explicitChair = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: {
            source: '// custom-chair\nexport default d => {};',
            requestText: 'Build a glued modern chair with non-overlapping flush blind mortise-and-tenon joints.',
            views: false,
          },
        })
      )
    ) as { ok: boolean; sessionId: string; report?: { warnings: Array<{ code: string }> } };
    expect(explicitChair.ok).toBe(true);
    expect(explicitChair.report?.warnings.some(w => w.code === 'custom-seating-unverified')).toBe(true);

    const finChair = JSON.parse(
      firstText(await rpc(handler, userId, 'tools/call', { name: 'finalize_design', arguments: { sessionId: explicitChair.sessionId } }))
    ) as { ok: boolean; warnings: Array<{ code?: string }> };
    expect(finChair.ok).toBe(true);
    expect(finChair.warnings.some(w => w.code === 'custom-seating-unverified')).toBe(true);

    // 3. Two-sided milling blocked by default until user confirms via requestText, and re-blocks if reverted to single-sided.
    const twoSidedDefault = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: { source: '// divider\nexport default d => {};', requestText: 'Build a shelf divider.', views: false },
        })
      )
    ) as { ok: boolean; sessionId: string; requirements?: { checks: Array<{ requirement: string }> } };
    expect(twoSidedDefault.ok).toBe(false);
    expect(twoSidedDefault.requirements?.checks.some(c => c.requirement === 'single-sided milling')).toBe(true);

    const twoSidedAccepted = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: {
            sessionId: twoSidedDefault.sessionId,
            source: '// divider\nexport default d => {};',
            requestText: 'User confirmed: yes, two-sided milling is acceptable.',
            views: false,
          },
        })
      )
    ) as { ok: boolean; report?: { warnings: Array<{ code: string }> } };
    expect(twoSidedAccepted.ok).toBe(true);
    expect(twoSidedAccepted.report?.warnings.some(w => w.code === 'two-sided-milling')).toBe(true);

    const finTwoSided = JSON.parse(
      firstText(await rpc(handler, userId, 'tools/call', { name: 'finalize_design', arguments: { sessionId: twoSidedDefault.sessionId } }))
    ) as { ok: boolean; warnings: Array<{ code?: string }> };
    expect(finTwoSided.ok).toBe(true);
    expect(finTwoSided.warnings.some(w => w.code === 'two-sided-milling')).toBe(true);

    const revertedSingleSided = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: {
            sessionId: twoSidedDefault.sessionId,
            source: '// divider\nexport default d => {};',
            requestText: 'Actually keep it single-sided.',
            views: false,
          },
        })
      )
    ) as { ok: boolean; requirements?: { checks: Array<{ requirement: string }> } };
    expect(revertedSingleSided.ok).toBe(false);
    expect(revertedSingleSided.requirements?.checks.some(c => c.requirement === 'single-sided milling')).toBe(true);
  });

  it('auto-finalizes in one check_design call with thin-stock 3mm bit resolution and Turn-1 proposal instructions', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const userId = `user-turn1-${crypto.randomUUID()}`;
    const seenFinalizeBits: Array<number | undefined> = [];

    const treeSandboxFactory = (): CadSandbox => ({
      async check(_source, base, opts): Promise<CadEditResult> {
        return editCad(
          structuredClone(base),
          d => {
            d.folder('Tannenbaum', f => {
              f.variable('height', '100mm');
              f.variable('width', '76mm');
              f.variable('board', '3mm');
              f.variable('cutter', '3mm');
              f.variable('fit', '0.1mm');
              const draw = (part: ReturnType<typeof f.newPart>) => {
                const p = part.profile.path([-8, 0]);
                p.lineTo([8, 0]);
                p.lineTo([8, 12]);
                p.lineTo(['width / 2', 12]);
                p.lineTo(['width * 0.16', 'height * 0.45']);
                p.lineTo(['width * 0.36', 'height * 0.45']);
                p.lineTo(['board', 'height']);
                p.lineTo(['-board', 'height']);
                p.lineTo(['-width * 0.36', 'height * 0.45']);
                p.lineTo(['-width * 0.16', 'height * 0.45']);
                p.lineTo(['-width / 2', 12]);
                p.lineTo([-8, 12]);
                p.close({ straight: true });
              };
              const a = f.newPart('Tree A', { thickness: 'board' });
              draw(a);
              a.drawOn('front', { offset: 'board / 2', inward: true });
              const b = f.newPart('Tree B', { thickness: 'board' });
              draw(b);
              b.drawOn('right', { offset: '-board / 2' });
              f.joint(a, b, { style: 'half', fit: 'fit', cornerRelief: { dogbone: 'cutter' } });
            });
          },
          { toolpaths: false, ...(opts?.bit !== undefined && { bit: opts.bit }) }
        );
      },
      async finalize(checked, opts): Promise<CadEditResult> {
        seenFinalizeBits.push(opts?.bit);
        const { inspectCadDocument } = await import('@wbcnc/cad-script');
        const inspected = await inspectCadDocument(structuredClone(checked.document), new Map(), {
          toolpaths: true,
          ...(opts?.bit !== undefined && { bit: opts.bit }),
        });
        return { ...inspected, ok: inspected.report.ok };
      },
      renderViews(): CadDrawing[] {
        return [];
      },
    });

    const handler = createAuthedHandler({ createSandbox: treeSandboxFactory });
    const init = await rpc(handler, userId, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    expect(String(init.result?.instructions)).not.toContain('ask_user');
    expect(String(init.result?.instructions)).toContain('cross-slotted');

    const res = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: '// tree\nexport default d => {};',
        requestText: 'tannenbaum steckbar, ca 10 cm hoch, 3mm mdf',
        views: false,
      },
    });
    const payload = JSON.parse(firstText(res)) as {
      ok: boolean;
      stage: string;
      draftId?: string;
      openUrl?: string;
      warnings: Array<{ code?: string }>;
    };
    expect(payload.ok).toBe(true);
    expect(payload.stage).toBe('complete');
    expect(payload.draftId).toBeTruthy();
    expect(payload.openUrl).toContain(`/cam/open/${payload.draftId}`);
    expect(seenFinalizeBits).toEqual([3]);
    expect(payload.warnings.some(w => w.code === 'bit-downgrade')).toBe(false);
    expect((res.result?.structuredContent as { preview?: unknown })?.preview).toBeDefined();
  });

  it('auto-finalizes narrow tall wall-mounted pieces despite advisory may-tip warning', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const userId = `user-maytip-${crypto.randomUUID()}`;

    const rackSandboxFactory = (): CadSandbox => ({
      async check(_source, base, opts): Promise<CadEditResult> {
        return editCad(
          structuredClone(base),
          d => {
            d.folder('SpiceRack', f => {
              f.variable('board', '12mm');
              const back = f.newPart('Backplate', { thickness: 'board' });
              back.profile.rect({ at: [0, 0], w: 350, h: 360 });
              back.drawOn('front', { offset: 0, inward: true });
              const shelf = f.newPart('Shelf', { thickness: 'board' });
              shelf.profile.rect({ at: [0, 'board'], w: 350, h: 68 });
              shelf.drawOn('top', { offset: 40 });
              f.joint(shelf, back, { style: 'tabs', count: 2, shoulder: 20, cornerRelief: { dogbone: 3.175 } });
            });
          },
          { toolpaths: false, ...(opts?.bit !== undefined && { bit: opts.bit }) }
        );
      },
      async finalize(checked, opts): Promise<CadEditResult> {
        const { inspectCadDocument } = await import('@wbcnc/cad-script');
        const inspected = await inspectCadDocument(structuredClone(checked.document), new Map(), {
          toolpaths: true,
          ...(opts?.bit !== undefined && { bit: opts.bit }),
        });
        return { ...inspected, ok: inspected.report.ok };
      },
      renderViews(): CadDrawing[] {
        return [];
      },
    });

    const handler = createAuthedHandler({ createSandbox: rackSandboxFactory });
    const res = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: '// rack\nexport default d => {};',
        requestText: 'Minimalist wall spice rack, 350mm wide, 12mm pine',
        views: false,
      },
    });
    const payload = JSON.parse(firstText(res)) as {
      ok: boolean;
      stage: string;
      draftId?: string;
      warnings: Array<{ code?: string }>;
    };
    expect(payload.ok).toBe(true);
    expect(payload.stage).toBe('complete');
    expect(payload.draftId).toBeTruthy();
    expect(payload.warnings.some(w => w.code === 'may-tip')).toBe(true);
  });

  it('prefers custom flat bit over ball bit for thin stock, ignores untouched thin base parts, and stops at geometry-only on actionable warnings', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const userId = `user-bitscope-${crypto.randomUUID()}`;
    const seenBits: Array<number | undefined> = [];

    const existingSpacer = createCadPart('Existing Spacer', 2);
    existingSpacer.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
    const existingDoc: CadDocument = { ...createCadDocument('MultiBase'), parts: [existingSpacer] };

    const scopedFactory = (): CadSandbox => ({
      async check(source, base, opts): Promise<CadEditResult> {
        if (source.includes('open-edit-thick')) {
          const added = await editCad(
            structuredClone(existingDoc),
            d => {
              const shelf = d.newPart('Thick Shelf', { thickness: 18 });
              shelf.profile.rect({ at: [0, 0], w: 200, h: 120 });
              shelf.drawOn('top', { offset: 20 });
            },
            { toolpaths: false, ...(opts?.bit !== undefined && { bit: opts.bit }) }
          );
          return { ...added, ok: true };
        }
        return editCad(
          structuredClone(base),
          d => {
            const thinPlate = d.newPart('Thin Tag', { thickness: 2.5 });
            thinPlate.profile.rect({ at: [0, 0], w: 60, h: 40 });
            thinPlate.drawOn('top', { offset: 0 });
          },
          { toolpaths: false, ...(opts?.bit !== undefined && { bit: opts.bit }) }
        );
      },
      async finalize(checked, opts): Promise<CadEditResult> {
        seenBits.push(opts?.bit);
        return { ...checked, ok: true };
      },
      renderViews(): CadDrawing[] {
        return [];
      },
    });

    const handler = createAuthedHandler({ createSandbox: scopedFactory });

    // Configure a 2.5mm ball bit (must be ignored) and a 2mm flat bit (must be chosen for 2.5mm stock).
    await rpc(handler, userId, 'tools/call', {
      name: 'update_app_settings',
      arguments: {
        bits: {
          add: [
            { diameter: 2.5, shape: 'ball', name: '2.5mm Ball' },
            { diameter: 2, shape: 'flat', name: '2mm Flat' },
          ],
        },
      },
    });

    // 1. Thin 2.5mm part picks 2mm flat bit instead of 2.5mm ball bit and suppresses bit-downgrade when thin stock was requested.
    const thinRes = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: '// thin-tag\nexport default d => {};',
        requestText: 'Keychain tag from 2.5mm plywood',
        views: false,
      },
    });
    const thinPayload = JSON.parse(firstText(thinRes)) as {
      ok: boolean;
      stage: string;
      warnings: Array<{ code?: string }>;
    };
    expect(thinPayload.ok).toBe(true);
    expect(thinPayload.stage).toBe('complete');
    expect(seenBits).toEqual([2]);
    expect(thinPayload.warnings.some(w => w.code === 'bit-downgrade')).toBe(false);

    // 1b. Untouched 2mm spacer in baseDoc does not force a thin-stock bit downgrade when adding a new 18mm shelf.
    const addedThick = await editCad(
      structuredClone(existingDoc),
      d => {
        const shelf = d.newPart('Thick Shelf', { thickness: 18 });
        shelf.profile.rect({ at: [0, 0], w: 200, h: 120 });
        shelf.drawOn('top', { offset: 20 });
      },
      { toolpaths: false }
    );
    const evaluatedWithOutline = addedThick.parts.map(p => ({ ...p, outline: p.outline.length ? p.outline : [{ x: 0, y: 0 }] }));
    const openEditBit = await resolveEffectiveCheckBit({
      requests: ['Add an 18mm shelf'],
      baseDoc: existingDoc,
      candidateDoc: addedThick.document,
      parts: evaluatedWithOutline,
      db: env.DB,
      userId,
    });
    expect(openEditBit).toBeUndefined();

    // 2. Actionable warning (demo-warn from validReport in makeSandboxFactory) keeps stage at geometry-only instead of auto-finalizing.
    const actionHandler = createAuthedHandler({ createSandbox: makeSandboxFactory() });
    const actionRes = await rpc(actionHandler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: '// size: 200x150\nexport default d => {};',
        views: false,
      },
    });
    const actionPayload = JSON.parse(firstText(actionRes)) as { ok: boolean; stage: string; draftId?: string };
    expect(actionPayload.ok).toBe(true);
    expect(actionPayload.stage).toBe('geometry-only');
    expect(actionPayload.draftId).toBeUndefined();
  });
});
