import { EndType, inflatePathsD, JoinType, pointInPolygonD, PointInPolygonResult, type PathsD } from 'clipper2-ts';
import { difference, fastOffset, maxOf, minOf, offset, polyArea, PRECISION, union } from './geom';
import { heldByPoints } from './holdPoints';
import type { PartCam } from './toolpaths';
import { ownerOf } from './toolpathTypes';

type P2 = { x: number; y: number };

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

/** Split a region into its pieces: each outer loop with the holes inside it. */
function pieces(region: PathsD): PathsD[] {
  const outers = region.filter(l => polyArea([l]) > 0);
  const holes = region.filter(l => polyArea([l]) < 0);
  const out = outers.map(o => [o]);
  for (const h of holes) out.find(c => pointInPolygonD(h[0]!, c[0]!) !== PointInPolygonResult.IsOutside)?.push(h);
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

/**
 * The board after every through cut: each part's interior and tabs, the stock's pieces, and `held(p)`: whether p lies in
 * stock that takes tabs: at least `minWeb` wide all the way to the board's edge, or held by enough hold points.
 */
export function holdState(cam: PartCam, board: HoldBoard, opts: HoldOptions = {}) {
  const minWeb = opts.minWeb ?? 3;
  const cuts: PathsD = [];
  // The tabs' own material: left out when judging the stock beyond them (it would widen a thin strip).
  const bridges: PathsD = [];
  const parts: { part: string; id?: string; interior: PathsD; tabs: Tab[]; r: number }[] = [];
  const skinParts: { part: string; id?: string; interior: PathsD }[] = [];
  const holeLoopsByOwner = new Map<string, PathsD>();
  const holeEntries: { loop: PathsD[number]; owner: string }[] = [];
  for (const op of cam.operations) {
    if (op.kind !== 'profile') continue;
    const r = op.tool.diameter / 2;
    let hasThroughOutline = false;
    for (const pass of op.passes) {
      // The separate complete contour lap already includes every through-cut made by its entry ramp.
      if (pass.entry === 'ramp') continue;
      if (!pass.pts.some(q => through(q[2]))) continue;
      // The cut-through stretches, at the bit's width; the raised ones in between are tabs.
      const lines: PathsD = [];
      const tabs: Tab[] = [];
      const height = maxOf(pass.pts.slice(1).map(q => q[2]));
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
      cuts.push(...inflatePathsD(lines, r, JoinType.Round, EndType.Round, 2, PRECISION));
      bridges.push(...inflatePathsD(tabLines, r, JoinType.Round, EndType.Butt, 2, PRECISION));
      if (op.feature === 'outline') {
        hasThroughOutline = true;
        const loop = pass.pts.map(q => ({ x: q[0], y: q[1] }));
        const { name, id } = ownerOf(op);
        parts.push({ part: name, id, interior: offset(union([loop]), -r), tabs, r });
      } else if (op.feature === 'hole') {
        const loop = pass.pts.map(q => ({ x: q[0], y: q[1] }));
        const { name, id } = ownerOf(op);
        const key = id ?? name;
        const holeRegion = offset(union([loop]), r);
        holeLoopsByOwner.set(key, [...(holeLoopsByOwner.get(key) ?? []), ...holeRegion]);
        for (const hl of holeRegion) if (polyArea([hl]) > 0) holeEntries.push({ loop: hl, owner: key });
      }
    }
    if (op.feature === 'outline' && !hasThroughOutline) {
      // Track skin/partial outlines too so an enclosing hole slug carrying a skin-cut child is treated as occupied
      // and flagged loose if the hole slug detaches from held stock.
      const loopPts = op.finishAtRelease?.loop ?? (op.passes.filter(p => p.entry !== 'ramp').at(-1) ?? op.passes.at(-1))?.pts;
      if (loopPts?.length) {
        const loop = loopPts.map(q => ({ x: q[0], y: q[1] }));
        const { name, id } = ownerOf(op);
        const interior = offset(union([loop]), -r);
        if (interior.length) skinParts.push({ part: name, id, interior });
      }
    }
  }
  for (const p of parts) {
    const holes = holeLoopsByOwner.get(p.id ?? p.part);
    if (holes?.length) p.interior = difference(p.interior, holes);
  }
  const rect = [
    [
      { x: 0, y: 0 },
      { x: board.w, y: 0 },
      { x: board.w, y: board.h },
      { x: 0, y: board.h },
    ],
  ];
  const waste = difference(rect, union(cuts, [...parts.flatMap(p => p.interior), ...bridges]));
  // Strips narrower than minWeb hold nothing: drop them, keep the rest's shape.
  const sturdy = fastOffset(fastOffset(waste, -minWeb / 2), minWeb / 2);
  const edge = difference(rect, offset(rect, -0.5));
  const allHoleLoops = holeEntries.map(h => h.loop);
  const allOutlines = [...parts, ...skinParts];
  const occupiedHoleLoops = holeEntries
    .filter(({ loop, owner }) =>
      allOutlines.some(p => (p.id ?? p.part) !== owner && p.interior.some(l => l[0] && polyArea([l]) > 0 && inside(l[0], [loop])))
    )
    .map(h => h.loop);
  const stock = pieces(sturdy).map(piece => {
    const area = polyArea(piece);
    const on = (opts.points ?? []).filter(p => inside(p, piece));
    const fixed = heldByPoints(on, centroid(piece), piece.flat());
    const atEdge = polyArea(union(difference(piece, difference(piece, edge)), [])) > 1e-6;
    const centre = centroid(piece);
    const inHole = allHoleLoops.length > 0 && inside(centre, allHoleLoops);
    const hasPartInside = inHole && occupiedHoleLoops.some(hl => inside(centre, [hl]));
    const screwedHoleSlug = inHole && on.length >= 1 && !hasPartInside;
    return {
      piece,
      area,
      centre,
      holds: on.length,
      // Can't turn or lift (single screw holds an empty hole middle, see holeMiddles.test.ts).
      held: !!opts.taped || (opts.points ? fixed || screwedHoleSlug : atEdge),
      // Takes tabs.
      anchors: !!opts.taped || fixed || atEdge,
    };
  });
  const anchored = stock.filter(s => s.anchors).map(s => s.piece);
  // Many spots are asked about (every tab candidate): a bounding box per piece rules most of them out cheaply.
  const boxes = anchored.map(piece => {
    const pts = piece.flat();
    return {
      piece,
      x0: minOf(pts.map(q => q.x)),
      y0: minOf(pts.map(q => q.y)),
      x1: maxOf(pts.map(q => q.x)),
      y1: maxOf(pts.map(q => q.y)),
    };
  });
  const held = (p: P2) => boxes.some(b => p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1 && inside(p, b.piece));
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
export function holdTimeline(cam: PartCam, board: HoldBoard, opts: HoldOptions & { minArea?: number } = {}): HoldEvent[] {
  const minTabs = opts.minTabs ?? 2;
  const minArea = opts.minArea ?? 2500;
  const events: HoldEvent[] = [];
  const seenStock: { x: number; y: number }[] = [];
  const seenPieces: PathsD[] = [];
  const seenParts = new Set<string>();
  const seenHoleRegions: PathsD = [];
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
  cam.operations.forEach((op, i) => {
    if (op.kind !== 'profile' || (op.feature !== 'outline' && op.feature !== 'hole')) return;
    const isThrough = op.passes.some(p => p.pts.some(q => through(q[2])));
    if (!isThrough) {
      // Only re-check non-through outlines if an already-cut through-hole encloses them (out-of-order manual cam).
      const pt = op.passes[0]?.pts[0];
      if (op.feature !== 'outline' || !seenHoleRegions.length || !pt || !inside({ x: pt[0], y: pt[1] }, seenHoleRegions)) return;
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
      // The same piece at a later step (cut down a little more) is not news.
      // A piece of stock that is already reported, or a piece of it (later cuts only split it), is not news.
      if (seenStock.some(c => Math.hypot(c.x - s.centre.x, c.y - s.centre.y) < 20) || seenPieces.some(r => inside(s.centre, r))) continue;
      seenStock.push(s.centre);
      seenPieces.push(s.piece);
      events.push({ step: i, kind: 'pivot', what: 'stock', at: s.centre, holds: s.holds });
    }
    for (const p of parts) {
      // By id: two parts of the same name are two parts.
      if (seenParts.has(p.id ?? p.part)) continue;
      const anchored = p.tabs.filter(({ at, dir }) => held(beyond(at, dir, p.r, p.interior))).length;
      if (p.tabs.length && anchored >= Math.min(minTabs, p.tabs.length)) continue;
      seenParts.add(p.id ?? p.part);
      const pts = p.interior.flat();
      const at = pts.length
        ? {
            x: (minOf(pts.map(q => q.x)) + maxOf(pts.map(q => q.x))) / 2,
            y: (minOf(pts.map(q => q.y)) + maxOf(pts.map(q => q.y))) / 2,
          }
        : { x: 0, y: 0 };
      events.push({ step: i, kind: 'loose', what: p.part, ...(p.id && { id: p.id }), at });
    }
    for (const sp of skinParts) {
      if (seenParts.has(sp.id ?? sp.part)) continue;
      if (sp.interior.some(l => l.some(pt => held(pt)))) continue;
      seenParts.add(sp.id ?? sp.part);
      const pts = sp.interior.flat();
      const at = pts.length
        ? {
            x: (minOf(pts.map(q => q.x)) + maxOf(pts.map(q => q.x))) / 2,
            y: (minOf(pts.map(q => q.y)) + maxOf(pts.map(q => q.y))) / 2,
          }
        : { x: 0, y: 0 };
      events.push({ step: i, kind: 'loose', what: sp.part, ...(sp.id && { id: sp.id }), at });
    }
  });
  if (opts.layer) events.push(...pocketEvents(cam, board, { ...opts, layer: opts.layer }, minTabs));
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
function pocketEvents(cam: PartCam, board: HoldBoard, opts: HoldOptions & { layer: BottomLayer }, minTabs: number): HoldEvent[] {
  const step = cam.operations.length - 1;
  const middle = (pts: P2[]) => ({
    x: (minOf(pts.map(q => q.x)) + maxOf(pts.map(q => q.x))) / 2,
    y: (minOf(pts.map(q => q.y)) + maxOf(pts.map(q => q.y))) / 2,
  });
  const events: HoldEvent[] = [];
  for (const { part, id, tabs, r, interior } of holdState(cam, board, opts).parts) {
    const left = tabs.filter(tab => {
      const l = tabLeft(opts.layer, tab, r);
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
    const kept = alongLoop(loop, 3).filter(p => {
      const l = opts.layer(p);
      return !gone(Math.min(l.to, skin) - l.from, skin);
    });
    if (!heldByPoints(kept, centroid([loop]), loop))
      events.push({ step, kind: 'pocket', cut: 'skin', what: ownerOf(op).name, at: middle(loop) });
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
