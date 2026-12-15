import { createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { expect, it, vi } from 'vitest';
import { defaultProvider } from '@/lib/ai/keyStore';
import type { AssistantMessage } from '@/lib/ai/provider';
import { runLiveTask } from './liveRun';

vi.mock('../scriptCheck', () => ({
  checkScriptInBrowser: vi.fn(async (document: CadDocument, source: string) => ({
    ok: true,
    document: { ...structuredClone(document), name: source.includes('v2') ? 'Plate v2' : 'Plate v1' },
    report: { ok: true, status: 'solved', errors: [], warnings: [], parts: [] },
    parts: [],
  })),
}));

vi.mock('@wbcnc/cad-script', async importOriginal => ({
  ...(await importOriginal<typeof import('@wbcnc/cad-script')>()),
  inspectCadDocument: vi.fn(async (document: CadDocument) => ({
    document,
    report: { ok: true, status: 'solved', errors: [], warnings: [], parts: [] },
    parts: [],
  })),
  compactCadReport: vi.fn(() => ({ errors: [], warnings: [], parts: [] })),
}));

it('persists scriptId and read_design across auto-reply turns in runLiveTask', async () => {
  const start = createPlateDocument();
  let checkedMeta: { scriptId: string; hash: string } | undefined;
  let readInSecondTurn: string | undefined;
  let step = 0;
  const callTool = (name: string, args: Record<string, unknown>): AssistantMessage => ({
    role: 'assistant',
    text: '',
    calls: [{ id: crypto.randomUUID(), name, arguments: args }],
  });

  const run = await runLiveTask(
    {
      id: 'live-script-persistence',
      request: 'Make a bed.',
      start: null,
      source: 'whole-piece-requirement',
      outcomes: [],
      review: [],
    },
    start,
    {
      config: { ...defaultProvider, model: 'recorded' },
      key: 'recorded-key',
      examples: {},
      signal: new AbortController().signal,
      replies: 1,
      request: async request => {
        step++;
        if (step === 1) return callTool('check_design', { source: 'd => { /* v1 */ }' });
        if (step === 2) {
          checkedMeta = JSON.parse(request.messages.findLast(message => message.role === 'tool')!.text);
          return { role: 'assistant', text: 'Question: Should I raise the headboard?' };
        }
        if (step === 3) return callTool('read_design', {});
        if (step === 4) {
          readInSecondTurn = request.messages.findLast(message => message.role === 'tool')!.text;
          return callTool('check_design', {
            scriptId: checkedMeta!.scriptId,
            expectedHash: checkedMeta!.hash,
            patches: [{ oldText: 'v1', newText: 'v2' }],
          });
        }
        return { role: 'assistant', text: 'Proposal: raised headboard.' };
      },
    }
  );

  expect(run.questions).toBe(1);
  expect(run.results).toHaveLength(2);
  expect(run.results[1]!.status).toBe('proposal');
  expect(readInSecondTurn).toBe('d => { /* v1 */ }');
  expect(run.results[1]!.proposal?.document.name).toBe('Plate v2');
});
