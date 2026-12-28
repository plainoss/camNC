import { describe, expect, it } from 'vitest';
import { kDefaultTabs, nestBoard, type BoardV1, type PartInstance } from '../boards';
import type { JobBoard } from '../useJobBoards';
import { applyBoardMarginFix, findBoardMarginFixes } from './marginFix';

const makeInst = (id: string, name: string, w: number, h: number, t = 30): PartInstance => ({
  id,
  partId: id,
  name,
  size: [w, h, t],
  thickness: t,
});

const makeJobBoard = (board: BoardV1, instances: PartInstance[], bit: number): JobBoard => ({
  board,
  nest: nestBoard(board, instances, bit, { holds: false }),
  request: {} as JobBoard['request'],
});

describe('findBoardMarginFixes', () => {
  it('detects a fixed 90x90 board overflowing at margin 8 with a 79.92 mm part and offers max 5 mm', () => {
    const inst = makeInst('p1', 'Part 1', 79.92, 79.92, 30);
    const board: BoardV1 = {
      id: 'b1',
      name: 'A',
      thickness: 30,
      material: 'oak',
      size: { fit: false, w: 90, h: 90 },
      retention: 'skin',
      margin: 8,
      tabs: kDefaultTabs,
      items: ['p1'],
    };
    const fixes = findBoardMarginFixes([makeJobBoard(board, [inst], 6)], [inst], 6, {});
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      boardId: 'b1',
      name: 'A',
      w: 90,
      h: 90,
      currentMargin: 8,
      maxMargin: 5,
      tabsRisk: false,
      unplacedCount: 1,
    });
  });

  it('flags tabsRisk when maxMargin drops below bit + 3.5 mm on a tabs board', () => {
    const inst = makeInst('p1', 'Part 1', 79.92, 79.92, 30);
    const board: BoardV1 = {
      id: 'b1',
      name: 'A',
      thickness: 30,
      material: 'oak',
      size: { fit: false, w: 90, h: 90 },
      retention: 'tabs',
      margin: 9.5,
      tabs: kDefaultTabs,
      items: ['p1'],
    };
    const fixes = findBoardMarginFixes([makeJobBoard(board, [inst], 6)], [inst], 6, {});
    expect(fixes).toHaveLength(1);
    expect(fixes[0]?.maxMargin).toBe(5);
    expect(fixes[0]?.tabsRisk).toBe(true);
  });

  it('skips fixed boards that still overflow even at 0 mm margin', () => {
    const inst = makeInst('p1', 'Too big', 100, 100, 18);
    const board: BoardV1 = {
      id: 'b1',
      name: 'A',
      thickness: 18,
      material: 'plywood',
      size: { fit: false, w: 90, h: 90 },
      retention: 'skin',
      margin: 8,
      tabs: kDefaultTabs,
      items: ['p1'],
    };
    expect(findBoardMarginFixes([makeJobBoard(board, [inst], 6)], [inst], 6, {})).toEqual([]);
  });

  it('skips fitted boards, cut boards, and set-aside parts', () => {
    const inst = makeInst('p1', 'Part 1', 79.92, 79.92, 30);
    const base: BoardV1 = {
      id: 'b1',
      name: 'A',
      thickness: 30,
      material: 'oak',
      size: { fit: true },
      retention: 'skin',
      margin: 8,
      tabs: kDefaultTabs,
      items: ['p1'],
    };
    const cut: BoardV1 = {
      ...base,
      id: 'b2',
      size: { fit: false, w: 90, h: 90 },
      cut: { at: 1, keys: ['k1'] },
    };
    const aside: BoardV1 = {
      ...base,
      id: 'b3',
      size: { fit: false, w: 90, h: 90 },
      setAside: { p1: { x: 0, y: 0, rotated: false } },
    };
    expect(findBoardMarginFixes([makeJobBoard(base, [inst], 6)], [inst], 6, {})).toEqual([]);
    expect(findBoardMarginFixes([makeJobBoard(cut, [inst], 6)], [inst], 6, {})).toEqual([]);
    expect(findBoardMarginFixes([makeJobBoard(aside, [inst], 6)], [inst], 6, {})).toEqual([]);
  });

  it('skips boards whose parts already fit', () => {
    const inst = makeInst('p1', 'Part 1', 79.92, 79.92, 30);
    const board: BoardV1 = {
      id: 'b1',
      name: 'A',
      thickness: 30,
      material: 'oak',
      size: { fit: false, w: 96, h: 96 },
      retention: 'skin',
      margin: 8,
      tabs: kDefaultTabs,
      items: ['p1'],
    };
    expect(findBoardMarginFixes([makeJobBoard(board, [inst], 6)], [inst], 6, {})).toEqual([]);
  });

  it('probes margin fits cleanly even when board.pinned is set', () => {
    const inst = makeInst('p1', 'Part 1', 79.92, 79.92, 30);
    const board: BoardV1 = {
      id: 'b1',
      name: 'A',
      thickness: 30,
      material: 'oak',
      size: { fit: false, w: 90, h: 90 },
      retention: 'skin',
      margin: 8,
      tabs: kDefaultTabs,
      items: ['p1'],
      pinned: ['p1'],
      layout: { w: 90, h: 90, at: { p1: { x: 8, y: 8, rotated: false } } },
    };
    const fixes = findBoardMarginFixes([makeJobBoard(board, [inst], 6)], [inst], 6, {});
    expect(fixes).toHaveLength(1);
    expect(fixes[0]?.maxMargin).toBe(5);
  });
});

describe('applyBoardMarginFix', () => {
  it('clears dangling board.pinned IDs and reports movedPinned when falling back to layout: undefined', () => {
    const a = makeInst('p1', 'Part 1', 40, 80, 18);
    const b = makeInst('p2', 'Part 2', 35, 80, 18);
    // Board is 90x90; at margin 5 mm inner width is 80 mm and both parts fit side-by-side (40 + 5 + 35 = 80),
    // but with a partial layout that only placed pinned p1 in the middle, p2 cannot fit until layout/pinned are cleared.
    const board: BoardV1 = {
      id: 'b1',
      name: 'A',
      thickness: 18,
      material: 'plywood',
      size: { fit: false, w: 90, h: 90 },
      retention: 'skin',
      margin: 8,
      gap: 5,
      tabs: kDefaultTabs,
      items: ['p1', 'p2'],
      pinned: ['p1'],
      layout: {
        w: 90,
        h: 90,
        at: {
          p1: { x: 25, y: 5, rotated: false },
        },
      },
    };
    const res = applyBoardMarginFix(board, 5, [a, b], 5, { holds: false });
    expect(res.movedPinned).toBe(true);
    expect(res.board.layout).toBeUndefined();
    expect(res.board.pinned).toBeUndefined();
    expect(nestBoard(res.board, [a, b], 5, { holds: false }).unplaced).toEqual([]);
  });

  it('preserves pinned and layout when respacing fits all parts without clearing layout', () => {
    const inst = makeInst('p1', 'Part 1', 60, 60, 18);
    const board: BoardV1 = {
      id: 'b1',
      name: 'A',
      thickness: 18,
      material: 'plywood',
      size: { fit: false, w: 90, h: 90 },
      retention: 'skin',
      margin: 18,
      gap: 6,
      tabs: kDefaultTabs,
      items: ['p1'],
      pinned: ['p1'],
      layout: { w: 90, h: 90, at: { p1: { x: 18, y: 18, rotated: false } } },
    };
    const res = applyBoardMarginFix(board, 5, [inst], 6, { holds: false });
    expect(res.movedPinned).toBe(false);
    expect(res.board.pinned).toEqual(['p1']);
    expect(res.board.layout).toBeDefined();
    expect(nestBoard(res.board, [inst], 6, { holds: false }).unplaced).toEqual([]);
  });

  it('preserves board.pinned and reports movedPinned: false when board.layout is already undefined and parts fit', () => {
    const inst = makeInst('p1', 'Part 1', 79.92, 79.92, 30);
    const board: BoardV1 = {
      id: 'b1',
      name: 'A',
      thickness: 30,
      material: 'oak',
      size: { fit: false, w: 90, h: 90 },
      retention: 'skin',
      margin: 8,
      gap: 10,
      tabs: kDefaultTabs,
      items: ['p1'],
      pinned: ['p1'],
    };
    const res = applyBoardMarginFix(board, 5, [inst], 6, { holds: false });
    expect(res.movedPinned).toBe(false);
    expect(res.board.layout).toBeUndefined();
    expect(res.board.pinned).toEqual(['p1']);
    expect(nestBoard(res.board, [inst], 6, { holds: false }).unplaced).toEqual([]);
  });
});
