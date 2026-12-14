import { env } from 'cloudflare:test';
import { createCadPart, initializeCadSolver, type CadDocument } from '@wbcnc/cad';
import { assistantExamples, assistantGuide, assistantInstructions, guideSections, type CadSandbox } from '@wbcnc/cad-assistant-core';
import { editCad, type CadDrawing, type CadEditResult } from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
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

    // No in-app-only tools leaked into Remote MCP.
    expect(text).not.toContain('ask_user');
    expect(text).not.toContain('check_svg');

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

    // Critical safety, joinery, CAM, seating, milling, and ergonomics rules retained.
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
      'close({ straight: true })',
      'replaceWithLine',
      'd.extrude',
      '0.05 mm',
      '25 mm',
      '156 mm',
      'NEVER search/generate/embed external images',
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
    const tools = list.result?.tools as Array<{ name: string; description?: string }>;
    const byName = new Map(tools.map(t => [t.name, t.description ?? '']));

    expect(byName.get('cad_script_example')).toContain('Do not call before your first check_design');
    expect(byName.get('cad_script_example')).toContain('cross-slotted');
    expect(byName.get('cad_script_guide')).toContain('Do not call before your first check_design');
    expect(byName.get('get_open_design')).toContain('Never call for brand-new design requests');
    expect(byName.get('get_app_settings')).toContain('never call before check_design');
    expect(byName.get('finalize_design')).toContain('Do not call if check_design already returned stage: "complete"');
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
});
