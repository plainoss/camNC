import { describe, expect, it } from 'vitest';
import { placeItem, type CarvingItemV1 } from './carving';
import {
  carvingBounds,
  centreX,
  centreY,
  centred,
  clampCarvePosition,
  duplicateCarvingItem,
  itemOverhangsBoard,
  nudgeCarvingItem,
  snapCarveMove,
  snapCarveMoveWithGuides,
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

  describe('snapCarveMoveWithGuides', () => {
    it('snaps to sibling bounding-box centers independently and reports board Y-up guides', () => {
      const item = makeItem({ id: 'a' });
      const sibling = makeItem({
        id: 'b',
        x: 70,
        y: 25,
        // Local [0..40] x [0..10] -> placed box [70..110] x [25..35], center (90, 30).
        outline: rect(0, 0, 40, 10),
      });

      expect(snapCarveMoveWithGuides(item, 92.5, 50, board, { siblings: [item, sibling] })).toEqual({
        x: 90,
        y: 50,
        snappedX: true,
        snappedY: false,
        guideX: 90,
        guideY: null,
      });

      expect(snapCarveMoveWithGuides(item, 92.5, 27, board, { siblings: [item, sibling] })).toEqual({
        x: 90,
        y: 30,
        snappedX: true,
        snappedY: true,
        guideX: 90,
        guideY: 30,
      });
    });

    it('breaks ties within 1e-6 in favor of board center and picks strictly closer siblings', () => {
      const item = makeItem({ id: 'a' });
      const sibling = makeItem({
        id: 'b',
        x: 156,
        y: 76,
        outline: rect(-10, -5, 10, 5),
      });
      // Board center (150, 70); sibling center (156, 76).
      // At (153, 73): equidistant (3 mm from each) -> board center wins.
      expect(snapCarveMoveWithGuides(item, 153, 73, board, { siblings: [sibling] })).toEqual({
        x: 150,
        y: 70,
        snappedX: true,
        snappedY: true,
        guideX: 150,
        guideY: 70,
      });
      // Within 1e-6 closer to sibling than board center -> board center still wins.
      expect(snapCarveMoveWithGuides(item, 153 + 4e-7, 73, board, { siblings: [sibling] }).guideX).toBe(150);
      // Strictly closer to sibling (> 1e-6) -> sibling wins.
      expect(snapCarveMoveWithGuides(item, 153.01, 73.01, board, { siblings: [sibling] })).toEqual({
        x: 156,
        y: 76,
        snappedX: true,
        snappedY: true,
        guideX: 156,
        guideY: 76,
      });
    });

    it('handles rotated and flipped siblings and ignores empty outlines and Shift disableSnap', () => {
      const item = makeItem({ id: 'a' });
      const empty = makeItem({ id: 'empty', x: 90, y: 30, outline: [] });
      // Local [0..40] x [0..20], flipX -> [-40..0] x [0..20], rotate 90 -> [-20..0] x [-40..0], center offset (-10, -20).
      const transformed = makeItem({
        id: 'b',
        x: 100,
        y: 60,
        rotation: 90,
        flipX: true,
        outline: rect(0, 0, 40, 20),
      });
      const tb = carvingBounds(placeItem(transformed))!;
      const expectedCx = (tb.x0 + tb.x1) / 2;
      const expectedCy = (tb.y0 + tb.y1) / 2;
      expect(expectedCx).toBeCloseTo(90, 6);
      expect(expectedCy).toBeCloseTo(40, 6);

      const snapped = snapCarveMoveWithGuides(item, 92, 42, board, { siblings: [empty, transformed] });
      expect(snapped.snappedX).toBe(true);
      expect(snapped.snappedY).toBe(true);
      expect(snapped.guideX).toBeCloseTo(90, 6);
      expect(snapped.guideY).toBeCloseTo(40, 6);

      expect(snapCarveMoveWithGuides(item, 92, 42, board, { disableSnap: true, siblings: [transformed] })).toEqual({
        x: 92,
        y: 42,
        snappedX: false,
        snappedY: false,
        guideX: null,
        guideY: null,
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

  describe('clampCarvePosition', () => {
    it('clamps finite coordinates to [0, board.w] x [0, board.h] and guards non-finite inputs', () => {
      expect(clampCarvePosition(125.5, 42.25, board)).toEqual({ x: 125.5, y: 42.25 });
      expect(clampCarvePosition(-10, 200, board)).toEqual({ x: 0, y: 140 });
      expect(clampCarvePosition(350, -0.1, board)).toEqual({ x: 300, y: 0 });
      expect(clampCarvePosition(Number.NaN, Number.POSITIVE_INFINITY, board)).toEqual({ x: 0, y: 0 });
    });
  });
});
