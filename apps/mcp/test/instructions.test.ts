import { env } from 'cloudflare:test';
import { createCadDocument, createCadPart, initializeCadSolver, type CadDocument } from '@wbcnc/cad';
import { assistantExamples, assistantGuide, assistantInstructions, guideSections, type CadSandbox } from '@wbcnc/cad-assistant-core';
import { editCad, inspectCadDocument, type CadDrawing, type CadEditResult } from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import { BRIDGE_KEEPALIVE_PONG } from '../src/bridge';
import planegcsWasmModule from '../src/generated/planegcs.wasm';
import { createHandler } from '../src/index';
import { buildRemoteMcpInstructions } from '../src/instructions';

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

describe('Remote MCP instructions latency & round-trip optimizations', () => {
  it('keeps Remote MCP instructions compact (<= 9 KB) while retaining all critical CAD/CAM rules and inline patterns', () => {
    const text = buildRemoteMcpInstructions();
    const bytes = new TextEncoder().encode(text).length;

    // Trimmed from ~20.1 KB down to ~7-9 KB while keeping in-app assistantInstructions intact.
    expect(bytes).toBeGreaterThan(5_000);
    expect(bytes).toBeLessThanOrEqual(9_216);
    expect(assistantInstructions.length).toBeGreaterThan(10_000);
    expect(assistantGuide.length).toBeGreaterThan(3_500);

    // No in-app-only tools leaked into Remote MCP, and no ambiguous "3/2" fraction notation for bit sizes.
    expect(text).not.toContain('ask_user');
    expect(text).not.toContain('check_svg');
    expect(text).not.toContain('3/2');

    // Explicit ban on pre-flight round-trips before first check_design.
    expect(text).toContain(
      'NEVER call cad_script_example, cad_script_guide, get_open_design, or get_app_settings before your first check_design'
    );

    // Inline high-frequency patterns eliminate pre-flight cad_script_example calls.
    expect(text).toContain('cross-slotted');
    expect(text).toContain("offset: 'board / 2', inward: true");
    expect(text).toContain("offset: '-board / 2'");
    expect(text).toContain("style: 'half'");
    expect(text).toContain('slotted-box');
    expect(text).toContain('interlocking-frame');
    expect(text).toContain('angled-stand');
    expect(text).toContain('pitched-dollhouse');

    // Critical safety, joinery, CAM, seating, milling, recipes, API, and ergonomics rules retained.
    for (const token of [
      'plain JavaScript',
      'Never generate G-code',
      'open-joint-notch',
      'noop-part-cut',
      'floating-part',
      'unjoined-part',
      'disconnected-assembly',
      "cutter='3.175mm'",
      "dogbone: 'cutter'",
      'Single-sided milling',
      'stepStool',
      'frameStool',
      'panelChair',
      "recipe: 'pebble-tray'",
      'cupboard({',
      'polygon([[x, y]',
      "d.value('x')",
      ".sketchOn('top') + .cut",
      'close({ straight: true })',
      'replaceWithLine',
      'd.extrude',
      '0.05 mm',
      '25 mm',
      '156 mm',
      'NEVER search/generate/embed external images',
      'project(',
      'p.studio(',
      'Keep mating parts joined inside ONE studio',
      'NEVER d.joint rotated panels to unrotated sides',
    ]) {
      expect(text).toContain(token);
    }

    // Dynamic fallback lists stay synced with cad-assistant-core.
    for (const section of Object.keys(guideSections)) {
      expect(text).toContain(section);
    }
    for (const example of Object.keys(assistantExamples)) {
      expect(text).toContain(example);
    }
  });

  it('marks pre-flight-prone MCP tools as fallback/repair-only or conditional in tools/list descriptions', async () => {
    const handler = createAuthedHandler();
    const list = await rpc(handler, 'user-tool-desc', 'tools/list');
    const tools = list.result?.tools as Array<{
      name: string;
      description?: string;
      inputSchema?: { properties?: Record<string, { description?: string }> };
    }>;
    const byName = new Map(tools.map(t => [t.name, t.description ?? '']));
    const checkTool = tools.find(t => t.name === 'check_design');

    expect(byName.get('cad_script_example')).toContain('Do not call before your first check_design');
    expect(byName.get('cad_script_example')).toContain('cross-slotted');
    expect(byName.get('cad_script_example')).toContain('multi-studio');
    expect(byName.get('cad_script_guide')).toContain('Do not call before your first check_design');
    expect(byName.get('cad_script_guide')).toContain('studios');
    expect(byName.get('get_open_design')).toContain('Never call for brand-new design requests');
    expect(byName.get('get_app_settings')).toContain('never call before check_design');
    expect(byName.get('finalize_design')).toContain('Do not call if check_design already returned stage: "complete"');
    expect(byName.get('preview_design')).toContain('Only call when re-opening a preview');
    expect(byName.get('check_design')).toContain('project(');
    expect(byName.get('check_design')).toContain('p.existingStudio');
    expect(byName.get('check_design')).toContain('one complete 3D assembled object');
    expect(checkTool?.inputSchema?.properties?.source?.description).toContain('p.studio(');
    expect(checkTool?.inputSchema?.properties?.source?.description).toContain('p.existingStudio(');

    const studiosGuide = firstText(
      await rpc(handler, 'user-tool-desc', 'tools/call', {
        name: 'cad_script_guide',
        arguments: { section: 'studios' },
      })
    );
    expect(studiosGuide).toContain("project('Ornaments'");

    const multiExample = firstText(
      await rpc(handler, 'user-tool-desc', 'tools/call', {
        name: 'cad_script_example',
        arguments: { name: 'multi-studio' },
      })
    );
    expect(multiExample).toContain("p.studio('Tree'");
    expect(multiExample).toContain("p.studio('Gift Tag'");
  });

  it('preserves stable IDs and increments revisionSeq across new-session auto-finalize followed by same-session auto-finalize', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const userId = `user-rev-${crypto.randomUUID()}`;

    const sandboxFactory = (): CadSandbox => ({
      async check(source, base): Promise<CadEditResult> {
        const width = source.includes('// wider') ? 140 : 100;
        return editCad(
          structuredClone(base),
          d => {
            d.folder('Coaster', f => {
              f.variable('w', `${width}mm`);
              f.variable('board', '6mm');
              const plate = f.newPart('Coaster Plate', { thickness: 'board' });
              plate.profile.rect({ at: [0, 0], w: 'w', h: '100mm' });
              plate.drawOn('top', { offset: 0 });
            });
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

    const handler = createAuthedHandler({ createSandbox: sandboxFactory });

    // Turn 1: brand-new session (isNewSession = true) auto-finalizes to revisionSeq 1.
    const first = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: { source: '// initial\nexport default d => {};', views: false },
        })
      )
    ) as { ok: boolean; stage: string; sessionId: string; draftId: string; revisionSeq: number };
    expect(first).toMatchObject({ ok: true, stage: 'complete', revisionSeq: 1 });

    const row1 = await env.DB.prepare('SELECT document_json FROM agent_drafts WHERE id = ?')
      .bind(first.draftId)
      .first<{ document_json: string }>();
    const doc1 = JSON.parse(row1!.document_json) as CadDocument;
    const plateId1 = doc1.parts.find(p => p.name === 'Coaster Plate')!.id;

    // Turn 2: same sessionId (isNewSession = false) auto-finalizes to revisionSeq 2 and keeps stable part ID.
    const second = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: { sessionId: first.sessionId, source: '// wider\nexport default d => {};', views: false },
        })
      )
    ) as { ok: boolean; stage: string; draftId: string; revisionSeq: number };
    expect(second).toMatchObject({ ok: true, stage: 'complete', draftId: first.draftId, revisionSeq: 2 });

    const row2 = await env.DB.prepare('SELECT document_json FROM agent_drafts WHERE id = ?')
      .bind(second.draftId)
      .first<{ document_json: string }>();
    const doc2 = JSON.parse(row2!.document_json) as CadDocument;
    expect(doc2.parts.find(p => p.name === 'Coaster Plate')!.id).toBe(plateId1);
  });

  it('persists session state when auto-finalize fails on geometry mismatch or throws unexpectedly', async () => {
    const userId = `user-err-${crypto.randomUUID()}`;
    const makePassingCheck = (base: CadDocument): CadEditResult => {
      const doc = structuredClone(base);
      const part = doc.parts[0] ?? createCadPart('Part 1');
      return {
        ok: true,
        document: doc,
        parts: [
          {
            partId: part.id,
            name: part.name,
            thickness: 18,
            outline: [
              { x: 0, y: 0 },
              { x: 100, y: 0 },
              { x: 100, y: 100 },
              { x: 0, y: 100 },
            ],
            holes: [],
            cuts: [],
            loops: [],
          },
        ],
        report: {
          ok: true,
          status: 'valid',
          errors: [],
          warnings: [],
          parts: [
            {
              name: part.name,
              thickness: 18,
              outline: { at: [0, 0], size: [100, 100] },
              holes: 0,
              cuts: [],
              sketches: [],
            },
          ],
          assembly: { collisions: [], parts: [{ name: part.name, at: [0, 0, 0], size: [100, 100, 18] }] },
        },
      };
    };

    // 1. Mismatch during auto-finalize: session script + report are saved, candidate is cleared.
    const mismatchSource = '// mismatch-source\nexport default d => {};';
    const mismatchHandler = createAuthedHandler({
      createSandbox: (): CadSandbox => ({
        async check(_source, base) {
          return makePassingCheck(base);
        },
        async finalize(checked) {
          const mutated = structuredClone(checked.document);
          mutated.name = 'Mutated unexpectedly';
          return { ...checked, document: mutated, ok: true };
        },
        renderViews() {
          return [];
        },
      }),
    });
    const mismatchRes = await rpc(mismatchHandler, userId, 'tools/call', {
      name: 'check_design',
      arguments: { source: mismatchSource, views: false },
    });
    expect(mismatchRes.result?.isError).toBe(true);
    expect(firstText(mismatchRes)).toContain('changed the candidate geometry');

    const mismatchSession = await env.DB.prepare(
      'SELECT id, latest_script_id, latest_candidate_json, latest_report_json FROM agent_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1'
    )
      .bind(userId)
      .first<{ id: string; latest_script_id: string | null; latest_candidate_json: string | null; latest_report_json: string | null }>();
    expect(mismatchSession?.latest_script_id).toBeTruthy();
    expect(mismatchSession?.latest_candidate_json).toBeNull();
    expect(mismatchSession?.latest_report_json).toBeTruthy();

    const readBackMismatch = await rpc(mismatchHandler, userId, 'tools/call', {
      name: 'read_design',
      arguments: { sessionId: mismatchSession!.id },
    });
    expect(firstText(readBackMismatch)).toBe(mismatchSource);

    // 2. Unexpected throw during auto-finalize: candidate is still persisted for recovery.
    const throwUserId = `user-throw-${crypto.randomUUID()}`;
    const throwSource = '// throw-source\nexport default d => {};';
    const throwHandler = createAuthedHandler({
      createSandbox: (): CadSandbox => ({
        async check(_source, base) {
          return makePassingCheck(base);
        },
        async finalize() {
          throw new Error('transient worker crash');
        },
        renderViews() {
          return [];
        },
      }),
    });
    const throwRes = await rpc(throwHandler, throwUserId, 'tools/call', {
      name: 'check_design',
      arguments: { source: throwSource, views: false },
    });
    expect(throwRes.result?.isError).toBe(true);
    expect(firstText(throwRes)).toContain('transient worker crash');

    const throwSession = await env.DB.prepare(
      'SELECT id, latest_script_id, latest_candidate_json FROM agent_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1'
    )
      .bind(throwUserId)
      .first<{ id: string; latest_script_id: string | null; latest_candidate_json: string | null }>();
    expect(throwSession?.latest_script_id).toBeTruthy();
    expect(throwSession?.latest_candidate_json).toBeTruthy();

    const readBackThrow = await rpc(throwHandler, throwUserId, 'tools/call', {
      name: 'read_design',
      arguments: { sessionId: throwSession!.id },
    });
    expect(firstText(readBackThrow)).toBe(throwSource);
  });

  it('writes zero orphaned session rows when Turn-1 check_design input validation fails', async () => {
    const userId = `user-orphan-${crypto.randomUUID()}`;
    const handler = createAuthedHandler();

    const missingSource = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: { views: false },
    });
    expect(missingSource.result?.isError).toBe(true);
    expect(firstText(missingSource)).toContain('Choose exactly one');

    const badReqs = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: { source: 'export default d => {};', requirements: { notARealKey: 10 }, views: false },
    });
    expect(badReqs.result?.isError).toBe(true);

    const countRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM agent_sessions WHERE user_id = ?')
      .bind(userId)
      .first<{ cnt: number }>();
    expect(countRow?.cnt).toBe(0);
  });

  it('persists Turn-1 CAM failure state for follow-up exact patch repair and validates inline cross-slotted 3mm pattern', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const userId = `user-cam-repair-${crypto.randomUUID()}`;

    const repairSandbox = (): CadSandbox => ({
      async check(source, base, opts): Promise<CadEditResult> {
        const useFixedFit = source.includes("fit = '0.15mm'");
        return editCad(
          structuredClone(base),
          d => {
            d.folder('Cross-slotted tree', f => {
              f.variable('height', '100mm');
              f.variable('width', '76mm');
              f.variable('board', '3mm');
              f.variable('cutter', '3mm');
              f.variable('fit', useFixedFit ? '0.15mm' : '0.1mm');
              const draw = (p: ReturnType<typeof f.newPart>) => {
                const g = p.profile.path([-10, 0]);
                g.lineTo([10, 0]);
                g.lineTo([10, 12]);
                g.lineTo(['width / 2', 12]);
                g.lineTo(['width * 0.2', 'height * 0.48']);
                g.lineTo(['width * 0.34', 'height * 0.48']);
                g.lineTo(['board', 'height']);
                g.lineTo(['-board', 'height']);
                g.lineTo(['-width * 0.34', 'height * 0.48']);
                g.lineTo(['-width * 0.2', 'height * 0.48']);
                g.lineTo(['-width / 2', 12]);
                g.lineTo([-10, 12]);
                g.close({ straight: true });
              };
              const a = f.newPart('Part A', { thickness: 'board' });
              draw(a);
              a.drawOn('front', { offset: 'board / 2', inward: true });
              const b = f.newPart('Part B', { thickness: 'board' });
              draw(b);
              b.drawOn('right', { offset: '-board / 2' });
              f.joint(a, b, { style: 'half', fit: 'fit', cornerRelief: { dogbone: 'cutter' } });
            });
          },
          { toolpaths: false, ...(opts?.bit !== undefined && { bit: opts.bit }) }
        );
      },
      async finalize(checked, opts): Promise<CadEditResult> {
        const fitVar = checked.document.variables?.find(v => v.name === 'fit');
        if (fitVar?.expression === '0.1mm') {
          return {
            ...checked,
            ok: false,
            report: {
              ...checked.report,
              ok: false,
              status: 'invalid',
              errors: [{ code: 'cam-blocked', message: 'Simulated Turn-1 CAM failure.' }],
            },
          };
        }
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

    const handler = createAuthedHandler({ createSandbox: repairSandbox });

    // Turn 1: geometry passes, auto-finalize fails at complete stage -> session is persisted with scriptId/hash, candidate cleared.
    const turn1 = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: {
            source: "const fit = '0.1mm';\nexport default d => {};",
            bit: 3,
            views: false,
          },
        })
      )
    ) as { ok: boolean; stage: string; sessionId: string; scriptId: string; hash: string };
    expect(turn1).toMatchObject({ ok: false, stage: 'complete' });
    expect(turn1.sessionId).toBeTruthy();
    expect(turn1.scriptId).toBeTruthy();

    // Turn 2: exact patch repair on the persisted session succeeds with 0 errors and auto-finalizes the 3mm cross-slotted tree.
    const turn2 = JSON.parse(
      firstText(
        await rpc(handler, userId, 'tools/call', {
          name: 'check_design',
          arguments: {
            sessionId: turn1.sessionId,
            scriptId: turn1.scriptId,
            expectedHash: turn1.hash,
            patches: [{ oldText: "fit = '0.1mm'", newText: "fit = '0.15mm'" }],
            bit: 3,
            views: false,
          },
        })
      )
    ) as { ok: boolean; stage: string; draftId?: string; revisionSeq?: number };
    expect(turn2).toMatchObject({ ok: true, stage: 'complete', revisionSeq: 1 });
    expect(turn2.draftId).toBeTruthy();
  });

  it('preserves proposal mode and baseRevision across get_open_design -> check_design atomic batch saves', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const userId = `user-proposal-${crypto.randomUUID()}`;
    const baseDoc = createCadDocument('Workshop Plate');
    baseDoc.revision = 7;
    baseDoc.parts.push(createCadPart('Plate', 18));

    const proposalSandbox = (): CadSandbox => ({
      async check(source, base): Promise<CadEditResult> {
        const w = source.includes('// rev2') ? 220 : 180;
        return editCad(
          structuredClone(base),
          d => {
            const p = d.part('Plate');
            p.profile.clear();
            p.profile.rect({ at: [0, 0], w, h: 120 });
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

    const handler = createAuthedHandler({ createSandbox: proposalSandbox });

    // Connect a mock browser tab so get_open_design returns baseDoc (revision 7).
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
        ws.send(JSON.stringify({ t: 'snapshot_response', requestId: msg.requestId, ok: true, document: baseDoc }));
      }
    });
    ws.accept();
    ws.send(
      JSON.stringify({ t: 'tab_state', tabId: 'tab-proposal', chatLinkEnabled: true, documentId: baseDoc.id, revision: baseDoc.revision })
    );
    await new Promise(resolve => setTimeout(resolve, 25));

    try {
      const opened = JSON.parse(firstText(await rpc(handler, userId, 'tools/call', { name: 'get_open_design', arguments: {} }))) as {
        sessionId: string;
        mode: string;
        documentId: string;
        revision: number;
      };
      expect(opened).toMatchObject({ mode: 'proposal', documentId: baseDoc.id, revision: 7 });

      const prop1 = JSON.parse(
        firstText(
          await rpc(handler, userId, 'tools/call', {
            name: 'check_design',
            arguments: { sessionId: opened.sessionId, source: '// rev1\nexport default d => {};', views: false },
          })
        )
      ) as { ok: boolean; stage: string; draftId: string; mode: string; revisionSeq: number };
      expect(prop1).toMatchObject({ ok: true, stage: 'complete', mode: 'proposal', revisionSeq: 1 });

      const row1 = await env.DB.prepare('SELECT target_doc_id, base_revision FROM agent_drafts WHERE id = ?')
        .bind(prop1.draftId)
        .first<{ target_doc_id: string | null; base_revision: number | null }>();
      expect(row1).toEqual({ target_doc_id: baseDoc.id, base_revision: 7 });

      const prop2 = JSON.parse(
        firstText(
          await rpc(handler, userId, 'tools/call', {
            name: 'check_design',
            arguments: { sessionId: opened.sessionId, source: '// rev2\nexport default d => {};', views: false },
          })
        )
      ) as { ok: boolean; stage: string; draftId: string; mode: string; revisionSeq: number };
      expect(prop2).toMatchObject({ ok: true, stage: 'complete', draftId: prop1.draftId, mode: 'proposal', revisionSeq: 2 });
    } finally {
      ws.close();
    }
  });
});
