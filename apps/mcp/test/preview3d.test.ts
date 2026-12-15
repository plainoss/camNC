import { env } from 'cloudflare:test';
import { createCadDocument, initializeCadSolver } from '@wbcnc/cad';
import type { CadSandbox } from '@wbcnc/cad-assistant-core';
import { deserializeAssemblyPreview, type SerializedAssemblyPreview } from '@wbcnc/cad-mesh/previewCodec';
import { cupboard, editCad, type CadDrawing, type CadEditResult } from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import planegcsWasmModule from '../src/generated/planegcs.wasm';
import { createHandler } from '../src/index';
import { previewStructuredFields } from '../src/previewTools';
import { MCP_PREVIEW_MIME_TYPE, MCP_PREVIEW_RESOURCE_URI, renderPreviewWidgetHtml } from '../src/previewWidget';
import { overallAssemblySize } from '../src/projectSession';

function createRealCadSandbox(): CadSandbox {
  return {
    async check(_source, base): Promise<CadEditResult> {
      await initializeCadSolver({ wasmModule: planegcsWasmModule });
      return editCad(structuredClone(base), cupboard({ width: '320mm', depth: '200mm', height: '240mm', board: '18mm', shelves: 1 }), {
        toolpaths: false,
      });
    },
    async finalize(checked): Promise<CadEditResult> {
      return { ...checked, ok: true };
    },
    renderViews(): CadDrawing[] {
      return [];
    },
  };
}

function createAuthedHandler() {
  return createHandler({
    auth: {
      async authenticate(request) {
        const auth = request.headers.get('Authorization');
        if (!auth?.startsWith('Bearer ')) return null;
        return { userId: auth.slice('Bearer '.length).trim() };
      },
    },
    createSandbox: () => createRealCadSandbox(),
  });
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

function firstText(res: { result?: Record<string, unknown> }): string {
  const content = res.result?.content as Array<{ text?: string }> | undefined;
  return content?.[0]?.text ?? '';
}

describe('Remote MCP 3D preview widget and tools', () => {
  it('registers preview_design and app-only read_design_preview alongside a self-contained 3D HTML resource', async () => {
    const handler = createAuthedHandler();
    const toolsList = await rpc(handler, 'user-3d-meta', 'tools/list');
    const tools = toolsList.result?.tools as Array<{
      name: string;
      annotations?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    }>;
    const byName = new Map(tools.map(t => [t.name, t]));

    expect(byName.get('preview_design')?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.get('preview_design')?._meta).toMatchObject({
      ui: { resourceUri: MCP_PREVIEW_RESOURCE_URI },
      'ui/resourceUri': MCP_PREVIEW_RESOURCE_URI,
    });

    expect(byName.get('read_design_preview')?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(byName.get('read_design_preview')?._meta).toEqual({
      ui: { visibility: ['app'] },
    });

    const readRes = await rpc(handler, 'user-3d-meta', 'resources/read', { uri: MCP_PREVIEW_RESOURCE_URI });
    const contents = readRes.result?.contents as Array<{
      uri: string;
      mimeType: string;
      text: string;
      _meta?: Record<string, unknown>;
    }>;
    const html = contents[0]?.text ?? '';
    expect(contents[0]?.mimeType).toBe(MCP_PREVIEW_MIME_TYPE);
    expect(String(contents[0]?._meta?.['openai/widgetDescription'] ?? '')).toContain('external images');
    expect(html).toContain('<canvas id="canvas">');
    expect(html).toContain('read_design_preview');
    expect(html).not.toContain('<script src=');
    expect(html).not.toContain('<link href=');
    expect(html).not.toContain('innerHTML');
  });

  it('attaches compact inline 3D meshes to finalize_design, preview_design, and read_design_preview with user isolation', async () => {
    const userId = `user-3d-${crypto.randomUUID()}`;
    const otherUserId = `user-other-${crypto.randomUUID()}`;
    const handler = createAuthedHandler();

    // 1. No drafts yet -> preview_design returns a clear error.
    const emptyPreview = await rpc(handler, userId, 'tools/call', {
      name: 'preview_design',
      arguments: {},
    });
    expect(emptyPreview.result?.isError).toBe(true);

    // 2. Check a real multi-part design (finalize: false to test previewing an unfinalized sessionId first).
    const checkRes = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: 'export default d => {};',
        views: false,
        finalize: false,
      },
    });
    const checked = JSON.parse(firstText(checkRes)) as { ok: boolean; sessionId: string };
    expect(checked, JSON.stringify(checked)).toMatchObject({ ok: true });
    expect(checked.sessionId).toBeTruthy();

    // 3. preview_design works on an unfinalized sessionId.
    const sessionPreviewRes = await rpc(handler, userId, 'tools/call', {
      name: 'preview_design',
      arguments: { sessionId: checked.sessionId },
    });
    expect(sessionPreviewRes.result?.isError).toBe(false);
    expect(firstText(sessionPreviewRes)).not.toContain('positionsBase64');
    const sessionStructured = sessionPreviewRes.result?.structuredContent as {
      ok: boolean;
      sessionId: string;
      preview?: SerializedAssemblyPreview;
    };
    expect(sessionStructured.ok).toBe(true);
    expect(sessionStructured.sessionId).toBe(checked.sessionId);
    expect(sessionStructured.preview).toBeDefined();
    const decodedSession = deserializeAssemblyPreview(sessionStructured.preview!);
    expect(decodedSession.meshes.length).toBeGreaterThanOrEqual(2);
    expect(decodedSession.meshes.every(m => m.positions.length > 0 && m.indices.length > 0)).toBe(true);

    // 4. finalize_design keeps content[0].text lean while attaching inline 3D preview in structuredContent.
    const finRes = await rpc(handler, userId, 'tools/call', {
      name: 'finalize_design',
      arguments: { sessionId: checked.sessionId, title: 'Desk Tray' },
    });
    const finText = firstText(finRes);
    expect(finText).not.toContain('positionsBase64');
    expect(finText).not.toContain('"preview"');
    const finPayload = JSON.parse(finText) as { ok: boolean; draftId: string; openUrl: string };
    expect(finPayload.ok).toBe(true);

    const finStructured = finRes.result?.structuredContent as {
      ok: boolean;
      draftId: string;
      openUrl: string;
      preview?: SerializedAssemblyPreview;
    };
    expect(finStructured.draftId).toBe(finPayload.draftId);
    expect(finStructured.openUrl).toBe(finPayload.openUrl);
    expect(finStructured.preview).toBeDefined();
    const decodedFin = deserializeAssemblyPreview(finStructured.preview!);
    expect(decodedFin.name).toBe('Desk Tray');
    expect(decodedFin.meshes.length).toBeGreaterThanOrEqual(4);
    expect(decodedFin.meshes.every(m => m.positions.length > 0 && m.indices.length > 0)).toBe(true);
    expect(decodedFin.parts.length).toBe(decodedFin.meshes.length);
    expect(decodedFin.clashes).toEqual([]);

    // 5. preview_design with draftId and with empty args both resolve the finalized draft.
    const byDraftRes = await rpc(handler, userId, 'tools/call', {
      name: 'preview_design',
      arguments: { draftId: finPayload.draftId },
    });
    const byDraftStructured = byDraftRes.result?.structuredContent as {
      draftId: string;
      openUrl: string;
      preview?: SerializedAssemblyPreview;
    };
    expect(byDraftStructured.draftId).toBe(finPayload.draftId);
    expect(byDraftStructured.openUrl).toBe(finPayload.openUrl);
    expect(byDraftStructured.preview?.meshes.length).toBe(decodedFin.meshes.length);

    const latestRes = await rpc(handler, userId, 'tools/call', {
      name: 'preview_design',
      arguments: {},
    });
    const latestStructured = latestRes.result?.structuredContent as { draftId: string; preview?: SerializedAssemblyPreview };
    expect(latestStructured.draftId).toBe(finPayload.draftId);
    expect(latestStructured.preview?.meshes.length).toBe(decodedFin.meshes.length);

    // 6. App-only read_design_preview returns full decodable meshes and metadata for draftId, sessionId, and latest draft ({}).
    const readByDraft = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_preview',
      arguments: { draftId: finPayload.draftId },
    });
    expect(readByDraft.result?.isError).toBe(false);
    const readStructured = readByDraft.result?.structuredContent as {
      mode?: string;
      revisionSeq?: number;
      summary?: string;
      preview: SerializedAssemblyPreview;
    };
    expect(readStructured.mode).toBe('new');
    expect(readStructured.revisionSeq).toBe(1);
    expect(readStructured.summary).toBeTruthy();
    expect(deserializeAssemblyPreview(readStructured.preview).meshes.length).toBe(decodedFin.meshes.length);

    const readBySession = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_preview',
      arguments: { sessionId: checked.sessionId },
    });
    expect(readBySession.result?.isError).toBe(false);
    const readSessionStructured = readBySession.result?.structuredContent as { preview: SerializedAssemblyPreview };
    expect(deserializeAssemblyPreview(readSessionStructured.preview).meshes.length).toBe(decodedSession.meshes.length);

    const readLatest = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_preview',
      arguments: {},
    });
    expect(readLatest.result?.isError).toBe(false);
    const readLatestStructured = readLatest.result?.structuredContent as { draftId?: string; preview: SerializedAssemblyPreview };
    expect(readLatestStructured.draftId).toBe(finPayload.draftId);
    expect(deserializeAssemblyPreview(readLatestStructured.preview).meshes.length).toBe(decodedFin.meshes.length);

    // 7. Cross-user isolation: another user cannot preview or read this user's draft or session.
    for (const [name, args] of [
      ['preview_design', { draftId: finPayload.draftId }],
      ['preview_design', { sessionId: checked.sessionId }],
      ['read_design_preview', { draftId: finPayload.draftId }],
      ['read_design_preview', { sessionId: checked.sessionId }],
    ] as const) {
      const denied = await rpc(handler, otherUserId, 'tools/call', { name, arguments: args });
      expect(denied.result?.isError).toBe(true);
    }

    // 8. Expired drafts and sessions are rejected by both preview_design and read_design_preview.
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    await env.DB.prepare('UPDATE agent_drafts SET expires_at = ? WHERE id = ?').bind(expiredAt, finPayload.draftId).run();
    await env.DB.prepare('UPDATE agent_sessions SET expires_at = ? WHERE id = ?').bind(expiredAt, checked.sessionId).run();

    for (const [name, args] of [
      ['preview_design', { draftId: finPayload.draftId }],
      ['preview_design', { sessionId: checked.sessionId }],
      ['preview_design', {}],
      ['read_design_preview', { draftId: finPayload.draftId }],
      ['read_design_preview', { sessionId: checked.sessionId }],
      ['read_design_preview', {}],
    ] as const) {
      const expired = await rpc(handler, userId, 'tools/call', { name, arguments: args });
      expect(expired.result?.isError).toBe(true);
    }
  });

  it('defers large previews above the inline cap and rejects previewing sessions with no passing candidate', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const built = await editCad(
      createCadDocument(),
      cupboard({ width: '320mm', depth: '200mm', height: '240mm', board: '18mm', shelves: 1 }),
      { toolpaths: false }
    );
    expect(built.ok).toBe(true);

    // Inline when under cap, deferred (omitting preview) when over cap.
    const inlined = await previewStructuredFields(built.document, 'Cupboard');
    expect(inlined.preview).toBeDefined();
    expect(inlined.previewDeferred).toBeUndefined();

    const deferred = await previewStructuredFields(built.document, 'Cupboard', 100);
    expect(deferred).toEqual({ previewDeferred: true });

    // Session whose check_design failed has latestCandidate = null -> preview_design returns isError: true.
    const userId = `user-3d-fail-${crypto.randomUUID()}`;
    const failingHandler = createHandler({
      auth: {
        async authenticate(request) {
          const auth = request.headers.get('Authorization');
          if (!auth?.startsWith('Bearer ')) return null;
          return { userId: auth.slice('Bearer '.length).trim() };
        },
      },
      createSandbox: () => ({
        async check(_source, base): Promise<CadEditResult> {
          return {
            ok: false,
            document: base,
            parts: [],
            scriptError: 'Syntax error in draft script',
            report: { ok: false, status: 'invalid', errors: [], warnings: [], parts: [] },
          };
        },
        async finalize(checked): Promise<CadEditResult> {
          return checked;
        },
        renderViews(): CadDrawing[] {
          return [];
        },
      }),
    });

    const failedCheck = await rpc(failingHandler, userId, 'tools/call', {
      name: 'check_design',
      arguments: { source: 'export default d => { throw new Error("bad"); };', views: false },
    });
    const parsedFail = JSON.parse(firstText(failedCheck)) as { ok: boolean; sessionId: string };
    expect(parsedFail.ok).toBe(false);
    expect(parsedFail.sessionId).toBeTruthy();

    // Clean check_design without finalize:false auto-finalizes and attaches inline 3D preview on the first call.
    const autoHandler = createAuthedHandler();
    const autoUserId = `user-3d-auto-${crypto.randomUUID()}`;
    const autoCheck = await rpc(autoHandler, autoUserId, 'tools/call', {
      name: 'check_design',
      arguments: { source: 'export default d => {};', views: false, title: 'Auto Cupboard' },
    });
    const autoParsed = JSON.parse(firstText(autoCheck)) as { ok: boolean; stage: string; draftId?: string; openUrl?: string };
    expect(autoParsed.ok).toBe(true);
    expect(autoParsed.stage).toBe('complete');
    expect(autoParsed.draftId).toBeTruthy();
    expect(autoParsed.openUrl).toContain(`/cam/open/${autoParsed.draftId}`);
    const autoStructured = autoCheck.result?.structuredContent as { draftId?: string; preview?: SerializedAssemblyPreview };
    expect(autoStructured.draftId).toBe(autoParsed.draftId);
    expect(deserializeAssemblyPreview(autoStructured.preview!).meshes.length).toBeGreaterThanOrEqual(4);

    const noCandidatePreview = await rpc(failingHandler, userId, 'tools/call', {
      name: 'preview_design',
      arguments: { sessionId: parsedFail.sessionId },
    });
    expect(noCandidatePreview.result?.isError).toBe(true);
    expect(firstText(noCandidatePreview)).toContain('No passing candidate');

    // Single-part flat report without assembly metadata computes [W, H, thickness] fallback and rejects invalid dims.
    expect(
      overallAssemblySize({
        ok: true,
        status: 'valid',
        errors: [],
        warnings: [],
        parts: [{ name: 'Hexagon Coaster', thickness: 6, outline: { size: [90, 77.94], area: 5000 } }],
      } as unknown as Parameters<typeof overallAssemblySize>[0])
    ).toEqual([90, 77.94, 6]);
    expect(
      overallAssemblySize({
        ok: true,
        status: 'valid',
        errors: [],
        warnings: [],
        parts: [{ name: 'Broken Part', thickness: Number.NaN, outline: { size: [90, 77.94], area: 5000 } }],
      } as unknown as Parameters<typeof overallAssemblySize>[0])
    ).toBeUndefined();

    // Compiled preview widget hides [hidden] elements regardless of button display rules and sanitizes internal LLM prompts.
    const widgetHtml = renderPreviewWidgetHtml();
    expect(widgetHtml).toContain('[hidden]{display:none!important}');
    expect(widgetHtml).toContain('Design draft did not pass validation yet');
    expect(widgetHtml).toContain('Do not reply with Proposal:');
  });
});
