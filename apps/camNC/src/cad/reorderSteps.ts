import { cadFolderForPart, cadFolderIssue, designSteps, isCadBody, isSpatialRemoval, type CadDocument, type CadPart } from '@wbcnc/cad';
import type { DesignStep } from '@wbcnc/cad';
import { kListEnd, kPlaneDrop } from './stepDrop';

/** The parts a part is built on: drawn on, sketched from, added to or cut into. They come before it. */
function builtOn(part: CadPart): string[] {
  const on = part.drawnOn?.on;
  return [
    ...(on && !('plane' in on) ? [on.partId] : []),
    ...(part.sketchOf ? [part.sketchOf] : []),
    ...(part.addTo ? [part.addTo] : []),
    ...(part.remove?.targets ?? []),
  ];
}

/**
 * Why a new part order would lose a cut: an Extrude → Remove with no picked scope cuts every body made before it (see
 * removalTargets), so a body taken from before it to after it would silently stop being cut. Removes that cut nothing
 * don't hold a body back: suppressed ones or those in a suppressed folder, sketch-only ones, and holes or Removes with no
 * plane or edge to cut from, which applyExtrudeRemovals leaves out too.
 */
function lostRemoval(document: CadDocument, parts: CadPart[]): string | null {
  const before = new Map(document.parts.map((part, i) => [part.id, i]));
  const after = new Map(parts.map((part, i) => [part.id, i]));
  const label = (part: CadPart) => designSteps(document).find(step => step.id === `${part.id}:extrude`)?.label ?? part.name;
  const masked = new Set(document.folders?.filter(folder => folder.suppressed).flatMap(folder => folder.partIds));
  for (const remover of document.parts) {
    if (!isSpatialRemoval(remover) || remover.extrude === false || remover.suppressed || masked.has(remover.id)) continue;
    const on = remover.drawnOn?.on;
    if (!remover.remove || remover.remove.targets || (on && 'partId' in on)) continue;
    for (const body of document.parts)
      if (isCadBody(document, body) && before.get(body.id)! < before.get(remover.id)! && after.get(body.id)! > after.get(remover.id)!)
        return `${label(remover)} cuts ${body.name}, so ${body.name} comes before it.`;
  }
  return null;
}

const partLevel = (step: DesignStep) =>
  step.kind === 'sketch' || step.kind === 'extrude' || (step.kind as string) === 'move' || step.kind === 'copy' || step.kind === 'pattern';
const featureLevel = (step: DesignStep) => step.kind === 'faceSketch' || step.kind === 'cut';
/** Steps that move their whole part when dropped on another part: its own, and the fillets that round it. */
const movesPart = (step: DesignStep) => partLevel(step) || step.kind === 'fillet';

/**
 * A step dragged to just before another in the feature list, as the reference reorders: a part's steps move together,
 * its fillets with them, ahead of the part dropped on; a face sketch or cut moves among its own part's, and a fillet
 * among its part's fillets. A step can't go ahead of what it's built on, nor behind what's built on it; that says why.
 */
export function reorderedSteps(
  document: CadDocument,
  dragged: DesignStep,
  /** The step it's dropped just before; null drops it below the last one. */
  target: DesignStep | null
): { document: CadDocument } | { error: string } {
  // Among its own part's steps a fillet keeps the part-by-part rules below: it reorders among the part's fillets.
  if (
    dragged.kind === 'fillet' &&
    (!target ||
      target.partId !== dragged.partId ||
      !['fillet', 'copy', 'pattern', 'sketch', 'extrude', 'faceSketch', 'cut'].includes(target.kind))
  ) {
    const later = filletMovedDown(document, dragged, target);
    if (later) return later;
  }
  if (!target) return { error: `${dragged.label} can’t go to the end of the list: a part’s steps move together.` };
  const name = (id: string) => document.parts.find(part => part.id === id)?.name ?? 'a part';
  // A Boolean or Joint row follows the last of the parts it uses, so it's no part's place to drop on.
  if (target.kind === 'partCut') return { error: 'A Boolean or Joint comes after the parts it uses, so steps can’t be dropped on it.' };
  // An Extrude dragged above its own sketch is taken, as the reference takes it: it then has no sketch before it to
  // extrude, so it's left missing its selection. Its sketch dragged back above it lists it first again.
  const sketched = document.parts.find(candidate => candidate.id === dragged.partId);
  if (sketched && dragged.partId === target.partId && !sketched.sketchOf && !sketched.faceProfile) {
    if (dragged.kind === 'extrude' && target.kind === 'sketch' && !sketched.sketchPlace)
      return { document: withPart(document, { ...sketched, regions: [], sketchPlace: 'after' }) };
    if (dragged.kind === 'sketch' && target.kind === 'extrude' && sketched.sketchPlace === 'after') {
      const { sketchPlace: _place, ...listed } = sketched;
      return { document: withPart(document, listed) };
    }
  }
  // A part's sketch, extrude, transform and copies keep their places among its own steps.
  if (partLevel(dragged) && dragged.partId === target.partId) return { document };
  if (movesPart(dragged) && dragged.partId !== target.partId) {
    const sourceFolder = cadFolderForPart(document, dragged.partId);
    const targetFolder = cadFolderForPart(document, target.partId);
    // Moving one member out, or inserting into the middle, would split a saved contiguous group.
    if (sourceFolder?.id !== targetFolder?.id && (sourceFolder || (targetFolder?.partIds[0] !== target.partId && targetFolder)))
      return { error: 'Move the folder as a group, or unpack it before moving its parts.' };
    // The parts its extrude made too move with it.
    const moving = document.parts.filter(part => part.id === dragged.partId || part.extrudedWith === dragged.partId);
    const rest = document.parts.filter(part => !moving.includes(part));
    const at = rest.findIndex(part => part.id === target.partId);
    if (at < 0) return { document };
    const parts = [...rest.slice(0, at), ...moving, ...rest.slice(at)];
    const index = new Map(parts.map((part, i) => [part.id, i]));
    for (const part of parts)
      for (const base of builtOn(part))
        if ((index.get(base) ?? -1) > index.get(part.id)!)
          return { error: `${part.name} is built on ${name(base)}, so it comes after it.` };
    const lost = lostRemoval(document, parts);
    if (lost) return { error: lost };
    const next = {
      ...document,
      revision: document.revision + 1,
      parts,
      ...(document.folders && {
        folders: document.folders.map(folder => ({
          ...folder,
          partIds: parts.filter(part => folder.partIds.includes(part.id)).map(part => part.id),
        })),
      }),
    };
    const issue = cadFolderIssue(next);
    return issue ? { error: issue } : { document: next };
  }
  const part = document.parts.find(candidate => candidate.id === dragged.partId)!;
  const own = designSteps(document).filter(step => step.partId === part.id);
  const extrude = own.find(step => step.kind === 'extrude')?.label ?? `Extrude · ${part.name}`;
  // Face steps follow the part as it's made and placed: its sketch, extrude and Transform, whichever is last.
  const made = own.filter(step => step.kind === 'sketch' || step.kind === 'extrude' || (step.kind as string) === 'move').at(-1);
  if (featureLevel(dragged)) {
    if (dragged.partId !== target.partId)
      return { error: `${dragged.label} is on ${part.name}’s faces, so it stays with ${part.name}’s steps.` };
    if (featureLevel(target)) return movedFeature(document, part, dragged.id, target.id);
    // Dropped on a later step of its part, a fillet, copy or pattern, it goes last of the part's sketches and cuts.
    if (target.kind === 'fillet' || target.kind === 'copy' || target.kind === 'pattern')
      return movedFeature(document, part, dragged.id, null);
    return { error: `${dragged.label} is on ${part.name}’s faces, so it comes after ${made?.label ?? extrude}.` };
  }
  if (dragged.kind === 'fillet') {
    // Moved back up among its part's fillets, it's listed where its part puts it again.
    const placed = (moved: { document: CadDocument }) => ({ document: withFilletAfter(moved.document, dragged.id, undefined) });
    if (target.kind === 'fillet') return placed(movedFillet(document, part, dragged.id, target.id));
    // Copies and patterns copy the rounded part, so a fillet dropped on one goes last of the part's fillets.
    if (target.kind === 'copy' || target.kind === 'pattern') return placed(movedFillet(document, part, dragged.id, null));
    if (target.kind === 'sketch' || target.kind === 'extrude')
      return { error: `${dragged.label} rounds the edges ${extrude} makes, so it comes after it.` };
    return { error: `${dragged.label} rounds ${part.name}’s outline, so it moves only among its fillets.` };
  }
  return { error: 'That step can’t go there: a part’s steps move together.' };
}

/** The design with a Fillet's listed place set, on every part holding it: after a step, or where its parts put it. */
function withFilletAfter(document: CadDocument, filletId: string, after: string | undefined): CadDocument {
  return {
    ...document,
    revision: document.revision + 1,
    parts: document.parts.map(part =>
      part.fillets?.some(fillet => fillet.id === filletId)
        ? {
            ...part,
            fillets: part.fillets.map(fillet => {
              if (fillet.id !== filletId) return fillet;
              const { after: _after, ...rest } = fillet;
              return after ? { ...rest, after } : rest;
            }),
          }
        : part
    ),
  };
}

/**
 * A Fillet dragged below steps that come after its own place, or to the end of the list, as the reference allows: it's
 * listed after the step just above where it's dropped, and rounds the same edges. Dropped back at or above its own
 * place it goes back there. Null when the drop is above its own place, which the part-by-part rules below decide.
 */
function filletMovedDown(document: CadDocument, dragged: DesignStep, target: DesignStep | null): { document: CadDocument } | null {
  const own = withFilletAfter(document, dragged.id, undefined);
  const steps = designSteps(own);
  const at = steps.findIndex(step => step.id === dragged.id);
  const rest = steps.filter(step => step.id !== dragged.id);
  const before = target ? rest.findIndex(step => step.id === target.id) : rest.length;
  if (at < 0 || before < 0 || before < at) return null;
  // Dropped just below its own place, it's back where its parts put it.
  return { document: withFilletAfter(document, dragged.id, before === at ? undefined : rest[before - 1]!.id) };
}

const withPart = (document: CadDocument, part: CadPart): CadDocument => ({
  ...document,
  revision: document.revision + 1,
  parts: document.parts.map(candidate => (candidate.id === part.id ? part : candidate)),
});

/** A part's face sketch or cut moved to just before another, or last with null, as long as it stays after its sketch. */
function movedFeature(
  document: CadDocument,
  part: CadPart,
  id: string,
  beforeId: string | null
): { document: CadDocument } | { error: string } {
  const features = part.features ?? [];
  const moving = features.find(feature => feature.id === id);
  if (!moving || id === beforeId) return { document };
  const rest = features.filter(feature => feature !== moving);
  const at = beforeId === null ? rest.length : rest.findIndex(feature => feature.id === beforeId);
  if (at < 0) return { document };
  const next = [...rest.slice(0, at), moving, ...rest.slice(at)];
  const sketchAt = new Map(next.flatMap((feature, i) => (feature.type === 'sketch' ? [[feature.sketch.id, i] as const] : [])));
  const cutAt = new Map(next.flatMap((feature, i) => (feature.type === 'cut' ? [[feature.id, i] as const] : [])));
  for (const [i, feature] of next.entries()) {
    if (feature.type === 'cut' && (sketchAt.get(feature.sketchId) ?? -1) > i) return { error: 'A cut comes after the sketch it cuts.' };
    if (feature.type === 'sketch' && typeof feature.on === 'object' && (cutAt.get(feature.on.floorOf) ?? -1) > i)
      return { error: 'A sketch on a pocket’s floor comes after the cut that makes the floor.' };
  }
  return { document: withPart(document, { ...part, features: next }) };
}

/** A part's fillet moved to just before another, or last with null: they round its corners in that order. */
function movedFillet(document: CadDocument, part: CadPart, id: string, beforeId: string | null): { document: CadDocument } {
  const fillets = part.fillets ?? [];
  const moving = fillets.find(fillet => fillet.id === id);
  if (!moving || id === beforeId) return { document };
  const rest = fillets.filter(fillet => fillet !== moving);
  const at = beforeId === null ? rest.length : rest.findIndex(fillet => fillet.id === beforeId);
  if (at < 0) return { document };
  return { document: withPart(document, { ...part, fillets: [...rest.slice(0, at), moving, ...rest.slice(at)] }) };
}

/**
 * The planes listed after a step that moves stay where they were in the list: they're listed after the step that was
 * just above the moved one instead, or first.
 */
export function withPlanesKept(before: CadDocument, after: CadDocument, movedId: string, except?: string): CadDocument {
  if (!after.planes?.some(plane => plane.after === movedId && plane.id !== except)) return after;
  const steps = designSteps(before);
  const above = steps[steps.findIndex(step => step.id === movedId) - 1]?.id;
  return {
    ...after,
    planes: after.planes.map(plane => {
      if (plane.after !== movedId || plane.id === except) return plane;
      const { after: _after, ...first } = plane;
      return above ? { ...plane, after: above } : first;
    }),
  };
}

/**
 * A step dropped just before a plane's row: it goes before the step that follows the plane in the list, or to the end,
 * and the plane is then listed after it, so it stays just below where the step landed.
 */
export function reorderedBeforePlane(
  document: CadDocument,
  dragged: DesignStep,
  planeId: string
): { document: CadDocument } | { error: string } {
  const plane = document.planes?.find(candidate => candidate.id === planeId);
  if (!plane) return { document };
  const steps = designSteps(document).filter(step => step.id !== dragged.id);
  const at = plane.after ? steps.findIndex(step => step.id === plane.after) + 1 : 0;
  const result = reorderedSteps(document, dragged, steps[at] ?? null);
  if ('error' in result) return result;
  const kept = withPlanesKept(document, result.document, dragged.id, planeId);
  return {
    document: {
      ...kept,
      planes: kept.planes?.map(candidate => (candidate.id === planeId ? { ...candidate, after: dragged.id } : candidate)),
    },
  };
}

/**
 * What dropping one step on another would do, shown while it's dragged: the row of the list as it stands that the step
 * would then sit just before, why it can't go there, or null when it would stay where it is.
 */
export function reorderDrop(
  document: CadDocument,
  draggedId: string,
  targetId: string
): { before: string | null } | { error: string } | null {
  const steps = designSteps(document);
  const dragged = steps.find(step => step.id === draggedId);
  if (dragged && targetId.startsWith(kPlaneDrop)) {
    const planeId = targetId.slice(kPlaneDrop.length);
    const moved = reorderedBeforePlane(document, dragged, planeId);
    if ('error' in moved) return moved;
    const order = designSteps(moved.document).map(step => step.id);
    return order.every((id, i) => id === steps[i]?.id) ? null : { before: planeId };
  }
  const target = targetId === kListEnd ? null : steps.find(step => step.id === targetId);
  if (!dragged || target === undefined || dragged.id === target?.id) return null;
  const result = reorderedSteps(document, dragged, target);
  if ('error' in result) return result;
  const order = designSteps(result.document).map(step => step.id);
  // A drop that leaves the order as it was isn't a move.
  if (order.every((id, i) => id === steps[i]?.id)) return null;
  // A Fillet moved down the list lands just ahead of the step it's dropped on, or at the end.
  if (!target) return { before: null };
  if (
    dragged.kind === 'fillet' &&
    (dragged.partId !== target.partId || target.kind === 'split') &&
    order.indexOf(dragged.id) > steps.indexOf(dragged)
  )
    return { before: target.id };
  // Within its part the step lands just ahead of the step that follows it once moved: the one it's dropped on, or, when
  // it goes last of its sketches and cuts or its fillets, the step after those. On another part, the part's steps land
  // ahead of the first of that part's. Named from the list as it stands, not from what follows the moved run afterwards:
  // a Boolean or Joint listed after the moved part moves along with it, and the line would then be drawn at that step's
  // row, below where the steps land.
  if (dragged.partId === target.partId) {
    const next = order[order.indexOf(dragged.id) + 1];
    return { before: next && steps.some(step => step.id === next) ? next : target.id };
  }
  return { before: steps.find(step => step.partId === target.partId && partLevel(step))?.id ?? target.id };
}
