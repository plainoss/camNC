import { cn } from '@wbcnc/ui/lib/utils';

export type BoardsMobileView = 'drawing' | 'panel';

/**
 * Phone-only (< sm) quick-jump tabs between the board drawing and the inspector/layout panel. Both sections remain
 * rendered and visible in stacked flow so every control stays reachable without hiding either panel.
 */
export function BoardsMobileTabs({
  view,
  panelLabel,
  onChange,
}: {
  view: BoardsMobileView;
  panelLabel: string;
  onChange: (next: BoardsMobileView) => void;
}) {
  const jump = (next: BoardsMobileView) => {
    onChange(next);
    const id = next === 'drawing' ? 'boards-drawing' : 'boards-settings';
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  return (
    <div
      role="tablist"
      aria-label="Boards view"
      className="flex shrink-0 gap-1 border-b border-outline-variant/60 bg-surface-container-low px-3 py-1.5 sm:hidden">
      {(
        [
          ['drawing', 'Drawing'],
          ['panel', panelLabel],
        ] as const
      ).map(([id, label]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={view === id}
          onClick={() => jump(id)}
          className={cn(
            'min-h-7 rounded-full px-3 py-1 text-xs transition-colors',
            view === id ? 'bg-secondary-container font-medium text-on-secondary-container' : 'text-on-surface-variant hover:bg-on-surface/8'
          )}>
          {label}
        </button>
      ))}
    </div>
  );
}
