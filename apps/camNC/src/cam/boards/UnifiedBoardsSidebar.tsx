import type { FlipRegistration, HoleMiddle } from '@wbcnc/cam';
import type { BoardNest, BoardV1, RotationPolicy } from '../boards';
import type { CamJobV1 } from '../jobDb';
import type { JobBoard } from '../useJobBoards';
import { BoardInspector } from './BoardInspector';
import { LayoutPanel } from './LayoutPanel';

/**
 * Unified sidebar for the Boards step: always shows BOTH the selected board's settings (`This board`) and the job-wide
 * settings (`All boards` · `Job-wide`), so rail pills only control zoom/focus and no important control ever hides behind
 * a view switch.
 */
export function UnifiedBoardsSidebar({
  selected,
  boards,
  stock,
  objective,
  skin,
  minGap,
  overflow,
  flip,
  verdict,
  holeMiddles,
  onBoardChange,
  onSpacingCommit,
  onRelayout,
  onRename,
  onRotation,
  onAllowInHole,
  onDelete,
  onSkin,
  onStock,
  onObjective,
  onAutoFill,
  onRelayoutAll,
  onApplySetup,
  onNewBoard,
}: {
  selected: JobBoard;
  boards: JobBoard[];
  stock: CamJobV1['stock'] & {};
  objective: 'boards' | 'wood';
  skin?: number;
  minGap: number;
  overflow: boolean;
  flip?: FlipRegistration | 'off';
  verdict: { tone: 'ok' | 'warn' | 'none'; text: string };
  holeMiddles?: HoleMiddle[];
  onBoardChange: (b: BoardV1) => void;
  onSpacingCommit: (patch: { margin?: number; gap?: number }) => void;
  onRelayout: () => void;
  onRename?: (name: string) => boolean;
  onRotation: (rotation: RotationPolicy) => void;
  onAllowInHole: (allow: boolean) => void;
  onDelete?: () => void;
  onSkin: (skin: number) => void;
  onStock: (stock: CamJobV1['stock'] & {}) => void;
  onObjective: (objective: 'boards' | 'wood') => void;
  onAutoFill: () => void;
  onRelayoutAll: () => void;
  onApplySetup: (relayout: boolean) => void;
  onNewBoard: () => void;
}) {
  const nest: BoardNest = selected.nest;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <BoardInspector
        board={selected.board}
        nest={nest}
        stock={stock}
        onChange={onBoardChange}
        onSpacingCommit={onSpacingCommit}
        onRelayout={onRelayout}
        onRename={onRename}
        onRotation={onRotation}
        onAllowInHole={onAllowInHole}
        minGap={minGap}
        overflow={overflow}
        verdict={verdict}
        holeMiddles={holeMiddles}
        flip={flip}
        onDelete={onDelete}
      />
      <LayoutPanel
        newBoardLabel={`New ${selected.board.thickness} mm board`}
        stock={stock}
        objective={objective}
        skin={skin}
        onSkin={onSkin}
        boards={boards}
        selectedBoard={selected}
        onStock={onStock}
        onObjective={onObjective}
        onAutoFill={onAutoFill}
        onRelayoutAll={onRelayoutAll}
        onApplySetup={onApplySetup}
        onNewBoard={onNewBoard}
      />
    </div>
  );
}
