import type { BoardPart } from './board';
import { toolProgramKey } from './toolIdentity';
import type { Operation } from './toolpaths';

export interface XY {
  x: number;
  y: number;
}

export interface BoardOpsEntry {
  op: Operation;
  part: BoardPart;
  index: number;
  holeIndex?: number;
  isHoleClearing?: boolean;
  waitForChildren?: Set<string>;
}

const dist2 = (a: XY, b: XY) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
const dist = (a: XY, b: XY) => Math.hypot(a.x - b.x, a.y - b.y);

export function opEntryPoint(op: Operation): XY | undefined {
  for (const pass of op.passes) {
    const pt = pass.pts[0];
    if (pt) return { x: pt[0], y: pt[1] };
  }
  return undefined;
}

export function opExitPoint(op: Operation): XY | undefined {
  for (let i = op.passes.length - 1; i >= 0; i--) {
    const pt = op.passes[i]!.pts.at(-1);
    if (pt) return { x: pt[0], y: pt[1] };
  }
  return undefined;
}

function groupHoleUnits(holes: readonly BoardOpsEntry[]): { units: BoardOpsEntry[][]; unindexed: BoardOpsEntry[] } {
  const sorted = [...holes].sort((a, b) => a.index - b.index);
  const byHole = new Map<number, BoardOpsEntry[]>();
  const unindexed: BoardOpsEntry[] = [];
  for (const entry of sorted) {
    if (entry.holeIndex === undefined) {
      unindexed.push(entry);
      continue;
    }
    let unit = byHole.get(entry.holeIndex);
    if (!unit) byHole.set(entry.holeIndex, (unit = []));
    unit.push(entry);
  }
  const units = [...byHole.values()].map(unit =>
    unit.sort((a, b) => (a.isHoleClearing ? 0 : 1) - (b.isHoleClearing ? 0 : 1) || a.index - b.index)
  );
  return { units, unindexed };
}

function unitEntryPoint(unit: readonly BoardOpsEntry[]): XY | undefined {
  for (const entry of unit) {
    const pt = opEntryPoint(entry.op);
    if (pt) return pt;
  }
  return undefined;
}

function firstOpEntry(ops: readonly BoardOpsEntry[]): XY | undefined {
  for (const entry of ops) {
    const pt = opEntryPoint(entry.op);
    if (pt) return pt;
  }
  return undefined;
}

function partEntryDist2(mine: readonly BoardOpsEntry[], pos: XY, fallback: XY): number {
  const pockets = mine.filter(o => o.op.feature === 'pocket').sort((a, b) => a.index - b.index);
  if (pockets.length) {
    const pt = firstOpEntry(pockets);
    if (pt) return dist2(pos, pt);
  }
  const holes = mine.filter(o => o.op.feature === 'hole');
  if (holes.length) {
    const { units, unindexed } = groupHoleUnits(holes);
    if (units.length) {
      let best = Infinity;
      for (const unit of units) {
        const pt = unitEntryPoint(unit);
        if (pt) best = Math.min(best, dist2(pos, pt));
      }
      if (best < Infinity) return best;
    }
    const pt = firstOpEntry(unindexed);
    if (pt) return dist2(pos, pt);
  }
  const outlines = mine.filter(o => o.op.feature === 'outline').sort((a, b) => a.index - b.index);
  if (outlines.length) {
    const pt = firstOpEntry(outlines);
    if (pt) return dist2(pos, pt);
  }
  return dist2(pos, fallback);
}

/**
 * Pick the next part closest to `pos` by its first-executable operation entry in `group`:
 * first `pocket` (`min index`), else nearest atomic `hole` unit's first op, else first `outline`.
 */
export function nearestPart(
  candidates: readonly BoardPart[],
  group: readonly BoardOpsEntry[],
  pos: XY,
  fallbackCenter: (part: BoardPart) => XY
): BoardPart {
  let bestPart = candidates[0]!;
  let bestDist = Infinity;
  for (const part of candidates) {
    const mine = group.filter(o => o.part === part);
    const d2 = partEntryDist2(mine, pos, fallbackCenter(part));
    if (d2 < bestDist) {
      bestDist = d2;
      bestPart = part;
    }
  }
  return bestPart;
}

function sequenceRapid(order: readonly BoardPart[], byPart: ReadonlyMap<BoardPart, readonly BoardOpsEntry[]>, startPos: XY): number {
  let cur = startPos;
  let total = 0;
  for (const part of order) {
    const { ordered, pos: nextPos } = orderPartStageOps(byPart.get(part)!, cur);
    for (const entry of ordered) {
      const entryPt = opEntryPoint(entry.op);
      if (entryPt) total += dist(cur, entryPt);
      cur = opExitPoint(entry.op) ?? cur;
    }
    cur = nextPos;
  }
  return total;
}

/**
 * Order ready `candidates` in `group` using open-TSP (nearest-entry greedy + 2-opt refinement over
 * `[firstOpEntry, lastOpExit]`), keeping whichever of open-TSP and `partCenter` greedy yields lower rapid travel.
 */
export function orderGroupParts(
  candidates: readonly BoardPart[],
  group: readonly BoardOpsEntry[],
  pos: XY,
  fallbackCenter: (part: BoardPart) => XY
): BoardPart[] {
  if (candidates.length <= 1) return [...candidates];
  const byPart = new Map<BoardPart, BoardOpsEntry[]>();
  for (const p of candidates) byPart.set(p, []);
  for (const entry of group) byPart.get(entry.part)?.push(entry);

  // 1. Baseline partCenter greedy sequence
  const centerRemaining = [...candidates];
  const centerOrder: BoardPart[] = [];
  let centerCur = pos;
  while (centerRemaining.length) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < centerRemaining.length; i++) {
      const d2 = dist2(centerCur, fallbackCenter(centerRemaining[i]!));
      if (d2 < bestDist) {
        bestDist = d2;
        bestIdx = i;
      }
    }
    const [picked] = centerRemaining.splice(bestIdx, 1);
    centerOrder.push(picked!);
    centerCur = orderPartStageOps(byPart.get(picked!)!, centerCur).pos;
  }

  // 2. Open-TSP: nearest-entry greedy + 2-opt over [firstOpEntry, lastOpExit]
  type Node = { part: BoardPart; entry: XY; exit: XY };
  const nodes: Node[] = candidates.map(part => {
    const mine = byPart.get(part)!;
    const { ordered } = orderPartStageOps(mine, pos);
    const first = ordered[0]?.op;
    const last = ordered.at(-1)?.op;
    const entry = (first && opEntryPoint(first)) ?? fallbackCenter(part);
    const exit = (last && opExitPoint(last)) ?? entry;
    return { part, entry, exit };
  });

  const tspRemaining = [...nodes];
  const seq: Node[] = [];
  let tspCur = pos;
  while (tspRemaining.length) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < tspRemaining.length; i++) {
      const d2 = dist2(tspCur, tspRemaining[i]!.entry);
      if (d2 < bestDist) {
        bestDist = d2;
        bestIdx = i;
      }
    }
    const [picked] = tspRemaining.splice(bestIdx, 1);
    seq.push(picked!);
    tspCur = picked!.exit;
  }

  const tourCost = (tour: readonly Node[]) => {
    let sum = dist(pos, tour[0]!.entry);
    for (let i = 0; i < tour.length - 1; i++) sum += dist(tour[i]!.exit, tour[i + 1]!.entry);
    return sum;
  };

  let bestTourCost = tourCost(seq);
  for (let pass = 0; pass < 20; pass++) {
    let improved = false;
    for (let i = 0; i < seq.length - 1; i++) {
      for (let j = i + 1; j < seq.length; j++) {
        const reversed = seq.slice(i, j + 1).reverse();
        const candidate = [...seq.slice(0, i), ...reversed, ...seq.slice(j + 1)];
        const c = tourCost(candidate);
        if (c + 1e-6 < bestTourCost) {
          seq.splice(0, seq.length, ...candidate);
          bestTourCost = c;
          improved = true;
        }
      }
    }
    if (!improved) break;
  }

  const tspOrder = seq.map(n => n.part);
  return sequenceRapid(tspOrder, byPart, pos) + 1e-6 < sequenceRapid(centerOrder, byPart, pos) ? tspOrder : centerOrder;
}

/**
 * Order one part's operations within a stage: `pocket` (index order) -> `hole` (nearest atomic `[Hole i middle?, Hole i]`
 * unit) -> `outline` (index order), threading `pos` across every emitted operation.
 */
export function orderPartStageOps(mine: readonly BoardOpsEntry[], pos: XY): { ordered: BoardOpsEntry[]; pos: XY } {
  let cur = pos;
  const ordered: BoardOpsEntry[] = [];
  const pushOp = (entry: BoardOpsEntry) => {
    ordered.push(entry);
    cur = opExitPoint(entry.op) ?? cur;
  };

  const pockets = mine.filter(o => o.op.feature === 'pocket').sort((a, b) => a.index - b.index);
  for (const entry of pockets) pushOp(entry);

  const holes = mine.filter(o => o.op.feature === 'hole');
  if (holes.length) {
    const { units, unindexed } = groupHoleUnits(holes);
    const remaining = [...units];
    while (remaining.length) {
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < remaining.length; i++) {
        const pt = unitEntryPoint(remaining[i]!);
        const d2 = pt ? dist2(cur, pt) : Infinity;
        if (d2 < bestDist) {
          bestDist = d2;
          bestIdx = i;
        }
      }
      const [picked] = remaining.splice(bestIdx, 1);
      for (const entry of picked!) pushOp(entry);
    }
    for (const entry of unindexed) pushOp(entry);
  }

  const outlines = mine.filter(o => o.op.feature === 'outline').sort((a, b) => a.index - b.index);
  for (const entry of outlines) pushOp(entry);

  return { ordered, pos: cur };
}

/**
 * Drain ready held parent holes nearest-next from `pos` (ties broken by array index), updating `pos` after each pick.
 */
export function flushReadyHeldHoles(
  heldHoles: BoardOpsEntry[],
  pos: XY,
  childrenReady: (entry: BoardOpsEntry) => boolean,
  emitEntry: (entry: BoardOpsEntry) => XY | void,
  diameter?: number
): XY {
  let cur = pos;
  let progressed = true;
  while (progressed) {
    progressed = false;
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < heldHoles.length; i++) {
      const entry = heldHoles[i]!;
      if ((diameter !== undefined && entry.op.tool.diameter !== diameter) || !childrenReady(entry)) continue;
      const pt = opEntryPoint(entry.op);
      const d2 = pt ? dist2(cur, pt) : Infinity;
      if (bestIdx < 0 || d2 < bestDist) {
        bestDist = d2;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      const [entry] = heldHoles.splice(bestIdx, 1);
      const next = emitEntry(entry!);
      cur = next ?? opExitPoint(entry!.op) ?? cur;
      progressed = true;
    }
  }
  return cur;
}

/**
 * Order finishing operations per tool program key (non-`surfaceFinish` before `surfaceFinish`), greedy nearest-next
 * within each tier, updating `pos` after each emitted operation.
 */
export function orderFinishingEntries(finishing: readonly BoardOpsEntry[], pos: XY, emit: (op: Operation) => XY | void): XY {
  let cur = pos;
  for (const key of [...new Set(finishing.map(o => toolProgramKey(o.op.tool)))]) {
    const forTool = finishing.filter(o => toolProgramKey(o.op.tool) === key);
    for (const partition of [forTool.filter(o => !o.op.surfaceFinish), forTool.filter(o => !!o.op.surfaceFinish)]) {
      const remaining = [...partition];
      while (remaining.length) {
        let bestIdx = 0;
        let bestDist = Infinity;
        for (let i = 0; i < remaining.length; i++) {
          const pt = opEntryPoint(remaining[i]!.op);
          const d2 = pt ? dist2(cur, pt) : Infinity;
          if (d2 < bestDist) {
            bestDist = d2;
            bestIdx = i;
          }
        }
        const [picked] = remaining.splice(bestIdx, 1);
        const next = emit(picked!.op);
        cur = next ?? opExitPoint(picked!.op) ?? cur;
      }
    }
  }
  return cur;
}
