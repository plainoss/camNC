import { planBlock } from '@/cam/boardBlock';
import type { PlanResult } from '@/cam/camTypes';
import { Button } from '@wbcnc/ui/components/button';
import { cn } from '@wbcnc/ui/lib/utils';
import { AlertTriangle, ChevronRight, ShieldCheck } from 'lucide-react';
import { collectPlanChecks, type GroupedNote } from './planNotes';

const kMoves = 'no rapid moves in the stock, stays on the board, never deeper than the cut-through depth.';

/**
 * `plan`: the side shown. `board`: its side A, which has what holds the parts, for both sides. `checked`: false while the
 * job is blocked by its layout (missing parts, nothing to cut): no "passed" for an incomplete job, nor for a blocked board.
 */
export function PlanChecks({
  boardKey,
  plan,
  board,
  checked,
  releaseSafety,
  partOf,
  canClearHole,
  onClearHole,
  onOpenSettings,
}: {
  /** Identifies the board/side so the disclosure resets to open when switching boards or when blockers appear. */
  boardKey?: string;
  plan: PlanResult;
  board: PlanResult;
  checked: boolean;
  releaseSafety: string[];
  /** A body on the board. */
  partOf: (instance: string) => { partId: string; name: string } | undefined;
  /** Not with a copy of the part on a board already cut. */
  canClearHole: (partId: string) => boolean;
  /** Clear the middle of this hole, for every copy of the part. */
  onClearHole: (partId: string, hole: number) => void;
  /** Opens the Settings tab to switch bits when a warning advises a smaller or longer bit. */
  onOpenSettings?: () => void;
}) {
  const { looseHoles, looseTabs, holdClashCount, timeline, warnings, failed, uncut, problemCount, warningCount } = collectPlanChecks(
    plan,
    board,
    releaseSafety,
    partOf
  );
  const skins = (plan.holding ?? []).filter(h => h.how === 'skin');
  const hasIssues = problemCount > 0 || warningCount > 0;

  // Safety rule failures always show; only the "passed" / "moves pass" summary is suppressed while the layout is blocked.
  const statusLine =
    failed.length > 0 ? (
      failed.map(s => (
        <NoteRow key={s} tone="problem">
          {s}
        </NoteRow>
      ))
    ) : !checked || planBlock(board) ? null : (board.timeline ?? []).some(e => e.kind === 'loose') ? (
      // Parts cut loose as the user chose: only the moves passed.
      <p className="text-xs text-muted-foreground">The moves pass the safety checks, but nothing holds the parts: {kMoves}</p>
    ) : uncut.length ? (
      <p className="text-xs text-muted-foreground">
        The moves pass the safety checks, but not everything drawn gets cut (see above): {kMoves}
      </p>
    ) : (
      <p className="flex items-start gap-2 text-[13px] text-emerald-700 dark:text-emerald-400">
        <ShieldCheck aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 flex-1">Safety checks passed: {kMoves}</span>
      </p>
    );

  const skinNote =
    skins.length > 0 && plan.taped ? (
      <p className="text-xs text-muted-foreground">
        Every outline stops {plan.skin ?? 1} mm above the bottom, so the parts stay on the tape while the board is cut. The last program,
        “Cut the parts free”, cuts the skin for all parts together, smallest first.
      </p>
    ) : skins.length > 0 && !plan.taped ? (
      <p className="text-xs text-muted-foreground">
        Every part keeps a {plan.skin ?? 1} mm bottom skin, so nothing comes loose while the board is cut. At the machine, the “Cut the
        parts free” step cuts {skins.length === 1 ? 'it' : 'them'} free one at a time.
      </p>
    ) : null;

  if (!hasIssues) {
    if (!statusLine && !skinNote) return null;
    return (
      <div className="flex flex-col gap-2 border-t pt-3 text-[13px]">
        {skinNote}
        {statusLine}
      </div>
    );
  }

  const summaryParts = [
    problemCount > 0 && `${problemCount} ${problemCount === 1 ? 'problem' : 'problems'}`,
    warningCount > 0 && `${warningCount} ${warningCount === 1 ? 'warning' : 'warnings'}`,
  ].filter(Boolean);

  return (
    <details
      key={`${boardKey ?? 'board'}:${problemCount > 0 ? 'problem' : 'warn'}`}
      open
      className={cn(
        'group rounded-lg border text-[13px]',
        problemCount > 0 ? 'border-destructive/35 bg-destructive/[0.04]' : 'border-amber-500/30 bg-amber-500/[0.04]'
      )}>
      <summary className="flex max-sm:min-h-10 cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-xs font-medium select-none [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90" />
        <AlertTriangle
          aria-hidden
          className={cn('size-3.5 shrink-0', problemCount > 0 ? 'text-destructive' : 'text-amber-600 dark:text-amber-400')}
        />
        <span>Checks</span>
        <span className={cn('ml-auto tabular-nums', problemCount > 0 ? 'text-destructive' : 'text-amber-700 dark:text-amber-400')}>
          {summaryParts.join(' · ')}
        </span>
      </summary>
      <div className="flex flex-col gap-2.5 border-t border-border/50 px-3 py-2.5">
        {looseTabs.map(h => (
          <NoteRow key={h.id ?? h.part} tone="problem">
            <span>
              {h.part}: {h.anchored === 0 ? 'none' : `only ${h.anchored}`} of its {h.tabs.length} tabs would hold it, so it would come
              loose. On the Boards step, widen the gap or margin between parts, switch the board to a bottom skin, or use a smaller bit.
            </span>
            {onOpenSettings && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="mt-1 block text-xs font-medium underline underline-offset-2 hover:opacity-80">
                Change bit in Settings
              </button>
            )}
          </NoteRow>
        ))}
        {holdClashCount > 0 && (
          <NoteRow tone="problem">
            {holdClashCount === 1 ? 'A screw or clamp is' : `${holdClashCount} screws or clamps are`} in the bit’s way or on a part (red on
            the board). On the Boards step, drag {holdClashCount === 1 ? 'it' : 'them'} into the waste.
          </NoteRow>
        )}
        {timeline.map(note => (
          <GroupedNoteRow key={note.key} note={note} onOpenSettings={onOpenSettings} />
        ))}
        {skinNote}
        {uncut.map(w => (
          <p key={w} className="flex items-start gap-2 leading-snug break-words text-amber-700 dark:text-amber-400" data-uncut>
            <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" /> {w}
          </p>
        ))}
        {statusLine}
        {looseHoles.map(h => (
          <div key={`${h.partId}/${h.hole}`} className="flex items-start gap-2 text-amber-700 dark:text-amber-400" data-loose-hole>
            <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5 break-words">
              <p className="leading-snug">
                {h.name}: the {+h.size.toFixed(0)} mm piece in a through hole comes loose on the last pass and can catch the bit. Tape it,
                screw it down, or clear it.
              </p>
              {canClearHole(h.partId) && (
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => onClearHole(h.partId, h.hole)}>
                  Clear it, about +{h.addMinutes.toFixed(1)} min
                </Button>
              )}
            </div>
          </div>
        ))}
        {warnings.map(note => (
          <GroupedNoteRow key={note.key} note={note} onOpenSettings={onOpenSettings} />
        ))}
      </div>
    </details>
  );
}

function GroupedNoteRow({ note, onOpenSettings }: { note: GroupedNote; onOpenSettings?: () => void }) {
  return (
    <NoteRow tone={note.block ? 'problem' : 'warning'}>
      <span>{note.message}</span>
      {note.parts.length > 0 && <span className="mt-0.5 block text-xs text-muted-foreground">{note.parts.join(' · ')}</span>}
      {note.action === 'settings' && onOpenSettings && (
        <button
          type="button"
          onClick={onOpenSettings}
          className="mt-1 inline-block text-xs font-medium underline underline-offset-2 hover:opacity-80">
          Change bit in Settings
        </button>
      )}
    </NoteRow>
  );
}

function NoteRow({ tone, children }: { tone: 'problem' | 'warning'; children: React.ReactNode }) {
  return (
    <div
      className={cn('flex items-start gap-2 leading-snug', tone === 'problem' ? 'text-destructive' : 'text-amber-700 dark:text-amber-400')}>
      <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <div className="min-w-0 flex-1 break-words">{children}</div>
    </div>
  );
}
