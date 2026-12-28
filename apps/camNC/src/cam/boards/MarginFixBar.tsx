import { AlertTriangle } from 'lucide-react';
import type { BoardMarginFix } from './marginFix';

const fmt = (v: number) => `${+v.toFixed(1)}`;

/**
 * Live overflow bar shown in both "All boards" and focused board views whenever a fixed-size board overflows because of
 * its edge margin, offering a 1-click margin fix (and a bottom-skin switch when tabs lose their outer strip).
 */
export function MarginFixBar({
  fixes,
  onSetMargin,
  onUseSkin,
}: {
  fixes: BoardMarginFix[];
  onSetMargin: (boardId: string, margin: number) => void;
  onUseSkin: (boardId: string, margin: number) => void;
}) {
  if (!fixes.length) return null;
  return (
    <div
      data-margin-fix-bar
      role="status"
      aria-live="polite"
      className="flex shrink-0 flex-col border-b border-amber-500/45 bg-amber-500/12">
      {fixes.map(fix => (
        <div
          key={fix.boardId}
          className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-xs text-amber-900 dark:text-amber-200">
          <div className="flex min-w-0 items-start gap-1.5">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
            <span>
              <strong>Board {fix.name}</strong> doesn’t fit{' '}
              <span className="font-mono whitespace-nowrap">
                {fmt(fix.w)} × {fmt(fix.h)}
              </span>{' '}
              at edge margin <span className="font-mono whitespace-nowrap">{fmt(fix.currentMargin)} mm</span> — max is{' '}
              <strong className="font-mono whitespace-nowrap">{fmt(fix.maxMargin)} mm</strong>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => onSetMargin(fix.boardId, fix.maxMargin)}
              className="h-6 rounded-full border border-amber-600/70 bg-amber-500/15 px-2.5 text-[11.5px] font-semibold whitespace-nowrap text-amber-950 transition-colors hover:bg-amber-500/25 dark:border-amber-400/70 dark:text-amber-100">
              Set margin {fmt(fix.maxMargin)} mm
            </button>
            {fix.tabsRisk && (
              <button
                type="button"
                onClick={() => onUseSkin(fix.boardId, fix.maxMargin)}
                className="h-6 rounded-full border border-amber-600/70 bg-amber-500/15 px-2.5 text-[11.5px] font-semibold whitespace-nowrap text-amber-950 transition-colors hover:bg-amber-500/25 dark:border-amber-400/70 dark:text-amber-100">
                Use bottom skin
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
