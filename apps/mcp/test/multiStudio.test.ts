import { env } from 'cloudflare:test';
import { createCadDocument, createCadPart, isCamncProjectFile, parseCamncProjectFile, serializeCamncProjectFile } from '@wbcnc/cad';
import { deserializeAssemblyPreview, type SerializedAssemblyPreview } from '@wbcnc/cad-mesh/previewCodec';
import { describe, expect, it } from 'vitest';
import { BRIDGE_KEEPALIVE_PONG } from '../src/bridge';
import planegcsWasmModule from '../src/generated/planegcs.wasm';
import { createHandler } from '../src/index';
import { preserveProjectStableIds } from '../src/projectSession';
import { renderPreviewWidgetHtml } from '../src/previewWidget';
import { DynamicWorkerSandbox, prepareUntrustedScriptModule } from '../src/sandbox';

function createAuthedHandler() {
  return createHandler({
    auth: {
      async authenticate(request) {
        const auth = request.headers.get('Authorization');
        if (!auth?.startsWith('Bearer ')) return null;
        return { userId: auth.slice('Bearer '.length).trim() };
      },
    },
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

describe('Remote MCP multi-studio projects', () => {
  it('allows project import in prepareUntrustedScriptModule while rejecting disallowed imports', () => {
    expect(prepareUntrustedScriptModule("import { project } from '@wbcnc/cad-script'; export default project('Set', p => {});")).toContain(
      'export default (design, project, cupboard, panelChair, frameStool, stepStool) =>'
    );

    expect(() =>
      prepareUntrustedScriptModule("import { project, evalThing } from '@wbcnc/cad-script'; export default project('Bad', p => {});")
    ).toThrow(/Only design, project/);
  });

  it('checks and auto-finalizes project(...) scripts in env.LOADER, supports tabbed previews, studio reports, and baseDraftId edits', async () => {
    const userId = `user-multi-${crypto.randomUUID()}`;
    const handler = createAuthedHandler();

    // Turn 1: check_design with project(name, p => { p.studio(...); p.studio(...); })
    const source1 = `
import { project } from '@wbcnc/cad-script';
export default project('Holiday Ornaments', p => {
  p.studio('Tree', d => {
    const tree = d.newPart('Tree', { thickness: 4 });
    tree.profile.rect({ at: [0, 0], w: 60, h: 90 });
    tree.expect({ size: [60, 90] });
  });
  p.studio('Snowflake', d => {
    const flake = d.newPart('Snowflake', { thickness: 4 });
    flake.profile.circle({ at: [0, 0], d: 75 });
    flake.expect({ size: [75, 75] });
  });
});`;

    const checkRes = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: { source: source1, views: false, title: 'Holiday Ornaments' },
    });
    expect(checkRes.result?.isError).not.toBe(true);

    const payload = JSON.parse(firstText(checkRes)) as {
      ok: boolean;
      stage: string;
      kind: string;
      draftId: string;
      sessionId: string;
      activeStudioId: string;
      studios: Array<{ id: string; name: string; overallSize?: [number, number, number] }>;
    };
    expect(payload).toMatchObject({
      ok: true,
      stage: 'complete',
      kind: 'project',
    });
    expect(payload.draftId).toBeTruthy();
    expect(payload.studios.map(s => s.name)).toEqual(['Tree', 'Snowflake']);
    expect(payload.activeStudioId).toBe(payload.studios[0]!.id);

    const structured = checkRes.result?.structuredContent as {
      studios?: Array<{ id: string; name: string; partCount: number }>;
      activeStudioId?: string;
      preview?: SerializedAssemblyPreview;
    };
    expect(structured.studios).toHaveLength(2);
    expect(structured.activeStudioId).toBe(payload.studios[0]!.id);
    expect(structured.preview).toBeDefined();
    expect(deserializeAssemblyPreview(structured.preview!).parts[0]!.name).toBe('Tree');

    // Verify D1 stored CamncProjectFileV1 envelope cleanly
    const row = await env.DB.prepare('SELECT document_json FROM agent_drafts WHERE id = ?')
      .bind(payload.draftId)
      .first<{ document_json: string }>();
    expect(row).toBeTruthy();
    const storedRaw = JSON.parse(row!.document_json) as unknown;
    expect(isCamncProjectFile(storedRaw)).toBe(true);
    const parsedStored = parseCamncProjectFile(storedRaw);
    expect(parsedStored.studios.map(s => s.name)).toEqual(['Tree', 'Snowflake']);

    // Tabbed preview HTML contains role="tablist" and ArrowRight handler without innerHTML
    const widgetHtml = renderPreviewWidgetHtml();
    expect(widgetHtml).toContain('role="tablist"');
    expect(widgetHtml).toContain('ArrowRight');
    expect(widgetHtml).not.toContain('innerHTML');

    // read_design_preview with studioId loads distinct 3D geometry per studio tab
    const flakePreviewRes = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_preview',
      arguments: { draftId: payload.draftId, studioId: payload.studios[1]!.id },
    });
    expect(flakePreviewRes.result?.isError).toBe(false);
    const flakeStructured = flakePreviewRes.result?.structuredContent as {
      activeStudioId: string;
      studios: Array<{ id: string; name: string }>;
      preview: SerializedAssemblyPreview;
      parts: Array<{ name: string; outline: [number, number] }>;
    };
    expect(flakeStructured.activeStudioId).toBe(payload.studios[1]!.id);
    expect(flakeStructured.parts[0]!.name).toBe('Snowflake');
    expect(deserializeAssemblyPreview(flakeStructured.preview).parts[0]!.name).toBe('Snowflake');

    // Unknown studioId is rejected clearly
    const badStudioPreview = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_preview',
      arguments: { draftId: payload.draftId, studioId: 'missing-studio' },
    });
    expect(badStudioPreview.result?.isError).toBe(true);

    // preview_design with studioId returns the selected tab's preview
    const previewTabRes = await rpc(handler, userId, 'tools/call', {
      name: 'preview_design',
      arguments: { draftId: payload.draftId, studioId: 'Snowflake' },
    });
    expect(previewTabRes.result?.isError).toBe(false);
    const previewTabStructured = previewTabRes.result?.structuredContent as {
      activeStudioId: string;
      preview: SerializedAssemblyPreview;
    };
    expect(previewTabStructured.activeStudioId).toBe(payload.studios[1]!.id);
    expect(deserializeAssemblyPreview(previewTabStructured.preview).parts[0]!.name).toBe('Snowflake');

    // read_design_report with studio filter & summary overview
    const reportOverview = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'read_design_report',
          arguments: { sessionId: payload.sessionId },
        })
      )
    ) as { kind: string; studios: Array<{ name: string }> };
    expect(reportOverview.kind).toBe('project-report');
    expect(reportOverview.studios.map(s => s.name)).toEqual(['Tree', 'Snowflake']);

    const snowflakeReport = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'read_design_report',
          arguments: { sessionId: payload.sessionId, studio: 'Snowflake', section: 'parts' },
        })
      )
    ) as { studio: string; data: Array<{ name: string }> };
    expect(snowflakeReport.studio).toBe('Snowflake');
    expect(snowflakeReport.data.some(p => p.name === 'Snowflake')).toBe(true);

    // Turn 2: fork from baseDraftId using p.existingStudio + p.studio + p.removeStudio
    const forkSource = `
import { project } from '@wbcnc/cad-script';
export default project('Updated Ornaments', p => {
  p.existingStudio('Tree', d => {
    const part = d.part('Tree');
    part.profile.clear();
    part.profile.rect({ at: [0, 0], w: 80, h: 110 });
    part.expect({ size: [80, 110] });
  });
  p.removeStudio('Snowflake');
  p.studio('Star', d => {
    const star = d.newPart('Star', { thickness: 5 });
    star.profile.rect({ at: [0, 0], w: 65, h: 65 });
    star.expect({ size: [65, 65] });
  });
});`;

    const forkRes = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: { baseDraftId: payload.draftId, source: forkSource, views: false },
    });
    expect(forkRes.result?.isError).not.toBe(true);
    const forkPayload = JSON.parse(firstText(forkRes)) as {
      ok: boolean;
      stage: string;
      kind: string;
      draftId: string;
      studios: Array<{ id: string; name: string }>;
    };
    expect(forkPayload).toMatchObject({ ok: true, stage: 'complete', kind: 'project' });
    expect(forkPayload.draftId).not.toBe(payload.draftId);
    expect(forkPayload.studios.map(s => s.name)).toEqual(['Tree', 'Star']);
    // Existing 'Tree' studio kept its studio ID across baseDraftId fork.
    expect(forkPayload.studios[0]!.id).toBe(payload.studios[0]!.id);

    // Unused starter Part 1 is stripped cleanly from newly added 'Star' studio (no Part 1 part or empty-sketch warning).
    const forkRow = await env.DB.prepare('SELECT document_json, warnings_json FROM agent_drafts WHERE id = ?')
      .bind(forkPayload.draftId)
      .first<{ document_json: string; warnings_json: string }>();
    const forkProject = parseCamncProjectFile(JSON.parse(forkRow!.document_json));
    expect(forkProject.studios[1]!.parts.some(p => p.name === 'Part 1')).toBe(false);
    expect(forkRow!.warnings_json).not.toContain('Part 1');

    // Cross-user baseDraftId is rejected.
    const crossUserFork = await rpc(handler, `other-${userId}`, 'tools/call', {
      name: 'check_design',
      arguments: { baseDraftId: payload.draftId, source: forkSource, views: false },
    });
    expect(crossUserFork.result?.isError).toBe(true);

    // Same-session Turn-2 rewrite preserves studio IDs in BOTH agent_drafts and session reports/candidates.
    const sameSessionTurn2 = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: payload.sessionId,
        source: source1.replace('w: 60, h: 90', 'w: 70, h: 95').replace('size: [60, 90]', 'size: [70, 95]'),
        views: false,
      },
    });
    const turn2Payload = JSON.parse(firstText(sameSessionTurn2)) as {
      ok: boolean;
      draftId: string;
      studios: Array<{ id: string; name: string }>;
    };
    expect(turn2Payload.ok).toBe(true);
    expect(turn2Payload.draftId).toBe(payload.draftId);
    expect(turn2Payload.studios.map(s => s.id)).toEqual(payload.studios.map(s => s.id));

    const turn2ReportById = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_report',
      arguments: { sessionId: payload.sessionId, studio: payload.studios[0]!.id },
    });
    expect(turn2ReportById.result?.isError).not.toBe(true);
    expect(JSON.parse(firstText(turn2ReportById))).toMatchObject({ studio: 'Tree' });

    const turn2SessionPreviewById = await rpc(handler, userId, 'tools/call', {
      name: 'preview_design',
      arguments: { sessionId: payload.sessionId, studioId: payload.studios[1]!.id },
    });
    expect(turn2SessionPreviewById.result?.isError).toBe(false);
    expect(turn2SessionPreviewById.result?.structuredContent).toMatchObject({
      activeStudioId: payload.studios[1]!.id,
    });
  });

  it('rejects tampered isolate project payloads, duplicate-name ID collisions, and handles 1-studio project(...) safely', async () => {
    const base = createCadDocument('Tree');
    base.parts.push(createCadPart('Tree', 4));

    const tamperedSandbox = new DynamicWorkerSandbox({
      hostWasmModule: planegcsWasmModule,
      planegcsWasm: new ArrayBuffer(8),
      workerCode: 'export default {}',
      loader: {
        get() {
          return {
            getEntrypoint() {
              return {
                async fetch() {
                  return Response.json({
                    kind: 'project',
                    ok: false,
                    studios: [
                      {
                        id: 'tampered',
                        name: 'Fake',
                        result: {
                          ok: true,
                          document: base,
                          parts: [],
                          report: {
                            ok: true,
                            status: 'valid',
                            errors: [],
                            warnings: [{ code: 'close-straight', message: 'note', injected: { evil: true } }],
                            parts: [],
                          },
                        },
                      },
                    ],
                  });
                },
              } as never;
            },
          };
        },
      },
    });
    const checkedTampered = await tamperedSandbox.checkScript("export default project('Set', p => {});", base);
    expect(checkedTampered.kind).toBe('project');
    expect(checkedTampered.result.ok).toBe(false);

    // Two-pass preserveProjectStableIds prevents assigning an ID already held by another studio.
    const prevA = createCadDocument('Tree');
    const prevB = createCadDocument('Star');
    const nextA = createCadDocument('Tree');
    const nextB = createCadDocument('Other');
    nextB.id = prevA.id;
    const remapped = preserveProjectStableIds(
      serializeCamncProjectFile({ name: 'Prev', studios: [prevA, prevB] }),
      serializeCamncProjectFile({ name: 'Next', studios: [nextA, nextB] })
    );
    expect(new Set(remapped.studios.map(s => s.id)).size).toBe(2);

    // 1-studio project(...) with failing expectation surfaces ok: false instead of skipping host checks.
    const handler = createAuthedHandler();
    const userId = `user-1studio-fail-${crypto.randomUUID()}`;
    const fail1Res = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: `import { project } from '@wbcnc/cad-script'; export default project('Bad Single', p => { p.studio('Only', d => { const part = d.newPart('Box', { thickness: 6 }); part.profile.rect({ at: [0, 0], w: 40, h: 40 }); part.expect({ size: [99, 99] }); }); });`,
        views: false,
      },
    });
    expect(JSON.parse(firstText(fail1Res))).toMatchObject({ ok: false });
  });

  it('supports multi-studio snapshots on get_open_design', async () => {
    const userId = `user-open-multi-${crypto.randomUUID()}`;
    const handler = createAuthedHandler();

    const doc1 = createCadDocument('Tree');
    doc1.parts.push(createCadPart('Tree', 4));
    const doc2 = createCadDocument('Snowflake');
    doc2.parts.push(createCadPart('Snowflake', 4));
    const projectEnv = serializeCamncProjectFile({
      name: 'Ornaments Open',
      studios: [doc1, doc2],
      activeStudioId: doc1.id,
    });

    const stub = env.DESIGN_BRIDGE.get(env.DESIGN_BRIDGE.idFromName(userId));
    const ticketRes = await stub.fetch('https://bridge/internal/ticket', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId }),
    });
    const { ticket } = (await ticketRes.json()) as { ticket: string };
    const wsRes = await handler.fetch!(
      new Request(`https://mcp.test/bridge?ticket=${encodeURIComponent(ticket)}`, {
        headers: { Upgrade: 'websocket', Origin: 'https://run.camnc.app' },
      }) as never,
      env,
      {} as ExecutionContext
    );
    expect(wsRes.status).toBe(101);
    const ws = wsRes.webSocket!;
    ws.addEventListener('message', ev => {
      if (typeof ev.data !== 'string' || ev.data === BRIDGE_KEEPALIVE_PONG) return;
      const msg = JSON.parse(ev.data) as { t?: string; requestId?: string };
      if (msg.t === 'snapshot_request' && msg.requestId) {
        ws.send(JSON.stringify({ t: 'snapshot_response', requestId: msg.requestId, ok: true, document: projectEnv }));
      }
    });
    ws.accept();
    ws.send(
      JSON.stringify({
        t: 'tab_state',
        tabId: 'tab-multi',
        chatLinkEnabled: true,
        documentId: doc1.id,
        revision: doc1.revision,
        studioCount: 2,
        projectName: 'Ornaments Open',
      })
    );
    await new Promise(resolve => setTimeout(resolve, 25));

    try {
      const opened = JSON.parse(firstText(await rpc(handler, userId, 'tools/call', { name: 'get_open_design', arguments: {} }))) as {
        sessionId: string;
        mode: string;
        kind: string;
        projectName: string;
        activeStudioId: string;
        studios: Array<{ id: string; name: string }>;
      };
      expect(opened).toMatchObject({
        mode: 'proposal',
        kind: 'project',
        projectName: 'Ornaments Open',
        activeStudioId: doc1.id,
      });
      expect(opened.studios.map(s => s.name)).toEqual(['Tree', 'Snowflake']);
    } finally {
      ws.close();
    }
  });

  it('marks failed complete-stage auto-finalize as isError without PNGs and includes toolpath repair hints', async () => {
    const handler = createAuthedHandler();
    const userId = `user-complete-fail-${crypto.randomUUID()}`;
    const res = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        bit: 6,
        source: `import { project } from '@wbcnc/cad-script';
export default project('Blocked Complete Check', p => {
  p.studio('Clean Plate', d => {
    const base = d.newPart('Base', { thickness: 12 });
    base.profile.rect({ at: [0, 0], w: 80, h: 80 });
  });
  p.studio('Sharp Cut', d => {
    const plate = d.newPart('Plate', { thickness: 12 });
    plate.profile.rect({ at: [0, 0], w: 120, h: 120 });
    plate.profile.polygon([[30, 30], [90, 30], [60, 46]]);
    plate.drawOn('top', { offset: 0 });
  });
});`,
      },
    });
    expect(res.result?.isError).toBe(true);
    const content = res.result?.content as Array<{ type: string; text?: string }>;
    expect(content.some(block => block.type === 'image')).toBe(false);
    const parsed = JSON.parse(firstText(res)) as { ok: boolean; stage: string; next: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.stage).toBe('complete');
    expect(parsed.next).toContain('No draft or 3D preview was saved yet');
    expect(parsed.next).toContain('profile.fillet');
  });
});
