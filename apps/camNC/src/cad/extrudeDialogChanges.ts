import {
  type CadDrawnOn,
  cadFaceFrame,
  cadSketchFrame,
  cadDatumFrame,
  CAD_CHORD_TOLERANCE,
  isCadPart,
  isCadBody,
  meetingParts,
  partIsBuiltOn,
  removalRegions,
  removeSupport,
  copyFaceOperationProblem,
  removalInward,
  sharesSketch,
  sketchRegions,
  type CadDocument,
  type CadPart,
} from '@wbcnc/cad';

// The changes ExtrudeDialog makes to its part, split out of it so they need no React or DOM. Each takes the part as it
// is in the design being changed and returns it changed.

export const changePart = (document: CadDocument, partId: string, change: (part: CadPart) => CadPart): CadDocument => ({
  ...document,
  parts: document.parts.map(part => (part.id === partId ? change(part) : part)),
});

export type ExtrudeOperation = 'new' | 'add' | 'remove' | 'intersect';

/** A parsed length as the dialog's fields read it: a value, or why it couldn't be read. */
type ParsedLength = { error: string } | { value: number; expression?: string };

export const extrudeOperation = (part: CadPart): ExtrudeOperation =>
  part.remove ? 'remove' : part.intersect ? 'intersect' : part.addTo !== undefined || part.mergeAll ? 'add' : 'new';

/**
 * The parts before this one in the design, and of those the parts an Add can join: those made from the same sketch, of
 * regions picked from it, which it adds regions to, and any other part, which it's joined to as a body of its own. The
 * part its sketch is drawn on comes first.
 */
export function extrudeMergeCandidates(document: CadDocument, part: CadPart) {
  const drawnOnPart = part.drawnOn && !('plane' in part.drawnOn.on) ? part.drawnOn.on.partId : null;
  const preceding = document.parts.slice(
    0,
    document.parts.findIndex(candidate => candidate.id === part.id)
  );
  const mergeable = preceding
    .filter(candidate => candidate.id !== part.id && isCadPart(candidate) && (!sharesSketch(candidate, part) || !!candidate.regions))
    .sort((a, b) => Number(b.id === drawnOnPart) - Number(a.id === drawnOnPart));
  return { preceding, mergeable };
}

/** Blind to a thickness, or up to a plane or face: its thickness then follows that face. */
export function withExtrudeUpTo(document: CadDocument, p: CadPart, upTo: CadDrawnOn['on'] | null, datum?: string): CadPart {
  const next = { ...p };
  if (upTo) {
    next.upTo = upTo;
    const from = cadSketchFrame(document, p);
    const to = (datum && cadDatumFrame(document, datum)) || cadFaceFrame(document, upTo);
    if (from && !('error' in to) && p.drawnOn) {
      // A picked end face chooses the way to reach it, including one behind the profile's outward normal.
      const reach = from.normal.reduce((sum, value, axis) => sum + value * (to.origin[axis]! - from.origin[axis]!), 0);
      next.drawnOn = { ...p.drawnOn, inward: reach < 0 };
    }
    if (datum) next.upToDatum = datum;
    else delete next.upToDatum;
    delete next.symmetric;
  } else {
    delete next.upTo;
    delete next.upToDatum;
  }
  return next;
}

/** Why the part can't switch to another operation, or null when it can. */
export function extrudeOperationRefusal(
  document: CadDocument,
  part: CadPart,
  next: ExtrudeOperation,
  { preceding, mergeable }: ReturnType<typeof extrudeMergeCandidates>
) {
  return (
    copyFaceOperationProblem(part) ||
    (part.thin && 'A thin board can only be a new part.') ||
    (isCadBody(document, part) && partIsBuiltOn(document, part, next === 'add' ? mergeable[0] : undefined)) ||
    (next === 'add' && !mergeable.length && 'There’s no part yet to add to. Make one with New first.') ||
    (next === 'intersect' && !mergeable.length && 'There’s no part yet to intersect with. Make one with New first.') ||
    (next === 'remove' &&
      (() => {
        if (part.drawnOn && ('plane' in part.drawnOn.on || typeof part.drawnOn.on.face === 'object'))
          return preceding.length ? null : 'There’s no part yet to cut. Make one with New first.';
        const support = removeSupport(document, part);
        return 'error' in support ? support.error : null;
      })())
  );
}

/** Regions kept that the extrude can still take, given which of them it picks from. */
const keptRegions = (p: CadPart, available: string[]) => p.regions?.filter(id => available.includes(id));
// Nothing picked yet stays so on another tab, rather than becoming the whole sketch.
const nonePicked = (p: CadPart) => p.regions?.length === 0;

/** The part switched to another operation, a Remove taking the depth typed for it. */
export function withExtrudeOperation(
  current: CadDocument,
  p: CadPart,
  next: ExtrudeOperation,
  parsed: ParsedLength,
  mergeable: readonly CadPart[]
): CadPart {
  const made: CadPart = { ...p };
  delete made.addTo;
  delete made.mergeAll;
  delete made.remove;
  delete made.intersect;
  // Walls around a shape are a new part's: Add, Remove and Intersect take the shape whole.
  // Walls go with a new part, and a Remove of lines cuts them as slots; Add and Intersect take the shape whole.
  if (next !== 'new' && !(next === 'remove' && made.thinWall && !sketchRegions(p.sketch, CAD_CHORD_TOLERANCE).length)) {
    delete made.thinWall;
    delete made.thinEdges;
  }
  delete made.regions;
  const own = sketchRegions(p.sketch, CAD_CHORD_TOLERANCE).map(region => region.id);
  if (next === 'remove') {
    made.remove = 'error' in parsed || !(parsed.value > 0) ? { depth: 6 } : { depth: parsed.value, depthExpression: parsed.expression };
    if (!made.remove.depthExpression) delete made.remove.depthExpression;
    const found = removalRegions(current, made);
    const regions =
      'error' in found
        ? undefined
        : keptRegions(
            p,
            found.regions.map(region => region.id)
          );
    if (regions?.length || nonePicked(p)) made.regions = regions ?? [];
  } else if (next === 'intersect') {
    made.intersect = true;
    // Into what's below, as a cut goes: Opposite direction turns it the other way.
    if (made.drawnOn) made.drawnOn = { ...made.drawnOn, inward: true };
    const regions = keptRegions(p, own);
    if (regions?.length || p.sketchOf || nonePicked(p)) made.regions = regions ?? [];
  } else if (next === 'add') {
    // A cut turned into an Add keeps its depth and direction, into the part, as the reference does.
    if (p.remove && made.drawnOn && typeof p.remove.depth === 'number') {
      made.drawnOn = { ...made.drawnOn, inward: true };
      made.thickness = p.remove.depth;
      if (p.remove.depthExpression) made.thicknessExpression = p.remove.depthExpression;
      else delete made.thicknessExpression;
    }
    const into = mergeable[0]!;
    // A solid face names the profile, not the body to join: that scope must be picked explicitly, as it must when
    // the regions run into, or lie on, more than one part.
    const touched = p.faceProfile ? [] : meetingParts(current, p.id);
    const only = touched.length === 1 ? mergeable.find(candidate => candidate.id === touched[0]) : undefined;
    made.addTo = p.faceProfile || touched.length > 1 ? '' : (only?.id ?? into.id);
    if (sharesSketch(into, p)) made.regions = (keptRegions(p, own) ?? []).filter(id => !into.regions!.includes(id));
    else {
      const regions = keptRegions(p, own);
      if (regions?.length || p.sketchOf || nonePicked(p)) made.regions = regions ?? [];
    }
  } else {
    const regions = keptRegions(p, own);
    if (regions?.length || p.sketchOf || nonePicked(p)) made.regions = regions ?? [];
  }
  return made;
}

/** A Remove's depth as typed, or all the way through. */
export const withRemoveDepth = (p: CadPart, parsed: { value: 'through' } | { value: number; expression?: string }): CadPart => ({
  ...p,
  remove:
    parsed.value === 'through' || !('expression' in parsed) || !parsed.expression
      ? { ...p.remove, depth: parsed.value, depthExpression: undefined }
      : { ...p.remove, depth: parsed.value, depthExpression: parsed.expression },
});

/** A thin board of the given depth, or back to a solid. A thin extrude has a depth of its own, so it no longer goes up to a face. */
export function withThin(p: CadPart, thin: CadPart['thin'] | null): CadPart {
  const next = { ...p };
  if (thin) {
    next.thin = thin;
    delete next.upTo;
    delete next.upToDatum;
  } else delete next.thin;
  return next;
}

/** Walls around the picked shape, picked again, or back to a solid. */
export function withThinWall(p: CadPart, on: boolean): CadPart {
  const { thinWall: _wall, ...next } = p;
  return on ? { ...next, regions: [], thinWall: { thickness1: 5, thickness2: 0 } } : next;
}

/** Merge with all on joins every part it runs into, with no scope to pick; off leaves the scope to pick. */
export function withMergeAll(p: CadPart, mergeAll: boolean): CadPart {
  const { addTo: _addTo, mergeAll: _mergeAll, ...rest } = p;
  return mergeAll ? { ...rest, mergeAll: true } : { ...rest, addTo: '' };
}

export function withSymmetric(p: CadPart, symmetric: boolean): CadPart {
  const next = { ...p };
  if (symmetric) next.symmetric = true;
  else delete next.symmetric;
  return next;
}

/** The other way out of the sketch's plane, or into the face it's drawn on. */
export function withFlippedDirection(p: CadPart): CadPart {
  const drawnOn = { ...p.drawnOn! };
  if (p.remove) drawnOn.inward = !removalInward(p);
  else if (drawnOn.inward) delete drawnOn.inward;
  else drawnOn.inward = true;
  return { ...p, drawnOn };
}

/** The thickness as committed in its field, with its expression when one was typed. */
export function withExtrudeThickness(p: CadPart, thickness: number, thicknessExpression: string | undefined): CadPart {
  const next = { ...p, thickness, thicknessExpression };
  if (thicknessExpression === undefined) delete next.thicknessExpression;
  return next;
}

export function withCornerRelief(p: CadPart, cornerRelief: CadPart['cornerRelief']): CadPart {
  const next = { ...p, cornerRelief };
  if (!cornerRelief) delete next.cornerRelief;
  return next;
}
