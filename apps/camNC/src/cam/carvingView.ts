import { placeItem, type CarvingItemV1 } from './carving';
type Loop = { x: number; y: number }[];

/** The carving's outlines as an SVG path, board mm with Y up drawn Y down. */
export const carvingPath = (region: Loop[], h: number) =>
  region.map(loop => `M${loop.map(p => `${p.x.toFixed(2)},${(h - p.y).toFixed(2)}`).join('L')}Z`).join('');

export function carvingBounds(region: Loop[]) {
  const pts = region.flat();
  if (!pts.length) return null;
  const xs = pts.map(p => p.x),
    ys = pts.map(p => p.y);
  return { x0: Math.min(...xs), x1: Math.max(...xs), y0: Math.min(...ys), y1: Math.max(...ys) };
}

/**
 * Where a new item goes: the board's centre, or the nearest place straight above or below it, in 5 mm steps, where it
 * stays on the board and clear of the items already there. The centre when there's no such place.
 */
export function freeSpot(items: CarvingItemV1[], outline: Loop[], size: { w: number; h: number }) {
  const x = size.w / 2;
  const own = carvingBounds(outline);
  if (!own) return { x, y: size.h / 2 };
  const taken = items.map(item => carvingBounds(placeItem(item))).filter(box => !!box);
  const gap = 2;
  const fits = (y: number) => {
    const box = { x0: x + own.x0, x1: x + own.x1, y0: y + own.y0, y1: y + own.y1 };
    if (box.y0 < 0 || box.y1 > size.h) return false;
    return taken.every(t => box.x1 + gap <= t.x0 || t.x1 + gap <= box.x0 || box.y1 + gap <= t.y0 || t.y1 + gap <= box.y0);
  };
  for (let d = 0; d <= size.h / 2; d += 5) for (const y of [size.h / 2 - d, size.h / 2 + d]) if (fits(y)) return { x, y };
  return { x, y: size.h / 2 };
}

export const centred = (item: CarvingItemV1, size: { w: number; h: number }) => {
  const box = carvingBounds(placeItem(item));
  if (!box) return { x: size.w / 2, y: size.h / 2 };
  return { x: item.x + size.w / 2 - (box.x0 + box.x1) / 2, y: item.y + size.h / 2 - (box.y0 + box.y1) / 2 };
};

export const centreX = (item: CarvingItemV1, size: { w: number; h: number }) => {
  const box = carvingBounds(placeItem(item));
  if (!box) return { x: size.w / 2, y: item.y };
  return { x: item.x + size.w / 2 - (box.x0 + box.x1) / 2, y: item.y };
};

export const centreY = (item: CarvingItemV1, size: { w: number; h: number }) => {
  const box = carvingBounds(placeItem(item));
  if (!box) return { x: item.x, y: size.h / 2 };
  return { x: item.x, y: item.y + size.h / 2 - (box.y0 + box.y1) / 2 };
};

export interface SnapCarveMoveResult {
  x: number;
  y: number;
  snappedX: boolean;
  snappedY: boolean;
}

export interface SnapCarveMoveWithGuidesResult extends SnapCarveMoveResult {
  guideX: number | null;
  guideY: number | null;
}

const kSnapTieEps = 1e-6;

export function snapCarveMoveWithGuides(
  item: CarvingItemV1,
  rawX: number,
  rawY: number,
  size: { w: number; h: number },
  options?: { snapMm?: number; disableSnap?: boolean; siblings?: readonly CarvingItemV1[] }
): SnapCarveMoveWithGuidesResult {
  const clampedX = Math.max(0, Math.min(size.w, rawX));
  const clampedY = Math.max(0, Math.min(size.h, rawY));
  if (options?.disableSnap) {
    return { x: clampedX, y: clampedY, snappedX: false, snappedY: false, guideX: null, guideY: null };
  }
  const snapMm = options?.snapMm ?? 4;
  const box = carvingBounds(placeItem({ ...item, x: clampedX, y: clampedY }));
  const centerX = box ? (box.x0 + box.x1) / 2 : clampedX;
  const centerY = box ? (box.y0 + box.y1) / 2 : clampedY;

  const boardCenterX = size.w / 2;
  const boardCenterY = size.h / 2;
  const boardDistX = Math.abs(centerX - boardCenterX);
  const boardDistY = Math.abs(centerY - boardCenterY);

  let guideX: number | null = boardDistX <= snapMm ? boardCenterX : null;
  let bestDistX = guideX !== null ? boardDistX : Infinity;
  let guideY: number | null = boardDistY <= snapMm ? boardCenterY : null;
  let bestDistY = guideY !== null ? boardDistY : Infinity;

  if (options?.siblings) {
    for (const sibling of options.siblings) {
      if (sibling.id === item.id) continue;
      const sb = carvingBounds(placeItem(sibling));
      if (!sb) continue;
      const sx = (sb.x0 + sb.x1) / 2;
      const sy = (sb.y0 + sb.y1) / 2;
      const dx = Math.abs(centerX - sx);
      if (dx <= snapMm && (guideX === null || dx < bestDistX - (guideX === boardCenterX ? kSnapTieEps : 0))) {
        guideX = sx;
        bestDistX = dx;
      }
      const dy = Math.abs(centerY - sy);
      if (dy <= snapMm && (guideY === null || dy < bestDistY - (guideY === boardCenterY ? kSnapTieEps : 0))) {
        guideY = sy;
        bestDistY = dy;
      }
    }
  }

  return {
    x: guideX !== null ? guideX - (centerX - clampedX) : clampedX,
    y: guideY !== null ? guideY - (centerY - clampedY) : clampedY,
    snappedX: guideX !== null,
    snappedY: guideY !== null,
    guideX,
    guideY,
  };
}

export function snapCarveMove(
  item: CarvingItemV1,
  rawX: number,
  rawY: number,
  size: { w: number; h: number },
  options?: { snapMm?: number; disableSnap?: boolean }
): SnapCarveMoveResult {
  const { x, y, snappedX, snappedY } = snapCarveMoveWithGuides(item, rawX, rawY, size, options);
  return { x, y, snappedX, snappedY };
}

export function itemOverhangsBoard(item: CarvingItemV1, size: { w: number; h: number }, eps = 1e-3): boolean {
  const box = carvingBounds(placeItem(item));
  if (!box) return false;
  return box.x0 < -eps || box.x1 > size.w + eps || box.y0 < -eps || box.y1 > size.h + eps;
}

const kDuplicateOffsetMm = 12;
const clampBoardCoord = (v: number, max: number) => Math.max(0, Math.min(Math.max(0, max), v));

/**
 * Duplicate a carving item as a standalone item: clones `art` and `outline`, preserves `height`, `rotation`, `flipX`,
 * `flipY`, strips `generated`, and offsets `(x, y)` by (+12, +12) mm (stepping -12 mm near a max edge) clamped to the board.
 */
export function duplicateCarvingItem(item: CarvingItemV1, board: { w: number; h: number }, newId: string): CarvingItemV1 {
  const stepAxis = (v: number, max: number) => {
    const safeMax = Math.max(0, max);
    return clampBoardCoord(v + kDuplicateOffsetMm <= safeMax ? v + kDuplicateOffsetMm : v - kDuplicateOffsetMm, safeMax);
  };
  return {
    id: newId,
    art: structuredClone(item.art),
    height: item.height,
    x: stepAxis(item.x, board.w),
    y: stepAxis(item.y, board.h),
    rotation: item.rotation,
    ...(item.flipX ? { flipX: true } : {}),
    ...(item.flipY ? { flipY: true } : {}),
    outline: item.outline.map(loop => loop.map(pt => ({ x: pt.x, y: pt.y }))),
  };
}

/** Move a carving item by `(dx, dy)` mm, clamped to `[0, board.w] x [0, board.h]`. */
export function nudgeCarvingItem(item: CarvingItemV1, dx: number, dy: number, board: { w: number; h: number }): { x: number; y: number } {
  return {
    x: clampBoardCoord(item.x + dx, board.w),
    y: clampBoardCoord(item.y + dy, board.h),
  };
}

/** Clamp an item center `(x, y)` in mm to `[0, board.w] x [0, board.h]`. */
export function clampCarvePosition(x: number, y: number, board: { w: number; h: number }): { x: number; y: number } {
  return {
    x: clampBoardCoord(Number.isFinite(x) ? x : 0, board.w),
    y: clampBoardCoord(Number.isFinite(y) ? y : 0, board.h),
  };
}
