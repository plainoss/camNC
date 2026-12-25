import { readGcode } from './analyze';
import { toolProgramKey } from './toolIdentity';
import { pocketOperationClashes } from './boardEntrySafety';
import { finalizePlan } from './finalizePlan';
import { geometryTolerances } from './accuracy';
import { openPocketRegion, type PartFeatures } from './features';
import { dowelOperations, partRect, sideBTransform, type DowelSpec } from './flip';
import { toGcode } from './gcode';
import { normalizeAngleDeg, rotatedBox, toPlacementFields } from './nest';
import { boardToPart, kDefaultSkin, planTabs } from './tabPlan';
import type { Vec3 } from './geom';
import type { BottomLayer, HoldOptions } from './hold';
import { holdBox, holdClashes, holdHeight, type HoldPoint } from './holdPoints';
import { estimateProgramTime } from './timing';
import {
  camPart,
  DEFAULT_SETTINGS,
  DEFAULT_TABS,
  fluteWarnings,
  type CamSettings,
  type HoleChoice,
  type HoleMiddle,
  type OutlineNotches,
  type Operation,
  type PartCam,
  type TabSettings,
} from './toolpaths';
import { CamInputError } from './validation';
import { progressOver, type OnProgress } from './progress';
import { carvingOperations, carvingWork, type BoardCarving } from './vcarve';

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

/** What holds the stock, for the hold checks: the hold points (none: nothing), the tape, or (neither) the board's edge. */
export function holdOptionsOf(
  board: Pick<BoardSpec, 'holdDown' | 'holdPoints'> & Partial<Pick<BoardSpec, 'parts' | 'h' | 'stockTop' | 'taped'>>,
  settings: Partial<CamSettings> = {}
): HoldOptions {
  const layer =
    board.parts && board.h !== undefined ? bottomLayer({ parts: board.parts, h: board.h, stockTop: board.stockTop }, settings) : undefined;
  return {
    ...(board.holdPoints && { points: board.holdPoints.map(p => ({ x: p.x, y: p.y })) }),
    ...(layer && { layer }),
    ...((board.taped || board.holdDown === 'fixture-tape') && { taped: true }),
  };
}

/**
 * What the pockets of both sides leave of the board's bottom, where tabs and skins are (see `BottomLayer`). Open pockets
 * count as far past the outline as the largest bit runs them. Undefined without any pocket.
 */
function bottomLayer(board: Pick<BoardSpec, 'parts' | 'h' | 'stockTop'>, settings: Partial<CamSettings>): BottomLayer | undefined {
  type Area = { loops: { x: number; y: number }[][]; x0: number; y0: number; x1: number; y1: number; from: number; to: number };
  const areas: Area[] = [];
  const ext = Math.max(...(settings.tools ?? DEFAULT_SETTINGS.tools).map(t => t.diameter)) / 2 + 1;
  const add = (features: PartFeatures, toBoard: (q: Vec3) => Vec3, cut: (floorZ: number) => { from: number; to: number }) => {
    // A slope's steps cut where its floor doesn't: past the floor's edge, as deep as each step.
    const steps = (features.terraces ?? []).map(terrace => ({ floorZ: terrace.z, strictRegion: terrace.strictRegion }));
    for (const pocket of [...features.pockets, ...steps]) {
      const loops = openPocketRegion(
        features.outlines,
        pocket,
        ext,
        geometryTolerances(settings.geometryTolerance, settings.sourceTolerance)
      ).map(loop =>
        loop.map(q => {
          const [x, y] = toBoard([q.x, q.y, 0]);
          return { x, y };
        })
      );
      const pts = loops.flat();
      if (!pts.length) continue;
      areas.push({
        loops,
        x0: Math.min(...pts.map(q => q.x)),
        y0: Math.min(...pts.map(q => q.y)),
        x1: Math.max(...pts.map(q => q.x)),
        y1: Math.max(...pts.map(q => q.y)),
        ...cut(pocket.floorZ),
      });
    }
  };
  for (const part of board.parts) {
    add(
      part.features,
      q => partToBoard(part, q),
      to => ({ from: 0, to })
    );
    if (!part.underside) continue;
    // Where side B cuts it, turned back to how side A lies: board y -> H - y, and a floor at Z in side B's frame leaves
    // everything above stockTop - Z. Its features' depths are measured from the stock's top, whatever the stock.
    const r = partRect(part);
    const t = sideBTransform(normalizeAngleDeg(part.angleDeg, part.rotated));
    const { angleDeg: _, ...rest } = part;
    void _;
    const turned = { ...rest, y: board.h - r.y - r.h, ...toPlacementFields(t.angleDeg, part.inHoleOf) };
    const stockTop = board.stockTop ?? part.underside.thickness;
    add(
      part.underside,
      q => {
        const [x, y, z] = partToBoard(turned, q);
        return [x, board.h - y, z];
      },
      floorZ => ({ from: stockTop - floorZ, to: Infinity })
    );
  }
  if (!areas.length) return undefined;
  return p => {
    let from = 0,
      to = Infinity;
    for (const a of areas) {
      if (p.x < a.x0 || p.x > a.x1 || p.y < a.y0 || p.y > a.y1 || !insideLoops(p, a.loops)) continue;
      from = Math.max(from, a.from);
      to = Math.min(to, a.to);
    }
    return { from, to };
  };
}

/** Inside loops (outer and holes, either way round), by crossing parity. */
function insideLoops(p: { x: number; y: number }, loops: { x: number; y: number }[][]) {
  let c = false;
  for (const poly of loops)
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i]!,
        b = poly[j]!;
      if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) c = !c;
    }
  return c;
}

/**
 * Clearance heights of a board's programs: rapids and retract links pass above the stock and tallest hold, wherever
 * they go (and wherever the machine starts from), by the configured heights.
 */
function aboveHolds(
  board: Pick<BoardSpec, 'holdPoints'>,
  stockTop: number,
  settings: Partial<CamSettings>
): Pick<PartCam, 'safeZ' | 'retractZ'> {
  const top = stockTop + Math.max(0, ...(board.holdPoints ?? []).map(holdHeight));
  return {
    safeZ: top + (settings.safeHeight ?? DEFAULT_SETTINGS.safeHeight),
    retractZ: top + (settings.retractHeight ?? DEFAULT_SETTINGS.retractHeight),
  };
}

/**
 * Holds in the way of a job's programs, every move as the G-code has it: cuts, links, rapids and the way back to X0 Y0.
 * `turned`: a program for the board turned over, whose holds are back in the same spots on the wood (x, H - y on the
 * bed). The board may lie askew, turned over at its own angle: back to the holds' frame first.
 */
export function jobHoldClashes(
  board: Pick<BoardSpec, 'h' | 'rotationDeg' | 'holdPoints'> & { sideBRotationDeg?: number },
  stockTop: number,
  programs: { gcode: string; diameter: number; turned?: boolean }[]
): HoldPoint[] {
  const holds = board.holdPoints ?? [];
  if (!holds.length) return [];
  const backA = rotateAboutOrigin(-(board.rotationDeg ?? 0));
  const backB = rotateAboutOrigin(-(board.sideBRotationDeg ?? board.rotationDeg ?? 0));
  const paths = programs.map(p => {
    // The first move only says where the machine goes: it starts wherever it is, and goes straight up.
    const moves = readGcode(p.gcode).slice(1);
    const back = p.turned ? backB : backA;
    return {
      turned: !!p.turned,
      cut: { r: p.diameter / 2, pts: moves.length ? [back(moves[0]!.from), ...moves.map(m => back(m.to))] : [] },
    };
  });
  const asLaid = paths.filter(p => !p.turned).map(p => p.cut);
  const turned = paths.filter(p => p.turned).map(p => p.cut);
  return holds.filter(
    h =>
      holdClashes([h], asLaid, stockTop).length > 0 ||
      holdClashes([{ ...h, y: board.h - h.y, ...(h.dir && { dir: { x: h.dir.x, y: -h.dir.y } }) }], turned, stockTop).length > 0
  );
}

/**
 * Holds sitting on a part, inside its outline: no cut comes near one in the middle of a part, so `jobHoldClashes` can't
 * see it, but it goes through the finished part.
 */
export function holdsOnParts(board: Pick<BoardSpec, 'parts' | 'holdPoints'>): HoldPoint[] {
  return (board.holdPoints ?? []).filter(h => {
    const b = holdBox(h);
    const pts = [
      { x: h.x, y: h.y },
      { x: b.x, y: b.y },
      { x: b.x + b.w, y: b.y },
      { x: b.x, y: b.y + b.h },
      { x: b.x + b.w, y: b.y + b.h },
    ];
    return board.parts.some(part => {
      // On the piece in a hole's middle: not on the part. Its cuts are checked like any other (`holdClashes`).
      const holes = part.features.throughHoles.map(loop =>
        loop.map(q => {
          const [x, y] = partToBoard(part, [q.x, q.y, 0]);
          return { x, y };
        })
      );
      const region = [
        ...part.features.outlines.map(loop =>
          loop.map(q => {
            const [x, y] = partToBoard(part, [q.x, q.y, 0]);
            return { x, y };
          })
        ),
        ...holes,
      ];
      return pts.some(p => insideLoops(p, region));
    });
  });
}

/** The through holes of a part with a hold point on the piece in their middle. */
function screwedHoles(part: BoardPart, points: HoldPoint[]) {
  const holes = new Set<number>();
  part.features.throughHoles.forEach((loop, i) => {
    const onBoard = loop.map(q => {
      const [x, y] = partToBoard(part, [q.x, q.y, 0]);
      return { x, y };
    });
    if (points.some(h => insideLoops(h, [onBoard]))) holes.add(i);
  });
  return holes;
}

/** Tabs for hold-downs that use them. */
export const usesTabs = (holdDown: HoldDown) => holdDown === 'tabs' || holdDown === 'tabs-guided';

/** Part coordinates (0..w, 0..h, laid flat) to board coordinates. */
export function partToBoard(p: Pick<BoardPart, 'x' | 'y' | 'rotated' | 'angleDeg' | 'size'>, q: Vec3): Vec3 {
  const a = normalizeAngleDeg(p.angleDeg, p.rotated);
  if (a === 0) return [p.x + q[0], p.y + q[1], q[2]];
  if (a === 90) return [p.x + p.size[1] - q[1], p.y + q[0], q[2]];
  if (a === 180) return [p.x + p.size[0] - q[0], p.y + p.size[1] - q[1], q[2]];
  if (a === 270) return [p.x + q[1], p.y + p.size[0] - q[0], q[2]];
  const box = rotatedBox(p.size[0], p.size[1], a);
  const rad = (a * Math.PI) / 180;
  const c = Math.cos(rad),
    s = Math.sin(rad);
  return [p.x + (q[0] * c - q[1] * s) - box.minX, p.y + (q[0] * s + q[1] * c) - box.minY, q[2]];
}

/** Transform a closed polygon loop from part-local coordinates into board coordinates. */
export function partPolygonToBoard(
  part: Pick<BoardPart, 'x' | 'y' | 'rotated' | 'angleDeg' | 'size'>,
  loop: readonly (readonly [number, number])[]
): [number, number][];
export function partPolygonToBoard(
  part: Pick<BoardPart, 'x' | 'y' | 'rotated' | 'angleDeg' | 'size'>,
  loop: readonly { x: number; y: number }[]
): { x: number; y: number }[];
export function partPolygonToBoard(
  part: Pick<BoardPart, 'x' | 'y' | 'rotated' | 'angleDeg' | 'size'>,
  loop: readonly (readonly [number, number] | { x: number; y: number })[]
): ([number, number] | { x: number; y: number })[] {
  return loop.map(pt => {
    if ('x' in pt) {
      const [x, y] = partToBoard(part, [pt.x, pt.y, 0]);
      return { x, y };
    }
    const [x, y] = partToBoard(part, [pt[0], pt[1], 0]);
    return [x, y];
  });
}

/** Rotation about X0 Y0, counterclockwise. */
export function rotateAboutOrigin(deg: number): (q: Vec3) => Vec3 {
  if (!deg) return q => q;
  const a = (deg * Math.PI) / 180,
    c = Math.cos(a),
    s = Math.sin(a);
  return q => [q[0] * c - q[1] * s, q[0] * s + q[1] * c, q[2]];
}

/** Placement moves cutting-transition evidence into the same frame as its actual toolpath. */
export function transformOperation(operation: Operation, transform: (point: Vec3) => Vec3): Operation {
  return {
    ...operation,
    ...(operation.pocketTransition && {
      pocketTransition: {
        ...operation.pocketTransition,
        region: operation.pocketTransition.region.map(loop =>
          loop.map(point => {
            const [x, y] = transform([point.x, point.y, 0]);
            return { x, y };
          })
        ),
        ...(operation.pocketTransition.retainedSolid && {
          retainedSolid: operation.pocketTransition.retainedSolid.map(loop =>
            loop.map(point => {
              const [x, y] = transform([point.x, point.y, 0]);
              return { x, y };
            })
          ),
        }),
      },
    }),
    ...(operation.finishAtRelease && {
      finishAtRelease: {
        loop: operation.finishAtRelease.loop.map(transform),
        approach: transform(operation.finishAtRelease.approach),
      },
    }),
    passes: operation.passes.map(pass => ({
      ...pass,
      pts: pass.pts.map(transform),
      ...(pass.cuttingTransition && {
        cuttingTransition: {
          ...pass.cuttingTransition,
          from: transform(pass.cuttingTransition.from),
          to: transform(pass.cuttingTransition.to),
        },
      }),
    })),
  };
}

const kFeatureOrder = { pocket: 0, hole: 1, outline: 2 } as const;

/**
 * About how long planning a part's toolpaths takes, in milliseconds on a fast laptop: it grows with the points of its
 * outlines, holes and pockets. Only good for weighing the steps of a plan against each other.
 */
export function partWork(features: PartFeatures): number {
  const loops = [...features.outlines, ...features.throughHoles, ...features.pockets.flatMap(pocket => pocket.strictRegion)];
  return 5 + 0.25 * loops.reduce((sum, loop) => sum + loop.length, 0);
}

/** The work of `camBoard`: its parts, its carvings, and the checks over the parts once they are laid out. */
export function boardWork(board: Pick<BoardSpec, 'parts' | 'carvings'>) {
  const parts = board.parts.reduce((sum, part) => sum + partWork(part.features), 0);
  return { parts, carvings: (board.carvings ?? []).reduce((sum, carving) => sum + carvingWork(carving), 0), checks: 0.5 * parts };
}

/**
 * One program for a whole board: operations grouped by bit (smallest first, so the swap happens once per bit), and
 * per bit inner features (pockets, holes) of every part before any outline, so no part comes loose while others are
 * still cut (with a skin or tape layer: every bit's inner features before any outline). Parts follow each other
 * nearest-first.
 */
export function camBoard(board: BoardSpec, settings: Partial<CamSettings>, onProgress?: OnProgress): PartCam {
  // Weighing the carvings takes a few offsets each: only when someone is watching.
  const work = onProgress ? boardWork(board) : { parts: 0, carvings: 0, checks: 0 };
  const progress = progressOver(onProgress, work.parts + work.carvings + work.checks);
  const tabs = usesTabs(board.holdDown) ? (board.tabs ?? DEFAULT_TABS) : false;
  const stockTop = board.stockTop ?? board.thickness;
  const turn = rotateAboutOrigin(board.rotationDeg ?? 0);
  const warnings: string[] = [];
  type OpsEntry = { op: Operation; part: BoardPart; index: number; waitForChildren?: Set<string> };
  const ops: OpsEntry[] = [];
  const holeMiddles: HoleMiddle[] = [];
  const outlineNotches: OutlineNotches[] = [];
  const partOutlinesBoard = new Map<string, { x: number; y: number }[][]>();
  const partHolesBoard = new Map<string, { x: number; y: number }[][]>();
  for (const part of board.parts) {
    partOutlinesBoard.set(
      part.id,
      part.features.outlines.map(loop => partPolygonToBoard(part, loop))
    );
    partHolesBoard.set(
      part.id,
      part.features.throughHoles.map(loop => partPolygonToBoard(part, loop))
    );
  }
  const occupiedMap = new Map<string, Set<number>>();
  const holeChildrenMap = new Map<string, Set<string>>();
  const neighborHolesMap = new Map<string, { parentId: string; loop: { x: number; y: number }[] }[]>();
  for (const parent of board.parts) {
    const holes = partHolesBoard.get(parent.id) ?? [];
    if (!holes.length) continue;
    for (const child of board.parts) {
      if (child.id === parent.id) continue;
      const childPts = (partOutlinesBoard.get(child.id) ?? []).flat();
      if (!childPts.length) continue;
      holes.forEach((holeLoop, holeIndex) => {
        if (!childPts.every(pt => insideLoops(pt, [holeLoop]))) return;
        let occ = occupiedMap.get(parent.id);
        if (!occ) occupiedMap.set(parent.id, (occ = new Set()));
        occ.add(holeIndex);
        const hk = `${parent.id}:${holeIndex}`;
        let children = holeChildrenMap.get(hk);
        if (!children) holeChildrenMap.set(hk, (children = new Set()));
        children.add(child.id);
        if (child.inHoleOf === parent.id) {
          let nh = neighborHolesMap.get(child.id);
          if (!nh) neighborHolesMap.set(child.id, (nh = []));
          nh.push({ parentId: parent.id, loop: holeLoop });
        }
      });
    }
  }
  // Tabs only where they hold; the others are cut without, and the job is blocked until that's dealt with.
  const holding = tabs
    ? planTabs(board, settings)
    : releasesAtEnd(board.holdDown)
      ? new Map(board.parts.map(p => [p.id, { id: p.id, name: p.name, how: 'skin' as const, tabs: [] }]))
      : undefined;
  const layer = board.skin ?? kDefaultSkin;
  for (const part of board.parts) {
    const h = holding?.get(part.id);
    const own: Partial<CamSettings> =
      h?.how === 'placed' && tabs
        ? { tabs: { ...tabs, centers: h.tabs.map(q => boardToPart(part, q)) } }
        : h?.how === 'skin'
          ? { tabs: false, outlineFloor: layer, outlineFinishAtRelease: board.finishWallsAtRelease }
          : h?.how === 'unheld'
            ? { tabs: false }
            : {};
    const requested: Partial<CamSettings> = { ...settings, tabs, stockTop, ...own };
    // Future holes in a neighbor are not proved cleared stock; protect its complete outer silhouette (except holes enclosing this part).
    const nhEntries = neighborHolesMap.get(part.id) ?? [];
    const pocketNeighborEntries = board.parts
      .filter(other => other.id !== part.id)
      .flatMap(other =>
        (partOutlinesBoard.get(other.id) ?? []).map(outline => ({
          outline,
          holes: nhEntries.filter(e => e.parentId === other.id).map(e => e.loop),
        }))
      );
    const pocketNeighbors = pocketNeighborEntries.map(e => e.outline);
    const neighborHoles = nhEntries.map(e => e.loop);
    const holesPerNeighbor = pocketNeighborEntries.map(e => e.holes);
    const occupiedHoles = occupiedMap.get(part.id);
    // The path budget includes its own source scope; the neighbor's independently declared boundary may also move.
    // An omitted source tolerance keeps this a nominal-feature check, not an independently certified CAD bound.
    const context = {
      ...(pocketNeighbors.length && {
        pocketClashes: (operation: Operation) =>
          pocketOperationClashes(
            operation,
            pocketNeighbors,
            point => partToBoard(part, point),
            (requested.geometryTolerance ?? DEFAULT_SETTINGS.geometryTolerance ?? 0.05) + (requested.sourceTolerance ?? 0),
            neighborHoles,
            holesPerNeighbor
          ),
      }),
      ...(occupiedHoles?.size && { occupiedHoles }),
      ...(board.clearHoles && {
        holeMiddles: {
          choices: part.holes,
          screwed: screwedHoles(part, board.holdPoints ?? []),
          ...(occupiedHoles?.size && { occupied: occupiedHoles }),
          minutes: (operation: Operation) =>
            estimateProgramTime(toGcode({ stockTop, operations: [operation], warnings: [] })).estimatedAutomaticSeconds / 60,
        },
      }),
    };
    const cam = camPart(part.features, requested, context);
    // The usual allowance fits the required gap; more can push the roughing path into a neighbor.
    if (
      (requested.leaveStock ?? 0) > (DEFAULT_SETTINGS.leaveStock ?? 0) &&
      cam.operations.some(
        op =>
          op.feature === 'outline' &&
          pocketOperationClashes(op, pocketNeighbors, point => partToBoard(part, point), 0, neighborHoles, holesPerNeighbor)
      )
    )
      throw new CamInputError([
        {
          field: 'leaveStock',
          message: `${part.name}: the outline cut reaches a neighboring part. Widen the gap or lower the outline wall finish.`,
        },
      ]);
    warnings.push(...cam.warnings.map(w => `${part.name}: ${w}`));
    holeMiddles.push(...(cam.holeMiddles ?? []).map(m => ({ ...m, part: part.id })));
    outlineNotches.push(...(cam.outlineNotches ?? []).map(n => ({ ...n, part: part.id })));
    cam.operations.forEach((op, index) => {
      const holeMatch = op.kind === 'profile' && op.feature === 'hole' ? /^Hole (\d+)$/.exec(op.name) : null;
      const waitForChildren = holeMatch ? holeChildrenMap.get(`${part.id}:${Number(holeMatch[1]) - 1}`) : undefined;
      ops.push({
        op: {
          ...transformOperation(op, q => turn(partToBoard(part, q))),
          name: `${part.name}: ${op.name}`,
          // Names can repeat: the id tells two parts of the same name apart.
          owner: { name: part.name, id: part.id },
        },
        part,
        index,
        ...(waitForChildren?.size && { waitForChildren }),
      });
    });
    progress.done(partWork(part.features));
  }
  // Rounded edges are finished with their own ball or roundover bit, in a stage of their own (below).
  const rounding = (o: OpsEntry) => o.op.tool.shape === 'ball' || o.op.tool.shape === 'roundover';
  const finishing = ops.filter(rounding);
  ops.splice(0, ops.length, ...ops.filter(o => !rounding(o)));
  const diameters = [...new Set(ops.map(o => o.op.tool.diameter))].sort((a, b) => a - b);
  const operations: Operation[] = [];
  // Pin holes first, with the first bit: the board is still whole.
  if (board.dowels) {
    const pins = dowelOperations(board, board.dowels, settings);
    warnings.push(...fluteWarnings(pins, stockTop));
    operations.push(...pins.map(op => transformOperation(op, turn)));
  }
  // Carvings next, also on the whole board: each one's flat bit, then its V-bit.
  for (const carving of board.carvings ?? []) {
    const cost = onProgress ? carvingWork(carving) : 0;
    const carved = carvingOperations(carving, stockTop, settings, progress.step(cost));
    progress.done(cost);
    warnings.push(...carved.flatMap(op => op.warnings ?? []).map(w => `${carving.name}: ${w}`));
    operations.push(...carved.map(op => transformOperation(op, turn)));
  }
  let pos = { x: 0, y: 0 };
  const pendingChildOps = new Map<string, number>();
  for (const entry of ops) {
    if (!entry.waitForChildren) pendingChildOps.set(entry.part.id, (pendingChildOps.get(entry.part.id) ?? 0) + 1);
  }
  const heldHoles: OpsEntry[] = [];
  const childrenReady = (entry: OpsEntry) =>
    !entry.waitForChildren || [...entry.waitForChildren].every(cid => (pendingChildOps.get(cid) ?? 0) === 0);
  const emitEntry = (entry: OpsEntry) => {
    operations.push(entry.op);
    if (!entry.waitForChildren) {
      pendingChildOps.set(entry.part.id, Math.max(0, (pendingChildOps.get(entry.part.id) ?? 0) - 1));
    }
    const last = entry.op.passes.at(-1)?.pts.at(-1);
    if (last) pos = { x: last[0], y: last[1] };
  };
  const flushReadyHeldHoles = (diameter?: number) => {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let i = 0; i < heldHoles.length; i++) {
        const entry = heldHoles[i]!;
        if ((diameter !== undefined && entry.op.tool.diameter !== diameter) || !childrenReady(entry)) continue;
        heldHoles.splice(i, 1);
        emitEntry(entry);
        progressed = true;
        break;
      }
    }
  };
  // Per bit, inner features before outlines. When every part keeps a layer until the end, the inner features of every
  // bit come before any outline: no pocket is cut into a part whose outline is already down to its skin.
  const stages = releasesAtEnd(board.holdDown)
    ? [...diameters.map(d => ({ d, stage: 'inner' as const })), ...diameters.map(d => ({ d, stage: 'outline' as const }))]
    : diameters.flatMap(d => [
        { d, stage: 'inner' as const },
        { d, stage: 'outline' as const },
      ]);
  // Rounded edges with their own bit, while the parts are still held: between the last pocket and the first outline
  // when the flat bit changes there anyway, else first, from the face down, so the job swaps bits once less. One
  // program per rounding bit.
  const lastInner = stages.map(s => s.stage).lastIndexOf('inner');
  const firstRelease = stages.findIndex((s, i) => i > lastInner && s.stage === 'outline');
  // Sloped faces are finished with the ball once every flat bit has cut its steps, before any outline frees a part:
  // the rounds go with them then, the ball is in anyway.
  const afterInner = lastInner + 1;
  const roundsAt = finishing.some(o => o.op.surfaceFinish)
    ? afterInner
    : lastInner >= 0 && firstRelease > lastInner && stages[lastInner]!.d !== stages[firstRelease]!.d
      ? firstRelease
      : 0;
  const pushRounds = () => {
    // Per bit, the rounds before the slopes: they go down from the face, the slopes are finished last.
    for (const key of [...new Set(finishing.map(o => toolProgramKey(o.op.tool)))])
      operations.push(
        ...finishing
          .filter(o => toolProgramKey(o.op.tool) === key)
          .sort((a, b) => Number(!!a.op.surfaceFinish) - Number(!!b.op.surfaceFinish))
          .map(o => o.op)
      );
  };
  for (const [at, { d, stage }] of stages.entries()) {
    if (at === roundsAt) pushRounds();
    {
      const rawGroup = ops.filter(o => o.op.tool.diameter === d && (o.op.feature === 'outline') === (stage === 'outline'));
      const group: OpsEntry[] = [];
      for (const entry of rawGroup) {
        if (!childrenReady(entry)) heldHoles.push(entry);
        else group.push(entry);
      }
      // Nearest part next; a part's own operations keep their order (deeper pockets start at the floor above).
      const left = [...new Set(group.map(o => o.part))];
      while (left.length) {
        const hasPendingParentHole = (p: BoardPart) => heldHoles.some(h => h.part.id === p.id);
        const candidates = left.some(p => !hasPendingParentHole(p)) ? left.filter(p => !hasPendingParentHole(p)) : left;
        let bestPart = candidates[0]!,
          bd = Infinity;
        for (const p of candidates) {
          const c = turn(partToBoard(p, [p.size[0] / 2, p.size[1] / 2, 0]));
          const dd = (c[0] - pos.x) ** 2 + (c[1] - pos.y) ** 2;
          if (dd < bd) {
            bd = dd;
            bestPart = p;
          }
        }
        left.splice(left.indexOf(bestPart), 1);
        const mine = group
          .filter(o => o.part === bestPart)
          .sort((a, b) => kFeatureOrder[a.op.feature] - kFeatureOrder[b.op.feature] || a.index - b.index);
        for (const entry of mine) emitEntry(entry);
        flushReadyHeldHoles(d);
      }
      flushReadyHeldHoles(d);
    }
  }
  if (roundsAt === stages.length) pushRounds();
  for (const d of diameters) flushReadyHeldHoles(d);
  flushReadyHeldHoles();
  const blank = [
    [
      [0, 0, 0],
      [board.w, 0, 0],
      [board.w, board.h, 0],
      [0, board.h, 0],
    ].map(point => {
      const q = turn(point as Vec3);
      return { x: q[0], y: q[1] };
    }),
  ];
  const plan = finalizePlan(
    {
      stockTop,
      operations,
      warnings,
      ...(holding && { holding: [...holding.values()] }),
      ...(holeMiddles.length && { holeMiddles }),
      ...(outlineNotches.length && { outlineNotches }),
      ...aboveHolds(board, stockTop, settings),
    },
    { ...DEFAULT_SETTINGS, ...settings },
    blank
  );
  progress.done(work.checks);
  return plan;
}

/** Bits in the order a board program uses them. */
export const boardBits = (cam: PartCam) => splitByBit(cam).map(program => program.operations[0]!.tool.diameter);

/**
 * Board queue that reuses the bit in the collet: start with boards whose first bit is `startBit` (or the smallest),
 * and after each board pick one that starts with the bit the last one ended with -- preferring one that also ends
 * with it, so the bit stays in for the boards after it too. Stable otherwise.
 */
export function orderBoardQueue<T extends { bits: number[] }>(boards: T[], startBit?: number): T[] {
  const left = [...boards];
  const out: T[] = [];
  let bit = startBit ?? Math.min(...boards.flatMap(b => b.bits.slice(0, 1)));
  while (left.length) {
    const keeps = left.findIndex(b => b.bits[0] === bit && b.bits.at(-1) === bit);
    const i =
      keeps >= 0
        ? keeps
        : Math.max(
            0,
            left.findIndex(b => b.bits[0] === bit)
          );
    const [next] = left.splice(i, 1);
    if (!next) continue;
    out.push(next);
    bit = next.bits.at(-1) ?? bit;
  }
  return out;
}

/**
 * One program per bit, in cutting order. FluidNC can't jog, probe or set Z while a program is paused at M0, so a
 * bit swap with a new Z zero can't happen inside one program: the board stays put, the user swaps the bit, zeroes Z
 * with the normal flow and starts the next program.
 */
export function splitByBit(cam: PartCam): PartCam[] {
  const out: PartCam[] = [];
  for (const op of cam.operations) {
    const last = out.at(-1);
    if (last && toolProgramKey(last.operations[0]!.tool) === toolProgramKey(op.tool)) last.operations.push(op);
    else
      out.push({
        stockTop: cam.stockTop,
        safeZ: cam.safeZ,
        retractZ: cam.retractZ,
        accuracy: cam.accuracy,
        stockFootprint: cam.stockFootprint,
        stockSummary: cam.stockSummary,
        operations: [op],
        warnings: out.length ? [] : cam.warnings,
      });
  }
  return out;
}

export * from './boardModel';
