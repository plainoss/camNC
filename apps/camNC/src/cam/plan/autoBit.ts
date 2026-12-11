import type { LibraryTool } from '@wbcnc/cam';
import { bitKey } from '@wbcnc/cam-settings';
import { useMemo } from 'react';
import { isCut, stockTopOf, type BoardV1 } from '../boards';
import { isBallBit, kDefaultBit, kDefaultPlan, type PlanSettingsV1 } from '../planSettings';
import { offeredBits, useToolLibrary } from '../toolLibrary';

/**
 * How deep a bit can cut, mm: its flute length, or its measured stick-out when that is shorter (the collet nut would
 * reach the board first). Unknown without a flute length.
 */
export function bitReach(b: Pick<LibraryTool, 'fluteLength' | 'stickout'>): number | undefined {
  if (!b.fluteLength) return undefined;
  return b.stickout ? Math.min(b.fluteLength, b.stickout) : b.fluteLength;
}

/** The deepest cut on these boards, mm from the stock top: through the thickest board and the cut below it. */
export function deepestCut(boards: Pick<BoardV1, 'thickness' | 'measuredThickness'>[], cutBelow: number): number {
  return +(Math.max(0, ...boards.map(stockTopOf)) + cutBelow).toFixed(2);
}

/**
 * The flat bit for a cut this deep: the thinnest one whose reach covers it (the user's own bits before built-in ones of
 * the same size, then the shortest, which is stiffest), else the one that reaches furthest. Bits with no known flute length are passed over: their reach is
 * a guess.
 */
export function pickBitForDepth(offered: LibraryTool[], depth: number): LibraryTool | undefined {
  const known = offered.filter(b => !isBallBit(b) && bitReach(b) !== undefined);
  // Imported and hand-added bits carry a source; built-in ones don't.
  const builtIn = (b: LibraryTool) => ('source' in b ? 0 : 1);
  const reaching = known.filter(b => bitReach(b)! >= depth - 1e-6);
  if (reaching.length) {
    // Keep the built-in default (1/8″) ahead of narrower built-in alternatives (like 3 mm flat) when it reaches,
    // while still preferring any narrower bit the user added or imported themselves.
    const hasUserNarrow = reaching.some(b => builtIn(b) === 0 && b.diameter < kDefaultBit.diameter);
    const defaultReaches = reaching.some(b => bitKey(b) === bitKey(kDefaultBit));
    const pool = !hasUserNarrow && defaultReaches ? reaching.filter(b => builtIn(b) === 0 || b.diameter >= kDefaultBit.diameter) : reaching;
    return [...pool].sort((a, b) => a.diameter - b.diameter || builtIn(a) - builtIn(b) || bitReach(a)! - bitReach(b)!)[0];
  }
  return [...known].sort((a, b) => bitReach(b)! - bitReach(a)! || b.diameter - a.diameter)[0];
}

/**
 * Whether the job's main bit is still up to camNC: an earlier automatic pick, or the default bit of a job whose boards
 * are laid out for the first time. Never a bit the user chose, nor the bit of a job that was planned before camNC
 * picked bits: its boards and programs may already have been made with it.
 */
export const bitIsAutomatic = (p: PlanSettingsV1, firstLayout: boolean) =>
  !p.bitChosen && (!!p.autoBit || (firstLayout && bitKey(p.bit) === bitKey(kDefaultBit)));

/** The plan with its main bit as the user's choice: camNC no longer picks it for the cut depth. */
export function chosenByUser(p: PlanSettingsV1): PlanSettingsV1 {
  const { autoBit: _, ...rest } = p;
  return { ...rest, bitChosen: true };
}

/**
 * The job's plan with the main bit picked for its deepest cut, or undefined when nothing changes. Only while the bit is
 * camNC's choice (`bitIsAutomatic`; `firstLayout`: the job has no boards stored yet), and never once a board has been
 * cut: its parts were cut with the bit it has.
 */
export function autoBitPlan(
  plan: PlanSettingsV1 | undefined,
  boards: Pick<BoardV1, 'thickness' | 'measuredThickness' | 'cut'>[],
  offered: LibraryTool[],
  { firstLayout = false } = {}
): PlanSettingsV1 | undefined {
  const p = plan ?? kDefaultPlan;
  if (!boards.length || boards.some(isCut) || !bitIsAutomatic(p, firstLayout)) return undefined;
  const depth = deepestCut(boards, p.cutBelow);
  const bit = pickBitForDepth(offered, depth);
  if (!bit) return undefined;
  const same = bitKey(bit) === bitKey(p.bit);
  // Recorded even when the default bit stays: a thicker board later picks again.
  if (same && p.autoBit?.depth === depth) return undefined;
  // Job cutting overrides were set for the bit it had.
  const { cutting: _, ...rest } = p;
  return { ...(same ? p : { ...rest, bit }), autoBit: { depth } };
}

/** Why the automatic pick chose this bit, in a sentence; undefined once the user picked one. */
export function autoBitNote(p: PlanSettingsV1): string | undefined {
  if (!p.autoBit) return undefined;
  const { depth } = p.autoBit;
  const reach = bitReach(p.bit);
  if (reach === undefined) return undefined;
  if (reach + 1e-6 >= depth)
    return `Picked for the ${depth} mm deep cut through the board: the thinnest bit whose flutes reach that far (${reach} mm).`;
  return `No bit reaches the ${depth} mm deep cut through the board: this one reaches furthest (${reach} mm). Add a longer bit, or use thinner stock.`;
}

/** `autoBitPlan` for a job's boards, against the bits offered now (built in, imported, added by hand). */
export function useAutoBitPlan(
  job: { plan?: PlanSettingsV1; boards?: unknown[] } | null | undefined,
  boards: { board: BoardV1 }[]
): PlanSettingsV1 | undefined {
  const stored = useToolLibrary(s => s.bits);
  const firstLayout = !job?.boards?.length;
  return useMemo(
    () =>
      job
        ? autoBitPlan(
            job.plan,
            boards.map(b => b.board),
            offeredBits(stored),
            { firstLayout }
          )
        : undefined,
    [job, boards, stored, firstLayout]
  );
}
