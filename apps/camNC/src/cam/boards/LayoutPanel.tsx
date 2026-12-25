import { Button } from '@wbcnc/ui/components/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@wbcnc/ui/components/select';
import { cn } from '@wbcnc/ui/lib/utils';
import { ChevronDown, Plus } from 'lucide-react';
import { isCut, type RotationPolicy } from '../boards';
import { Hint } from '../Hint';
import type { CamJobV1 } from '../jobDb';
import type { JobBoard } from '../useJobBoards';
import { StockList } from './StockList';
import { setupDiffers, setupSummary } from './globalSetup';

/** Auto-fill's objective: value, label, what it costs. */
const kObjectives = [
  ['boards', 'Fewest boards', 'Fewer setups at the machine, may waste a bit more wood.'],
  ['wood', 'Least wood', 'Least board area, may need more boards.'],
] as const;

const kRotationOptions: { value: RotationPolicy; label: string; hint: string }[] = [
  { value: 'grain', label: '0° / 180° (Grain)', hint: 'Flips 180° only, keeping wood grain aligned.' },
  { value: 'cardinal', label: '90° steps', hint: 'Allows 0°, 90°, 180°, and 270° (for plywood, MDF, or acrylic).' },
  { value: 'free', label: '45° steps', hint: 'Allows 45° increments for tighter packing of angled or curved shapes.' },
  { value: 'none', label: 'Locked (0°)', hint: 'Keeps every part at its original CAD orientation.' },
];

type NestObjectiveKey = (typeof kObjectives)[number][0];

/** What's about all the boards: what you have to cut them from, and nesting the parts onto them. */
export function LayoutPanel({
  newBoardLabel,
  stock,
  objective,
  boards,
  selectedBoard,
  onStock,
  onObjective,
  onAutoFill,
  onRelayoutAll,
  onApplySetup,
  onRotation,
  onAllowInHole,
  onNewBoard,
  onUndo,
}: {
  newBoardLabel: string;
  stock: CamJobV1['stock'] & {};
  objective: NestObjectiveKey;
  boards?: JobBoard[];
  selectedBoard?: JobBoard;
  onStock: (stock: CamJobV1['stock'] & {}) => void;
  onObjective: (objective: NestObjectiveKey) => void;
  onAutoFill: () => void;
  onRelayoutAll: () => void;
  onApplySetup?: (relayout: boolean) => void;
  onRotation?: (rotation: RotationPolicy) => void;
  onAllowInHole?: (allowInHole: boolean) => void;
  onNewBoard: () => void;
  onUndo?: () => void;
}) {
  const differs = selectedBoard && boards && setupDiffers(selectedBoard, boards);
  const selBoard = selectedBoard?.board;
  const selCut = !!selBoard && isCut(selBoard);
  const rotation: RotationPolicy = selBoard?.rotation ?? 'grain';
  const canInHole = !!selBoard && (!!selBoard.taped || selBoard.retention === 'none');
  const allowInHole = canInHole && (selBoard.allowInHole ?? true);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4">
      <h2 className="text-[15px] font-semibold">All boards</h2>
      <StockList stock={stock} onChange={onStock} />

      {selectedBoard && onApplySetup && (
        <section aria-label="Spacing and holds across boards" className="flex flex-col gap-2">
          <h3 className="text-[13px] font-semibold">Spacing & hold across boards</h3>
          <p className="text-xs text-muted-foreground">
            Board {selectedBoard.board.name}: {setupSummary(selectedBoard.board, selectedBoard.nest)}
          </p>
          <div
            className={cn(
              'flex flex-col gap-2 rounded-[14px] border p-3 text-xs',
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
        {selBoard && (
          <div className="flex flex-col gap-2 pt-1">
            <div className="flex flex-col gap-1">
              <label htmlFor="part-rotation-policy" className="text-xs text-muted-foreground">
                Part rotation ({`Board ${selBoard.name}`})
              </label>
              <Select value={rotation} disabled={selCut || !onRotation} onValueChange={v => onRotation?.(v as RotationPolicy)}>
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
                  disabled={selCut || !canInHole || !onAllowInHole}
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
        )}
        <p className="text-xs text-muted-foreground">True-shape polygon nesting with grain-safe 180° flipping.</p>
      </section>
      <div className="flex gap-1.5">
        <Button size="sm" variant="outline" onClick={onNewBoard}>
          <Plus /> {newBoardLabel}
        </Button>
        <Button size="sm" variant="outline" disabled={!onUndo} onClick={onUndo}>
          Undo
        </Button>
      </div>
    </div>
  );
}
