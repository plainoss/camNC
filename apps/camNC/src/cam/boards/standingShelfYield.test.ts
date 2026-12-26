import { polyNetArea, type Poly2D } from '@wbcnc/cam/nest';
import { describe, expect, it } from 'vitest';
import settleBoards from '../../../../../packages/cam/test/fixtures/settle-boards.json';
import { layoutSummary, nestBoard, newBoard, placedRect, type BoardV1, type PartInstance } from '../boards';
import type { Outline2D } from '../camTypes';
import { insideMargin, partsClear } from './placement';

const BIT = 3.175;
const THICKNESS_A = 8;
const THICKNESS_B = 3;

const fixture = settleBoards['kinderregal-standing'];

function toOutline(loops: number[][][]): Outline2D {
  return loops.map(loop => loop.map(([x = 0, y = 0]): [number, number] => [x, y]));
}

function boardAParts(withShape: boolean): PartInstance[] {
  return fixture.parts.map(p => ({
    id: p.id,
    partId: p.id,
    name: p.name,
    size: [p.w, p.h, THICKNESS_A],
    thickness: THICKNESS_A,
    ...(withShape && { shape: { outer: toOutline(p.loops), holes: [] } }),
  }));
}

function fixedBoard(id: string, name: string, thickness: number, w: number, h: number, items: string[]): BoardV1 {
  return {
    ...newBoard([], thickness, 'plywood', items, id),
    name,
    size: { fit: false, w, h },
    retention: 'tabs',
    rotation: 'grain',
  };
}

describe('Standing Shelf (kinderregal-standing) yield and width pinning', () => {
  const shapedParts = boardAParts(true);
  const bboxParts = boardAParts(false);
  const boardA = fixedBoard(
    'board-a',
    'A',
    THICKNESS_A,
    fixture.w,
    fixture.h,
    shapedParts.map(p => p.id)
  );

  it('explains the 75% -> 70% Board A yield delta strictly via polyNetArea excluding arch and finger-joint voids', () => {
    const nest = nestBoard(boardA, shapedParts, BIT, { holds: false });
    const bboxNest = nestBoard(boardA, bboxParts, BIT, { holds: false });

    expect(nest.unplaced).toEqual([]);
    expect(bboxNest.unplaced).toEqual([]);
    expect(nest.board).toEqual({ w: 574, h: 751 });
    expect(bboxNest.board).toEqual({ w: 574, h: 751 });

    const boardArea = fixture.w * fixture.h;
    const netAreaSum = shapedParts.reduce((sum, inst) => sum + polyNetArea(inst.shape!.outer, inst.shape!.holes), 0);
    const bboxAreaSum = bboxParts.reduce((sum, inst) => sum + inst.size[0] * inst.size[1], 0);

    expect(netAreaSum).toBeLessThan(bboxAreaSum);
    expect(nest.yield).toBeCloseTo(netAreaSum / boardArea, 6);
    expect(bboxNest.yield).toBeCloseTo(bboxAreaSum / boardArea, 6);
    expect(nest.yield).toBeCloseTo(0.695, 2);
    expect(bboxNest.yield).toBeCloseTo(0.75, 2);
    expect(Math.round(nest.yield * 100)).toBe(70);
    expect(Math.round(bboxNest.yield * 100)).toBe(75);
  });

  it('keeps left and right placed cleanly on 574 x 751 under grain rotation without overlap or out-of-bounds', () => {
    const nest = nestBoard(boardA, shapedParts, BIT, { holds: false });
    const byId = new Map(shapedParts.map(p => [p.id, p]));

    expect(nest.unplaced).toEqual([]);
    expect(nest.placements).toHaveLength(shapedParts.length);

    const left = shapedParts.find(p => p.name === 'left')!;
    const right = shapedParts.find(p => p.name === 'right')!;
    const leftPlacement = nest.placements.find(p => p.id === left.id)!;
    const rightPlacement = nest.placements.find(p => p.id === right.id)!;
    expect(placedRect(leftPlacement, left)).toMatchObject({ w: 560, h: 140 });
    expect(placedRect(rightPlacement, right)).toMatchObject({ w: 560, h: 140 });

    // Both 560 mm parts retain full 140 mm bbox height across x in [75.4, 487.5], preventing vertical interlocking.
    const fullHeightSpan = (loops: Poly2D[]) => {
      const pts = loops.flat();
      const bottomXs = pts.filter(([, y]) => y <= 1).map(([x]) => x);
      const topXs = pts.filter(([, y]) => y >= 139).map(([x]) => x);
      return {
        minX: Math.max(Math.min(...bottomXs), Math.min(...topXs)),
        maxX: Math.min(Math.max(...bottomXs), Math.max(...topXs)),
      };
    };
    const leftSpan = fullHeightSpan(left.shape!.outer);
    const rightSpan = fullHeightSpan(right.shape!.outer);
    expect(Math.max(leftSpan.minX, rightSpan.minX)).toBeCloseTo(75.4, 1);
    expect(Math.min(leftSpan.maxX, rightSpan.maxX)).toBeCloseTo(487.5, 1);

    for (const p of nest.placements) {
      const inst = byId.get(p.id)!;
      expect(insideMargin(placedRect(p, inst), nest.margin, nest.board)).toBe(true);
    }
    for (let i = 0; i < nest.placements.length; i++) {
      for (let j = i + 1; j < nest.placements.length; j++) {
        const a = nest.placements[i]!;
        const b = nest.placements[j]!;
        expect(partsClear(byId.get(a.id)!, a, byId.get(b.id)!, b, nest.gap)).toBe(true);
      }
    }
  });

  it('reproduces the 80% -> 76% two-board weighted layoutSummary with synthetic rectangular Board B (back)', () => {
    const nestA = nestBoard(boardA, shapedParts, BIT, { holds: false });
    const bboxNestA = nestBoard(boardA, bboxParts, BIT, { holds: false });

    const backPart: PartInstance = {
      id: 'back',
      partId: 'back',
      name: 'back',
      size: [380, 400, THICKNESS_B],
      thickness: THICKNESS_B,
    };
    const boardB = fixedBoard('board-b', 'B', THICKNESS_B, 394, 414, ['back']);
    const nestB = nestBoard(boardB, [backPart], BIT, { holds: false });

    expect(nestB.unplaced).toEqual([]);
    expect(nestB.board).toEqual({ w: 394, h: 414 });
    expect(nestB.yield).toBeCloseTo((380 * 400) / (394 * 414), 6);

    const netAreaSum = shapedParts.reduce((sum, inst) => sum + polyNetArea(inst.shape!.outer, inst.shape!.holes), 0) + 380 * 400;
    const bboxAreaSum = bboxParts.reduce((sum, inst) => sum + inst.size[0] * inst.size[1], 0) + 380 * 400;
    const totalBoardArea = 574 * 751 + 394 * 414;

    expect(Math.round((100 * netAreaSum) / totalBoardArea)).toBe(76);
    expect(Math.round((100 * bboxAreaSum) / totalBoardArea)).toBe(80);
    expect(layoutSummary([{ nest: nestA }, { nest: nestB }])).toBe('2 boards, 76 % yield');
    expect(layoutSummary([{ nest: bboxNestA }, { nest: nestB }])).toBe('2 boards, 80 % yield');
  });
});
