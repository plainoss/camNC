import { areaD, EndType, inflatePathsD, JoinType, pointInPolygonD, PointInPolygonResult, type PathsD } from 'clipper2-ts';
import { offset, PRECISION, union } from './geom';
import type { PartCam } from './toolpaths';
import { ownerOf } from './toolpathTypes';

export type P2 = { x: number; y: number };
export type Box = { x0: number; y0: number; x1: number; y1: number };
export type LoopBox = { loop: PathsD[number]; box: Box };
export type Tab = { at: P2; dir: P2; height: number };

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

export type CompiledOutline = {
  part: string;
  id?: string;
  ownerKey: string;
  rawInterior: PathsD;
  tabs: Tab[];
  r: number;
};

export type CompiledHole = {
  ownerKey: string;
  holeRegion: PathsD;
  positiveLoops: PathsD;
};

export type CompiledSkinPart = {
  part: string;
  id?: string;
  ownerKey: string;
  interior: PathsD;
  box: Box;
  posSeeds: P2[];
};

export type CompiledHoldOp = {
  feature: PartCam['operations'][number]['feature'];
  hasAnyThroughPt: boolean;
  firstPt?: P2;
  cuts: PathsD;
  bridges: PathsD;
  throughOutlines: CompiledOutline[];
  throughHoles: CompiledHole[];
  skinPart?: CompiledSkinPart;
};

const kHoldArcTol = 0.005;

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

export const through = (z: number) => z <= 1e-3;

/** Inside a region given as loops (outer loops + holes), by crossing parity. */
export function inside(p: P2, region: PathsD) {
  let n = 0;
  for (const loop of region) if (pointInPolygonD(p, loop) === PointInPolygonResult.IsInside) n++;
  return n % 2 === 1;
}

export function loopBounds(loop: readonly P2[]): Box {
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

export function boxContains(b: Box, p: P2): boolean {
  return p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1;
}

export function boxMidpoint(b: Box): P2 {
  return Number.isFinite(b.x0) ? { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 } : { x: 0, y: 0 };
}

export function pathBounds(region: PathsD): Box {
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

export function boxMiddle(region: PathsD): P2 {
  return boxMidpoint(pathBounds(region));
}

export function positiveSeeds(region: PathsD): P2[] {
  const seeds: P2[] = [];
  for (const l of region) if (l[0] && areaD(l) > 0) seeds.push(l[0]);
  return seeds;
}

export function boxesOverlap(a: Box, b: Box, margin = 0): boolean {
  return a.x0 <= b.x1 + margin && a.x1 >= b.x0 - margin && a.y0 <= b.y1 + margin && a.y1 >= b.y0 - margin;
}

export function boxToPath(b: Box): PathsD[number] {
  return [
    { x: b.x0, y: b.y0 },
    { x: b.x1, y: b.y0 },
    { x: b.x1, y: b.y1 },
    { x: b.x0, y: b.y1 },
  ];
}

export function expandClamped(b: Box, pad: number, board: HoldBoard): Box {
  return {
    x0: Math.max(0, b.x0 - pad),
    y0: Math.max(0, b.y0 - pad),
    x1: Math.min(board.w, b.x1 + pad),
    y1: Math.min(board.h, b.y1 + pad),
  };
}

export function insideLoopBoxes(p: P2, loopBoxes: readonly LoopBox[]) {
  let n = 0;
  for (const { loop, box } of loopBoxes) {
    if (!boxContains(box, p)) continue;
    if (pointInPolygonD(p, loop) === PointInPolygonResult.IsInside) n++;
  }
  return n % 2 === 1;
}

/** Just past the cut beside a spot on the bit's path, on the side away from the part: what a tab there holds on to. */
export function beyond(at: P2, dir: P2, r: number, interior: PathsD): P2 {
  const l = Math.hypot(dir.x, dir.y) || 1;
  let n = { x: -dir.y / l, y: dir.x / l };
  if (inside({ x: at.x + n.x * (r + 0.1), y: at.y + n.y * (r + 0.1) }, interior)) n = { x: -n.x, y: -n.y };
  return { x: at.x + n.x * (r + 0.6), y: at.y + n.y * (r + 0.6) };
}

/**
 * Compile one profile operation's through cuts, tab bridges, outline/hole interiors, and non-through skin outline
 * once per operation without mutating compiled geometry arrays.
 */
export function compileHoldOp(op: PartCam['operations'][number]): CompiledHoldOp | null {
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
    const stepSeg = (p: readonly [number, number, number], q: readonly [number, number, number]) => {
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
    };
    for (let i = 1; i < pass.pts.length; i++) {
      const a = pass.pts[i - 1]!,
        b = pass.pts[i]!;
      if (a[2] > 1e-3 !== b[2] > 1e-3) {
        const t = (1e-3 - a[2]) / (b[2] - a[2]);
        const mid: readonly [number, number, number] = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1]), 1e-3];
        stepSeg(a, mid);
        stepSeg(mid, b);
      } else {
        stepSeg(a, b);
      }
    }
    flushRun();
    flushTab();
    flushBridge();
    if (lines.length) cuts.push(...inflatePathsD(lines, r, JoinType.Round, EndType.Round, 2, PRECISION, kHoldArcTol));
    if (tabLines.length) bridges.push(...inflatePathsD(tabLines, r, JoinType.Round, EndType.Butt, 2, PRECISION, kHoldArcTol));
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
