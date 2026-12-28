import {
  type BoardNestOptions,
  type BoardShapeInput,
  boardGap,
  defaultMargin,
  defaultStickout,
  fitCompact,
  fitOnMachine,
  fitsAsIs,
  fixtureCount,
  holdSettingsOf,
  isCut,
  nestOnSize,
  nutAboveOf,
  wholeMm,
  wideMachine,
} from '@wbcnc/cam/board';
import { edgeDir, holdBox, pathClearance, type HoldKind, type HoldPoint } from '@wbcnc/cam/holdPoints';
import {
  nestRects,
  normalizeAngleDeg,
  polyNetArea,
  toPlacementFields,
  type NestResult,
  type Placement,
  type Rect,
  type RotationPolicy,
} from '@wbcnc/cam/nest';
import { partPolygonToBoard } from '@wbcnc/cam/board';
import {
  fewerHolds,
  fixtureFree,
  fixturesAround,
  fitsMachine,
  moreHolds,
  settle,
  snapScrew,
  suggestHolds,
  suggestHoldsGrowing,
  workBox,
  type BoardSide,
  type Fixture,
  type SettleBoard,
  type SettlePart,
  type Spots,
} from '@wbcnc/cam/settle';
import { kDefaultHardware, type HoldHardware } from '@wbcnc/cam-settings';
import type { BoardNest, BoardV1, MissingPart, NestOptions, PartInstance, PartPosition, SettleOptions } from '../boards';
import { newBoard } from '../boards';
import { fixturesNeed, fixturesOn, holdPointOf } from './fixtures';
import { onlyFor, thicknessKey } from './keys';
import { insideMargin, partsClear, placedRect } from './placement';

/**
 * A board's size for people: "571 × 739", or "–" for a fitted board with nothing on it yet (its size is only the
 * edge margins).
 */
export function boardSizeLabel(board: Pick<BoardV1, 'size'>, nest: Pick<BoardNest, 'board' | 'placements'>): string {
  if (board.size.fit && !nest.placements.length) return '–';
  return `${+nest.board.w.toFixed(1)} × ${+nest.board.h.toFixed(1)}`;
}

/**
 * The board as laid out: bodies at their stored spots (one that no longer works, off the board or on another part, is
 * ignored), then nesting only for bodies without a spot, around the others and the fixtures. A board with no layout yet
 * is simply nested tight: fixtures come after the parts, and `settleBoard` makes room for them.
 */
export function nestBoard(board: BoardV1, instances: PartInstance[], bit: number, opts: NestOptions = {}): BoardNest {
  const byId = new Map(instances.map(i => [i.id, i]));
  const ids = board.items.filter(id => byId.has(id) && !board.setAside?.[id]);
  const aside = board.items.filter(id => byId.has(id) && board.setAside?.[id]);
  const gap = board.gap ?? boardGap(bit, board.retention);
  const margin = board.margin ?? defaultMargin(bit, board.retention);
  const hw = opts.hardware ?? kDefaultHardware;
  const nutAbove = nutAboveOf(board, opts.stickout);
  const size =
    opts.preserveLayout && isCut(board) && board.layout
      ? { w: board.layout.w, h: board.layout.h }
      : board.size.fit
        ? undefined
        : { w: board.size.w, h: board.size.h };
  const machine = board.size.fit ? opts.machine : undefined;
  const oversize =
    !opts.preserveLayout && !!board.layout && !!machine && !isCut(board) && !fitsMachine(machine, board.layout.w, board.layout.h);
  const stored = oversize ? { at: onlyFor(board.layout!.at, board.pinned ?? []) } : board.layout;
  const on = size ?? (stored && !oversize ? { w: board.layout!.w, h: board.layout!.h } : undefined);
  const holdsOn = (b: { w: number; h: number }) => (board.fixtures ?? []).map(f => holdPointOf(f, b, hw, nutAbove));

  const fixed: Placement[] = [];
  const fixedEntries: { inst: PartInstance; pos: Placement }[] = [];
  const fixedRects: Rect[] = [];
  const invalid = opts.preserveLayout
    ? board.items.filter(id => !byId.has(id) || thicknessKey(byId.get(id)!.thickness) !== board.thickness || !!board.designIssues?.[id])
    : [];
  const holeDepth = (id: string): number => {
    let d = 0;
    const seen = new Set<string>([id]);
    let cur = stored?.at[id]?.inHoleOf;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      d++;
      cur = stored?.at[cur]?.inHoleOf;
    }
    return d;
  };
  const orderedIds = [...ids].sort((a, b) => holeDepth(a) - holeDepth(b));
  for (const id of orderedIds) {
    const pos = stored?.at[id];
    if (!pos) continue;
    const inst = byId.get(id)!;
    const r = placedRect(pos, inst);
    const limit = opts.preserveLayout && board.size.fit && !isCut(board) ? undefined : on;
    const holeParentMissing = !!pos.inHoleOf && !fixed.some(f => f.id === pos.inHoleOf);
    if (holeParentMissing || !insideMargin(r, margin, limit) || !fixedEntries.every(o => partsClear(inst, pos, o.inst, o.pos, gap))) {
      if (opts.preserveLayout) invalid.push(id);
      else if (!isCut(board)) continue;
    }
    if (oversize && !insideMargin(r, margin, machine)) continue;
    const placed: Placement = {
      id,
      x: pos.x,
      y: pos.y,
      ...toPlacementFields(normalizeAngleDeg(pos.angleDeg, pos.rotated), pos.inHoleOf),
    };
    fixed.push(placed);
    fixedEntries.push({ inst, pos: placed });
    fixedRects.push(r);
  }
  const rotation: RotationPolicy = board.rotation ?? 'grain';
  const allowInHole = board.allowInHole ?? (!!board.taped || board.retention === 'none');
  const nestOpts: BoardNestOptions = {
    ...(board.rotation !== undefined && { rotation }),
    allowInHole,
  };
  const items: BoardShapeInput[] = ids
    .filter(id => !fixed.some(p => p.id === id))
    .map(id => {
      const inst = byId.get(id)!;
      return {
        id,
        w: inst.size[0],
        h: inst.size[1],
        ...(inst.shape?.outer.length && { outlines: inst.shape.outer }),
        ...(inst.shape?.holes.length && { holes: inst.shape.holes }),
      };
    });
  const hasShapes =
    items.some(it => !!it.outlines?.length || !!it.holes?.length) ||
    (board.rotation !== undefined && board.rotation !== 'grain') ||
    allowInHole;
  const keepOutOf = (h: HoldPoint): Rect => {
    const b = holdBox(h);
    const keep = pathClearance(h, bit / 2) - bit / 2 - (gap - bit);
    const [kx, ky] = [Math.max(keep, -b.w / 2), Math.max(keep, -b.h / 2)];
    return { x: b.x - kx, y: b.y - ky, w: b.w + 2 * kx, h: b.h + 2 * ky };
  };
  const around = (b: { w: number; h: number }) => [...fixedRects, ...holdsOn(b).map(keepOutOf)];
  let n: NestResult;
  if (size) {
    n = nestOnSize(items, size, gap, margin, around(size), nestOpts);
  } else {
    const roomOn =
      on && items.length
        ? hasShapes
          ? nestOnSize(items, on, gap, margin, around(on), nestOpts)
          : nestRects(items, { gap, margin, keepOuts: around(on), board: on })
        : undefined;
    const staying = (board.fixtures ?? [])
      .filter(f => f.kind === 'screw' || f.side === 'left' || f.side === 'bottom')
      .map(f => keepOutOf(holdPointOf(f, { w: 0, h: 0 }, hw, nutAbove)));
    const keep = [...fixedRects, ...staying];
    n =
      roomOn && !roomOn.unplaced.length
        ? roomOn
        : machine
          ? fitOnMachine(items, gap, margin, keep, machine, nestOpts)
          : fitCompact(items, gap, margin, keep, nestOpts);
  }

  const order = new Map(ids.map((id, i) => [id, i]));
  const placements = [...fixed, ...n.placements].sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  const fitted = {
    w: Math.max(n.board.w, placements.length && on ? on.w : 0),
    h: Math.max(n.board.h, placements.length && on ? on.h : 0),
  };
  const natural = size ?? wholeMm(fitted, machine);
  const capacity =
    machine && !fitsAsIs(machine, natural) && natural.w >= natural.h !== wideMachine(machine) ? { w: machine.h, h: machine.w } : machine;
  const out =
    !size && opts.preserveLayout && capacity && !fitsMachine(capacity, natural.w, natural.h)
      ? { w: Math.min(natural.w, Math.max(on?.w ?? 0, capacity.w)), h: Math.min(natural.h, Math.max(on?.h ?? 0, capacity.h)) }
      : natural;
  if (opts.preserveLayout) {
    for (const placement of placements) {
      const r = placedRect(placement, byId.get(placement.id)!);
      if (!insideMargin(r, margin, out) || (capacity && !insideMargin(r, 0, capacity))) invalid.push(placement.id);
    }
  }
  const unplaced = [...new Set([...n.unplaced, ...invalid, ...aside])];
  const rejected = new Set(unplaced);
  const partAreaOf = (inst: PartInstance) =>
    inst.shape?.outer.length ? polyNetArea(inst.shape.outer, inst.shape.holes) : inst.size[0] * inst.size[1];
  const area = placements.reduce((a, p) => a + (rejected.has(p.id) ? 0 : partAreaOf(byId.get(p.id)!)), 0);
  return {
    ...n,
    unplaced,
    board: out,
    ...(opts.machine && { machineFits: fitsMachine(opts.machine, out.w, out.h) }),
    placements,
    yield: out.w * out.h > 0 ? Math.min(1, area / (out.w * out.h)) : 0,
    gap,
    margin,
    bit,
    holds: opts.holds === false ? [] : holdsOn(out),
    stickout: opts.stickout ?? defaultStickout(board),
    nutAbove,
  };
}

/**
 * No fitted board bigger than the machine: parts that don't fit on theirs within the work area move to another fitted
 * board of their thickness with room for them, else onto a new board (with the same hold settings).
 */
export function keepWithinMachine(boards: BoardV1[], instances: PartInstance[], bit: number, opts: NestOptions): BoardV1[] {
  const machine = opts.machine;
  if (!machine) return boards;
  const nest = (b: BoardV1) => nestBoard(b, instances, bit, { ...opts, holds: false });
  const movable = (b: BoardV1) => b.size.fit && !isCut(b);
  let out = [...boards];
  for (let i = 0; i < out.length; i++) {
    const b = out[i]!;
    if (!movable(b)) continue;
    const over = nest(b).unplaced.filter(id => !b.pinned?.includes(id) && !b.setAside?.[id]);
    const spill = over.filter(id => !nest({ ...b, items: [id], pinned: [], layout: undefined, fixtures: [] }).unplaced.length);
    if (!spill.length) continue;
    out[i] = { ...b, items: b.items.filter(id => !spill.includes(id)) };
    let rest = spill;
    for (let j = 0; j < out.length && rest.length; j++) {
      const o = out[j]!;
      if (j === i || !movable(o) || o.thickness !== b.thickness) continue;
      const before = nest(o);
      if (before.unplaced.length) continue;
      const placed = new Set(nest({ ...o, items: [...o.items, ...rest] }).placements.map(p => p.id));
      const take = rest.filter(id => placed.has(id));
      if (!take.length || !o.items.every(id => placed.has(id))) continue;
      out[j] = { ...o, items: [...o.items, ...take] };
      rest = rest.filter(id => !take.includes(id));
    }
    if (!rest.length) continue;
    let id = `${b.id}+`;
    while (out.some(o => o.id === id)) id += '+';
    out = [...out.slice(0, i + 1), { ...newBoard(out, b.thickness, b.material, rest, id), ...holdSettingsOf(b) }, ...out.slice(i + 1)];
  }
  return out;
}

/** The board with its nest stored: from then on its parts stay where they are. */
export function withLayout(board: BoardV1, nest: Pick<BoardNest, 'board' | 'placements'>): BoardV1 {
  const rest = { ...board };
  delete rest.layout;
  if (!nest.placements.length && !isCut(board)) return rest;
  const at = Object.fromEntries(
    nest.placements.map(p => [p.id, { x: p.x, y: p.y, ...toPlacementFields(normalizeAngleDeg(p.angleDeg, p.rotated), p.inHoleOf) }])
  );
  return { ...rest, layout: { w: nest.board.w, h: nest.board.h, at } };
}

function settleInput(
  board: BoardV1,
  at: Record<string, PartPosition>,
  size: { w: number; h: number },
  instances: PartInstance[],
  bit: number,
  opts: NestOptions
): { input: SettleBoard; spots: Spots } {
  const hw = opts.hardware ?? kDefaultHardware;
  const nutAbove = nutAboveOf(board, opts.stickout);
  const keep = (kind: HoldKind, height: number) => pathClearance({ kind, height, nutAbove }, bit / 2) + bit / 2;
  const parts: SettlePart[] = [];
  const spots: Spots = {};
  for (const inst of instances) {
    const pos = at[inst.id];
    if (!pos) continue;
    const r = placedRect(pos, inst);
    const turn = (loops: [number, number][][]) =>
      loops.map(l => partPolygonToBoard({ x: 0, y: 0, rotated: pos.rotated, angleDeg: pos.angleDeg, size: inst.size }, l));
    const rect: [number, number][] = [
      [0, 0],
      [inst.size[0], 0],
      [inst.size[0], inst.size[1]],
      [0, inst.size[1]],
    ];
    parts.push({
      id: inst.id,
      w: r.w,
      h: r.h,
      outer: turn(inst.outline?.outer ?? [rect]),
      holes: turn(inst.outline?.holes ?? []),
      ...(pos.inHoleOf && { inHoleOf: pos.inHoleOf }),
    });
    spots[inst.id] = { x: pos.x, y: pos.y };
  }
  return {
    spots,
    input: {
      w: size.w,
      h: size.h,
      gap: board.gap ?? boardGap(bit, board.retention),
      margin: board.margin ?? defaultMargin(bit, board.retention),
      parts,
      sizes: { clampReach: hw.clamp.d, clampWidth: hw.clamp.w, screwD: hw.screw.d },
      keep: { clamp: keep('clamp', hw.clamp.height), screw: keep('screw', hw.screw.height) },
      keepAt: keep,
    },
  };
}

/** The board as it stands, for `settle` and its helpers. */
export function settleInputOf(
  board: BoardV1,
  nest: Pick<BoardNest, 'board' | 'placements'>,
  instances: PartInstance[],
  bit: number,
  opts: NestOptions = {}
) {
  return settleInput(board, withLayout(board, nest).layout?.at ?? {}, nest.board, instances, bit, opts);
}

const withSpots = (board: BoardV1, at: Record<string, PartPosition>, spots: Spots, w: number, h: number): BoardV1 => ({
  ...board,
  layout: {
    w,
    h,
    at: Object.fromEntries(Object.entries(at).map(([id, p]) => [id, { ...p, ...(spots[id] ?? {}) }])),
  },
});

/**
 * The board with these fixtures, and only the parts in their way moved (see `settle`). A fitted board may grow. Null: no
 * room for them on this size.
 */
export function settleBoard(
  board: BoardV1,
  instances: PartInstance[],
  bit: number,
  fixtures: Fixture[],
  opts: SettleOptions = {}
): BoardV1 | null {
  const nest = nestBoard(board, instances, bit, { ...opts, holds: false });
  const at = withLayout(board, nest).layout?.at ?? {};
  const { input, spots } = settleInput(board, at, nest.board, instances, bit, opts);
  const r = settle(input, spots, fixtures, board.size.fit, opts.budget);
  return r && { ...withSpots(board, at, r.spots, r.w, r.h), fixtures };
}

/**
 * A fitted board whose holds are in the parts' way: parts move and the board grows as for a hold just placed.
 */
export function keepFixturesClear(board: BoardV1, instances: PartInstance[], bit: number, opts: NestOptions = {}): BoardV1 {
  const fixtures = board.fixtures ?? [];
  if (opts.preserveLayout || !board.size.fit || isCut(board) || !board.layout || !fixtures.length) return board;
  const nest = nestBoard(board, instances, bit, { ...opts, holds: false });
  const { input, spots } = settleInputOf(board, nest, instances, bit, opts);
  if (fixtures.every(f => fixtureFree(input, spots, f))) return board;
  return settleBoard(board, instances, bit, fixtures, opts) ?? board;
}

/** Laid out again: its bodies stay on it, none pinned any more, those set aside back on it. */
export function relayoutBoard(board: BoardV1, instances: PartInstance[], bit: number, opts: NestOptions = {}): BoardV1 {
  const fresh = { ...board };
  delete fresh.setAside;
  delete fresh.pinned;
  return nestAfresh(fresh, instances, bit, opts);
}

/** A board of this size, laid out for it. */
export function resizedBoard(
  board: BoardV1,
  nest: Pick<BoardNest, 'board'>,
  size: { w: number; h: number },
  instances: PartInstance[],
  bit: number,
  opts: NestOptions = {}
): BoardV1 {
  const dy = size.h - nest.board.h;
  return nestAfresh(
    {
      ...board,
      size: { fit: false, ...size },
      ...(board.fixtures && {
        fixtures: board.fixtures.map(f =>
          f.kind === 'screw' ? { ...f, y: f.y + dy } : f.side === 'left' || f.side === 'right' ? { ...f, at: f.at + dy } : f
        ),
      }),
    },
    instances,
    bit,
    opts
  );
}

/** The smallest whole 10 mm of this side (the other as it is) where the board's parts all still fit, or null. */
export function tightestSide(
  board: BoardV1,
  nest: Pick<BoardNest, 'board'>,
  side: 'w' | 'h',
  most: number,
  instances: PartInstance[],
  bit: number,
  opts: NestOptions = {}
): number | null {
  const fits = (v: number) =>
    !nestBoard({ ...board, layout: undefined, size: { fit: false, ...nest.board, [side]: v } }, instances, bit, {
      ...opts,
      holds: false,
    }).unplaced.filter(id => !board.setAside?.[id]).length;
  const step = 10;
  let v = Math.ceil(nest.board[side] / step) * step;
  if (fits(v)) {
    while (v > step && fits(v - step)) v -= step;
    return v;
  }
  while (v < most) {
    v += step;
    if (fits(v)) return v;
  }
  return null;
}

function nestAfresh(board: BoardV1, instances: PartInstance[], bit: number, opts: NestOptions): BoardV1 {
  const fresh = { ...board };
  delete fresh.layout;
  const bare = { ...fresh };
  delete bare.fixtures;
  const tight = withLayout(bare, nestBoard(bare, instances, bit, { ...opts, holds: false }));
  const hw = opts.hardware ?? kDefaultHardware;
  if (!board.fixtures?.length) return tight;
  if (!tight.layout) return { ...tight, fixtures: board.size.fit ? board.fixtures : fixturesOn(board.fixtures, board.size, hw) };
  const need = fixturesNeed(board.fixtures, hw);
  const sized = board.size.fit
    ? { ...tight, layout: { ...tight.layout, w: Math.max(tight.layout.w, need.w), h: Math.max(tight.layout.h, need.h) } }
    : tight;
  const fixtures = board.size.fit ? board.fixtures : fixturesOn(board.fixtures, sized.layout!, hw);
  const settled = settleBoard(sized, instances, bit, fixtures, { ...opts, budget: 600 });
  return settled ?? withLayout({ ...fresh, fixtures }, nestBoard({ ...fresh, fixtures }, instances, bit, opts));
}

const spacingOf = (b: BoardV1) => JSON.stringify([b.size, b.margin, b.gap, b.retention]);

/** A change to the board's settings, applied to its layout. */
export function respaceBoard(prev: BoardV1, next: BoardV1, instances: PartInstance[], bit: number, opts: NestOptions = {}): BoardV1 {
  if (spacingOf(prev) === spacingOf(next) || !prev.layout) return next;
  if (next.size.fit && !prev.size.fit) return relayoutBoard({ ...next, pinned: prev.pinned }, instances, bit, opts);
  const size = next.size.fit ? { w: prev.layout.w, h: prev.layout.h } : { w: next.size.w, h: next.size.h };
  const onIt = { ...next, fixtures: fixturesOn(next.fixtures, size, opts.hardware ?? kDefaultHardware) };
  const { input, spots } = settleInput(onIt, prev.layout.at, size, instances, bit, opts);
  const r = settle(input, spots, onIt.fixtures, next.size.fit, 600);
  if (r) return withSpots(onIt, prev.layout.at, r.spots, r.w, r.h);
  delete (onIt as Partial<BoardV1>).layout;
  return onIt;
}

/** Suggested clamps for the board, on top of what's on it, with the parts nudged aside where needed. */
export function suggestFixtures(
  board: BoardV1,
  instances: PartInstance[],
  bit: number,
  opts: NestOptions & { machine?: { w: number; h: number } } = {}
): BoardV1 {
  const nest = nestBoard(board, instances, bit, { ...opts, holds: false });
  const at = withLayout(board, nest).layout?.at ?? {};
  const { input, spots } = settleInput(board, at, nest.board, instances, bit, opts);
  const existing = board.fixtures ?? [];
  const r = board.size.fit
    ? suggestHoldsGrowing(input, spots, existing, opts.machine)
    : { ...suggestHolds(input, spots, existing), ...nest.board };
  return { ...withSpots(board, at, r.spots, r.w, r.h), fixtures: r.fixtures };
}

/** Exactly one clamp more or fewer than the board has, as a nudge from what Suggest holds gave. */
export function nudgeFixtures(board: BoardV1, instances: PartInstance[], bit: number, more: boolean, opts: NestOptions = {}): BoardV1 {
  const nest = nestBoard(board, instances, bit, { ...opts, holds: false });
  const at = withLayout(board, nest).layout?.at ?? {};
  const { input, spots } = settleInput(board, at, nest.board, instances, bit, opts);
  const existing = board.fixtures ?? [];
  const fixtures = (more ? moreHolds : fewerHolds)(input, spots, existing);
  return { ...withSpots(board, at, spots, nest.board.w, nest.board.h), fixtures };
}

/** A fixture at a point: a clamp grips the nearest edge there, a new screw lands on the most forgiving spot nearby. */
export function fixtureAt(
  kind: HoldKind,
  p: { x: number; y: number },
  board: BoardV1,
  nest: Pick<BoardNest, 'board' | 'placements'>,
  instances: PartInstance[],
  bit: number,
  opts: NestOptions & { exact?: boolean; clampWidth?: number } = {}
): Fixture {
  const { w, h } = nest.board;
  if (kind === 'screw') {
    if (opts.exact) return { kind, x: +p.x.toFixed(1), y: +p.y.toFixed(1) };
    const { input, spots } = settleInputOf(board, nest, instances, bit, opts);
    return { kind, ...snapScrew(input, spots, +p.x.toFixed(1), +p.y.toFixed(1)) };
  }
  const hw = opts.hardware ?? kDefaultHardware;
  const dir = edgeDir(p, { w, h });
  const side: BoardSide = dir.x === 1 ? 'left' : dir.x === -1 ? 'right' : dir.y === 1 ? 'bottom' : 'top';
  const along = side === 'left' || side === 'right';
  const half = (opts.clampWidth ?? hw.clamp.w) / 2;
  return { kind, side, at: Math.round(Math.max(half, Math.min((along ? h : w) - half, along ? p.y : p.x))) };
}

/** Do these holds stand around the middle of the placed parts? */
export function holdsSurroundWork(
  fixtures: Fixture[],
  nest: Pick<BoardNest, 'board' | 'placements'>,
  hw: HoldHardware,
  instances: PartInstance[]
) {
  const parts = nest.placements.flatMap(p => {
    const inst = instances.find(i => i.id === p.id);
    return inst ? [{ id: p.id, ...placedRect(p, inst) }] : [];
  });
  const work = workBox({ ...nest.board, parts }, Object.fromEntries(parts.map(p => [p.id, p])));
  return fixturesAround({ ...nest.board, sizes: { clampReach: hw.clamp.d, clampWidth: hw.clamp.w, screwD: hw.screw.d } }, work, fixtures);
}

/** Whether the holds stand around the work: the one thing the Boards step says about holding. */
export function holdVerdict(
  board: Pick<BoardV1, 'fixtures' | 'taped'>,
  nest: Pick<BoardNest, 'board' | 'placements'>,
  hw: HoldHardware,
  instances: PartInstance[]
): { tone: 'ok' | 'warn' | 'none'; text: string } {
  const fixtures = board.fixtures ?? [];
  const names = fixtureCount(fixtures);
  if (board.taped) return { tone: 'ok', text: names ? `${names} and tape.` : 'Tape holds this board.' };
  if (!fixtures.length)
    return { tone: 'none', text: 'Nothing fastens this board yet. Add clamps, screws, or double-sided tape before cutting.' };
  const around = holdsSurroundWork(fixtures, nest, hw, instances);
  return around
    ? {
        tone: 'ok',
        text: `${names} around the work’s middle, which should stop it turning. Force isn’t checked here. The Plan step checks each piece as it’s cut.`,
      }
    : {
        tone: 'warn',
        text: `${names}: the board can still turn. A hold on the other side of the work’s middle would help. This is a note, not a block.`,
      };
}

/** What a change to the layout did: "Part 1, Part 3 move 15 mm right. Board size unchanged." */
export function layoutChange(
  before: Pick<BoardNest, 'board' | 'placements'>,
  after: Pick<BoardNest, 'board' | 'placements'>,
  instances: PartInstance[]
) {
  const moved = after.placements.flatMap(p => {
    const q = before.placements.find(x => x.id === p.id);
    return q && Math.hypot(p.x - q.x, p.y - q.y) > 0.5
      ? [{ name: instances.find(i => i.id === p.id)?.name ?? p.id, dx: p.x - q.x, dy: p.y - q.y }]
      : [];
  });
  const grew = after.board.w > before.board.w || after.board.h > before.board.h;
  if (!moved.length && !grew) return 'Fits as is. No part moves.';
  const [m] = moved;
  const how =
    m &&
    `${moved.map(x => x.name).join(', ')} ${moved.length > 1 ? 'move' : 'moves'} ${Math.round(Math.hypot(m.dx, m.dy))} mm ${
      Math.abs(m.dx) >= Math.abs(m.dy) ? (m.dx > 0 ? 'right' : 'left') : m.dy > 0 ? 'up' : 'down'
    }.`;
  return `${how ?? ''} ${grew ? `Board grows to ${after.board.w} × ${after.board.h}.` : 'Board size unchanged.'}`.trim();
}

/** Parts on a board that don't fit on it: they would silently not be cut. */
export function missingParts<B extends { board: BoardV1; nest: BoardNest }>(boards: B[], instances: PartInstance[]): MissingPart[] {
  const byId = new Map(instances.map(i => [i.id, i]));
  return boards.flatMap(b => b.nest.unplaced.map(id => ({ id, name: byId.get(id)?.name ?? id, board: b.board.name })));
}
