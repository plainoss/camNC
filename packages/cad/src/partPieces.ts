import { addLine, createCadPart, originId } from './document';
import { cadCuts, cadFaceSketches, faceIsUnderside, flipUnderside } from './featureModel';
import { cadSketchRegions, isCadPart } from './features';
import { CAD_CHORD_TOLERANCE, evaluateCadPart, pointInPolygon, polygonArea } from './geometry';
import { remapRegionId } from './remapIds';
import { regionInteriorPoint, sketchRegions } from './sketchRegions';
import { CAD_GEOMETRY_TOLERANCE } from './tolerances';
import type {
  CadConstraint,
  CadCut,
  CadDocument,
  CadEntity,
  CadFeature,
  CadPart,
  CadPartSplit,
  CadSketch,
  EvaluatedCadLoop,
  EvaluatedCadPart,
} from './types';

type Point = { x: number; y: number };

export interface SplitRegion {
  points: Point[];
  holes: Point[][];
}

export interface SplitPiece {
  id: string;
  split: CadPartSplit;
  far: Point[];
  holes: Point[][];
}

const MIN_CUT_AREA = 1;
const MIN_EDGE_LEN = 2 * CAD_GEOMETRY_TOLERANCE;
const area = (points: Point[]) => Math.abs(polygonArea(points));
const sameIds = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

const ensureCCW = (points: Point[]): Point[] => (polygonArea(points) >= 0 ? points : [...points].reverse());
const ensureCW = (points: Point[]): Point[] => (polygonArea(points) <= 0 ? points : [...points].reverse());

function cleanPolygon(points: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of points) {
    const prev = out.at(-1);
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > MIN_EDGE_LEN) out.push(p);
  }
  while (out.length > 1 && Math.hypot(out[0]!.x - out.at(-1)!.x, out[0]!.y - out.at(-1)!.y) <= MIN_EDGE_LEN) out.pop();
  return out;
}

/**
 * A point strictly inside `points` and strictly outside every polygon in `holes`.
 * Uses exact horizontal scanlines between vertex Y coordinates when a simple ear centroid falls in a hole.
 */
export function holeAwareInteriorPoint(points: Point[], holes: Point[][] = []): Point | null {
  if (points.length < 3) return null;
  const quick = regionInteriorPoint(points);
  if (quick && pointInPolygon(quick, points) && !holes.some(h => pointInPolygon(quick, h))) return quick;

  const ysRaw = [...points.map(p => p.y), ...holes.flatMap(h => h.map(p => p.y))].sort((a, b) => a - b);
  const ys: number[] = [];
  for (const y of ysRaw) if (!ys.length || y - ys.at(-1)! > 1e-9) ys.push(y);
  const bands: { y0: number; y1: number; gap: number }[] = [];
  for (let i = 1; i < ys.length; i++) {
    const gap = ys[i]! - ys[i - 1]!;
    if (gap > 1e-9) bands.push({ y0: ys[i - 1]!, y1: ys[i]!, gap });
  }
  bands.sort((a, b) => b.gap - a.gap);

  const loops = [points, ...holes];
  for (const band of bands) {
    const yTest = (band.y0 + band.y1) / 2;
    const xs: number[] = [];
    for (const loop of loops) {
      for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
        const a = loop[i]!,
          b = loop[j]!;
        if (a.y > yTest !== b.y > yTest) xs.push(((b.x - a.x) * (yTest - a.y)) / (b.y - a.y) + a.x);
      }
    }
    xs.sort((a, b) => a - b);
    const spans: { x0: number; x1: number; width: number }[] = [];
    for (let i = 1; i < xs.length; i++) {
      const width = xs[i]! - xs[i - 1]!;
      if (width > 1e-9) spans.push({ x0: xs[i - 1]!, x1: xs[i]!, width });
    }
    spans.sort((a, b) => b.width - a.width);
    for (const span of spans) {
      const candidate = { x: (span.x0 + span.x1) / 2, y: yTest };
      if (pointInPolygon(candidate, points) && !holes.some(h => pointInPolygon(candidate, h))) return candidate;
    }
  }
  return null;
}

/**
 * Splits a planar polygon with holes by a half-plane line `{ x, y, nx, ny }` via `sketchRegions`,
 * returning deterministically sorted (`minX`, then `minY`) disconnected pieces on `near` (`dot > 0`) and `far` (`dot < 0`).
 */
export function splitPlanarFaces(
  outline: Point[],
  holes: Point[][],
  line: { x: number; y: number; nx: number; ny: number }
): { near: SplitRegion[]; far: SplitRegion[] } {
  const cleanOutline = cleanPolygon(outline);
  if (cleanOutline.length < 3 || area(cleanOutline) <= 1e-6) return { near: [], far: [] };
  const cleanHoles = holes.map(cleanPolygon).filter(h => h.length >= 3 && area(h) > 1e-6);

  const tx = -line.ny,
    ty = line.nx;
  let sMin = Infinity,
    sMax = -Infinity;
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const p of cleanOutline) {
    const s = (p.x - line.x) * tx + (p.y - line.y) * ty;
    if (s < sMin) sMin = s;
    if (s > sMax) sMax = s;
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const margin = Math.max(10, Math.hypot(maxX - minX, maxY - minY) * 0.25);
  const entities: CadEntity[] = [];
  const appendLoop = (loop: Point[], prefix: string) => {
    const ptIds = loop.map((p, i) => {
      const id = `${prefix}:p${i}`;
      entities.push({ id, type: 'point', x: p.x, y: p.y });
      return id;
    });
    for (let i = 0; i < ptIds.length; i++) {
      entities.push({ id: `${prefix}:e${i}`, type: 'line', startId: ptIds[i]!, endId: ptIds[(i + 1) % ptIds.length]! });
    }
  };
  appendLoop(cleanOutline, 'outer');
  cleanHoles.forEach((h, i) => appendLoop(h, `hole${i}`));
  entities.push(
    { id: 'split:p0', type: 'point', x: line.x + (sMin - margin) * tx, y: line.y + (sMin - margin) * ty },
    { id: 'split:p1', type: 'point', x: line.x + (sMax + margin) * tx, y: line.y + (sMax + margin) * ty },
    { id: 'split:line', type: 'line', startId: 'split:p0', endId: 'split:p1' }
  );

  const regions = sketchRegions({ id: '__split', entities, constraints: [] }, CAD_CHORD_TOLERANCE);
  const near: SplitRegion[] = [];
  const far: SplitRegion[] = [];
  for (const face of regions) {
    const netArea = area(face.points) - face.holes.reduce((sum, h) => sum + area(h), 0);
    if (netArea <= 1e-6) continue;
    const interior = holeAwareInteriorPoint(face.points, face.holes);
    if (!interior) continue;
    if (!pointInPolygon(interior, cleanOutline) || cleanHoles.some(h => pointInPolygon(interior, h))) continue;
    const side = (interior.x - line.x) * line.nx + (interior.y - line.y) * line.ny;
    if (Math.abs(side) <= 1e-9) continue;
    const region: SplitRegion = { points: ensureCCW(face.points), holes: face.holes.map(ensureCW) };
    (side > 0 ? near : far).push(region);
  }
  const byCorner = (a: SplitRegion, b: SplitRegion) => {
    const ax = Math.min(...a.points.map(p => p.x)),
      bx = Math.min(...b.points.map(p => p.x));
    if (ax !== bx) return ax - bx;
    return Math.min(...a.points.map(p => p.y)) - Math.min(...b.points.map(p => p.y));
  };
  near.sort(byCorner);
  far.sort(byCorner);
  return { near, far };
}

/**
 * Splits each part a Remove's through cuts run across, edge to edge, into its pieces, as the reference does: the part
 * keeps the first piece, and each other piece is a part of its own, named as a new part is. Pieces from an earlier
 * resolve are made again, keeping their names; a part no longer split gets its whole self back.
 */
export function withPartPieces(document: CadDocument, earlier: CadDocument = document): CadDocument {
  const before = new Map(earlier.parts.filter(part => part.pieceOf).map(part => [part.id, part]));
  let parts = withoutPartPieces(document).parts;
  // Named as a new part is, after the parts listed: a Remove's or a sketch's own name isn't a part's.
  // Copies named as parts of their own ("Part 2") count as parts.
  const names = new Set(
    parts
      .filter(part => isCadPart(part))
      .flatMap(part => [part.name, ...(part.copies ?? []).flatMap(copy => (copy.name ? [copy.name] : []))])
  );
  const made: CadPart[] = [];
  parts = parts.map(part => {
    // Each Split's emitted pieces become parts of their own; the part keeps the first piece of its kept side (`pieceProfile`).
    const sides = splitSides(part);
    if (sides) {
      for (const emitted of sides.pieces) {
        const id = emitted.id;
        let name = before.get(id)?.name;
        for (let n = 1; !name || names.has(name); n++) name = `Part ${n}`;
        names.add(name);
        made.push(pieceOfPart(part, id, name, emitted.far, emitted.holes, emitted.split.id, before.get(id)));
      }
      return part;
    }
    const split = severed(part);
    if (!split) return part;
    const [kept, ...others] = split.pieces;
    const pieces = others.map(({ points }, index): CadPart => {
      const id = `${part.id}-${split.by}-${index + 1}`;
      let name = before.get(id)?.name;
      for (let n = 1; !name || names.has(name); n++) name = `Part ${n}`;
      names.add(name);
      return pieceOfPart(part, id, name, points, [], split.by, before.get(id));
    });
    made.push(...pieces);
    return { ...part, piece: { sketchId: split.sketchId, regionId: kept!.id, by: split.by } };
  });
  // A piece can be split again by a Split of its own: its emitted sides are parts too.
  for (let at = 0; at < made.length; at++) {
    const piece = made[at]!;
    for (const emitted of splitSides(piece)?.pieces ?? []) {
      const id = emitted.id;
      let name = before.get(id)?.name;
      for (let n = 1; !name || names.has(name); n++) name = `Part ${n}`;
      names.add(name);
      made.push(pieceOfPart(piece, id, name, emitted.far, emitted.holes, emitted.split.id, before.get(id)));
    }
  }
  if (!made.length && parts.every((part, i) => part === document.parts[i]) && parts.length === document.parts.length) return document;
  return { ...document, parts: [...parts, ...made] };
}

function remapSketchEntity(entity: CadEntity, remap: (id: string) => string): CadEntity {
  const next = { ...entity, id: remap(entity.id) } as CadEntity;
  switch (next.type) {
    case 'point':
      return next;
    case 'line':
      next.startId = remap(next.startId);
      next.endId = remap(next.endId);
      if (next.owner) next.owner = { ...next.owner, splineId: remap(next.owner.splineId) };
      return next;
    case 'circle':
      next.centerId = remap(next.centerId);
      return next;
    case 'arc':
      next.centerId = remap(next.centerId);
      next.startId = remap(next.startId);
      next.endId = remap(next.endId);
      return next;
    case 'conic':
      next.startId = remap(next.startId);
      next.endId = remap(next.endId);
      next.controlId = remap(next.controlId);
      return next;
    case 'bezier':
      next.startId = remap(next.startId);
      next.endId = remap(next.endId);
      next.controlPointIds = next.controlPointIds.map(remap);
      return next;
    case 'spline':
      next.startId = remap(next.startId);
      next.endId = remap(next.endId);
      next.controlPointIds = next.controlPointIds.map(remap);
      next.fitPointIds = next.fitPointIds.map(remap);
      return next;
    case 'ellipse':
      next.centerId = remap(next.centerId);
      next.focusId = remap(next.focusId);
      next.majorStartId = remap(next.majorStartId);
      next.majorEndId = remap(next.majorEndId);
      next.minorStartId = remap(next.minorStartId);
      next.minorEndId = remap(next.minorEndId);
      return next;
  }
}

function remapSketchConstraint(constraint: CadConstraint, remap: (id: string) => string): CadConstraint {
  const c = { ...constraint, id: remap(constraint.id) } as Record<string, unknown>;
  for (const key of [
    'pointId',
    'pointAId',
    'pointBId',
    'entityId',
    'entityAId',
    'entityBId',
    'lineId',
    'sourceEntityId',
    'circleId',
    'centerId',
    'widthEntityId',
  ]) {
    if (typeof c[key] === 'string') c[key] = remap(c[key] as string);
  }
  for (const key of ['edgeIds', 'sourceIds', 'generatedIds', 'capIds', 'seedKeys']) {
    if (Array.isArray(c[key])) c[key] = (c[key] as string[]).map(remap);
  }
  if (c.idMap && typeof c.idMap === 'object' && !Array.isArray(c.idMap)) {
    const mapped: Record<string, string> = {};
    for (const [k, v] of Object.entries(c.idMap as Record<string, string>)) mapped[remap(k)] = remap(v);
    c.idMap = mapped;
  }
  if (Array.isArray(c.members)) {
    c.members = (c.members as Array<Record<string, unknown>>).map(m => ({
      ...m,
      ...(typeof m.sourceId === 'string' && { sourceId: remap(m.sourceId) }),
      ...(typeof m.targetId === 'string' && { targetId: remap(m.targetId) }),
    }));
  }
  if (Array.isArray(c.instances)) {
    c.instances = (c.instances as Array<Record<string, unknown>>).map(inst => {
      const nextInst = { ...inst };
      if (inst.idMap && typeof inst.idMap === 'object' && !Array.isArray(inst.idMap)) {
        const mapped: Record<string, string> = {};
        for (const [k, v] of Object.entries(inst.idMap as Record<string, string>)) mapped[remap(k)] = remap(v);
        nextInst.idMap = mapped;
      }
      if (Array.isArray(inst.activeIds)) nextInst.activeIds = (inst.activeIds as string[]).map(remap);
      if (inst.constructionOverrides && typeof inst.constructionOverrides === 'object') {
        const mapped: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(inst.constructionOverrides as Record<string, boolean>)) mapped[remap(k)] = v;
        nextInst.constructionOverrides = mapped;
      }
      return nextInst;
    });
  }
  if (Array.isArray(c.exclusions)) {
    c.exclusions = (c.exclusions as Array<Record<string, unknown>>).map(ex => ({
      ...ex,
      ...(typeof ex.seedKey === 'string' && { seedKey: remap(ex.seedKey) }),
    }));
  }
  return c as unknown as CadConstraint;
}

const bboxCenter = (points: Point[]): Point => {
  const xs = points.map(p => p.x),
    ys = points.map(p => p.y);
  return { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 };
};

function retainPieceFeatures(part: CadPart, pieceId: string, pieceOutline: Point[]): CadFeature[] | undefined {
  if (!part.features?.length) return undefined;
  const retained: CadFeature[] = [];
  const origBoundaryId = `${part.id}:outline`;
  const pieceBoundaryId = `${pieceId}:outline`;
  for (const feature of part.features) {
    if (feature.type !== 'sketch' || (feature.on !== 'top' && feature.on !== 'underside') || feature.copyId) continue;
    const candidateCuts = part.features.filter((f): f is CadCut => f.type === 'cut' && f.sketchId === feature.sketch.id && !f.copyId);
    if (!candidateCuts.length) continue;
    const under = faceIsUnderside(part, feature.on);
    const boundaryPoints = under ? flipUnderside(pieceOutline) : pieceOutline;
    const origRegions = sketchRegions(feature.sketch, CAD_CHORD_TOLERANCE, {
      boundary: { id: origBoundaryId, points: boundaryPoints },
    });
    const validCuts = candidateCuts.flatMap(cut => {
      const region = origRegions.find(r => r.id === cut.regionId);
      if (!region) return [];
      if (cut.depth === 'through' && (region.curveIds.includes(origBoundaryId) || region.holes.length > 0)) return [];
      const netArea = area(region.points) - region.holes.reduce((sum, h) => sum + area(h), 0);
      return netArea >= MIN_CUT_AREA ? [{ cut, region }] : [];
    });
    if (!validCuts.length) continue;

    const newFaceId = `${pieceId}:${feature.id}`;
    const newSketchId = `${pieceId}:${feature.sketch.id}`;
    const idMap = new Map<string, string>([
      [feature.id, newFaceId],
      [feature.sketch.id, newSketchId],
      [originId(feature.sketch), `${newSketchId}:origin`],
    ]);
    for (const entity of feature.sketch.entities) if (!idMap.has(entity.id)) idMap.set(entity.id, `${pieceId}:${entity.id}`);
    for (const constraint of feature.sketch.constraints)
      if (!idMap.has(constraint.id)) idMap.set(constraint.id, `${pieceId}:${constraint.id}`);
    const remapLocal = (raw: string) => idMap.get(raw) ?? raw;
    const remappedSketch: CadSketch = {
      id: newSketchId,
      entities: feature.sketch.entities.map(entity => remapSketchEntity(entity, remapLocal)),
      constraints: feature.sketch.constraints.map(constraint => remapSketchConstraint(constraint, remapLocal)),
    };
    const remappedRegions = sketchRegions(remappedSketch, CAD_CHORD_TOLERANCE, {
      boundary: { id: pieceBoundaryId, points: boundaryPoints },
    });
    const remappedCuts: CadCut[] = [];
    for (const { cut, region } of validCuts) {
      const expectedRegionId = remapRegionId(cut.regionId, {
        remap: raw => (raw === origBoundaryId ? pieceBoundaryId : remapLocal(raw)),
      });
      const origCenter = bboxCenter(region.points);
      const matched =
        remappedRegions.find(r => r.id === expectedRegionId) ??
        remappedRegions.find(r => {
          const c = bboxCenter(r.points);
          return Math.abs(area(r.points) - area(region.points)) < 1e-3 && Math.hypot(c.x - origCenter.x, c.y - origCenter.y) < 1e-3;
        });
      if (matched && !(cut.depth === 'through' && (matched.curveIds.includes(pieceBoundaryId) || matched.holes.length > 0)))
        remappedCuts.push({ ...cut, id: `${pieceId}:${cut.id}`, sketchId: newSketchId, regionId: matched.id });
    }
    if (!remappedCuts.length) continue;
    retained.push({ ...feature, id: newFaceId, sketch: remappedSketch }, ...remappedCuts);
  }
  return retained.length ? retained : undefined;
}

/**
 * A piece of `part` split off by step `by`: a part of its own, drawn as `points` (with optional through `holes`),
 * in the part's place. Its outline's corners and sides are named after the piece, so a Fillet that rounds its edges,
 * which it keeps from `earlier`, finds them again each time the piece is made.
 */
function pieceOfPart(part: CadPart, id: string, name: string, points: Point[], holes: Point[][], by: string, earlier?: CadPart): CadPart {
  let sketch = createCadPart(name, part.thickness).sketch;
  for (const loop of [points, ...holes]) {
    const cleaned = cleanPolygon(loop);
    if (cleaned.length < 3) continue;
    cleaned.forEach((a, i) => {
      const b = cleaned[(i + 1) % cleaned.length]!;
      sketch = addLine(sketch, { x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    });
  }
  const sketchId = `${id}:sketch`;
  const named = new Map<string, string>([[originId(sketch), `${sketchId}:origin`]]);
  let corner = 0,
    side = 0;
  for (const entity of sketch.entities)
    if (!named.has(entity.id)) named.set(entity.id, entity.type === 'point' ? `${id}:v${corner++}` : `${id}:e${side++}`);
  sketch = {
    ...sketch,
    id: sketchId,
    entities: sketch.entities.map(entity =>
      entity.type === 'line'
        ? { ...entity, id: named.get(entity.id)!, startId: named.get(entity.startId)!, endId: named.get(entity.endId)! }
        : { ...entity, id: named.get(entity.id)! }
    ),
  };
  const features = retainPieceFeatures(part, id, points);
  // Its own outline, whole: none of the part's picked regions, features, copies, patterns or its split.
  const {
    features: _features,
    copies: _copies,
    pattern: _pattern,
    regions: _regions,
    addedRegions: _added,
    fillets: _fillets,
    split: _split,
    moreSplits: _moreSplits,
    piece: _piece,
    ...shape
  } = part;
  return {
    ...shape,
    id,
    name,
    sketch,
    pieceOf: { partId: part.id, by },
    ...(features && { features }),
    ...(earlier?.fillets?.length && { fillets: earlier.fillets }),
    // What was made on it after it was split off stays with it: its copies and Transforms, and its own Splits.
    ...(earlier?.copies?.length && { copies: earlier.copies }),
    ...(earlier?.pattern && { pattern: earlier.pattern }),
    ...(earlier?.moved && { moved: earlier.moved }),
    ...(earlier?.split && { split: earlier.split }),
    ...(earlier?.moreSplits && { moreSplits: earlier.moreSplits }),
  } as CadPart;
}

/** A polygon's side of a line: the points with (p − o)·n ≥ 0, cut off where the line crosses it. */
export function clipToSide(points: { x: number; y: number }[], line: { x: number; y: number; nx: number; ny: number }) {
  const side = (p: { x: number; y: number }) => (p.x - line.x) * line.nx + (p.y - line.y) * line.ny;
  const kept: { x: number; y: number }[] = [];
  points.forEach((a, i) => {
    const b = points[(i + 1) % points.length]!;
    const sa = side(a),
      sb = side(b);
    if (sa >= 0) kept.push(a);
    if (sa >= 0 !== sb >= 0) {
      const t = sa / (sa - sb);
      kept.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
    }
  });
  // A crossing at a corner is that corner: each point once, the last not the first again.
  const same = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y) < 1e-6;
  const distinct = kept.filter((p, i) => i === 0 || !same(p, kept[i - 1]!));
  while (distinct.length > 1 && same(distinct[0]!, distinct.at(-1)!)) distinct.pop();
  return distinct;
}

/** A part's Split steps in order, the first and those after it. */
export const cadPartSplits = (part: CadPart): CadPartSplit[] => (part.split ? [part.split, ...(part.moreSplits ?? [])] : []);

/**
 * The sides of a part its Splits cut it into, in its sketch's coordinates: `near`, which the owner keeps (first piece
 * of its kept side), `pieces` emitted as parts of their own, and `appliedIds` listing every Split that actually cut the
 * part regardless of `keep`. None when no Split cuts the part.
 */
export function splitSides(part: CadPart): { near: Point[]; nearHoles: Point[][]; pieces: SplitPiece[]; appliedIds: string[] } | null {
  const splits = cadPartSplits(part).filter(split => !split.suppressed && split.line);
  if (!splits.length) return null;
  const base = evaluateCadPart({ ...part, split: undefined, moreSplits: undefined } as CadPart).part;
  if (!base) return null;
  let owner: SplitRegion = { points: base.outline, holes: base.holes };
  const pieces: SplitPiece[] = [];
  const appliedIds: string[] = [];
  for (const split of splits) {
    const line = split.line!;
    const effectiveLine = split.keep === 'far' ? { ...line, nx: -line.nx || 0, ny: -line.ny || 0 } : line;
    const { near: keptSide, far: otherSide } = splitPlanarFaces(owner.points, owner.holes, effectiveLine);
    if (!keptSide.length || !otherSide.length) continue;
    appliedIds.push(split.id);
    owner = keptSide[0]!;
    if ((split.keep ?? 'both') === 'both') {
      otherSide.forEach((region, index) => {
        pieces.push({
          id: index === 0 ? `${part.id}-${split.id}` : `${part.id}-${split.id}-${index + 1}`,
          split,
          far: region.points,
          holes: region.holes,
        });
      });
    }
    const keptTag = split.keep === 'far' ? 'far' : 'near';
    for (let k = 1; k < keptSide.length; k++) {
      const region = keptSide[k]!;
      pieces.push({
        id: `${part.id}-${split.id}-${keptTag}-${k + 1}`,
        split,
        far: region.points,
        holes: region.holes,
      });
    }
  }
  return appliedIds.length ? { near: owner.points, nearHoles: owner.holes, pieces, appliedIds } : null;
}

/**
 * The two sides of a part its first Split's plane cuts it into, in its sketch's coordinates: `near`, which it keeps, and
 * `far`. None when it has no Split, the plane misses it, doesn't stand across its sketch plane, or keeps only one side.
 */
export function splitHalves(part: CadPart): { near: Point[]; far: Point[] } | null {
  const sides = splitSides({ ...part, moreSplits: undefined } as CadPart);
  return sides?.pieces[0] ? { near: sides.near, far: sides.pieces[0].far } : null;
}

/** The design with its parts whole again: no pieces split off, and no part keeping only one of its pieces. */
export function withoutPartPieces(document: CadDocument): CadDocument {
  if (!document.parts.some(part => part.pieceOf || part.piece)) return document;
  return {
    ...document,
    parts: document.parts
      .filter(part => !part.pieceOf)
      .map(part => {
        if (!part.piece) return part;
        const { piece: _piece, ...whole } = part;
        return whole;
      }),
  };
}

/** The pieces a part's through cuts from one face sketch leave of it, when they run across it and leave several. */
function severed(part: CadPart): { sketchId: string; by: string; pieces: { id: string; points: Point[] }[] } | null {
  const cuts = cadCuts(part).filter(cut => cut.depth === 'through' && cut.removedBy && !cut.suppressed);
  if (!cuts.length) return null;
  const outline = evaluateCadPart(part).part?.outline;
  if (!outline) return null;
  for (const face of cadFaceSketches(part)) {
    const own = cuts.filter(cut => cut.sketchId === face.sketch.id);
    if (!own.length) continue;
    const regions = cadSketchRegions(part, face.sketch.id, outline);
    const cut = new Set(own.map(c => c.regionId));
    // Cut right across, the face is left in pieces with nothing around them: a through hole leaves the face whole.
    const left = regions.filter(region => !cut.has(region.id));
    if (left.length < 2 || left.some(region => region.holes.length)) continue;
    // In order across the face, so which piece the part keeps doesn't depend on how its sketch was drawn.
    const corner = (points: Point[]) => [Math.min(...points.map(p => p.x)), Math.min(...points.map(p => p.y))];
    left.sort((a, b) => corner(a.points)[0]! - corner(b.points)[0]! || corner(a.points)[1]! - corner(b.points)[1]!);
    const under = faceIsUnderside(part, face.on);
    return {
      sketchId: face.sketch.id,
      by: own[0]!.removedBy!,
      pieces: left.map(region => ({ id: region.id, points: under ? flipUnderside(region.points) : region.points })),
    };
  }
  return null;
}

function matchKeptHoleLoops(partId: string, holes: Point[][], originalLoops: EvaluatedCadLoop[]): EvaluatedCadLoop[] {
  const unused = new Set(originalLoops);
  return holes.map((hole, idx) => {
    const holeArea = area(hole);
    const holeCenter = bboxCenter(hole);
    let matched: EvaluatedCadLoop | undefined;
    for (const candidate of unused) {
      const candCenter = bboxCenter(candidate.points);
      if (
        Math.abs(area(candidate.points) - holeArea) <= 1e-2 * Math.max(1, holeArea) &&
        Math.hypot(candCenter.x - holeCenter.x, candCenter.y - holeCenter.y) <= 0.05
      ) {
        matched = candidate;
        break;
      }
    }
    if (matched) {
      unused.delete(matched);
      return { ...matched, points: hole };
    }
    return { id: `${partId}:profile:hole-${idx}`, entityIds: [], points: hole, kind: 'hole' };
  });
}

function filterOwnerFeatures(
  part: CadPart,
  outline: Point[],
  originalHoleLoops: EvaluatedCadLoop[],
  keptHoleLoops: EvaluatedCadLoop[]
): CadFeature[] | undefined {
  if (!part.features?.length) return part.features;
  const faceRegions = new Map<string, Set<string>>();
  for (const face of cadFaceSketches(part)) {
    faceRegions.set(face.sketch.id, new Set(cadSketchRegions(part, face.sketch.id, outline).map(r => r.id)));
  }
  const profileRegions = new Map(cadSketchRegions(part, part.sketch.id).map(r => [r.id, r]));

  let features = part.features.filter(feature => {
    if (feature.type !== 'cut') return true;
    if (feature.sketchId === part.sketch.id) {
      const region = profileRegions.get(feature.regionId);
      if (!region) return false;
      if (originalHoleLoops.some(loop => sameIds(loop.entityIds, region.curveIds))) {
        return keptHoleLoops.some(loop => sameIds(loop.entityIds, region.curveIds));
      }
      const inside = holeAwareInteriorPoint(region.points, region.holes);
      return !!inside && pointInPolygon(inside, outline);
    }
    return !!faceRegions.get(feature.sketchId)?.has(feature.regionId);
  });

  // Drop face sketches sitting on a cut floor whose parent cut was filtered out (and their own cuts).
  for (;;) {
    const cutIds = new Set(features.filter((f): f is CadCut => f.type === 'cut').map(f => f.id));
    const droppedSketches = new Set(
      features
        .filter(
          (f): f is Extract<CadFeature, { type: 'sketch' }> => f.type === 'sketch' && typeof f.on === 'object' && !cutIds.has(f.on.floorOf)
        )
        .map(f => f.sketch.id)
    );
    if (!droppedSketches.size) break;
    features = features.filter(
      f => !(f.type === 'sketch' && droppedSketches.has(f.sketch.id)) && !(f.type === 'cut' && droppedSketches.has(f.sketchId))
    );
  }
  return features;
}

/** A split part's own piece as its profile: that region's outline, with the cuts that split it off taken out. */
export function pieceProfile(part: CadPart, profile: EvaluatedCadPart): { part: CadPart; profile: EvaluatedCadPart } {
  // A Split part keeps the first piece of its kept side across its planes, with the holes and cuts that lie there.
  const splits = cadPartSplits(part).filter(split => !split.suppressed && split.line);
  if (splits.length) {
    let current: SplitRegion = { points: profile.outline, holes: profile.holes };
    let applied = 0;
    for (const split of splits) {
      const line = split.line!;
      const effectiveLine = split.keep === 'far' ? { ...line, nx: -line.nx || 0, ny: -line.ny || 0 } : line;
      const { near: keptSide, far: otherSide } = splitPlanarFaces(current.points, current.holes, effectiveLine);
      if (!keptSide.length || !otherSide.length) continue;
      current = keptSide[0]!;
      applied++;
    }
    if (applied > 0) {
      const outerLoop = profile.loops.find(candidate => candidate.kind === 'outer');
      const originalHoleLoops = profile.loops.filter(candidate => candidate.kind === 'hole');
      const keptHoleLoops = matchKeptHoleLoops(part.id, current.holes, originalHoleLoops);
      const features = filterOwnerFeatures(part, current.points, originalHoleLoops, keptHoleLoops);
      const { features: _prevFeatures, ...partWithoutFeatures } = part;
      return {
        part: features?.length ? { ...partWithoutFeatures, features } : partWithoutFeatures,
        profile: {
          ...profile,
          outline: current.points,
          holes: current.holes,
          loops: [
            { id: outerLoop?.id ?? `${part.id}:profile`, entityIds: outerLoop?.entityIds ?? [], points: current.points, kind: 'outer' },
            ...keptHoleLoops,
          ],
        },
      };
    }
  }
  const piece = part.piece;
  if (!piece) return { part, profile };
  const regions = cadSketchRegions(part, piece.sketchId, profile.outline);
  const region = regions.find(candidate => candidate.id === piece.regionId);
  const face = cadFaceSketches(part).find(candidate => candidate.sketch.id === piece.sketchId);
  if (!region || !face) return { part, profile };
  const outline = faceIsUnderside(part, face.on) ? flipUnderside(region.points) : region.points;
  // The face's other regions are the other pieces and the cuts between them: none of them is this piece's.
  const elsewhere = new Set(
    regions
      .filter(candidate => {
        const inside = holeAwareInteriorPoint(candidate.points, candidate.holes);
        return candidate.id !== region.id && !(inside && pointInPolygon(inside, region.points));
      })
      .map(candidate => candidate.id)
  );
  const features = part.features?.filter(
    feature => !(feature.type === 'cut' && feature.sketchId === piece.sketchId && elsewhere.has(feature.regionId))
  );
  const loop = profile.loops.find(candidate => candidate.kind === 'outer');
  return {
    part: { ...part, ...(features && { features }) },
    profile: {
      ...profile,
      outline,
      holes: [],
      loops: [{ id: loop?.id ?? `${part.id}:profile`, entityIds: loop?.entityIds ?? [], points: outline, kind: 'outer' }],
    },
  };
}
