import { createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { page, userEvent } from '@vitest/browser/context';
import '../../style.css';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AssistantDock } from './Dock';
import { defaultProvider, rememberAssistantCredentials } from './keyStore';
import { runDesignAssistant } from './loop';
import { readConversation, recordAssistantEvent, writeConversation } from './conversationStore';
import { createAssistantUsage } from './runBudget';
import { proposalCheckWarnings } from './proposalWarnings';
import { cadProposal } from '@wbcnc/cad-editor/proposal';

// TODO(integrate): remove cast once loop-opt branch merges
type ExtendedRunOptions = Parameters<typeof runDesignAssistant>[0] & {
  onDraftProposal?: (proposal: ReturnType<typeof cadProposal>) => void;
  onStreamText?: (text: string) => void;
};

vi.mock('@wbcnc/cad-script', async importOriginal => ({
  ...(await importOriginal<typeof import('@wbcnc/cad-script')>()),
  inspectCadDocument: vi.fn(async (document: CadDocument) => ({ document, report: {}, parts: [] })),
  compactCadReport: vi.fn(() => ({})),
  renderCadViews: vi.fn(() => []),
}));
vi.mock('./loop', async importOriginal => ({
  ...(await importOriginal<typeof import('./loop')>()),
  runDesignAssistant: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(runDesignAssistant).mockReset();
  rememberAssistantCredentials({ config: { ...defaultProvider, model: 'recorded', images: true }, key: 'recorded-key' });
  vi.mocked(runDesignAssistant).mockResolvedValue({ status: 'question', messages: [], checks: 0, usage: createAssistantUsage() });
});
afterEach(() => {
  cleanup();
  rememberAssistantCredentials(null);
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

function dock() {
  const onProposal = vi.fn();
  const view = render(
    <AssistantDock
      proposal={null}
      onCheckedProposal={() => {}}
      onDiscardProposal={() => {}}
      document={createPlateDocument()}
      onProposal={onProposal}
      onClose={() => {}}
    />
  );
  return { ...view, onProposal };
}

it('prepares an editable starter without sending it or changing the design', async () => {
  const { onProposal } = dock();
  await userEvent.click(screen.getByRole('button', { name: /Build a cupboard/ }));
  const composer = screen.getByRole('textbox', { name: 'Message' });
  expect(composer).toHaveProperty('value', 'Help me design a cupboard. Ask me about dimensions, shelves and joinery before building.');
  expect(document.activeElement).toBe(composer);
  expect(runDesignAssistant).not.toHaveBeenCalled();
  expect(onProposal).not.toHaveBeenCalled();
});

it('sends the exact suggested reply and removes answered choices during the next turn', async () => {
  vi.mocked(runDesignAssistant).mockImplementationOnce(async options => {
    options.onMessage?.({
      role: 'assistant',
      text: 'Let us choose the material thickness first.',
      calls: [{ id: 'ask-1', name: 'ask_user', arguments: { question: 'Which thickness?', choices: ['18 mm', '24 mm'] } }],
    });
    options.onMessage?.({ role: 'tool', callId: 'ask-1', text: 'Waiting for the user to choose or type a reply.' });
    return { status: 'question', messages: [], checks: 0, usage: createAssistantUsage() };
  });
  let finish: (() => void) | undefined;
  vi.mocked(runDesignAssistant).mockImplementationOnce(
    options =>
      new Promise(resolve => {
        finish = () => {
          options.onMessage?.({ role: 'assistant', text: 'Question: how wide should it be?' });
          resolve({ status: 'question', messages: [], checks: 0, usage: createAssistantUsage() });
        };
      })
  );
  const { onProposal } = dock();
  await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'Help me choose a thickness.');
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  const reply = await screen.findByRole('button', { name: '24 mm' });
  expect(screen.getAllByText('Which thickness?')).toHaveLength(1);
  expect(within(screen.getByRole('group', { name: 'Suggested replies' })).getByText('Which thickness?')).toBeDefined();
  await waitFor(() => expect(reply).toHaveProperty('disabled', false));
  await userEvent.click(reply);
  await waitFor(() => expect(runDesignAssistant).toHaveBeenCalledTimes(2));
  expect(vi.mocked(runDesignAssistant).mock.calls[1][0].messages.at(-1)).toEqual({ role: 'user', text: '24 mm' });
  expect(screen.queryByRole('group', { name: 'Suggested replies' })).toBeNull();
  finish!();
  await screen.findByText('Question: how wide should it be?');
  expect(screen.queryByRole('group', { name: 'Suggested replies' })).toBeNull();
  expect(onProposal).not.toHaveBeenCalled();
});

it('opens the hidden image picker from the attachment action', async () => {
  dock();
  const picker = screen.getByLabelText<HTMLInputElement>('Reference image');
  const click = vi.spyOn(picker, 'click').mockImplementation(() => {});
  await userEvent.click(screen.getByRole('button', { name: 'Add reference image' }));
  expect(click).toHaveBeenCalledOnce();
  expect(picker.hidden).toBe(true);
  click.mockRestore();
});

it('disables attachments when the selected model has no image support', () => {
  rememberAssistantCredentials({ config: { ...defaultProvider, model: 'text-only', images: false }, key: 'recorded-key' });
  dock();
  expect(screen.getByRole('button', { name: 'Add reference image' })).toHaveProperty('disabled', true);
  expect(screen.getByLabelText('Reference image')).toHaveProperty('disabled', true);
  expect(screen.getByText('Enable image support in Connection to attach a reference.')).toBeDefined();
});

it('keeps the fresh greeting at the top and the composer visible beside expanded activity on mobile', async () => {
  const original = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1100, 850);
  vi.mocked(runDesignAssistant).mockImplementationOnce(async options => {
    options.onMessage?.({ role: 'assistant', text: '', calls: [{ id: 'guide-layout', name: 'cad_script_guide', arguments: {} }] });
    options.onMessage?.({
      role: 'tool',
      callId: 'guide-layout',
      text: 'Woodworking design guide loaded. Keep existing parts and preview all changes.',
    });
    options.onMessage?.({
      role: 'assistant',
      text: '',
      calls: [
        {
          id: 'question-layout',
          name: 'ask_user',
          arguments: {
            question: 'How should we build the cupboard?',
            choices: ['Plywood with dados', 'Solid wood with dowels', 'Help me choose'],
          },
        },
      ],
    });
    options.onMessage?.({ role: 'tool', callId: 'question-layout', text: 'Waiting for your reply.' });
    return { status: 'question', messages: [], checks: 0, usage: createAssistantUsage() };
  });
  try {
    render(
      <div
        className="cad-editor"
        style={{
          position: 'relative',
          width: 'min(1000px, 100vw)',
          height: 'calc(100vh - 24px)',
          background: '#e9edeb',
          containerType: 'inline-size',
          containerName: 'cad-editor',
        }}>
        <AssistantDock
          proposal={null}
          onCheckedProposal={() => {}}
          onDiscardProposal={() => {}}
          document={createPlateDocument()}
          onProposal={() => {}}
          onClose={() => {}}
        />
      </div>
    );
    const conversation = screen.getByRole('log', { name: 'Conversation' });
    const panel = screen.getByRole('complementary', { name: 'Design assistant' });
    const greeting = screen.getByRole('heading', { name: 'What shall we make?' });
    expect(conversation.scrollTop).toBe(0);
    expect(greeting.getBoundingClientRect().top).toBeGreaterThanOrEqual(conversation.getBoundingClientRect().top);
    await userEvent.click(screen.getByRole('button', { name: /Build a cupboard/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Plywood with dados' })).toHaveProperty('disabled', false));
    // Expand the turn's inline steps, the tallest state of the conversation.
    await userEvent.click(screen.getByText('1 step'));
    await page.viewport(390, 844);
    const send = screen.getByRole('button', { name: 'Send' }).getBoundingClientRect();
    const bounds = panel.getBoundingClientRect();
    expect(send.top).toBeGreaterThanOrEqual(bounds.top);
    expect(send.bottom).toBeLessThanOrEqual(bounds.bottom);
    expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
  } finally {
    await page.viewport(original.width, original.height);
  }
}, 30000);

it('keeps clarification replies usable while a checked proposal remains available', async () => {
  const source = createPlateDocument(),
    before = structuredClone(source),
    onProposal = vi.fn();
  vi.mocked(runDesignAssistant).mockImplementationOnce(async options => {
    options.onMessage?.({
      role: 'assistant',
      text: 'Choose a new thickness first.',
      calls: [{ id: 'pending-question', name: 'ask_user', arguments: { question: 'Which thickness?', choices: ['18 mm', '24 mm'] } }],
    });
    options.onMessage?.({ role: 'tool', callId: 'pending-question', text: 'Waiting for the user to choose or type a reply.' });
    return { status: 'question', messages: [], checks: 0, usage: createAssistantUsage() };
  });
  render(
    <AssistantDock
      document={source}
      proposal={{ base: source, document: { ...source, name: 'Checked candidate' } }}
      onCheckedProposal={() => {}}
      onDiscardProposal={() => {}}
      onProposal={onProposal}
      onClose={() => {}}
    />
  );
  await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'Can we use a different thickness?');
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  const reply = await screen.findByRole('button', { name: '24 mm' });
  expect(screen.getByRole('status')).toHaveTextContent('Waiting for your reply.');
  expect(screen.getByRole('button', { name: 'Review proposal' })).toBeDefined();
  await userEvent.click(reply);
  await waitFor(() => expect(runDesignAssistant).toHaveBeenCalledTimes(2));
  expect(vi.mocked(runDesignAssistant).mock.calls[1]![0].messages.at(-1)).toEqual({ role: 'user', text: '24 mm' });
  expect(onProposal).not.toHaveBeenCalled();
  expect(source).toEqual(before);
});

it('confirms typed answers as the brief, sends them in words and lets a chip be removed', async () => {
  vi.mocked(runDesignAssistant).mockImplementationOnce(async options => {
    options.onMessage?.({
      role: 'assistant',
      text: '',
      calls: [
        {
          id: 'size',
          name: 'ask_user',
          arguments: {
            question: 'What size should the tray be?',
            choices: ['Use your proposal', 'Help me choose'],
            fields: [
              { name: 'width', label: 'Width', unit: 'mm', value: 280 },
              { name: 'minimumWall', label: 'Wall', unit: 'mm', value: 18 },
            ],
          },
        },
      ],
    });
    options.onMessage?.({ role: 'tool', callId: 'size', text: 'Question shown to the user.' });
    return { status: 'question', messages: [], checks: 0, usage: createAssistantUsage() };
  });
  const document = createPlateDocument();
  render(
    <AssistantDock
      proposal={null}
      onCheckedProposal={() => {}}
      onDiscardProposal={() => {}}
      document={document}
      onProposal={() => {}}
      onClose={() => {}}
    />
  );
  await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'A tray please.');
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  const wall = await screen.findByRole('spinbutton', { name: /^Wall/ });
  await userEvent.clear(wall);
  await userEvent.type(wall, '20');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Use these values' })).toHaveProperty('disabled', false));
  await userEvent.click(screen.getByRole('button', { name: 'Use these values' }));
  await waitFor(() => expect(runDesignAssistant).toHaveBeenCalledTimes(2));
  const second = vi.mocked(runDesignAssistant).mock.calls[1][0];
  expect(second.messages.at(-1)).toEqual({ role: 'user', text: 'Width: 280 mm, Wall: 20 mm' });
  expect(second.requirements).toEqual({ width: 280, minimumWall: 20 });
  const brief = screen.getByRole('region', { name: 'Brief' });
  expect(within(brief).getByText('Wall ≥ 20 mm')).toBeDefined();
  await userEvent.click(within(brief).getByRole('button', { name: 'Remove Wall ≥ 20 mm' }));
  await waitFor(() => expect(within(screen.getByRole('region', { name: 'Brief' })).queryByText('Wall ≥ 20 mm')).toBeNull());
  expect(screen.getByText('Width 280 mm')).toBeDefined();
});

it('keeps a key typed in settings but not yet saved across a section switch and closing the dialog', async () => {
  dock();
  await userEvent.click(screen.getByRole('button', { name: 'Assistant settings' }));
  const key = screen.getByLabelText('API key');
  await userEvent.clear(key);
  await userEvent.type(key, 'sk-ant-unsaved');
  await userEvent.click(screen.getByRole('button', { name: 'Brief' }));
  await userEvent.click(screen.getByRole('button', { name: 'Connection' }));
  expect(screen.getByLabelText('API key')).toHaveProperty('value', 'sk-ant-unsaved');
  await userEvent.click(screen.getByRole('button', { name: 'Close settings' }));
  await userEvent.click(screen.getByRole('button', { name: 'Assistant settings' }));
  expect(screen.getByLabelText('API key')).toHaveProperty('value', 'sk-ant-unsaved');
});

it('says a proposal was undone, and adds no generic design-changed notice for applying, undoing or redoing it', async () => {
  const base = createPlateDocument();
  const candidate = { ...base, name: 'With cupboard', revision: base.revision + 1 };
  const proposal = { base, document: candidate };
  const props = { onCheckedProposal: () => {}, onDiscardProposal: () => {}, onProposal: () => {}, onClose: () => {} };
  writeConversation(base.id, [{ role: 'user', text: 'Make a cupboard.' }]);
  const view = render(<AssistantDock {...props} proposal={proposal} document={base} />);
  // What StudioProposals does on Apply: the editor takes the candidate and the outcome is recorded.
  recordAssistantEvent(base.id, 'The user applied the checked proposal as one undo step.', 'applied');
  view.rerender(<AssistantDock {...props} proposal={null} document={candidate} />);
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Proposal applied.'));
  view.rerender(<AssistantDock {...props} proposal={null} document={{ ...base, revision: base.revision + 2 }} />);
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Proposal undone. The design is back as it was.'));
  view.rerender(<AssistantDock {...props} proposal={null} document={{ ...candidate, revision: base.revision + 3 }} />);
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Proposal applied.'));
  expect(readConversation(base.id).filter(message => message.text.includes('The open design changed'))).toHaveLength(0);
  // A hand edit afterwards is a real design change.
  view.rerender(<AssistantDock {...props} proposal={null} document={{ ...candidate, name: 'Hand edit', revision: base.revision + 4 }} />);
  await waitFor(() => expect(readConversation(base.id).some(message => message.text.includes('The open design changed'))).toBe(true));
  writeConversation(base.id, []);
});

it("hands the proposal to the review with its final check's warnings", async () => {
  const source = createPlateDocument();
  const proposal = cadProposal(source, { ...source, name: 'Checked candidate' });
  vi.mocked(runDesignAssistant).mockResolvedValueOnce({
    status: 'proposal',
    messages: [],
    checks: 1,
    usage: createAssistantUsage(),
    proposal,
    report: { warnings: [{ code: 'toolpath-missing', message: 'No tool can cut the 3 mm slot.', part: 'p1' }] } as never,
  });
  const onCheckedProposal = vi.fn();
  render(
    <AssistantDock
      proposal={null}
      onCheckedProposal={onCheckedProposal}
      onDiscardProposal={() => {}}
      document={source}
      onProposal={() => {}}
      onClose={() => {}}
    />
  );
  await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'Add a slot.');
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(onCheckedProposal).toHaveBeenCalledWith(proposal));
  expect(proposalCheckWarnings(proposal)).toEqual(['No tool can cut the 3 mm slot.']);
});

it('reuses the script session across refinement turns and clears it on document change or new conversation', async () => {
  const source = createPlateDocument();
  const props = { proposal: null, onCheckedProposal: () => {}, onDiscardProposal: () => {}, onProposal: () => {}, onClose: () => {} };
  const view = render(<AssistantDock {...props} document={source} />);

  const sendMessage = async (message: string, expectedCalls: number) => {
    await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), message);
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(runDesignAssistant).toHaveBeenCalledTimes(expectedCalls));
  };

  // Turn 1 and Turn 2 on the unchanged document share the same script session.
  await sendMessage('Build a bed.', 1);
  const firstSession = vi.mocked(runDesignAssistant).mock.calls[0]![0].scripts;
  expect(firstSession).toBeDefined();
  await sendMessage('Make the headboard taller.', 2);
  expect(vi.mocked(runDesignAssistant).mock.calls[1]![0].scripts).toBe(firstSession);

  // Closing and reopening the dock while the document is unchanged keeps the same script session.
  view.unmount();
  const reopened = render(<AssistantDock {...props} document={source} />);
  await sendMessage('Add a footboard.', 3);
  expect(vi.mocked(runDesignAssistant).mock.calls[2]![0].scripts).toBe(firstSession);

  // Starting a new conversation clears the script session even though the document is unchanged.
  await userEvent.click(screen.getByRole('button', { name: 'New conversation' }));
  await sendMessage('Start fresh with a shelf.', 4);
  const afterNewConversation = vi.mocked(runDesignAssistant).mock.calls[3]![0].scripts;
  expect(afterNewConversation).toBeDefined();
  expect(afterNewConversation).not.toBe(firstSession);

  // Clearing the conversation while the dock is closed also starts a fresh script session on reopen.
  reopened.unmount();
  writeConversation(source.id, []);
  const reopenedFresh = render(<AssistantDock {...props} document={source} />);
  await sendMessage('Fresh after closed clear.', 5);
  const afterClosedClear = vi.mocked(runDesignAssistant).mock.calls[4]![0].scripts;
  expect(afterClosedClear).toBeDefined();
  expect(afterClosedClear).not.toBe(afterNewConversation);

  // Editing or applying a change to the document invalidates the script session.
  const edited = { ...structuredClone(source), name: 'Edited plate', revision: source.revision + 1 };
  reopenedFresh.rerender(<AssistantDock {...props} document={edited} />);
  await sendMessage('Adjust after edit.', 6);
  const afterEdit = vi.mocked(runDesignAssistant).mock.calls[5]![0].scripts;
  expect(afterEdit).toBeDefined();
  expect(afterEdit).not.toBe(afterClosedClear);
  expect(afterEdit!.matches(edited)).toBe(true);
  expect(afterEdit!.matches(source)).toBe(false);

  // Switching to a different document uses a separate script session.
  const other = createPlateDocument({ name: 'Other design' });
  reopenedFresh.rerender(<AssistantDock {...props} document={other} />);
  await sendMessage('Work on the other design.', 7);
  const otherSession = vi.mocked(runDesignAssistant).mock.calls[6]![0].scripts;
  expect(otherSession).toBeDefined();
  expect(otherSession).not.toBe(afterEdit);
  expect(otherSession!.matches(other)).toBe(true);
  writeConversation(source.id, []);
  writeConversation(other.id, []);
});

it('copies the whole conversation, with its scripts and results, for debugging in a coding agent', async () => {
  vi.mocked(runDesignAssistant).mockImplementationOnce(async options => {
    options.onMessage?.({
      role: 'assistant',
      text: 'Checking a plate.',
      calls: [{ id: 'check-1', name: 'check_design', arguments: { source: "d => d.variable('board', '18mm')" } }],
    });
    options.onMessage?.({ role: 'tool', callId: 'check-1', text: 'Check failed: no parts.' });
    options.onMessage?.({ role: 'assistant', text: 'Question: how wide should it be?' });
    return { status: 'question', messages: [], checks: 1, usage: createAssistantUsage() };
  });
  const writeText = vi.fn(async (_text: string) => {});
  vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(writeText);
  dock();
  const copy = screen.getByRole('button', { name: 'Copy history for debugging' });
  expect(copy).toHaveProperty('disabled', true);
  await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'Make a plate.');
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await screen.findByText('Question: how wide should it be?');
  await userEvent.click(copy);
  await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
  const history = writeText.mock.calls[0]![0];
  expect(history).toContain('### 1. User\n\nMake a plate.');
  expect(history).toContain("Tool call `check_design` (check-1)\n\n```js\nd => d.variable('board', '18mm')\n```");
  expect(history).toContain('Tool result (call check-1)');
  expect(history).toContain('Check failed: no parts.');
  expect(history).toContain('## Open design');
  await screen.findByText(/History copied/);
});

it('renders live streamed assistant text in the transcript and clears it when the run ends', async () => {
  let stream: ((text: string) => void) | undefined;
  let finish: (() => void) | undefined;
  vi.mocked(runDesignAssistant).mockImplementationOnce(
    options =>
      new Promise(resolve => {
        const extended = options as ExtendedRunOptions;
        stream = extended.onStreamText;
        finish = () => {
          options.onMessage?.({ role: 'assistant', text: 'Question: what height works best?' });
          resolve({ status: 'question', messages: [], checks: 0, usage: createAssistantUsage() });
        };
      })
  );
  dock();
  await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'Design a stool.');
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(stream).toBeDefined());
  stream!('Planning the stool proportions');
  const streaming = await waitFor(() => {
    const node = document.querySelector('.cad-assistant-messages article[data-streaming="true"]');
    expect(node).not.toBeNull();
    return node!;
  });
  expect(streaming.textContent).toContain('Planning the stool proportions');

  stream!('Planning the stool proportions and mortises…');
  await waitFor(() => expect(streaming.textContent).toContain('Planning the stool proportions and mortises…'));

  finish!();
  await screen.findByText('Question: what height works best?');
  await waitFor(() => expect(document.querySelector('.cad-assistant-messages article[data-streaming="true"]')).toBeNull());
});

it('clears a draft proposal without recording discard when the run finishes without a finalized proposal', async () => {
  const source = createPlateDocument();
  const draft = cadProposal(source, { ...source, name: 'Draft candidate' });
  const onDraftProposal = vi.fn();
  const onCheckedProposal = vi.fn();
  const onDiscardProposal = vi.fn();
  let finish: (() => void) | undefined;
  vi.mocked(runDesignAssistant).mockImplementationOnce(
    options =>
      new Promise(resolve => {
        const extended = options as ExtendedRunOptions;
        extended.onDraftProposal?.(draft);
        finish = () => {
          options.onMessage?.({ role: 'assistant', text: 'Question: which bit size should I check?' });
          resolve({ status: 'question', messages: [], checks: 1, usage: createAssistantUsage() });
        };
      })
  );
  render(
    <AssistantDock
      proposal={null}
      onCheckedProposal={onCheckedProposal}
      onDraftProposal={onDraftProposal}
      onDiscardProposal={onDiscardProposal}
      document={source}
      onProposal={() => {}}
      onClose={() => {}}
    />
  );
  await userEvent.type(screen.getByRole('textbox', { name: 'Message' }), 'Make it 24 mm.');
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(onDraftProposal).toHaveBeenCalledWith(draft));
  expect(onCheckedProposal).not.toHaveBeenCalled();

  finish!();
  await screen.findByText('Question: which bit size should I check?');
  await waitFor(() => expect(onDraftProposal).toHaveBeenLastCalledWith(null));
  expect(onDiscardProposal).not.toHaveBeenCalled();
  expect(readConversation(source.id).some(message => message.proposalOutcome === 'discarded')).toBe(false);
  writeConversation(source.id, []);
});
