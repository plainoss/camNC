import { useEffect } from 'react';
import { createPlateDocument } from '@wbcnc/cad';
import { cadProposal } from '@wbcnc/cad-editor/proposal';
import { cadSession, commitCadSession, endCadSession, undoCadSession } from '@wbcnc/cad-editor/session';
import { render } from 'vitest-browser-react';
import { describe, expect, it, vi } from 'vitest';
import { ProposalReview } from './ProposalReview';
import { bindProposalOrigin } from './assistant/recheck';
import { bindProposalWarnings } from './assistant/proposalWarnings';

vi.mock('./assistant/recheck', async original => ({
  ...(await original<typeof import('./assistant/recheck')>()),
  recheckAssistantCandidate: vi.fn(() => new Promise(() => {})),
}));
const views = vi.hoisted(() => [] as { viewRequest?: { name: string; direction?: number[] } }[]);
const workspaceMounts = vi.hoisted(() => ({ count: 0 }));
vi.mock('./WorkspaceView', () => ({
  default: function MockWorkspaceView(props: { document: { name: string }; viewRequest?: { name: string; direction?: number[] } }) {
    useEffect(() => {
      workspaceMounts.count += 1;
    }, []);
    views.push(props);
    return <div>{props.document.name}</div>;
  },
}));

describe('proposal preview', () => {
  it('shows the candidate and original, then applies exactly once and can undo', async () => {
    const base = createPlateDocument({ name: 'Original' });
    const session = cadSession(base);
    const proposal = cadProposal(base, { ...base, name: 'Candidate' });
    const onApply = vi.fn(),
      onClose = vi.fn();
    const screen = render(
      <ProposalReview proposal={proposal} session={session} currentDocument={base} onApply={onApply} onClose={onClose} />
    );
    await expect.element(screen.getByText('Candidate', { exact: true })).toBeVisible();
    await screen.getByRole('radio', { name: 'Before' }).click();
    await expect.element(screen.getByText('Original', { exact: true })).toBeVisible();
    await screen.getByRole('button', { name: 'Apply as one undo step' }).click();
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(session.past).toHaveLength(1);
    expect(undoCadSession(session).name).toBe('Original');
    endCadSession(base.id);
  });

  it("lists the final check's warnings before Apply, without notices about unused sketches", async () => {
    const base = createPlateDocument({ name: 'Original' });
    const proposal = cadProposal(base, { ...base, name: 'Candidate' });
    bindProposalWarnings(proposal, {
      warnings: [
        { code: 'toolpath-missing', message: 'No tool in the library can cut the 3 mm slot.' },
        { code: 'empty-sketch', message: 'Sketch 2 has no closed shape.' },
      ],
    });
    const screen = render(
      <ProposalReview proposal={proposal} session={cadSession(base)} currentDocument={base} onApply={() => {}} onClose={() => {}} />
    );
    await expect.element(screen.getByRole('heading', { name: 'Warnings (1)' })).toBeVisible();
    await screen.getByText("Some cuts wouldn't be machined").click();
    await expect.element(screen.getByText('No tool in the library can cut the 3 mm slot.')).toBeVisible();
    await expect.element(screen.getByText(/⚠ 1 warning/)).toBeVisible();
    expect(screen.container.textContent).not.toContain('Sketch 2');
    endCadSession(base.id);
  });

  it('discarding a preview leaves no trace in the source or history', async () => {
    const base = createPlateDocument();
    const session = cadSession(base);
    const onApply = vi.fn();
    const screen = render(
      <ProposalReview
        proposal={cadProposal(base, { ...base, name: 'Candidate' })}
        session={session}
        currentDocument={base}
        onApply={onApply}
        onClose={() => {}}
      />
    );
    await screen.getByRole('button', { name: 'Discard', exact: true }).click();
    expect(onApply).not.toHaveBeenCalled();
    expect(session.past).toHaveLength(0);
    expect(session.document).toEqual(base);
    endCadSession(base.id);
  });

  it('disables Apply after the editor publishes an intervening change', async () => {
    const base = createPlateDocument();
    const session = cadSession(base);
    const proposal = cadProposal(base, { ...base, name: 'Candidate' });
    commitCadSession(session, { ...base, name: 'Hand edit' });
    const screen = render(
      <ProposalReview proposal={proposal} session={session} currentDocument={session.document} onApply={() => {}} onClose={() => {}} />
    );
    await expect.element(screen.getByRole('button', { name: 'Apply as one undo step' })).toBeDisabled();
    await expect.element(screen.getByText(/The design has changed/)).toBeVisible();
    expect(session.document.name).toBe('Hand edit');
    endCadSession(base.id);
  });

  it('keeps Apply disabled while a slider re-check is running', async () => {
    const base = createPlateDocument();
    const session = cadSession(base);
    const proposal = cadProposal(base, { ...base, name: 'Candidate' });
    const parameters = { width: 600, height: 720, depth: 300, board: 18, shelves: 3, folderName: 'Cupboard', at: [0, 0, 0] };
    bindProposalOrigin(proposal, { source: 'recipe', recipe: { name: 'cupboard', parameters } });
    const screen = render(
      <ProposalReview
        proposal={proposal}
        session={session}
        currentDocument={base}
        onApply={() => {}}
        onClose={() => {}}
        onReplace={() => {}}
      />
    );
    const apply = screen.getByRole('button', { name: 'Apply as one undo step' });
    await expect.element(apply).toBeEnabled();
    const width = screen.getByRole('slider', { name: /Width/ }).element() as HTMLInputElement;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    set.call(width, '700');
    width.dispatchEvent(new Event('input', { bubbles: true }));
    await expect.element(apply).toBeDisabled();
    endCadSession(base.id);
  });

  it('frames the whole proposal with an exact fit rather than the quick default', async () => {
    const base = createPlateDocument();
    const session = cadSession(base);
    const screen = render(
      <ProposalReview
        proposal={cadProposal(base, { ...base, name: 'Candidate' })}
        session={session}
        currentDocument={base}
        onApply={() => {}}
        onClose={() => {}}
      />
    );
    await expect.element(screen.getByText('Candidate', { exact: true })).toBeVisible();
    expect(views.at(-1)?.viewRequest).toMatchObject({ name: 'iso', direction: [0.77, -1, 0.17] });
    endCadSession(base.id);
  });

  it('resets mode back to Changes when a refined proposal arrives in place, without disrupting local slider tweaks', async () => {
    const base = createPlateDocument({ name: 'Original' });
    const session = cadSession(base);
    const first = cadProposal(base, { ...base, name: 'Candidate 1' });
    const tweaked = cadProposal(base, { ...base, name: 'Tweaked 1' });
    const refined = cadProposal(base, { ...base, name: 'Candidate 2' });
    const props = { session, currentDocument: base, onApply: () => {}, onClose: () => {} };
    const screen = render(<ProposalReview {...props} proposal={first} tweaksKey={1} />);
    await expect.element(screen.getByText('Candidate 1', { exact: true })).toBeVisible();
    await expect.element(screen.getByRole('radio', { name: 'Changes' })).toHaveAttribute('aria-checked', 'true');

    // Switch to Before, then simulate a local slider tweak (same tweaksKey): user's chosen mode stays intact.
    await screen.getByRole('radio', { name: 'Before' }).click();
    await expect.element(screen.getByText('Original', { exact: true })).toBeVisible();
    screen.rerender(<ProposalReview {...props} proposal={tweaked} tweaksKey={1} />);
    await expect.element(screen.getByRole('radio', { name: 'Before' })).toHaveAttribute('aria-checked', 'true');
    await expect.element(screen.getByText('Original', { exact: true })).toBeVisible();

    // A refined proposal arrives in place (tweaksKey bumps): mode resets to Changes and shows the new candidate.
    screen.rerender(<ProposalReview {...props} proposal={refined} tweaksKey={2} />);
    await expect.element(screen.getByRole('radio', { name: 'Changes' })).toHaveAttribute('aria-checked', 'true');
    await expect.element(screen.getByText('Candidate 2', { exact: true })).toBeVisible();
    endCadSession(base.id);
  });

  it('does not steal focus from the assistant dock when autoOpened mounts with focusSeq > 0, and focuses on later bumps', async () => {
    const base = createPlateDocument({ name: 'Original' });
    const session = cadSession(base);
    const proposal = cadProposal(base, { ...base, name: 'Candidate' });
    const dock = document.createElement('div');
    dock.className = 'cad-assistant-dock';
    const textarea = document.createElement('textarea');
    dock.appendChild(textarea);
    document.body.appendChild(dock);
    textarea.focus();
    expect(document.activeElement).toBe(textarea);

    try {
      const screen = render(
        <ProposalReview
          proposal={proposal}
          session={session}
          currentDocument={base}
          autoOpened
          focusSeq={2}
          onApply={vi.fn()}
          onClose={vi.fn()}
        />
      );
      await expect.element(screen.getByText('Candidate', { exact: true })).toBeVisible();
      expect(document.activeElement).toBe(textarea);

      screen.rerender(
        <ProposalReview
          proposal={proposal}
          session={session}
          currentDocument={base}
          autoOpened
          focusSeq={3}
          onApply={vi.fn()}
          onClose={vi.fn()}
        />
      );
      await expect.element(screen.getByRole('dialog')).toHaveFocus();
    } finally {
      dock.remove();
      endCadSession(base.id);
    }
  });

  it('shows draft preview with Checking toolpaths and disabled Apply while finalizing, then enables Apply in place without remount or focus steal', async () => {
    const base = createPlateDocument({ name: 'Original' });
    const session = cadSession(base);
    const draft = cadProposal(base, { ...base, name: 'Draft candidate' });
    const finalized = cadProposal(base, { ...base, name: 'Finalized candidate' });
    const dock = document.createElement('div');
    dock.className = 'cad-assistant-dock';
    const sendButton = document.createElement('button');
    sendButton.textContent = 'Send';
    dock.appendChild(sendButton);
    document.body.appendChild(dock);
    sendButton.focus();
    expect(document.activeElement).toBe(sendButton);

    const mountsBefore = workspaceMounts.count;
    const onApply = vi.fn();
    const onClose = vi.fn();
    try {
      const screen = render(
        <ProposalReview
          proposal={draft}
          session={session}
          currentDocument={base}
          finalizing
          autoOpened
          tweaksKey={1}
          onApply={onApply}
          onClose={onClose}
        />
      );
      await expect.element(screen.getByText('Draft candidate', { exact: true })).toBeVisible();
      const dialog = screen.getByRole('dialog').element();
      const apply = screen.getByRole('button', { name: 'Apply as one undo step' });
      await expect.element(apply).toBeDisabled();
      await expect.element(apply).toHaveAttribute('title', 'Checking toolpaths…');
      await expect.element(screen.getByRole('status')).toHaveTextContent('Checking toolpaths…');
      expect(document.activeElement).toBe(sendButton);
      expect(workspaceMounts.count).toBe(mountsBefore + 1);

      // Preview modes and Discard remain usable while toolpath checking runs.
      const before = screen.getByRole('radio', { name: 'Before' });
      await expect.element(before).toBeEnabled();
      await expect.element(screen.getByRole('button', { name: 'Discard', exact: true })).toBeEnabled();
      await before.click();
      await expect.element(screen.getByText('Original', { exact: true })).toBeVisible();

      // Transition in place from finalizing draft to finalized proposal while focus is inside the dock.
      sendButton.focus();
      expect(document.activeElement).toBe(sendButton);
      screen.rerender(
        <ProposalReview
          proposal={finalized}
          session={session}
          currentDocument={base}
          finalizing={false}
          autoOpened
          tweaksKey={2}
          onApply={onApply}
          onClose={onClose}
        />
      );
      await expect.element(screen.getByText('Finalized candidate', { exact: true })).toBeVisible();
      await expect.element(screen.getByRole('radio', { name: 'Changes' })).toHaveAttribute('aria-checked', 'true');
      await expect.element(apply).toBeEnabled();
      expect(screen.container.querySelector('[role="status"]')).toBeNull();
      expect(screen.getByRole('dialog').element()).toBe(dialog);
      expect(workspaceMounts.count).toBe(mountsBefore + 1);
      expect(document.activeElement).toBe(sendButton);

      await apply.click();
      expect(onApply).toHaveBeenCalledTimes(1);
    } finally {
      dock.remove();
      endCadSession(base.id);
    }
  });
});
