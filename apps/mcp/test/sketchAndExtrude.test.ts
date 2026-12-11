import { env } from 'cloudflare:test';
import { addRectangle, createCadPart, initializeCadSolver, type CadDocument } from '@wbcnc/cad';
import { editCad } from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import { BRIDGE_KEEPALIVE_PONG } from '../src/bridge';
import planegcsWasmModule from '../src/generated/planegcs.wasm';
import { createHandler } from '../src/index';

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

describe('Remote MCP open-design sketch editing & extrude flow (DynamicWorkerSandbox)', () => {
  it('inspects open design on get_open_design, exposes spline/regions via read_design_report, and runs replaceWithLine + fillet + extrude inside env.LOADER', async () => {
    const userId = `user-sketch-extrude-${crypto.randomUUID()}`;
    const handler = createAuthedHandler();

    // Build an open document with:
    // 1. Part 1 (sketch named 'foo') having a right-edge spline + a top face pocket cut
    // 2. Part 2 (unextruded sketch named 'bar', extrude: false)
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const built = await editCad(
      null,
      d => {
        const p = d.newPart('Part 1', { thickness: 18 });
        const s = p.profile;
        const top = s.line([0, 100], [100, 100]);
        const bottom = s.line([100, 0], [0, 0]);
        const left = s.line([0, 0], [0, 100]);
        s.place(left.end, [0, 100]);
        s.place(top.end, [100, 100]);
        s.place(bottom.start, [100, 0]);
        s.spline({
          points: [
            [100, 100],
            [125, 50],
            [100, 0],
          ],
        });
        const face = p.sketchOn('top');
        face.circle({ at: [35, 50], d: 18 });
        p.cut(face.regionAt(35, 50), { depth: 5 });
      },
      { toolpaths: false }
    );
    expect(built.scriptError).toBeUndefined();
    expect(built.report.errors).toEqual([]);
    expect(built.ok).toBe(true);

    const unextruded = createCadPart('Part 2', 18);
    unextruded.extrude = false;
    unextruded.sketchName = 'bar';
    unextruded.sketch = addRectangle(unextruded.sketch, { x: 160, y: 0, width: 80, height: 60, dimensioned: true, positioned: true });

    const openDoc: CadDocument = {
      ...built.document,
      id: 'doc-sketch-edit',
      name: 'Sketch Edit Test',
      revision: 3,
      parts: [{ ...built.document.parts[0]!, sketchName: 'foo' }, unextruded],
    };

    const wsClient = await connectWs(userId, handler);
    wsClient.send({ t: 'tab_state', tabId: 'tab-sketch', chatLinkEnabled: true, documentId: openDoc.id, revision: openDoc.revision });
    await new Promise(resolve => setTimeout(resolve, 25));

    const openPromise = rpc(handler, userId, 'tools/call', { name: 'get_open_design', arguments: {} });
    const reqMsg = await wsClient.next(msg => msg.t === 'snapshot_request');
    wsClient.send({ t: 'snapshot_response', requestId: reqMsg.requestId, ok: true, document: openDoc });

    const openParsed = JSON.parse(firstText(await openPromise)) as {
      sessionId: string;
      parts: Array<{ name: string; sketchName?: string; extrude: boolean }>;
      featureList?: Array<{ kind: string; label: string }>;
    };
    expect(openParsed.sessionId).toBeTruthy();
    expect(openParsed.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Part 1', sketchName: 'foo', extrude: true }),
        expect.objectContaining({ name: 'Part 2', sketchName: 'bar', extrude: false }),
      ])
    );
    expect(openParsed.featureList?.some(step => step.kind === 'sketch' && step.label === 'foo')).toBe(true);

    // Immediately call read_design_report BEFORE any check_design!
    const reportFooRes = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_report',
      arguments: { sessionId: openParsed.sessionId, part: 'foo' },
    });
    const reportFoo = JSON.parse(firstText(reportFooRes)) as {
      parts: Array<{
        name: string;
        sketches: Array<{
          name?: string;
          entities: Array<{ ref: string; type: string; a?: number[]; b?: number[]; ends?: string[] }>;
          regions?: Array<{ inside?: [number, number] }>;
        }>;
      }>;
    };
    expect(reportFoo.parts).toHaveLength(1);
    const spline = reportFoo.parts[0]!.sketches[0]!.entities.find(e => e.type === 'spline')!;
    expect(spline).toBeDefined();
    expect(spline.a).toEqual([100, 100]);
    expect(spline.b).toEqual([100, 0]);
    expect(spline.ends).toHaveLength(2);

    // Run a real script inside DynamicWorkerSandbox (env.LOADER) that:
    // 1. swaps the spline in sketch 'foo' for a line and fillets both corners
    // 2. extrudes unextruded sketch 'bar' by 2 cm
    // 3. draws a circle on top of Part 1 and extrudes it outward 15 mm as a boss (addTo)
    const editSource = `import { design } from '@wbcnc/cad-script';
export default design(d => {
  const s = d.sketch('foo');
  const line = s.replaceWithLine('${spline.ref}');
  s.fillet([line.start, line.end], 10);

  d.part('bar').extrude({ thickness: '2cm' });

  const p1 = d.part('foo');
  const top = p1.sketchOn('top');
  top.circle({ at: [65, 50], d: 20 });
  d.extrude(top.regionAt(65, 50), { thickness: 15, addTo: p1, name: 'Boss' });
});`;

    const checkRes = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: openParsed.sessionId,
        source: editSource,
        requestText:
          'In sketch foo use a line instead of the spline and add 10mm fillets, extrude sketch bar 2 cm, and extrude a 20mm boss 15mm high on top of Part 1 (separate standalone parts are intentional).',
        views: false,
      },
    });
    const checkParsed = JSON.parse(firstText(checkRes)) as {
      ok: boolean;
      scriptError?: string;
      report?: { ok: boolean; errors: unknown[] };
    };
    expect(checkParsed.scriptError).toBeUndefined();
    expect(checkParsed.ok).toBe(true);

    // read_design_report reflects the updated compact report with featureList, Boss addTo, and Part 2 extruded.
    const afterPartsRes = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_report',
      arguments: { sessionId: openParsed.sessionId, section: 'parts' },
    });
    const afterParts = JSON.parse(firstText(afterPartsRes)) as Array<{
      name: string;
      thickness: number;
      extruded?: boolean;
      addTo?: string;
      sketches: Array<{ entities: Array<{ type: string }> }>;
    }>;
    const part1 = afterParts.find(p => p.name === 'Part 1')!;
    expect(part1.sketches[0]!.entities.some(e => e.type === 'spline')).toBe(false);
    expect(part1.sketches[0]!.entities.filter(e => e.type === 'arc')).toHaveLength(2);
    const part2 = afterParts.find(p => p.name === 'Part 2')!;
    expect(part2.extruded).toBeUndefined();
    expect(part2.thickness).toBe(20);
    const boss = afterParts.find(p => p.name === 'Boss')!;
    expect(boss.addTo).toBe('Part 1');
    expect(boss.thickness).toBe(15);

    wsClient.ws.close(1000);
  }, 30_000);

  it('preserves compacted session.latestReport across scriptError so read_design_report and subsequent diffs stay intact', async () => {
    const userId = `user-script-error-report-${crypto.randomUUID()}`;
    const handler = createAuthedHandler();

    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const built = await editCad(
      null,
      d => {
        const plate = d.newPart('Plate', { thickness: 18 });
        plate.profile.rect({ at: [0, 0], w: 120, h: 80 });
      },
      { toolpaths: false }
    );
    expect(built.ok).toBe(true);
    const openDoc: CadDocument = {
      ...built.document,
      id: 'doc-script-error-recovery',
      name: 'Recovery Test',
      revision: 1,
      parts: [{ ...built.document.parts[0]!, sketchName: 'foo' }],
    };

    const wsClient = await connectWs(userId, handler);
    wsClient.send({ t: 'tab_state', tabId: 'tab-err', chatLinkEnabled: true, documentId: openDoc.id, revision: openDoc.revision });
    await new Promise(resolve => setTimeout(resolve, 25));

    const openPromise = rpc(handler, userId, 'tools/call', { name: 'get_open_design', arguments: {} });
    const reqMsg = await wsClient.next(msg => msg.t === 'snapshot_request');
    wsClient.send({ t: 'snapshot_response', requestId: reqMsg.requestId, ok: true, document: openDoc });
    const openParsed = JSON.parse(firstText(await openPromise)) as { sessionId: string };

    // Trigger a scriptError in check_design.
    const badRes = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: openParsed.sessionId,
        source: `import { design } from '@wbcnc/cad-script';\nexport default design(d => { d.part('DoesNotExist').thickness(20); });`,
        views: false,
      },
    });
    const badParsed = JSON.parse(firstText(badRes)) as { ok: boolean; scriptError?: string };
    expect(badParsed.ok).toBe(false);
    expect(badParsed.scriptError).toMatch(/DoesNotExist/i);

    // During error recovery, read_design_report must still expose the compacted report (featureList + sketch name 'foo').
    const featureListRes = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_report',
      arguments: { sessionId: openParsed.sessionId, section: 'featureList' },
    });
    const featureList = JSON.parse(firstText(featureListRes)) as Array<{ kind: string; label: string }>;
    expect(Array.isArray(featureList)).toBe(true);
    expect(featureList.some(step => step.kind === 'sketch' && step.label === 'foo')).toBe(true);

    const partRes = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_report',
      arguments: { sessionId: openParsed.sessionId, part: 'foo' },
    });
    const partReport = JSON.parse(firstText(partRes)) as { parts: Array<{ name: string; ref?: string }> };
    expect(partReport.parts).toHaveLength(1);
    expect(partReport.parts[0]!.name).toBe('Plate');
    expect(partReport.parts[0]!.ref).toBeTruthy();

    // A subsequent passing check_design should diff cleanly against the preserved compacted report.
    const goodRes = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: openParsed.sessionId,
        source: `import { design } from '@wbcnc/cad-script';\nexport default design(d => { d.part('foo').thickness(24); });`,
        views: false,
      },
    });
    const goodParsed = JSON.parse(firstText(goodRes)) as { ok: boolean; scriptError?: string; report?: { ok: boolean } };
    expect(goodParsed.scriptError).toBeUndefined();
    expect(goodParsed.ok).toBe(true);
    expect(goodParsed.report?.ok).toBe(true);

    wsClient.ws.close(1000);
  }, 30_000);

  it('matches get_open_design parts against inspected report by part.id even when inspected parts expand with split pieces', async () => {
    const userId = `user-part-id-match-${crypto.randomUUID()}`;
    const handler = createAuthedHandler();

    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    // Build a board split in two by a through cut (so inspected.document.parts inserts extra piece entries ahead of Part 2).
    const built = await editCad(
      null,
      d => {
        const board = d.newPart('SplitBoard', { thickness: 18 });
        board.profile.rect({ at: [0, 0], w: 120, h: 60 });
        const top = board.sketchOn('top');
        top.rect({ at: [55, -5], w: 10, h: 70 });
        board.cut(top.regionAt(60, 30), { depth: 'through' });

        const second = d.newPart('Second', { thickness: 12 });
        second.profile.rect({ at: [160, 0], w: 50, h: 40 });
      },
      { toolpaths: false }
    );
    const secondPart = built.document.parts.find(p => p.name === 'Second')!;
    const openDoc: CadDocument = {
      ...built.document,
      id: 'doc-split-match',
      name: 'Split Match',
      revision: 2,
      // Keep only the two original non-piece parts in baseDoc (as saved before piece materialization) with distinct sketchName on Second.
      parts: built.document.parts.filter(p => !p.pieceOf).map(p => (p.id === secondPart.id ? { ...p, sketchName: 'secondSketch' } : p)),
    };

    const wsClient = await connectWs(userId, handler);
    wsClient.send({ t: 'tab_state', tabId: 'tab-split', chatLinkEnabled: true, documentId: openDoc.id, revision: openDoc.revision });
    await new Promise(resolve => setTimeout(resolve, 25));

    const openPromise = rpc(handler, userId, 'tools/call', { name: 'get_open_design', arguments: {} });
    const reqMsg = await wsClient.next(msg => msg.t === 'snapshot_request');
    wsClient.send({ t: 'snapshot_response', requestId: reqMsg.requestId, ok: true, document: openDoc });

    const openParsed = JSON.parse(firstText(await openPromise)) as {
      parts: Array<{ id: string; name: string; sketchName?: string }>;
    };
    const reportedSecond = openParsed.parts.find(p => p.id === secondPart.id)!;
    expect(reportedSecond).toMatchObject({
      id: secondPart.id,
      name: 'Second',
      sketchName: 'secondSketch',
    });

    wsClient.ws.close(1000);
  }, 30_000);

  it('compacts the fallback report when a brand-new session hits scriptError on its very first check_design', async () => {
    const userId = `user-first-script-error-${crypto.randomUUID()}`;
    const handler = createAuthedHandler();

    const firstBadRes = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        source: `import { design } from '@wbcnc/cad-script';\nexport default design(d => { d.part('NoSuchPart').thickness(12); });`,
        views: false,
      },
    });
    const firstBad = JSON.parse(firstText(firstBadRes)) as { ok: boolean; sessionId: string; scriptError?: string };
    expect(firstBad.ok).toBe(false);
    expect(firstBad.sessionId).toBeTruthy();
    expect(firstBad.scriptError).toMatch(/NoSuchPart/i);

    const featureListRes = await rpc(handler, userId, 'tools/call', {
      name: 'read_design_report',
      arguments: { sessionId: firstBad.sessionId, section: 'featureList' },
    });
    const featureList = JSON.parse(firstText(featureListRes)) as unknown;
    expect(Array.isArray(featureList)).toBe(true);

    const recoveredRes = await rpc(handler, userId, 'tools/call', {
      name: 'check_design',
      arguments: {
        sessionId: firstBad.sessionId,
        source: `import { design } from '@wbcnc/cad-script';\nexport default design(d => { const p = d.newPart('Tray', { thickness: 18 }); p.profile.rect({ at: [0, 0], w: 120, h: 80 }); });`,
        views: false,
      },
    });
    const recovered = JSON.parse(firstText(recoveredRes)) as { ok: boolean; scriptError?: string; report?: { ok: boolean } };
    expect(recovered.scriptError).toBeUndefined();
    expect(recovered.ok).toBe(true);
    expect(recovered.report?.ok).toBe(true);
  }, 30_000);
});
