import type { PathsD } from 'clipper2-ts';
import { difference, offset, union } from './geom';
import {
  beyond,
  boxContains,
  boxMidpoint,
  boxesOverlap,
  compileHoldOp,
  inside,
  insideLoopBoxes,
  layerAcross,
  loopBounds,
  pathBounds,
  positiveSeeds,
  tabWhole,
  type BottomLayer,
  type Box,
  type CompiledOutline,
  type CompiledSkinPart,
  type HoldBoard,
  type HoldOptions,
  type LoopBox,
  type P2,
  type Tab,
} from './holdCompile';
import { heldByPoints } from './holdPoints';
import {
  buildSturdyPieces,
  evaluateStock,
  pocketEvents,
  tabLeft,
  updateSturdyPieces,
  type HoldEvent,
  type HoleEntry,
  type SturdyPiece,
} from './holdSturdy';
import type { PartCam } from './toolpaths';

export { beyond, layerAcross, tabWhole, type BottomLayer, type HoldBoard, type HoldEvent, type HoldOptions };

export interface TabHold {
  /** Middle of the tab, on the bit's path. */
  at: P2;
  /**
   * The stock on its far side is wide enough and reaches the board's edge, and no pocket of either side eats into the
   * tab: it holds the part.
   */
  anchored: boolean;
}

export interface PartHold {
  /** The part's name, for people. */
  part: string;
  /** The board part's id: what tells two parts of the same name apart. */
  id?: string;
  tabs: TabHold[];
  anchored: number;
  /** Enough anchored tabs to hold the part once its outline is cut through. */
  ok: boolean;
}

/**
 * Do the tabs hold? After every through cut (the outline final passes and through holes, at their full width), the
 * board's remaining stock outside the parts is what a tab can hold on to. A tab counts when the stock on its far side
 * is at least `minWeb` wide all the way to the board's edge (or an anchor): a tab into the 1 mm sliver left between
 * two neighbouring cuts holds nothing.
 */
export function holdCheck(cam: PartCam, board: HoldBoard, opts: HoldOptions = {}): PartHold[] {
  const minTabs = opts.minTabs ?? 2;
  const { parts, held } = holdState(cam, board, opts);
  return parts.map(({ part, id, interior, tabs, r }) => {
    const checked = tabs.map(tab => ({
      at: tab.at,
      anchored: held(beyond(tab.at, tab.dir, r, interior)) && tabWhole(tabLeft(opts.layer, tab, r), tab.height),
    }));
    const count = checked.filter(t => t.anchored).length;
    return {
      part,
      ...(id && { id }),
      tabs: checked,
      anchored: count,
      ok: count >= Math.min(minTabs, Math.max(1, tabs.length)) && tabs.length > 0,
    };
  });
}

function boardRect(board: HoldBoard): PathsD {
  return [
    [
      { x: 0, y: 0 },
      { x: board.w, y: 0 },
      { x: board.w, y: board.h },
      { x: 0, y: board.h },
    ],
  ];
}

function unionBox(a: Box | null, b: Box): Box {
  return a ? { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) } : b;
}

/**
 * The board after every through cut: each part's interior and tabs, the stock's pieces, and `held(p)`: whether p lies in
 * stock that takes tabs: at least `minWeb` wide all the way to the board's edge, or held by enough hold points.
 */
export function holdState(cam: PartCam, board: HoldBoard, opts: HoldOptions = {}) {
  const minWeb = opts.minWeb ?? 3;
  const cuts: PathsD = [];
  const bridges: PathsD = [];
  const rawParts: CompiledOutline[] = [];
  const skinPartsState: CompiledSkinPart[] = [];
  const holeLoopsByOwner = new Map<string, PathsD>();
  const holeEntries: HoleEntry[] = [];
  for (const op of cam.operations) {
    const c = compileHoldOp(op);
    if (!c) continue;
    if (c.cuts.length) cuts.push(...c.cuts);
    if (c.bridges.length) bridges.push(...c.bridges);
    rawParts.push(...c.throughOutlines);
    for (const h of c.throughHoles) {
      const prev = holeLoopsByOwner.get(h.ownerKey);
      holeLoopsByOwner.set(h.ownerKey, prev ? [...prev, ...h.holeRegion] : [...h.holeRegion]);
      for (const hl of h.positiveLoops) holeEntries.push({ loop: hl, box: loopBounds(hl), owner: h.ownerKey });
    }
    if (c.skinPart) skinPartsState.push(c.skinPart);
  }
  const partEntries = rawParts.map(o => {
    const holes = holeLoopsByOwner.get(o.ownerKey);
    const interior = holes?.length ? difference(o.rawInterior, holes) : o.rawInterior;
    return {
      part: o.part,
      id: o.id,
      ownerKey: o.ownerKey,
      interior,
      box: pathBounds(interior),
      posSeeds: positiveSeeds(interior),
      tabs: o.tabs,
      r: o.r,
    };
  });
  const rect = boardRect(board);
  const edge = difference(rect, offset(rect, -0.5));
  const waste = difference(rect, union(cuts, [...partEntries.flatMap(p => p.interior), ...bridges]));
  const sturdyPieces = buildSturdyPieces(waste, board, edge, minWeb, opts.points);
  const { held, stock } = evaluateStock(sturdyPieces, holeEntries, [...partEntries, ...skinPartsState], opts);
  const parts = partEntries.map(({ part, id, interior, tabs, r }) => ({ part, id, interior, tabs, r }));
  const skinParts = skinPartsState.map(({ part, id, interior }) => ({ part, id, interior }));
  return { parts, skinParts, held, stock };
}

type TimelinePart = {
  part: string;
  id?: string;
  ownerKey: string;
  rawInterior: PathsD;
  interior: PathsD;
  box: Box;
  posSeeds: P2[];
  tabs: Tab[];
  r: number;
  beyondPts?: P2[];
};

/**
 * Does it stay put all through the job? After each outline cut through, in program order: the stock left is split
 * into pieces, each held by enough hold points (or the edge / tape), and each part cut through so far needs tabs into
 * held stock. Each problem is reported once, at the step it first happens. Pieces smaller than `minArea` mm² (offcuts
 * that may fall free) are left out.
 */
export function holdTimeline(cam: PartCam, board: HoldBoard, opts: HoldOptions & { minArea?: number } = {}): HoldEvent[] {
  const minWeb = opts.minWeb ?? 3;
  const minTabs = opts.minTabs ?? 2;
  const minArea = opts.minArea ?? 2500;
  const events: HoldEvent[] = [];
  const seenStock: { x: number; y: number }[] = [];
  const seenPieces: { box: Box; loopBoxes: LoopBox[] }[] = [];
  const seenParts = new Set<string>();
  const seenHoleRegions: LoopBox[] = [];
  // Not held before anything is cut: nothing below can hold it either (parts on a skin never split it at all).
  if (opts.points && !opts.taped) {
    const outline = [
      { x: 0, y: 0 },
      { x: board.w, y: 0 },
      { x: board.w, y: board.h },
      { x: 0, y: board.h },
    ];
    const at = { x: board.w / 2, y: board.h / 2 };
    const on = opts.points.filter(p => inside(p, [outline]));
    if (!heldByPoints(on, at, outline)) events.push({ step: -1, kind: 'board', what: 'stock', at, holds: on.length });
  }

  const rect = boardRect(board);
  const edge = difference(rect, offset(rect, -0.5));
  let waste: LoopBox[] = rect.map(loop => ({ loop, box: loopBounds(loop) }));
  let dirtyBox: Box | null = null;
  let forceRebuildSturdy = false;
  let cachedSturdy: SturdyPiece[] | null = null;

  const allCuts: PathsD = [];
  const allBridges: PathsD = [];
  const parts: TimelinePart[] = [];
  const skinParts: CompiledSkinPart[] = [];
  const partsByOwner = new Map<string, TimelinePart[]>();
  const holeLoopsByOwner = new Map<string, PathsD>();
  const holeEntries: HoleEntry[] = [];

  cam.operations.forEach((op, i) => {
    const compiled = compileHoldOp(op);
    if (!compiled) return;

    if (compiled.cuts.length) allCuts.push(...compiled.cuts);
    if (compiled.bridges.length) allBridges.push(...compiled.bridges);

    let outOfOrderHole = false;
    for (const h of compiled.throughHoles) {
      const prev = holeLoopsByOwner.get(h.ownerKey);
      const nextHoles = prev ? [...prev, ...h.holeRegion] : [...h.holeRegion];
      holeLoopsByOwner.set(h.ownerKey, nextHoles);
      for (const hl of h.positiveLoops) holeEntries.push({ loop: hl, box: loopBounds(hl), owner: h.ownerKey });
      for (const hl of h.holeRegion) seenHoleRegions.push({ loop: hl, box: loopBounds(hl) });
      const existingOwnerParts = partsByOwner.get(h.ownerKey);
      if (existingOwnerParts?.length) {
        outOfOrderHole = true;
        for (const ep of existingOwnerParts) {
          ep.interior = difference(ep.rawInterior, nextHoles);
          ep.box = pathBounds(ep.interior);
          ep.posSeeds = positiveSeeds(ep.interior);
          ep.beyondPts = undefined;
        }
      }
    }

    const addedInteriors: PathsD = [];
    for (const o of compiled.throughOutlines) {
      const ownerHoles = holeLoopsByOwner.get(o.ownerKey);
      const interior = ownerHoles?.length ? difference(o.rawInterior, ownerHoles) : o.rawInterior;
      const entry: TimelinePart = {
        part: o.part,
        id: o.id,
        ownerKey: o.ownerKey,
        rawInterior: o.rawInterior,
        interior,
        box: pathBounds(interior),
        posSeeds: positiveSeeds(interior),
        tabs: o.tabs,
        r: o.r,
      };
      parts.push(entry);
      const list = partsByOwner.get(o.ownerKey);
      if (list) list.push(entry);
      else partsByOwner.set(o.ownerKey, [entry]);
      if (interior.length) addedInteriors.push(...interior);
    }

    if (compiled.skinPart) skinParts.push(compiled.skinPart);

    if (outOfOrderHole) {
      // An owner's hole ran after its outline: recompute exact waste cleanly from accumulated clips so the
      // owner hole-slug region is restored everywhere not cut by other ops.
      waste = difference(rect, union(allCuts, [...parts.flatMap(p => p.interior), ...allBridges])).map(loop => ({
        loop,
        box: loopBounds(loop),
      }));
      forceRebuildSturdy = true;
      dirtyBox = null;
    } else if (compiled.cuts.length || compiled.bridges.length || addedInteriors.length) {
      const stepClips = [...compiled.cuts, ...addedInteriors, ...compiled.bridges];
      const stepBox = pathBounds(stepClips);
      if (Number.isFinite(stepBox.x0)) {
        const touched: PathsD = [];
        const nextWaste: LoopBox[] = [];
        for (const w of waste) {
          if (boxesOverlap(w.box, stepBox, 1e-3)) touched.push(w.loop);
          else nextWaste.push(w);
        }
        if (touched.length) {
          for (const loop of difference(touched, stepClips)) nextWaste.push({ loop, box: loopBounds(loop) });
          waste = nextWaste;
        }
        dirtyBox = unionBox(dirtyBox, stepBox);
      }
    }

    if (compiled.feature !== 'outline' && compiled.feature !== 'hole') return;
    if (!compiled.hasAnyThroughPt) {
      // Only re-check non-through outlines if an already-cut through-hole encloses them (out-of-order manual cam).
      const pt = compiled.firstPt;
      if (compiled.feature !== 'outline' || !seenHoleRegions.length || !pt || !insideLoopBoxes(pt, seenHoleRegions)) return;
    }

    if (!cachedSturdy || forceRebuildSturdy) {
      cachedSturdy = buildSturdyPieces(
        waste.map(w => w.loop),
        board,
        edge,
        minWeb,
        opts.points
      );
      forceRebuildSturdy = false;
      dirtyBox = null;
    } else if (dirtyBox) {
      cachedSturdy = updateSturdyPieces(cachedSturdy, waste, dirtyBox, board, edge, minWeb, opts.points);
      dirtyBox = null;
    }
    const { held, stock } = evaluateStock(cachedSturdy, holeEntries, [...parts, ...skinParts], opts);

    for (let idx = 0; idx < stock.length; idx++) {
      const s = stock[idx]!;
      if (s.held || s.area < minArea) continue;
      // The same piece at a later step (cut down a little more) is not news.
      // A piece of stock that is already reported, or a piece of it (later cuts only split it), is not news.
      if (
        seenStock.some(c => Math.hypot(c.x - s.centre.x, c.y - s.centre.y) < 20) ||
        seenPieces.some(r => boxContains(r.box, s.centre) && insideLoopBoxes(s.centre, r.loopBoxes))
      )
        continue;
      seenStock.push(s.centre);
      const sp = cachedSturdy[idx]!;
      seenPieces.push({ box: sp.box, loopBoxes: sp.loopBoxes });
      events.push({ step: i, kind: 'pivot', what: 'stock', at: s.centre, holds: s.holds });
    }
    for (const p of parts) {
      // By id: two parts of the same name are two parts.
      if (seenParts.has(p.ownerKey)) continue;
      if (!p.beyondPts) p.beyondPts = p.tabs.map(({ at, dir }) => beyond(at, dir, p.r, p.interior));
      let anchored = 0;
      for (const bp of p.beyondPts) if (held(bp)) anchored++;
      if (p.tabs.length && anchored >= Math.min(minTabs, p.tabs.length)) continue;
      seenParts.add(p.ownerKey);
      events.push({ step: i, kind: 'loose', what: p.part, ...(p.id && { id: p.id }), at: boxMidpoint(p.box) });
    }
    for (const sp of skinParts) {
      if (seenParts.has(sp.ownerKey)) continue;
      if (sp.interior.some(l => l.some(pt => held(pt)))) continue;
      seenParts.add(sp.ownerKey);
      events.push({ step: i, kind: 'loose', what: sp.part, ...(sp.id && { id: sp.id }), at: boxMidpoint(sp.box) });
    }
  });
  if (opts.layer) events.push(...pocketEvents(cam, parts, { ...opts, layer: opts.layer }, minTabs));
  return events;
}
