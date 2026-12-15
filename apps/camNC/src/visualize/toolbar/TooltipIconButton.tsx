import { cn } from '@/lib/utils';
import { Button } from '@wbcnc/ui/components/button';
import { allowCmdOnMac, Kbd } from '@wbcnc/ui/components/kbd';
import { Tooltip, TooltipContent, TooltipTrigger } from '@wbcnc/ui/components/tooltip';
import { useHotkeys } from 'react-hotkeys-hook';
import { isCadEditorActive } from '@wbcnc/cad-editor/keyboardOwnership';

export function TooltipIconButton({
  label,
  icon,
  shortcut,
  onClick,
  className,
  ...props
}: {
  label: string;
  icon: React.ReactNode;
  shortcut?: string;
  onClick?: () => void;
} & Omit<React.ComponentProps<typeof Button>, 'onClick'>) {
  const resolvedShortcut = allowCmdOnMac(shortcut ?? '');
  useHotkeys(
    resolvedShortcut,
    () => {
      if (!isCadEditorActive()) onClick?.();
    },
    { enabled: Boolean(shortcut && onClick), preventDefault: true }
  );

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* Disabled buttons don't receive pointer events, so the wrapper keeps tooltips reachable if disabled. */}
        <span className="inline-flex">
          <Button
            {...props}
            type={props.type ?? 'button'}
            onClick={onClick}
            aria-label={label}
            variant={props.variant ?? 'ghost'}
            size={props.size ?? 'sm'}
            className={cn('min-w-8 h-9 px-2.5 [&_svg:not([class*=size-])]:size-4', className)}>
            {icon}
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <div className="flex items-center gap-2">
          {label} {resolvedShortcut && <Kbd shortcut={resolvedShortcut} />}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}
