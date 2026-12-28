import { areaD, pointInPolygonD, PointInPolygonResult, simplifyPathsD, type PathsD } from 'clipper2-ts';
import { difference, fastOffset, intersect, minOf, polyArea, union } from './geom';
import {
  boxContains,
  boxMiddle,
  boxesOverlap,
  boxToPath,
  expandClamped,
  insideLoopBoxes,
  layerAcross,
  loopBounds,
  pathBounds,
  through,
  type BottomLayer,
  type Box,
  type HoldBoard,
  type HoldOptions,
  type LoopBox,
  type P2,
  type Tab,
} from './holdCompile';
import { heldByPoints } from './holdPoints';
import type { PartCam } from './toolpaths';
import { ownerOf } from './toolpathTypes';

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

export type SturdyPiece = {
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

export type HoleEntry = { loop: PathsD[number]; box: Box; owner: string };

/** Split a region into its pieces: each outer loop with the holes inside it. */
export function pieces(region: PathsD): PathsD[] {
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

export function makeSturdyPiece(piece: PathsD, board: HoldBoard, edge: PathsD, points: P2[] | undefined): SturdyPiece {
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

export function buildSturdyPieces(waste: PathsD, board: HoldBoard, edge: PathsD, minWeb: number, points: P2[] | undefined): SturdyPiece[] {
  // Strips narrower than minWeb hold nothing: drop them, keep the rest's shape.
  // Simplify only the temporary fastOffset input so the waste accumulator itself stays exact.
  const sturdy = fastOffset(fastOffset(simplifyPathsD(waste, 0.002, true), -minWeb / 2), minWeb / 2);
  return pieces(sturdy).map(piece => makeSturdyPiece(piece, board, edge, points));
}

/**
 * Update `sturdy = Open(waste, minWeb/2)` incrementally inside the local window around `dirtyBox`.
 * Morphological opening by radius `r = minWeb / 2` has exact support radius `minWeb`: outside `winInner`
 * (`dirtyBox` padded by `minWeb + 0.5`), `sturdy` is unchanged; inside `winInner`, `waste` clipped to `winOuter`
 * (`dirtyBox` padded by `2 * minWeb + 1.5`) produces the identical opening.
 */
export function updateSturdyPieces(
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

export function evaluateStock(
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

/** Area-weighted centre of a region (outer loops and holes). */
export function centroid(region: PathsD): P2 {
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

/** Points along a path, about `step` apart. */
export function alongLoop(loop: P2[], step: number): P2[] {
  const out: P2[] = [];
  for (let i = 1; i < loop.length; i++) {
    const a = loop[i - 1]!,
      b = loop[i]!;
    const n = Math.max(1, Math.round(Math.hypot(b.x - a.x, b.y - a.y) / step));
    for (let k = 0; k < n; k++) out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
  }
  return out;
}

/** What the pockets leave under a tab of the program. Its `dir` runs its whole length: the tab and the bit's width. */
export function tabLeft(layer: BottomLayer | undefined, tab: Tab, r: number) {
  return layer ? layerAcross(layer, tab.at, tab.dir, r, Math.max(1, Math.hypot(tab.dir.x, tab.dir.y) - 2 * r)) : { from: 0, to: Infinity };
}

/** With less left than this, mm, or half of what it should be, a tab or a skin is gone. */
const kThinnest = 0.5;
const gone = (left: number, whole: number) => left < Math.min(kThinnest, whole / 2);

/**
 * Parts whose tabs or bottom skin a pocket cuts away. Mostly side B's, which the board's program doesn't contain, so
 * reported at its end. Tabs: too few left to hold the part. Skin: what's left along the outline no longer surrounds the
 * part's centre (like holds around a piece of stock: left on two opposite edges, it can't pivot).
 */
export function pocketEvents(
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
