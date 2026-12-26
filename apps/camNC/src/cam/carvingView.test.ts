import { describe, expect, it } from 'vitest';
import { placeItem, type CarvingItemV1 } from './carving';
import {
  carvingBounds,
  centreX,
  centreY,
  centred,
  duplicateCarvingItem,
  itemOverhangsBoard,
  nudgeCarvingItem,
  snapCarveMove,
} from './carvingView';

const rect = (x0: number, y0: number, x1: number, y1: number) => [
  [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
  ],
];

const makeItem = (overrides: Partial<CarvingItemV1> = {}): CarvingItemV1 => ({
  id: 'item-1',
  art: { kind: 'svg', svg: '<svg/>', fileName: 'box.svg' },
  height: 20,
  x: 60,
  y: 40,
  rotation: 0,
  outline: rect(-20, -10, 20, 10),
  ...overrides,
});

const board = { w: 300, h: 140 };

describe('carvingView axis centering, center snap, and overhang helpers', () => {
  describe('centreX and centreY', () => {
    it('centers horizontally or vertically while preserving the other axis', () => {
      const item = makeItem({ x: 55, y: 32 });
      expect(centreX(item, board)).toEqual({ x: 150, y: 32 });
      expect(centreY(item, board)).toEqual({ x: 55, y: 70 });
      expect(centred(item, board)).toEqual({ x: 150, y: 70 });
    });

    it('handles off-origin and rotated outlines using placed bounds', () => {
      const item = makeItem({
        x: 45,
        y: 25,
        rotation: 37,
        outline: rect(0, -5, 40, 25),
      });

      const cx = centreX(item, board);
      expect(cx.y).toBe(25);
      const placedX = carvingBounds(placeItem({ ...item, ...cx }))!;
      expect((placedX.x0 + placedX.x1) / 2).toBeCloseTo(board.w / 2, 6);

      const cy = centreY(item, board);
      expect(cy.x).toBe(45);
      const placedY = carvingBounds(placeItem({ ...item, ...cy }))!;
      expect((placedY.y0 + placedY.y1) / 2).toBeCloseTo(board.h / 2, 6);
    });

    it('falls back to board center on the centered axis when outline is empty', () => {
      const empty = makeItem({ x: 40, y: 30, outline: [] });
      expect(centreX(empty, board)).toEqual({ x: 150, y: 30 });
      expect(centreY(empty, board)).toEqual({ x: 40, y: 70 });
    });
  });

  describe('snapCarveMove', () => {
    it('clamps to [0, w] x [0, h] before evaluating snap', () => {
      const item = makeItem();
      expect(snapCarveMove(item, -25, 220, board)).toEqual({
        x: 0,
        y: 140,
        snappedX: false,
        snappedY: false,
      });
    });

    it('snaps X and Y independently within default 4 mm threshold', () => {
      const item = makeItem();

      expect(snapCarveMove(item, 154, 40, board)).toEqual({
        x: 150,
        y: 40,
        snappedX: true,
        snappedY: false,
      });
      expect(snapCarveMove(item, 40, 66, board)).toEqual({
        x: 40,
        y: 70,
        snappedX: false,
        snappedY: true,
      });
      expect(snapCarveMove(item, 147.5, 73.5, board)).toEqual({
        x: 150,
        y: 70,
        snappedX: true,
        snappedY: true,
      });
      expect(snapCarveMove(item, 154.01, 65.99, board)).toEqual({
        x: 154.01,
        y: 65.99,
        snappedX: false,
        snappedY: false,
      });
    });

    it('respects custom snapMm and guarantees no snap when disableSnap is true', () => {
      const item = makeItem();
      expect(snapCarveMove(item, 157, 77, board, { snapMm: 8 })).toEqual({
        x: 150,
        y: 70,
        snappedX: true,
        snappedY: true,
      });
      expect(snapCarveMove(item, 150, 70, board, { disableSnap: true })).toEqual({
        x: 150,
        y: 70,
        snappedX: false,
        snappedY: false,
      });
    });

    it('snaps rotated off-origin outlines by their placed bounding box center', () => {
      const item = makeItem({
        rotation: 90,
        outline: rect(0, 0, 40, 20),
      });
      // At rotation 90, local [0..40] x [0..20] maps to [-20..0] x [0..40], so box center is (x - 10, y + 20).
      // To place box center at (152, 68), raw item origin is (162, 48).
      const snapped = snapCarveMove(item, 162, 48, board);
      expect(snapped.snappedX).toBe(true);
      expect(snapped.snappedY).toBe(true);
      const placed = carvingBounds(placeItem({ ...item, x: snapped.x, y: snapped.y }))!;
      expect((placed.x0 + placed.x1) / 2).toBeCloseTo(board.w / 2, 6);
      expect((placed.y0 + placed.y1) / 2).toBeCloseTo(board.h / 2, 6);
    });

    it('falls back to clamped pointer position when outline is empty', () => {
      const empty = makeItem({ outline: [] });
      expect(snapCarveMove(empty, 152, 30, board)).toEqual({
        x: 150,
        y: 30,
        snappedX: true,
        snappedY: false,
      });
    });
  });

  describe('itemOverhangsBoard', () => {
    it('returns false for empty outline or items inside or flush within eps', () => {
      expect(itemOverhangsBoard(makeItem({ outline: [] }), board)).toBe(false);
      expect(itemOverhangsBoard(makeItem({ x: 150, y: 70 }), board)).toBe(false);
      expect(itemOverhangsBoard(makeItem({ x: 150, y: 70, outline: rect(-150, -70, 150, 70) }), board)).toBe(false);
      expect(itemOverhangsBoard(makeItem({ x: 150, y: 70, outline: rect(-150.0005, -70.0005, 150.0005, 70.0005) }), board)).toBe(false);
    });

    it('returns true when placed bounds cross any edge or rotate past an edge', () => {
      expect(itemOverhangsBoard(makeItem({ x: 19, y: 70 }), board)).toBe(true);
      expect(itemOverhangsBoard(makeItem({ x: 281, y: 70 }), board)).toBe(true);
      expect(itemOverhangsBoard(makeItem({ x: 150, y: 9 }), board)).toBe(true);
      expect(itemOverhangsBoard(makeItem({ x: 150, y: 131 }), board)).toBe(true);

      const wide = makeItem({ x: 150, y: 70, height: 40, outline: rect(-90, -20, 90, 20) });
      expect(itemOverhangsBoard(wide, board)).toBe(false);
      expect(itemOverhangsBoard({ ...wide, rotation: 45 }, board)).toBe(true);
    });
  });

  describe('duplicateCarvingItem', () => {
    it('offsets (+12, +12), clones art/outline, preserves flip/rotation/height, and strips generated', () => {
      const source = makeItem({
        x: 60,
        y: 40,
        rotation: 25,
        flipX: true,
        flipY: false,
        generated: {
          assetId: 'asset-1',
          sourceSvg: '<svg/>',
          prompt: 'oak leaf',
          summary: 'Oak leaf',
          detail: 'balanced',
          width: 40,
          height: 20,
          checkedFor: 'key-1',
        },
      });
      const copy = duplicateCarvingItem(source, board, 'item-2');
      expect(copy.id).toBe('item-2');
      expect(copy.x).toBe(72);
      expect(copy.y).toBe(52);
      expect(copy.height).toBe(20);
      expect(copy.rotation).toBe(25);
      expect(copy.flipX).toBe(true);
      expect('flipY' in copy).toBe(false);
      expect('generated' in copy).toBe(false);
      expect(copy.art).toEqual(source.art);
      expect(copy.art).not.toBe(source.art);
      expect(copy.outline).toEqual(source.outline);
      expect(copy.outline[0]).not.toBe(source.outline[0]);
    });

    it('steps -12 mm on any axis near the max board edge and clamps to [0, w] x [0, h]', () => {
      const nearMax = makeItem({ x: 295, y: 135 });
      const copy = duplicateCarvingItem(nearMax, board, 'item-edge');
      expect(copy.x).toBe(283);
      expect(copy.y).toBe(123);

      const pastMax = makeItem({ x: 350, y: 140 });
      const copyClamped = duplicateCarvingItem(pastMax, board, 'item-clamp');
      expect(copyClamped.x).toBe(300);
      expect(copyClamped.y).toBe(128);
    });
  });

  describe('nudgeCarvingItem', () => {
    it('moves by delta and clamps within [0, board.w] x [0, board.h]', () => {
      const item = makeItem({ x: 10, y: 139.5 });
      expect(nudgeCarvingItem(item, 1, -0.5, board)).toEqual({ x: 11, y: 139 });
      expect(nudgeCarvingItem(item, -20, 5, board)).toEqual({ x: 0, y: 140 });
      expect(nudgeCarvingItem(makeItem({ x: 299.5, y: 0.2 }), 1, -1, board)).toEqual({ x: 300, y: 0 });
    });
  });
});
