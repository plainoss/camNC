import type { FlipRegistration, HoleMiddle } from '@wbcnc/cam';
import { Button } from '@wbcnc/ui/components/button';
import { Label } from '@wbcnc/ui/components/label';
import { Input } from '@wbcnc/ui/components/input';
import { useEffect, useState } from 'react';
import { cn } from '@wbcnc/ui/lib/utils';
import { ChevronRight } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@wbcnc/ui/components/select';
import {
  boardLabel,
  fixtureCount,
  isCut,
  kRetentionLabels,
  type BoardNest,
  type BoardV1,
  type Retention,
  type RotationPolicy,
  type StockBoardV1,
} from '../boards';
import { Hint } from '../Hint';
import { NumberField } from './NumberField';

const fmt = (v: number) => `${+v.toFixed(1)}`;

const kRetentionNotes: Record<Retention, string> = {
  tabs: 'Small bridges hold each part. A part where tabs can’t hold turns red and blocks the job until you move it or switch to bottom skin.',
  skin: 'Every outline stops a thin skin above the board’s bottom. At the machine, a last program cuts the parts free and, on one-sided boards, trims their walls to size. On tape, it cuts them all together.',
  none: 'Each part is free once its outline is cut through. Fine for big, heavy parts; small ones can be thrown.',
};

const kRotationOptions: { value: RotationPolicy; label: string; hint: string }[] = [
  { value: 'grain', label: '0° / 180° (Grain)', hint: 'Flips 180° only, keeping wood grain aligned.' },
  { value: 'cardinal', label: '90° steps', hint: 'Allows 0°, 90°, 180°, and 270° (for plywood, MDF, or acrylic).' },
  { value: 'free', label: '45° steps', hint: 'Allows 45° increments for tighter packing of angled or curved shapes.' },
  { value: 'none', label: 'Locked (0°)', hint: 'Keeps every part at its original CAD orientation.' },
];

const kFlipLabels: Record<FlipRegistration | 'off', string> = {
  off: 'No second side',
  camera: 'Turn over, re-align with the camera',
  dowels: 'Turn over onto dowel pins',
  fence: 'Turn over against a fence and stop',
};

const kFlipHints: Record<FlipRegistration | 'off', string> = {
  off: 'Features on the parts’ undersides are not cut.',
  camera:
    'After side A, turn the board over top to bottom and drag its outline onto it in the camera view again, as for side A. Good for most jobs.',
  dowels:
    'Side A drills pin holes through the board into the spoilboard. Turn the board over onto the pins: side B lines up exactly. Best for precise two-sided parts.',
  fence:
    'Push the board against a fence on the left and a stop at the front, for both sides. Side B is mirrored about the board’s height: measure it, and enter it as the board’s size.',
};

/** The board's name: typed over where it stands; a name that can't be stays in the field until it's fixed (or Escape). */
function BoardName({ board, onRename }: { board: BoardV1; onRename: (name: string) => boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  useEffect(() => setDraft(null), [board.id]);
  const take = () => {
    if (draft === null) return;
    const name = draft.trim();
    if (name === board.name || name === boardLabel(board) || onRename(name)) setDraft(null);
  };
  return (
    <Input
      id="board-name"
      aria-label="Board name"
      autoComplete="off"
      className="h-7 max-sm:h-10 min-w-0 flex-1 rounded-none border-0 border-b border-dashed border-muted-foreground/60 bg-transparent px-0.5 text-[14px] font-semibold shadow-none focus-visible:border-solid focus-visible:border-primary focus-visible:ring-0 dark:bg-transparent"
      value={draft ?? boardLabel(board)}
      onFocus={e => e.target.select()}
      onChange={e => setDraft(e.target.value)}
      onBlur={take}
      onKeyDown={e => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') setDraft(null);
      }}
    />
  );
}

/** What happens to the middles of the board's through holes; they are chosen on the drawing. */
function HoleMiddlesSummary({ middles }: { middles: HoleMiddle[] }) {
  const cleared = middles.filter(m => m.state === 'cleared');
  const loose = middles.filter(m => m.state === 'loose').length;
  return (
    <section aria-label="Middle of holes" className="flex flex-col gap-0.5 text-[13px]" data-hole-summary>
      <h3 className="mb-1 font-semibold">Middle of holes</h3>
      {cleared.length > 0 && (
        <p>
          {cleared.length} cleared, about +{cleared.reduce((t, m) => t + m.addMinutes, 0).toFixed(1)} min
        </p>
      )}
      {loose > 0 && (
        <p className="text-amber-700 dark:text-amber-400">
          {loose} {loose === 1 ? 'comes' : 'come'} loose: tape, screw, or clear
        </p>
      )}
      <p className="text-xs text-muted-foreground">Click a hole on the drawing to change it. Quick ones are cleared by themselves.</p>
    </section>
  );
}

/**
 * The selected board's settings (`This board` section in the unified sidebar). Spacing (`Edge margin`, `Gap between parts`),
 * dimensions (`Width (mm)`, `Height (mm)`), holding, retention, rotation, and in-hole nesting stay visible regardless of
 * whether the table is zoomed to "All boards" or a single board. Job-wide settings (bottom skin, stock list, objective)
 * live in `LayoutPanel` right below it.
 */
export function BoardInspector({
  board,
  nest,
  stock,
  onChange,
  onSpacingCommit,
  onRelayout,
  onDelete,
  onRotation,
  onAllowInHole,
  flip,
  onRename,
  verdict,
  minGap = 0,
  overflow,
  holeMiddles,
}: {
  /** The board's second side as in effect (see `flipOf`); undefined when no part needs one and none was chosen. */
  flip?: FlipRegistration | 'off';
  board: BoardV1;
  nest: BoardNest;
  stock: StockBoardV1[];
  onChange: (b: BoardV1) => void;
  /** Called when margin or gap is committed from the sidebar so the "Apply to all boards" offer can appear. */
  onSpacingCommit?: (patch: { margin?: number; gap?: number }) => void;
  /** Nest this board's parts afresh, moving only as far as its fixtures need. */
  onRelayout?: () => void;
  onDelete?: () => void;
  onRotation?: (rotation: RotationPolicy) => void;
  onAllowInHole?: (allowInHole: boolean) => void;
  /** A new name for it; false: it can't have that one (and has been told why). */
  onRename?: (name: string) => boolean;
  /** What holds the board, in a word, and what that means. */
  verdict?: { tone: 'ok' | 'warn' | 'none'; text: string };
  /** Minimum allowed gap between parts (the job's bit diameter, mm). */
  minGap?: number;
  /** True when non-set-aside parts don't fit on this fixed board (highlights Edge margin). */
  overflow?: boolean;
  /** The pieces in the middle of its through holes. */
  holeMiddles?: HoleMiddle[];
}) {
  const matching = stock.filter(s => +s.thickness.toFixed(1) === board.thickness);
  const sizeValue = board.size.fit
    ? 'fit'
    : (matching.find(s => !board.size.fit && s.w === board.size.w && s.h === board.size.h)?.id ?? 'custom');
  const tabs = board.retention === 'tabs';
  const taped = !!board.taped;
  const held = fixtureCount(board.fixtures);
  const cut = isCut(board);
  const emptyFit = board.size.fit && !nest.placements.length;
  const rotation: RotationPolicy = board.rotation ?? 'grain';
  const canInHole = !!board.taped || board.retention === 'none';
  const allowInHole = canInHole && (board.allowInHole ?? true);

  return (
    <section
      aria-label={`${boardLabel(board)} settings`}
      className="flex flex-col gap-3 rounded-[12px] border border-outline-variant/60 bg-surface-container/60 p-3">
      <div className="flex items-center gap-1.5">
        {onRename ? (
          <BoardName board={board} onRename={onRename} />
        ) : (
          <h2 className="grow truncate text-[14px] font-semibold">{boardLabel(board)}</h2>
        )}
        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium whitespace-nowrap text-muted-foreground">
          This board
        </span>
      </div>

      {/* Key spacing & board dimensions always visible — never hidden behind a view switch or < 240px zoom */}
      <div className="grid grid-cols-2 gap-2">
        <NumberField
          id="board-margin"
          label="Edge margin"
          side="left"
          hint="Free border inside the board edge, so the outline cut and its lead-in stay on the board: about the bit plus 2 mm, more with tabs."
          value={nest.margin}
          min={0}
          invalid={overflow}
          disabled={cut}
          onCommit={margin => (onSpacingCommit ? onSpacingCommit({ margin }) : onChange({ ...board, margin }))}
        />
        <NumberField
          id="board-gap"
          label="Gap between parts"
          side="left"
          hint="Space between parts, so neighbouring outline cuts never meet. At least the bit; with tabs, room for a strip of stock that holds them."
          value={nest.gap}
          min={minGap}
          disabled={cut}
          onCommit={gap => (onSpacingCommit ? onSpacingCommit({ gap }) : onChange({ ...board, gap }))}
        />
        {/* Prefixed inspector- so queries for the focused heading's #board-w / #board-h ([id^="board-"]) stay unique. */}
        <NumberField
          id="inspector-board-w"
          label="Width (mm)"
          side="left"
          value={nest.board.w}
          min={10}
          empty={emptyFit}
          disabled={cut}
          onCommit={w => onChange({ ...board, size: { fit: false, w, h: emptyFit ? w : nest.board.h } })}
        />
        <NumberField
          id="inspector-board-h"
          label="Height (mm)"
          side="left"
          value={nest.board.h}
          min={10}
          empty={emptyFit}
          disabled={cut}
          onCommit={h => onChange({ ...board, size: { fit: false, w: emptyFit ? h : nest.board.w, h } })}
        />
      </div>

      {onRelayout && board.items.length > 0 && (
        <Hint text="Back to the tight nest, moved only as far as the fixtures need. On “Fit to parts” the board gets as small as it can. Parts you placed by hand may move.">
          <Button size="sm" variant="outline" className="w-full max-sm:h-10" onClick={onRelayout}>
            Tighten layout
          </Button>
        </Hint>
      )}

      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1 text-xs font-semibold">Board held by</legend>
        <Hint text={verdict?.text ?? 'Place them on the drawing. None is fine.'} id="board-verdict-hint" side="left">
          <p
            className="flex items-center gap-2 self-start font-mono text-xs text-muted-foreground"
            data-fixture-count
            aria-describedby="board-verdict-hint">
            {verdict && (
              <span
                aria-hidden
                className={cn(
                  'size-2 shrink-0 rounded-full',
                  verdict.tone === 'ok' ? 'bg-emerald-500' : verdict.tone === 'warn' ? 'bg-amber-500' : 'bg-muted-foreground'
                )}
              />
            )}
            {held ? (taped ? `${held} and tape` : held) : taped ? 'Tape' : 'No fixtures yet'}
          </p>
        </Hint>
        <Hint
          text="Double-sided tape under the board: it stays put without fixtures. Use both if you like."
          id="board-tape-hint"
          side="left">
          <label className="flex max-sm:min-h-10 items-center gap-2 self-start text-[12.5px]">
            <input
              type="checkbox"
              checked={taped}
              onChange={e => onChange({ ...board, taped: e.target.checked })}
              aria-describedby="board-tape-hint"
              className="accent-primary"
            />
            Tape under the board
          </label>
        </Hint>
      </fieldset>

      {holeMiddles?.some(m => m.state !== 'vacuum') && <HoleMiddlesSummary middles={holeMiddles} />}

      <fieldset className="flex flex-col gap-1">
        <legend className="mb-1 text-xs font-semibold">Parts stay in place with</legend>
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {(Object.keys(kRetentionLabels) as Retention[]).map(r => (
            <label key={r} className="flex max-sm:min-h-10 items-center gap-1.5 text-[12.5px]">
              <input
                type="radio"
                name="retention"
                checked={board.retention === r}
                onChange={() => onChange({ ...board, retention: r })}
                aria-describedby="retention-note"
                className="accent-primary"
              />
              {kRetentionLabels[r]}
            </label>
          ))}
        </div>
        <Hint text="A guided program stops at each tab at the machine so you can cut it off cleanly." id="guided-tabs-hint" side="left">
          <label className="mt-0.5 flex max-sm:min-h-10 items-center gap-2 self-start text-[12.5px] has-disabled:opacity-50">
            <input
              type="checkbox"
              checked={tabs && !!board.guidedTabs}
              disabled={!tabs}
              onChange={e => onChange({ ...board, guidedTabs: e.target.checked })}
              aria-describedby="guided-tabs-hint"
              className="accent-primary"
            />
            Stop at each tab at the machine
          </label>
        </Hint>
        {/* Room for the longest note, so what's below stays where it is. */}
        <p id="retention-note" className="min-h-[48px] text-[11.5px] leading-relaxed text-muted-foreground">
          {kRetentionNotes[board.retention]}
        </p>
      </fieldset>

      <div className="flex flex-col gap-1">
        <Label htmlFor="part-rotation-policy" className="text-xs font-normal text-muted-foreground">
          Part rotation
        </Label>
        <Select value={rotation} disabled={cut || !onRotation} onValueChange={v => onRotation?.(v as RotationPolicy)}>
          <SelectTrigger id="part-rotation-policy" aria-label="Part rotation" className="h-8 w-full text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {kRotationOptions.map(opt => (
              <SelectItem key={opt.value} value={opt.value} title={opt.hint}>
                {opt.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-[11px] text-muted-foreground">{kRotationOptions.find(o => o.value === rotation)?.hint}</p>
      </div>

      <div className="flex flex-col gap-1">
        <Hint
          text={
            canInHole
              ? 'Place smaller parts inside large through-hole cutouts during nesting.'
              : 'Tape the board or choose “Nothing, I watch them” so cutout centers stay held while parts are cut inside them.'
          }
          side="left">
          <label className="flex items-center gap-2 self-start text-xs has-disabled:opacity-50">
            <input
              type="checkbox"
              checked={allowInHole}
              disabled={cut || !canInHole || !onAllowInHole}
              onChange={e => onAllowInHole?.(e.target.checked)}
              aria-label="Nest inside cutouts"
              className="accent-primary"
            />
            Nest inside cutouts
          </label>
        </Hint>
        {!canInHole && (
          <p className="text-[11px] text-muted-foreground">
            Requires tape under the board (or “Nothing, I watch them”) to hold cutout centers.
          </p>
        )}
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor="board-size" className="text-xs font-normal text-muted-foreground">
          Board size
        </Label>
        <Select
          value={sizeValue}
          onValueChange={v => {
            if (v === 'fit') onChange({ ...board, size: { fit: true } });
            else if (v === 'custom') onChange({ ...board, size: { fit: false, w: nest.board.w, h: nest.board.h } });
            const s = matching.find(x => x.id === v);
            if (s) onChange({ ...board, size: { fit: false, w: s.w, h: s.h } });
          }}>
          <SelectTrigger id="board-size" className="h-8 max-sm:h-10 w-full text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="fit">Fit to parts (grows if needed)</SelectItem>
            <SelectItem value="custom">Fixed at this size</SelectItem>
            {matching.map(s => (
              <SelectItem key={s.id} value={s.id}>
                Stock {fmt(s.w)} × {fmt(s.h)}
                {s.quantity !== undefined && ` (${s.quantity} pcs)`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <details className="group">
        <summary className="flex max-sm:min-h-10 w-full cursor-pointer list-none items-center justify-between rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted/60">
          <span>Tabs</span>
          <ChevronRight className="size-3.5 text-muted-foreground transition-transform group-open:rotate-90" />
        </summary>
        <div className="mt-2 flex flex-col gap-2">
          <div className="grid grid-cols-3 gap-2">
            <NumberField
              id="tab-w"
              label="Tab W"
              side="left"
              hint="Tab width along the edge. Wider holds the part better but leaves more to cut off."
              value={board.tabs.width}
              onCommit={width => onChange({ ...board, tabs: { ...board.tabs, width } })}
              min={1}
            />
            <NumberField
              id="tab-h"
              label="Tab H"
              side="left"
              hint="Tab height above the bottom of the board. Taller holds the part better but leaves more to cut off."
              value={board.tabs.height}
              onCommit={height => onChange({ ...board, tabs: { ...board.tabs, height } })}
              min={0.5}
            />
            <NumberField
              id="tab-n"
              label="Min #"
              side="left"
              hint="Fewest tabs on each part; long outlines get more. More tabs hold small parts steadier."
              value={board.tabs.minCount}
              onCommit={minCount => onChange({ ...board, tabs: { ...board.tabs, minCount } })}
              min={1}
              integer
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Drag a tab along its part’s outline to move it, double-click a part’s edge to add one, double-click a tab to remove it.
          </p>
          {Object.keys(board.tabsAt ?? {}).some(id => board.items.includes(id)) && (
            <Button size="sm" variant="outline" className="self-start" onClick={() => onChange({ ...board, tabsAt: undefined })}>
              Place tabs automatically again
            </Button>
          )}
        </div>
      </details>

      {flip && (
        <section className="flex flex-col gap-1.5" aria-label="Second side">
          <Label htmlFor="board-flip" className="text-xs font-semibold">
            Second side (parts’ undersides)
          </Label>
          <Select value={flip} onValueChange={v => onChange({ ...board, flip: v as FlipRegistration | 'off' })}>
            <SelectTrigger id="board-flip" className="h-8 w-full text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(kFlipLabels) as (FlipRegistration | 'off')[]).map(f => (
                <SelectItem key={f} value={f}>
                  {kFlipLabels[f]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-[11.5px] leading-relaxed text-muted-foreground">{kFlipHints[flip]}</p>
          {flip === 'dowels' && (
            <NumberField
              id="dowel-d"
              label="Dowel pin ⌀ (mm)"
              hint="The pins you have. The holes are cut to this size with the job’s bit."
              value={board.dowelDiameter ?? 6}
              onCommit={dowelDiameter => onChange({ ...board, dowelDiameter })}
              min={3}
            />
          )}
          {flip !== 'off' && !tabs && (
            <p className="text-xs text-amber-700 dark:text-amber-400">
              Turning the board over needs its parts still in it: choose Tabs above, or the cut-out parts fall out.
            </p>
          )}
        </section>
      )}

      {onDelete && (
        <Button variant="outline" size="sm" className="w-full" onClick={onDelete}>
          Delete empty board
        </Button>
      )}
    </section>
  );
}
