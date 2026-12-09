import { assemblyReport, createCadDocument, createPlateDocument, evaluateCadDocument, parseCadDocument } from '@wbcnc/cad';
import { compactCadReport } from '@wbcnc/cad-script';
import { applyCadProposal } from '@wbcnc/cad-editor/proposal';
import { cadSession, endCadSession } from '@wbcnc/cad-editor/session';
import { expect, it } from 'vitest';
import { cadTaskFamilyMaterial } from '../../../../../packages/cad-script/src/tasks/material';
import cupboardJson from '../../../../../packages/cad-script/fixtures/designs/task-start-cupboard-three-shelves.json?raw';
import { finalizeBrowserCandidate } from './finalizeCandidate';
import { defaultProvider } from './keyStore';
import { runDesignAssistant, type AssistantRunOptions } from './loop';
import type { AssistantMessage } from './provider';
import { summarizeAssistantReport } from './report';
import { clearScriptSession, createAssistantScriptSession, scriptSessionForDocument } from './scriptSession';
import { checkScriptInBrowser } from './scriptCheck';

it('checks recipe parameters as editable CAD without leaking folder names into executable code', async () => {
  const base = createCadDocument();
  const original = structuredClone(base);
  const session = createAssistantScriptSession(base);
  const folderName = 'Tray "); throw new Error("injected"); //';
  const script = await session.resolve({
    recipe: 'pebble-tray',
    parameters: { width: 240, height: 160, blank: 30, pocketDepth: 20, wall: 12, folderName, at: [450, 0, 0] },
  });
  const checked = await checkScriptInBrowser(base, script.source, { toolpaths: false });
  expect(checked.scriptError).toBeUndefined();
  expect(checked.ok).toBe(true);
  expect(checked.document.folders?.[0]?.name).toBe(folderName);
  const part = checked.report.parts.find(part => part.outline)!;
  expect(part.outline?.size).toEqual([240, 160]);
  expect(part.thickness).toBe(30);
  expect(part.cuts[0]).toMatchObject({ through: false, from: 0, to: 20, size: [216, 136] });
  // Assembly boxes use tessellated curves; the authored placement itself remains exact.
  expect(checked.document.parts[0]?.placement?.position).toEqual([450, 0, 0]);
  const resized = await checkScriptInBrowser(
    checked.document,
    `d => d.existingFolder(${JSON.stringify(folderName)}, s => { s.variable('width', '300mm'); s.variable('wall', '15mm'); })`,
    { toolpaths: false }
  );
  expect(resized.ok).toBe(true);
  expect(resized.document.parts[0]?.id).toBe(checked.document.parts[0]?.id);
  expect(resized.report.parts[0]?.outline?.size).toEqual([300, 160]);
  expect(resized.report.parts[0]?.cuts[0]?.size).toEqual([270, 130]);
  expect(base).toEqual(original);
}, 60_000);

it('inserts a cupboard recipe beside saved work and satisfies independent A3 outcomes', async () => {
  const base = parseCadDocument(JSON.parse(cupboardJson));
  const original = structuredClone(base);
  const session = createAssistantScriptSession(base);
  const script = await session.resolve({
    recipe: 'cupboard',
    parameters: { width: 400, height: 900, depth: 300, board: 18, shelves: 3, folderName: 'Second cupboard', at: [800, 0, 0] },
  });
  const checked = await checkScriptInBrowser(base, script.source, { toolpaths: false });
  expect(checked.scriptError).toBeUndefined();
  expect(checked.ok).toBe(true);
  const originalIds = new Set(base.parts.map(part => part.id));
  const before = evaluateCadDocument(base);
  // Folder-scoped part names may repeat: distinguish old/new geometry by persistent identity.
  for (const source of base.parts) {
    const oldPart = before.parts.find(part => part.partId === source.id)!;
    const currentPart = checked.parts!.find(part => part.partId === source.id)!;
    expect(currentPart).toBeDefined();
    expect(cadTaskFamilyMaterial(source, currentPart)).toEqual(cadTaskFamilyMaterial(source, oldPart));
    expect(checked.document.parts.find(part => part.id === source.id)).toEqual(source);
  }
  const added = checked.document.parts.filter(part => !originalIds.has(part.id));
  expect(added.length).toBeGreaterThan(0);
  expect(checked.document.folders?.find(folder => folder.name === 'Second cupboard')).toBeDefined();
  const bodies = assemblyReport({ ...checked.document, parts: added }, checked.parts!)!.parts;
  const low = [0, 1, 2].map(axis => Math.min(...bodies.map(body => body.at[axis]!)));
  const high = [0, 1, 2].map(axis => Math.max(...bodies.map(body => body.at[axis]! + body.size[axis]!)));
  expect(low).toEqual([800, 0, 0]);
  expect(high.map((value, axis) => value - low[axis]!)).toEqual([400, 300, 900]);
  const oldBodies = assemblyReport(base, before.parts)!.parts;
  expect(Math.max(...oldBodies.map(body => body.at[0]! + body.size[0]!))).toBe(800);
  expect(checked.report.assembly?.collisions).toEqual([]);
  expect(base).toEqual(original);
}, 60_000);

it('repairs a checked script using its hash while every attempt starts from the same original document', async () => {
  const base = createPlateDocument();
  const session = createAssistantScriptSession(base);
  const script = await session.resolve({ source: 'd => { d.part("Plate").thickness(30); }' });
  const first = await checkScriptInBrowser(structuredClone(base), script.source, { toolpaths: false });
  expect(first.ok).toBe(true);
  const repaired = await session.resolve({
    scriptId: script.scriptId,
    expectedHash: script.hash,
    patches: [{ oldText: '.thickness(30)', newText: '.thickness(24)' }],
  });
  const second = await checkScriptInBrowser(structuredClone(base), repaired.source, { toolpaths: false });
  expect(second.ok).toBe(true);
  expect(second.document.parts[0]?.thickness).toBe(24);
  expect(second.document.parts[0]?.id).toBe(base.parts[0]?.id);
  expect(base.parts[0]?.thickness).toBe(18);
  expect(first.document.parts[0]?.thickness).toBe(30);
}, 30_000);

it('runs multi-turn scriptId patching and finalize_design in the real browser sandbox, then invalidates after apply', async () => {
  const base = createPlateDocument();
  const session = cadSession(base);
  const callTool = (name: string, args: Record<string, unknown>): AssistantMessage => ({
    role: 'assistant',
    text: '',
    calls: [{ id: crypto.randomUUID(), name, arguments: args }],
  });
  const sharedOptions = (document: typeof base, messages: AssistantMessage[], replies: AssistantMessage[]): AssistantRunOptions => ({
    base: document,
    scripts: scriptSessionForDocument(document),
    config: { ...defaultProvider, model: 'recorded', images: false },
    key: 'recorded-key',
    messages,
    context: '{}',
    guide: 'guide',
    examples: {},
    signal: new AbortController().signal,
    request: async () => replies.shift()!,
    check: async (source, candidateBase, signal) => {
      const checked = await checkScriptInBrowser(candidateBase, source, { signal, toolpaths: false });
      const detailReport = compactCadReport(checked.document, checked.report);
      return { ...checked, trustedReport: checked.report, detailReport, report: summarizeAssistantReport(detailReport) };
    },
    finalize: async (candidate, signal) => {
      const checked = await finalizeBrowserCandidate(
        { ...candidate, report: candidate.trustedReport!, parts: candidate.parts ?? [] },
        signal,
        { bit: candidate.bit }
      );
      const detailReport = compactCadReport(checked.document, checked.report);
      return { ...checked, trustedReport: checked.report, detailReport, report: summarizeAssistantReport(detailReport) };
    },
  });

  try {
    // Turn 1: initial real sandbox check + finalize -> Proposal 1 (24 mm).
    const turn1 = await runDesignAssistant(
      sharedOptions(
        session.document,
        [{ role: 'user', text: 'Make the plate 24 mm thick.' }],
        [
          callTool('check_design', { source: 'd => { d.part("Plate").thickness(24); }' }),
          callTool('finalize_design', {}),
          { role: 'assistant', text: 'Proposal: plate is now 24 mm thick.' },
        ]
      )
    );
    expect(turn1.status).toBe('proposal');
    expect(turn1.proposal?.document.parts[0]?.thickness).toBe(24);
    const firstCheck = JSON.parse(turn1.messages.find(message => message.role === 'tool')!.text) as {
      ok: boolean;
      scriptId: string;
      hash: string;
    };
    expect(firstCheck.ok).toBe(true);

    // Turn 2: unchanged base -> read_design({}) + patch by scriptId/expectedHash + finalize -> Proposal 2 (30 mm).
    const turn2 = await runDesignAssistant(
      sharedOptions(
        session.document,
        [...turn1.messages, { role: 'user', text: 'Make it 30 mm thick instead.' }],
        [
          callTool('read_design', {}),
          callTool('check_design', {
            scriptId: firstCheck.scriptId,
            expectedHash: firstCheck.hash,
            patches: [{ oldText: '.thickness(24)', newText: '.thickness(30)' }],
          }),
          callTool('finalize_design', {}),
          { role: 'assistant', text: 'Proposal: refined to 30 mm thick.' },
        ]
      )
    );
    expect(turn2.status).toBe('proposal');
    expect(turn2.proposal?.document.parts[0]?.thickness).toBe(30);
    const turn2Tools = turn2.messages.slice(turn1.messages.length + 1).filter(message => message.role === 'tool');
    expect(turn2Tools[0]!.text).toBe('d => { d.part("Plate").thickness(24); }');
    const secondCheck = JSON.parse(turn2Tools[1]!.text) as { ok: boolean; scriptId: string; hash: string };
    expect(secondCheck.ok).toBe(true);
    expect(secondCheck.scriptId).not.toBe(firstCheck.scriptId);

    // Apply Proposal 2 -> revision increments; Turn 3 must reject stale scriptId and reset read_design({}).
    const applied = applyCadProposal(session, turn2.proposal!);
    expect(applied.revision).toBe(base.revision + 1);
    expect(applied.parts[0]?.thickness).toBe(30);
    const turn3 = await runDesignAssistant(
      sharedOptions(
        applied,
        [...turn2.messages, { role: 'user', text: 'Now make it 36 mm thick.' }],
        [
          callTool('read_design', {}),
          callTool('check_design', {
            scriptId: secondCheck.scriptId,
            expectedHash: secondCheck.hash,
            patches: [{ oldText: '.thickness(30)', newText: '.thickness(36)' }],
          }),
          callTool('check_design', { source: 'd => { d.part("Plate").thickness(36); }' }),
          callTool('finalize_design', {}),
          { role: 'assistant', text: 'Proposal: updated applied plate to 36 mm thick.' },
        ]
      )
    );
    expect(turn3.status).toBe('proposal');
    expect(turn3.proposal?.document.parts[0]?.thickness).toBe(36);
    const turn3Tools = turn3.messages.slice(turn2.messages.length + 1).filter(message => message.role === 'tool');
    expect(turn3Tools[0]!.text).toContain('No script has been checked');
    expect(turn3Tools[1]!.text).toContain('Unknown scriptId');
    expect(turn3Tools[1]!.isError).toBe(true);
    expect(JSON.parse(turn3Tools[2]!.text).ok).toBe(true);
  } finally {
    clearScriptSession(base.id);
    endCadSession(base.id);
  }
}, 60_000);
