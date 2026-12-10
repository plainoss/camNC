import type { HoldDown } from './board';
import { kDefaultStickout } from './holdPoints';
import { nestRects, placedSize, type NestResult, type Rect } from './nest';
import { fitsMachine, type Fixture } from './settle';

export type Retention = 'tabs' | 'skin' | 'none';

/** Where a body sits on its board: lower left corner of its (possibly turned) outline, board frame, mm. */
export interface PartPosition {
  x: number;
  y: number;
  /** Turned 90° counterclockwise. */
  rotated: boolean;
}

/** The board's parts as laid out: bodies (instance id) at their spots, on a board of this size. */
export interface BoardLayout {
  w: number;
  h: number;
  at: Record<string, PartPosition>;
}

/** A spot on the bed, machine coordinates, mm, and the angle the board lies at there (degrees, counterclockwise). */
export interface BedSpot {
  x: number;
  y: number;
  deg?: number;
}

/** What of a board is cut. */
export interface BoardCut {
  /** Accepted source geometry used on this physical board. */
  sourceKey?: string;
  /** When its first program was done, ms since the epoch. */
  at: number;
  /** The programs done (`QueueEntry.doneId`): planned again into another program, that one isn't cut. */
  keys: string[];
  /** Programs whose execution was requested; their stock is physically committed even before completion/review. */
  startedKeys?: string[];
  /** Execution-owned preparation marks; only an unrequested preparation may release its own claim. */
  startClaims?: Record<string, { doneId: string; priorStarted: boolean; priorAll?: true }>;
  /** Every program of the board ran. */
  all?: boolean;
}

export interface BoardHoldFields {
  retention: Retention;
  tabs: { width: number; height: number; minCount: number };
  guidedTabs?: boolean;
  taped?: boolean;
  margin?: number;
  gap?: number;
}

export const kDefaultTabs = { width: 5, height: 2, minCount: 3 };

export const kRetentionLabels: Record<Retention, string> = {
  tabs: 'Tabs',
  skin: 'Bottom skin',
  none: 'Nothing, I watch them',
};

/** Narrowest strip of stock, mm, that holds a tab after the cuts on both sides of it (the hold check's). */
export const kTabWeb = 3.5;

/**
 * Default border inside the board edge: the outline cut (bit) plus 2 mm stays on the board. With tabs, enough that the
 * strip left outside the cut holds them.
 */
export const defaultMargin = (bit: number, retention?: Retention) => +(bit + (retention === 'tabs' ? kTabWeb : 2)).toFixed(1);

/**
 * Gap between parts: the bit plus 4 mm, so outline cuts never meet. With tabs, room for both cuts and a strip between
 * them that holds the tabs of either part.
 */
export const boardGap = (bit: number, retention?: Retention) => Math.ceil(retention === 'tabs' ? 2 * bit + kTabWeb : bit + 4);

/** What gives tabs room on a board where some can't hold their part. */
export function tabRoomFix(nest: { gap: number; margin: number }, bit: number, parts: number): string {
  const gap = boardGap(bit, 'tabs'),
    margin = defaultMargin(bit, 'tabs');
  const wider = [
    ...(nest.gap < gap ? [`the gap between parts to ${gap} mm`] : []),
    ...(nest.margin < margin ? [`the margin to ${margin} mm`] : []),
  ];
  if (wider.length) return `The spacing is too tight for tabs with the ⌀${bit} bit: widen ${wider.join(' and ')}, use a smaller bit`;
  return `Give ${parts === 1 ? 'it' : 'them'} more room (a wider gap or margin, or move ${parts === 1 ? 'it' : 'them'}), use a smaller bit`;
}

/** The board has a program cut: its layout and holds stay as they are. */
export const isCut = (board: { cut?: BoardCut }) => !!(board.cut?.keys.length || board.cut?.startedKeys?.length);

export const physicalSheetIdOf = (board: { id: string; physicalSheetId?: string }) => board.physicalSheetId ?? board.id;

/** Start a replacement piece of stock without changing its layout, holding choices, or logical identity. */
export function startOverBoard<B extends { cut?: BoardCut; physicalSheetId?: string }>(board: B): B {
  const { cut, ...rest } = board;
  void cut;
  return { ...rest, physicalSheetId: crypto.randomUUID() } as B;
}

/** "Cut" or "Partly cut", for a cut board. */
export const cutLabel = (board: { cut?: BoardCut }) => (board.cut?.all ? 'Cut' : 'Partly cut');

const kAfterCut = new Set<string>(['name', 'bed', 'cut', 'measuredThickness']);

/** A change to a cut board that would change how it's cut (see `isCut`). */
export function changesCutBoard<B extends { cut?: BoardCut }>(before: B, after: B | undefined) {
  if (!isCut(before)) return false;
  if (!after) return true;
  const strip = (b: B) =>
    JSON.stringify(
      Object.entries(b as Record<string, unknown>)
        .filter(([k, v]) => v !== undefined && !kAfterCut.has(k))
        .sort(([a], [b]) => a.localeCompare(b))
    );
  return strip(before) !== strip(after);
}

/** What the cutting program is told: how the parts are held, from what's chosen for the board. */
export function holdDownOf(board: Pick<BoardHoldFields, 'retention' | 'guidedTabs' | 'taped'>): HoldDown {
  if (board.retention === 'skin') return board.taped ? 'fixture-tape' : 'skin';
  if (board.retention === 'none') return 'none';
  return board.guidedTabs ? 'tabs-guided' : 'tabs';
}

/** Where cutting starts: the board as measured, else the parts' thickness. No guessed allowance. */
export const stockTopOf = (board: { thickness: number; measuredThickness?: number }) => board.measuredThickness ?? board.thickness;

/**
 * The stick-out to assume until it's measured: the deepest cut (through the stock, 0.3 mm into the spoilboard) plus
 * 10 mm, so the collet nut clears the board; at least the old fixed default.
 */
export const defaultStickout = (board: { thickness: number; measuredThickness?: number }) =>
  Math.max(kDefaultStickout, Math.ceil(stockTopOf(board) + 0.3 + 10));

/** The lowest the collet nut gets on this board, mm above the stock's top: the stick-out less the deepest cut. */
export const nutAboveOf = (board: { thickness: number; measuredThickness?: number }, stickout?: number, cutBelow = 0.3) =>
  +((stickout ?? defaultStickout(board)) - stockTopOf(board) - cutBelow).toFixed(2);

/** What a new board copies from the one it's split off, and an auto-filled board from the old one of its thickness. */
export const holdSettingsOf = (b: BoardHoldFields): Partial<BoardHoldFields> => ({
  retention: b.retention,
  tabs: b.tabs,
  ...(b.guidedTabs && { guidedTabs: true }),
  ...(b.taped && { taped: true }),
  ...(b.margin !== undefined && { margin: b.margin }),
  ...(b.gap !== undefined && { gap: b.gap }),
});

/** "2 clamps, 1 screw". */
export function fixtureCount(fixtures: Pick<Fixture, 'kind'>[] = []) {
  const clamps = fixtures.filter(f => f.kind === 'clamp').length;
  const screws = fixtures.length - clamps;
  return [clamps && `${clamps} clamp${clamps > 1 ? 's' : ''}`, screws && `${screws} screw${screws > 1 ? 's' : ''}`]
    .filter(Boolean)
    .join(', ');
}

/** What a board is called: "Board A" until it's given a name of its own. */
export const boardLabel = (board: { name: string }) => (/^([A-Z]|B\d+)$/.test(board.name) ? `Board ${board.name}` : board.name);

/** Why a board can't have this name: it's in messages at the machine and in the G-code file's name. */
export function boardNameProblem(name: string, boards: { id: string; name: string }[], id: string): string | null {
  if (!name) return 'A board needs a name.';
  if (name.length > 30) return 'That name is too long: 30 characters at most.';
  if (/[/\\:*?"<>|]/.test(name)) return 'A board’s name goes in the G-code file’s name, so it can’t have any of / \\ : * ? " < > |.';
  if (boards.some(b => b.id !== id && b.name === name)) return `There already is a board called ${name}.`;
  return null;
}

/** A new board's material: thin boards (back panels, drawer bottoms: 6 mm or less) are usually plywood or HDF. */
export const defaultMaterial = <M extends string>(thickness: number, material: M): M | 'plywood' =>
  thickness <= 6 && material !== 'mdf' ? 'plywood' : material;

export const EPS = 1e-6;
/** Up to whole mm, ignoring float noise (571.0000001 stays 571). */
export const ceilMm = (v: number) => Math.ceil(v - EPS);

const kMaxElongation = 2.5;

/**
 * Fit a board to its parts, but not as a strip: the smallest area can be one long row. Beyond 2.5:1, nest on a width
 * near the square root of the parts' area instead.
 */
export function fitCompact(items: { id: string; w: number; h: number }[], gap: number, margin: number, fixed: Rect[]): NestResult {
  const grow = (b: { w: number; h: number }) => ({
    w: Math.max(b.w, ...fixed.map(r => r.x + r.w + margin)),
    h: Math.max(b.h, ...fixed.map(r => r.y + r.h + margin)),
  });
  const first = nestRects(items, { gap, margin, keepOuts: fixed });
  const fit = { ...first, board: grow(first.board) };
  const { w, h } = fit.board;
  if (!items.length || Math.max(w, h) / Math.min(w, h) <= kMaxElongation) return fit;
  const area = items.reduce((a, i) => a + (i.w + gap) * (i.h + gap), 0);
  const width = Math.max(...items.map(i => i.w)) + 2 * margin;
  for (const W of [Math.sqrt(area) * 1.2, Math.sqrt(area) * 1.5, Math.sqrt(area) * 2].map(x =>
    Math.max(width, Math.ceil(x + 2 * margin))
  )) {
    const n = nestRects(items, { gap, margin, keepOuts: fixed, board: { w: W, h: 1e6 } });
    if (n.unplaced.length) continue;
    const used = n.placements.map(p => {
      const i = items.find(x => x.id === p.id)!;
      return { x: p.x + (p.rotated ? i.h : i.w), y: p.y + (p.rotated ? i.w : i.h) };
    });
    const board = grow({ w: Math.max(...used.map(u => u.x)) + margin, h: Math.max(...used.map(u => u.y)) + margin });
    const partArea = items.reduce((a, i) => a + i.w * i.h, 0);
    if (Math.max(board.w, board.h) / Math.min(board.w, board.h) <= kMaxElongation)
      return { ...n, board, yield: partArea / (board.w * board.h) };
  }
  return fit;
}

/** The items turned 90°: nested so, each is placed the other way round. */
export const turnedItems = (items: { id: string; w: number; h: number }[]) => items.map(i => ({ id: i.id, w: i.h, h: i.w }));
export const turnedBack = (n: NestResult): NestResult => ({ ...n, placements: n.placements.map(p => ({ ...p, rotated: !p.rotated })) });

/**
 * On a board of this size: parts keep their grain direction where they fit, the ones that don't may turn 90° into the
 * room left.
 */
export function nestOnSize(
  items: { id: string; w: number; h: number }[],
  size: { w: number; h: number },
  gap: number,
  margin: number,
  keepOuts: Rect[]
) {
  const n = nestRects(items, { gap, margin, keepOuts, board: size });
  if (!n.unplaced.length) return n;
  const placed = n.placements.map(p => {
    const i = items.find(x => x.id === p.id)!;
    return { x: p.x, y: p.y, ...placedSize(i, p.rotated) };
  });
  const rest = items.filter(i => n.unplaced.includes(i.id)).map(i => ({ ...i, canRotate: true }));
  const turned = nestRects(rest, { gap, margin, keepOuts: [...keepOuts, ...placed], board: size });
  if (!turned.placements.length) return n;
  const order = new Map(items.map((it, i) => [it.id, i]));
  return {
    ...n,
    placements: [...n.placements, ...turned.placements].sort((a, b) => order.get(a.id)! - order.get(b.id)!),
    unplaced: turned.unplaced,
  };
}

/** The extent of the placed parts, plus the margin: what a fitted board is cut to. */
export function usedSize(n: NestResult, items: { id: string; w: number; h: number }[], margin: number, fixed: Rect[]) {
  const rects = [
    ...n.placements.map(p => {
      const i = items.find(x => x.id === p.id)!;
      return { x: p.x, y: p.y, ...placedSize(i, p.rotated) };
    }),
    ...fixed,
  ];
  return {
    w: Math.max(2 * margin, ...rects.map(r => r.x + r.w + margin)),
    h: Math.max(2 * margin, ...rects.map(r => r.y + r.h + margin)),
  };
}

/** The machine's long axis is X. */
export const wideMachine = (m: { w: number; h: number }) => m.w >= m.h;
export const fitsAsIs = (m: { w: number; h: number }, b: { w: number; h: number }) => b.w <= m.w + EPS && b.h <= m.h + EPS;

/** Up to whole mm, but never rounded past the machine it fits on. */
export function wholeMm(b: { w: number; h: number }, machine?: { w: number; h: number }) {
  const up = { w: ceilMm(b.w), h: ceilMm(b.h) };
  if (!machine || fitsMachine(machine, up.w, up.h) || !fitsMachine(machine, b.w, b.h)) return up;
  const [mw, mh] = fitsAsIs(machine, b) ? [machine.w, machine.h] : [machine.h, machine.w];
  return { w: Math.min(up.w, Math.max(b.w, Math.floor(mw))), h: Math.min(up.h, Math.max(b.h, Math.floor(mh))) };
}

/**
 * Fit a board to its parts on this machine: lying with its long side along the machine's long axis. Too big either way:
 * nested on the work area, the board cut to what's on it, and the parts left over `unplaced`.
 */
export function fitOnMachine(
  items: { id: string; w: number; h: number }[],
  gap: number,
  margin: number,
  fixed: Rect[],
  machine: { w: number; h: number }
): NestResult {
  const area = (n: NestResult) =>
    n.placements.reduce((a, p) => a + items.find(i => i.id === p.id)!.w * items.find(i => i.id === p.id)!.h, 0);
  const straight = fitCompact(items, gap, margin, fixed);
  const turned = fixed.length || !items.length ? undefined : turnedBack(fitCompact(turnedItems(items), gap, margin, fixed));
  const lying = (n: NestResult) => n.board.w >= n.board.h === wideMachine(machine) || n.board.w === n.board.h;
  const fits = [straight, ...(turned ? [turned] : [])].filter(n => fitsAsIs(machine, n.board));
  if (fits.length) return fits.find(lying) ?? fits[0]!;
  const on = (its: typeof items) => nestOnSize(its, machine, gap, margin, fixed);
  const options = [on(items), ...(fixed.length ? [] : [turnedBack(on(turnedItems(items)))])];
  const best = options.reduce((a, b) => (area(b) > area(a) ? b : a));
  const board = usedSize(best, items, margin, fixed);
  const total = items.reduce((a, i) => a + i.w * i.h, 0);
  return { ...best, board, yield: total && area(best) / (board.w * board.h) };
}
