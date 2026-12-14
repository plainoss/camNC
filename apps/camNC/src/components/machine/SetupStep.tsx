import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { cn } from '@wbcnc/ui/lib/utils';
import { AlertTriangle, Check, ChevronDown, ChevronRight } from 'lucide-react';
import { useEffect, useState } from 'react';

export type StepState = 'done' | 'todo' | 'warn';

function StepIcon({ state, n }: { state: StepState; n?: number }) {
  if (state === 'done')
    return (
      <span className="grid size-5 shrink-0 place-items-center rounded-full bg-green-600 text-white" aria-label="Done">
        <Check className="size-3" strokeWidth={3} />
      </span>
    );
  if (state === 'warn') return <AlertTriangle aria-label="To do" className="size-5 shrink-0 text-amber-500" />;
  return (
    <span
      aria-label="To do"
      className="grid size-5 shrink-0 place-items-center rounded-full border-[1.5px] border-primary text-[11px] font-semibold text-primary">
      {n ?? ''}
    </span>
  );
}

/** A step's check with a small menu: what's already done from before needn't be done again. */
export function DoneMenu({
  done,
  label,
  onChange,
  disabled,
  triggerClassName,
  children,
}: {
  done: boolean;
  /** Names the step for screen readers. */
  label: string;
  onChange: (done: boolean) => void;
  disabled?: boolean;
  triggerClassName?: string;
  children: React.ReactNode;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={disabled}
        aria-label={`${label}: ${done ? 'done' : 'not done'}, options`}
        className={cn(
          'inline-flex shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50',
          triggerClassName
        )}>
        {children}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onClick={() => onChange(!done)}>{done ? 'Mark as not done' : 'Already done before'}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * One step of getting a job ready, as a row: done steps fold to their title and a one-line summary, the others show
 * what to do. A click on the title folds or unfolds it either way.
 */
export function SetupStep({
  state: stepState,
  title,
  summary,
  action,
  n,
  children,
  label,
  startFolded = false,
  markable = false,
}: {
  state: StepState;
  title: React.ReactNode;
  /** Beside the title, e.g. what was set: "8.3 mm", "4 of 4". */
  summary?: React.ReactNode;
  /** A button beside the title that works folded too. */
  action?: React.ReactNode;
  /** Number shown in the circle of a step to do. */
  n?: number;
  /** Accessible name of the step, when the title isn't plain text. */
  label?: string;
  /** A step to do that's already known by heart: its title is enough until asked for more. */
  startFolded?: boolean;
  /** The check has a menu to mark the step as done before. Only for this view of it: give the step a `key` per job step. */
  markable?: boolean;
  children?: React.ReactNode;
}) {
  const [marked, setMarked] = useState(false);
  const state = marked ? 'done' : stepState;
  const opensByItself = state !== 'done' && !startFolded;
  const [open, setOpen] = useState(opensByItself);
  // A step that gets done folds; one that needs doing again opens.
  useEffect(() => setOpen(opensByItself), [opensByItself]);
  const foldable = !!children;
  return (
    <section
      aria-label={label ?? (typeof title === 'string' ? title : undefined)}
      className={cn('flex flex-col gap-2 rounded-lg border px-3 py-2', open && state !== 'done' && 'border-primary/30 bg-primary/[0.03]')}>
      <div className="flex min-h-7 flex-row items-center gap-2.5">
        {markable ? (
          <DoneMenu
            done={marked}
            label={label ?? 'Step'}
            onChange={setMarked}
            triggerClassName={cn(
              'h-7 max-sm:h-9 gap-1 border px-1.5 shadow-2xs hover:bg-muted',
              state === 'done'
                ? 'border-green-500/40 bg-green-500/10 text-green-600 dark:text-green-400'
                : 'border-border/80 bg-background text-foreground'
            )}>
            {state === 'done' ? (
              <Check className="size-3.5" aria-label="Done" />
            ) : state === 'warn' ? (
              <AlertTriangle className="size-3.5 text-amber-500" aria-label="To do" />
            ) : (
              <span
                aria-label="To do"
                className={cn(
                  'inline-flex items-center justify-center',
                  n !== undefined ? 'text-[11px] font-semibold text-primary' : 'size-2 rounded-full bg-primary/80'
                )}>
                {n ?? ''}
              </span>
            )}
            <ChevronDown className="size-3 opacity-60" aria-hidden />
          </DoneMenu>
        ) : (
          <StepIcon state={state} n={n} />
        )}
        <button
          type="button"
          disabled={!foldable}
          aria-expanded={foldable ? open : undefined}
          onClick={() => setOpen(o => !o)}
          className="flex min-w-0 flex-1 flex-row flex-wrap items-center gap-x-2 gap-y-0.5 text-left text-sm disabled:cursor-default">
          <span className="font-medium">{title}</span>
          {summary && <span className="text-xs text-muted-foreground">{summary}</span>}
          {foldable && (
            <ChevronRight className={cn('ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
          )}
        </button>
        {action}
      </div>
      {foldable && open && <div className="flex min-w-0 flex-col gap-1.5 pb-0.5 pl-7.5 text-[13px] break-words">{children}</div>}
    </section>
  );
}
