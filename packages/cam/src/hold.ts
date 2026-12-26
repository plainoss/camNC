import { areaD, EndType, inflatePathsD, JoinType, pointInPolygonD, PointInPolygonResult, simplifyPathsD, type PathsD } from 'clipper2-ts';
import { difference, fastOffset, intersect, minOf, offset, polyArea, PRECISION, union } from './geom';
import { heldByPoints } from './holdPoints';
import type { PartCam } from './toolpaths';
import { ownerOf } from './toolpathTypes';

type P2 = { x: number; y: number };
type Box = { x0: number; y0: number; x1: number; y1: number };
type LoopBox = { loop: PathsD[number]; box: Box };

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

export interface HoldBoard {
  w: number;
  h: number;
}

export interface HoldOptions {
  /** Narrowest stock strip, mm, that still holds a tab (after both cuts beside it). Default 3. */
  minWeb?: number;
  /** Anchored tabs a part needs. Default 2. */
  minTabs?: number;
  /**
   * Where the board is screwed or clamped down (board coordinates): a piece of stock can't turn or lift when enough of
   * them are on it (see `heldByPoints`). Tabs hold on to stock that reaches the board's edge whatever is on it; a piece
   * cut off from the edge needs enough of these.
   */
  points?: P2[];
  /** The board is taped or in a fixture: every piece of stock stays put. */
  taped?: boolean;
  /** What the pockets of both sides leave of the bottom layer, where tabs and skins are. Default: all of it. */
  layer?: BottomLayer;
}

/**
 * What's left at a spot (board coordinates, side A) of the board's bottom once the pockets of both sides are cut, as
 * heights above the stock's bottom: side B's pockets take everything below `from`, side A's everything above `to`.
 */
export type BottomLayer = (p: P2) => { from: number; to: number };

/** What's left of the bottom anywhere under a tab: its middle and ends, across the bit's path. */
export function layerAcross(layer: BottomLayer, at: P2, dir: P2, r: number, width: number) {
  const l = Math.hypot(dir.x, dir.y) || 1;
  const [ux, uy] = [dir.x / l, dir.y / l];
  let from = 0,
    to = Infinity;
  for (const along of [-width / 2, 0, width / 2])
    for (const off of [-r, 0, r]) {
      const here = layer({ x: at.x + ux * along - uy * off, y: at.y + uy * along + ux * off });
      from = Math.max(from, here.from);
      to = Math.min(to, here.to);
    }
  return { from, to };
}

/** No pocket eats into a tab of this height: it's as thick as assumed. */
export const tabWhole = (left: { from: number; to: number }, height: number) => left.from <= 1e-3 && left.to >= height - 1e-3;

const through = (z: number) => z <= 1e-3;

/** Inside a region given as loops (outer loops + holes), by crossing parity. */
function inside(p: P2, region: PathsD) {
  let n = 0;
  for (const loop of region) if (pointInPolygonD(p, loop) === PointInPolygonResult.IsInside) n++;
  return n % 2 === 1;
}

function loopBounds(loop: readonly P2[]): Box {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const q of loop) {
    if (q.x < x0) x0 = q.x;
    if (q.y < y0) y0 = q.y;
    if (q.x > x1) x1 = q.x;
    if (q.y > y1) y1 = q.y;
  }
  return { x0, y0, x1, y1 };
}

function boxContains(b: Box, p: P2): boolean {
  return p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1;
}

function boxMidpoint(b: Box): P2 {
  return Number.isFinite(b.x0) ? { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 } : { x: 0, y: 0 };
}

function pathBounds(region: PathsD): Box {
  let x0 = Infinity,
    y0 = Infinity,
    x1 = -Infinity,
    y1 = -Infinity;
  for (const loop of region)
    for (const q of loop) {
      if (q.x < x0) x0 = q.x;
      if (q.y < y0) y0 = q.y;
      if (q.x > x1) x1 = q.x;
      if (q.y > y1) y1 = q.y;
    }
  return { x0, y0, x1, y1 };
}

function boxMiddle(region: PathsD): P2 {
  return boxMidpoint(pathBounds(region));
}

function positiveSeeds(region: PathsD): P2[] {
  const seeds: P2[] = [];
  for (const l of region) if (l[0] && areaD(l) > 0) seeds.push(l[0]);
  return seeds;
}

function boxesOverlap(a: Box, b: Box, margin = 0): boolean {
  return a.x0 <= b.x1 + margin && a.x1 >= b.x0 - margin && a.y0 <= b.y1 + margin && a.y1 >= b.y0 - margin;
}

function boxToPath(b: Box): PathsD[number] {
  return [
    { x: b.x0, y: b.y0 },
    { x: b.x1, y: b.y0 },
    { x: b.x1, y: b.y1 },
    { x: b.x0, y: b.y1 },
  ];
}

function expandClamped(b: Box, pad: number, board: HoldBoard): Box {
  return {
    x0: Math.max(0, b.x0 - pad),
    y0: Math.max(0, b.y0 - pad),
    x1: Math.min(board.w, b.x1 + pad),
    y1: Math.min(board.h, b.y1 + pad),
  };
}

function insideLoopBoxes(p: P2, loopBoxes: readonly LoopBox[]) {
  let n = 0;
  for (const { loop, box } of loopBoxes) {
    if (!boxContains(box, p)) continue;
    if (pointInPolygonD(p, loop) === PointInPolygonResult.IsInside) n++;
  }
  return n % 2 === 1;
}

/** Split a region into its pieces: each outer loop with the holes inside it. */
function pieces(region: PathsD): PathsD[] {
  const outers: LoopBox[] = [];
  const holes: PathsD[number][] = [];
  for (const l of region) {
    const a = areaD(l);
    if (a > 0) outers.push({ loop: l, box: loopBounds(l) });
    else if (a < 0) holes.push(l);
  }
  const out = outers.map(o => [o.loop]);
  for (const h of holes) {
    const p = h[0];
    if (!p) continue;
    const idx = outers.findIndex(o => boxContains(o.box, p) && pointInPolygonD(p, o.loop) !== PointInPolygonResult.IsOutside);
    if (idx >= 0) out[idx]!.push(h);
  }
  return out;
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

type Tab = { at: P2; dir: P2; height: number };

/** What the pockets leave under a tab of the program. Its `dir` runs its whole length: the tab and the bit's width. */
function tabLeft(layer: BottomLayer | undefined, tab: Tab, r: number) {
  return layer ? layerAcross(layer, tab.at, tab.dir, r, Math.max(1, Math.hypot(tab.dir.x, tab.dir.y) - 2 * r)) : { from: 0, to: Infinity };
}

/** Just past the cut beside a spot on the bit's path, on the side away from the part: what a tab there holds on to. */
export function beyond(at: P2, dir: P2, r: number, interior: PathsD): P2 {
  const l = Math.hypot(dir.x, dir.y) || 1;
  let n = { x: -dir.y / l, y: dir.x / l };
  if (inside({ x: at.x + n.x * (r + 0.1), y: at.y + n.y * (r + 0.1) }, interior)) n = { x: -n.x, y: -n.y };
  return { x: at.x + n.x * (r + 0.6), y: at.y + n.y * (r + 0.6) };
}

type CompiledOutline = {
  part: string;
  id?: string;
  ownerKey: string;
  rawInterior: PathsD;
  tabs: Tab[];
  r: number;
};
type CompiledHole = {
  ownerKey: string;
  holeRegion: PathsD;
  positiveLoops: PathsD;
};
type CompiledSkinPart = {
  part: string;
  id?: string;
  ownerKey: string;
  interior: PathsD;
  box: Box;
  posSeeds: P2[];
};
type CompiledHoldOp = {
  feature: PartCam['operations'][number]['feature'];
  hasAnyThroughPt: boolean;
  firstPt?: P2;
  cuts: PathsD;
  bridges: PathsD;
  throughOutlines: CompiledOutline[];
  throughHoles: CompiledHole[];
  skinPart?: CompiledSkinPart;
};

/**
 * Compile one profile operation's through cuts, tab bridges, outline/hole interiors, and non-through skin outline
 * once per operation without mutating compiled geometry arrays.
 */
function compileHoldOp(op: PartCam['operations'][number]): CompiledHoldOp | null {
  if (op.kind !== 'profile') return null;
  const r = op.tool.diameter / 2;
  const { name, id } = ownerOf(op);
  const ownerKey = id ?? name;
  const cuts: PathsD = [];
  // The tabs' own material: left out when judging the stock beyond them (it would widen a thin strip).
  const bridges: PathsD = [];
  const throughOutlines: CompiledOutline[] = [];
  const throughHoles: CompiledHole[] = [];
  let hasThroughOutline = false;
  let hasAnyThroughPt = false;
  const first = op.passes[0]?.pts[0];
  const firstPt = first ? { x: first[0], y: first[1] } : undefined;
  for (const pass of op.passes) {
    if (!pass.pts.some(q => through(q[2]))) continue;
    hasAnyThroughPt = true;
    // The separate complete contour lap already includes every through-cut made by its entry ramp.
    if (pass.entry === 'ramp') continue;
    // The cut-through stretches, at the bit's width; the raised ones in between are tabs.
    const lines: PathsD = [];
    const tabs: Tab[] = [];
    let height = -Infinity;
    for (let i = 1; i < pass.pts.length; i++) {
      const z = pass.pts[i]![2];
      if (z > height) height = z;
    }
    const plateauMin = height > 0.1 ? height - 0.1 : 1e-3;
    const tabLines: PathsD = [];
    let run: P2[] = [];
    let bridgeRun: P2[] = [];
    let tab: P2[] = [];
    const flushRun = () => {
      if (run.length > 1) lines.push(run);
      run = [];
    };
    const flushBridge = () => {
      if (bridgeRun.length > 1) tabLines.push(bridgeRun);
      bridgeRun = [];
    };
    const flushTab = () => {
      if (tab.length > 1) {
        const mid = tab[Math.floor(tab.length / 2)]!;
        const p = tab[0]!,
          q = tab[tab.length - 1]!;
        tabs.push({
          at: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 },
          dir: { x: q.x - p.x || mid.x - p.x, y: q.y - p.y || mid.y - p.y },
          height,
        });
      }
      tab = [];
    };
    const pushSeg = (buf: P2[], p: readonly number[], q: readonly number[]) => {
      if (!buf.length) buf.push({ x: p[0]!, y: p[1]! });
      buf.push({ x: q[0]!, y: q[1]! });
    };
    for (let i = 1; i < pass.pts.length; i++) {
      const a = pass.pts[i - 1]!,
        b = pass.pts[i]!;
      const subSegs: [readonly [number, number, number], readonly [number, number, number]][] =
        a[2] > 1e-3 !== b[2] > 1e-3
          ? (() => {
              const t = (1e-3 - a[2]) / (b[2] - a[2]);
              const mid = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), 1e-3] as const;
              return [
                [a, mid],
                [mid, b],
              ];
            })()
          : [[a, b]];
      for (const [p, q] of subSegs) {
        const nonZeroXY = Math.hypot(q[0] - p[0], q[1] - p[1]) > 1e-9;
        if (through(p[2]) && through(q[2])) {
          flushTab();
          flushBridge();
          if (nonZeroXY) pushSeg(run, p, q);
        } else {
          flushRun();
          if (nonZeroXY) pushSeg(bridgeRun, p, q);
          if (Math.min(p[2], q[2]) >= plateauMin) {
            if (nonZeroXY) pushSeg(tab, p, q);
          } else {
            flushTab();
          }
        }
      }
    }
    flushRun();
    flushTab();
    flushBridge();
    if (lines.length) cuts.push(...inflatePathsD(lines, r, JoinType.Round, EndType.Round, 2, PRECISION));
    if (tabLines.length) bridges.push(...inflatePathsD(tabLines, r, JoinType.Round, EndType.Butt, 2, PRECISION));
    if (op.feature === 'outline') {
      hasThroughOutline = true;
      const loop = pass.pts.map(q => ({ x: q[0], y: q[1] }));
      throughOutlines.push({ part: name, id, ownerKey, rawInterior: offset(union([loop]), -r), tabs, r });
    } else if (op.feature === 'hole') {
      const loop = pass.pts.map(q => ({ x: q[0], y: q[1] }));
      const holeRegion = offset(union([loop]), r);
      throughHoles.push({ ownerKey, holeRegion, positiveLoops: holeRegion.filter(hl => areaD(hl) > 0) });
    }
  }
  let skinPart: CompiledSkinPart | undefined;
  if (op.feature === 'outline' && !hasThroughOutline) {
    // Track skin/partial outlines too so an enclosing hole slug carrying a skin-cut child is treated as occupied
    // and flagged loose if the hole slug detaches from held stock.
    const loopPts = op.finishAtRelease?.loop ?? (op.passes.filter(p => p.entry !== 'ramp').at(-1) ?? op.passes.at(-1))?.pts;
    if (loopPts?.length) {
      const loop = loopPts.map(q => ({ x: q[0], y: q[1] }));
      const interior = offset(union([loop]), -r);
      if (interior.length) skinPart = { part: name, id, ownerKey, interior, box: pathBounds(interior), posSeeds: positiveSeeds(interior) };
    }
  }
  return { feature: op.feature, hasAnyThroughPt, firstPt, cuts, bridges, throughOutlines, throughHoles, skinPart };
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

type SturdyPiece = {
  piece: PathsD;
  box: Box;
  holeBoxes: Box[];
  loopBoxes: LoopBox[];
  area: number;
  on: P2[];
  centre: P2;
  fixed: boolean;
  atEdge: boolean;
};

type HoleEntry = { loop: PathsD[number]; box: Box; owner: string };

function makeSturdyPiece(piece: PathsD, board: HoldBoard, edge: PathsD, points: P2[] | undefined): SturdyPiece {
  const area = polyArea(piece);
  const loopBoxes = piece.map(loop => ({ loop, box: loopBounds(loop) }));
  const box = loopBoxes[0]?.box ?? pathBounds(piece);
  const holeBoxes = loopBoxes.slice(1).map(lb => lb.box);
  const on = points ? points.filter(p => boxContains(box, p) && insideLoopBoxes(p, loopBoxes)) : [];
  const centre = centroid(piece);
  const fixed = on.length >= 2 && heldByPoints(on, centre, piece.flat());
  const atEdge =
    (box.x0 < 0.5 || box.y0 < 0.5 || box.x1 > board.w - 0.5 || box.y1 > board.h - 0.5) && polyArea(intersect(piece, edge)) > 1e-6;
  return { piece, box, holeBoxes, loopBoxes, area, on, centre, fixed, atEdge };
}

function buildSturdyPieces(waste: PathsD, board: HoldBoard, edge: PathsD, minWeb: number, points: P2[] | undefined): SturdyPiece[] {
  // Strips narrower than minWeb hold nothing: drop them, keep the rest's shape.
  // Simplify only the temporary fastOffset input so the waste accumulator itself stays exact.
  const sturdy = fastOffset(fastOffset(simplifyPathsD(waste, 0.002, true), -minWeb / 2), minWeb / 2);
  return pieces(sturdy).map(piece => makeSturdyPiece(piece, board, edge, points));
}

function unionBox(a: Box | null, b: Box): Box {
  return a ? { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) } : b;
}

/**
 * Update `sturdy = Open(waste, minWeb/2)` incrementally inside the local window around `dirtyBox`.
 * Morphological opening by radius `r = minWeb / 2` has exact support radius `minWeb`: outside `winInner`
 * (`dirtyBox` padded by `minWeb + 0.5`), `sturdy` is unchanged; inside `winInner`, `waste` clipped to `winOuter`
 * (`dirtyBox` padded by `2 * minWeb + 1.5`) produces the identical opening.
 */
function updateSturdyPieces(
  prevSturdy: SturdyPiece[],
  waste: readonly LoopBox[],
  dirtyBox: Box,
  board: HoldBoard,
  edge: PathsD,
  minWeb: number,
  points: P2[] | undefined
): SturdyPiece[] {
  const winInner = expandClamped(dirtyBox, minWeb + 0.5, board);
  const winOuter = expandClamped(dirtyBox, 2 * minWeb + 1.5, board);
  const wasteNearWin: PathsD = [];
  for (const w of waste) if (boxesOverlap(w.box, winOuter, 1e-3)) wasteNearWin.push(w.loop);
  const localWaste = wasteNearWin.length ? intersect(wasteNearWin, [boxToPath(winOuter)]) : [];
  const localSturdy = localWaste.length ? fastOffset(fastOffset(simplifyPathsD(localWaste, 0.002, true), -minWeb / 2), minWeb / 2) : [];
  const winInnerPoly = [boxToPath(winInner)];
  const localSturdyInWin = localSturdy.length ? intersect(localSturdy, winInnerPoly) : [];

  const untouched: SturdyPiece[] = [];
  const touchedClips: PathsD = [];
  const disjointHoles: LoopBox[] = [];
  for (const sp of prevSturdy) {
    if (!boxesOverlap(sp.box, winInner, 1e-3)) {
      untouched.push(sp);
      continue;
    }
    touchedClips.push(sp.piece[0]!);
    for (let k = 1; k < sp.piece.length; k++) {
      const h = sp.piece[k]!;
      const hb = sp.holeBoxes[k - 1]!;
      if (boxesOverlap(hb, winInner, 1e-3)) touchedClips.push(h);
      else disjointHoles.push({ loop: h, box: hb });
    }
  }
  if (!touchedClips.length && !localSturdyInWin.length) return untouched;
  const outsideWin = touchedClips.length ? difference(touchedClips, winInnerPoly) : [];
  const merged = union(outsideWin, localSturdyInWin);
  const outers: LoopBox[] = [];
  const localHoles: PathsD[number][] = [];
  for (const l of merged) {
    const a = areaD(l);
    if (a > 0) outers.push({ loop: l, box: loopBounds(l) });
    else if (a < 0) localHoles.push(l);
  }
  const mergedPieces = outers.map(o => [o.loop]);
  for (const h of localHoles) {
    const p = h[0];
    if (!p) continue;
    const idx = outers.findIndex(o => boxContains(o.box, p) && pointInPolygonD(p, o.loop) !== PointInPolygonResult.IsOutside);
    if (idx >= 0) mergedPieces[idx]!.push(h);
  }
  for (const dh of disjointHoles) {
    const p = dh.loop[0];
    if (!p) continue;
    const idx = outers.findIndex(o => boxContains(o.box, p) && pointInPolygonD(p, o.loop) !== PointInPolygonResult.IsOutside);
    if (idx >= 0) mergedPieces[idx]!.push(dh.loop);
  }
  return [...untouched, ...mergedPieces.map(piece => makeSturdyPiece(piece, board, edge, points))];
}

function evaluateStock(
  sturdyPieces: SturdyPiece[],
  holeEntries: HoleEntry[],
  allOutlines: readonly { ownerKey: string; posSeeds: P2[]; box: Box }[],
  opts: HoldOptions
) {
  const occupiedHoleEntries = holeEntries.length
    ? holeEntries.filter(({ loop, box, owner }) =>
        allOutlines.some(
          p =>
            p.ownerKey !== owner &&
            boxesOverlap(p.box, box) &&
            p.posSeeds.some(pt => boxContains(box, pt) && pointInPolygonD(pt, loop) === PointInPolygonResult.IsInside)
        )
      )
    : [];
  const boxes: (Box & { loopBoxes: LoopBox[] })[] = [];
  const stock = sturdyPieces.map(({ piece, box, loopBoxes, area, on, centre, fixed, atEdge }) => {
    const inHole = holeEntries.length > 0 && insideLoopBoxes(centre, holeEntries);
    const hasPartInside =
      inHole &&
      occupiedHoleEntries.some(h => boxContains(h.box, centre) && pointInPolygonD(centre, h.loop) === PointInPolygonResult.IsInside);
    const screwedHoleSlug = inHole && on.length >= 1 && !hasPartInside;
    const anchors = !!opts.taped || fixed || atEdge;
    if (anchors) boxes.push({ loopBoxes, ...box });
    return {
      piece,
      area,
      centre,
      holds: on.length,
      // Can't turn or lift (single screw holds an empty hole middle, see holeMiddles.test.ts).
      held: !!opts.taped || (opts.points ? fixed || screwedHoleSlug : atEdge),
      // Takes tabs.
      anchors,
    };
  });
  // Many spots are asked about (every tab candidate): a bounding box per piece rules most of them out cheaply.
  const held = (p: P2) => boxes.some(b => boxContains(b, p) && insideLoopBoxes(p, b.loopBoxes));
  return { held, stock };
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

/** Area-weighted centre of a region (outer loops and holes). */
function centroid(region: PathsD): P2 {
  let a = 0,
    cx = 0,
    cy = 0;
  for (const loop of region)
    for (let i = 0; i < loop.length; i++) {
      const p = loop[i]!,
        q = loop[(i + 1) % loop.length]!;
      const c = p.x * q.y - q.x * p.y;
      a += c;
      cx += (p.x + q.x) * c;
      cy += (p.y + q.y) * c;
    }
  return Math.abs(a) < 1e-9 ? (region[0]?.[0] ?? { x: 0, y: 0 }) : { x: cx / (3 * a), y: cy / (3 * a) };
}

/** Something that comes loose during the job, at the step where it happens. */
export interface HoldEvent {
  /** Index of the operation after which it happens. */
  step: number;
  /**
   * `board`: the whole board, before the first cut, has too few holds. `pivot`: a piece of stock with too few holds (it
   * can turn or lift). `loose`: a part cut through with nothing holding it (no tabs into held stock). `pocket`: a pocket
   * of either side cuts away the tabs or the skin that hold a part (`cut`).
   */
  kind: 'board' | 'pivot' | 'loose' | 'pocket';
  /** `pocket`: what it cuts away. */
  cut?: 'tabs' | 'skin';
  /** The part's name, or "stock". */
  what: string;
  /** The board part's id, for a part. */
  id?: string;
  /** Where to point at, board coordinates. */
  at: P2;
  /** Hold points on that piece of stock. */
  holds?: number;
}

/**
 * Does it stay put all through the job? After each outline cut through, in program order: the stock left is split
 * into pieces, each held by enough hold points (or the edge / tape), and each part cut through so far needs tabs into
 * held stock. Each problem is reported once, at the step it first happens. Pieces smaller than `minArea` mm² (offcuts
 * that may fall free) are left out.
 */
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

/** With less left than this, mm, or half of what it should be, a tab or a skin is gone. */
const kThinnest = 0.5;
const gone = (left: number, whole: number) => left < Math.min(kThinnest, whole / 2);

/**
 * Parts whose tabs or bottom skin a pocket cuts away. Mostly side B's, which the board's program doesn't contain, so
 * reported at its end. Tabs: too few left to hold the part. Skin: what's left along the outline no longer surrounds the
 * part's centre (like holds around a piece of stock: left on two opposite edges, it can't pivot).
 */
function pocketEvents(
  cam: PartCam,
  parts: readonly { part: string; id?: string; tabs: Tab[]; r: number; interior: PathsD }[],
  opts: HoldOptions & { layer: BottomLayer },
  minTabs: number
): HoldEvent[] {
  const step = cam.operations.length - 1;
  const events: HoldEvent[] = [];
  for (const { part, id, tabs, r, interior } of parts) {
    const left = tabs.filter(tab => {
      const l = tabLeft(opts.layer, tab, r);
      return !gone(Math.min(l.to, tab.height) - l.from, tab.height);
    }).length;
    if (tabs.length && left < Math.min(minTabs, tabs.length))
      events.push({ step, kind: 'pocket', cut: 'tabs', what: part, ...(id && { id }), at: boxMiddle(interior) });
  }
  for (const op of cam.operations) {
    if (op.feature !== 'outline') continue;
    const final = op.passes.at(-1);
    const skin = final && minOf(final.pts.map(q => q[2]));
    if (!final || skin === undefined || through(skin)) continue;
    const loop = final.pts.map(q => ({ x: q[0], y: q[1] }));
    const kept = alongLoop(loop, 3).filter(p => {
      const l = opts.layer(p);
      return !gone(Math.min(l.to, skin) - l.from, skin);
    });
    if (!heldByPoints(kept, centroid([loop]), loop))
      events.push({ step, kind: 'pocket', cut: 'skin', what: ownerOf(op).name, at: boxMiddle([loop]) });
  }
  return events;
}

/** Points along a path, about `step` apart. */
function alongLoop(loop: P2[], step: number): P2[] {
  const out: P2[] = [];
  for (let i = 1; i < loop.length; i++) {
    const a = loop[i - 1]!,
      b = loop[i]!;
    const n = Math.max(1, Math.round(Math.hypot(b.x - a.x, b.y - a.y) / step));
    for (let k = 0; k < n; k++) out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
  }
  return out;
}
