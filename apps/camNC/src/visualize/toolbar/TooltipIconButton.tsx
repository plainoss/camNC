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

  const coarsePointer = typeof window !== 'undefined' && !!window.matchMedia?.('(hover: none), (pointer: coarse)').matches;
  const button = (
    <Button
      type="button"
      {...props}
      onClick={onClick}
      aria-label={label}
      variant="outline"
      size="sm"
      className={cn(
        'min-w-8 h-10 border-border/70 bg-background/70 hover:bg-muted/80 dark:border-white/15 dark:bg-white/5 dark:hover:bg-white/15 [&_svg:not([class*=size-])]:size-4',
        className
      )}>
      {icon}
    </Button>
  );

  if (coarsePointer) return button;

  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent>
        <div className="flex items-center gap-2">
          {label} {resolvedShortcut && <Kbd shortcut={resolvedShortcut} />}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}
