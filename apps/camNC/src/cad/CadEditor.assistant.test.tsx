import { createPlateDocument, setPartPattern, type CadDocument } from '@wbcnc/cad';
import { endCadSession } from '@wbcnc/cad-editor/session';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { afterEach, expect, it, vi } from 'vitest';
import { CadEditor } from './CadEditor';
import { defaultProvider, rememberAssistantCredentials } from './assistant/keyStore';
import { requestAssistant, type AssistantMessage } from './assistant/provider';
import { readConversation } from './assistant/conversationStore';
import { checkScriptInBrowser } from './assistant/scriptCheck';
import { studioCommand } from './studioToolbarTesting';

const finalizeHook = vi.hoisted(() => ({ wait: undefined as (() => Promise<void>) | undefined }));
vi.mock('./assistant/provider', { spy: true });
vi.mock('./assistant/scriptCheck', { spy: true });
vi.mock('./assistant/finalizeCandidate', async importOriginal => {
  const actual = await importOriginal<typeof import('./assistant/finalizeCandidate')>();
  return {
    ...actual,
    finalizeBrowserCandidate: vi.fn(async (...args: Parameters<typeof actual.finalizeBrowserCandidate>) => {
      if (finalizeHook.wait) await finalizeHook.wait();
      return actual.finalizeBrowserCandidate(...args);
    }),
  };
});
vi.mock('./WorkspaceView', () => ({
  default: ({ document }: { document: CadDocument }) => (
    <div data-testid="workspace-3d" tabIndex={0}>
      {document.name}
    </div>
  ),
}));
const ids: string[] = [];
afterEach(() => {
  finalizeHook.wait = undefined;
  cleanup();
  ids.splice(0).forEach(endCadSession);
  rememberAssistantCredentials(null);
  vi.restoreAllMocks();
});

async function studio(source = createPlateDocument()) {
  ids.push(source.id);
  const change = vi.fn<(document: CadDocument) => void>();
  render(
    <div style={{ height: 700, width: 1100, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={change} onFinish={async () => {}} onCancel={() => {}} />
    </div>
  );
  await waitFor(() => expect(document.querySelector('.cad-editor')?.getAttribute('aria-busy')).toBe('false'), { timeout: 20_000 });
  return { source, latest: () => change.mock.calls.at(-1)?.[0] ?? source };
}

function recorded() {
  const replies: AssistantMessage[] = [
    { role: 'assistant', text: '', calls: [{ id: 'guide-1', name: 'cad_script_guide', arguments: {} }] },
    {
      role: 'assistant',
      text: '',
      calls: [{ id: 'check-1', name: 'check_design', arguments: { source: 'd => { d.part("Plate").thickness(24); }' } }],
    },
    { role: 'assistant', text: '', calls: [{ id: 'finalize-1', name: 'finalize_design', arguments: {} }] },
    { role: 'assistant', text: 'Proposal: the plate is 24 mm thick, with its original outline and IDs.' },
  ];
  vi.mocked(requestAssistant).mockImplementation(async () => replies.shift()!);
  rememberAssistantCredentials({ config: { ...defaultProvider, model: 'recorded' }, key: 'recorded-key' });
}

it('sends the selected physical copy as context rather than only its family name', async () => {
  recorded();
  const start = createPlateDocument();
  start.parts[0].name = 'Shelf';
  const source = setPartPattern(start, start.parts[0].id, { axis: 'z', count: 3, spacing: 100 });
  const copyId = source.parts[0].copies![0].id;
  vi.mocked(requestAssistant).mockImplementation(async request => {
    expect(request.system).toContain(`"copyId":"${copyId}"`);
    expect(request.system).toContain('"name":"Shelf 2"');
    return { role: 'assistant', text: 'Question: what diameter should the hole have?' };
  });
  await studio(source);
  const parts = screen.getByRole('list', { name: 'Parts' });
  await userEvent.click(within(parts).getByRole('button', { name: /^Shelf 2/ }));
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  const dock = await screen.findByRole('complementary', { name: 'Design assistant' }, { timeout: 20_000 });
  await userEvent.type(within(dock).getByRole('textbox', { name: 'Message' }), 'Cut a hole in this shelf.');
  await userEvent.click(within(dock).getByRole('button', { name: 'Send' }));
  await within(dock).findByText('Question: what diameter should the hole have?', {}, { timeout: 20_000 });
  expect(requestAssistant).toHaveBeenCalledTimes(1);
}, 30_000);

it('checks a recorded model proposal, previews it, applies it once and undoes through the studio', async () => {
  recorded();
  const { source, latest } = await studio();
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  const dock = await screen.findByRole('complementary', { name: 'Design assistant' }, { timeout: 20_000 });
  await userEvent.type(within(dock).getByRole('textbox', { name: 'Message' }), 'Make the plate 24 mm thick.');
  await userEvent.click(within(dock).getByRole('button', { name: 'Send' }));
  const preview = await within(dock).findByRole('button', { name: 'Review proposal' }, { timeout: 45_000 });
  expect(readConversation(source.id).some(message => message.role === 'tool' && message.text.includes('"stage":"complete"'))).toBe(true);
  expect(latest().parts[0]!.thickness).toBe(18);
  await userEvent.click(preview);
  const review = await screen.findByRole('dialog', { name: 'Review design change' });
  expect(within(review).getByText(/Extrude · Plate/)).toBeDefined();
  await userEvent.click(within(review).getByRole('button', { name: 'Apply as one undo step' }));
  await waitFor(() => expect(latest().parts[0]!.thickness).toBe(24));
  expect(readConversation(source.id).some(message => message.proposalOutcome === 'applied')).toBe(true);
  expect(within(dock).queryByRole('button', { name: 'Review proposal' })).toBeNull();
  expect(latest().parts[0]!.id).toBe(source.parts[0]!.id);
  await userEvent.click(within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' })).getByRole('button', { name: /Undo/ }));
  await waitFor(() => expect(latest().parts[0]!.thickness).toBe(18));
  expect(readConversation(source.id).some(message => message.event && message.text.includes('was undone'))).toBe(true);
}, 60_000);

it('stops further model calls when the user edits while the provider works', async () => {
  recorded();
  let release: ((message: AssistantMessage) => void) | undefined;
  let requestSignal: AbortSignal | undefined;
  vi.mocked(requestAssistant).mockImplementationOnce(request => {
    requestSignal = request.signal;
    return new Promise(resolve => {
      release = resolve;
    });
  });
  const { latest } = await studio();
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  const dock = await screen.findByRole('complementary', { name: 'Design assistant' }, { timeout: 20_000 });
  await userEvent.type(within(dock).getByRole('textbox', { name: 'Message' }), 'Make the plate 24 mm thick.');
  await userEvent.click(within(dock).getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(release).toBeDefined());
  await userEvent.dblClick(within(screen.getByRole('region', { name: 'Features' })).getByRole('button', { name: /Extrude · Plate/ }));
  const extrude = await screen.findByRole('dialog', { name: 'Extrude · Plate' });
  const thickness = within(extrude).getByRole('textbox', { name: /Thickness/ });
  await userEvent.clear(thickness);
  await userEvent.type(thickness, '30');
  await userEvent.click(within(extrude).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[0]!.thickness).toBe(30));
  expect(requestSignal?.aborted).toBe(true);
  release!({ role: 'assistant', text: '', calls: [{ id: 'read-1', name: 'cad_script_guide', arguments: {} }] });
  await waitFor(() => expect(within(dock).getByRole('status').textContent).toContain('The design changed'));
  expect(within(dock).queryByRole('button', { name: 'Review proposal' })).toBeNull();
  expect(requestAssistant).toHaveBeenCalledTimes(1);
  expect(latest().parts[0]!.thickness).toBe(30);
}, 60_000);

it('resumes the same conversation after a hand edit cancels an in-flight script check', async () => {
  recorded();
  let release: (() => void) | undefined;
  vi.mocked(checkScriptInBrowser).mockImplementationOnce(async base => {
    await new Promise<void>(resolve => {
      release = resolve;
    });
    return {
      ok: false,
      document: base,
      parts: [],
      scriptError: 'Stopped.',
      report: { ok: false, status: 'invalid', errors: [], warnings: [], parts: [] },
    };
  });
  vi.mocked(requestAssistant)
    .mockImplementationOnce(async () => ({
      role: 'assistant',
      text: '',
      calls: [{ id: 'pending-check', name: 'check_design', arguments: { source: 'd => {}' } }],
    }))
    .mockResolvedValue({ role: 'assistant', text: 'Question: What should change next?' });
  const { source, latest } = await studio();
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  const dock = await screen.findByRole('complementary', { name: 'Design assistant' });
  await userEvent.type(within(dock).getByRole('textbox', { name: 'Message' }), 'Make it thicker.');
  await userEvent.click(within(dock).getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(release).toBeDefined());
  await userEvent.dblClick(within(screen.getByRole('region', { name: 'Features' })).getByRole('button', { name: /Extrude · Plate/ }));
  const extrude = await screen.findByRole('dialog', { name: 'Extrude · Plate' });
  const thickness = within(extrude).getByRole('textbox', { name: /Thickness/ });
  await userEvent.clear(thickness);
  await userEvent.type(thickness, '30');
  await userEvent.click(within(extrude).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[0]!.thickness).toBe(30));
  release!();
  await waitFor(() => expect(within(dock).getByRole('status').textContent).toContain('The design changed'));
  const history = readConversation(source.id);
  const callIndex = history.findIndex(message => message.calls?.some(call => call.id === 'pending-check'));
  expect(history[callIndex + 1]).toMatchObject({ role: 'tool', callId: 'pending-check' });
  await userEvent.type(within(dock).getByRole('textbox', { name: 'Message' }), 'Continue from this design.');
  await userEvent.click(within(dock).getByRole('button', { name: 'Send' }));
  await within(dock).findByText('Question: What should change next?');
  expect(requestAssistant).toHaveBeenCalledTimes(2);
  expect(within(dock).queryByRole('alert')).toBeNull();
}, 30_000);

it('keeps an assistant proposal pending until a feature preview is cancelled', async () => {
  recorded();
  const { latest } = await studio();
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  const dock = await screen.findByRole('complementary', { name: 'Design assistant' }, { timeout: 20_000 });
  await userEvent.type(within(dock).getByRole('textbox', { name: 'Message' }), 'Make the plate 24 mm thick.');
  await userEvent.click(within(dock).getByRole('button', { name: 'Send' }));
  const preview = await within(dock).findByRole('button', { name: 'Review proposal' }, { timeout: 45_000 });
  const toolbar = screen.getByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/^Variable$/));
  const feature = await screen.findByRole('dialog', { name: /^#\? = / });
  expect(preview).toHaveProperty('disabled', true);
  expect(screen.getByRole('button', { name: 'Assistant' })).toHaveProperty('disabled', true);
  expect(toolbar.querySelector<HTMLInputElement>('input[type="file"]')!.disabled).toBe(true);
  expect(latest().parts[0]!.thickness).toBe(18);
  await userEvent.click(within(feature).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(preview).toHaveProperty('disabled', false));
  await userEvent.click(preview);
  const review = await screen.findByRole('dialog', { name: 'Review design change' });
  await userEvent.click(within(review).getByRole('button', { name: 'Apply as one undo step' }));
  await waitFor(() => expect(latest().parts[0]!.thickness).toBe(24));
}, 60_000);

it('wires real provider SSE streaming, loop auto-finalize + stepStool/seatingGate, and progressive 3D ProposalReview', async () => {
  const sseEvent = (data: unknown, event?: string) =>
    `${event ? `event: ${event}\r\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\r\n\r\n`;
  const sseStream = (chunks: string[], holdFinal?: Promise<void>) => {
    const encoder = new TextEncoder();
    return new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let i = 0; i < chunks.length; i++) {
            if (holdFinal && i === chunks.length - 1) await holdFinal;
            controller.enqueue(encoder.encode(chunks[i]!));
          }
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } }
    );
  };

  let releaseFinalize: (() => void) | undefined;
  let releaseSecondStream: (() => void) | undefined;
  const finalizePaused = new Promise<void>(resolve => {
    finalizeHook.wait = () =>
      new Promise<void>(done => {
        releaseFinalize = done;
        resolve();
      });
  });
  const secondStreamHold = new Promise<void>(resolve => {
    releaseSecondStream = resolve;
  });

  const stepStoolSource =
    'import { stepStool } from "@wbcnc/cad-script";\nexport default stepStool({ width: "350mm", depth: "240mm", height: "220mm", board: "18mm", at: [250, 0, 0] });';
  const requestBodies: Record<string, unknown>[] = [];
  const realFetch = globalThis.fetch.bind(globalThis);
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith('https://api.anthropic.com/')) return realFetch(input, init);
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    requestBodies.push(body);
    if (requestBodies.length === 1) {
      return Promise.resolve(
        sseStream([
          sseEvent({ type: 'message_start', message: { usage: { input_tokens: 40 } } }, 'message_start'),
          sseEvent(
            {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'tool_use', id: 'check-stool', name: 'check_design', input: {} },
            },
            'content_block_start'
          ),
          sseEvent(
            {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'input_json_delta', partial_json: JSON.stringify({ source: stepStoolSource }) },
            },
            'content_block_delta'
          ),
          sseEvent({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
          sseEvent({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } }, 'message_delta'),
          sseEvent({ type: 'message_stop' }, 'message_stop'),
        ])
      );
    }
    return Promise.resolve(
      sseStream(
        [
          sseEvent({ type: 'message_start', message: { usage: { input_tokens: 60 } } }, 'message_start'),
          sseEvent({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start'),
          sseEvent(
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Proposal: 350x240x220 mm ' } },
            'content_block_delta'
          ),
          sseEvent(
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'step stool ready.' } },
            'content_block_delta'
          ),
          sseEvent({ type: 'content_block_stop', index: 0 }, 'content_block_stop'),
          sseEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 15 } }, 'message_delta'),
          sseEvent({ type: 'message_stop' }, 'message_stop'),
        ],
        secondStreamHold
      )
    );
  });

  rememberAssistantCredentials({
    config: { ...defaultProvider, model: 'claude-sonnet-5-5', images: false },
    key: 'recorded-key',
  });
  const { source, latest } = await studio();
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  const dock = await screen.findByRole('complementary', { name: 'Design assistant' }, { timeout: 20_000 });
  await userEvent.type(
    within(dock).getByRole('textbox', { name: 'Message' }),
    'Make a small kids step stool, 18mm plywood, 35cm wide, 22cm tall.'
  );
  await userEvent.click(within(dock).getByRole('button', { name: 'Send' }));

  // Geometry check passes stepStool + seatingGate and emits draft proposal before finalize completes.
  await finalizePaused;
  const draftDialog = await screen.findByRole('dialog', { name: 'Review design change' }, { timeout: 30_000 });
  expect(within(draftDialog).getByText('Checking toolpaths…')).toBeTruthy();
  const apply = within(draftDialog).getByRole('button', { name: 'Apply as one undo step' });
  expect(apply).toBeDisabled();
  expect(apply).toHaveAttribute('title', 'Checking toolpaths…');

  // Let real finalizeBrowserCandidate finish; auto-finalize skips any finalize_design call and starts Turn 2 SSE stream.
  releaseFinalize!();
  const streaming = await waitFor(
    () => {
      const node = dock.querySelector('.cad-assistant-messages article[data-streaming="true"]');
      expect(node).not.toBeNull();
      expect(node!.textContent).toContain('Proposal: 350x240x220 mm');
      return node!;
    },
    { timeout: 30_000 }
  );
  expect(streaming.textContent).toContain('Proposal: 350x240x220 mm');

  releaseSecondStream!();
  await within(dock).findByText('Proposal: 350x240x220 mm step stool ready.', {}, { timeout: 20_000 });
  await waitFor(() => expect(dock.querySelector('.cad-assistant-messages article[data-streaming="true"]')).toBeNull());

  // Same ProposalReview dialog transitions in place to finalized with Apply enabled.
  expect(screen.getByRole('dialog', { name: 'Review design change' })).toBe(draftDialog);
  await waitFor(() => expect(within(draftDialog).queryByText('Checking toolpaths…')).toBeNull());
  await waitFor(() => expect(apply).toBeEnabled());

  expect(requestBodies).toHaveLength(2);
  expect(requestBodies[0]).toMatchObject({ stream: true, output_config: { effort: 'medium' } });
  expect(requestBodies[1]).toMatchObject({ stream: true, output_config: { effort: 'high' } });
  const toolMessages = readConversation(source.id).filter(m => m.role === 'tool');
  expect(toolMessages).toHaveLength(1);
  expect(toolMessages[0]!.text).toContain('"stage":"complete"');

  await userEvent.click(apply);
  await waitFor(() => expect(latest().parts).toHaveLength(9));
}, 90_000);
