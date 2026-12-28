import { Button } from '@wbcnc/ui/components/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { cn } from '@wbcnc/ui/lib/utils';
import { ChevronDown, Plus } from 'lucide-react';
import { useState } from 'react';
import { Hint } from '../Hint';
import type { CamJobV1 } from '../jobDb';
import type { JobBoard } from '../useJobBoards';
import { StockList } from './StockList';
import { NumberField } from './NumberField';
import { setupDiffers, setupSummary } from './globalSetup';

/** Auto-fill's objective: value, label, what it costs. */
const kObjectives = [
  ['boards', 'Fewest boards', 'Fewer setups at the machine, may waste a bit more wood.'],
  ['wood', 'Least wood', 'Least board area, may need more boards.'],
] as const;

type NestObjectiveKey = (typeof kObjectives)[number][0];

/**
 * Job-wide settings (`All boards` · `Job-wide` section in the unified sidebar): bottom skin, auto-fill objective,
 * applying the selected board's spacing/hold setup across all uncut boards, the stock list, and job-wide actions.
 * Open by default so nothing hides behind a view switch.
 */
export function LayoutPanel({
  newBoardLabel,
  stock,
  objective,
  skin,
  onSkin,
  boards,
  selectedBoard,
  onStock,
  onObjective,
  onAutoFill,
  onRelayoutAll,
  onApplySetup,
  onNewBoard,
}: {
  newBoardLabel: string;
  stock: CamJobV1['stock'] & {};
  objective: NestObjectiveKey;
  /** The bottom skin of the job's boards (job-wide). */
  skin?: number;
  onSkin?: (skin: number) => void;
  boards?: JobBoard[];
  selectedBoard?: JobBoard;
  onStock: (stock: CamJobV1['stock'] & {}) => void;
  onObjective: (objective: NestObjectiveKey) => void;
  onAutoFill: () => void;
  onRelayoutAll: () => void;
  onApplySetup?: (relayout: boolean) => void;
  onNewBoard: () => void;
}) {
  const [open, setOpen] = useState(true);
  const differs = selectedBoard && boards && setupDiffers(selectedBoard, boards);
  return (
    <section
      aria-label="All boards settings"
      className="flex flex-col gap-3 rounded-[12px] border border-outline-variant/60 bg-surface-container/60 p-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        className="flex w-full items-center justify-between gap-2 text-left">
        <span className="text-[14px] font-semibold">All boards</span>
        <span className="ml-auto rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-medium whitespace-nowrap text-primary">
          Job-wide
        </span>
        <ChevronDown className={cn('size-3.5 shrink-0 text-muted-foreground transition-transform', !open && '-rotate-90')} />
      </button>

      {open && (
        <div className="flex flex-col gap-3.5">
          <div className="flex flex-col gap-2">
            {onSkin && (
              <NumberField
                id="skin"
                label="Bottom skin"
                side="left"
                hint="How much of the board's bottom stays under the parts until they're cut free. 1 mm holds well in hardwood."
                value={skin ?? 1}
                onCommit={onSkin}
                min={0.2}
              />
            )}
            <div className="flex flex-col gap-1">
              <span id="nest-objective-label" className="text-xs text-muted-foreground">
                Auto-fill prefers:
              </span>
              <div
                role="group"
                aria-label="Auto-fill optimizes for"
                aria-describedby="nest-objective-label"
                className="flex self-start rounded-full border border-outline-variant/60 bg-surface-container-high p-0.5 text-xs">
                {kObjectives.map(([value, label, hint]) => (
                  <Hint key={value} text={hint}>
                    <button
                      aria-pressed={objective === value}
                      onClick={() => onObjective(value)}
                      className={cn(
                        'rounded-full px-2.5 py-1 transition-colors',
                        objective === value
                          ? 'bg-surface-container-lowest font-medium text-primary shadow-elevation-1 dark:bg-secondary-container dark:text-on-secondary-container dark:shadow-none'
                          : 'text-on-surface-variant hover:bg-on-surface/8 hover:text-on-surface'
                      )}>
                      {label}
                    </button>
                  </Hint>
                ))}
              </div>
            </div>
          </div>

          {selectedBoard && onApplySetup && (
            <section aria-label="Spacing and holds across boards" className="flex flex-col gap-2">
              <h3 className="text-xs font-semibold">Spacing & hold across boards</h3>
              <p className="text-[11.5px] text-muted-foreground">
                Board {selectedBoard.board.name}: {setupSummary(selectedBoard.board, selectedBoard.nest)}
              </p>
              <div
                className={cn(
                  'flex flex-col gap-2 rounded-[10px] border p-2.5 text-xs',
                  differs ? 'border-primary/40 bg-primary-container/25' : 'border-outline-variant/60 bg-surface-container'
                )}>
                {differs && (
                  <p className="font-medium text-foreground">
                    Board {selectedBoard.board.name} has custom spacing or holds that other boards don’t use yet.
                  </p>
                )}
                <div className="flex flex-wrap gap-1.5">
                  <Button size="sm" onClick={() => onApplySetup(true)}>
                    Use {selectedBoard.board.name}’s setup & re-layout all
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => onApplySetup(false)}>
                    Apply without re-layout
                  </Button>
                </div>
              </div>
            </section>
          )}

          <StockList stock={stock} onChange={onStock} />

          <section aria-label="Auto-fill" className="flex flex-col gap-2">
            <div className="flex">
              <Hint text="Puts the parts on boards from your stock list. Parts you moved by hand stay where they are.">
                <Button size="sm" variant="outline" className="flex-1 rounded-r-none" onClick={onAutoFill}>
                  Auto-fill from stock
                </Button>
              </Hint>
              <DropdownMenu modal={false}>
                <Hint text="More layout actions: re-lay out everything from scratch.">
                  <DropdownMenuTrigger asChild>
                    <Button size="sm" variant="outline" className="rounded-l-none border-l-0 px-1.5" aria-label="More layout actions">
                      <ChevronDown />
                    </Button>
                  </DropdownMenuTrigger>
                </Hint>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem onSelect={onRelayoutAll}>Re-lay out everything (unpin all)</DropdownMenuItem>
                  {selectedBoard && onApplySetup && (
                    <DropdownMenuItem onSelect={() => onApplySetup(true)}>
                      Use {selectedBoard.board.name}’s setup & re-layout all
                    </DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </section>

          <Button size="sm" variant="outline" className="w-full" onClick={onNewBoard}>
            <Plus /> {newBoardLabel}
          </Button>
        </div>
      )}
    </section>
  );
}
