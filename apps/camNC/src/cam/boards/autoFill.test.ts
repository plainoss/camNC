import { polyNetArea, normalizeAngleDeg, partRotated } from '@wbcnc/cam/nest';
import { describe, expect, it } from 'vitest';
import { autoNest, type SheetPacker } from '../autoNest';
import {
  autoFillFromStock,
  boardGap,
  dropPart,
  nestBoard,
  newBoard,
  rotatePart,
  type BoardV1,
  type PartInstance,
  type StockBoardV1,
} from '../boards';
import { partsClear } from './placement';

const kBit = 3.175;

const rectLoop = (x0: number, y0: number, x1: number, y1: number): [number, number][] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];

const lShapeLoop = (w: number, h: number, arm: number): [number, number][] => [
  [0, 0],
  [w, 0],
  [w, arm],
  [arm, arm],
  [arm, h],
  [0, h],
];

const triangleLoop = (w: number, h: number): [number, number][] => [
  [0, 0],
  [w, 0],
  [0, h],
];

function polyInst(id: string, outer: [number, number][], holes: [number, number][][] = [], t = 18): PartInstance {
  const xs = outer.map(p => p[0]);
  const ys = outer.map(p => p[1]);
  const w = Math.max(...xs) - Math.min(...xs);
  const h = Math.max(...ys) - Math.min(...ys);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const shift = (loop: [number, number][]): [number, number][] => loop.map(([x, y]) => [x - minX, y - minY]);
  const shiftedOuter = shift(outer);
  const shiftedHoles = holes.map(shift);
  return {
    id,
    partId: id,
    name: id,
    size: [w, h, t],
    thickness: t,
    outline: { outer: [shiftedOuter], holes: shiftedHoles },
    shape: { outer: [shiftedOuter], holes: shiftedHoles },
  };
}

describe('autoNest net polygon area & autoFillFromStock true-shape packing', () => {
  it('autoNest uses net polygon area so hollow/L-shaped parts fit tight offcuts whose area < sum(bbox area)', () => {
    // 3 parts each 180x180 bbox (sum bbox = 97,200 > offcut 48,400), but net area = 11,000 each (sum = 33,000 <= 48,400).
    const items = [
      { id: 'L1', w: 180, h: 180, area: 11_000 },
      { id: 'L2', w: 180, h: 180, area: 11_000 },
      { id: 'L3', w: 180, h: 180, area: 11_000 },
    ];
    const sheets = [
      { id: 'offcut', w: 220, h: 220 },
      { id: 'full', w: 1000, h: 1000 },
    ];
    const pack: SheetPacker = (ids, sheet) => {
      if (sheet.w < 220 || sheet.h < 220) return { placed: [], used: [] };
      return {
        placed: ids,
        used: [{ x: 0, y: 0, w: 210, h: 210 }],
      };
    };
    const res = autoNest(items, sheets, pack, { objective: 'wood' });
    expect(res.tooBig).toEqual([]);
    expect(res.short).toEqual([]);
    expect(res.boards).toHaveLength(1);
    expect(res.boards[0]!.sheet.id).toBe('offcut');
    expect(res.boards[0]!.items.sort()).toEqual(['L1', 'L2', 'L3']);
  });

  it('autoNest accepts a tight sheet for frame + in-hole children when net polygon area fits', () => {
    const frameArea = polyNetArea([rectLoop(0, 0, 200, 200)], [rectLoop(25, 25, 175, 175)]);
    const childArea = 60 * 60;
    // Sum bbox area = 40,000 + 3,600 + 3,600 = 47,200 > 215*215 (46,225), while net area = 17,500 + 7,200 = 24,700.
    const items = [
      { id: 'frame', w: 200, h: 200, area: frameArea },
      { id: 'c1', w: 60, h: 60, area: childArea },
      { id: 'c2', w: 60, h: 60, area: childArea },
    ];
    const sheets = [
      { id: 'offcut', w: 215, h: 215 },
      { id: 'sheet', w: 600, h: 400 },
    ];
    const pack: SheetPacker = (ids, sheet) => {
      if (sheet.w < 215 || sheet.h < 215) return { placed: [], used: [] };
      return {
        placed: ids,
        used: [{ x: 5, y: 5, w: 205, h: 205 }],
      };
    };
    const res = autoNest(items, sheets, pack, { objective: 'wood' });
    expect(res.boards).toHaveLength(1);
    expect(res.boards[0]!.sheet.id).toBe('offcut');
  });

  it('autoFillFromStock packs interlocking triangles onto a tight offcut that bounding boxes cannot fit', () => {
    // 4 right triangles 140 x 100: bbox needs 304 x 224; nested 0°/180° fits onto 205 x 290 offcut.
    const triangles = Array.from({ length: 4 }, (_, i) => polyInst(`T${i}`, triangleLoop(140, 100)));
    const stock: StockBoardV1[] = [
      { id: 'offcut', thickness: 18, w: 205, h: 290, quantity: 1 },
      { id: 'big', thickness: 18, w: 800, h: 600 },
    ];
    const base = newBoard(
      [],
      18,
      'oak',
      triangles.map(t => t.id)
    );
    const res = autoFillFromStock([base], triangles, stock, kBit, 'oak', 'boards');
    expect(res.tooBig).toEqual([]);
    expect(res.short).toEqual([]);
    expect(res.boards).toHaveLength(1);
    expect(res.boards[0]!.size).toEqual({ fit: false, w: 205, h: 290 });
    const nest = nestBoard(res.boards[0]!, triangles, kBit);
    expect(nest.unplaced).toEqual([]);
    // At least one triangle flipped 180° (grain-safe)
    expect(nest.placements.some(p => normalizeAngleDeg(p.angleDeg, p.rotated) === 180)).toBe(true);
    expect(nest.placements.every(p => [0, 180].includes(normalizeAngleDeg(p.angleDeg, p.rotated)))).toBe(true);

    // Same sizes as pure rectangles cannot fit on the 205 x 290 offcut -> spills to big sheet
    const rectOnly: PartInstance[] = triangles.map(t => ({
      id: t.id,
      partId: t.partId,
      name: t.name,
      size: t.size,
      thickness: t.thickness,
    }));
    const rectRes = autoFillFromStock([base], rectOnly, stock, kBit, 'oak', 'boards');
    expect(rectRes.boards[0]!.size).toEqual({ fit: false, w: 800, h: 600 });
  });

  it('autoFillFromStock gates in-hole packing on !taped vs taped boards', () => {
    const frame = polyInst('frame', rectLoop(0, 0, 240, 240), [rectLoop(30, 30, 210, 210)]);
    const child1 = polyInst('child1', rectLoop(0, 0, 65, 65));
    const child2 = polyInst('child2', rectLoop(0, 0, 60, 60));
    const instances = [frame, child1, child2];
    const stock: StockBoardV1[] = [
      { id: 'offcut', thickness: 18, w: 265, h: 265, quantity: 1 },
      { id: 'sheet', thickness: 18, w: 600, h: 400, quantity: 1 },
    ];

    // Untaped tabs board: allowInHole is disabled -> cannot pack children inside frame on 265x265
    const untapedBase: BoardV1 = {
      ...newBoard(
        [],
        18,
        'oak',
        instances.map(i => i.id)
      ),
      retention: 'tabs',
    };
    const untapedRes = autoFillFromStock([untapedBase], instances, stock, kBit, 'oak', 'wood');
    expect(untapedRes.tooBig).toEqual([]);
    for (const b of untapedRes.boards) {
      const n = nestBoard(b, instances, kBit);
      expect(n.placements.every(p => !p.inHoleOf)).toBe(true);
    }
    const untapedArea = untapedRes.boards.reduce((s, b) => s + (b.size.fit ? 0 : b.size.w * b.size.h), 0);
    expect(untapedArea).toBeGreaterThan(265 * 265);

    // Taped board: allowInHole is enabled -> packs frame + both children onto the single 265x265 offcut!
    const tapedBase: BoardV1 = { ...untapedBase, retention: 'skin', taped: true };
    const tapedRes = autoFillFromStock([tapedBase], instances, stock, kBit, 'oak', 'wood');
    expect(tapedRes.tooBig).toEqual([]);
    expect(tapedRes.short).toEqual([]);
    expect(tapedRes.boards).toHaveLength(1);
    expect(tapedRes.boards[0]!.size).toEqual({ fit: false, w: 265, h: 265 });
    const tapedNest = nestBoard(tapedRes.boards[0]!, instances, kBit);
    expect(tapedNest.unplaced).toEqual([]);
    expect(tapedNest.placements.filter(p => p.inHoleOf === 'frame')).toHaveLength(2);
  });

  it('autoFillFromStock respects board rotation policy (grain vs cardinal vs none)', () => {
    const longL = polyInst('longL', lShapeLoop(320, 95, 28));
    const stock: StockBoardV1[] = [{ id: 'narrow', thickness: 18, w: 120, h: 350 }];

    const grainBoard: BoardV1 = { ...newBoard([], 18, 'oak', ['longL']), rotation: 'grain' };
    const grainRes = autoFillFromStock([grainBoard], [longL], stock, kBit, 'oak');
    expect(grainRes.tooBig).toEqual(['longL']);

    const cardinalBoard: BoardV1 = { ...grainBoard, rotation: 'cardinal' };
    const cardinalRes = autoFillFromStock([cardinalBoard], [longL], stock, kBit, 'oak');
    expect(cardinalRes.tooBig).toEqual([]);
    expect(cardinalRes.boards).toHaveLength(1);
    const cardinalNest = nestBoard(cardinalRes.boards[0]!, [longL], kBit);
    expect(cardinalNest.unplaced).toEqual([]);
    expect(partRotated(cardinalNest.placements[0]!)).toBe(true);

    // 'none' keeps 0° (needs 400 x 300) while 'grain' allows 180° to pack both interlocking triangles on 225 x 175
    const pair = [polyInst('T1', triangleLoop(180, 140)), polyInst('T2', triangleLoop(180, 140))];
    const compactStock: StockBoardV1[] = [
      { id: 'tight', thickness: 18, w: 225, h: 175, quantity: 1 },
      { id: 'wide', thickness: 18, w: 400, h: 300 },
    ];
    const lockedRes = autoFillFromStock(
      [{ ...newBoard([], 18, 'oak', ['T1', 'T2']), rotation: 'none' }],
      pair,
      compactStock,
      kBit,
      'oak',
      'boards'
    );
    const lockedNest = nestBoard(lockedRes.boards[0]!, pair, kBit);
    expect(lockedNest.placements.every(p => normalizeAngleDeg(p.angleDeg, p.rotated) === 0)).toBe(true);
    expect(lockedRes.boards).toHaveLength(1);
    expect(lockedRes.boards[0]!.size).toEqual({ fit: false, w: 400, h: 300 });

    const grainPairRes = autoFillFromStock(
      [{ ...newBoard([], 18, 'oak', ['T1', 'T2']), rotation: 'grain' }],
      pair,
      compactStock,
      kBit,
      'oak',
      'boards'
    );
    expect(grainPairRes.boards).toHaveLength(1);
    expect(grainPairRes.boards[0]!.size).toEqual({ fit: false, w: 225, h: 175 });
    const grainPairNest = nestBoard(grainPairRes.boards[0]!, pair, kBit);
    expect(grainPairNest.placements.some(p => normalizeAngleDeg(p.angleDeg, p.rotated) === 180)).toBe(true);
  });
});

describe('stale inHoleOf regression (Wave 1 Gate 2)', () => {
  it('dropPart clears child inHoleOf when enclosing parent moves away and blocks solid rim overlap', () => {
    const frame = polyInst('frame', rectLoop(0, 0, 220, 220), [rectLoop(40, 40, 180, 180)]);
    const child = polyInst('child', rectLoop(0, 0, 60, 60));
    const instances = [frame, child];

    const dropBoard: BoardV1 = {
      ...newBoard([], 18, 'oak', ['frame', 'child']),
      retention: 'skin',
      taped: true,
      size: { fit: false, w: 600, h: 400 },
      pinned: ['frame', 'child'],
      layout: {
        w: 600,
        h: 400,
        at: {
          frame: { x: 10, y: 10, rotated: false },
          child: { x: 90, y: 90, rotated: false, inHoleOf: 'frame' },
        },
      },
    };

    // Moving frame so its solid rim [70..110] overlaps child [90..150] must be blocked.
    const blockedDrop = dropPart(dropBoard, instances, kBit, 'frame', { x: 70, y: 10, rotated: false });
    expect(blockedDrop.exact).toBe(false);

    // Moving frame far away (clear of child's outer solid) must clear stale inHoleOf on child.
    const movedDrop = dropPart(dropBoard, instances, kBit, 'frame', { x: 300, y: 10, rotated: false });
    expect(movedDrop.exact).toBe(true);
    expect(movedDrop.board.layout?.at['child']?.inHoleOf).toBeUndefined();
  });

  it('rotatePart clears child inHoleOf when enclosing parent rotates away and blocks solid rim overlap', () => {
    const asymFrame = polyInst('frame', rectLoop(0, 0, 400, 180), [rectLoop(15, 20, 145, 160)]);
    const child = polyInst('child', rectLoop(0, 0, 60, 60));
    const asymInstances = [asymFrame, child];
    const makeAsymBoard = (size: BoardV1['size'], childAt: { x: number; y: number }): BoardV1 => ({
      ...newBoard([], 18, 'oak', ['frame', 'child']),
      retention: 'skin',
      taped: true,
      rotation: 'cardinal',
      size,
      pinned: ['frame', 'child'],
      layout: {
        w: size.fit ? 420 : size.w,
        h: size.fit ? 310 : size.h,
        at: {
          frame: { x: 10, y: 120, rotated: false },
          child: { ...childAt, rotated: false, inHoleOf: 'frame' },
        },
      },
    });

    for (const size of [{ fit: false, w: 600, h: 450 }, { fit: true }] as const) {
      // Child at (40, 180) -> [40..100]: after 90 deg rotation frame occupies [120..300, 10..410], clear by 20 mm.
      const rotClear = rotatePart(makeAsymBoard(size, { x: 40, y: 180 }), asymInstances, kBit, 'frame', 90);
      expect(rotClear.rotated).toBe(true);
      expect(rotClear.board.layout?.at['child']?.inHoleOf).toBeUndefined();

      // Child at (70, 180) -> [70..130]: after 90 deg rotation frame's solid rim [120..140] overlaps child.
      const rotBlocked = rotatePart(makeAsymBoard(size, { x: 70, y: 180 }), asymInstances, kBit, 'frame', 90);
      expect(rotBlocked.rotated).toBe(false);
    }
  });

  it('partsClear does not trust stale inHoleOf when child is outside hole and overlaps frame solid', () => {
    const frame = polyInst('frame', rectLoop(0, 0, 220, 220), [rectLoop(40, 40, 180, 180)]);
    const child = polyInst('child', rectLoop(0, 0, 60, 60));
    const framePos = { x: 10, y: 10, rotated: false };
    const gap = boardGap(kBit, 'skin');

    for (const childPos of [
      { x: 15, y: 15, rotated: false, inHoleOf: 'frame' }, // overlaps inner rim [10..50]
      { x: 0, y: 90, rotated: false, inHoleOf: 'frame' }, // straddles outer edge at x=10
      { x: 233, y: 90, rotated: false, inHoleOf: 'frame' }, // within gap (3 mm < 7.175 mm) outside frame
    ]) {
      expect(partsClear(child, childPos, frame, framePos, gap)).toBe(false);
      expect(partsClear(frame, framePos, child, childPos, gap)).toBe(false);
    }
  });

  it('nestBoard preserves depth-2 inHoleOf placements even when grandchild precedes parent in board.items', () => {
    const a = polyInst('a', rectLoop(0, 0, 360, 360), [rectLoop(40, 40, 320, 320)]);
    const b = polyInst('b', rectLoop(0, 0, 220, 220), [rectLoop(40, 40, 180, 180)]);
    const c = polyInst('c', rectLoop(0, 0, 60, 60));
    const instances = [a, b, c];

    const board: BoardV1 = {
      ...newBoard([], 18, 'oak', ['c', 'b', 'a']),
      retention: 'skin',
      taped: true,
      size: { fit: false, w: 400, h: 400 },
      pinned: ['a', 'b', 'c'],
      layout: {
        w: 400,
        h: 400,
        at: {
          a: { x: 10, y: 10, rotated: false },
          b: { x: 80, y: 80, rotated: false, inHoleOf: 'a' },
          c: { x: 160, y: 160, rotated: false, inHoleOf: 'b' },
        },
      },
    };

    const nest = nestBoard(board, instances, kBit);
    expect(nest.unplaced).toEqual([]);
    expect(nest.placements.find(p => p.id === 'a')).toMatchObject({ x: 10, y: 10 });
    expect(nest.placements.find(p => p.id === 'b')).toMatchObject({ x: 80, y: 80, inHoleOf: 'a' });
    expect(nest.placements.find(p => p.id === 'c')).toMatchObject({ x: 160, y: 160, inHoleOf: 'b' });
  });
});
