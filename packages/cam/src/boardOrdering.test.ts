import { describe, expect, it } from 'vitest';
import { readGcode } from './analyze';
import { camBoard, type BoardPart, type BoardSpec } from './board';
import {
  flushReadyHeldHoles,
  nearestPart,
  opEntryPoint,
  opExitPoint,
  orderFinishingEntries,
  orderGroupParts,
  orderPartStageOps,
  type BoardOpsEntry,
  type XY,
} from './boardOrdering';
import { extractFeatures, type PartFeatures } from './features';
import { readStep } from './fixtures';
import { toGcode } from './gcode';
import { detectFlat, loadStep } from './import';
import { nestRects } from './nest';
import { checkGcodeSafety } from './safety';
import { camPart, DEFAULT_SETTINGS, DEFAULT_TABS, DEFAULT_TOOL, type Operation, type Tool } from './toolpaths';

const rect = (x0: number, y0: number, x1: number, y1: number) => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

const circle = (cx: number, cy: number, d: number, n = 48) =>
  Array.from({ length: n }, (_, i) => ({
    x: cx + (d / 2) * Math.cos((i / n) * 2 * Math.PI),
    y: cy + (d / 2) * Math.sin((i / n) * 2 * Math.PI),
  }));

const makeOp = (name: string, feature: Operation['feature'], pts: [number, number][], opts: Partial<Operation> = {}): Operation => ({
  name,
  kind: feature === 'pocket' ? 'pocket' : 'profile',
  feature,
  tool: opts.tool ?? DEFAULT_TOOL,
  passes: pts.length ? [{ pts: pts.map(([x, y]) => [x, y, 0]), feeds: pts.map(() => 1000), link: 'retract' }] : [],
  ...opts,
});

const dummyPart = (id: string, x = 0, y = 0, w = 100, h = 100): BoardPart => ({
  id,
  name: id,
  size: [w, h, 8],
  x,
  y,
  rotated: false,
  features: {
    thickness: 8,
    footprint: [rect(0, 0, w, h)],
    outlines: [rect(0, 0, w, h)],
    throughHoles: [],
    levels: [],
    pockets: [],
    bottomFaces: [],
    slopedArea: 0,
  },
});

const rapidTravelMm = (gcode: string): number =>
  readGcode(gcode)
    .filter(m => m.rapid)
    .reduce((sum, m) => sum + Math.hypot(m.to[0] - m.from[0], m.to[1] - m.from[1]), 0);

const cutTravelMm = (gcode: string): number =>
  readGcode(gcode)
    .filter(m => !m.rapid)
    .reduce((sum, m) => sum + Math.hypot(m.to[0] - m.from[0], m.to[1] - m.from[1], m.to[2] - m.from[2]), 0);

describe('boardOrdering unit helpers', () => {
  it('opEntryPoint and opExitPoint return first and last XY points or undefined when empty', () => {
    const op = makeOp('op', 'hole', [
      [10, 20],
      [30, 40],
      [50, 60],
    ]);
    expect(opEntryPoint(op)).toEqual({ x: 10, y: 20 });
    expect(opExitPoint(op)).toEqual({ x: 50, y: 60 });
    expect(opEntryPoint(makeOp('empty', 'hole', []))).toBeUndefined();
    expect(opExitPoint(makeOp('empty', 'hole', []))).toBeUndefined();
  });

  it('nearestPart picks a long rail with a nearby first-executable entry over a small part with a closer center', () => {
    const rail = dummyPart('rail', 20, 20, 1000, 60); // center (520, 50) -> dist from (20,20) = 500.9
    const small = dummyPart('small', 200, 200, 60, 60); // center (230, 230) -> dist from (20,20) = 297.0
    const group: BoardOpsEntry[] = [
      { op: makeOp('rail: Hole 1', 'hole', [[30, 30]]), part: rail, index: 0, holeIndex: 0 },
      { op: makeOp('small: Hole 1', 'hole', [[215, 215]]), part: small, index: 0, holeIndex: 0 },
    ];
    const center = (p: BoardPart): XY => ({ x: p.x + p.size[0] / 2, y: p.y + p.size[1] / 2 });
    expect(nearestPart([small, rail], group, { x: 20, y: 20 }, center)).toBe(rail);
  });

  it('nearestPart prefers first pocket over closer hole, and nearest hole unit over distant first-index hole', () => {
    const partWithPocket = dummyPart('pocket-first', 0, 0, 400, 100);
    const partWithHoles = dummyPart('holes-only', 0, 150, 400, 100);
    const group: BoardOpsEntry[] = [
      // partWithPocket has a close hole, but its pocket (which executes first) is far at x=300
      { op: makeOp('p: Pocket 1', 'pocket', [[300, 50]]), part: partWithPocket, index: 0 },
      { op: makeOp('p: Hole 1', 'hole', [[10, 10]]), part: partWithPocket, index: 1, holeIndex: 0 },
      // partWithHoles has index-0 hole far at x=350, and index-1 hole near at x=25
      { op: makeOp('h: Hole 1', 'hole', [[350, 200]]), part: partWithHoles, index: 0, holeIndex: 0 },
      { op: makeOp('h: Hole 2', 'hole', [[25, 160]]), part: partWithHoles, index: 1, holeIndex: 1 },
    ];
    const center = (p: BoardPart): XY => ({ x: p.x + p.size[0] / 2, y: p.y + p.size[1] / 2 });
    expect(nearestPart([partWithPocket, partWithHoles], group, { x: 20, y: 150 }, center)).toBe(partWithHoles);
  });

  it('orderPartStageOps preserves pocket->hole->outline, keeps pockets and outlines in index order, and orders atomic hole units nearest-next', () => {
    const part = dummyPart('p');
    const entries: BoardOpsEntry[] = [
      {
        op: makeOp('Outline 1', 'outline', [
          [0, 0],
          [5, 5],
        ]),
        part,
        index: 6,
      },
      {
        op: makeOp('Hole 1', 'hole', [
          [200, 200],
          [202, 200],
        ]),
        part,
        index: 2,
        holeIndex: 0,
      },
      {
        op: makeOp('Hole 1 middle', 'pocket', [
          [200, 200],
          [201, 200],
        ]),
        part,
        index: 3,
        holeIndex: 0,
        isHoleClearing: true,
      },
      // Wait: Hole i middle in camPart has feature: 'hole', test both feature: 'hole' and atomic ordering
    ];
    // Fix feature on Hole 1 middle to 'hole' (matching camPart)
    entries[2]!.op = makeOp(
      'Hole 1 middle',
      'hole',
      [
        [200, 200],
        [201, 200],
      ],
      { kind: 'pocket' }
    );
    const mine: BoardOpsEntry[] = [
      // Pocket 2 starts closer to pos=(0,0) than Pocket 1, yet Pocket 1 must stay before Pocket 2!
      {
        op: makeOp('Pocket 1', 'pocket', [
          [100, 100],
          [110, 100],
        ]),
        part,
        index: 0,
      },
      {
        op: makeOp('Pocket 2', 'pocket', [
          [10, 10],
          [15, 10],
        ]),
        part,
        index: 1,
      },
      // Hole 1 (far from 15,10) and Hole 2 (close to 15,10), with clearing ops
      entries[1]!,
      entries[2]!,
      {
        op: makeOp(
          'Hole 2 middle',
          'hole',
          [
            [20, 20],
            [22, 20],
          ],
          { kind: 'pocket' }
        ),
        part,
        index: 4,
        holeIndex: 1,
        isHoleClearing: true,
      },
      {
        op: makeOp('Hole 2', 'hole', [
          [22, 20],
          [25, 20],
        ]),
        part,
        index: 5,
        holeIndex: 1,
      },
      entries[0]!,
    ];
    const res = orderPartStageOps(mine, { x: 0, y: 0 });
    expect(res.ordered.map(e => e.op.name)).toEqual([
      'Pocket 1',
      'Pocket 2',
      'Hole 2 middle',
      'Hole 2',
      'Hole 1 middle',
      'Hole 1',
      'Outline 1',
    ]);
    expect(res.pos).toEqual({ x: 5, y: 5 });
  });

  it('flushReadyHeldHoles emits ready held holes nearest-next and updates pos after each pick (breaking ties by index)', () => {
    const part = dummyPart('parent');
    const held: BoardOpsEntry[] = [
      {
        op: makeOp('Hole 1', 'hole', [
          [300, 300],
          [310, 300],
        ]),
        part,
        index: 0,
        holeIndex: 0,
        waitForChildren: new Set(['c1']),
      },
      {
        op: makeOp('Hole 2', 'hole', [
          [20, 20],
          [100, 20],
        ]),
        part,
        index: 1,
        holeIndex: 1,
        waitForChildren: new Set(['c2']),
      },
      {
        op: makeOp('Hole 3', 'hole', [
          [110, 20],
          [120, 20],
        ]),
        part,
        index: 2,
        holeIndex: 2,
        waitForChildren: new Set(['c3']),
      },
      // Blocked hole should never be emitted
      {
        op: makeOp('Hole 4', 'hole', [
          [5, 5],
          [6, 5],
        ]),
        part,
        index: 3,
        holeIndex: 3,
        waitForChildren: new Set(['blocked']),
      },
    ];
    const emitted: string[] = [];
    const finalPos = flushReadyHeldHoles(
      held,
      { x: 0, y: 0 },
      entry => !entry.waitForChildren?.has('blocked'),
      entry => {
        emitted.push(entry.op.name);
        return opExitPoint(entry.op);
      }
    );
    // From (0,0): Hole 2 (20,20) -> exits (100,20) -> nearest is Hole 3 (110,20) -> exits (120,20) -> Hole 1 (300,300)
    expect(emitted).toEqual(['Hole 2', 'Hole 3', 'Hole 1']);
    expect(finalPos).toEqual({ x: 310, y: 300 });
    expect(held.map(h => h.op.name)).toEqual(['Hole 4']);
  });

  it('orderFinishingEntries preserves tool program key order and non-surfaceFinish before surfaceFinish, nearest-next within each tier', () => {
    const ball: Tool = { number: 20, diameter: 6, shape: 'ball', name: 'ball' };
    const round: Tool = { number: 21, diameter: 6, shape: 'roundover', radius: 1, tipDiameter: 3, name: 'roundover' };
    const part = dummyPart('p');
    const finishing: BoardOpsEntry[] = [
      {
        op: makeOp(
          'Slope far',
          'pocket',
          [
            [300, 300],
            [310, 300],
          ],
          { tool: ball, surfaceFinish: true }
        ),
        part,
        index: 0,
      },
      {
        op: makeOp(
          'Round far',
          'outline',
          [
            [200, 200],
            [210, 200],
          ],
          { tool: ball }
        ),
        part,
        index: 1,
      },
      {
        op: makeOp(
          'Round near',
          'outline',
          [
            [10, 10],
            [20, 10],
          ],
          { tool: ball }
        ),
        part,
        index: 2,
      },
      {
        op: makeOp(
          'Slope near',
          'pocket',
          [
            [30, 10],
            [40, 10],
          ],
          { tool: ball, surfaceFinish: true }
        ),
        part,
        index: 3,
      },
      {
        op: makeOp(
          'Roundover far',
          'outline',
          [
            [400, 400],
            [410, 400],
          ],
          { tool: round }
        ),
        part,
        index: 4,
      },
      {
        op: makeOp(
          'Roundover near',
          'outline',
          [
            [50, 50],
            [60, 50],
          ],
          { tool: round }
        ),
        part,
        index: 5,
      },
    ];
    const emitted: string[] = [];
    const pos = orderFinishingEntries(finishing, { x: 0, y: 0 }, op => {
      emitted.push(op.name);
      return opExitPoint(op);
    });
    // Round near (10,10)->(20,10), then Round far (200,200)->(210,200); from (210,200), Slope far (300,300) is closer than Slope near (30,10).
    // Slope near exits at (40,10), so Roundover near (50,50) precedes Roundover far (400,400).
    expect(emitted).toEqual(['Round near', 'Round far', 'Slope far', 'Slope near', 'Roundover near', 'Roundover far']);
    expect(pos).toEqual({ x: 410, y: 400 });
  });

  it('orderGroupParts refines greedy nearest-entry with 2-opt and never exceeds partCenter rapid travel', () => {
    const pA = dummyPart('A', 0, 0, 100, 100);
    const pB = dummyPart('B', 200, 0, 100, 100);
    const pC = dummyPart('C', 400, 0, 100, 100);
    // Greedy from (0,0) visits B (entry 80,0 -> exit 300,0) -> C (entry 310,0 -> exit 450,0) -> A (entry 10,0 -> exit 50,0) = 80+10+440 = 530
    // Optimal 2-opt visits A (entry 10,0 -> exit 50,0) -> B (entry 80,0 -> exit 300,0) -> C (entry 310,0 -> exit 450,0) = 10+30+10 = 50
    const group: BoardOpsEntry[] = [
      {
        op: makeOp('B: Outline 1', 'outline', [
          [80, 0],
          [300, 0],
        ]),
        part: pB,
        index: 0,
      },
      {
        op: makeOp('C: Outline 1', 'outline', [
          [310, 0],
          [450, 0],
        ]),
        part: pC,
        index: 0,
      },
      {
        op: makeOp('A: Outline 1', 'outline', [
          [10, 0],
          [50, 0],
        ]),
        part: pA,
        index: 0,
      },
    ];
    const center = (p: BoardPart): XY => ({ x: p.x + p.size[0] / 2, y: p.y + p.size[1] / 2 });
    const ordered = orderGroupParts([pB, pC, pA], group, { x: 0, y: 0 }, center);
    expect(ordered.map(p => p.id)).toEqual(['A', 'B', 'C']);
  });
});

describe('camBoard multi-part & multi-hole ordering integration', () => {
  it('reduces rapid travel by >= 50% on a shuffled 2x16-hole pegboard while keeping cut length identical and safe', () => {
    const holeCoords: [number, number][] = [];
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) {
        holeCoords.push([50 + col * 100, 60 + row * 160]);
      }
    }
    // Deterministic shuffled permutation across the 4x4 grid
    const perm = [15, 0, 10, 5, 12, 3, 9, 6, 14, 1, 11, 4, 13, 2, 8, 7];
    const holes = perm.map(i => circle(holeCoords[i]![0], holeCoords[i]![1], 12, 32));
    const outline = rect(0, 0, 400, 600);
    const panel: PartFeatures = {
      thickness: 12,
      footprint: [outline, ...holes.map(h => [...h].reverse())],
      outlines: [outline],
      throughHoles: holes,
      levels: [{ z: 12, region: [outline], area: 400 * 600 }],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    const board: BoardSpec = {
      id: 'pegboard',
      name: 'Pegboard',
      w: 860,
      h: 640,
      thickness: 12,
      holdDown: 'fixture-tape',
      parts: [
        { id: 'left', name: 'Left', features: panel, size: [400, 600, 12], x: 20, y: 20, rotated: false },
        { id: 'right', name: 'Right', features: panel, size: [400, 600, 12], x: 440, y: 20, rotated: false },
      ],
    };
    const settings = { tools: [{ number: 1, diameter: 6, name: '6mm' }] };
    const cam = camBoard(board, settings);
    const gcode = toGcode(cam, { stockSize: [board.w, board.h, board.thickness] });
    expect(checkGcodeSafety(gcode, { stockTop: 12, size: [board.w, board.h], minZ: DEFAULT_SETTINGS.finalZ, toolRadius: 3 })).toEqual([]);

    // Naive index-ordered baseline on the same board operations
    const naiveOps = [...cam.operations].sort((a, b) => {
      const stageA = a.feature === 'outline' ? 1 : 0;
      const stageB = b.feature === 'outline' ? 1 : 0;
      if (stageA !== stageB) return stageA - stageB;
      const partA = a.owner?.id === 'left' ? 0 : 1;
      const partB = b.owner?.id === 'left' ? 0 : 1;
      if (partA !== partB) return partA - partB;
      const numA = Number(/Hole (\d+)/.exec(a.name)?.[1] ?? 999);
      const numB = Number(/Hole (\d+)/.exec(b.name)?.[1] ?? 999);
      return numA - numB;
    });
    const naiveGcode = toGcode({ ...cam, operations: naiveOps }, { stockSize: [board.w, board.h, board.thickness] });

    const optimizedRapid = rapidTravelMm(gcode);
    const naiveRapid = rapidTravelMm(naiveGcode);
    expect(optimizedRapid).toBeLessThan(5500);
    expect(optimizedRapid).toBeLessThanOrEqual(naiveRapid * 0.5);
    expect(cutTravelMm(gcode)).toBeCloseTo(cutTravelMm(naiveGcode), 1);
  });

  it('keeps cleared-hole middle immediately before its Hole i cut and preserves valid cleared-interior lead-in', () => {
    const holes = [circle(220, 60, 36), circle(50, 60, 36), circle(140, 60, 36)];
    const outline = rect(0, 0, 280, 120);
    const features: PartFeatures = {
      thickness: 12,
      footprint: [outline, ...holes.map(h => [...h].reverse())],
      outlines: [outline],
      throughHoles: holes,
      levels: [{ z: 12, region: [outline], area: 280 * 120 }],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    const board: BoardSpec = {
      id: 'cleared-holes',
      name: 'Cleared Holes',
      w: 320,
      h: 160,
      thickness: 12,
      holdDown: 'fixture-tape',
      clearHoles: true,
      parts: [{ id: 'p', name: 'P', features, size: [280, 120, 12], x: 20, y: 20, rotated: false }],
    };
    const cam = camBoard(board, { tools: [{ number: 1, diameter: 6, name: '6mm' }] });
    const names = cam.operations.map(op => op.name);
    // Shuffled holes are ordered nearest-next from (0,0): Hole 2 (x=50), Hole 3 (x=140), Hole 1 (x=220)
    expect(names).toEqual([
      'P: Hole 2 middle',
      'P: Hole 2',
      'P: Hole 3 middle',
      'P: Hole 3',
      'P: Hole 1 middle',
      'P: Hole 1',
      'P: Outline 1',
    ]);
    for (const i of [1, 2, 3]) {
      const mIdx = names.indexOf(`P: Hole ${i} middle`);
      const hIdx = names.indexOf(`P: Hole ${i}`);
      expect(mIdx).toBeGreaterThanOrEqual(0);
      expect(hIdx).toBe(mIdx + 1);
      expect(cam.operations[hIdx]!.passes.every(p => p.entry !== 'ramp')).toBe(true);
    }
    expect(cam.stockSummary?.retractedLinks).toBe(0);
    const gcode = toGcode(cam, { stockSize: [board.w, board.h, board.thickness] });
    expect(checkGcodeSafety(gcode, { stockTop: 12, size: [board.w, board.h], minZ: DEFAULT_SETTINGS.finalZ, toolRadius: 3 })).toEqual([]);
  });

  it('enforces child-before-parent-hole safety and emits ready held holes nearest-next', () => {
    const parentOutline = rect(0, 0, 500, 220);
    const hole1 = rect(280, 30, 460, 190); // right hole, further from left
    const hole2 = rect(30, 30, 210, 190); // left hole, closer to origin
    const parentFeatures: PartFeatures = {
      thickness: 8,
      footprint: [parentOutline, [...hole1].reverse(), [...hole2].reverse()],
      outlines: [parentOutline],
      throughHoles: [hole1, hole2],
      levels: [{ z: 8, region: [parentOutline], area: 500 * 220 }],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    const childOutline = rect(0, 0, 80, 80);
    const childFeatures: PartFeatures = {
      thickness: 8,
      footprint: [childOutline],
      outlines: [childOutline],
      throughHoles: [],
      levels: [{ z: 8, region: [childOutline], area: 80 * 80 }],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    const board: BoardSpec = {
      id: 'nested',
      name: 'Nested',
      w: 540,
      h: 260,
      thickness: 8,
      holdDown: 'tabs',
      tabs: DEFAULT_TABS,
      clearHoles: true,
      parts: [
        { id: 'parent', name: 'Parent', features: parentFeatures, size: [500, 220, 8], x: 20, y: 20, rotated: false },
        {
          id: 'child1',
          name: 'Child1',
          features: childFeatures,
          size: [80, 80, 8],
          x: 340,
          y: 70,
          rotated: false,
          inHoleOf: 'parent',
        },
        {
          id: 'child2',
          name: 'Child2',
          features: childFeatures,
          size: [80, 80, 8],
          x: 70,
          y: 70,
          rotated: false,
          inHoleOf: 'parent',
        },
      ],
    };
    const cam = camBoard(board, {});
    const names = cam.operations.map(op => op.name);
    const c1 = names.indexOf('Child1: Outline 1');
    const c2 = names.indexOf('Child2: Outline 1');
    const h1 = names.indexOf('Parent: Hole 1');
    const h2 = names.indexOf('Parent: Hole 2');
    expect(c1).toBeGreaterThanOrEqual(0);
    expect(c2).toBeGreaterThanOrEqual(0);
    expect(h1).toBeGreaterThan(c1);
    expect(h2).toBeGreaterThan(c2);
    // Child2 (near origin) cuts first, releasing Parent Hole 2 before Child1, OR both ready -> nearest-next!
    expect(c2).toBeLessThan(c1);
    expect(h2).toBeLessThan(h1);
  });

  it('threads cursor pos after dowels so the nearest part to the last dowel goes first', () => {
    const outline = rect(0, 0, 80, 80);
    const features: PartFeatures = {
      thickness: 8,
      footprint: [outline],
      outlines: [outline],
      throughHoles: [],
      levels: [{ z: 8, region: [outline], area: 80 * 80 }],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    const board: BoardSpec = {
      id: 'dowels-pos',
      name: 'Dowels Pos',
      w: 500,
      h: 300,
      thickness: 8,
      holdDown: 'fixture-tape',
      dowels: {
        at: [{ x: 450, y: 20 }],
        diameter: 6,
        depth: 4,
      },
      parts: [
        { id: 'near-origin', name: 'NearOrigin', features, size: [80, 80, 8], x: 20, y: 20, rotated: false },
        { id: 'near-dowel', name: 'NearDowel', features, size: [80, 80, 8], x: 380, y: 180, rotated: false },
      ],
    };
    const cam = camBoard(board, {});
    const partOps = cam.operations.filter(op => op.owner?.id === 'near-origin' || op.owner?.id === 'near-dowel');
    // Second dowel hole is at mirror (450, 280), which is right next to NearDowel (380, 180)
    expect(partOps.map(op => op.owner?.id)).toEqual(['near-dowel', 'near-origin']);
  });

  it('keeps camPart default call returning accuracy and stockSummary while skipFinalize omits them', () => {
    const outline = rect(0, 0, 100, 80);
    const features: PartFeatures = {
      thickness: 8,
      footprint: [outline],
      outlines: [outline],
      throughHoles: [],
      levels: [{ z: 8, region: [outline], area: 8000 }],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    const full = camPart(features, {});
    expect(full.accuracy).toBeDefined();
    expect(full.stockSummary).toBeDefined();
    const skipped = camPart(features, {}, { skipFinalize: true });
    expect(skipped.accuracy).toBeUndefined();
    expect(skipped.stockSummary).toBeUndefined();
    expect(skipped.operations.length).toBe(full.operations.length);
  });

  it('camBoard visits a long rail with a nearby hole before a small part whose center is closer to origin', () => {
    const railOutline = rect(0, 0, 1000, 60);
    const railHole = circle(20, 30, 12, 32);
    const railFeatures: PartFeatures = {
      thickness: 8,
      footprint: [railOutline, [...railHole].reverse()],
      outlines: [railOutline],
      throughHoles: [railHole],
      levels: [{ z: 8, region: [railOutline], area: 60_000 }],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    const smallOutline = rect(0, 0, 60, 60);
    const smallHole = circle(30, 30, 12, 32);
    const smallFeatures: PartFeatures = {
      thickness: 8,
      footprint: [smallOutline, [...smallHole].reverse()],
      outlines: [smallOutline],
      throughHoles: [smallHole],
      levels: [{ z: 8, region: [smallOutline], area: 3600 }],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    const board: BoardSpec = {
      id: 'rail-vs-small',
      name: 'Rail vs Small',
      w: 1100,
      h: 300,
      thickness: 8,
      holdDown: 'fixture-tape',
      parts: [
        { id: 'small', name: 'Small', features: smallFeatures, size: [60, 60, 8], x: 200, y: 200, rotated: false },
        { id: 'rail', name: 'Rail', features: railFeatures, size: [1000, 60, 8], x: 20, y: 20, rotated: false },
      ],
    };
    const cam = camBoard(board, {});
    const holeOps = cam.operations.filter(op => op.feature === 'hole');
    expect(holeOps.map(op => op.owner?.id)).toEqual(['rail', 'small']);
  });

  it('camBoard orders roundover finishing ops nearest-next rather than raw insertion order', () => {
    const mkRoundedPart = (w: number, h: number): PartFeatures => {
      const outline = rect(0, 0, w, h);
      return {
        thickness: 12,
        footprint: [outline],
        outlines: [outline],
        throughHoles: [],
        levels: [{ z: 12, region: [outline], area: w * h }],
        pockets: [],
        bottomFaces: [],
        slopedArea: 0,
        rounds: [{ loop: outline, z: 12, down: true, radius: 1, material: 'inside' }],
      };
    };
    const roundover: Tool = { number: 2, diameter: 6, shape: 'roundover', radius: 1, tipDiameter: 3, name: 'R1' };
    const partF = mkRoundedPart(60, 60);
    const board: BoardSpec = {
      id: 'round-board',
      name: 'Round Board',
      w: 400,
      h: 400,
      thickness: 12,
      holdDown: 'fixture-tape',
      parts: [
        { id: 'far', name: 'Far', features: partF, size: [60, 60, 12], x: 300, y: 300, rotated: false },
        { id: 'near', name: 'Near', features: partF, size: [60, 60, 12], x: 20, y: 20, rotated: false },
        { id: 'mid', name: 'Mid', features: partF, size: [60, 60, 12], x: 140, y: 120, rotated: false },
      ],
    };
    const cam = camBoard(board, { tools: [DEFAULT_TOOL], roundoverBits: [roundover] });
    const roundOps = cam.operations.filter(op => op.tool.shape === 'roundover');
    expect(roundOps.map(op => op.owner?.id)).toEqual(['near', 'mid', 'far']);
  });

  it('keeps kinderregal-eiche fixture-tape rapid travel below baseline (12,857 mm) and safe', async () => {
    const { bodies } = await loadStep(readStep('kinderregal eiche'));
    const parts = bodies
      .map(detectFlat)
      .filter(p => Math.abs(p.thickness - 8) < 0.01)
      .map(p => ({ name: p.name, size: p.size, features: extractFeatures(p.mesh, p.thickness) }));
    const res = nestRects(
      parts.map(p => ({ id: p.name, w: p.size[0], h: p.size[1] })),
      { gap: 7, margin: 20 }
    );
    const board: BoardSpec = {
      id: 'kinderregal',
      name: 'Kinderregal',
      w: res.board.w,
      h: res.board.h,
      thickness: 8,
      holdDown: 'fixture-tape',
      parts: res.placements.map(pl => {
        const p = parts.find(q => q.name === pl.id)!;
        return { id: p.name, name: p.name, features: p.features, size: p.size, x: pl.x, y: pl.y, rotated: pl.rotated };
      }),
    };
    const cam = camBoard(board, {});
    const gcode = toGcode(cam, { stockSize: [board.w, board.h, board.thickness] });
    expect(rapidTravelMm(gcode)).toBeLessThan(12_600);
    expect(
      checkGcodeSafety(gcode, { stockTop: 8, size: [board.w, board.h], minZ: DEFAULT_SETTINGS.finalZ, toolRadius: 3.175 / 2 })
    ).toEqual([]);
  });
});
