import { beforeAll, describe, expect, it } from 'vitest';
import { readGcode, type Move } from './analyze';
import {
  boardBits,
  boardGap,
  boardToolKeys,
  boardWork,
  camBoard,
  defaultMargin,
  fitCompact,
  fitOnMachine,
  holdOptionsOf,
  holdsOnParts,
  jobHoldClashes,
  nestOnSize,
  orderBoardQueue,
  partPolygonToBoard,
  partToBoard,
  partWork,
  releasesAtEnd,
  rotateAboutOrigin,
  splitByBit,
  transformOperation,
  usesTabs,
  type BoardPart,
  type BoardSpec,
  type HoldDown,
} from './board';
import * as boardGeometry from './boardGeometry';
import * as boardModel from './boardModel';
import * as boardTypes from './boardTypes';
import * as camIndex from './index';
import { planTabs } from './tabPlan';
import { extractFeatures, type PartFeatures } from './features';
import { difference } from './geom';
import { readStep } from './fixtures';
import { toGcode } from './gcode';
import { detectFlat, loadStep } from './import';
import { nestRects, placedSize } from './nest';
import { checkGcodeSafety } from './safety';
import { planBoard } from './plan';
import { DEFAULT_SETTINGS, DEFAULT_TABS, type PartCam, type Tool } from './toolpaths';

interface Part {
  name: string;
  size: [number, number, number];
  features: PartFeatures;
}

const T6: Tool = { number: 1, diameter: 6, name: 'flat end mill 6' };
const T3: Tool = { number: 2, diameter: 3.175, name: 'flat end mill 1/8"' };

let parts: Part[] = [];

beforeAll(async () => {
  const { bodies } = await loadStep(readStep('kinderregal eiche'));
  parts = bodies
    .map(detectFlat)
    .filter(p => Math.abs(p.thickness - 8) < 0.01)
    .map(p => ({ name: p.name, size: p.size, features: extractFeatures(p.mesh, p.thickness) }));
});

/** Nest the parts on one fitted board and turn the result into a BoardSpec. */
function nestBoard(
  ps: Part[],
  opts: { gap: number; holdDown?: HoldDown; canRotate?: boolean; board?: { w: number; h: number } }
): BoardSpec {
  const res = nestRects(
    ps.map(p => ({ id: p.name, w: p.size[0], h: p.size[1], canRotate: opts.canRotate })),
    { gap: opts.gap, margin: 20, board: opts.board }
  );
  expect(res.unplaced).toEqual([]);
  return {
    id: 'b1',
    name: 'Board 1',
    w: res.board.w,
    h: res.board.h,
    thickness: 8,
    holdDown: opts.holdDown ?? 'fixture-tape',
    parts: res.placements.map(pl => {
      const p = ps.find(q => q.name === pl.id)!;
      return { id: p.name, name: p.name, features: p.features, size: p.size, x: pl.x, y: pl.y, rotated: pl.rotated };
    }),
  };
}

/** The moves of each operation of a board program, split at the `(OP i/n ...)` markers in a single pass. */
function movesByOp(gcode: string): Move[][] {
  const lines = gcode.split('\n');
  const markers = lines.flatMap((l, i) => (l.startsWith('(OP ') ? [i] : []));
  // Track state linearly across op slices instead of re-parsing the full prefix per operation.
  const out: Move[][] = [];
  let initialWorkPosition: [number, number, number] = [0, 0, 0];
  for (let i = 0; i < markers.length; i++) {
    const start = markers[i]!;
    const end = markers[i + 1] ?? lines.length;
    const moves = readGcode(lines.slice(start, end).join('\n'), { initialWorkPosition });
    if (moves.length) initialWorkPosition = [...moves[moves.length - 1]!.to];
    out.push(moves);
  }
  return out;
}

/** The placement rectangle of a part (turned parts swap width and height). */
function placedRect(p: BoardPart) {
  const { w, h } = placedSize({ id: p.id, w: p.size[0], h: p.size[1] }, p.rotated);
  return { x: p.x, y: p.y, w, h };
}

/** Every cutting move stays within its own part's rectangle grown by bit radius + 1.5, and within the board. */
function expectMovesInsideParts(board: BoardSpec, cam: PartCam, gcode: string) {
  const byOp = movesByOp(gcode);
  expect(byOp).toHaveLength(cam.operations.length);
  cam.operations.forEach((op, i) => {
    const part = board.parts.find(p => op.name.startsWith(`${p.name}: `))!;
    expect(part, op.name).toBeDefined();
    const r = placedRect(part);
    const reach = op.tool.diameter / 2 + 1.5;
    const cuts = byOp[i]!.filter(m => !m.rapid && Math.min(m.from[2], m.to[2]) < board.thickness);
    expect(cuts.length, op.name).toBeGreaterThan(0);
    for (const m of cuts)
      for (const [x, y] of [m.from, m.to]) {
        const where = `${op.name}: (${x}, ${y}) vs ${JSON.stringify(r)}`;
        expect(x >= r.x - reach && x <= r.x + r.w + reach && y >= r.y - reach && y <= r.y + r.h + reach, where).toBe(true);
        expect(x >= -reach && x <= board.w + reach && y >= -reach && y <= board.h + reach, where).toBe(true);
      }
  });
}

function expectOpOrder(cam: PartCam) {
  const ops = cam.operations;
  for (let i = 1; i < ops.length; i++) {
    const [a, b] = [ops[i - 1]!, ops[i]!];
    // Smallest bit first, each bit once.
    expect(b.tool.diameter, `${a.name} -> ${b.name}`).toBeGreaterThanOrEqual(a.tool.diameter);
    // Within a bit: no pocket or hole after an outline.
    if (a.tool.diameter === b.tool.diameter && a.feature === 'outline') expect(b.feature, `${a.name} -> ${b.name}`).toBe('outline');
  }
}

const safety = (board: BoardSpec, gcode: string, toolRadius: number) =>
  checkGcodeSafety(gcode, {
    stockTop: board.thickness,
    size: [board.w, board.h],
    minZ: DEFAULT_SETTINGS.finalZ,
    toolRadius,
  });

const bitSwaps = (gcode: string) => gcode.split('\n').filter(l => l.startsWith('M0 (MSG Spindle OFF. Change to'));

describe('board programs (kinderregal eiche, 8 mm parts)', () => {
  it('has the five 8 mm parts', () => {
    expect(parts.map(p => p.name).sort()).toEqual(['Part 1', 'Part 2', 'Part 3', 'left', 'right']);
  });

  it.each(['fixture-tape', 'tabs', 'skin'] as const)(
    'one bit, hold-down %s: inner features first, safe, every cut on its own part',
    holdDown => {
      // Tabs need a gap that leaves a strip between the cuts that holds them.
      const board = nestBoard(parts, { gap: holdDown === 'tabs' ? 10 : 7, holdDown });
      const cam = camBoard(board, {});
      expect(boardBits(cam)).toEqual([3.175]);
      expectOpOrder(cam);
      // Every part's outline is cut, after all pockets.
      const outlines = cam.operations.filter(o => o.feature === 'outline');
      expect(outlines).toHaveLength(5);
      const firstOutline = cam.operations.findIndex(o => o.feature === 'outline');
      expect(cam.operations.slice(firstOutline).every(o => o.feature === 'outline')).toBe(true);
      expect(cam.operations.slice(0, firstOutline).length).toBeGreaterThan(0);
      if (holdDown === 'tabs') {
        // Tabs: the final outline passes rise to the tab height.
        for (const o of outlines)
          expect(
            o.passes.at(-1)!.pts.some(p => p[2] === DEFAULT_TABS.height),
            o.name
          ).toBe(true);
      }
      if (holdDown === 'skin')
        // A 1 mm bottom skin under every part, all the way round.
        for (const o of outlines) expect(Math.min(...o.passes.at(-1)!.pts.map(p => p[2])), o.name).toBe(1);
      const gcode = toGcode(cam, { partName: board.name, stockSize: [board.w, board.h, board.thickness] });
      expect(bitSwaps(gcode)).toHaveLength(0);
      expect(safety(board, gcode, 3.175 / 2)).toEqual([]);
      expectMovesInsideParts(board, cam, gcode);
    }
  );

  it('two bits: one program per bit, smallest bit first, inner features before outlines per bit', () => {
    // The kinderregal pockets all take the 6 mm bit: give the middle shelf a 4 mm wide slot only the 1/8" bit fits.
    const withSlot = parts.map(p => {
      if (p.name !== 'Part 2') return p;
      const slot = [
        { x: 100, y: 60 },
        { x: 180, y: 60 },
        { x: 180, y: 64 },
        { x: 100, y: 64 },
      ];
      const f = p.features;
      const features: PartFeatures = {
        ...f,
        levels: [...f.levels, { z: 4, region: [slot], area: 320 }],
        pockets: [...f.pockets, { floorZ: 4, region: [slot], strictRegion: [slot], above: difference(f.outlines, [slot]), area: 320 }],
      };
      return { ...p, features };
    });
    const board = nestBoard(withSlot, { gap: 6 + 4 });
    const cam = camBoard(board, { tools: [T6, T3] });
    const bits = boardBits(cam);
    expect(bits).toEqual([3.175, 6]);
    expect(cam.operations.filter(o => o.tool === T3).map(o => o.name)).toEqual(['Part 2: Pocket 1 z=4']);
    expectOpOrder(cam);
    expect(cam.operations.filter(o => o.tool === T3).every(o => o.feature !== 'outline')).toBe(true);
    const programs = splitByBit(cam);
    expect(programs.map(p => boardBits(p))).toEqual([[3.175], [6]]);
    for (const p of programs) {
      const gcode = toGcode(p, { partName: board.name });
      expect(bitSwaps(gcode)).toEqual([]);
      expect(safety(board, gcode, 3)).toEqual([]);
      expectMovesInsideParts(board, p, gcode);
    }
  });

  it('turned parts: outline inside the placement rectangle, cuts stay on the part', () => {
    // A narrow board: the long parts only fit turned.
    const ps = parts.filter(p => p.name === 'left' || p.name === 'Part 2');
    const board = nestBoard(ps, { gap: 7, canRotate: true, board: { w: 200, h: 1100 } });
    expect(board.parts.every(p => p.rotated)).toBe(true);
    for (const p of board.parts) {
      const r = placedRect(p);
      expect(r).toEqual({ x: p.x, y: p.y, w: p.size[1], h: p.size[0] });
      for (const q of p.features.outlines.flat()) {
        const [x, y] = partToBoard(p, [q.x, q.y, 0]);
        expect(x).toBeGreaterThanOrEqual(r.x - 1e-6);
        expect(x).toBeLessThanOrEqual(r.x + r.w + 1e-6);
        expect(y).toBeGreaterThanOrEqual(r.y - 1e-6);
        expect(y).toBeLessThanOrEqual(r.y + r.h + 1e-6);
      }
    }
    const cam = camBoard(board, {});
    const gcode = toGcode(cam);
    expect(safety(board, gcode, 3.175 / 2)).toEqual([]);
    expectMovesInsideParts(board, cam, gcode);
  });
});

describe('outline cuts past the board edge', () => {
  it('a margin narrower than the bit: the cut runs into air past the edge, and the safety check accepts it', () => {
    const rect = [
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      { x: 200, y: 100 },
      { x: 0, y: 100 },
    ];
    const features: PartFeatures = {
      thickness: 8,
      footprint: [rect],
      outlines: [rect],
      throughHoles: [],
      levels: [],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    // 2 mm from the board's edges, with a 6 mm bit: the outline's centreline lies outside the board.
    const board: BoardSpec = {
      id: 'e',
      name: 'E',
      w: 204,
      h: 104,
      thickness: 8,
      holdDown: 'fixture-tape',
      parts: [{ id: 'p', name: 'p', features, size: [200, 100, 8], x: 2, y: 2, rotated: false }],
    };
    const cam = camBoard(board, { tools: [T6] });
    const xs = cam.operations.flatMap(o => o.passes.flatMap(p => p.pts.map(q => q[0])));
    expect(Math.min(...xs)).toBeLessThan(0);
    expect(safety(board, toGcode(cam), 3)).toEqual([]);
  });
});

describe('orderBoardQueue', () => {
  /** Bit swaps for a queue, starting with `start` in the collet: between boards and inside each board. */
  const swaps = (queue: { bits: number[] }[], start: number) => {
    let bit = start,
      n = 0;
    for (const b of queue)
      for (const d of b.bits) {
        if (d !== bit) n++;
        bit = d;
      }
    return n;
  };

  it('reuses the bit in the collet from board to board', () => {
    const boards = [[3.175], [6, 3.175], [3.175, 6], [6]].map((bits, i) => ({ id: i, bits }));
    const queue = orderBoardQueue(boards, 3.175);
    expect(queue.map(b => b.id)).toEqual([0, 2, 3, 1]);
    // Naive order: 3.175 | 6 3.175 | 3.175 6 | 6 -> 3 swaps; reordered: 3.175 | 3.175 6 | 6 | 6 3.175 -> 2.
    expect(swaps(boards, 3.175)).toBe(3);
    expect(swaps(queue, 3.175)).toBe(2);
    // Every board exactly once.
    expect(queue.map(b => b.id).sort()).toEqual([0, 1, 2, 3]);
  });

  it('starts with the smallest bit when none is given, and handles an empty queue', () => {
    expect(orderBoardQueue([{ bits: [6] }, { bits: [3.175] }]).map(b => b.bits[0])).toEqual([3.175, 6]);
    expect(orderBoardQueue([{ bits: [6] }, { bits: [3.175] }], Infinity).map(b => b.bits[0])).toEqual([3.175, 6]);
    expect(orderBoardQueue([{ bits: [6] }, { bits: [3.175] }], Number.NaN).map(b => b.bits[0])).toEqual([3.175, 6]);
    expect(orderBoardQueue([])).toEqual([]);
  });

  it('finds multi-step zero-swap chains with exact DP and preserves empty boards', () => {
    const boards = [
      { id: 'a', bits: [3.175, 6] },
      { id: 'b', bits: [3.175, 8] },
      { id: 'c', bits: [8, 3.175] },
      { id: 'empty', bits: [] as number[] },
    ];
    // 1-step greedy picks `a` (3.175 -> 6) and strands `b`/`c`; exact DP routes b -> c -> a (0 inter-board swaps).
    const ordered = orderBoardQueue(boards, 3.175);
    expect(ordered.map(b => b.id)).toEqual(['b', 'c', 'a', 'empty']);
    expect(swaps(ordered.slice(0, 3), 3.175)).toBe(3); // only the 3 internal swaps
  });

  it('breaks ties by smallest start diameter, then keeps/fewest internal swaps, then array index', () => {
    const boards = [
      { id: 'A', bits: [6] },
      { id: 'B', bits: [3.175, 6, 3.175] },
      { id: 'C', bits: [3.175] },
    ];
    expect(orderBoardQueue(boards).map(b => b.id)).toEqual(['C', 'B', 'A']);
  });

  it('distinguishes equal-diameter tools via toolKeys without false zero-swap chains', () => {
    const flat6 = '[null,1,6,null,null,null]';
    const vbit6 = '[null,3,6,null,null,null,"v",90,0]';
    const flat3 = '[null,2,3.175,null,null,null]';
    const boards = [
      { id: 'v', bits: [6], toolKeys: [vbit6] },
      { id: 'flat-then-small', bits: [6, 3.175], toolKeys: [flat6, flat3] },
      { id: 'small-then-v', bits: [3.175, 6], toolKeys: [flat3, vbit6] },
    ];
    // flat-then-small -> small-then-v -> v has 0 inter-board swaps; putting `v` first would swap flat6 <-> vbit6.
    const ordered = orderBoardQueue(boards);
    expect(ordered.map(b => b.id)).toEqual(['flat-then-small', 'small-then-v', 'v']);

    // Mixed array: entries without toolKeys fall back to String(diameter).
    const mixed = [
      { id: 'keyed', bits: [6], toolKeys: [vbit6] },
      { id: 'unkeyed', bits: [6] },
      { id: 'pair', bits: [3.175, 6], toolKeys: [flat3, vbit6] },
    ];
    const mixedOrdered = orderBoardQueue(mixed);
    expect(mixedOrdered.findIndex(b => b.id === 'pair')).toBeLessThan(mixedOrdered.findIndex(b => b.id === 'keyed'));
  });

  it('falls back to greedy 1-step lookahead for > 12 boards', () => {
    const boards = [
      { id: 'bad-start', bits: [3.175, 6] },
      { id: 'good-start', bits: [3.175, 8] },
      { id: 'chain-target', bits: [8, 3.175] },
      ...Array.from({ length: 11 }, (_, i) => ({ id: `tail-${i}`, bits: [10] })),
    ];
    const ordered = orderBoardQueue(boards, 3.175);
    expect(ordered).toHaveLength(14);
    // Lookahead prefers good-start (end 8 matches chain-target) over bad-start (end 6 has no follower).
    expect(ordered[0]!.id).toBe('good-start');
    expect(ordered[1]!.id).toBe('chain-target');
    expect(ordered[2]!.id).toBe('bad-start');
    expect(swaps(ordered, 3.175)).toBe(4); // 3 internal swaps + 1 inter-board swap (6 -> 10)
  });
});

describe('boardToolKeys and plan toolKey population', () => {
  it('populates toolKey on PlanResult.programs and ReleaseProgram matching boardToolKeys', () => {
    const rect = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 60 },
      { x: 0, y: 60 },
    ];
    const features: PartFeatures = {
      thickness: 8,
      footprint: [rect],
      outlines: [rect],
      throughHoles: [],
      levels: [],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    const spec: BoardSpec = {
      id: 'b1',
      name: 'B1',
      w: 140,
      h: 100,
      thickness: 8,
      holdDown: 'skin',
      parts: [{ id: 'p1', name: 'P1', features, size: [100, 60, 8], x: 20, y: 20, rotated: false }],
    };
    const cam = camBoard(spec, { tools: [T3] });
    const keys = boardToolKeys(cam);
    expect(keys).toHaveLength(1);
    const plan = planBoard(
      {
        id: 'b1',
        name: 'B1',
        w: 140,
        h: 100,
        thickness: 8,
        stockTop: 8,
        holdDown: 'skin',
        tabs: DEFAULT_TABS,
        parts: [{ id: 'p1', partId: 'p1', name: 'P1', x: 20, y: 20, rotated: false }],
      },
      { tools: [T3] },
      { part: () => ({ size: [100, 60, 8], features }), underside: () => features }
    );
    expect(plan.programs[0]!.toolKey).toBe(keys[0]);
    expect(plan.release?.[0]?.toolKey).toBe(keys[0]);
  });
});

describe('boardTypes / boardGeometry / board split parity', () => {
  it('preserves exact runtime re-exports across board, boardTypes, boardGeometry, boardModel, and index', () => {
    expect(releasesAtEnd).toBe(boardTypes.releasesAtEnd);
    expect(holdOptionsOf).toBe(boardGeometry.holdOptionsOf);
    expect(holdsOnParts).toBe(boardGeometry.holdsOnParts);
    expect(jobHoldClashes).toBe(boardGeometry.jobHoldClashes);
    expect(partPolygonToBoard).toBe(boardGeometry.partPolygonToBoard);
    expect(partToBoard).toBe(boardGeometry.partToBoard);
    expect(partWork).toBe(boardGeometry.partWork);
    expect(rotateAboutOrigin).toBe(boardGeometry.rotateAboutOrigin);
    expect(transformOperation).toBe(boardGeometry.transformOperation);
    expect(usesTabs).toBe(boardGeometry.usesTabs);
    expect(boardWork).toBe(boardGeometry.boardWork);

    expect(fitCompact).toBe(boardModel.fitCompact);
    expect(fitOnMachine).toBe(boardModel.fitOnMachine);
    expect(nestOnSize).toBe(boardModel.nestOnSize);
    expect(boardGap).toBe(boardModel.boardGap);
    expect(defaultMargin).toBe(boardModel.defaultMargin);

    expect(camBoard).toBe(camIndex.camBoard);
    expect(holdOptionsOf).toBe(camIndex.holdOptionsOf);
    expect(partToBoard).toBe(camIndex.partToBoard);
    expect(partPolygonToBoard).toBe(camIndex.partPolygonToBoard);
    expect(rotateAboutOrigin).toBe(camIndex.rotateAboutOrigin);
    expect(releasesAtEnd).toBe(camIndex.releasesAtEnd);
    expect(usesTabs).toBe(camIndex.usesTabs);
  });

  it('computes identical geometry, hold checks, and tab plans through board and boardGeometry', () => {
    const rect = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 60 },
      { x: 0, y: 60 },
    ];
    const features: PartFeatures = {
      thickness: 8,
      footprint: [rect],
      outlines: [rect],
      throughHoles: [],
      levels: [],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    const spec: BoardSpec = {
      id: 'split-parity',
      name: 'SplitParity',
      w: 200,
      h: 200,
      thickness: 8,
      holdDown: 'tabs',
      rotationDeg: 15,
      holdPoints: [{ kind: 'screw', x: 50, y: 50, d: 8 }],
      parts: [{ id: 'p1', name: 'P1', features, size: [100, 60, 8], x: 20, y: 20, rotated: true, angleDeg: 90 }],
    };

    expect(usesTabs(spec.holdDown)).toBe(true);
    expect(releasesAtEnd(spec.holdDown)).toBe(false);
    expect(releasesAtEnd('skin')).toBe(true);
    expect(partToBoard(spec.parts[0]!, [10, 20, 4])).toEqual(boardGeometry.partToBoard(spec.parts[0]!, [10, 20, 4]));
    expect(partPolygonToBoard(spec.parts[0]!, rect)).toEqual(boardGeometry.partPolygonToBoard(spec.parts[0]!, rect));
    expect(partWork(features)).toBe(boardGeometry.partWork(features));
    expect(boardWork(spec)).toEqual(boardGeometry.boardWork(spec));
    expect(holdsOnParts(spec)).toHaveLength(1);
    expect(holdOptionsOf(spec, { tools: [T3] })).toEqual(boardGeometry.holdOptionsOf(spec, { tools: [T3] }));
    const tabs = planTabs(spec, { tools: [T3] });
    expect(tabs.get('p1')?.how).toBe('placed');
    const cam = camBoard(spec, { tools: [T3] });
    expect(jobHoldClashes(spec, spec.thickness, [{ gcode: toGcode(cam), diameter: T3.diameter }])).toHaveLength(0);
    const turnedOp = transformOperation(cam.operations[0]!, rotateAboutOrigin(15));
    expect(turnedOp.passes[0]!.pts.length).toBe(cam.operations[0]!.passes[0]!.pts.length);
  });
});
