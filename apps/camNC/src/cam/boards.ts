import type { FlipRegistration } from '@wbcnc/cam';
import {
  boardGap,
  boardLabel,
  boardNameProblem,
  changesCutBoard,
  cutLabel,
  defaultMargin,
  defaultMaterial,
  defaultStickout,
  fixtureCount,
  holdDownOf,
  holdSettingsOf,
  isCut,
  kDefaultTabs,
  kRetentionLabels,
  kTabWeb,
  nutAboveOf,
  physicalSheetIdOf,
  startOverBoard,
  stockTopOf,
  type BedSpot,
  type BoardCut,
  type BoardLayout,
  type PartPosition,
  type Retention,
} from '@wbcnc/cam/board';
import type { HoldPoint } from '@wbcnc/cam/holdPoints';
import type { NestResult, RotationPolicy } from '@wbcnc/cam/nest';
import { simplifyLoops, type Fixture, type SettlePart } from '@wbcnc/cam/settle';
import type { HoldHardware } from '@wbcnc/cam-settings';
import type { BoardRequest, CamPartInfo, Outline2D } from './camTypes';
import type { MaterialKey } from './planSettings';
import { holeChoicesForPart, type HoleChoices } from './holeChoices';
import { fixtureOf, holdPointOf } from './boards/fixtures';
import { placedRect } from './boards/placement';
import { letter, onlyFor, thicknessKey } from './boards/keys';
import { edgeNote, freezeSpacing, spacingProblem } from './boards/spacing';

export {
  boardGap,
  boardLabel,
  boardNameProblem,
  changesCutBoard,
  cutLabel,
  defaultMargin,
  defaultMaterial,
  defaultStickout,
  edgeNote,
  fixtureCount,
  fixtureOf,
  freezeSpacing,
  holdDownOf,
  holdPointOf,
  holdSettingsOf,
  isCut,
  kDefaultTabs,
  kRetentionLabels,
  kTabWeb,
  nutAboveOf,
  physicalSheetIdOf,
  placedRect,
  spacingProblem,
  startOverBoard,
  stockTopOf,
  type BedSpot,
  type BoardCut,
  type BoardLayout,
  type PartPosition,
  type Retention,
  type RotationPolicy,
};

export interface StockBoardV1 {
  id: string;
  thickness: number;
  w: number;
  h: number;
  /** How many of these boards there are; undefined = as many as needed. */
  quantity?: number;
}

export interface BoardV1 {
  id: string;
  /** Physical stock generation; the logical board id and all CAD references survive replacement. */
  physicalSheetId?: string;
  /** A, B, C … in the order the boards were made, or a name the user gave it. */
  name: string;
  thickness: number;
  material: MaterialKey;
  /** Fit the board to its parts, or a fixed size (e.g. from the stock list). */
  size: { fit: true } | { fit: false; w: number; h: number };
  /** What keeps the parts in place once their outlines are cut. */
  retention: Retention;
  /** With tabs: stop at each tab at the machine, a guided program removes them. */
  guidedTabs?: boolean;
  /** Tape under the board. */
  taped?: boolean;
  /** Where the board is clamped or screwed, as the user placed them. None: tape, or held down by hand. */
  fixtures?: Fixture[];
  tabs: { width: number; height: number; minCount: number };
  /** Free border inside the board edge, mm; default bit + 2, with tabs bit + 3.5 (`defaultMargin`). */
  margin?: number;
  /** Space between parts, mm; default bit + 4, with tabs 2 × bit + 3.5 (`boardGap`). */
  gap?: number;
  /** Part rotation policy during nesting; omitted means `'grain'` (0° / 180°). */
  rotation?: RotationPolicy;
  /** Allow nesting smaller parts inside parent through-holes; omitted defaults from tape / retention. */
  allowInHole?: boolean;
  /** Stock thickness measured at the machine; default the parts' thickness. */
  measuredThickness?: number;
  /** Bodies on this board, as instance ids (see `instancesOf`). */
  items: string[];
  /**
   * The parts' undersides, after turning the board over: how it lines up then. Default: re-align with the camera
   * when a part has features underneath.
   */
  flip?: FlipRegistration | 'off';
  /** Pin diameter for a flip on dowel pins, mm (default 6). */
  dowelDiameter?: number;
  /** Per body (instance id): tabs the user dragged into place, part frame (as laid flat), mm. Unset: picked. */
  tabsAt?: Record<string, { x: number; y: number }[]>;
  /** References retained after a CAD boundary disappears, until the user repairs the affected tabs. */
  designIssues?: Record<string, string>;
  /** Bodies the user put on this board by hand: auto-fill leaves them here. */
  pinned?: string[];
  /**
   * Bodies on this board's list that the user dragged off it, onto the table: not nested and not cut, until they are put on
   * a board again. Where each lies: its upper left corner, on the table (mm, Y down, see `layoutTable`).
   */
  setAside?: Record<string, PartPosition>;
  /**
   * Where the parts are, and the board's size when fitted: stored, so nothing moves unless asked to. Nesting only fills in
   * bodies that have no spot here.
   */
  layout?: BoardLayout;
  /**
   * Where the board lies on the bed, set at the machine (dragging the outline): the machine X/Y of its XY zero (lower
   * left corner), side A and, turned over, side B. Loading one of its programs puts the program there again.
   */
  bed?: { a?: BedSpot; b?: BedSpot };
  /**
   * What of the board is cut, recorded at the machine: when cutting began and which of its programs ran (queue entry
   * keys). Once cut, its layout and holds are locked (the wood is cut that way) until "Start over".
   */
  cut?: BoardCut;
}

/** One body to cut: the k-th of a group of identical bodies. */
export interface PartInstance {
  /** Permanent native through-hole identities, in the same order as its source polygons. */
  holeIds?: string[];
  /** Has features on its underside: needs the board turned over for a second side. */
  needsFlip?: boolean;
  id: string;
  partId: string;
  name: string;
  size: [number, number, number];
  thickness: number;
  /** Its outlines and holes as laid flat, simplified: what fixtures keep clear of. Unknown: its rectangle. */
  outline?: Pick<SettlePart, 'outer' | 'holes'>;
  /** Exact outlines and holes as laid flat, for true-shape nesting and UI rendering. */
  shape?: { outer: Outline2D; holes: Outline2D };
}

export interface BoardNest extends NestResult {
  /** The physical stock must fit, even when all its retained parts fit inside the work area. */
  machineFits?: boolean;
  gap: number;
  margin: number;
  /** The job's bit, mm: what the fixtures' clearances go by. */
  bit: number;
  /** Where the board is screwed or clamped: `board.fixtures`, in the same order. */
  holds: HoldPoint[];
  /** The bit's stick-out below the collet nut, mm, and how low the nut gets over the board on the deepest cut. */
  stickout: number;
  nutAbove: number;
}

export interface NestOptions {
  /** Native CAD edits keep placements. Uncut fitted boards may grow; fixed boards and geometric conflicts need repair. */
  preserveLayout?: boolean;
  /** Only where the parts go, no hold points. */
  holds?: boolean;
  stickout?: number;
  hardware?: HoldHardware;
  /**
   * The machine's work area (X × Y, mm): a board fitted to its parts stays within it and lies with its long side along
   * the machine's long axis. Parts that don't fit then are `unplaced` (see `keepWithinMachine`).
   */
  machine?: { w: number; h: number };
}

export interface SettleOptions extends NestOptions {
  /** How hard to look: less while a fixture is being dragged. */
  budget?: number;
}

export interface MissingPart {
  id: string;
  name: string;
  board: string;
}

/**
 * A cut board with a copy of this part, if any. A choice for all of a part's copies would change the program that was
 * cut there, which then no longer counts as cut.
 */
export function cutBoardWith<B extends Pick<BoardV1, 'cut' | 'items'>>(boards: B[], instances: PartInstance[], partId: string) {
  const copies = new Set(instances.filter(i => i.partId === partId).map(i => i.id));
  return boards.find(b => isCut(b) && b.items.some(item => copies.has(item)));
}

/** Simplified once per part: fixtures are checked against it while they're dragged. */
const kOutlines = new WeakMap<CamPartInfo, Pick<SettlePart, 'outer' | 'holes'>>();
function outlineOf(part: CamPartInfo) {
  let known = kOutlines.get(part);
  if (!known) kOutlines.set(part, (known = { outer: simplifyLoops(part.shape.outlines), holes: simplifyLoops(part.shape.holes) }));
  return known;
}

export function instancesOf(parts: CamPartInfo[], milled: (partId: string) => boolean): PartInstance[] {
  return (
    parts
      // 3D parts default to not milled (camQueries); milling one anyway is the user's call.
      .filter(p => milled(p.id))
      .flatMap(p =>
        p.names.map((name, k) => ({
          id: `${p.id}#${k}`,
          partId: p.id,
          name,
          size: p.size,
          thickness: p.thickness,
          needsFlip: p.summary.needsFlip,
          ...(p.holeIds && { holeIds: p.holeIds }),
          outline: outlineOf(p),
          shape: { outer: p.shape.outlines, holes: p.shape.holes },
        }))
      )
  );
}

export function newBoard(
  boards: BoardV1[],
  thickness: number,
  material: MaterialKey,
  items: string[] = [],
  id: string = crypto.randomUUID()
): BoardV1 {
  const used = new Set(boards.map(b => b.name));
  let i = 0;
  while (used.has(letter(i))) i++;
  return {
    id,
    name: letter(i),
    thickness: thicknessKey(thickness),
    material,
    size: { fit: true },
    retention: 'tabs',
    tabs: kDefaultTabs,
    items,
  };
}

/**
 * Keep the user's boards in sync with the parts to mill: drop bodies that are gone (or not milled any more), put new
 * ones on the first board of their thickness (making one if needed). Empty boards stay until deleted (the user may
 * be about to drag parts onto them).
 */
export function reconcileBoards(
  boards: BoardV1[] | undefined,
  instances: PartInstance[],
  material: MaterialKey,
  { preserveReferences = false } = {}
): BoardV1[] {
  const byId = new Map(instances.map(i => [i.id, i]));
  let out = (boards ?? []).map(b => {
    const items = preserveReferences
      ? [...b.items]
      : b.items.filter(id => byId.get(id)?.thickness !== undefined && thicknessKey(byId.get(id)!.thickness) === b.thickness);
    const held = { ...b, items };
    const pins = b.pinned ? { ...held, pinned: b.pinned.filter(id => items.includes(id)) } : held;
    const kept = b.setAside ? { ...pins, setAside: onlyFor(b.setAside, items) } : pins;
    if (!b.layout) {
      return kept.cut ? startOverBoard(kept) : kept;
    }
    return { ...kept, layout: { ...b.layout, at: onlyFor(b.layout.at, items) } };
  });
  const placed = new Set(out.flatMap(b => b.items));
  for (const inst of instances) {
    if (placed.has(inst.id)) continue;
    const t = thicknessKey(inst.thickness);
    const board = out.find(b => b.thickness === t);
    if (board) board.items.push(inst.id);
    else out = [...out, newBoard(out, t, defaultMaterial(t, material), [inst.id], `auto-${t}mm`)];
  }
  return out;
}

/** The board's second side: as chosen, else re-align with the camera when a part on it has features underneath. */
export function flipOf(board: BoardV1, instances: PartInstance[]): FlipRegistration | 'off' {
  if (board.flip) return board.flip;
  return instances.some(i => board.items.includes(i.id) && i.needsFlip) ? 'camera' : 'off';
}

export function boardRequest(
  board: BoardV1,
  nest: BoardNest,
  instances: PartInstance[],
  hold: { skin?: number; holes?: HoleChoices; leaveOut?: readonly string[] } = {}
): BoardRequest {
  const byId = new Map(instances.map(i => [i.id, i]));
  const excluded = new Set([...(nest.unplaced ?? []), ...(hold.leaveOut ?? [])]);
  return {
    id: board.id,
    name: board.name,
    w: nest.board.w,
    h: nest.board.h,
    thickness: board.thickness,
    stockTop: stockTopOf(board),
    holdDown: holdDownOf(board),
    clearHoles: true,
    ...(board.taped && { taped: true }),
    holdPoints: nest.holds,
    tabs: board.tabs,
    ...(flipOf(board, instances) !== 'off' && {
      flip: { registration: flipOf(board, instances) as FlipRegistration, dowelDiameter: board.dowelDiameter },
    }),
    ...(hold.skin !== undefined && { skin: hold.skin }),
    parts: nest.placements
      .filter(p => nest.machineFits !== false && !excluded.has(p.id))
      .map(p => {
        const source = byId.get(p.id)!;
        const holes = holeChoicesForPart(source, hold.holes?.[source.partId]);
        return {
          id: p.id,
          partId: source.partId,
          name: source.name,
          x: p.x,
          y: p.y,
          rotated: p.rotated,
          ...(p.angleDeg !== undefined && { angleDeg: p.angleDeg }),
          ...(p.inHoleOf !== undefined && { inHoleOf: p.inHoleOf }),
          ...(board.tabsAt?.[p.id]?.length && { tabsAt: board.tabsAt[p.id] }),
          ...(holes && { holes }),
        };
      }),
  };
}

export {
  boardSizeLabel,
  fixtureAt,
  holdVerdict,
  holdsSurroundWork,
  keepFixturesClear,
  keepWithinMachine,
  layoutChange,
  missingParts,
  nestBoard,
  nudgeFixtures,
  relayoutBoard,
  resizedBoard,
  respaceBoard,
  settleBoard,
  settleInputOf,
  suggestFixtures,
  tightestSide,
  withLayout,
} from './boards/nest';
export { layoutSummary } from './boards/summary';
export { dropPart, notAside, restoreBoards, rotatePart, setAsidePart, spotFree, type PartDrop } from './boards/partDrop';
export { autoFillFromStock, withinMachine } from './boards/autoFill';
