import { geometryTolerances } from './accuracy';
import { readGcode } from './analyze';
import type { BoardPart, BoardSpec, HoldDown } from './boardTypes';
import { openPocketRegion, type PartFeatures } from './features';
import { partRect, sideBTransform } from './flip';
import type { Vec3 } from './geom';
import type { BottomLayer, HoldOptions } from './hold';
import { holdBox, holdClashes, holdHeight, type HoldPoint } from './holdPoints';
import { normalizeAngleDeg, rotatedBox, toPlacementFields } from './nest';
import { DEFAULT_SETTINGS, type CamSettings, type Operation, type PartCam } from './toolpaths';
import { carvingWork } from './vcarve';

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
export function bottomLayer(board: Pick<BoardSpec, 'parts' | 'h' | 'stockTop'>, settings: Partial<CamSettings>): BottomLayer | undefined {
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
export function insideLoops(p: { x: number; y: number }, loops: { x: number; y: number }[][]) {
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
export function aboveHolds(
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
export function screwedHoles(part: BoardPart, points: HoldPoint[]) {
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
