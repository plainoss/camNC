import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { CadDocument } from '@wbcnc/cad';
import { applyCadProposal, cadProposalRefusal, compareCadProposal, type CadProposal } from '@wbcnc/cad-editor/proposal';
import type { CadSession } from '@wbcnc/cad-editor/session';
import './proposal.css';
import { requirementProposalRefusal, subscribeRequirements } from './assistant/requirementStore';
import { ProposalTweaks } from './ProposalTweaks';
import { proposalCheckIssues } from './assistant/proposalWarnings';
import { groupWarnings } from './reviewWarnings';
import type { ViewRequest } from '@/cam/model/ViewCameras';

const WorkspaceView = lazy(() => import('./WorkspaceView'));
const ignore = () => {};
// Frame every corner of the proposal exactly, from the studio's usual direction: the quick default fit can crop a tall
// piece such as a cupboard in a portrait-shaped preview.
const kFrameProposal: ViewRequest = { name: 'iso', seq: 1, direction: [0.77, -1, 0.17] };
type Mode = 'before' | 'changes' | 'after';

/** Parts the proposal adds or changes, for highlighting in the Changes view. */
function changedParts(proposal: CadProposal): string[] {
  const before = new Map(proposal.base.parts.map(part => [part.id, JSON.stringify(part)]));
  return proposal.document.parts.filter(part => before.get(part.id) !== JSON.stringify(part)).map(part => part.id);
}

/** Steps of one kind (`Variable · width`) listed together once there are more than a few of them. */
function groupSteps(steps: { id: string; label: string }[]) {
  const kindOf = (label: string) => label.split(' · ')[0]!;
  const counts = new Map<string, number>();
  for (const step of steps) counts.set(kindOf(step.label), (counts.get(kindOf(step.label)) ?? 0) + 1);
  const groups: { kind: string; steps: typeof steps }[] = [];
  for (const step of steps) {
    const kind = kindOf(step.label);
    const together = (counts.get(kind) ?? 0) > 3 && step.label.includes(' · ');
    const group = together ? groups.find(candidate => candidate.kind === kind) : undefined;
    if (group) group.steps.push(step);
    else groups.push({ kind: together ? kind : step.id, steps: [step] });
  }
  return groups;
}

/**
 * Shared by imports, Insert and chat. The review lies over the workspace, below the toolbar and beside the assistant,
 * rather than in a modal window; reviewing never mutates the editing session.
 */
export function ProposalReview({
  proposal,
  session,
  currentDocument,
  disabled,
  finalizing,
  tweaksKey,
  focusSeq,
  autoOpened,
  onApply,
  onClose,
  onDiscard,
  onReplace,
}: {
  proposal: CadProposal;
  session: CadSession;
  currentDocument: CadDocument;
  disabled?: boolean;
  /** True while toolpath/final checks are still running on a draft proposal. */
  finalizing?: boolean;
  /** Bumped for a new proposal (not a local slider re-check) so ProposalTweaks resets its slider midpoints without remounting 3D. */
  tweaksKey?: number;
  /** Bumped on an explicit open/focus request so an already-open review takes keyboard focus for Escape without remounting. */
  focusSeq?: number;
  /** True when opened automatically by the assistant; avoids stealing focus if the user is already typing in the dock. */
  autoOpened?: boolean;
  onApply: (document: CadDocument) => void;
  onClose: () => void;
  onDiscard?: () => void;
  /** A re-checked candidate from review tweaks takes this proposal's place. */
  onReplace?: (proposal: CadProposal) => boolean | void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<Mode>('changes');
  // A fresh proposal arriving in place (new tweaksKey) should show its Changes view rather than staying stuck on Before;
  // local slider tweaks keep the same tweaksKey so they preserve the user's chosen view mode.
  const [prevTweaksKey, setPrevTweaksKey] = useState(tweaksKey);
  if (tweaksKey !== prevTweaksKey) {
    setPrevTweaksKey(tweaksKey);
    setMode('changes');
  }
  const [rechecking, setRechecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [, refreshRequirements] = useState(0);
  useEffect(() => subscribeRequirements(proposal.base.id, () => refreshRequirements(value => value + 1)), [proposal]);
  const comparison = useMemo(() => compareCadProposal(proposal), [proposal]);
  const highlighted = useMemo(() => changedParts(proposal), [proposal]);
  // Geometry notices from the comparison and the final check's own warnings, such as a cut no tool can machine.
  const warnings = useMemo(() => {
    const names = new Map(proposal.document.parts.map(part => [part.id, part.name]));
    const geometry = comparison.newIssues.map(({ partId, ...issue }) => ({
      ...issue,
      ...(partId && names.has(partId) && { part: names.get(partId) }),
    }));
    const seen = new Set<string>();
    const issues = [...proposalCheckIssues(proposal), ...geometry].filter(issue => !seen.has(issue.message) && seen.add(issue.message));
    return groupWarnings(issues);
  }, [proposal, comparison]);
  const stale = JSON.stringify(currentDocument) !== JSON.stringify(proposal.base);
  const refusal = disabled
    ? 'Finish or cancel the current edit before applying this design.'
    : (requirementProposalRefusal(proposal) ?? cadProposalRefusal(session, proposal));
  useEffect(() => {
    const element = dialog.current!;
    const active = document.activeElement as HTMLElement | null;
    const inDock = autoOpened && !!active?.closest?.('.cad-assistant-dock');
    // Not modal: the toolbar and the assistant stay in view while the person decides.
    element.show();
    if (inDock && active) {
      if (document.activeElement !== active) active.focus({ preventScroll: true });
    } else if (!inDock) element.focus();
    return () => element.close();
    // Initial dialog show/focus runs once on mount; explicit re-focus uses focusSeq below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const seenFocusSeq = useRef(focusSeq);
  useEffect(() => {
    if (focusSeq === seenFocusSeq.current) return;
    seenFocusSeq.current = focusSeq;
    if (focusSeq) dialog.current?.focus();
  }, [focusSeq]);
  useEffect(() => setError(null), [proposal]);
  const summary = [
    comparison.changed.length && `${comparison.changed.length} changed`,
    comparison.added.length && `${comparison.added.length} added`,
    comparison.removed.length && `${comparison.removed.length} removed`,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <dialog
      ref={dialog}
      className="cad-proposal-review"
      aria-labelledby="cad-proposal-title"
      tabIndex={-1}
      onClose={onClose}
      onKeyDown={event => {
        event.stopPropagation();
        // A non-modal dialog has no built-in Escape; closing keeps the checked proposal for later.
        if (event.key === 'Escape') dialog.current?.close();
      }}>
      <div className="cad-proposal-body">
        <aside aria-label="Changes in this proposal">
          <h2 id="cad-proposal-title">Review design change</h2>
          {(['added', 'changed', 'removed'] as const).map(kind => (
            <section key={kind} data-kind={kind}>
              <h3>
                {kind[0].toUpperCase() + kind.slice(1)} ({comparison[kind].length})
              </h3>
              <ul>
                {groupSteps(comparison[kind]).map(group =>
                  group.steps.length === 1 ? (
                    <li key={group.steps[0]!.id}>{group.steps[0]!.label}</li>
                  ) : (
                    <li key={group.kind}>
                      <details>
                        <summary>
                          {group.steps.length} {group.kind === 'Variable' ? 'variables' : `× ${group.kind}`}
                        </summary>
                        <ul>
                          {group.steps.map(step => (
                            <li key={step.id}>{step.label.slice(group.kind.length + 3)}</li>
                          ))}
                        </ul>
                      </details>
                    </li>
                  )
                )}
              </ul>
            </section>
          ))}
          <h3>Cost of this change</h3>
          {comparison.costs.length ? (
            <ul>
              {comparison.costs.map(cost => (
                <li key={cost}>{cost}</li>
              ))}
            </ul>
          ) : (
            <p>No lost cuts or joints detected.</p>
          )}
          {warnings.length > 0 && (
            <>
              <h3>Warnings ({warnings.length})</h3>
              <ul className="cad-proposal-warnings">
                {warnings.map(group => (
                  <li key={group.key}>
                    <details>
                      <summary>
                        {group.title}
                        {group.parts.length > 0 && <span className="cad-proposal-warning-parts"> · {group.parts.join(', ')}</span>}
                      </summary>
                      {group.hint && <p>{group.hint}</p>}
                      <ul>
                        {group.details.map(detail => (
                          <li key={detail}>{detail}</li>
                        ))}
                      </ul>
                    </details>
                  </li>
                ))}
              </ul>
            </>
          )}
          {comparison.errors.length > 0 && (
            <>
              <h3>Needs repair</h3>
              <ul>
                {comparison.errors.map(message => (
                  <li key={message}>{message}</li>
                ))}
              </ul>
            </>
          )}
        </aside>
        <div className="cad-proposal-view">
          <Suspense fallback={<p>Opening preview…</p>}>
            <WorkspaceView
              document={mode === 'before' ? proposal.base : proposal.document}
              selectedId={null}
              onSelect={ignore}
              onOpen={ignore}
              showPlanes={false}
              highlightIds={mode === 'changes' && highlighted.length ? highlighted : undefined}
              viewRequest={kFrameProposal}
            />
          </Suspense>
          {onReplace && (
            <ProposalTweaks
              key={tweaksKey}
              proposal={proposal}
              currentDocument={currentDocument}
              stale={stale}
              onReplace={onReplace}
              onBusy={setRechecking}
            />
          )}
        </div>
      </div>
      <footer>
        <div className="cad-proposal-modes" role="radiogroup" aria-label="Show">
          {(['before', 'changes', 'after'] as const).map(value => (
            <button key={value} type="button" role="radio" aria-checked={mode === value} onClick={() => setMode(value)}>
              {value === 'before' ? 'Before' : value === 'changes' ? 'Changes' : 'After'}
            </button>
          ))}
        </div>
        <span className="cad-proposal-summary">
          {summary || 'No step changes'}
          {warnings.length > 0 && ` · ⚠ ${warnings.length} ${warnings.length === 1 ? 'warning' : 'warnings'}`}
        </span>
        {(refusal || error || finalizing) && (
          <p role="status" className={!refusal && !error && finalizing ? 'cad-proposal-finalizing' : undefined}>
            {refusal || error || 'Checking toolpaths…'}
          </p>
        )}
        <span className="cad-proposal-spacer" />
        {onDiscard && (
          <button type="button" onClick={onDiscard}>
            Discard proposal
          </button>
        )}
        <button type="button" onClick={() => dialog.current?.close()}>
          {onDiscard ? 'Close' : 'Discard'}
        </button>
        <button
          type="button"
          className="cad-proposal-apply"
          disabled={!!refusal || rechecking || !!finalizing || comparison.errors.length > 0}
          title={finalizing ? 'Checking toolpaths…' : undefined}
          onClick={() => {
            // A host feature preview is not a document change, so the snapshot guard alone cannot detect it.
            if (disabled || rechecking || finalizing) return;
            try {
              const changedRequirements = requirementProposalRefusal(proposal);
              if (changedRequirements) throw new Error(changedRequirements);
              onApply(applyCadProposal(session, proposal));
              dialog.current?.close();
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : 'Unable to apply this proposal.');
            }
          }}>
          Apply as one undo step
        </button>
      </footer>
    </dialog>
  );
}
