import { Button } from '@wbcnc/ui/components/button';
import { Kbd } from '@wbcnc/ui/components/kbd';
import { Tooltip, TooltipContent, TooltipTrigger } from '@wbcnc/ui/components/tooltip';
import { cn } from '@wbcnc/ui/lib/utils';
import { useHotkeys } from 'react-hotkeys-hook';
import { kViews, ViewMode, kViewModes } from '../viewModes';

function ViewButton({
  view,
  active,
  disabled,
  onSelect,
}: {
  view: ViewMode;
  active: boolean;
  disabled: boolean;
  onSelect: (view: ViewMode) => void;
}) {
  const { label, name, shortcut } = kViews[view];
  useHotkeys(shortcut, () => onSelect(view), { enabled: !disabled, preventDefault: true });
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* Disabled buttons don't receive pointer events, the wrapper keeps the tooltip working. */}
        <span className="inline-flex">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label={name}
            aria-pressed={active}
            disabled={disabled}
            onClick={() => onSelect(view)}
            className={cn(
              'h-7 min-w-0 rounded-full px-3 text-xs font-medium transition-colors',
              active
                ? 'bg-surface-container-lowest text-primary shadow-elevation-1 hover:bg-surface-container-lowest dark:bg-secondary-container dark:text-on-secondary-container dark:shadow-none dark:hover:bg-secondary-container'
                : 'text-on-surface-variant hover:bg-on-surface/8 hover:text-on-surface'
            )}>
            {label}
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <div className="flex items-center gap-2">
          {disabled ? `${name}: open a gcode file first` : name} <Kbd shortcut={shortcut} />
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

/** Segmented control switching between the camera top view and the 3D depth views of the same canvas. */
export function ViewSwitcher({
  view,
  hasToolpath,
  onSelect,
}: {
  view: ViewMode;
  hasToolpath: boolean;
  onSelect: (view: ViewMode) => void;
}) {
  return (
    <div
      className="flex items-center gap-0.5 rounded-full border border-outline-variant/50 bg-surface-container-high p-0.5"
      role="group"
      aria-label="View">
      {kViewModes.map(v => (
        <ViewButton key={v} view={v} active={view === v} disabled={v !== 'top' && !hasToolpath} onSelect={onSelect} />
      ))}
    </div>
  );
}
