type QueueSeq<T extends { bits: number[]; toolKeys?: string[] }> = {
  board: T;
  origIndex: number;
  seq: (number | string)[];
  startDiameter: number;
  internalSwaps: number;
};

function countInternalSwaps(seq: (number | string)[]): number {
  let swaps = 0;
  for (let i = 1; i < seq.length; i++) {
    if (seq[i] !== seq[i - 1]) swaps++;
  }
  return swaps;
}

function isKeeps<T extends { bits: number[]; toolKeys?: string[] }>(item: QueueSeq<T>, prevTool: number | string | undefined): boolean {
  const first = item.seq[0];
  const last = item.seq.at(-1);
  if (first === undefined || last === undefined) return false;
  return prevTool === undefined ? first === last : first === prevTool && last === prevTool;
}

function compareCandidates<T extends { bits: number[]; toolKeys?: string[] }>(
  a: QueueSeq<T>,
  b: QueueSeq<T>,
  prevTool: number | string | undefined,
  preferLookaheadMatch?: Set<number | string>
): number {
  // 1. Smallest starting diameter when no starting bit is fixed.
  if (prevTool === undefined && a.startDiameter !== b.startDiameter) return a.startDiameter - b.startDiameter;
  // 2. Keeps / single-tool continuation (starts and ends on the same tool, with fewest internal swaps).
  const aKeeps = isKeeps(a, prevTool);
  const bKeeps = isKeeps(b, prevTool);
  if (aKeeps !== bKeeps) return aKeeps ? -1 : 1;
  if (aKeeps && bKeeps && a.internalSwaps !== b.internalSwaps) return a.internalSwaps - b.internalSwaps;
  // 3. Starts with the current tool (avoids an immediate swap).
  if (prevTool !== undefined) {
    const aStarts = a.seq[0] === prevTool;
    const bStarts = b.seq[0] === prevTool;
    if (aStarts !== bStarts) return aStarts ? -1 : 1;
  }
  // 4. Optional 1-step lookahead for greedy n > 12 fallback: prefer a board whose end tool matches another remaining board's start tool.
  if (preferLookaheadMatch) {
    const aChain = preferLookaheadMatch.has(a.seq.at(-1)!);
    const bChain = preferLookaheadMatch.has(b.seq.at(-1)!);
    if (aChain !== bChain) return aChain ? -1 : 1;
  }
  // 5. Original array index.
  return a.origIndex - b.origIndex;
}

function orderExactDp<T extends { bits: number[]; toolKeys?: string[] }>(
  items: QueueSeq<T>[],
  initialTool: number | string | undefined,
  numericStartHint: number | undefined
): T[] {
  const m = items.length;
  const fullMask = (1 << m) - 1;
  const dp = new Int32Array((1 << m) * m);
  for (let mask = 1; mask <= fullMask; mask++) {
    // Single-board masks have 0 inter-board swaps.
    if ((mask & (mask - 1)) === 0) continue;
    for (let first = 0; first < m; first++) {
      if ((mask & (1 << first)) === 0) continue;
      const nextMask = mask ^ (1 << first);
      const endTool = items[first]!.seq.at(-1)!;
      let best = m + 1;
      for (let next = 0; next < m; next++) {
        if ((nextMask & (1 << next)) === 0) continue;
        const swap = items[next]!.seq[0] !== endTool ? 1 : 0;
        const total = swap + dp[nextMask * m + next]!;
        if (total < best) best = total;
      }
      dp[mask * m + first] = best;
    }
  }

  const out: T[] = [];
  let remaining = fullMask;
  let prevTool = initialTool;
  let step0Hint = numericStartHint;
  while (remaining !== 0) {
    let minCost = Infinity;
    const costs: number[] = new Array(m).fill(Infinity);
    for (let i = 0; i < m; i++) {
      if ((remaining & (1 << i)) === 0) continue;
      const initialSwap =
        prevTool !== undefined
          ? items[i]!.seq[0] !== prevTool
            ? 1
            : 0
          : step0Hint !== undefined && items[i]!.board.bits[0] !== step0Hint
            ? 1
            : 0;
      const total = initialSwap + dp[remaining * m + i]!;
      costs[i] = total;
      if (total < minCost) minCost = total;
    }
    let bestIdx = -1;
    for (let i = 0; i < m; i++) {
      if ((remaining & (1 << i)) === 0 || costs[i] !== minCost) continue;
      if (bestIdx === -1 || compareCandidates(items[i]!, items[bestIdx]!, prevTool) < 0) bestIdx = i;
    }
    const chosen = items[bestIdx]!;
    out.push(chosen.board);
    remaining ^= 1 << bestIdx;
    prevTool = chosen.seq.at(-1)!;
    step0Hint = undefined;
  }
  return out;
}

function orderGreedyLookahead<T extends { bits: number[]; toolKeys?: string[] }>(
  items: QueueSeq<T>[],
  initialTool: number | string | undefined,
  numericStartHint: number | undefined
): T[] {
  const left = [...items];
  const out: T[] = [];
  let prevTool = initialTool;
  let step0Hint = numericStartHint;
  while (left.length) {
    const startToolCounts = new Map<number | string, number>();
    for (const item of left) {
      const s = item.seq[0]!;
      startToolCounts.set(s, (startToolCounts.get(s) ?? 0) + 1);
    }
    const matchSet = new Set<number | string>();
    for (const item of left) {
      const end = item.seq.at(-1)!;
      const count = startToolCounts.get(end) ?? 0;
      if (count > (item.seq[0] === end ? 1 : 0)) matchSet.add(end);
    }

    let bestPos = 0;
    for (let i = 1; i < left.length; i++) {
      const a = left[i]!;
      const b = left[bestPos]!;
      if (prevTool === undefined && step0Hint !== undefined) {
        const aHit = a.board.bits[0] === step0Hint;
        const bHit = b.board.bits[0] === step0Hint;
        if (aHit !== bHit) {
          if (aHit) bestPos = i;
          continue;
        }
      }
      if (compareCandidates(a, b, prevTool, matchSet) < 0) bestPos = i;
    }
    const [chosen] = left.splice(bestPos, 1);
    out.push(chosen!.board);
    prevTool = chosen!.seq.at(-1)!;
    step0Hint = undefined;
  }
  return out;
}

/**
 * Board queue that minimizes inter-board tool swaps across each board's full tool sequence:
 * - Uses exact Held-Karp DP for <= 12 non-empty boards, and greedy with 1-step lookahead for larger jobs.
 * - Operates on `toolKeys` when provided, or falls back to numeric `bits`.
 * - Ties break by smallest starting `bits[0]` (when no start bit is given), `keeps` with fewest internal swaps,
 *   continuing the current tool, then original array index.
 */
export function orderBoardQueue<T extends { bits: number[]; toolKeys?: string[] }>(boards: T[], startBit?: number | string): T[] {
  if (!boards.length) return [];
  const start = typeof startBit === 'number' && !Number.isFinite(startBit) ? undefined : startBit;
  const useToolKeys = boards.some(b => (b.toolKeys?.length ?? 0) > 0);
  const nonEmpty: QueueSeq<T>[] = [];
  const empty: T[] = [];

  boards.forEach((board, origIndex) => {
    const seq: (number | string)[] = useToolKeys ? (board.toolKeys?.length ? board.toolKeys : board.bits.map(String)) : board.bits;
    if (!seq.length) {
      empty.push(board);
      return;
    }
    nonEmpty.push({
      board,
      origIndex,
      seq,
      startDiameter: board.bits[0] ?? Infinity,
      internalSwaps: countInternalSwaps(seq),
    });
  });

  if (!nonEmpty.length) return [...empty];

  const initialTool = useToolKeys ? (typeof start === 'string' ? start : undefined) : typeof start === 'number' ? start : undefined;
  const numericStartHint = useToolKeys && typeof start === 'number' ? start : undefined;

  const ordered =
    nonEmpty.length <= 12
      ? orderExactDp(nonEmpty, initialTool, numericStartHint)
      : orderGreedyLookahead(nonEmpty, initialTool, numericStartHint);

  return [...ordered, ...empty];
}
