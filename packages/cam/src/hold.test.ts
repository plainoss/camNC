import { describe, expect, it } from 'vitest';
import { camBoard, holdOptionsOf, type BoardSpec } from './board';
import { extractFeatures, type PartFeatures } from './features';
import { readStep } from './fixtures';
import { maxOf, minOf, offset, union } from './geom';
import {
  beyond,
  holdCheck,
  holdState,
  holdTimeline,
  layerAcross,
  tabWhole,
  type BottomLayer,
  type HoldBoard,
  type HoldEvent,
  type HoldOptions,
} from './hold';
import { heldByPoints } from './holdPoints';
import { detectFlat, loadStep } from './import';
import { nestRects } from './nest';
import { DEFAULT_TABS, DEFAULT_TOOL, type Operation, type PartCam } from './toolpaths';
import { ownerOf } from './toolpathTypes';
import { pointInPolygonD, PointInPolygonResult, type PathsD } from 'clipper2-ts';

const rect = (x0: number, y0: number, x1: number, y1: number) => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

/** A plain 200 x 100 x 8 part. */
function plain(): PartFeatures {
  const outline = rect(0, 0, 200, 100);
  return {
    thickness: 8,
    footprint: [outline],
    outlines: [outline],
    throughHoles: [],
    levels: [],
    pockets: [],
    bottomFaces: [],
    slopedArea: 0,
  };
}

const spec = (parts: BoardSpec['parts'], w: number, h: number): BoardSpec => ({
  id: 'a',
  name: 'A',
  w,
  h,
  thickness: 8,
  holdDown: 'tabs',
  tabs: DEFAULT_TABS,
  parts,
});

let kinderregalPromise: Promise<{
  bodies: ReturnType<typeof detectFlat>[];
  items: { id: string; w: number; h: number }[];
  features: Map<string, PartFeatures>;
}> | null = null;

function loadKinderregal() {
  return (kinderregalPromise ??= loadStep(readStep('kinderregal eiche')).then(step => {
    const bodies = step.bodies.map(detectFlat).filter(p => Math.abs(p.thickness - 8) < 0.5);
    const items = bodies.map(b => ({ id: b.name, w: b.size[0], h: b.size[1] }));
    const features = new Map(bodies.map(b => [b.name, extractFeatures(b.mesh, b.thickness)]));
    return { bodies, items, features };
  }));
}

describe('do the tabs hold?', () => {
  it('a part with room around it: every tab reaches stock that is fixed to the board', () => {
    const board = spec([{ id: 'p', name: 'side', features: plain(), size: [200, 100, 8], x: 30, y: 30, rotated: false }], 260, 160);
    const [hold] = holdCheck(camBoard(board, {}), board);
    expect(hold!.part).toBe('side');
    expect(hold!.id).toBe('p');
    expect(hold!.tabs.length).toBeGreaterThanOrEqual(3);
    expect(hold!.anchored).toBe(hold!.tabs.length);
    expect(hold!.ok).toBe(true);
  });

  it('tells two parts of the same name apart by their ids', () => {
    const board = spec(
      [
        { id: 'top#0', name: 'Top', features: plain(), size: [200, 100, 8], x: 30, y: 30, rotated: false },
        { id: 'bottom#0', name: 'Top', features: plain(), size: [200, 100, 8], x: 30, y: 160, rotated: false },
      ],
      260,
      290
    );
    const holds = holdCheck(camBoard(board, {}), board);
    expect(holds.map(h => h.part)).toEqual(['Top', 'Top']);
    const of = (id: string) => holds.find(h => h.id === id)!;
    // Each one's tabs are on its own outline.
    expect(of('top#0').tabs.every(t => t.at.y < 145)).toBe(true);
    expect(of('bottom#0').tabs.every(t => t.at.y > 145)).toBe(true);
  });

  it('tabs into the sliver between two neighbouring cuts or a narrow edge strip hold nothing', () => {
    // Two parts 8 mm apart (bit + 4 + a hair) and 5.2 mm from the edge: after both cuts, 1.65 mm and 2 mm strips.
    const parts: BoardSpec['parts'] = [
      { id: 'a', name: 'a', features: plain(), size: [200, 100, 8], x: 5.2, y: 5.2, rotated: false },
      { id: 'b', name: 'b', features: plain(), size: [200, 100, 8], x: 5.2, y: 113.2, rotated: false },
    ];
    // Tabs put there by hand: the planner would not.
    const tabsAt = [50, 150].flatMap(x => [
      { x, y: 0 },
      { x, y: 100 },
    ]);
    const board = spec(
      parts.map(p => ({ ...p, tabsAt })),
      210.4,
      218.4
    );
    const holds = holdCheck(camBoard(board, {}), board);
    expect(holds).toHaveLength(2);
    for (const h of holds) {
      expect(h.tabs.length).toBeGreaterThan(0);
      expect(h.anchored).toBe(0);
      expect(h.ok).toBe(false);
    }
    // The same parts with 20 mm all round hold.
    const roomy = spec(
      parts.map((p, i) => ({ ...p, x: 20, y: 20 + i * 140 })),
      240,
      280
    );
    expect(holdCheck(camBoard(roomy, {}), roomy).every(h => h.ok)).toBe(true);
  });

  it('kinderregal board A: with tab spacing (gap 10, margin 6.7) every part held on two opposite sides; tighter, none left loose', async () => {
    const { bodies, items, features } = await loadKinderregal();
    const board = (gap: number, margin: number) => {
      const nest = nestRects(items, { gap, margin });
      const parts: BoardSpec['parts'] = nest.placements.map(p => {
        const b = bodies.find(x => x.name === p.id)!;
        return { id: p.id, name: p.id, features: features.get(p.id)!, size: b.size, x: p.x, y: p.y, rotated: p.rotated };
      });
      return spec(parts, nest.board.w, nest.board.h);
    };
    const roomy = board(10, 6.7);
    const cam = camBoard(roomy, {});
    const holds = holdCheck(cam, roomy);
    console.info(holds.map(h => `${h.part}: ${h.anchored}/${h.tabs.length} tabs hold`).join(', '));
    expect(holds).toHaveLength(5);
    expect(holds.every(h => h.ok && h.anchored === h.tabs.length)).toBe(true);
    expect(cam.holding!.every(h => h.how === 'placed')).toBe(true);
    // The old default spacing: a strip of 1.7 mm between neighbours holds nothing, so parts held on one side only are
    // unheld. Whatever has tabs is held by them.
    const tight = board(8, 5.2);
    const tc = camBoard(tight, {});
    expect(
      holdCheck(tc, tight)
        .filter(h => h.tabs.length)
        .every(h => h.ok)
    ).toBe(true);
    expect(tc.holding!.some(h => h.how === 'unheld')).toBe(true);
  }, 120_000);
});

const circle = (cx: number, cy: number, d: number, n = 48) =>
  Array.from({ length: n }, (_, i) => ({
    x: cx + (d / 2) * Math.cos((i / n) * 2 * Math.PI),
    y: cy + (d / 2) * Math.sin((i / n) * 2 * Math.PI),
  }));

function insideRef(p: { x: number; y: number }, region: PathsD) {
  let n = 0;
  for (const loop of region) if (pointInPolygonD(p, loop) === PointInPolygonResult.IsInside) n++;
  return n % 2 === 1;
}

/** Reference naive O(N^2) prefix-by-prefix `holdState` implementation of `holdTimeline` for parity verification. */
function naivePrefixHoldTimeline(cam: PartCam, board: HoldBoard, opts: HoldOptions & { minArea?: number } = {}): HoldEvent[] {
  const minTabs = opts.minTabs ?? 2;
  const minArea = opts.minArea ?? 2500;
  const events: HoldEvent[] = [];
  const seenStock: { x: number; y: number }[] = [];
  const seenPieces: PathsD[] = [];
  const seenParts = new Set<string>();
  const seenHoleRegions: PathsD = [];
  const through = (z: number) => z <= 1e-3;
  if (opts.points && !opts.taped) {
    const outline = rect(0, 0, board.w, board.h);
    const at = { x: board.w / 2, y: board.h / 2 };
    const on = opts.points.filter(p => insideRef(p, [outline]));
    if (!heldByPoints(on, at, outline)) events.push({ step: -1, kind: 'board', what: 'stock', at, holds: on.length });
  }
  cam.operations.forEach((op, i) => {
    if (op.kind !== 'profile' || (op.feature !== 'outline' && op.feature !== 'hole')) return;
    const isThrough = op.passes.some(p => p.pts.some(q => through(q[2])));
    if (!isThrough) {
      const pt = op.passes[0]?.pts[0];
      if (op.feature !== 'outline' || !seenHoleRegions.length || !pt || !insideRef({ x: pt[0], y: pt[1] }, seenHoleRegions)) return;
    } else if (op.feature === 'hole') {
      const r = op.tool.diameter / 2;
      for (const pass of op.passes) {
        if (pass.entry === 'ramp' || !pass.pts.some(q => through(q[2]))) continue;
        seenHoleRegions.push(...offset(union([pass.pts.map(q => ({ x: q[0], y: q[1] }))]), r));
      }
    }
    const { parts, skinParts, held, stock } = holdState({ ...cam, operations: cam.operations.slice(0, i + 1) }, board, opts);
    for (const s of stock) {
      if (s.held || s.area < minArea) continue;
      if (seenStock.some(c => Math.hypot(c.x - s.centre.x, c.y - s.centre.y) < 20) || seenPieces.some(r => insideRef(s.centre, r)))
        continue;
      seenStock.push(s.centre);
      seenPieces.push(s.piece);
      events.push({ step: i, kind: 'pivot', what: 'stock', at: s.centre, holds: s.holds });
    }
    for (const p of parts) {
      if (seenParts.has(p.id ?? p.part)) continue;
      const anchored = p.tabs.filter(({ at, dir }) => held(beyond(at, dir, p.r, p.interior))).length;
      if (p.tabs.length && anchored >= Math.min(minTabs, p.tabs.length)) continue;
      seenParts.add(p.id ?? p.part);
      const pts = p.interior.flat();
      const at = pts.length
        ? { x: (minOf(pts.map(q => q.x)) + maxOf(pts.map(q => q.x))) / 2, y: (minOf(pts.map(q => q.y)) + maxOf(pts.map(q => q.y))) / 2 }
        : { x: 0, y: 0 };
      events.push({ step: i, kind: 'loose', what: p.part, ...(p.id && { id: p.id }), at });
    }
    for (const sp of skinParts) {
      if (seenParts.has(sp.id ?? sp.part)) continue;
      if (sp.interior.some(l => l.some(pt => held(pt)))) continue;
      seenParts.add(sp.id ?? sp.part);
      const pts = sp.interior.flat();
      const at = pts.length
        ? { x: (minOf(pts.map(q => q.x)) + maxOf(pts.map(q => q.x))) / 2, y: (minOf(pts.map(q => q.y)) + maxOf(pts.map(q => q.y))) / 2 }
        : { x: 0, y: 0 };
      events.push({ step: i, kind: 'loose', what: sp.part, ...(sp.id && { id: sp.id }), at });
    }
  });
  if (opts.layer) {
    const step = cam.operations.length - 1;
    const gone = (left: number, whole: number) => left < Math.min(0.5, whole / 2);
    const middle = (pts: { x: number; y: number }[]) => ({
      x: (minOf(pts.map(q => q.x)) + maxOf(pts.map(q => q.x))) / 2,
      y: (minOf(pts.map(q => q.y)) + maxOf(pts.map(q => q.y))) / 2,
    });
    for (const { part, id, tabs, r, interior } of holdState(cam, board, opts).parts) {
      const left = tabs.filter(tab => {
        const l = layerAcross(opts.layer!, tab.at, tab.dir, r, Math.max(1, Math.hypot(tab.dir.x, tab.dir.y) - 2 * r));
        return !gone(Math.min(l.to, tab.height) - l.from, tab.height);
      }).length;
      if (tabs.length && left < Math.min(minTabs, tabs.length))
        events.push({ step, kind: 'pocket', cut: 'tabs', what: part, ...(id && { id }), at: middle(interior.flat()) });
    }
    for (const op of cam.operations) {
      if (op.feature !== 'outline') continue;
      const final = op.passes.at(-1);
      const skin = final && minOf(final.pts.map(q => q[2]));
      if (!final || skin === undefined || through(skin)) continue;
      const loop = final.pts.map(q => ({ x: q[0], y: q[1] }));
      const kept: { x: number; y: number }[] = [];
      for (let i = 1; i < loop.length; i++) {
        const a = loop[i - 1]!,
          b = loop[i]!;
        const n = Math.max(1, Math.round(Math.hypot(b.x - a.x, b.y - a.y) / 3));
        for (let k = 0; k < n; k++) {
          const p = { x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n };
          const l = opts.layer(p);
          if (!gone(Math.min(l.to, skin) - l.from, skin)) kept.push(p);
        }
      }
      if (!heldByPoints(kept, middle(loop), loop))
        events.push({ step, kind: 'pocket', cut: 'skin', what: ownerOf(op).name, at: middle(loop) });
    }
  }
  return events;
}

function expectTimelineParity(cam: PartCam, board: HoldBoard, opts: HoldOptions & { minArea?: number } = {}) {
  const actual = holdTimeline(cam, board, opts);
  const expected = naivePrefixHoldTimeline(cam, board, opts);
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i]!;
    const e = expected[i]!;
    expect({ step: a.step, kind: a.kind, cut: a.cut, what: a.what, id: a.id, holds: a.holds }).toEqual({
      step: e.step,
      kind: e.kind,
      cut: e.cut,
      what: e.what,
      id: e.id,
      holds: e.holds,
    });
    expect(Math.hypot(a.at.x - e.at.x, a.at.y - e.at.y)).toBeLessThanOrEqual(0.1);
  }
  return actual;
}

describe('holdTimeline parity and scaling', () => {
  it('matches naive prefix holdState on through-holes, hole slugs, non-through skinParts, non-outline profile cuts, out-of-order holes, and pocketEvents', () => {
    const closedLoop = (poly: { x: number; y: number }[], z: number): [number, number, number][] =>
      [...poly, poly[0]!].map(p => [p.x, p.y, z]);
    const pass = (pts: [number, number, number][]): Operation['passes'][number] => ({ pts, feeds: pts.map(() => 1000), link: 'retract' });
    const tool = { ...DEFAULT_TOOL, diameter: 6 };
    const board: HoldBoard = { w: 600, h: 400 };
    const points = [
      { x: 10, y: 10 },
      { x: 590, y: 10 },
      { x: 590, y: 390 },
      { x: 10, y: 390 },
      // Screw inside empty hole slug of frame A (keeps empty slug, not occupied frame B hole)
      { x: 120, y: 200 },
    ];
    const ops: Operation[] = [
      // Frame A: empty through-hole at (120, 200), then outline with 0 tabs -> loose
      {
        name: 'FrameA: Hole 1',
        kind: 'profile',
        feature: 'hole',
        tool,
        owner: { name: 'FrameA', id: 'frame-a' },
        passes: [pass(closedLoop(circle(120, 200, 90), -0.3))],
      },
      // Non-outline/non-hole through profile op (slot cut through stock)
      {
        name: 'Slot: through',
        kind: 'profile',
        feature: 'pocket',
        tool,
        owner: { name: 'FrameA', id: 'frame-a' },
        passes: [
          pass([
            [220, 40, -0.3],
            [220, 360, -0.3],
          ]),
        ],
      },
      {
        name: 'FrameA: Outline 1',
        kind: 'profile',
        feature: 'outline',
        tool,
        owner: { name: 'FrameA', id: 'frame-a' },
        passes: [pass(closedLoop(rect(40, 80, 200, 320), -0.3))],
      },
      // Frame B: through-hole occupied by a skin-cut child part, plus out-of-order hole cut AFTER outline!
      {
        name: 'FrameB: Outline 1',
        kind: 'profile',
        feature: 'outline',
        tool,
        owner: { name: 'FrameB', id: 'frame-b' },
        passes: [pass(closedLoop(rect(260, 40, 560, 360), -0.3))],
      },
      {
        name: 'FrameB: Hole 1 (out-of-order)',
        kind: 'profile',
        feature: 'hole',
        tool,
        owner: { name: 'FrameB', id: 'frame-b' },
        passes: [pass(closedLoop(circle(410, 200, 140), -0.3))],
      },
      // Non-through skin child inside Frame B's hole (should trigger skinPart loose event once enclosed by hole!)
      {
        name: 'ChildSkin: Outline 1',
        kind: 'profile',
        feature: 'outline',
        tool,
        owner: { name: 'ChildSkin', id: 'child-skin' },
        passes: [pass(closedLoop(rect(380, 170, 440, 230), 1.0))],
      },
    ];
    const cam: PartCam = { stockTop: 18, operations: ops, warnings: [] };
    const layer: BottomLayer = p => (p.x > 370 && p.x < 450 ? { from: 0.8, to: 18 } : { from: 0, to: 18 });
    const events = expectTimelineParity(cam, board, { points, layer });
    expect(events.some(e => e.kind === 'loose' && e.id === 'frame-a')).toBe(true);
    expect(events.some(e => e.kind === 'loose' && e.id === 'child-skin')).toBe(true);
    expect(events.some(e => e.kind === 'pocket' && e.cut === 'skin' && e.what === 'ChildSkin')).toBe(true);

    // Non-through skin child cut BEFORE its enclosing through-hole (still tracked in skinParts for occupiedHoleLoops).
    const skinBeforeHole: PartCam = {
      stockTop: 18,
      operations: [
        {
          name: 'EarlySkin: Outline 1',
          kind: 'profile',
          feature: 'outline',
          tool,
          owner: { name: 'EarlySkin', id: 'early-skin' },
          passes: [pass(closedLoop(rect(380, 170, 440, 230), 1.0))],
        },
        {
          name: 'FrameB: Hole 1',
          kind: 'profile',
          feature: 'hole',
          tool,
          owner: { name: 'FrameB', id: 'frame-b' },
          passes: [pass(closedLoop(circle(410, 200, 140), -0.3))],
        },
      ],
      warnings: [],
    };
    const singleScrewInHole = [
      { x: 10, y: 10 },
      { x: 590, y: 10 },
      { x: 590, y: 390 },
      { x: 10, y: 390 },
      { x: 410, y: 200 },
    ];
    expectTimelineParity(skinBeforeHole, board, { points: singleScrewInHole });
  });

  async function buildKinderregalBoards() {
    const { bodies, items, features } = await loadKinderregal();
    const nest = nestRects(items, { gap: 10, margin: 6.7 });
    const baseParts: BoardSpec['parts'] = nest.placements.map(p => {
      const b = bodies.find(x => x.name === p.id)!;
      return { id: p.id, name: p.id, features: features.get(p.id)!, size: b.size, x: p.x, y: p.y, rotated: p.rotated };
    });
    const board5: BoardSpec = {
      ...spec(baseParts, nest.board.w, nest.board.h),
      holdPoints: [
        { x: 5, y: 5, kind: 'screw', d: 8 },
        { x: nest.board.w - 5, y: 5, kind: 'screw', d: 8 },
      ],
    };
    const cam5 = camBoard(board5, {});
    const opts5 = holdOptionsOf(board5);

    const parts15: BoardSpec['parts'] = [0, 1, 2].flatMap(copy =>
      baseParts.map(p => ({
        ...p,
        id: `${p.id}#${copy}`,
        x: p.x + copy * nest.board.w,
      }))
    );
    const board15: BoardSpec = {
      ...spec(parts15, nest.board.w * 3, nest.board.h),
      holdPoints: board5.holdPoints,
    };
    const cam15 = camBoard(board15, {});
    const opts15 = holdOptionsOf(board15);
    return { bodies, items, features, board5, cam5, opts5, board15, cam15, opts15 };
  }

  it('matches naive prefix holdState and final holdCheck on kinderregal 5-part and 15-part boards', async () => {
    const { bodies, items, features, board5, cam5, opts5, board15, cam15, opts15 } = await buildKinderregalBoards();
    expectTimelineParity(cam5, board5, opts5);

    const tightNest = nestRects(items, { gap: 8, margin: 5.2 });
    const tightParts: BoardSpec['parts'] = tightNest.placements.map(p => {
      const b = bodies.find(x => x.name === p.id)!;
      return { id: p.id, name: p.id, features: features.get(p.id)!, size: b.size, x: p.x, y: p.y, rotated: p.rotated };
    });
    const tightBoard = spec(tightParts, tightNest.board.w, tightNest.board.h);
    expectTimelineParity(camBoard(tightBoard, {}), tightBoard, holdOptionsOf(tightBoard));

    const timeline15 = holdTimeline(cam15, board15, opts15);
    expect(timeline15.length).toBeGreaterThan(0);
    const unheld15 = holdCheck(cam15, board15, opts15)
      .filter(h => !h.ok)
      .map(h => h.id)
      .sort();
    const loose15 = timeline15
      .filter(e => e.kind === 'loose')
      .map(e => e.id)
      .sort();
    expect(loose15).toEqual(unheld15);
  }, 120_000);

  it('scales linearly from 5 to 15 parts on kinderregal', async () => {
    const { board5, cam5, opts5, board15, cam15, opts15 } = await buildKinderregalBoards();

    // Warm up both 5-part and 15-part workloads once before timing.
    holdTimeline(cam5, board5, opts5);
    holdTimeline(cam15, board15, opts15);

    const timed = <T>(fn: () => T) => {
      const t0 = performance.now();
      const out = fn();
      return { out, ms: performance.now() - t0 };
    };
    const pairs = Array.from({ length: 5 }, (_, k) => {
      const a = k % 2 === 0 ? timed(() => holdTimeline(cam5, board5, opts5)) : timed(() => holdTimeline(cam15, board15, opts15));
      const b = k % 2 === 0 ? timed(() => holdTimeline(cam15, board15, opts15)) : timed(() => holdTimeline(cam5, board5, opts5));
      const ms5 = k % 2 === 0 ? a.ms : b.ms;
      const ms15 = k % 2 === 0 ? b.ms : a.ms;
      return { ms5, ms15, ratio: ms15 / Math.max(1, ms5) };
    });
    const median = [...pairs].sort((x, y) => x.ratio - y.ratio)[2]!;
    const s15 = timed(() => holdState(cam15, board15, opts15));
    console.info(
      `holdTimeline median timing: 5-part ${median.ms5.toFixed(1)} ms, 15-part ${median.ms15.toFixed(1)} ms (ratio ${median.ratio.toFixed(2)}x), holdState 15-part ${s15.ms.toFixed(1)} ms`
    );
    // Linear O(N) scales ~3x from 5 to 15 parts (O(N^2) scales ~6-9x); 4.8x leaves headroom for CI jitter.
    expect(median.ratio).toBeLessThan(4.8);
  }, 120_000);

  it('re-exports public helpers and keeps exact parity on curved discs with holes and tabs', () => {
    expect(tabWhole({ from: 0, to: 3 }, 2)).toBe(true);
    expect(tabWhole({ from: 0.2, to: 3 }, 2)).toBe(false);

    const disc: PartFeatures = {
      thickness: 8,
      footprint: [circle(80, 80, 120, 64)],
      outlines: [circle(80, 80, 120, 64)],
      throughHoles: [circle(80, 80, 40, 48).reverse()],
      levels: [],
      pockets: [],
      bottomFaces: [],
      slopedArea: 0,
    };
    const board = spec(
      [
        { id: 'disc#0', name: 'Disc', features: disc, size: [120, 120, 8], x: 20, y: 20, rotated: false },
        { id: 'disc#1', name: 'Disc', features: disc, size: [120, 120, 8], x: 160, y: 20, rotated: false },
      ],
      300,
      160
    );
    const cam = camBoard(board, {});
    const points = [
      { x: 5, y: 5 },
      { x: 295, y: 5 },
      { x: 295, y: 155 },
      { x: 5, y: 155 },
    ];
    expectTimelineParity(cam, board, { points });
    const holds = holdCheck(cam, board, { points });
    expect(holds).toHaveLength(2);
    expect(holds.every(h => h.ok)).toBe(true);
  });
});
