import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { inspectCadDocument } from '@wbcnc/cad-script';
import { cadProposal, compareCadProposal, type CadProposal } from '@wbcnc/cad-editor/proposal';
import { cadSession, endCadSession } from '@wbcnc/cad-editor/session';
import { afterEach, expect, it, vi } from 'vitest';
import WorkspaceView from './WorkspaceView';
import { CadEditor } from './CadEditor';
import { runDesignAssistant } from './assistant/loop';
import { createAssistantUsage } from './assistant/runBudget';
import { defaultProvider, rememberAssistantCredentials } from './assistant/keyStore';
import { readConversation } from './assistant/conversationStore';

// TODO(integrate): remove cast once loop-opt branch merges
type ExtendedRunOptions = Parameters<typeof runDesignAssistant>[0] & {
  onDraftProposal?: (proposal: CadProposal) => void;
};

vi.mock('./assistant/loop', { spy: true });
vi.mock('./WorkspaceView', { spy: true });
const ids: string[] = [];
afterEach(() => {
  cleanup();
  ids.splice(0).forEach(endCadSession);
  rememberAssistantCredentials(null);
  vi.restoreAllMocks();
});
const review = () => screen.findByRole('dialog', { name: 'Review design change' });
const dock = () => screen.getByRole('complementary', { name: 'Design assistant' });
const retainedWarning = 'The target copy of Plate is not present. Restore its pattern count or choose another target.';
const ready = () => waitFor(() => expect(document.querySelector('.cad-editor')).toHaveAttribute('aria-busy', 'false'), { timeout: 20_000 });
async function checkedProposal(width = 1100) {
  const source = createPlateDocument();
  ids.push(source.id);
  let proposal: CadProposal | undefined;
  vi.mocked(runDesignAssistant).mockImplementation(async options => {
    const candidate = structuredClone(options.base);
    candidate.parts[0]!.thickness = 24;
    candidate.partCuts = [
      {
        id: 'pending-copy-cut',
        operation: 'subtract',
        tools: [candidate.parts[0]!.id],
        targets: [`${candidate.parts[0]!.id}:missing-copy`],
        clearance: 0,
      },
    ];
    const checked = await inspectCadDocument(candidate);
    expect(checked.report.ok).toBe(true);
    proposal = cadProposal(options.base, checked.document);
    expect(compareCadProposal(proposal).newWarnings).toEqual([retainedWarning]);
    return { status: 'proposal', proposal, messages: [], checks: 1, usage: createAssistantUsage() };
  });
  rememberAssistantCredentials({ config: { ...defaultProvider, model: 'recorded' }, key: 'recorded-key' });
  const changed = vi.fn<(document: CadDocument) => void>();
  render(
    <div style={{ height: 700, width, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={changed} onFinish={() => {}} onCancel={() => {}} />
    </div>
  );
  await screen.findByTestId('workspace-3d', {}, { timeout: 20_000 });
  await ready();
  await waitFor(() => expect(screen.queryByText(/^Checking sketch/)).toBeNull(), { timeout: 20_000 });
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  // The toolbar toggles before the lazy Dock chunk mounts; wait for its actual accessible panel.
  await screen.findByRole('complementary', { name: 'Design assistant' }, { timeout: 20_000 });
  await userEvent.type(within(dock()).getByRole('textbox', { name: 'Message' }), 'Make the plate 24 mm thick.');
  await userEvent.click(within(dock()).getByRole('button', { name: 'Send' }));
  // Publishing the checked candidate rerenders the portal's parent; wait for the review action itself.
  await screen.findByRole('button', { name: /(?:Preview|Review) proposal/ }, { timeout: 30_000 });
  return { source, session: cadSession(source), proposal: proposal!, latest: () => changed.mock.calls.at(-1)?.[0] ?? source };
}

it('retains the identical checked candidate and warnings after Escape, Close and closing the dock, then applies once with Undo', async () => {
  const { source, session, proposal, latest } = await checkedProposal();
  const before = structuredClone(latest()),
    history = session.past.length;
  const open = async () => {
    await userEvent.click(within(dock()).getByRole('button', { name: /(?:Preview|Review) proposal/ }));
    const dialog = await review();
    expect(within(dialog).getByText(retainedWarning)).toBeTruthy();
    await waitFor(() => expect(vi.mocked(WorkspaceView).mock.calls.at(-1)?.[0].document).toBe(proposal.document));
    return dialog;
  };
  await open();
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review design change' })).toBeNull());
  expect(readConversation(source.id).some(message => message.proposalOutcome)).toBe(false);
  await within(dock()).findByRole('button', { name: 'Review proposal' });
  let dialog = await open();
  await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  await userEvent.click(within(dock()).getByRole('button', { name: 'Close assistant' }));
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  await screen.findByRole('complementary', { name: 'Design assistant' });
  expect(latest()).toEqual(before);
  expect(session.past).toHaveLength(history);
  expect(runDesignAssistant).toHaveBeenCalledTimes(1);
  dialog = await open();
  await userEvent.click(within(dialog).getByRole('button', { name: 'Apply as one undo step' }));
  await waitFor(() => expect(latest().parts[0]!.thickness).toBe(24));
  expect(session.past).toHaveLength(history + 1);
  expect(latest().parts).toEqual(proposal.document.parts);
  expect(latest().partCuts).toEqual(proposal.document.partCuts);
  expect(latest().parts[0]!.id).toBe(source.parts[0]!.id);
  expect(readConversation(source.id).filter(message => message.proposalOutcome === 'applied')).toHaveLength(1);
  expect(within(dock()).queryByRole('button', { name: 'Review proposal' })).toBeNull();
  await userEvent.click(within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' })).getByRole('button', { name: /^Undo/ }));
  await waitFor(() => expect(latest().parts[0]!.thickness).toBe(18));
  expect(readConversation(source.id).some(message => message.event && message.text.includes('was undone'))).toBe(true);
}, 60_000);

it('discards only through the explicit dock action without applying or creating an Undo step', async () => {
  const { source, session, latest } = await checkedProposal();
  const before = structuredClone(latest()),
    history = session.past.length;
  await userEvent.click(within(dock()).getByRole('button', { name: 'Review proposal' }));
  const dialog = await review();
  await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  await userEvent.click(within(dock()).getByRole('button', { name: 'Discard proposal' }));
  expect(within(dock()).queryByRole('button', { name: 'Review proposal' })).toBeNull();
  expect(within(dock()).getByRole('status')).toHaveTextContent('Proposal discarded.');
  expect(readConversation(source.id).filter(message => message.proposalOutcome === 'discarded')).toHaveLength(1);
  expect(readConversation(source.id).some(message => message.proposalOutcome === 'applied')).toBe(false);
  expect(latest()).toEqual(before);
  expect(session.past).toHaveLength(history);
  expect(runDesignAssistant).toHaveBeenCalledTimes(1);
}, 60_000);

it('retains a stale candidate across real Sketch editing and Finish, and refuses Apply after reopening the assistant', async () => {
  const { source, session, proposal, latest } = await checkedProposal();
  await userEvent.click(within(dock()).getByRole('button', { name: 'Review proposal' }));
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review design change' })).toBeNull());
  await userEvent.dblClick(within(screen.getByRole('region', { name: 'Features' })).getByRole('button', { name: /^Sketch · Plate/ }));
  const canvas = await screen.findByTestId('cad-canvas');
  expect(screen.queryByRole('complementary', { name: 'Design assistant' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Assistant' })).toBeNull();
  const width = source.parts[0]!.sketch.constraints.find(constraint => constraint.label === 'Width')!;
  await userEvent.dblClick(canvas.querySelector(`[data-dimension="${width.id}"]`)!);
  const value = await screen.findByRole('textbox', { name: 'Width mm' });
  await userEvent.clear(value);
  await userEvent.type(value, '140{Enter}');
  await waitFor(() => expect(screen.queryByText(/^Checking sketch/)).toBeNull(), { timeout: 20_000 });
  await userEvent.click(screen.getByRole('button', { name: '✓ Finish sketch' }));
  await screen.findByRole('button', { name: 'Assistant' });
  await ready();
  expect(latest().parts[0]!.sketch.constraints.find(constraint => constraint.id === width.id)).toMatchObject({ value: 140 });
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  await screen.findByRole('complementary', { name: 'Design assistant' });
  const before = structuredClone(latest()),
    history = session.past.length;
  expect(within(dock()).getByText(/The design has changed/)).toBeTruthy();
  expect(within(dock()).getByRole('status')).toHaveTextContent('Proposal out of date.');
  expect(within(dock()).getByRole('status')).not.toHaveTextContent('Checked proposal ready');
  await userEvent.click(within(dock()).getByRole('button', { name: 'Review proposal' }));
  const dialog = await review();
  expect(within(dialog).getByRole('button', { name: 'Apply as one undo step' })).toBeDisabled();
  expect(within(dialog).getByText(/The design has changed/)).toBeTruthy();
  expect(within(dialog).getByText(retainedWarning)).toBeTruthy();
  await waitFor(() => expect(vi.mocked(WorkspaceView).mock.calls.at(-1)![0].document).toBe(proposal.document));
  expect(latest()).toEqual(before);
  expect(session.past).toHaveLength(history);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Discard proposal' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review design change' })).toBeNull());
  expect(within(dock()).queryByRole('button', { name: 'Review proposal' })).toBeNull();
  expect(readConversation(source.id).filter(message => message.proposalOutcome === 'discarded')).toHaveLength(1);
  expect(latest()).toEqual(before);
  expect(session.past).toHaveLength(history);
  expect(runDesignAssistant).toHaveBeenCalledTimes(1);
}, 60_000);

it('opens the 3D suggestion directly beside the dock, updates it in place without remounting or stealing focus, and closes it when discarded', async () => {
  // Verify side-by-side layout works down to medium desktop width (900 px) without covering the dock.
  const { proposal } = await checkedProposal(900);
  // The 3D proposal review opens automatically without requiring a separate click on Review proposal.
  const firstDialog = await review();
  expect(within(firstDialog).getByText(retainedWarning)).toBeTruthy();
  await waitFor(() => expect(vi.mocked(WorkspaceView).mock.calls.at(-1)?.[0].document).toBe(proposal.document));
  const reviewBox = firstDialog.getBoundingClientRect();
  const dockBox = dock().getBoundingClientRect();
  expect(reviewBox.right).toBeLessThanOrEqual(dockBox.left + 1);

  // Switch the open review to Before mode, then refine from the dock: the refined 3D suggestion must reset back to Changes
  // in the same dialog without remounting or stealing focus.
  await userEvent.click(within(firstDialog).getByRole('radio', { name: 'Before' }));
  await waitFor(() => expect(vi.mocked(WorkspaceView).mock.calls.at(-1)?.[0].document).toBe(proposal.base));

  let refined: CadProposal | undefined;
  let releaseRefinement: (() => void) | undefined;
  vi.mocked(runDesignAssistant).mockImplementationOnce(async options => {
    await new Promise<void>(resolve => {
      releaseRefinement = resolve;
    });
    const candidate = structuredClone(options.base);
    candidate.parts[0]!.thickness = 30;
    const checked = await inspectCadDocument(candidate);
    expect(checked.report.ok).toBe(true);
    refined = cadProposal(options.base, checked.document);
    return { status: 'proposal', proposal: refined, messages: [], checks: 1, usage: createAssistantUsage() };
  });
  const composer = within(dock()).getByRole('textbox', { name: 'Message' });
  await userEvent.type(composer, 'Make it 30 mm thick instead.');
  await userEvent.click(within(dock()).getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(releaseRefinement).toBeDefined());
  // Keep focus inside the dock while the refinement runs: finishing must update in place without remounting or stealing focus.
  const closeAssistant = within(dock()).getByRole('button', { name: 'Close assistant' });
  closeAssistant.focus();
  expect(document.activeElement).toBe(closeAssistant);
  releaseRefinement!();
  await waitFor(() => expect(refined).toBeDefined(), { timeout: 30_000 });
  await waitFor(() => expect(vi.mocked(WorkspaceView).mock.calls.at(-1)?.[0].document).toBe(refined!.document), { timeout: 20_000 });
  const updatedDialog = screen.getByRole('dialog', { name: 'Review design change' });
  expect(updatedDialog).toBe(firstDialog);
  expect(within(updatedDialog).getByRole('radio', { name: 'Changes' })).toHaveAttribute('aria-checked', 'true');
  expect(document.activeElement).toBe(closeAssistant);

  // Discarding from the dock closes the live 3D suggestion too.
  await userEvent.click(within(dock()).getByRole('button', { name: 'Discard proposal' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review design change' })).toBeNull());
  expect(within(dock()).queryByRole('button', { name: 'Review proposal' })).toBeNull();
}, 60_000);

it('does not auto-cover the dock on narrow viewports (< 850 px) so Review proposal stays clickable', async () => {
  const { proposal } = await checkedProposal(700);
  expect(screen.queryByRole('dialog', { name: 'Review design change' })).toBeNull();
  await userEvent.click(within(dock()).getByRole('button', { name: 'Review proposal' }));
  await review();
  await waitFor(() => expect(vi.mocked(WorkspaceView).mock.calls.at(-1)?.[0].document).toBe(proposal.document));
}, 60_000);

it('does not clobber an open manual file review when an assistant draft or finalized proposal arrives at desktop width', async () => {
  const source = createPlateDocument({ name: 'Original plate' });
  ids.push(source.id);
  let emitDraft: (() => void) | undefined;
  let releaseAssistant: (() => void) | undefined;
  let assistantProposal: CadProposal | undefined;
  vi.mocked(runDesignAssistant).mockImplementationOnce(async options => {
    const candidate = structuredClone(options.base);
    candidate.parts[0]!.thickness = 30;
    const checked = await inspectCadDocument(candidate);
    expect(checked.report.ok).toBe(true);
    const draftProposal = cadProposal(options.base, { ...checked.document, name: 'Draft plate' });
    assistantProposal = cadProposal(options.base, checked.document);
    await new Promise<void>(resolve => {
      emitDraft = resolve;
    });
    (options as ExtendedRunOptions).onDraftProposal?.(draftProposal);
    await new Promise<void>(resolve => {
      releaseAssistant = resolve;
    });
    return { status: 'proposal', proposal: assistantProposal, messages: [], checks: 1, usage: createAssistantUsage() };
  });
  rememberAssistantCredentials({ config: { ...defaultProvider, model: 'recorded' }, key: 'recorded-key' });
  render(
    <div style={{ height: 700, width: 1100, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={() => {}} onFinish={() => {}} onCancel={() => {}} />
    </div>
  );
  await ready();
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  await waitFor(() => expect(dock()).toBeTruthy(), { timeout: 20_000 });
  await userEvent.type(within(dock()).getByRole('textbox', { name: 'Message' }), 'Make it 30 mm thick.');
  await userEvent.click(within(dock()).getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(emitDraft).toBeDefined());

  // Open a manual Review design file proposal while the assistant is still running.
  const reviewWorkspaceDoc = () => vi.mocked(WorkspaceView).mock.calls.findLast(([props]) => props.showPlanes === false)?.[0].document;
  const fileCandidate = structuredClone(source);
  fileCandidate.parts[0]!.thickness = 22;
  const fileInput = document.querySelector<HTMLInputElement>('input[type="file"][accept=".json,application/json"]')!;
  const file = new File([JSON.stringify(fileCandidate)], 'manual.json', { type: 'application/json' });
  Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
  fileInput.dispatchEvent(new Event('change', { bubbles: true }));
  const manualReview = await review();
  await waitFor(() => expect(reviewWorkspaceDoc()?.parts[0]?.thickness).toBe(22), { timeout: 20_000 });

  // Emitting a draft preview while a manual review is open must not clobber the manual review.
  emitDraft!();
  await waitFor(() => expect(releaseAssistant).toBeDefined());
  expect(screen.getByRole('dialog', { name: 'Review design change' })).toBe(manualReview);
  expect(reviewWorkspaceDoc()?.parts[0]?.thickness).toBe(22);

  // Finishing the assistant run must keep the open manual review intact while exposing Review proposal in the dock.
  releaseAssistant!();
  await waitFor(() => expect(assistantProposal).toBeDefined(), { timeout: 20_000 });
  await within(dock()).findByRole('button', { name: 'Review proposal' });
  expect(screen.getByRole('dialog', { name: 'Review design change' })).toBe(manualReview);
  expect(reviewWorkspaceDoc()?.parts[0]?.thickness).toBe(22);

  // Explicit click on Review proposal opens the assistant's suggestion.
  await userEvent.click(within(dock()).getByRole('button', { name: 'Review proposal' }));
  await waitFor(() => expect(reviewWorkspaceDoc()).toBe(assistantProposal!.document));
}, 60_000);

it('shows a finalizing draft beside the dock and transitions in place to finalized without remount or focus steal', async () => {
  const source = createPlateDocument({ name: 'Original plate' });
  ids.push(source.id);
  let emitDraft: (() => void) | undefined;
  let releaseFinalize: (() => void) | undefined;
  let draftProposal: CadProposal | undefined;
  let finalizedProposal: CadProposal | undefined;

  vi.mocked(runDesignAssistant).mockImplementationOnce(async options => {
    const candidate = structuredClone(options.base);
    candidate.parts[0]!.thickness = 24;
    const checked = await inspectCadDocument(candidate);
    expect(checked.report.ok).toBe(true);
    draftProposal = cadProposal(options.base, checked.document);
    finalizedProposal = cadProposal(options.base, { ...checked.document, name: 'Finalized plate' });
    await new Promise<void>(resolve => {
      emitDraft = resolve;
    });
    (options as ExtendedRunOptions).onDraftProposal?.(draftProposal);
    await new Promise<void>(resolve => {
      releaseFinalize = resolve;
    });
    return { status: 'proposal', proposal: finalizedProposal, messages: [], checks: 1, usage: createAssistantUsage() };
  });

  rememberAssistantCredentials({ config: { ...defaultProvider, model: 'recorded' }, key: 'recorded-key' });
  const changed = vi.fn<(document: CadDocument) => void>();
  render(
    <div style={{ height: 700, width: 1000, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={changed} onFinish={() => {}} onCancel={() => {}} />
    </div>
  );
  await ready();
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  await waitFor(() => expect(dock()).toBeTruthy(), { timeout: 20_000 });
  await userEvent.type(within(dock()).getByRole('textbox', { name: 'Message' }), 'Make the plate 24 mm thick.');
  await userEvent.click(within(dock()).getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(emitDraft).toBeDefined());

  // Focus inside the dock before the draft preview mounts; opening draft must not steal focus.
  const closeAssistant = within(dock()).getByRole('button', { name: 'Close assistant' });
  closeAssistant.focus();
  expect(document.activeElement).toBe(closeAssistant);
  emitDraft!();

  const draftDialog = await review();
  await waitFor(() => expect(vi.mocked(WorkspaceView).mock.calls.at(-1)?.[0].document).toBe(draftProposal!.document), {
    timeout: 20_000,
  });
  expect(within(draftDialog).getByText('Checking toolpaths…')).toBeTruthy();
  const apply = within(draftDialog).getByRole('button', { name: 'Apply as one undo step' });
  expect(apply).toBeDisabled();
  expect(apply).toHaveAttribute('title', 'Checking toolpaths…');
  expect(draftDialog.getBoundingClientRect().right).toBeLessThanOrEqual(dock().getBoundingClientRect().left + 1);
  expect(document.activeElement).toBe(closeAssistant);

  // Finalizing updates the same dialog in place without stealing focus and enables Apply.
  releaseFinalize!();
  await waitFor(() => expect(finalizedProposal).toBeDefined(), { timeout: 20_000 });
  await waitFor(() => expect(vi.mocked(WorkspaceView).mock.calls.at(-1)?.[0].document).toBe(finalizedProposal!.document), {
    timeout: 20_000,
  });
  const finalizedDialog = screen.getByRole('dialog', { name: 'Review design change' });
  expect(finalizedDialog).toBe(draftDialog);
  expect(within(finalizedDialog).queryByText('Checking toolpaths…')).toBeNull();
  await waitFor(() => expect(apply).toBeEnabled());
  expect(document.activeElement).toBe(closeAssistant);

  await userEvent.click(apply);
  await waitFor(() => expect(changed.mock.calls.at(-1)?.[0].parts[0]?.thickness).toBe(24));
}, 60_000);

it('clears an unfinalized draft preview cleanly on abort or question without recording a user discard', async () => {
  const source = createPlateDocument();
  ids.push(source.id);
  let draftProposal: CadProposal | undefined;
  let releaseAsQuestion: (() => void) | undefined;

  vi.mocked(runDesignAssistant).mockImplementationOnce(async options => {
    const candidate = structuredClone(options.base);
    candidate.parts[0]!.thickness = 24;
    const checked = await inspectCadDocument(candidate);
    expect(checked.report.ok).toBe(true);
    draftProposal = cadProposal(options.base, checked.document);
    (options as ExtendedRunOptions).onDraftProposal?.(draftProposal);
    await new Promise<void>(resolve => {
      releaseAsQuestion = resolve;
    });
    return { status: 'question', messages: [], checks: 1, usage: createAssistantUsage() };
  });

  rememberAssistantCredentials({ config: { ...defaultProvider, model: 'recorded' }, key: 'recorded-key' });
  render(
    <div style={{ height: 700, width: 1000, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={() => {}} onFinish={() => {}} onCancel={() => {}} />
    </div>
  );
  await ready();
  await userEvent.click(screen.getByRole('button', { name: 'Assistant' }));
  await waitFor(() => expect(dock()).toBeTruthy(), { timeout: 20_000 });
  await userEvent.type(within(dock()).getByRole('textbox', { name: 'Message' }), 'Make it 24 mm.');
  await userEvent.click(within(dock()).getByRole('button', { name: 'Send' }));

  const draftDialog = await review();
  expect(within(draftDialog).getByText('Checking toolpaths…')).toBeTruthy();
  await waitFor(() => expect(releaseAsQuestion).toBeDefined());

  releaseAsQuestion!();
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review design change' })).toBeNull(), { timeout: 20_000 });
  expect(within(dock()).queryByRole('button', { name: 'Review proposal' })).toBeNull();
  expect(readConversation(source.id).some(message => message.proposalOutcome === 'discarded')).toBe(false);
}, 60_000);
