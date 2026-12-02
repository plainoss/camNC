import { resolvePartPatterns, cadCopyName } from './partPatterns';
import { faceSupportPart, faceSupportShape } from './faceSupport';
import { resolveExtrudeSlants } from './extrudeDirections';
import { cadThinLine, evaluateCadPart, pointInPolygon } from './geometry';
import { CAD_IDENTITY_PLACEMENT, placePoint, rotateVector, turnAbout, type Vec3 } from './placement';
import type { CadDiagnostic, CadDocument, CadDrawnOn, CadPart, CadPlacement, CadPoint, EvaluatedCadPart } from './types';

/** A face as a frame: where its sketch's origin is, and which ways its x, y and outward normal point. */
interface Frame {
  origin: Vec3;
  x: Vec3;
  y: Vec3;
  z: Vec3;
  /** An edge face's length along its x. */
  length?: number;
}

const kPlanes: Record<'top' | 'front' | 'right', Frame> = {
  top: { origin: [0, 0, 0], x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] },
  front: { origin: [0, 0, 0], x: [1, 0, 0], y: [0, 0, 1], z: [0, -1, 0] },
  right: { origin: [0, 0, 0], x: [0, 1, 0], y: [0, 0, 1], z: [1, 0, 0] },
};
const add = (a: Vec3, b: Vec3, scale = 1): Vec3 => [a[0] + b[0] * scale, a[1] + b[1] * scale, a[2] + b[2] * scale];
const scale = (a: Vec3, by: number): Vec3 => [a[0] * by, a[1] * by, a[2] * by];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const tidy = (value: number) => {
  const rounded = Math.round(value * 1e9) / 1e9;
  return rounded === 0 ? 0 : rounded;
};

/** The unit quaternion that turns the standard axes onto a frame's. */
function rotationOf({ x, y, z }: Frame): [number, number, number, number] {
  const trace = x[0] + y[1] + z[2];
  let q: [number, number, number, number];
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    q = [(y[2] - z[1]) / s, (z[0] - x[2]) / s, (x[1] - y[0]) / s, s / 4];
  } else if (x[0] > y[1] && x[0] > z[2]) {
    const s = Math.sqrt(1 + x[0] - y[1] - z[2]) * 2;
    q = [s / 4, (y[0] + x[1]) / s, (z[0] + x[2]) / s, (y[2] - z[1]) / s];
  } else if (y[1] > z[2]) {
    const s = Math.sqrt(1 + y[1] - x[0] - z[2]) * 2;
    q = [(y[0] + x[1]) / s, s / 4, (z[1] + y[2]) / s, (z[0] - x[2]) / s];
  } else {
    const s = Math.sqrt(1 + z[2] - x[0] - y[1]) * 2;
    q = [(z[0] + x[2]) / s, (z[1] + y[2]) / s, s / 4, (x[1] - y[0]) / s];
  }
  const length = Math.hypot(...q);
  return q.map(value => tidy(value / length)) as [number, number, number, number];
}

/**
 * The sketch axes of a face looking straight up or down, as on the Top plane seen from above or below. Faces looking
 * sideways already run along their edge and up, as the Front and Right planes do.
 */
const kAxisFaces: { z: Vec3; x: Vec3; y: Vec3 }[] = [
  { z: [0, 0, 1], x: [1, 0, 0], y: [0, 1, 0] },
  { z: [0, 0, -1], x: [1, 0, 0], y: [0, -1, 0] },
];

/**
 * A face looking straight up or down sketches in the studio's x and y, from the studio's origin projected onto it: a
 * block's top is drawn on as the Top plane is, however the block was made. Other faces keep their own frame.
 */
function studioAligned(frame: Frame): Frame {
  const axes = kAxisFaces.find(candidate => dot(candidate.z, frame.z) > 1 - 1e-9);
  if (!axes) return frame;
  const along = dot(frame.origin, axes.z);
  return {
    origin: scale(axes.z, along).map(tidy) as Vec3,
    x: axes.x,
    y: axes.y,
    z: axes.z,
    ...(frame.length !== undefined && { length: frame.length }),
  };
}

/** Points in one frame's sketch coordinates as another frame on the same plane has them. */
const reframed = (points: CadPoint[], from: Frame, to: Frame): CadPoint[] =>
  points.map(p => {
    const world = add(add(from.origin, from.x, p.x), from.y, p.y),
      offset = add(world, to.origin, -1);
    return { x: tidy(dot(offset, to.x)), y: tidy(dot(offset, to.y)) };
  });

/** A frame given in a part's own coordinates, carried into the assembly with the part's placement. */
const carried = (placement: CadPlacement, frame: Frame): Frame => ({
  origin: placePoint(placement, frame.origin),
  x: rotateVector(placement.rotation, frame.x),
  y: rotateVector(placement.rotation, frame.y),
  z: rotateVector(placement.rotation, frame.z),
});

/**
 * One face of a part, in its own coordinates. The top looks up; the underside is seen from below, so its x runs the
 * other way. An edge face runs along an outline line, its x along the line (counterclockwise round the part), its y up
 * the part's thickness and its normal outwards.
 */
function partFace(part: CadPart, evaluated: EvaluatedCadPart, face: Extract<CadDrawnOn['on'], { partId: string }>['face']): Frame | string {
  if (face === 'top') return { origin: [0, 0, part.thickness], x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
  if (face === 'underside') return { origin: [0, 0, 0], x: [-1, 0, 0], y: [0, 1, 0], z: [0, 0, -1] };
  const line = part.sketch.entities.find(entity => entity.id === face.edge);
  if (line?.type !== 'line') return 'The edge it was drawn on is gone.';
  const point = (id: string) => part.sketch.entities.find(entity => entity.id === id) as CadPoint | undefined;
  let a = point(line.startId),
    b = point(line.endId);
  if (!a || !b) return 'The edge it was drawn on is gone.';
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  let d = { x: (b.x - a.x) / length, y: (b.y - a.y) / length };
  // Outward is to the right of a counterclockwise walk. If that's inside, walk the line the other way.
  if (pointInPolygon({ x: (a.x + b.x) / 2 + d.y * 0.01, y: (a.y + b.y) / 2 - d.x * 0.01 }, evaluated.outline)) {
    [a, b] = [b, a];
    d = { x: -d.x, y: -d.y };
  }
  return { origin: [a.x, a.y, 0], x: [d.x, d.y, 0], y: [0, 0, 1], z: [d.y, -d.x, 0], length };
}

/**
 * Parts that others are placed against: drawn on, copied by a transform, or circularly patterned. One with no
 * placement of its own stays at the origin, where they were placed against it.
 */
export const cadDrawnOnSupports = (document: CadDocument): Set<string> =>
  new Set([
    ...document.parts.flatMap(part => (part.drawnOn && 'partId' in part.drawnOn.on ? [part.drawnOn.on.partId] : [])),
    ...document.parts.flatMap(part => (part.copies?.some(copy => copy.offset) ? [part.id] : [])),
    // A circular pattern needs a fixed seed frame even when the seed was previously in the unplaced-parts layout.
    ...document.parts.flatMap(part => (part.pattern?.circular ? [part.id] : [])),
  ]);

/** Where a part sits: its placement, or the origin for an unplaced part others are drawn on. */
export function effectivePlacement(part: CadPart, supports: ReadonlySet<string>): CadPlacement | undefined {
  return part.placement ?? (supports.has(part.id) ? CAD_IDENTITY_PLACEMENT : undefined);
}

/**
 * The placement of every part drawn on a plane or another part's face, worked out from that face as the parts are now,
 * so a part follows the one it's drawn on. Parts are placed in the order they depend on each other.
 */
export function resolveDrawnPlacements(
  document: CadDocument,
  evaluated: readonly EvaluatedCadPart[] = []
): { document: CadDocument; diagnostics: CadDiagnostic[] } {
  const placed = placeDrawnParts(document, evaluated);
  // A part extruded along a direction goes along it as it is now, from where the part is now.
  const slanted = resolveExtrudeSlants(placed.document);
  return { document: slanted.document, diagnostics: [...placed.diagnostics, ...slanted.diagnostics] };
}

function placeDrawnParts(
  document: CadDocument,
  evaluated: readonly EvaluatedCadPart[]
): { document: CadDocument; diagnostics: CadDiagnostic[] } {
  if (!document.parts.some(part => part.drawnOn)) return { document, diagnostics: [] };
  const diagnostics: CadDiagnostic[] = [];
  const byId = new Map(document.parts.map(part => [part.id, part]));
  const shapes = new Map(evaluated.map(part => [part.partId, part]));
  const placed = new Map<string, CadPlacement | undefined>();
  const visiting = new Set<string>();
  // Parts that couldn't be placed, so none drawn on them is placed against a stale frame.
  const failed = new Set<string>();
  const place = (part: CadPart): CadPlacement | undefined => {
    if (placed.has(part.id)) return placed.get(part.id);
    if (!part.drawnOn) {
      placed.set(part.id, part.placement);
      return part.placement;
    }
    const problem = (message: string) => {
      if (failed.has(part.id)) return part.placement;
      failed.add(part.id);
      diagnostics.push({ code: 'drawn-on-unresolved', severity: 'warning', partId: part.id, message: `${part.name}: ${message}` });
      placed.set(part.id, part.placement);
      return part.placement;
    };
    if (visiting.has(part.id)) return problem('It’s drawn on a part that is drawn on it.');
    visiting.add(part.id);
    const { on, offset, inward } = part.drawnOn;
    let frame: Frame;
    if ('plane' in on) frame = kPlanes[on.plane];
    else {
      const support = byId.get(on.partId);
      if (!support) return problem('The part it was drawn on is gone.');
      const originalPlacement = place(support) ?? CAD_IDENTITY_PLACEMENT;
      // Resolve the copy after its source is placed, so a moved source or changed pattern never leaves a stale attachment.
      const copy = on.copyId
        ? resolvePartPatterns({
            ...document,
            parts: document.parts.map(candidate =>
              candidate.id === support.id
                ? { ...support, placement: originalPlacement }
                : placed.has(candidate.id)
                  ? { ...candidate, placement: placed.get(candidate.id) }
                  : candidate
            ),
          })
            .parts.find(candidate => candidate.id === support.id)!
            .copies?.find(copy => copy.id === on.copyId)
        : undefined;
      if (on.copyId && (!copy || !copy.placement)) return problem('The copy it was drawn on is gone or unplaced.');
      const supportPlacement = copy?.placement ?? originalPlacement;
      const facePart = faceSupportPart(support, copy);
      if (failed.has(support.id)) return problem(`${support.name} can’t be placed, so neither can this.`);
      const shape = copy?.mirrored ? faceSupportShape(support, copy) : (shapes.get(support.id) ?? evaluateCadPart(support).part);
      if (!shape) return problem(`${support.name} can’t be worked out, so neither can where this goes.`);
      const face = partFace(facePart, shape, on.face);
      if (typeof face === 'string') return problem(face);
      frame = studioAligned(carried(supportPlacement, face));
    }
    visiting.delete(part.id);
    let placement: CadPlacement;
    if (part.thin) {
      // A thin board stands on its line: along it, out from the face (or into it), and across it by its thickness.
      const line = cadThinLine(part);
      if ('error' in line) return problem(line.error);
      const length = Math.hypot(line.b.x - line.a.x, line.b.y - line.a.y);
      const x = add(scale(frame.x, (line.b.x - line.a.x) / length), frame.y, (line.b.y - line.a.y) / length);
      const y = inward ? scale(frame.z, -1) : frame.z;
      const z = cross(x, y);
      let origin = add(add(add(frame.origin, frame.z, offset), frame.x, line.a.x), frame.y, line.a.y);
      if (part.thin.midPlane) origin = add(origin, z, -part.thickness / 2);
      placement = { position: origin.map(tidy) as Vec3, rotation: rotationOf({ origin, x, y, z }) };
    } else {
      const along = offset - (part.symmetric ? part.thickness / 2 : inward ? part.thickness : 0);
      placement = {
        position: add(frame.origin, frame.z, along).map(tidy) as Vec3,
        rotation: rotationOf(frame),
      };
    }
    // A transform without copying moves the part from where it's drawn.
    const move = part.moved;
    /** A picked direction, from where its plane or face is being placed now rather than where it was. */
    const along = (direction: { along: CadDrawnOn['on']; flip?: boolean }): Vec3 | null => {
      let normal: Vec3;
      if ('plane' in direction.along) normal = kPlanes[direction.along.plane].z;
      else {
        const source = byId.get(direction.along.partId);
        if (!source) return null;
        const placement = place(source);
        const current = resolvePartPatterns({
          ...document,
          parts: document.parts.map(candidate =>
            candidate.id === source.id
              ? { ...source, placement }
              : placed.has(candidate.id)
                ? { ...candidate, placement: placed.get(candidate.id) }
                : candidate
          ),
        });
        const face = cadFaceFrame(current, direction.along);
        if ('error' in face) return null;
        normal = face.normal;
      }
      return scale(normal, direction.flip ? -1 : 1);
    };
    if (move && 'by' in move && move.turn) placement = turnAbout(placement, move.turn.about, move.turn.axis, move.turn.degrees);
    const moved = move && ('by' in move ? move.by : along(move)?.map(value => value * move.distance));
    if (moved) placement = { ...placement, position: placement.position.map((value, axis) => tidy(value + moved[axis]!)) as Vec3 };
    placed.set(part.id, placement);
    return placement;
  };
  const parts = document.parts.map(part => {
    if (!part.drawnOn) return part;
    const placement = place(part);
    return placement && JSON.stringify(placement) !== JSON.stringify(part.placement) ? { ...part, placement } : part;
  });
  return { document: parts.every((part, i) => part === document.parts[i]) ? document : { ...document, parts }, diagnostics };
}

/**
 * Where a face of one part sits in another part's sketch: the face's outline as that sketch sees it, for drawing a
 * part on it. Only the faces a part can be drawn on have one.
 */
export function drawnOnOutline(document: CadDocument, part: CadPart): CadPoint[] | null {
  const on = part.drawnOn?.on;
  if (!on || 'plane' in on) return null;
  const support = document.parts.find(candidate => candidate.id === on.partId);
  const facePart = support && faceSupportPart(support, on.copyId ? support.copies?.find(copy => copy.id === on.copyId) : undefined);
  const shape = support && faceSupportShape(support, on.copyId ? support.copies?.find(copy => copy.id === on.copyId) : undefined);
  if (!support || !shape) return null;
  const face = partFace(facePart!, shape, on.face);
  if (typeof face === 'string') return null;
  const own =
    on.face === 'top'
      ? shape.outline
      : on.face === 'underside'
        ? shape.outline.map(p => ({ x: -p.x, y: p.y })).reverse()
        : [
            { x: 0, y: 0 },
            { x: face.length!, y: 0 },
            { x: face.length!, y: support.thickness },
            { x: 0, y: support.thickness },
          ];
  return drawnOnReframe(document, part)?.(own) ?? null;
}

/**
 * Points given in the coordinates of the face a part is drawn on (its support's sketch for a top, that seen from below
 * for an underside, along the edge and up for an edge face) as the part's own sketch has them: a face looking up or
 * down is sketched in the studio's x and y.
 */
export function drawnOnReframe(document: CadDocument, part: CadPart): ((points: CadPoint[]) => CadPoint[]) | null {
  const on = part.drawnOn?.on;
  if (!on || 'plane' in on) return null;
  const support = document.parts.find(candidate => candidate.id === on.partId);
  const copy = support && on.copyId ? support.copies?.find(candidate => candidate.id === on.copyId) : undefined;
  if (!support || (on.copyId && !copy)) return null;
  const shape = faceSupportShape(support, copy);
  if (!shape) return null;
  const face = partFace(faceSupportPart(support, copy), shape, on.face);
  if (typeof face === 'string') return null;
  const placed = carried(copy?.placement ?? readingPlacement(document, support), face);
  const aligned = studioAligned(placed);
  return aligned === placed ? points => points : points => reframed(points, placed, aligned);
}

/**
 * Which face of a part a click landed on, from where it hit and which way the face looks, both in the assembly. A
 * face a part can be drawn on is its top, its underside, or the edge face along one of its outline's lines.
 */
export function partFaceAt(
  part: CadPart,
  placement: CadPlacement,
  point: Vec3,
  normal: Vec3
): Extract<CadDrawnOn['on'], { partId: string }>['face'] | null {
  const back = [-placement.rotation[0], -placement.rotation[1], -placement.rotation[2], placement.rotation[3]];
  const local = rotateVector(back, [point[0] - placement.position[0], point[1] - placement.position[1], point[2] - placement.position[2]]);
  const facing = rotateVector(back, normal);
  // A pocket's floor looks the same way as the top, but isn't the face a part would sit on.
  if (facing[2] > 0.99) return Math.abs(local[2] - part.thickness) < 0.5 ? 'top' : null;
  if (facing[2] < -0.99) return Math.abs(local[2]) < 0.5 ? 'underside' : null;
  // A thin board's edges aren't lines of its sketch, so only its faces can be drawn on.
  if (Math.abs(facing[2]) > 0.01 || part.thin) return null;
  const at = (id: string) => part.sketch.entities.find(entity => entity.id === id) as CadPoint | undefined;
  let best: { id: string; distance: number } | null = null;
  for (const entity of part.sketch.entities) {
    if (entity.type !== 'line' || entity.construction) continue;
    const a = at(entity.startId),
      b = at(entity.endId);
    if (!a || !b) continue;
    const dx = b.x - a.x,
      dy = b.y - a.y,
      length = Math.hypot(dx, dy);
    // The face runs along the line, so the line is square to the way the face looks.
    if (length < 1e-9 || Math.abs((dx * facing[0] + dy * facing[1]) / length) > 0.01) continue;
    const t = Math.max(0, Math.min(1, ((local[0] - a.x) * dx + (local[1] - a.y) * dy) / (length * length)));
    const distance = Math.hypot(local[0] - a.x - t * dx, local[1] - a.y - t * dy);
    if (distance < 0.5 && (!best || distance < best.distance)) best = { id: entity.id, distance };
  }
  return best ? { edge: best.id } : null;
}

/** A face as the studio sees it: its sketch's origin, which ways the sketch's x and y run, and which way it looks. */
export interface CadFaceFrame {
  origin: Vec3;
  x: Vec3;
  y: Vec3;
  normal: Vec3;
  /** An edge face's length along its x. */
  length?: number;
  /**
   * A point of the face itself, where its own outline starts, when the sketch's origin isn't on it: a face looking up
   * or down is sketched from the studio's origin projected onto it, which can lie off the face.
   */
  anchor?: Vec3;
}
/** A direction along one of the studio's axes. */
export type CadAxisDirection = '+x' | '-x' | '+y' | '-y' | '+z' | '-z';

const kDirections: Record<CadAxisDirection, Vec3> = {
  '+x': [1, 0, 0],
  '-x': [-1, 0, 0],
  '+y': [0, 1, 0],
  '-y': [0, -1, 0],
  '+z': [0, 0, 1],
  '-z': [0, 0, -1],
};
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
/** The axis direction a vector points along, if it points along one. */
const directionOf = (v: Vec3) =>
  (Object.keys(kDirections) as CadAxisDirection[]).find(direction => dot(kDirections[direction], v) > 1 - 1e-6);
const onOutline = (p: CadPoint, outline: CadPoint[]) =>
  outline.some((a, i) => {
    const b = outline[(i + 1) % outline.length]!;
    const dx = b.x - a.x,
      dy = b.y - a.y,
      length = Math.hypot(dx, dy);
    if (length < 1e-9) return Math.hypot(p.x - a.x, p.y - a.y) < 1e-6;
    const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (length * length);
    return t > -1e-9 && t < 1 + 1e-9 && Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / length < 1e-6;
  });

/** Where a part sits for reading its faces: as placed, or at the origin while it isn't placed yet. */
const readingPlacement = (document: CadDocument, part: CadPart) =>
  effectivePlacement(part, cadDrawnOnSupports(document)) ?? CAD_IDENTITY_PLACEMENT;

/**
 * Where a plane or a part's face is in the studio, as a sketch drawn on it sees it. Read from the document as solved.
 *
 * - The top plane's x and y are the studio's x and y. The front plane's x is the studio's +x and its y is +z, looking
 *   towards -y. The right plane's x is +y and its y is +z, looking towards +x. All start at the studio's origin.
 * - A part's top is its own sketch lifted to its thickness. Its underside is seen from below, starting at the sketch's
 *   origin, with x along the part's -x.
 * - An edge face starts where its outline line starts, walking the outline counterclockwise as seen from the top, at
 *   the part's underside. Its x runs along the line that way, its y up the thickness, and it looks outwards.
 */
export function cadFaceFrame(document: CadDocument, on: CadDrawnOn['on']): CadFaceFrame | { error: string } {
  const frame = (f: Frame): CadFaceFrame => ({
    origin: f.origin.map(tidy) as Vec3,
    x: f.x.map(tidy) as Vec3,
    y: f.y.map(tidy) as Vec3,
    normal: f.z.map(tidy) as Vec3,
    ...(f.length !== undefined && { length: f.length }),
  });
  if ('plane' in on) return frame(kPlanes[on.plane]);
  const placed = placedFace(document, on);
  if ('error' in placed) return placed;
  const aligned = studioAligned(placed);
  return { ...frame(aligned), ...(aligned.origin !== placed.origin && { anchor: placed.origin.map(tidy) as Vec3 }) };
}

/** A part's face where it is, in its own axes: a side face's x runs along its edge, the way its outline goes round. */
function placedFace(document: CadDocument, on: Extract<CadDrawnOn['on'], { partId: string }>): Frame | { error: string } {
  const part = document.parts.find(candidate => candidate.id === on.partId);
  if (!part) return { error: 'That part is gone.' };
  const copy = on.copyId ? part.copies?.find(copy => copy.id === on.copyId) : undefined;
  if (on.copyId && (!copy || !copy.placement)) return { error: 'That copy is gone or unplaced.' };
  const facePart = faceSupportPart(part, copy);
  const shape = faceSupportShape(part, copy);
  if (!shape) return { error: `${part.name} can’t be worked out until its sketch is fixed.` };
  const face = partFace(facePart, shape, on.face);
  if (typeof face === 'string') return { error: `${part.name}: ${face}` };
  const placed = carried(copy?.placement ?? readingPlacement(document, part), face);
  return face.length === undefined ? placed : { ...placed, length: face.length };
}

/**
 * A part's straight edge where it is in the studio, on its top or its underside: from where it starts to where it ends
 * as the outline goes round, with the side face's outward normal and the part's up.
 */
export function cadPartEdge(
  document: CadDocument,
  at: { partId: string; copyId?: string; edge: string; side: 'top' | 'underside' }
): { a: Vec3; b: Vec3; outward: Vec3; up: Vec3 } | { error: string } {
  const placed = placedFace(document, { partId: at.partId, ...(at.copyId && { copyId: at.copyId }), face: { edge: at.edge } });
  if ('error' in placed) return placed;
  const part = document.parts.find(candidate => candidate.id === at.partId)!;
  const copy = at.copyId ? part.copies?.find(copy => copy.id === at.copyId) : undefined;
  const height = at.side === 'top' ? faceSupportPart(part, copy).thickness : 0;
  const a = add(placed.origin, placed.y, height);
  return { a: a.map(tidy) as Vec3, b: add(a, placed.x, placed.length!).map(tidy) as Vec3, outward: placed.z, up: placed.y };
}

/** Every flat face of a part a new part can be drawn on, with where it is in the studio. */
export function cadPartFaces(document: CadDocument, part: CadPart) {
  const shape = evaluateCadPart(part).part;
  if (!shape) return null;
  const faces: { face: Extract<CadDrawnOn['on'], { partId: string }>['face']; frame: CadFaceFrame }[] = [];
  const add = (face: (typeof faces)[number]['face']) => {
    const frame = cadFaceFrame(document, { partId: part.id, face });
    if (!('error' in frame)) faces.push({ face, frame });
  };
  add('top');
  add('underside');
  const at = (id: string) => part.sketch.entities.find(entity => entity.id === id) as CadPoint | undefined;
  for (const entity of part.sketch.entities) {
    if (entity.type !== 'line' || entity.construction) continue;
    const a = at(entity.startId),
      b = at(entity.endId);
    if (a && b && onOutline(a, shape.outline) && onOutline(b, shape.outline)) add({ edge: entity.id });
  }
  return faces;
}

/**
 * The face of a part that looks in a direction of the studio, for drawing on it by what it is rather than by an ID.
 * Of several faces looking the same way, such as a notched edge, it's the one furthest out. When no face looks that
 * way, the error lists the ways its faces do look.
 */
export function cadFaceFacing(
  document: CadDocument,
  partId: string,
  direction: CadAxisDirection
): { face: Extract<CadDrawnOn['on'], { partId: string }>['face'] } | { error: string } {
  const part = document.parts.find(candidate => candidate.id === partId);
  if (!part) return { error: 'That part is gone.' };
  const faces = cadPartFaces(document, part);
  if (!faces) return { error: `${part.name} can’t be worked out until its sketch is fixed.` };
  const want = kDirections[direction];
  const facing = faces
    .filter(({ frame }) => dot(frame.normal, want) > 1 - 1e-6)
    .sort((a, b) => dot(b.frame.origin, want) - dot(a.frame.origin, want));
  if (facing.length) return { face: facing[0]!.face };
  const named = faces.map(({ face, frame }) => {
    const way = directionOf(frame.normal);
    return face === 'top' || face === 'underside' ? `${way ?? 'slanted'} (${face})` : way;
  });
  const ways = [...new Set(named.filter(Boolean))];
  const slanted = named.filter(way => way === undefined).length;
  return {
    error: `${part.name} has no face pointing ${direction}. Its faces point ${ways.join(', ')}${slanted ? `, plus ${slanted} slanted` : ''}.`,
  };
}

/** A plane or face named as a person reads it, by the way it looks in the studio: "Side's +z face", "Side's top (+x)". */
export function cadFaceName(document: CadDocument, on: CadDrawnOn['on']): string {
  if ('plane' in on) return `the ${on.plane} plane`;
  const part = document.parts.find(candidate => candidate.id === on.partId);
  if (!part) return 'a part that is gone';
  const index = on.copyId ? part.copies?.findIndex(copy => copy.id === on.copyId) : undefined;
  const name = index !== undefined && index >= 0 ? cadCopyName(part, index) : part.name;
  const frame = cadFaceFrame(document, on);
  if ('error' in frame) return `${name}'s missing edge`;
  if (on.face === 'top' || on.face === 'underside') {
    const looks = directionOf(frame.normal);
    return looks ? `${name}'s ${on.face} (${looks})` : `${name}'s ${on.face}`;
  }
  const way = directionOf(frame.normal);
  return way ? `${name}'s ${way} face` : `${name}'s slanted edge face`;
}
