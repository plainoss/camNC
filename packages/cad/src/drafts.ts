import type { CadDiagnostic, CadDocument, CadDraft, CadPart, CadPoint, EvaluatedCadPart } from './types';

type Vec3 = [number, number, number];
type Plane = { normal: Vec3; offset: number };

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(...v);
  return v.map(value => value / length) as Vec3;
};
const scaled = (v: Vec3, k: number): Vec3 => [v[0] * k, v[1] * k, v[2] * k];
const sum = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

/** Where a part's top lands from its sketch: its slant, or straight up by its thickness. */
const rise = (part: CadPart, evaluated: EvaluatedCadPart): Vec3 => part.slant ?? [0, 0, evaluated.thickness];

/** Twice the signed area of a loop: positive counterclockwise. */
const area2 = (loop: readonly CadPoint[]) =>
  loop.reduce((total, p, i) => {
    const q = loop[(i + 1) % loop.length]!;
    return total + p.x * q.y - q.x * p.y;
  }, 0);

/** Whether `p` lies on the segment from `a` to `b`. */
function onSegment(p: CadPoint, a: CadPoint, b: CadPoint) {
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  if (length < 1e-9) return false;
  const across = ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / length;
  const along = ((b.x - a.x) * (p.x - a.x) + (b.y - a.y) * (p.y - a.y)) / length;
  return Math.abs(across) < 1e-6 && along > -1e-6 && along < length + 1e-6;
}

/**
 * The side faces of a part: one along each segment of its outline, running counterclockwise round it, with its outward
 * normal in the part's frame and the sketch line it runs along, if one does.
 */
export function cadSideFaces(part: CadPart, evaluated: EvaluatedCadPart) {
  const outline = area2(evaluated.outline) > 0 ? evaluated.outline : [...evaluated.outline].reverse();
  const top = rise(part, evaluated);
  const at = (id: string) => part.sketch.entities.find(entity => entity.id === id) as CadPoint | undefined;
  const lines = part.sketch.entities.flatMap(entity => {
    if (entity.type !== 'line' || entity.construction) return [];
    const a = at(entity.startId),
      b = at(entity.endId);
    return a && b ? [{ id: entity.id, a, b }] : [];
  });
  return outline.map((a, i) => {
    const b = outline[(i + 1) % outline.length]!;
    const line = lines.find(candidate => onSegment(a, candidate.a, candidate.b) && onSegment(b, candidate.a, candidate.b));
    const normal = unit(cross([b.x - a.x, b.y - a.y, 0], top));
    return { a, b, normal, offset: dot(normal, [a.x, a.y, 0]), ...(line && { edge: line.id }) };
  });
}

/**
 * The half-spaces a drafted part is: its underside, its top, and each side face, those its Draft steps pick turned about
 * where they cross the step's neutral plane. Only a part whose outline is convex, with no holes, can be made so yet.
 */
export function draftedSolid(part: CadPart, evaluated: EvaluatedCadPart): { planes: Plane[] } | { problem: CadDiagnostic } {
  const fail = (message: string) => ({
    problem: { code: 'draft', severity: 'error' as const, partId: part.id, message: `${part.name}: ${message}` },
  });
  const drafts = (part.drafts ?? []).filter(draft => !draft.suppressed);
  if (evaluated.holes.length || evaluated.cuts?.length) return fail('Draft works on a part without holes or cuts yet.');
  const faces = cadSideFaces(part, evaluated);
  const turns = faces.map((face, i) => {
    const b = faces[(i + 1) % faces.length]!;
    return (face.b.x - face.a.x) * (b.b.y - b.a.y) - (face.b.y - face.a.y) * (b.b.x - b.a.x);
  });
  if (turns.some(turn => turn < -1e-9)) return fail('Draft works on a part whose outline bulges outward all round yet.');
  const top = rise(part, evaluated);
  const planes: Plane[] = [
    { normal: [0, 0, -1], offset: 0 },
    { normal: [0, 0, 1], offset: top[2] },
  ];
  for (const face of faces) {
    let { normal, offset } = face;
    for (const draft of drafts) {
      if (!face.edge || !draft.faces.includes(face.edge)) continue;
      if (!draft.plane) return fail('Its draft’s neutral plane is gone.');
      const pull = unit(draft.plane.normal);
      const axis = cross(normal, pull);
      const sine = Math.hypot(...axis);
      if (sine < 1e-9) return fail('A drafted face can’t lie along its neutral plane.');
      // Where the face crosses the neutral plane: a point on both.
      const c = dot(normal, pull),
        g = dot(pull, draft.plane.origin);
      const point = sum(scaled(normal, (offset - g * c) / (1 - c * c)), scaled(pull, (g - offset * c) / (1 - c * c)));
      const angle = ((draft.flip ? -1 : 1) * draft.degrees * Math.PI) / 180;
      // Turned toward the pull direction, so the part narrows along it.
      const toward = scaled(sum(pull, scaled(normal, -c)), 1 / sine);
      normal = unit(sum(scaled(normal, Math.cos(angle)), scaled(toward, Math.sin(angle))));
      offset = dot(normal, point);
    }
    planes.push({ normal, offset });
  }
  return { planes };
}

/** The side face of a part, by its sketch line, that looks most nearly along `normal`, in the part's frame. */
export function cadSideFaceAt(part: CadPart, evaluated: EvaluatedCadPart, normal: Vec3): string | null {
  let best: { edge: string; dot: number } | null = null;
  for (const face of cadSideFaces(part, evaluated)) {
    if (!face.edge) continue;
    const along = dot(face.normal, unit(normal));
    if (along > 0.99 && (!best || along > best.dot)) best = { edge: face.edge, dot: along };
  }
  return best?.edge ?? null;
}

/** The document with a Draft step put on its part, or changed in place when it's there already. */
export function setDraft(document: CadDocument, partId: string, draft: CadDraft): CadDocument {
  return {
    ...document,
    revision: document.revision + 1,
    parts: document.parts.map(part => {
      if (part.id !== partId) return part;
      const drafts = part.drafts ?? [];
      return {
        ...part,
        drafts: drafts.some(candidate => candidate.id === draft.id)
          ? drafts.map(candidate => (candidate.id === draft.id ? draft : candidate))
          : [...drafts, draft],
      };
    }),
  };
}

/** Deletes a Draft step; its part goes back to its faces as extruded. */
export function removeDraft(document: CadDocument, partId: string, draftId: string): CadDocument {
  return {
    ...document,
    revision: document.revision + 1,
    parts: document.parts.map(part => {
      if (part.id !== partId || !part.drafts) return part;
      const { drafts, ...rest } = part;
      const left = drafts.filter(draft => draft.id !== draftId);
      return left.length ? { ...rest, drafts: left } : rest;
    }),
  };
}
