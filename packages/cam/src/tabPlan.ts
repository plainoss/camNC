import { holdOptionsOf, partToBoard, type BoardPart, type BoardSpec } from './board';
import type { TurnedOver } from './flip';
import { maxOf, minOf, type Vec3 } from './geom';
import { holdState, layerAcross, tabWhole } from './hold';
import { normalizeAngleDeg, rotatedBox } from './nest';
import { releaseMetadata } from './releaseMetadata';
import { ownerOf } from './toolpathTypes';
import {
  DEFAULT_TABS,
  throughCuts,
  type CamSettings,
  type Operation,
  type PartCam,
  type Pass,
  type TabSettings,
  type Tool,
} from './toolpaths';

import {
  alongLoop,
  candidates,
  centroid,
  convexHull,
  curvedSpots,
  inside,
  kCornerClear,
  nearestOnLoop,
  outward,
  reachable,
  shortFlatCandidates,
  widthBehind,
  type P2,
  type Side,
  type Spot,
} from './tabGeometry';

export { candidates, curvedSpots, nearestOnLoop };

/** How a part on a board is held: tabs placed where they hold, a bottom skin, or (`unheld`) nothing. */
export interface PartHolding {
  /** Board part id. */
  id: string;
  name: string;
  /** `unheld`: no edge where tabs would hold: cut without tabs, and the job is blocked until it's moved or on a skin. */
  how: 'placed' | 'skin' | 'unheld';
  /** Placed tabs, board coordinates. */
  tabs: P2[];
  /** Placed: how many it should have had (Min #, or more on long sides), when fewer fit. */
  wanted?: number;
  /** Placed where the user put them (see `BoardPart.tabsAt`), not picked. */
  moved?: boolean;
}

export const kDefaultSkin = 1;

/**
 * Where each part's tabs go: on straight runs of its outer edges (no notch, curve or corner: room for the tab and the
 * bit, and a saw gets at it) whose far side is stock that holds (wide enough all the way to the board's edge, see the
 * hold check), a few on two opposite sides (`pickTabs`). A round part has no straight run on some side: there, gentle
 * curves count too (`curvedSpots`). A part that can't be held like that is `unheld`.
 */
export function planTabs(
  board: BoardSpec,
  settings: Partial<CamSettings>,
  opts: { minWeb?: number; minTabs?: number } = {}
): Map<string, PartHolding> {
  const tabs: TabSettings = { ...DEFAULT_TABS, ...board.tabs };
  const minTabs = opts.minTabs ?? 2;
  const stockTop = board.stockTop ?? board.thickness;
  // Every outline and hole cut through, no tabs: what stock is left to hold on to. Only the through cuts matter, so
  // this is far cheaper than the board's program.
  const cuts = new Map(
    board.parts.map(part => [
      part.id,
      throughCuts(part.features, { ...settings, stockTop }).map(op => ({
        ...op,
        owner: { name: part.name, id: part.id },
        passes: op.passes.map(p => ({ ...p, pts: p.pts.map(q => partToBoard(part, q)) })),
      })),
    ])
  );
  const options = { ...holdOptionsOf(board, settings), ...opts };
  const { held } = holdState({ stockTop, operations: [...cuts.values()].flat(), warnings: [] }, board, options);
  const { layer } = options;
  const out = new Map<string, PartHolding>();
  for (const part of board.parts) {
    const outline = cuts.get(part.id)!.find(o => o.feature === 'outline');
    const final = outline?.passes.at(-1);
    if (!outline || !final || !final.pts.length) {
      out.set(part.id, { id: part.id, name: part.name, how: 'unheld', tabs: [] });
      continue;
    }
    const r = outline.tool.diameter / 2;
    const loop = final.pts.map(q => ({ x: q[0], y: q[1] }));
    const holeLoops: { loop: P2[]; r: number }[] = [];
    for (const holeOp of cuts.get(part.id)!) {
      if (holeOp.feature !== 'hole') continue;
      const holeFinal = holeOp.passes.at(-1);
      if (!holeFinal?.pts.length) continue;
      const roles = holeFinal.roles;
      const pts = (
        roles
          ? holeFinal.pts.filter((_, i) => {
              const role = roles[i];
              return role !== 'plunge' && role !== 'lead-in' && role !== 'lead-out' && role !== 'link';
            })
          : holeFinal.pts
      ).map(q => ({ x: q[0], y: q[1] }));
      if (pts.length < 2) continue;
      if (Math.hypot(pts[0]!.x - pts.at(-1)!.x, pts[0]!.y - pts.at(-1)!.y) > 1e-6) pts.push(pts[0]!);
      holeLoops.push({ loop: pts, r: holeOp.tool.diameter / 2 });
    }
    // The bit's path goes round the part: the part is on its left if it runs counterclockwise.
    const ccw = loop.reduce((s, p, i) => (i ? s + loop[i - 1]!.x * p.y - p.x * loop[i - 1]!.y : s), 0) > 0;
    // Not where the pass starts and ends: a tab across that seam would be cut in two.
    const room = tabs.width + outline.tool.diameter;
    const seam = loop[0]!;
    // Where the user put them: on the bit's path, nearest to each. The hold check then says whether they hold.
    if (part.tabsAt?.length) {
      const tabsOn = part.tabsAt.map(q => {
        const [x, y] = partToBoard(part, [q.x, q.y, 0]);
        const at = nearestOnLoop(loop, { x, y });
        // Off the seam, where the pass starts and ends: a tab across it would be cut in two.
        if (Math.hypot(at.x - seam.x, at.y - seam.y) > room) return at;
        const [fwd, back] = [alongLoop(loop, room), alongLoop([...loop].reverse(), room)];
        return Math.hypot(fwd.x - at.x, fwd.y - at.y) <= Math.hypot(back.x - at.x, back.y - at.y) ? fwd : back;
      });
      out.set(part.id, { id: part.id, name: part.name, how: 'placed', tabs: tabsOn, moved: true });
      continue;
    }
    // Only where a saw, chisel or flush trim bit gets at the tab afterwards (`reachable`): not in notches, slots or the
    // inside of a hook, but a long free edge set back from the part's hull is fine.
    const hull = convexHull(loop);
    // Nor where a pocket of either side eats into the tab: side B's would cut the part free with the bit at depth.
    const usable = (list: { at: P2; dir: P2 }[]) =>
      list
        .filter(c => Math.hypot(c.at.x - seam.x, c.at.y - seam.y) > room)
        .filter(c => !layer || tabWhole(layerAcross(layer, c.at, c.dir, r, tabs.width), tabs.height))
        .map(c => ({ ...c, out: outward(c, r, ccw) }))
        .filter(c => reachable(c, loop, hull));
    const spots = usable(candidates(loop, room, kCornerClear));
    // Not on a thin finger (a hook, a tongue) when the part has sturdier spots: it flexes, and the part pivots about it.
    const thick = new Map(spots.map(c => [c, widthBehind(c, loop, r, holeLoops)]));
    const thickest = Math.max(0, ...thick.values());
    const sturdy = spots.filter(c => thick.get(c)! >= Math.min(kThinFinger, thickest / 2));
    // Asked only of the spots tried (a part has a thousand), once each.
    const holds = new Map<Spot, boolean>();
    const hf = (s: Spot) => holds.get(s) ?? holds.set(s, held(s.out.far)).get(s)!;
    const centre = centroid(loop);
    let { tabs: picked, wanted } = pickTabs(sturdy, hf, loop, tabs.minCount, room, centre);
    if (picked.length < minTabs) ({ tabs: picked, wanted } = pickTabs(spots, hf, loop, tabs.minCount, room, centre));
    // No opposite sides on the straight: curves too, where a side has no straight run that holds.
    if (picked.length < minTabs) {
      const straight = new Set(spots.filter(hf).map(c => c.out.side));
      const round = usable(curvedSpots(loop, room, kCornerClear)).filter(c => !straight.has(c.out.side));
      const roundThick = new Map(round.map(c => [c, widthBehind(c, loop, r, holeLoops)]));
      const thickestOverall = Math.max(thickest, ...roundThick.values());
      const minThickOverall = Math.min(kThinFinger, thickestOverall / 2);
      const sturdyStraight = spots.filter(c => thick.get(c)! >= minThickOverall);
      const sturdyRound = round.filter(c => roundThick.get(c)! >= minThickOverall);
      ({ tabs: picked, wanted } = pickTabs([...sturdyStraight, ...sturdyRound], hf, loop, tabs.minCount, room, centre));
      if (picked.length < minTabs) ({ tabs: picked, wanted } = pickTabs([...spots, ...round], hf, loop, tabs.minCount, room, centre));
    }
    // Fallback when primary corner-clear spots leave the part unheld (e.g. all-edges finger joints or small keys):
    // relax corner clearance and straight-flat length while keeping seam, reachability, pocket, opposite-edge, and
    // physical hold-state invariants intact.
    if (picked.length < minTabs) {
      const onHull = (c: Spot) => {
        const q = nearestOnLoop(hull, c.at);
        return Math.hypot(q.x - c.at.x, q.y - c.at.y) < 0.5;
      };
      const pickPool = (raw: { at: P2; dir: P2 }[]) => {
        const all = usable(raw);
        const allThick = new Map(all.map(c => [c, widthBehind(c, loop, r, holeLoops)]));
        const maxThick = Math.max(0, ...allThick.values());
        const firm = all.filter(c => allThick.get(c)! >= Math.min(kThinFinger, maxThick / 2));
        for (const group of [firm.filter(onHull), firm, all.filter(onHull), all]) {
          if (!group.length) continue;
          const res = pickTabs(group, hf, loop, tabs.minCount, room, centre);
          if (res.tabs.length >= minTabs) return res;
        }
        return undefined;
      };
      const relaxedRound = curvedSpots(loop, room, 0);
      for (const minFlat of [room + 2, room, Math.max(tabs.width, 4)]) {
        const straightRaw = shortFlatCandidates(loop, minFlat, Math.max(minFlat, room));
        const hit = pickPool(straightRaw) ?? pickPool([...straightRaw, ...relaxedRound]);
        if (hit) {
          ({ tabs: picked, wanted } = hit);
          break;
        }
      }
    }
    out.set(
      part.id,
      picked.length >= minTabs
        ? { id: part.id, name: part.name, how: 'placed', tabs: picked, ...(picked.length < wanted && { wanted }) }
        : { id: part.id, name: part.name, how: 'unheld', tabs: [] }
    );
  }
  return out;
}

/** An edge this long gets two tabs, a shorter one one. */
const kTwoTabEdge = 400;
/** Less part than this behind a tab (mm, across it) is a thin finger, if the part is at least twice as wide elsewhere. */
const kThinFinger = 40;

/**
 * A small, balanced set of tabs: on two opposite sides of the part (its long sides if both have spots that hold, else
 * its ends), one per side, two on sides of `kTwoTabEdge` mm or more, at least `minCount` in all; spread evenly along
 * each side, each the spot that holds nearest its place. The ends instead when the part's centre of mass would be
 * outside the tabs on the long sides. A part held on one side only pivots about it on the last pass: no opposite pair,
 * no tabs (it is unheld).
 */
function pickTabs(
  spots: Spot[],
  holds: (s: Spot) => boolean,
  loop: P2[],
  minCount: number,
  minApart: number,
  centre: P2
): { tabs: P2[]; wanted: number } {
  const xs = loop.map(p => p.x),
    ys = loop.map(p => p.y);
  const w = Math.max(...xs) - Math.min(...xs),
    h = Math.max(...ys) - Math.min(...ys);
  const pairs: Pair[] = [
    { sides: ['bottom', 'top'], len: w, along: 'x' },
    { sides: ['left', 'right'], len: h, along: 'y' },
  ];
  pairs.sort((a, b) => b.len - a.len);
  const usable = pairs.filter(p => p.sides.every(s => spots.some(c => c.out.side === s && holds(c))));
  if (!usable.length) return { tabs: [], wanted: minCount };
  // The long sides, unless the part's centre of mass ends up outside its tabs there (it tips about them) and the ends
  // hold it better.
  const tries = usable.map(pair => tabsOnPair(pair, spots, holds, minCount, minApart));
  return tries.find(t => t.balanced && surrounds(t.tabs, centre)) ?? tries.find(t => surrounds(t.tabs, centre)) ?? tries[0]!;
}

type Pair = { sides: [Side, Side]; len: number; along: 'x' | 'y' };

function tabsOnPair(
  pair: Pair,
  spots: Spot[],
  holds: (s: Spot) => boolean,
  minCount: number,
  minApart: number
): { tabs: P2[]; wanted: number; balanced: boolean } {
  const per = pair.len >= kTwoTabEdge ? 2 : 1;
  const total = Math.max(minCount, 2 * per);
  const key = (p: P2) => p[pair.along];
  const out: P2[] = [];
  pair.sides.forEach((side, i) => {
    const mine = spots.filter(c => c.out.side === side);
    const n = i === 0 ? Math.ceil(total / 2) : Math.floor(total / 2);
    const lo = Math.min(...mine.map(c => key(c.at))),
      hi = Math.max(...mine.map(c => key(c.at)));
    for (let k = 0; k < n; k++) {
      // Evenly along the side: the middle for one, the quarter points for two.
      const target = lo + ((k + 0.5) / n) * (hi - lo);
      const best = mine
        .filter(c => out.every(q => Math.hypot(c.at.x - q.x, c.at.y - q.y) >= minApart))
        .sort((a, b) => Math.abs(key(a.at) - target) - Math.abs(key(b.at) - target))
        .find(holds);
      if (best) out.push(best.at);
    }
  });
  const balanced = out.length >= total;
  // Short of the count (short edges, few spots that hold): more wherever there's room, each as far from the others as
  // can be (the other two sides too).
  while (out.length < total) {
    const apart = (c: Spot) => Math.min(...out.map(q => Math.hypot(c.at.x - q.x, c.at.y - q.y)));
    const next = spots
      .map(c => ({ c, d: apart(c) }))
      .filter(x => x.d >= minApart)
      .sort((a, b) => b.d - a.d)
      .find(x => holds(x.c));
    if (!next) break;
    out.push(next.c.at);
  }
  return { tabs: out, wanted: total, balanced };
}

/** The centre is inside the tabs' polygon (two tabs: a line, can't tell, so yes). */
function surrounds(tabs: P2[], centre: P2): boolean {
  if (tabs.length < 3) return true;
  const hull = convexHull(tabs);
  return hull.length >= 3 && inside(centre, hull);
}

/** Board coordinates -> the part's own (inverse of partToBoard). */
export function boardToPart(p: Pick<BoardPart, 'x' | 'y' | 'rotated' | 'angleDeg' | 'size'>, q: P2): P2;
export function boardToPart(p: Pick<BoardPart, 'x' | 'y' | 'rotated' | 'angleDeg' | 'size'>, q: Vec3): Vec3;
export function boardToPart(p: Pick<BoardPart, 'x' | 'y' | 'rotated' | 'angleDeg' | 'size'>, q: P2 | Vec3): P2 | Vec3 {
  const isVec3 = !('x' in q);
  const qx = isVec3 ? q[0] : q.x;
  const qy = isVec3 ? q[1] : q.y;
  const a = normalizeAngleDeg(p.angleDeg, p.rotated);
  let lx: number, ly: number;
  if (a === 0) {
    lx = qx - p.x;
    ly = qy - p.y;
  } else if (a === 90) {
    lx = qy - p.y;
    ly = p.x + p.size[1] - qx;
  } else if (a === 180) {
    lx = p.x + p.size[0] - qx;
    ly = p.y + p.size[1] - qy;
  } else if (a === 270) {
    lx = p.y + p.size[0] - qy;
    ly = qx - p.x;
  } else {
    const box = rotatedBox(p.size[0], p.size[1], a);
    const rad = (a * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const dx = qx - p.x + box.minX;
    const dy = qy - p.y + box.minY;
    lx = dx * c + dy * s;
    ly = -dx * s + dy * c;
  }
  return isVec3 ? [lx, ly, q[2]] : { x: lx, y: ly };
}

/**
 * After cutting a board with bottom-skin parts: frees them one at a time (`pause` false, for a taped board: all of
 * them in one go, smallest first, no pauses). For each, the bit cuts the skin along the
 * outline at the final depth, goes up, stops the spindle and pauses: "Take out <part>". The spindle starts again before
 * the next part; nothing moves while paused. A skin deeper than the bit's `stepdown` is cut in several laps. An outline
 * with `finishAtRelease` is on its roughing path until now: the first lap trims the wall to size too, entering and
 * leaving through the cleared kerf so the bit doesn't plunge or retract against the finished wall.
 */
export function freePartsProgram(
  cam: PartCam,
  opts: { feed: number; plungeFeed: number; finalZ: number; turned?: TurnedOver; pause?: boolean; stepdown?: (tool: Tool) => number }
): { cam: PartCam; parts: { name: string; at: P2 }[] } {
  const turned = opts.turned;
  const pause = opts.pause ?? true;
  const ops: Operation[] = [];
  const parts: { name: string; at: P2 }[] = [];
  // Without pauses (taped down, nothing taken out in between): the smallest parts first, while the most tape still
  // holds around them.
  const footprint = (op: Operation) => {
    const pts = op.passes.at(-1)?.pts ?? [];
    const xs = pts.map(q => q[0]),
      ys = pts.map(q => q[1]);
    return pts.length ? (maxOf(xs) - minOf(xs)) * (maxOf(ys) - minOf(ys)) : 0;
  };
  const outlines = pause ? cam.operations : [...cam.operations].sort((a, b) => footprint(a) - footprint(b));
  for (const op of outlines) {
    if (op.feature !== 'outline') continue;
    const final = op.passes.at(-1);
    if (!final || minOf(final.pts.map(q => q[2])) <= opts.finalZ + 1e-6) continue;
    const owner = ownerOf(op);
    const { name } = owner;
    // Turned over after side B, the skin is on top now: from the new top through it, as far past it as finalZ goes below
    // the bottom. Mirrored, the path runs the other way round: reversed, the bit cuts the same way as before.
    const skin = minOf(final.pts.map(q => q[2]));
    const path = op.finishAtRelease?.loop ?? final.pts;
    const bottom = turned ? cam.stockTop - skin + opts.finalZ : opts.finalZ;
    const depth = skin - opts.finalZ;
    const laps = Math.max(1, Math.ceil(depth / (opts.stepdown?.(op.tool) ?? depth) - 1e-6));
    const passes: Pass[] = Array.from({ length: laps }, (_, lap) => {
      const z = bottom + (depth * (laps - 1 - lap)) / laps;
      const place = (q: Vec3): Vec3 => (turned ? [q[0], turned.h - q[1], z] : [q[0], q[1], z]);
      const lapPts = (turned ? [...path].reverse() : path).map(place);
      const approach = op.finishAtRelease && place(op.finishAtRelease.approach);
      const pts = [...(approach && lap === 0 ? [approach] : []), ...lapPts, ...(approach && lap === laps - 1 ? [approach] : [])];
      return { pts, feeds: pts.map((_, k) => (k === 0 ? opts.plungeFeed : opts.feed)), link: lap ? 'direct' : 'retract' };
    });
    const pts = passes[0]!.pts;
    ops.push({
      name: `${name}: Cut free`,
      kind: 'profile',
      feature: 'outline',
      tool: op.tool,
      // Through the skin once: finalZ already goes past the bottom, a second lap at the same depth cuts nothing.
      passes,
      owner,
      ...(pause && { pauseAfter: `Take out ${name}, then continue` }),
    });
    const xs = pts.map(q => q[0]),
      ys = pts.map(q => q[1]);
    parts.push({ name, at: { x: (minOf(xs) + maxOf(xs)) / 2, y: (minOf(ys) + maxOf(ys)) / 2 } });
  }
  return { cam: { ...cam, ...releaseMetadata(cam, turned), operations: ops, warnings: [] }, parts };
}
