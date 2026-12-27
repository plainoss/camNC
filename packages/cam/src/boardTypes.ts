import type { PartFeatures } from './features';
import type { DowelSpec } from './flip';
import type { Vec3 } from './geom';
import type { HoldPoint } from './holdPoints';
import type { HoleChoice, TabSettings } from './toolpaths';
import type { BoardCarving } from './vcarve';

/**
 * How the parts are held while cutting. `tabs` / `tabs-guided`: tabs into stock that reaches the board's edge (removed
 * by hand, or by a guided program). `skin`: every outline stops a skin above the board's bottom, and the parts are cut
 * free one at a time at the machine. `fixture-tape`: a skin on a taped board: every outline stops a thin layer above the
 * bottom, cut for all parts together at the very end. `none`: nothing holds them once cut. How the board itself is held:
 * `BoardSpec.holdPoints` (screws or clamps), `BoardSpec.taped`, or by hand.
 */
export type HoldDown = 'fixture-tape' | 'tabs' | 'tabs-guided' | 'skin' | 'none';

/** Hold-downs that leave a layer under every part and cut it for all parts together at the end. */
export const releasesAtEnd = (holdDown: HoldDown) => holdDown === 'skin' || holdDown === 'fixture-tape';

export interface BoardPart {
  /** Unique on the board (one per body: two identical shelves are two parts). */
  id: string;
  name: string;
  features: PartFeatures;
  /**
   * With a side B: the part's underside as side B cuts it (see `sideBSpec`), so tabs and skins keep clear of its pockets.
   */
  underside?: PartFeatures;
  /** Part size laid flat (before turning). */
  size: Vec3;
  /**
   * Tabs the user placed, part frame (as laid flat, before turning), mm: used instead of picked ones, each moved onto
   * the bit's path round the outline.
   */
  tabsAt?: { x: number; y: number }[];
  /** With the board's `clearHoles`: the user's choice per through hole, over what its size and time would pick. */
  holes?: Record<number, HoleChoice>;
  /** Lower left corner on the board, whether the part is turned, and optional enclosing parent part id. */
  x: number;
  y: number;
  rotated: boolean;
  angleDeg?: number;
  inHoleOf?: string;
}

export interface BoardSpec {
  id: string;
  name: string;
  w: number;
  h: number;
  thickness: number;
  holdDown: HoldDown;
  /** Skin parts get their walls trimmed by the cut-free lap. Not for a board that's turned over before that lap. */
  finishWallsAtRelease?: boolean;
  tabs?: TabSettings;
  /**
   * Turn the whole board (counterclockwise, degrees) about its lower left corner, the XY zero: aligning to a board that
   * lies slightly askew on the bed is built into the program.
   */
  rotationDeg?: number;
  /** Z of the stock top if thicker than the parts (allowance or measured); default the board thickness. */
  stockTop?: number;
  parts: BoardPart[];
  /** Clear the piece in the middle of a through hole where that's quick, and report what happens to each (`holeMiddles`). */
  clearHoles?: boolean;
  /** A flip on dowel pins: side A drills the pin holes (board and spoilboard) before anything else. */
  dowels?: DowelSpec;
  /** Tape under the board: all of it stays put, whatever the hold points. */
  taped?: boolean;
  /**
   * Bottom skin thickness, mm (default 1): for the `skin` hold-down, and the layer left on the tape for `fixture-tape`.
   */
  skin?: number;
  /**
   * Where the board is screwed or clamped down. Empty: nothing fastens it, the user holds it down. Not given: held at
   * its edges (a fence, a fixture).
   */
  holdPoints?: HoldPoint[];
  /** Artwork V-carved into the top, before any part is cut: the board is still whole. */
  carvings?: BoardCarving[];
}
