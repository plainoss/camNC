import { useEffect, useRef, useState } from 'react';
import { cn } from '@wbcnc/ui/lib/utils';
import type { BoardNest } from '../boards';

/** A size dragged to lands on whole 10 mm (Shift: 1 mm). */
const kSnap = 10;
/** Within this many px of the size where every part just fits, a size dragged to lands on it. */
const kTightSnap = 14;
/** No board comes out smaller than this, mm. */
const kLeast = 50;

type Grip = 'w' | 'h' | 'wh';
/** The sizes where every part just fits, on the sides being dragged. */
export type TightSizes = { w?: number | null; h?: number | null };

/** The grips stand this far (px) off the edge they move, past the clamps' bodies, so they never cover a clamp. */
const kGripOff = 10;

/**
 * What's edited directly on the selected board's drawing: its size by the handles on its right and bottom edge (the upper left
 * corner stays, XY zero goes with the bottom edge), the dotted margin outline, and the "Apply spacing to all boards" offer
 * after editing margin or gap (from either the CAD callout or the sidebar).
 */
export function BoardOverlay({
  nest,
  pxPerMm,
  padPx,
  machine,
  overflow,
  showOffer,
  onDismissOffer,
  tight,
  onResize,
  onDraft,
  onApplyAll,
}: {
  nest: BoardNest;
  pxPerMm: number;
  /** From the drawing's corner to the board's. */
  padPx: number;
  machine?: { w: number; h: number };
  /** True when reducing edge margin fixes this board's overflow (highlights the margin line in destructive color). */
  overflow?: boolean;
  /** Show the "Apply spacing to all boards" offer toolbar above the board. */
  showOffer?: boolean;
  onDismissOffer?: () => void;
  /** Worked out when an edge is picked up. */
  tight: (grip: Grip) => TightSizes;
  onResize: (w: number, h: number) => void;
  /** The size being dragged to; null: none any more. */
  onDraft: (size: { w: number; h: number } | null) => void;
  /** Apply this board's setup (margin, gap, holding) to all uncut boards, optionally re-laying out from scratch. */
  onApplyAll?: (relayout: boolean) => void;
}) {
  const { w, h } = nest.board;
  const [draft, setDraft] = useState<{ w: number; h: number } | null>(null);
  const offerRef = useRef<HTMLDivElement>(null);
  const start = useRef<{ grip: Grip; x: number; y: number; w: number; h: number; tight: TightSizes } | null>(null);
  const px = (mm: number) => mm * pxPerMm;
  const right = padPx + px(w);
  const bottom = padPx + px(h);

  useEffect(() => {
    if (!showOffer) return;
    const down = (e: PointerEvent) => {
      const target = e.target as Element | null;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest('[data-cad-callout-editor]') && !active.contains(target)) active.blur();
      const boardEl = offerRef.current?.closest('[data-board-drawing]');
      const onOwnCallout = target?.closest?.('[data-cad-callout],[data-cad-callout-editor]');
      if (offerRef.current?.contains(target) || (onOwnCallout && boardEl?.contains(onOwnCallout))) return;
      onDismissOffer?.();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onDismissOffer?.();
    };
    document.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key);
    };
  }, [showOffer, onDismissOffer]);

  /** On the machine, either way round, as a board may lie on it. */
  const fits = (s: { w: number; h: number }) =>
    !machine || (s.w <= machine.w && s.h <= machine.h) || (s.w <= machine.h && s.h <= machine.w);

  const handle = (grip: Grip) => ({
    'data-resize': grip,
    'aria-hidden': true,
    onPointerDown: (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
      start.current = { grip, x: e.clientX, y: e.clientY, w, h, tight: tight(grip) };
    },
    onPointerMove: (e: React.PointerEvent) => {
      const s = start.current;
      if (!s) return;
      const step = e.shiftKey ? 1 : kSnap;
      const to = (from: number, by: number, near?: number | null) => {
        const v = Math.max(kLeast, Math.round((from + by / pxPerMm) / step) * step);
        return !e.shiftKey && near && Math.abs(near - v) * pxPerMm < kTightSnap ? near : v;
      };
      const next = {
        w: s.grip === 'h' ? s.w : to(s.w, e.clientX - s.x, s.tight.w),
        h: s.grip === 'w' ? s.h : to(s.h, e.clientY - s.y, s.tight.h),
      };
      if (next.w === (draft ?? s).w && next.h === (draft ?? s).h) return;
      // Past the machine it stops growing, where it was; a board that's already too big can still shrink.
      if ((next.w > (draft ?? s).w || next.h > (draft ?? s).h) && !fits(next)) return;
      setDraft(next);
      onDraft(next);
    },
    onPointerUp: (e: React.PointerEvent) => {
      const s = start.current;
      if (!s) return;
      e.stopPropagation();
      start.current = null;
      setDraft(null);
      if (draft && (draft.w !== s.w || draft.h !== s.h)) onResize(draft.w, draft.h);
      onDraft(null);
    },
    onPointerCancel: () => {
      start.current = null;
      setDraft(null);
      onDraft(null);
    },
    onClick: (e: React.MouseEvent) => e.stopPropagation(),
  });

  const innerW = Math.max(0, px(w - 2 * nest.margin));
  const innerH = Math.max(0, px(h - 2 * nest.margin));

  return (
    <div data-board-overlay className="pointer-events-none absolute inset-0 *:pointer-events-auto">
      {/* The edge margin, inside which the parts go. Always drawn so the CAD leader dot clearly anchors to it. */}
      {!draft && (
        <div
          data-margin-line
          className={cn('!pointer-events-none absolute border border-dotted', overflow ? 'border-destructive' : 'border-primary/70')}
          style={{
            left: padPx + Math.min(px(nest.margin), px(w) / 2),
            top: padPx + Math.min(px(nest.margin), px(h) / 2),
            width: innerW,
            height: innerH,
          }}
        />
      )}
      {draft && start.current?.tight.w && (
        <div
          data-tight="w"
          className="!pointer-events-none absolute border-l border-dashed border-emerald-500"
          style={{ left: padPx + px(start.current.tight.w), top: padPx - 24, height: px(h) + 72 }}>
          <span className="absolute top-full ml-1 whitespace-nowrap text-[11px] text-emerald-600 dark:text-emerald-400">
            Every part fits down to {start.current.tight.w}
          </span>
        </div>
      )}
      {draft && start.current?.tight.h && (
        <div
          data-tight="h"
          className="!pointer-events-none absolute border-t border-dashed border-emerald-500"
          style={{ top: padPx + px(start.current.tight.h), left: padPx - 24, width: px(w) + 72 }}>
          <span className="absolute left-full ml-1 -translate-y-1/2 whitespace-nowrap text-[11px] text-emerald-600 dark:text-emerald-400">
            Every part fits down to {start.current.tight.h}
          </span>
        </div>
      )}
      {!draft && showOffer && onApplyAll && (
        <div
          ref={offerRef}
          role="toolbar"
          aria-label="Apply spacing to all boards"
          data-spacing-offer
          // Anchor above BoardLabel (+28 px, ~18 px tall) so the offer never covers `edge X mm` or parts at any zoom level.
          style={{ left: padPx, bottom: `calc(100% - ${padPx}px + 52px)` }}
          className="absolute z-20 flex w-max max-sm:max-w-[calc(100vw-32px)] max-sm:flex-wrap flex-nowrap items-center gap-1.5 rounded-lg border bg-background px-2 py-1 text-xs shadow-lg">
          <span className="font-mono text-[11px] whitespace-nowrap text-muted-foreground">
            margin {+nest.margin.toFixed(1)} · gap {+nest.gap.toFixed(1)} mm:
          </span>
          <button
            type="button"
            onClick={() => {
              onDismissOffer?.();
              onApplyAll(true);
            }}
            className="rounded border border-primary/50 bg-primary/10 px-1.5 py-0.5 font-medium whitespace-nowrap text-primary hover:border-primary hover:bg-primary/20">
            Apply to all boards & re-layout
          </button>
          <button
            type="button"
            onClick={() => {
              onDismissOffer?.();
              onApplyAll(false);
            }}
            className="rounded border bg-muted/40 px-1.5 py-0.5 whitespace-nowrap text-primary hover:border-primary">
            Apply to all boards
          </button>
        </div>
      )}
      <div
        {...handle('w')}
        title="Drag to change the board's width"
        className="absolute h-9 w-1.5 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize touch-none rounded-full bg-primary ring-1 ring-background"
        style={{ left: right + kGripOff, top: padPx + px(h) / 2 }}
      />
      <div
        {...handle('h')}
        title="Drag to change the board's height"
        className="absolute h-1.5 w-9 -translate-x-1/2 -translate-y-1/2 cursor-ns-resize touch-none rounded-full bg-primary ring-1 ring-background"
        style={{ left: padPx + px(w) / 2, top: bottom + kGripOff }}
      />
      <div
        {...handle('wh')}
        title="Drag to change the board's size"
        className="absolute size-3 -translate-x-1/2 -translate-y-1/2 cursor-nwse-resize touch-none rounded-full bg-primary ring-1 ring-background"
        style={{ left: right + kGripOff, top: bottom + kGripOff }}
      />
    </div>
  );
}
