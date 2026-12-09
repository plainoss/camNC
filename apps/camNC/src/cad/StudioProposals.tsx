import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { assemblyReport, evaluateCadDocument, parseCadDocument, type CadDocument } from '@wbcnc/cad';
import { cupboard, editCad, inspectCadDocument } from '@wbcnc/cad-script';
import { cadProposal, compareCadProposal, type CadProposal } from '@wbcnc/cad-editor/proposal';
import { sameContent, type CadSession } from '@wbcnc/cad-editor/session';
import { ProposalReview } from './ProposalReview';
import { assistantSelection } from './assistant/selection';
import { listedStudioParts } from './studioParts';
import type { AssistantProposalState } from './assistant/useAssistantProposal';
import './assistant/dock.css';
import { SvgInsert } from './svg/SvgInsert';
import { useSvgAssetSession } from './svg/useSvgAssetSession';
import { AgentChatLinkToggle } from '@/cam/agent/AgentChatLinkToggle';
import { agentApiClient } from '@/cam/agent/agentApiClient';
import { registerBridgeProposalHandler } from '@/cam/agent/agentBridgeStore';

const unchangedFile = 'This file matches the open design. Reviewing it would change nothing.';
// Matches `@container cad-editor (min-width: 850px)` in proposal.css: only auto-open when the 3D review fits beside the dock.
const kSideBySideReviewMinWidth = 850;

const AssistantDock = lazy(() => import('./assistant/Dock').then(module => ({ default: module.AssistantDock })));

/** Small editor entry point; all candidate state stays outside the editor's commands and saved design. */
export function StudioProposals({
  document,
  session,
  checkedProposal,
  selection,
  disabled,
  onApply,
}: {
  document: CadDocument;
  session: CadSession;
  checkedProposal: AssistantProposalState;
  selection?: { partId: string; copyId?: string };
  disabled?: boolean;
  onApply: (document: CadDocument) => void;
}) {
  useSvgAssetSession(document.id);
  const [assistant, setAssistant] = useState(false);
  const [proposal, setProposal] = useState<CadProposal | null>(null);
  const [draftProposal, setDraftProposal] = useState<CadProposal | null>(null);
  const draftProposalRef = useRef<CadProposal | null>(null);
  // A new review, not a re-checked tweak of the same one, starts with fresh sliders without remounting 3D.
  const [reviewKey, setReviewKey] = useState(0);
  const [focusSeq, setFocusSeq] = useState(0);
  const [autoOpened, setAutoOpened] = useState(false);
  const assistantProposal = useRef<CadProposal | null>(null);
  const agentDraftIds = useRef(new WeakMap<CadProposal, string>());
  const openProposalRef = useRef<CadProposal | null>(null);
  openProposalRef.current = proposal;
  const overlayHostRef = useRef<Element | null>(null);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const openAssistantProposal = useCallback((value: CadProposal, explicit = true) => {
    const isNew = assistantProposal.current !== value;
    assistantProposal.current = value;
    setAutoOpened(!explicit);
    setProposal(value);
    if (isNew) setReviewKey(key => key + 1);
    if (explicit) setFocusSeq(seq => seq + 1);
  }, []);
  const canAutoOpenAssistantReview = () => {
    // Show a fresh 3D suggestion immediately beside the dock (and update an already-open review in place).
    // On narrow viewports (< 850 px) where the review would cover the dock, leave the dock visible so the user can open Review.
    const fitsBesideDock = (overlayHostRef.current?.clientWidth ?? 0) >= kSideBySideReviewMinWidth;
    const updatingOpenReview = !!openProposalRef.current && openProposalRef.current === assistantProposal.current;
    const manualReviewOpen = !!openProposalRef.current && openProposalRef.current !== assistantProposal.current;
    return !disabledRef.current && !manualReviewOpen && (fitsBesideDock || updatingOpenReview);
  };
  const receiveDraftProposal = useCallback(
    (value: CadProposal | null) => {
      if (!value) {
        const clearing = draftProposalRef.current;
        if (!clearing) return;
        draftProposalRef.current = null;
        setDraftProposal(null);
        if (assistantProposal.current === clearing) {
          assistantProposal.current = null;
          setProposal(null);
        }
        return;
      }
      draftProposalRef.current = value;
      setDraftProposal(value);
      if (canAutoOpenAssistantReview()) openAssistantProposal(value, false);
    },
    [openAssistantProposal]
  );
  const { receive: receiveProposal } = checkedProposal;
  const receiveCheckedProposal = useCallback(
    (value: CadProposal | null) => {
      draftProposalRef.current = null;
      setDraftProposal(null);
      receiveProposal(value);
      // Clearing with null leaves an open review visible so requirement-change refusals remain readable.
      if (value && canAutoOpenAssistantReview()) openAssistantProposal(value, false);
    },
    [receiveProposal, openAssistantProposal]
  );
  useEffect(
    () =>
      registerBridgeProposalHandler(document.id, (incoming, draft) => {
        agentDraftIds.current.set(incoming, draft.id);
        draftProposalRef.current = null;
        setDraftProposal(null);
        assistantProposal.current = null;
        setAutoOpened(false);
        setProposal(incoming);
        setReviewKey(key => key + 1);
        setFocusSeq(seq => seq + 1);
      }),
    [document.id]
  );
  // Switching to another document must never keep the previous document's proposal review open.
  useEffect(() => {
    draftProposalRef.current = null;
    setDraftProposal(null);
    setProposal(current => {
      if (!current || current.base.id === document.id) return current;
      assistantProposal.current = null;
      return null;
    });
  }, [document.id]);
  // Step an open assistant preview aside if the user opens a host feature dialog so the lower-z dialog stays usable.
  // Manual/file reviews stay open with Apply disabled (see StudioProposals.test.tsx).
  useEffect(() => {
    if (disabled && proposal && assistantProposal.current === proposal) {
      assistantProposal.current = null;
      setProposal(null);
    }
  }, [disabled, proposal]);
  const [error, setError] = useState('');
  // A file that would change nothing is not a failure: say so neutrally, with the same way out.
  const [notice, setNotice] = useState('');
  const clearMessages = () => {
    setError('');
    setNotice('');
  };
  const [building, setBuilding] = useState(false);
  const tools = useRef<HTMLDivElement>(null);
  const [overlayHost, setOverlayHost] = useState<Element | null>(null);
  overlayHostRef.current = overlayHost;
  // Keep overlays outside the toolbar's stacking context and nowrap action group.
  useEffect(() => setOverlayHost(tools.current?.closest('.cad-editor') ?? null), []);
  const insert = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  // The editor stops keydown propagation, so listen in the capture phase on its host; never consume the key.
  useEffect(() => {
    if (!overlayHost || !(error || notice)) return;
    const dismiss = (event: Event) => {
      const keyboard = event as KeyboardEvent;
      if (keyboard.key !== 'Escape' || keyboard.isComposing) return;
      if ((event.target as HTMLElement).closest?.('input, textarea, select, [contenteditable="true"], dialog, [role="dialog"]')) return;
      setError('');
      setNotice('');
    };
    overlayHost.addEventListener('keydown', dismiss, true);
    return () => overlayHost.removeEventListener('keydown', dismiss, true);
  }, [overlayHost, error, notice]);
  const [sizes, setSizes] = useState({ width: 600, height: 720, depth: 300, board: 18, shelves: 3 });
  const reviewFile = async (file: File) => {
    if (building || disabled) return;
    const start = structuredClone(document);
    setBuilding(true);
    clearMessages();
    setProposal(null);
    try {
      const parsed = parseCadDocument(JSON.parse(await file.text()));
      if (parsed.id !== start.id) throw new Error('This file is a different design. Open it from Projects › Open model… instead.');
      // Check before solving: an untouched new design fails the check only because its sketch is still empty.
      // Revisions are ignored, so an edit and its undo still match the file saved before them.
      if (sameContent(parsed, parseCadDocument(structuredClone(start)))) return setNotice(unchangedFile);
      const candidate = cadProposal(start, parsed);
      // Saved coordinates can lag behind their constraints. Review exactly the solved geometry Apply will keep.
      const checked = await inspectCadDocument(candidate.document);
      if (!checked.report.ok)
        throw new Error(checked.report.errors.map(error => error.message).join('\n') || 'Fix this design before reviewing it.');
      const next = cadProposal(start, checked.document);
      const comparison = compareCadProposal(next);
      if (!comparison.added.length && !comparison.changed.length && !comparison.removed.length) return setNotice(unchangedFile);
      assistantProposal.current = null;
      setAutoOpened(false);
      setProposal(next);
      setReviewKey(key => key + 1);
      setFocusSeq(seq => seq + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to read this design.');
    } finally {
      setBuilding(false);
    }
  };
  const build = async () => {
    const start = structuredClone(document);
    setBuilding(true);
    setError('');
    try {
      const evaluated = evaluateCadDocument(start);
      const assembly = assemblyReport(start, evaluated.parts);
      const x = Math.max(0, ...(assembly?.parts.map(part => part.at[0]! + part.size[0]!) ?? []));
      const result = await editCad(
        start,
        cupboard({
          name: 'Cupboard',
          width: `${sizes.width}mm`,
          height: `${sizes.height}mm`,
          depth: `${sizes.depth}mm`,
          board: `${sizes.board}mm`,
          shelves: sizes.shelves,
          // A new design's hidden placeholder Part 1 is not a part to keep clear of.
          at: [listedStudioParts(start).length ? x + 100 : 0, 0, 0],
        })
      );
      if (!result.ok) throw new Error(result.scriptError ?? result.report.errors.map(error => error.message).join('\n'));
      insert.current?.close();
      assistantProposal.current = null;
      setAutoOpened(false);
      setProposal(cadProposal(start, result.document));
      setReviewKey(key => key + 1);
      setFocusSeq(seq => seq + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to build this cupboard.');
    } finally {
      setBuilding(false);
    }
  };
  return (
    <>
      <div ref={tools} className="cad-proposal-tools" aria-label="Insert and assistant">
        <details className="cad-insert-menu">
          <summary>Insert</summary>
          <div>
            <SvgInsert
              document={document}
              disabled={disabled || building}
              onProposal={value => {
                assistantProposal.current = null;
                setAutoOpened(false);
                setProposal(value);
                setReviewKey(key => key + 1);
                setFocusSeq(seq => seq + 1);
              }}
            />
            <button
              type="button"
              disabled={disabled || building}
              onClick={event => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                clearMessages();
                insert.current?.showModal();
              }}>
              Cupboard…
            </button>
            <button
              type="button"
              disabled={disabled || building}
              onClick={event => {
                event.currentTarget.closest('details')?.removeAttribute('open');
                clearMessages();
                input.current?.click();
              }}>
              Review design file…
            </button>
          </div>
        </details>
        <AgentChatLinkToggle documentId={document.id} disabled={disabled} />
        <button
          type="button"
          className="cad-assistant-toggle"
          aria-label="Assistant"
          aria-pressed={assistant}
          disabled={disabled}
          onClick={() => {
            clearMessages();
            setAssistant(value => !value);
          }}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 4h16v12H9l-5 4V4Z" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
          <span>Assistant</span>
        </button>
        <input
          ref={input}
          type="file"
          accept=".json,application/json"
          disabled={disabled || building}
          hidden
          onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void reviewFile(file);
          }}
        />
        {error && !insert.current?.open && (
          <div role="alert" className="cad-proposal-error">
            <span>{error}</span>
            <button type="button" aria-label="Dismiss message" onClick={clearMessages}>
              ×
            </button>
          </div>
        )}
        {notice && !error && (
          <div role="status" className="cad-proposal-error cad-proposal-notice">
            <span>{notice}</span>
            <button type="button" aria-label="Dismiss message" onClick={clearMessages}>
              ×
            </button>
          </div>
        )}
      </div>
      {overlayHost &&
        createPortal(
          <>
            <dialog
              ref={insert}
              className="cad-cupboard-insert"
              aria-labelledby="cad-cupboard-title"
              onKeyDown={event => event.stopPropagation()}>
              <h2 id="cad-cupboard-title">Insert cupboard</h2>
              <form
                onSubmit={event => {
                  event.preventDefault();
                  void build();
                }}>
                {(['width', 'height', 'depth', 'board', 'shelves'] as const).map(key => (
                  <label key={key}>
                    {key[0].toUpperCase() + key.slice(1)}
                    {key !== 'shelves' && ' (mm)'}
                    <input
                      type="number"
                      required
                      min={key === 'shelves' ? 1 : 1}
                      max={key === 'shelves' ? 30 : 5000}
                      step={key === 'shelves' ? 1 : 'any'}
                      value={sizes[key]}
                      onChange={event => setSizes(previous => ({ ...previous, [key]: Number(event.target.value) }))}
                    />
                  </label>
                ))}
                {error && <p role="alert">{error}</p>}
                <button type="button" disabled={building} onClick={() => insert.current?.close()}>
                  Cancel
                </button>
                <button type="submit" disabled={building}>
                  {building ? 'Checking…' : 'Preview cupboard'}
                </button>
              </form>
            </dialog>
            {assistant && (
              <Suspense fallback={<p>Opening assistant…</p>}>
                <AssistantDock
                  key={document.id}
                  document={document}
                  disabled={disabled}
                  proposal={checkedProposal.proposal}
                  onCheckedProposal={receiveCheckedProposal}
                  onDraftProposal={receiveDraftProposal}
                  onDiscardProposal={() => {
                    if (assistantProposal.current && assistantProposal.current === proposal) {
                      assistantProposal.current = null;
                      setProposal(null);
                    }
                    draftProposalRef.current = null;
                    setDraftProposal(null);
                    checkedProposal.discard();
                  }}
                  selection={assistantSelection(document, selection)}
                  onProposal={value => openAssistantProposal(value, true)}
                  onClose={() => setAssistant(false)}
                />
              </Suspense>
            )}
            {proposal && proposal.base.id === document.id && (
              <ProposalReview
                proposal={proposal}
                session={session}
                currentDocument={document}
                disabled={disabled}
                finalizing={proposal === draftProposal}
                tweaksKey={reviewKey}
                focusSeq={focusSeq}
                autoOpened={autoOpened}
                onApply={value => {
                  onApply(value);
                  const agentDraftId = agentDraftIds.current.get(proposal);
                  if (agentDraftId) void agentApiClient.updateDraftStatus(agentDraftId, 'applied').catch(() => {});
                  else if (assistantProposal.current === proposal) checkedProposal.markApplied(proposal);
                }}
                onDiscard={
                  assistantProposal.current === proposal && proposal !== draftProposal
                    ? () => {
                        checkedProposal.discard();
                        assistantProposal.current = null;
                        setProposal(null);
                      }
                    : undefined
                }
                onClose={() => {
                  assistantProposal.current = null;
                  setProposal(null);
                }}
                onReplace={
                  assistantProposal.current === proposal && proposal !== draftProposal
                    ? next => {
                        // A tweak re-checked in review becomes the assistant's proposal, kept after closing as before,
                        // unless the dock has offered a newer one meanwhile.
                        if (checkedProposal.proposal !== proposal) return false;
                        assistantProposal.current = next;
                        checkedProposal.receive(next);
                        setProposal(next);
                        return true;
                      }
                    : undefined
                }
              />
            )}
          </>,
          overlayHost
        )}
    </>
  );
}
