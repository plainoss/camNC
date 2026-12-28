import { isCut, nestBoard, respaceBoard, type BoardV1, type NestOptions, type PartInstance } from '../boards';
import type { JobBoard } from '../useJobBoards';
import { kTabWeb } from './spacing';

export interface BoardMarginFix {
  boardId: string;
  name: string;
  w: number;
  h: number;
  currentMargin: number;
  maxMargin: number;
  /** True when the board uses Tabs and the largest fitting margin leaves less than bit + tab web (3.5 mm). */
  tabsRisk: boolean;
  unplacedCount: number;
}

/** Round down to a clean 0.5 mm step so the suggested margin is practical at the machine and never overflows by rounding up. */
const floorHalf = (v: number) => Math.max(0, Math.floor(v * 2) / 2);

/**
 * Find every uncut fixed-size board that currently overflows because its edge margin is too wide, along with the largest
 * 0.5 mm margin that lets all non-set-aside parts fit. Boards that still overflow at 0 mm margin are skipped so we never
 * suggest a fix that won't solve the problem.
 */
export function findBoardMarginFixes(
  boards: JobBoard[],
  instances: PartInstance[],
  bit: number,
  nestOptions: NestOptions
): BoardMarginFix[] {
  const out: BoardMarginFix[] = [];
  for (const { board, nest } of boards) {
    if (isCut(board) || board.size.fit) continue;
    const unplaced = nest.unplaced.filter(id => !board.setAside?.[id]);
    if (!unplaced.length || nest.margin <= 0) continue;

    const fitsAt = (margin: number) =>
      nestBoard({ ...board, margin, layout: undefined, pinned: undefined }, instances, bit, {
        ...nestOptions,
        holds: false,
      }).unplaced.filter(id => !board.setAside?.[id]).length === 0;

    if (!fitsAt(0)) continue;

    let lo = 0;
    let hi = nest.margin;
    // 10 iterations narrow any practical margin range (< 100 mm) to < 0.1 mm before flooring to 0.5 mm steps.
    for (let i = 0; i < 10; i++) {
      const mid = (lo + hi) / 2;
      if (fitsAt(mid)) lo = mid;
      else hi = mid;
    }

    const maxMargin = floorHalf(lo);
    if (maxMargin >= nest.margin) continue;

    out.push({
      boardId: board.id,
      name: board.name,
      w: nest.board.w,
      h: nest.board.h,
      currentMargin: nest.margin,
      maxMargin,
      tabsRisk: board.retention === 'tabs' && maxMargin < bit + kTabWeb,
      unplacedCount: unplaced.length,
    });
  }
  return out;
}

/**
 * Apply a one-click margin fix (optionally switching Tabs -> Bottom skin). If respacing fails to place every non-set-aside
 * part (or drops `layout`), clears both `layout` and `pinned` together so no dangling IDs remain in `board.pinned`.
 */
export function applyBoardMarginFix(
  board: BoardV1,
  margin: number,
  instances: PartInstance[],
  bit: number,
  nestOptions: NestOptions,
  useSkin = false
): { board: BoardV1; movedPinned: boolean } {
  const patched: BoardV1 = {
    ...board,
    margin,
    ...(useSkin ? { retention: 'skin' as const } : {}),
  };
  const respaced = respaceBoard(board, patched, instances, bit, nestOptions);
  const stillUnplaced = nestBoard(respaced, instances, bit, nestOptions).unplaced.some(id => !patched.setAside?.[id]);
  const droppedLayout = !!board.layout && !respaced.layout;
  const clearedLayout = stillUnplaced || droppedLayout;
  const movedPinned = clearedLayout && !!board.layout && !!board.pinned?.length;
  return {
    board: clearedLayout ? { ...patched, layout: undefined, pinned: undefined } : respaced,
    movedPinned,
  };
}
