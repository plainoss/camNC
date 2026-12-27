export * from './boardTypes';
export {
  boardWork,
  holdOptionsOf,
  holdsOnParts,
  jobHoldClashes,
  partPolygonToBoard,
  partToBoard,
  partWork,
  rotateAboutOrigin,
  transformOperation,
  usesTabs,
} from './boardGeometry';

import { releasesAtEnd, type BoardPart, type BoardSpec } from './boardTypes';
import {
  aboveHolds,
  boardWork,
  insideLoops,
  partPolygonToBoard,
  partToBoard,
  partWork,
  rotateAboutOrigin,
  screwedHoles,
  transformOperation,
  usesTabs,
} from './boardGeometry';
import {
  flushReadyHeldHoles,
  opExitPoint,
  orderFinishingEntries,
  orderGroupParts,
  orderPartStageOps,
  type BoardOpsEntry,
  type XY,
} from './boardOrdering';
import { toolIdentityKey, toolProgramKey } from './toolIdentity';
import { pocketOperationClashes } from './boardEntrySafety';
import { finalizePlan } from './finalizePlan';
import { dowelOperations } from './flip';
import { toGcode } from './gcode';
import { boardToPart, kDefaultSkin, planTabs } from './tabPlan';
import type { Vec3 } from './geom';
import { estimateProgramTime } from './timing';
import {
  camPart,
  DEFAULT_SETTINGS,
  DEFAULT_TABS,
  fluteWarnings,
  type CamSettings,
  type HoleMiddle,
  type OutlineNotches,
  type Operation,
  type PartCam,
} from './toolpaths';
import { CamInputError } from './validation';
import { progressOver, type OnProgress } from './progress';
import { carvingOperations, carvingWork } from './vcarve';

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
  const ops: BoardOpsEntry[] = [];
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
      skipFinalize: true,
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
      const holeMatch = op.feature === 'hole' ? /^Hole (\d+)( middle)?$/.exec(op.name) : null;
      const holeIndex = holeMatch ? Number(holeMatch[1]) - 1 : undefined;
      const isHoleClearing = Boolean(holeMatch?.[2]);
      const waitForChildren =
        op.kind === 'profile' && op.feature === 'hole' && !isHoleClearing && holeIndex !== undefined
          ? holeChildrenMap.get(`${part.id}:${holeIndex}`)
          : undefined;
      ops.push({
        op: {
          ...transformOperation(op, q => turn(partToBoard(part, q))),
          name: `${part.name}: ${op.name}`,
          // Names can repeat: the id tells two parts of the same name apart.
          owner: { name: part.name, id: part.id },
        },
        part,
        index,
        ...(holeIndex !== undefined && { holeIndex }),
        ...(isHoleClearing && { isHoleClearing }),
        ...(waitForChildren?.size && { waitForChildren }),
      });
    });
    progress.done(partWork(part.features));
  }
  // Rounded edges are finished with their own ball or roundover bit, in a stage of their own (below).
  const rounding = (o: BoardOpsEntry) => o.op.tool.shape === 'ball' || o.op.tool.shape === 'roundover';
  const finishing = ops.filter(rounding);
  ops.splice(0, ops.length, ...ops.filter(o => !rounding(o)));
  const diameters = [...new Set(ops.map(o => o.op.tool.diameter))].sort((a, b) => a - b);
  const operations: Operation[] = [];
  let pos: XY = { x: 0, y: 0 };
  // Pin holes first, with the first bit: the board is still whole.
  if (board.dowels) {
    const pins = dowelOperations(board, board.dowels, settings);
    warnings.push(...fluteWarnings(pins, stockTop));
    for (const raw of pins) {
      const op = transformOperation(raw, turn);
      operations.push(op);
      pos = opExitPoint(op) ?? pos;
    }
  }
  // Carvings next, also on the whole board: each one's flat bit, then its V-bit.
  for (const carving of board.carvings ?? []) {
    const cost = onProgress ? carvingWork(carving) : 0;
    const carved = carvingOperations(carving, stockTop, settings, progress.step(cost));
    progress.done(cost);
    warnings.push(...carved.flatMap(op => op.warnings ?? []).map(w => `${carving.name}: ${w}`));
    for (const raw of carved) {
      const op = transformOperation(raw, turn);
      operations.push(op);
      pos = opExitPoint(op) ?? pos;
    }
  }
  const pendingChildOps = new Map<string, number>();
  for (const entry of ops) {
    if (!entry.waitForChildren) pendingChildOps.set(entry.part.id, (pendingChildOps.get(entry.part.id) ?? 0) + 1);
  }
  const heldHoles: BoardOpsEntry[] = [];
  const childrenReady = (entry: BoardOpsEntry) =>
    !entry.waitForChildren || [...entry.waitForChildren].every(cid => (pendingChildOps.get(cid) ?? 0) === 0);
  const emitEntry = (entry: BoardOpsEntry): XY => {
    operations.push(entry.op);
    if (!entry.waitForChildren) {
      pendingChildOps.set(entry.part.id, Math.max(0, (pendingChildOps.get(entry.part.id) ?? 0) - 1));
    }
    pos = opExitPoint(entry.op) ?? pos;
    return pos;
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
    pos = orderFinishingEntries(finishing, pos, op => {
      operations.push(op);
      return opExitPoint(op);
    });
  };
  const partCenter = (p: BoardPart): XY => {
    const c = turn(partToBoard(p, [p.size[0] / 2, p.size[1] / 2, 0]));
    return { x: c[0], y: c[1] };
  };
  for (const [at, { d, stage }] of stages.entries()) {
    if (at === roundsAt) pushRounds();
    const rawGroup = ops.filter(o => o.op.tool.diameter === d && (o.op.feature === 'outline') === (stage === 'outline'));
    const group: BoardOpsEntry[] = [];
    for (const entry of rawGroup) {
      if (!childrenReady(entry)) heldHoles.push(entry);
      else group.push(entry);
    }
    // Open-TSP + 2-opt over ready parts (gated <= partCenter rapid); a part's own operations keep their order.
    const left = [...new Set(group.map(o => o.part))];
    while (left.length) {
      const hasPendingParentHole = (p: BoardPart) => heldHoles.some(h => h.part.id === p.id);
      const candidates = left.some(p => !hasPendingParentHole(p)) ? left.filter(p => !hasPendingParentHole(p)) : left;
      const orderedParts = orderGroupParts(candidates, group, pos, partCenter);
      const batch = heldHoles.length > 0 ? orderedParts.slice(0, 1) : orderedParts;
      for (const bestPart of batch) {
        left.splice(left.indexOf(bestPart), 1);
        const { ordered } = orderPartStageOps(
          group.filter(o => o.part === bestPart),
          pos
        );
        for (const entry of ordered) emitEntry(entry);
        pos = flushReadyHeldHoles(heldHoles, pos, childrenReady, emitEntry, d);
      }
    }
    pos = flushReadyHeldHoles(heldHoles, pos, childrenReady, emitEntry, d);
  }
  if (roundsAt === stages.length) pushRounds();
  for (const d of diameters) pos = flushReadyHeldHoles(heldHoles, pos, childrenReady, emitEntry, d);
  pos = flushReadyHeldHoles(heldHoles, pos, childrenReady, emitEntry);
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

/** Physical tool identity keys in the order a board program uses them. */
export const boardToolKeys = (cam: PartCam): string[] => splitByBit(cam).map(program => toolIdentityKey(program.operations[0]!.tool));

export { orderBoardQueue } from './boardQueue';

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
