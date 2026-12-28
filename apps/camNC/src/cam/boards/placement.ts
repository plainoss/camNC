import { partPolygonToBoard } from '@wbcnc/cam/board';
import { holdBox, pathClearance } from '@wbcnc/cam/holdPoints';
import { normalizeAngleDeg, rotatedBox, type Rect } from '@wbcnc/cam/nest';
import { partDist, simplifyLoops, type SettlePart } from '@wbcnc/cam/settle';
import type { BoardNest, PartInstance, PartPosition } from '../boards';
import { EPS } from './fitBoard';

type Pt2 = readonly [number, number];
type Loop2 = readonly Pt2[];

/** At least `gap` apart. */
export const apart = (a: Rect, b: Rect, gap: number) =>
  a.x + a.w + gap <= b.x + EPS || b.x + b.w + gap <= a.x + EPS || a.y + a.h + gap <= b.y + EPS || b.y + b.h + gap <= a.y + EPS;
/** Inside the board's edge margin (a fitted board grows: only its lower and left edge). */
export const insideMargin = (r: Rect, margin: number, board?: { w: number; h: number }) =>
  r.x >= margin - EPS && r.y >= margin - EPS && (!board || (r.x + r.w <= board.w - margin + EPS && r.y + r.h <= board.h - margin + EPS));

/** A part at this spot keeps clear of the board's fixtures: its real outline, with room for the cut. */
export function clearOfHolds(nest: Pick<BoardNest, 'holds' | 'bit'>, inst: PartInstance, at: PartPosition) {
  const r = placedRect(at, inst);
  const turn = (loops: [number, number][][]) =>
    loops.map(l => partPolygonToBoard({ x: 0, y: 0, rotated: at.rotated, angleDeg: at.angleDeg, size: inst.size }, l));
  const rect: [number, number][] = [
    [0, 0],
    [inst.size[0], 0],
    [inst.size[0], inst.size[1]],
    [0, inst.size[1]],
  ];
  const part: SettlePart = {
    id: inst.id,
    w: r.w,
    h: r.h,
    outer: turn(inst.outline?.outer ?? [rect]),
    holes: turn(inst.outline?.holes ?? []),
    ...(at.inHoleOf && { inHoleOf: at.inHoleOf }),
  };
  return nest.holds.every(h => {
    const box = h.kind === 'screw' ? { x: h.x, y: h.y, w: 0, h: 0, r: h.d / 2 } : { ...holdBox(h), r: 0 };
    return partDist(box, part, at) >= pathClearance(h, nest.bit / 2) + nest.bit / 2 - 1e-6;
  });
}

/** Bounding rectangle of a placed body (for hit testing / labels). */
export function placedRect(p: { x: number; y: number; rotated: boolean; angleDeg?: number }, inst: PartInstance): Rect {
  const b = rotatedBox(inst.size[0], inst.size[1], normalizeAngleDeg(p.angleDeg, p.rotated));
  return { x: p.x, y: p.y, w: b.w, h: b.h };
}

function inLoop(x: number, y: number, loop: Loop2): boolean {
  let c = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const [ax, ay] = loop[i]!;
    const [bx, by] = loop[j]!;
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) c = !c;
  }
  return c;
}

function inSolid(x: number, y: number, outer: readonly Loop2[], holes: readonly Loop2[]): boolean {
  let parity = false;
  for (const l of outer) if (inLoop(x, y, l)) parity = !parity;
  if (!parity) return false;
  for (const h of holes) if (inLoop(x, y, h)) return false;
  return true;
}

function ptSegDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 1e-12 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return Math.hypot(ax + t * dx - px, ay + t * dy - py);
}

function segsIntersect(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean {
  const ccw = (p1x: number, p1y: number, p2x: number, p2y: number, p3x: number, p3y: number) =>
    (p3y - p1y) * (p2x - p1x) - (p2y - p1y) * (p3x - p1x);
  const d1 = ccw(cx, cy, dx, dy, ax, ay);
  const d2 = ccw(cx, cy, dx, dy, bx, by);
  const d3 = ccw(ax, ay, bx, by, cx, cy);
  const d4 = ccw(ax, ay, bx, by, dx, dy);
  if (((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) && ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9))) return true;
  if (
    Math.abs(d1) <= 1e-9 &&
    Math.min(cx, dx) - 1e-7 <= ax &&
    ax <= Math.max(cx, dx) + 1e-7 &&
    Math.min(cy, dy) - 1e-7 <= ay &&
    ay <= Math.max(cy, dy) + 1e-7
  )
    return true;
  if (
    Math.abs(d2) <= 1e-9 &&
    Math.min(cx, dx) - 1e-7 <= bx &&
    bx <= Math.max(cx, dx) + 1e-7 &&
    Math.min(cy, dy) - 1e-7 <= by &&
    by <= Math.max(cy, dy) + 1e-7
  )
    return true;
  if (
    Math.abs(d3) <= 1e-9 &&
    Math.min(ax, bx) - 1e-7 <= cx &&
    cx <= Math.max(ax, bx) + 1e-7 &&
    Math.min(ay, by) - 1e-7 <= cy &&
    cy <= Math.max(ay, by) + 1e-7
  )
    return true;
  if (
    Math.abs(d4) <= 1e-9 &&
    Math.min(ax, bx) - 1e-7 <= dx &&
    dx <= Math.max(ax, bx) + 1e-7 &&
    Math.min(ay, by) - 1e-7 <= dy &&
    dy <= Math.max(ay, by) + 1e-7
  )
    return true;
  return false;
}

function segSegDist(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): number {
  if (segsIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    ptSegDist(ax, ay, cx, cy, dx, dy),
    ptSegDist(bx, by, cx, cy, dx, dy),
    ptSegDist(cx, cy, ax, ay, bx, by),
    ptSegDist(dx, dy, ax, ay, bx, by)
  );
}

function loopsMinDist(aLoops: readonly Loop2[], bLoops: readonly Loop2[], maxNeed: number): number {
  let best = Infinity;
  for (const al of aLoops) {
    for (let i = 0; i < al.length; i++) {
      const [ax, ay] = al[i]!;
      const [bx, by] = al[(i + 1) % al.length]!;
      const aMinX = Math.min(ax, bx) - maxNeed;
      const aMaxX = Math.max(ax, bx) + maxNeed;
      const aMinY = Math.min(ay, by) - maxNeed;
      const aMaxY = Math.max(ay, by) + maxNeed;
      for (const bl of bLoops) {
        for (let j = 0; j < bl.length; j++) {
          const [cx, cy] = bl[j]!;
          const [dx, dy] = bl[(j + 1) % bl.length]!;
          if (Math.max(cx, dx) < aMinX || Math.min(cx, dx) > aMaxX || Math.max(cy, dy) < aMinY || Math.min(cy, dy) > aMaxY) continue;
          const d = segSegDist(ax, ay, bx, by, cx, cy, dx, dy);
          if (d < best) {
            best = d;
            if (best <= 1e-6) return 0;
          }
        }
      }
    }
  }
  return best;
}

const kSimpShape = new WeakMap<PartInstance, { outer: [number, number][][]; holes: [number, number][][] }>();
function shapeOf(inst: PartInstance): { outer: [number, number][][]; holes: [number, number][][] } | null {
  if (!inst.shape?.outer.length) return inst.outline ?? null;
  let cached = kSimpShape.get(inst);
  if (!cached) {
    cached = {
      outer: simplifyLoops(inst.shape.outer, 0.15),
      holes: simplifyLoops(inst.shape.holes, 0.15),
    };
    kSimpShape.set(inst, cached);
  }
  return cached;
}

function boardShape(inst: PartInstance, pos: { x: number; y: number; rotated: boolean; angleDeg?: number }) {
  const s = shapeOf(inst);
  if (!s) return null;
  const part = { x: pos.x, y: pos.y, rotated: pos.rotated, angleDeg: pos.angleDeg, size: inst.size };
  return {
    outer: s.outer.map(l => partPolygonToBoard(part, l)),
    holes: s.holes.map(l => partPolygonToBoard(part, l)),
  };
}

function loopFitsInHole(childOuter: readonly Loop2[], hole: Loop2, gap: number): boolean {
  if (!childOuter.length || hole.length < 3) return false;
  let [hMinX, hMinY, hMaxX, hMaxY] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of hole) {
    if (x < hMinX) hMinX = x;
    if (y < hMinY) hMinY = y;
    if (x > hMaxX) hMaxX = x;
    if (y > hMaxY) hMaxY = y;
  }
  for (const loop of childOuter) {
    for (let i = 0; i < loop.length; i++) {
      const [ax, ay] = loop[i]!;
      const [bx, by] = loop[(i + 1) % loop.length]!;
      if (ax < hMinX || ax > hMaxX || ay < hMinY || ay > hMaxY) return false;
      if (!inLoop(ax, ay, hole) || !inLoop((ax + bx) * 0.5, (ay + by) * 0.5, hole)) return false;
    }
  }
  return loopsMinDist(childOuter, [hole], gap) >= gap - 1e-3;
}

/**
 * Whether `inst` placed at `at` is inside a through-hole of `parentInst` at `parentPos` with at least `gap` wall
 * clearance (and not overlapping any of `parent`'s solid stock).
 */
export function fitsInsidePartHole(
  inst: PartInstance,
  at: { x: number; y: number; rotated: boolean; angleDeg?: number },
  parentInst: PartInstance,
  parentPos: { x: number; y: number; rotated: boolean; angleDeg?: number },
  gap: number
): boolean {
  const child = boardShape(inst, at);
  const parent = boardShape(parentInst, parentPos);
  if (!child || !parent || !parent.holes.length) return false;
  return parent.holes.some(hole => loopFitsInHole(child.outer, hole, gap));
}

/**
 * Whether two placed parts keep at least `gap` mm solid clearance (true polygon clearance when shapes are known,
 * including a child nested inside a parent's hole).
 */
export function partsClear(
  aInst: PartInstance,
  aPos: { x: number; y: number; rotated: boolean; angleDeg?: number; inHoleOf?: string },
  bInst: PartInstance,
  bPos: { x: number; y: number; rotated: boolean; angleDeg?: number; inHoleOf?: string },
  gap: number
): boolean {
  // Validate claimed hole containment before the bounding-box fast path so a stale inHoleOf is never treated as clear.
  if (aPos.inHoleOf === bInst.id) return fitsInsidePartHole(aInst, aPos, bInst, bPos, gap);
  if (bPos.inHoleOf === aInst.id) return fitsInsidePartHole(bInst, bPos, aInst, aPos, gap);
  const ra = placedRect(aPos, aInst);
  const rb = placedRect(bPos, bInst);
  if (apart(ra, rb, gap)) return true;
  const aShape = boardShape(aInst, aPos);
  const bShape = boardShape(bInst, bPos);
  if (!aShape || !bShape) return false;
  for (const loop of aShape.outer) {
    for (const [x, y] of loop) if (inSolid(x, y, bShape.outer, bShape.holes)) return false;
  }
  for (const loop of bShape.outer) {
    for (const [x, y] of loop) if (inSolid(x, y, aShape.outer, aShape.holes)) return false;
  }
  return loopsMinDist([...aShape.outer, ...aShape.holes], [...bShape.outer, ...bShape.holes], gap) >= gap - 1e-3;
}

/** Find an enclosing parent part id if `inst` at `at` sits cleanly inside one of its through-holes. */
export function enclosingHoleParent(
  inst: PartInstance,
  at: { x: number; y: number; rotated: boolean; angleDeg?: number },
  others: readonly { id: string; x: number; y: number; rotated: boolean; angleDeg?: number; inHoleOf?: string }[],
  byId: ReadonlyMap<string, PartInstance>,
  gap: number
): string | undefined {
  const ra = placedRect(at, inst);
  for (const o of others) {
    const oInst = byId.get(o.id);
    if (!oInst || oInst.id === inst.id || (!oInst.shape?.holes.length && !oInst.outline?.holes.length)) continue;
    const rb = placedRect(o, oInst);
    if (ra.x < rb.x || ra.y < rb.y || ra.x + ra.w > rb.x + rb.w || ra.y + ra.h > rb.y + rb.h) continue;
    if (fitsInsidePartHole(inst, at, oInst, o, gap)) return o.id;
  }
  return undefined;
}

/**
 * The nest as it is drawn and cut: only the parts that are on the board. After a design edit, a part whose stored spot
 * no longer works (off the board, or on a part that grew) keeps that spot in `placements`, so undoing the edit brings it
 * back there, but it is `unplaced`: it is drawn off the board, once, not also at its old spot over the other parts.
 */
export function onBoardOnly<N extends Pick<BoardNest, 'placements' | 'unplaced'>>(nest: N): N {
  const off = new Set(nest.unplaced);
  if (!nest.placements.some(p => off.has(p.id))) return nest;
  return { ...nest, placements: nest.placements.filter(p => !off.has(p.id)) };
}
