import { normalizeAngleDeg, rotatedBox, toPlacementFields, type Placement } from '@wbcnc/cam/nest';
import { fitsMachine } from '@wbcnc/cam/settle';
import { isCut, nestBoard, type BoardNest, type BoardV1, type NestOptions, type PartInstance, type PartPosition } from '../boards';
import { clearOfHolds, enclosingHoleParent, insideMargin, partsClear, placedRect } from './placement';

/** Where a dragged body would land on a board, and the board after dropping it there. */
export interface PartDrop {
  /** Lower left corner where it lands; null: it fits nowhere on this board. */
  at: PartPosition | null;
  /** Lands exactly at the drop point (stored as its position), or where the board's nest puts it. */
  exact: boolean;
  /** The board with the body on it (unchanged when it doesn't fit). */
  board: BoardV1;
}

/**
 * The boards to save for an undo or redo: what is cut stays as it is now. A program can finish after the snapshot was taken,
 * and restoring that snapshot would forget the cut and offer the same program again.
 */
export function restoreBoards(snapshot: BoardV1[], current: BoardV1[]): BoardV1[] {
  const now = new Map(current.map(b => [b.id, b]));
  const restored = snapshot.map(b => {
    const latest = now.get(b.id);
    return latest && isCut(latest) ? latest : b;
  });
  const kept = new Set(snapshot.map(b => b.id));
  return [...restored, ...current.filter(b => isCut(b) && !kept.has(b.id))];
}

/** The board with this body no longer set aside: it's nested like the rest again. */
export function notAside(board: BoardV1, item: string): BoardV1 {
  const out = { ...board };
  const rest = Object.entries(board.setAside ?? {}).filter(([id]) => id !== item);
  if (rest.length) out.setAside = Object.fromEntries(rest);
  else delete out.setAside;
  return out;
}

/** The board with this body off it, on the table at `at`. */
export function setAsidePart(board: BoardV1, item: string, at: PartPosition): BoardV1 {
  const out: BoardV1 = { ...board, setAside: { ...board.setAside, [item]: at } };
  if (board.layout) out.layout = { ...board.layout, at: Object.fromEntries(Object.entries(board.layout.at).filter(([id]) => id !== item)) };
  return out;
}

function checkDropSpot(
  boardSize: { w: number; h: number } | undefined,
  margin: number,
  gap: number,
  holds: BoardNest['holds'],
  bit: number,
  others: readonly Placement[],
  instances: readonly PartInstance[],
  inst: PartInstance,
  at: PartPosition
): { free: boolean; at: PartPosition } {
  const byId = new Map(instances.map(i => [i.id, i]));
  const r = placedRect(at, inst);
  if (!insideMargin(r, margin, boardSize)) return { free: false, at };
  const inHoleOf = enclosingHoleParent(inst, at, others, byId, gap);
  const candidate: PartPosition = {
    x: at.x,
    y: at.y,
    ...toPlacementFields(normalizeAngleDeg(at.angleDeg, at.rotated), inHoleOf),
  };
  const free = others.every(p => partsClear(inst, candidate, byId.get(p.id)!, p, gap)) && clearOfHolds({ holds, bit }, inst, candidate);
  return { free, at: candidate };
}

/**
 * Drop a body (from this board or another one of the same thickness) with its lower left corner at `at`. Close to where
 * the nest would put it among the others (within `snap` mm), it goes there. Otherwise, when that spot is free (inside the
 * margin, `gap` away from the other parts, clear of the fixtures) it stays exactly there. Else it goes where the nest
 * puts it, or nowhere when it doesn't fit. Pinned either way; the other parts stay where they are.
 */
export function dropPart(
  board: BoardV1,
  instances: PartInstance[],
  bit: number,
  item: string,
  at: PartPosition,
  snap = 0,
  opts: NestOptions = {}
): PartDrop {
  const inst = instances.find(i => i.id === item);
  if (!inst) return { at: null, exact: false, board };
  if (board.setAside?.[item]) board = notAside(board, item);
  const same = board.items.includes(item);
  const now = nestBoard(board, instances, bit, opts);
  const others = now.placements.filter(p => p.id !== item);
  const rest = Object.fromEntries(
    others.map(p => [p.id, { x: p.x, y: p.y, ...toPlacementFields(normalizeAngleDeg(p.angleDeg, p.rotated), p.inHoleOf) }])
  );
  const pinned = (board.pinned ?? []).filter(id => id !== item);
  const nested: BoardV1 = {
    ...board,
    items: same ? board.items : [...board.items, item],
    pinned: same && !board.pinned?.includes(item) ? pinned : [...pinned, item],
    ...(others.length && { layout: { w: now.board.w, h: now.board.h, at: rest } }),
  };
  if (!others.length) delete nested.layout;
  const placedAt = nestBoard(nested, instances, bit, { ...opts, holds: false });
  const nestAt = placedAt.placements.find(p => p.id === item);
  const nestPos: PartPosition | null = nestAt
    ? { x: nestAt.x, y: nestAt.y, ...toPlacementFields(normalizeAngleDeg(nestAt.angleDeg, nestAt.rotated), nestAt.inHoleOf) }
    : null;
  const snapped = (): PartDrop =>
    nestPos
      ? {
          at: nestPos,
          exact: false,
          board: {
            ...nested,
            layout: {
              w: placedAt.board.w,
              h: placedAt.board.h,
              at: { ...rest, [item]: nestPos },
            },
          },
        }
      : { at: null, exact: false, board };
  if (
    nestAt &&
    Math.hypot(nestAt.x - at.x, nestAt.y - at.y) <= snap &&
    normalizeAngleDeg(nestAt.angleDeg, nestAt.rotated) === normalizeAngleDeg(at.angleDeg, at.rotated)
  )
    return snapped();
  const checked = checkDropSpot(now.board, now.margin, now.gap, now.holds, now.bit, others, instances, inst, at);
  if (checked.free)
    return {
      at: checked.at,
      exact: true,
      board: { ...nested, pinned: [...pinned, item], layout: { w: now.board.w, h: now.board.h, at: { ...rest, [item]: checked.at } } },
    };
  return snapped();
}

/**
 * A body dragged to `at` on the board as nested: is that spot free (inside the margin, `gap` from the other parts, clear
 * of the fixtures)? A quick check while dragging; `dropPart` decides on the drop.
 */
export function spotFree(nest: BoardNest, instances: PartInstance[], item: string, at: PartPosition): boolean {
  const inst = instances.find(i => i.id === item);
  if (!inst) return false;
  const others = nest.placements.filter(p => p.id !== item);
  return checkDropSpot(nest.board, nest.margin, nest.gap, nest.holds, nest.bit, others, instances, inst, at).free;
}

/**
 * Rotate or flip a placed (or set-aside) part in place by `deltaDeg` about its center. On a fitted board, grows the
 * board (within `opts.machine`, if set) when clear of other parts and fixtures. Returns `rotated: false` without falling
 * back to `0°` when blocked.
 */
export function rotatePart(
  board: BoardV1,
  instances: PartInstance[],
  bit: number,
  item: string,
  deltaDeg: number,
  opts: NestOptions = {}
): { rotated: boolean; angleDeg: number; board: BoardV1 } {
  const inst = instances.find(i => i.id === item);
  const aside = board.setAside?.[item];
  if (aside) {
    const nextAngle = (normalizeAngleDeg(aside.angleDeg, aside.rotated) + deltaDeg) % 360;
    return {
      rotated: true,
      angleDeg: nextAngle,
      board: {
        ...board,
        setAside: { ...board.setAside, [item]: { x: aside.x, y: aside.y, ...toPlacementFields(nextAngle) } },
      },
    };
  }
  const now = nestBoard(board, instances, bit, opts);
  const placed = now.placements.find(p => p.id === item);
  if (!inst || !placed) return { rotated: false, angleDeg: 0, board };
  const nextAngle = (normalizeAngleDeg(placed.angleDeg, placed.rotated) + deltaDeg) % 360;
  const oldBox = placedRect(placed, inst);
  const newBox = rotatedBox(inst.size[0], inst.size[1], nextAngle);
  const cx = placed.x + oldBox.w / 2;
  const cy = placed.y + oldBox.h / 2;
  const round1 = (v: number) => Math.round(v * 10) / 10;
  const clampCoord = (v: number, lo: number, hi: number) => (hi >= lo ? Math.max(lo, Math.min(hi, v)) : v);
  const nx = round1(
    board.size.fit
      ? Math.max(now.margin, cx - newBox.w / 2)
      : clampCoord(cx - newBox.w / 2, now.margin, now.board.w - now.margin - newBox.w)
  );
  const ny = round1(
    board.size.fit
      ? Math.max(now.margin, cy - newBox.h / 2)
      : clampCoord(cy - newBox.h / 2, now.margin, now.board.h - now.margin - newBox.h)
  );
  const at: PartPosition = { x: nx, y: ny, ...toPlacementFields(nextAngle) };
  const others = now.placements.filter(p => p.id !== item);
  const checked = checkDropSpot(
    board.size.fit ? undefined : now.board,
    now.margin,
    now.gap,
    now.holds,
    now.bit,
    others,
    instances,
    inst,
    at
  );
  if (!checked.free) return { rotated: false, angleDeg: nextAngle, board };
  const w = board.size.fit ? Math.max(now.board.w, Math.ceil(checked.at.x + newBox.w + now.margin)) : now.board.w;
  const h = board.size.fit ? Math.max(now.board.h, Math.ceil(checked.at.y + newBox.h + now.margin)) : now.board.h;
  if (board.size.fit && opts.machine && !fitsMachine(opts.machine, w, h)) return { rotated: false, angleDeg: nextAngle, board };
  const rest = Object.fromEntries(
    others.map(p => [p.id, { x: p.x, y: p.y, ...toPlacementFields(normalizeAngleDeg(p.angleDeg, p.rotated), p.inHoleOf) }])
  );
  const pinned = (board.pinned ?? []).filter(id => id !== item);
  return {
    rotated: true,
    angleDeg: nextAngle,
    board: {
      ...board,
      pinned: [...pinned, item],
      layout: { w, h, at: { ...rest, [item]: checked.at } },
    },
  };
}
