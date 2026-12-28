import {
  rotateVector,
  smallestCornerRelief,
  solveCadDocument,
  studioCutParts,
  type CadDocument,
  type CadSolveResult,
  type EvaluatedCadPart,
} from '@wbcnc/cad';
import {
  convexSolid,
  profileFeatures,
  revolvedSolid,
  subtractedSolid,
  unitedSolid,
  intersectedSolid,
  slantedExtrude,
  summarizePart,
  withDrillTips,
  type DrillTip,
  type FlatPart,
  type MeshRound,
  type PartFeatures,
  type SolidMesh,
} from '@wbcnc/cam';
import { ExtrudeGeometry, Path, Shape, Vector2 } from 'three';
import { cutPartMesh } from './cutPartMesh';
import { asMilled } from './millSide';
import { laidFlat } from './nativeLaidFlat';
import type { BodyMesh, CamPartInfo, ModelImport, Outline2D } from './types';

export interface NativeCadEntry {
  part: FlatPart;
  features: PartFeatures;
  /** Side B's features for each way the part can turn over, when it has cuts from below. */
  flipped?: { x?: PartFeatures; y?: PartFeatures };
  /** The bit diameter the design relieved its inside corners for. */
  cornerRelief?: number;
  /** Edges Fillet steps round over, in the features' frame: the mesh and a STEP solid curve them over. */
  rounds?: MeshRound[];
  /** Blind drilled holes' points, in the features' frame: the mesh and a STEP solid end each hole in its cone. */
  tips?: DrillTip[];
  /** Extruded at a slant: where its top lands, as `EvaluatedCadPart.slant`. A STEP solid is sheared to it. */
  slant?: [number, number, number];
  /** Made by the solid kernel, as a drafted part is: its mesh, in the features' frame, is what a STEP solid is written from. */
  solid?: SolidMesh;
}

/** Native curves are tessellated once by CAD, then go straight to CAM's polygon feature seam. */
export function nativePart(source: EvaluatedCadPart): {
  entry: NativeCadEntry;
  info: CamPartInfo;
  mesh: BodyMesh;
  /** Side B's features, when it has cuts from below: with `entry.features`, what the mesh and a STEP solid are built from. */
  below?: PartFeatures;
} {
  const { features, below, turned, holeSources, offset, size, problem } = profileFeatures(source);
  if (problem) throw new Error(`${source.name}: ${problem}`);
  const outer = features.outlines[0]!;
  const holeLoops = source.loops.filter(loop => loop.kind === 'hole').map(loop => loop.id);
  let positions: Float64Array, indices: Uint32Array;
  // Edges rounded over by Fillet steps, in the features' frame, which starts at the outline's corner.
  const rounds = (source.rounds ?? []).map(
    (round): MeshRound => ({
      points: round.points.map(p => ({ x: p.x - offset.x, y: p.y - offset.y })),
      z: round.side === 'top' ? source.thickness - round.at : round.at,
      down: round.side === 'top',
      radius: round.radius,
      material: round.material,
      ...(round.chamfer && { chamfer: true as const }),
      ...(round.edges && {
        edges: round.edges.map(([a, b]) => [
          { x: a.x - offset.x, y: a.y - offset.y },
          { x: b.x - offset.x, y: b.y - offset.y },
        ]),
      }),
    })
  );
  // A blind drilled hole ends in the drill's point, below its floor; CAM still drills to the floor.
  const tips = (source.cuts ?? []).flatMap((cut): DrillTip[] => {
    if (!cut.tipAngle || cut.through) return [];
    const points = cut.outline.map(p => ({ x: p.x - offset.x, y: p.y - offset.y }));
    const x = points.reduce((sum, p) => sum + p.x, 0) / points.length,
      y = points.reduce((sum, p) => sum + p.y, 0) / points.length;
    const r = points.reduce((sum, p) => sum + Math.hypot(p.x - x, p.y - y), 0) / points.length;
    const down = cut.side === 'top';
    return [{ x, y, r, z: down ? source.thickness - cut.to : cut.to, down, angle: cut.tipAngle }];
  });
  if (source.revolve) ({ positions, indices } = revolvedMesh(source, offset));
  else if (source.convex) ({ positions, indices } = convexMesh(source, offset));
  else if (source.slant) ({ positions, indices } = slantedMesh(source, offset));
  // A part a slanted or drafted tool cuts is made by the solid kernel from the start, so the tool can be taken out of it.
  else if (source.solidCuts?.length && !source.cuts?.length && !rounds.length)
    ({ positions, indices } = slantedMesh({ ...source, slant: [0, 0, source.thickness] }, offset));
  else if (source.cuts?.length || rounds.length) ({ positions, indices } = cutPartMesh(features, below ?? undefined, rounds));
  else {
    const shape = new Shape(outer.map(p => new Vector2(p.x, p.y)));
    shape.holes.push(...features.throughHoles.map(h => new Path(h.map(p => new Vector2(p.x, p.y)))));
    const geometry = new ExtrudeGeometry(shape, { depth: source.thickness, bevelEnabled: false, curveSegments: 4 });
    positions = Float64Array.from(geometry.getAttribute('position').array);
    indices = geometry.index ? Uint32Array.from(geometry.index.array) : Uint32Array.from({ length: positions.length / 3 }, (_, i) => i);
    geometry.dispose();
  }
  if (tips.length) ({ positions, indices } = withDrillTips(positions, indices, tips));
  for (const cut of source.solidCuts ?? []) {
    const combine = cut.operation === 'add' ? unitedSolid : cut.operation === 'intersect' ? intersectedSolid : subtractedSolid;
    ({ positions, indices } = combine({ positions, indices }, toolMesh(cut, offset)));
  }
  const kernelMade = !!(source.revolve || source.convex || source.solidCuts?.length);
  // CAM runs a roundover bit around each, where one of its radius is in the job. A chamfer isn't milled yet: its edge
  // is cut square.
  const rounded = rounds.filter(round => !round.chamfer);
  if (rounded.length) features.rounds = rounded.map(({ points, ...round }) => ({ loop: points, ...round }));
  // A profile extruded further than it is high (an end profile drawn on a side plane and pushed out to the board's
  // width) is milled lying on its widest faces, from the top, with the profile's height as the stock's thickness.
  const lying =
    !rounds.length && !below && !source.slant && !kernelMade ? laidFlat(source.name, positions, indices, source.thickness) : null;
  if (lying) return laidFlatPart(source, lying, positions, indices, offset);
  const part: FlatPart = {
    name: source.name,
    size,
    thickness: source.thickness,
    mesh: { positions, indices, faceRanges: [] },
    axes: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    origin: [0, 0, 0],
    topFeatureArea: features.pockets.reduce((sum, pocket) => sum + pocket.area, 0),
    bottomFeatureArea: below ? below.pockets.reduce((sum, pocket) => sum + pocket.area, 0) : 0,
    flipped: false,
    prismaticRatio: 1,
    slopedShare: 0,
    slopedArea: 0,
  };
  const paths = (loops: { x: number; y: number }[][]): Outline2D => loops.map(loop => loop.map(p => [p.x, p.y]));
  return {
    ...(below && { below }),
    entry: {
      part,
      features,
      ...(turned && { flipped: { x: turned('x'), y: turned('y') } }),
      ...(rounds.length && { rounds }),
      ...(tips.length && { tips }),
      ...(source.slant && { slant: source.slant }),
      ...(kernelMade && { solid: { positions, indices } }),
    },
    info: {
      id: source.partId,
      holeIds: holeSources ? holeSources.map(from => ('hole' in from ? holeLoops[from.hole]! : from.cut)) : holeLoops,
      sourceOrigin: [offset.x, offset.y],
      name: source.name,
      modelName: source.name,
      names: [source.name],
      size,
      thickness: source.thickness,
      summary: summarizePart(part, features),
      shape: {
        outlines: paths(features.outlines),
        holes: paths(features.throughHoles),
        pockets: features.pockets.map(pocket => ({ depth: source.thickness - pocket.floorZ, region: paths(pocket.strictRegion) })),
      },
    },
    mesh: {
      name: source.name,
      partId: source.partId,
      positions: Float32Array.from(positions),
      indices: indices.slice(),
      flat: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    },
  };
}

/** The signed area of a loop: positive when it runs counterclockwise. */
const signedArea = (loop: readonly { x: number; y: number }[]) =>
  loop.reduce((sum, p, i) => {
    const q = loop[(i + 1) % loop.length]!;
    return sum + p.x * q.y - q.x * p.y;
  }, 0) / 2;

/** A part extruded at a slant, as the solid kernel sweeps its profile, in the features' frame. */
function slantedMesh(source: EvaluatedCadPart, offset: { x: number; y: number }) {
  const shifted = (loop: readonly { x: number; y: number }[], outward: boolean) => {
    const points = loop.map(p => ({ x: p.x - offset.x, y: p.y - offset.y }));
    return signedArea(points) > 0 === outward ? points : points.reverse();
  };
  return slantedExtrude([shifted(source.outline, true), ...source.holes.map(hole => shifted(hole, false))], source.slant!);
}

/**
 * Facets round a full turn fine enough that the widest circle strays at most 0.005 mm from the true one: the solid's
 * volume, and a STEP written from it, then come within a few hundredths of a percent.
 */
function revolveSegments(outline: readonly { x: number; y: number }[], axis: NonNullable<EvaluatedCadPart['revolve']>['axis']) {
  const length = Math.hypot(axis.direction.x, axis.direction.y);
  const radius = Math.max(
    ...outline.map(p => Math.abs((p.x - axis.origin.x) * axis.direction.y - (p.y - axis.origin.y) * axis.direction.x) / length)
  );
  if (!(radius > 0)) return 24;
  const step = 2 * Math.acos(Math.max(-1, 1 - 0.005 / radius));
  return Math.min(1024, Math.max(24, Math.ceil((2 * Math.PI) / step)));
}

/** A revolved part, as the solid kernel turns its profile about its axis, in the features' frame. */
function revolvedMesh(source: EvaluatedCadPart, offset: { x: number; y: number }) {
  const { axis, degrees, startDegrees, opposite } = source.revolve!;
  const shifted = (loop: readonly { x: number; y: number }[], outward: boolean) => {
    const points = loop.map(p => ({ x: p.x - offset.x, y: p.y - offset.y }));
    return signedArea(points) > 0 === outward ? points : points.reverse();
  };
  return revolvedSolid(
    [shifted(source.outline, true), ...source.holes.map(hole => shifted(hole, false))],
    { origin: { x: axis.origin.x - offset.x, y: axis.origin.y - offset.y }, direction: axis.direction },
    degrees,
    { startDegrees, opposite, segments: revolveSegments(source.outline, axis) }
  );
}

/** A slanted or drafted tool where it cuts a part, in that part's features' frame. */
function toolMesh(cut: NonNullable<EvaluatedCadPart['solidCuts']>[number], offset: { x: number; y: number }) {
  const own = { x: 0, y: 0 };
  const mesh = cut.tool.revolve
    ? revolvedMesh(cut.tool, own)
    : cut.tool.convex
      ? convexMesh(cut.tool, own)
      : slantedMesh({ ...cut.tool, slant: cut.tool.slant ?? [0, 0, cut.tool.thickness] }, own);
  const { position, rotation } = cut.placement;
  const positions = new Float64Array(mesh.positions.length);
  for (let v = 0; v < positions.length; v += 3) {
    const p = rotateVector(rotation, [mesh.positions[v]!, mesh.positions[v + 1]!, mesh.positions[v + 2]!]);
    positions[v] = p[0] + position[0] - offset.x;
    positions[v + 1] = p[1] + position[1] - offset.y;
    positions[v + 2] = p[2] + position[2];
  }
  return { positions, indices: mesh.indices };
}

/** A drafted part, as the solid kernel makes it from its planes, in the features' frame. */
function convexMesh(source: EvaluatedCadPart, offset: { x: number; y: number }) {
  const planes = source.convex!.map(({ normal, offset: at }) => ({
    normal,
    // Moved with the features' frame, which starts at the outline's corner.
    offset: at - normal[0] * offset.x - normal[1] * offset.y,
  }));
  const slant = source.slant ?? [0, 0, source.thickness];
  const xs = source.outline.flatMap(p => [p.x - offset.x, p.x - offset.x + slant[0]]),
    ys = source.outline.flatMap(p => [p.y - offset.y, p.y - offset.y + slant[1]]);
  // Room enough for any face a draft leans out.
  const room = slant[2] + Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys);
  return convexSolid(planes, {
    lo: [Math.min(...xs) - room, Math.min(...ys) - room, -1],
    hi: [Math.max(...xs) + room, Math.max(...ys) + room, slant[2] + 1],
  });
}

/** A native part as `laidFlat` lays it: features read from its solid, as a STEP body's are. */
function laidFlatPart(
  source: EvaluatedCadPart,
  { part, features, flat }: NonNullable<ReturnType<typeof laidFlat>>,
  positions: Float64Array,
  indices: Uint32Array,
  offset: { x: number; y: number }
): ReturnType<typeof nativePart> {
  const paths = (loops: { x: number; y: number }[][]): Outline2D => loops.map(loop => loop.map(p => [p.x, p.y]));
  return {
    entry: { part: { ...part, name: source.name }, features },
    info: {
      id: source.partId,
      // Its holes are read from the solid: no sketch loop to name them by.
      holeIds: [],
      // The mesh stays in the sketch's frame, as the studio shows it; `flat` lays it down for CAM.
      sourceOrigin: [offset.x, offset.y],
      name: source.name,
      modelName: source.name,
      names: [source.name],
      size: part.size,
      thickness: part.thickness,
      summary: summarizePart(part, features),
      shape: {
        outlines: paths(features.outlines),
        holes: paths(features.throughHoles),
        pockets: features.pockets.map(pocket => ({ depth: part.thickness - pocket.floorZ, region: paths(pocket.strictRegion) })),
      },
    },
    mesh: { name: source.name, partId: source.partId, positions: Float32Array.from(positions), indices: indices.slice(), flat },
  };
}

/** CAM's parts for a multi-studio project, each as milled: parts cut only from below lie turned over (see `asMilled`). */
export async function nativeCadProjectModel(
  documents: readonly CadDocument[],
  preSolved?: readonly (CadSolveResult | undefined)[],
  solve: (document: CadDocument) => Promise<CadSolveResult> = solveCadDocument
): Promise<{ model: ModelImport; entries: Map<string, NativeCadEntry> }> {
  const started = performance.now();
  const entries = new Map<string, NativeCadEntry>();
  const infos: CamPartInfo[] = [];
  const meshes: BodyMesh[] = [];

  for (let i = 0; i < documents.length; i++) {
    const doc = documents[i]!;
    const solved = preSolved?.[i] ?? (await solve(doc));
    if (solved.status !== 'solved') {
      const studioLabel = documents.length > 1 && doc.name ? `${doc.name}: ` : '';
      throw new Error(`${studioLabel}${solved.diagnostics.map(d => d.message).join(' ') || 'The design could not be solved.'}`);
    }
    const studioName = solved.document.name || doc.name;
    for (const { part, names } of studioCutParts(solved)) {
      const native = nativePart(asMilled(part));
      native.info.names = names;
      native.info.studioId = solved.document.id;
      native.info.studioName = studioName;
      // A mirrored copy is cut as a part of its own, relieved like the part it mirrors.
      // Its Subtract and Joint steps may relieve their openings for a smaller bit than the part's own setting.
      const relief = smallestCornerRelief(solved.document, part.partId.split(':')[0]!);
      if (relief) native.entry.cornerRelief = relief;
      entries.set(native.info.id, native.entry);
      infos.push(native.info);
      meshes.push(native.mesh);
    }
  }

  return {
    entries,
    model: { parts: infos, meshes, readMs: 0, analyzeMs: performance.now() - started },
  };
}

/** CAM's parts for a design, each as milled: parts cut only from below lie turned over (see `asMilled`). */
export async function nativeCadModel(
  document: CadDocument,
  preSolved?: CadSolveResult
): Promise<{ model: ModelImport; entries: Map<string, NativeCadEntry> }> {
  return nativeCadProjectModel([document], preSolved ? [preSolved] : undefined);
}
