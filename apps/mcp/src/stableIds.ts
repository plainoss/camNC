import {
  applyCadDocumentIdRemap,
  cadPartReferenceOwner,
  cadSketchRegions,
  collectCadDocumentIds,
  parseCadDocument,
  remapPartRef,
  remapRegionId,
  type CadBooleanOperation,
  type CadDocument,
  type CadFaceSketch,
  type CadIdMapper,
  type CadPart,
  type CadPartCut,
  type CadSketch,
} from '@wbcnc/cad';

function uniqueByName<T extends { name: string }>(items: readonly T[]): Map<string, T> {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + 1);
  }
  const map = new Map<string, T>();
  for (const item of items) {
    if (counts.get(item.name) === 1) {
      map.set(item.name, item);
    }
  }
  return map;
}

function matchUniquePairs<T extends { name: string }>(prevItems: readonly T[], nextItems: readonly T[]): Array<[T, T]> {
  const prevByName = uniqueByName(prevItems);
  const nextByName = uniqueByName(nextItems);
  const pairs: Array<[T, T]> = [];
  for (const [name, nextItem] of nextByName) {
    const prevItem = prevByName.get(name);
    if (prevItem) pairs.push([prevItem, nextItem]);
  }
  return pairs;
}

interface IdAllocator extends CadIdMapper {
  assign(nextId: string, prevId: string): boolean;
}

function createIdAllocator(nextAllIds: ReadonlySet<string>): IdAllocator {
  const idMap = new Map<string, string>();
  const usedTargets = new Set<string>();

  return {
    assign(nextId: string, prevId: string): boolean {
      if (!nextId || !prevId) return false;
      const existing = idMap.get(nextId);
      if (existing !== undefined) return existing === prevId;
      if (usedTargets.has(prevId)) return false;
      if (nextId !== prevId && nextAllIds.has(prevId)) return false;
      idMap.set(nextId, prevId);
      usedTargets.add(prevId);
      return true;
    },
    remap(id: string): string {
      return idMap.get(id) ?? id;
    },
  };
}

function matchSketchIds(prevSketch: CadSketch, nextSketch: CadSketch, alloc: IdAllocator): void {
  if (!alloc.assign(nextSketch.id, prevSketch.id)) return;

  const prevOrigin = `${prevSketch.id}:origin`;
  const nextOrigin = `${nextSketch.id}:origin`;
  if (prevSketch.entities.some(e => e.id === prevOrigin) && nextSketch.entities.some(e => e.id === nextOrigin)) {
    alloc.assign(nextOrigin, prevOrigin);
  }

  const prevNonOrigin = prevSketch.entities.filter(e => e.id !== prevOrigin);
  const nextNonOrigin = nextSketch.entities.filter(e => e.id !== nextOrigin);
  if (
    prevNonOrigin.length === nextNonOrigin.length &&
    prevNonOrigin.every((e, i) => e.type === nextNonOrigin[i]!.type && Boolean(e.faceEdge) === Boolean(nextNonOrigin[i]!.faceEdge))
  ) {
    for (let i = 0; i < nextNonOrigin.length; i++) {
      alloc.assign(nextNonOrigin[i]!.id, prevNonOrigin[i]!.id);
    }
  }

  if (
    prevSketch.constraints.length === nextSketch.constraints.length &&
    prevSketch.constraints.every((c, i) => c.type === nextSketch.constraints[i]!.type)
  ) {
    for (let i = 0; i < nextSketch.constraints.length; i++) {
      alloc.assign(nextSketch.constraints[i]!.id, prevSketch.constraints[i]!.id);
    }
  }
}

function faceKey(face: CadFaceSketch, alloc: IdAllocator): string {
  const onKey = typeof face.on === 'object' ? `floorOf:${alloc.remap(face.on.floorOf)}` : face.on;
  const copyKey = face.copyId ? alloc.remap(face.copyId) : '';
  const removedKey = face.removedBy ? 'removed' : 'own';
  return `${onKey}|${copyKey}|${removedKey}`;
}

function matchPartInternals(prevPart: CadPart, nextPart: CadPart, alloc: IdAllocator): void {
  if (!prevPart.sketchOf && !nextPart.sketchOf) {
    matchSketchIds(prevPart.sketch, nextPart.sketch, alloc);
  }

  if (prevPart.pattern && nextPart.pattern) {
    if (alloc.assign(nextPart.pattern.id, prevPart.pattern.id)) {
      const prevPatPrefix = `${prevPart.pattern.id}:`;
      const nextPatPrefix = `${nextPart.pattern.id}:`;
      for (const nextCopy of nextPart.copies ?? []) {
        if (nextCopy.pattern === nextPart.pattern.id && nextCopy.id.startsWith(nextPatPrefix)) {
          const slot = nextCopy.id.slice(nextPatPrefix.length);
          const candidatePrevId = `${prevPatPrefix}${slot}`;
          if ((prevPart.copies ?? []).some(c => c.id === candidatePrevId)) {
            alloc.assign(nextCopy.id, candidatePrevId);
          }
        }
      }
    }
  }

  // Non-pattern copies: match by explicit name when unique, else by index when counts match and names don't conflict.
  const prevManualCopies = (prevPart.copies ?? []).filter(c => !c.pattern);
  const nextManualCopies = (nextPart.copies ?? []).filter(c => !c.pattern);
  const namedPrevCopies = uniqueByName(prevManualCopies.filter((c): c is typeof c & { name: string } => Boolean(c.name)));
  const namedNextCopies = uniqueByName(nextManualCopies.filter((c): c is typeof c & { name: string } => Boolean(c.name)));
  const matchedCopies = new Set<string>();
  for (const [name, nextCopy] of namedNextCopies) {
    const prevCopy = namedPrevCopies.get(name);
    if (prevCopy && alloc.assign(nextCopy.id, prevCopy.id)) {
      matchedCopies.add(nextCopy.id);
    }
  }
  if (prevManualCopies.length === nextManualCopies.length) {
    for (let i = 0; i < nextManualCopies.length; i++) {
      const prevCopy = prevManualCopies[i]!;
      const nextCopy = nextManualCopies[i]!;
      if (matchedCopies.has(nextCopy.id)) continue;
      if (prevCopy.name && nextCopy.name && prevCopy.name !== nextCopy.name) continue;
      alloc.assign(nextCopy.id, prevCopy.id);
    }
  }

  // Face sketches (own sketches first, grouped by face + copyId)
  const prevFaces = (prevPart.features ?? []).filter((f): f is CadFaceSketch => f.type === 'sketch');
  const nextFaces = (nextPart.features ?? []).filter((f): f is CadFaceSketch => f.type === 'sketch');
  const groupFaces = (faces: CadFaceSketch[], useAlloc: boolean) => {
    const groups = new Map<string, CadFaceSketch[]>();
    for (const face of faces) {
      const key = useAlloc
        ? faceKey(face, alloc)
        : `${typeof face.on === 'object' ? `floorOf:${face.on.floorOf}` : face.on}|${face.copyId ?? ''}|${face.removedBy ? 'removed' : 'own'}`;
      groups.set(key, [...(groups.get(key) ?? []), face]);
    }
    return groups;
  };
  const prevFaceGroups = groupFaces(prevFaces, false);
  const nextFaceGroups = groupFaces(nextFaces, true);
  for (const [key, nextGroup] of nextFaceGroups) {
    const prevGroup = prevFaceGroups.get(key);
    if (!prevGroup || prevGroup.length !== nextGroup.length) continue;
    for (let i = 0; i < nextGroup.length; i++) {
      const prevFace = prevGroup[i]!;
      const nextFace = nextGroup[i]!;
      if (alloc.assign(nextFace.id, prevFace.id) && !prevFace.removedBy && !nextFace.removedBy) {
        matchSketchIds(prevFace.sketch, nextFace.sketch, alloc);
      }
    }
  }

  // Cuts grouped by mapped sketchId + copyId
  const prevCuts = (prevPart.features ?? []).filter(
    (f): f is Extract<NonNullable<CadPart['features']>[number], { type: 'cut' }> => f.type === 'cut'
  );
  const nextCuts = (nextPart.features ?? []).filter(
    (f): f is Extract<NonNullable<CadPart['features']>[number], { type: 'cut' }> => f.type === 'cut'
  );
  const cutGroupKey = (sketchId: string, copyId: string | undefined, removed: boolean) =>
    `${sketchId}|${copyId ?? ''}|${removed ? 'r' : 'o'}`;
  const prevCutGroups = new Map<string, typeof prevCuts>();
  for (const cut of prevCuts) {
    const key = cutGroupKey(cut.sketchId, cut.copyId, Boolean(cut.removedBy));
    prevCutGroups.set(key, [...(prevCutGroups.get(key) ?? []), cut]);
  }
  const nextCutGroups = new Map<string, typeof nextCuts>();
  for (const cut of nextCuts) {
    const key = cutGroupKey(alloc.remap(cut.sketchId), cut.copyId ? alloc.remap(cut.copyId) : undefined, Boolean(cut.removedBy));
    nextCutGroups.set(key, [...(nextCutGroups.get(key) ?? []), cut]);
  }
  for (const [key, nextGroup] of nextCutGroups) {
    const prevGroup = prevCutGroups.get(key);
    if (!prevGroup) continue;
    const usedPrev = new Set<string>();
    const unmatchedNext: typeof nextGroup = [];
    // First pass: match by remapped regionId if unique inside group
    for (const nextCut of nextGroup) {
      const mappedRegion = remapRegionId(nextCut.regionId, alloc);
      const matches = prevGroup.filter(c => !usedPrev.has(c.id) && c.regionId === mappedRegion);
      if (matches.length === 1 && alloc.assign(nextCut.id, matches[0]!.id)) {
        usedPrev.add(matches[0]!.id);
      } else {
        unmatchedNext.push(nextCut);
      }
    }
    // Second pass: if remaining counts match (e.g., 1 cut on that sketch whose region resized/changed curves), match by order
    const remainingPrev = prevGroup.filter(c => !usedPrev.has(c.id));
    if (unmatchedNext.length === remainingPrev.length) {
      for (let i = 0; i < unmatchedNext.length; i++) {
        alloc.assign(unmatchedNext[i]!.id, remainingPrev[i]!.id);
      }
    }
  }

  // Fillets, drafts, mirrorJoins, splits when counts match cleanly
  const prevFillets = prevPart.fillets ?? [];
  const nextFillets = nextPart.fillets ?? [];
  if (prevFillets.length === nextFillets.length) {
    for (let i = 0; i < nextFillets.length; i++) {
      if (Boolean(prevFillets[i]!.chamfer) === Boolean(nextFillets[i]!.chamfer)) {
        alloc.assign(nextFillets[i]!.id, prevFillets[i]!.id);
      }
    }
  }
  const prevDrafts = prevPart.drafts ?? [];
  const nextDrafts = nextPart.drafts ?? [];
  if (prevDrafts.length === nextDrafts.length) {
    for (let i = 0; i < nextDrafts.length; i++) alloc.assign(nextDrafts[i]!.id, prevDrafts[i]!.id);
  }
  const prevJoins = prevPart.mirrorJoins ?? [];
  const nextJoins = nextPart.mirrorJoins ?? [];
  if (prevJoins.length === nextJoins.length) {
    for (let i = 0; i < nextJoins.length; i++) alloc.assign(nextJoins[i]!.id, prevJoins[i]!.id);
  }
  if (prevPart.split && nextPart.split) {
    alloc.assign(nextPart.split.id, prevPart.split.id);
  }
  const prevMoreSplits = prevPart.moreSplits ?? [];
  const nextMoreSplits = nextPart.moreSplits ?? [];
  if (prevMoreSplits.length === nextMoreSplits.length) {
    for (let i = 0; i < nextMoreSplits.length; i++) alloc.assign(nextMoreSplits[i]!.id, prevMoreSplits[i]!.id);
  }
}

function partCutSignature(cut: CadPartCut, alloc: IdAllocator | null, includeStyle: boolean): string {
  const kind = cut.joint ? (includeStyle ? `joint:${cut.joint.style}` : 'joint') : `op:${cut.operation as CadBooleanOperation}`;
  const tools = (alloc ? cut.tools.map(ref => remapPartRef(ref, alloc)) : cut.tools).slice().sort();
  const targets = (alloc ? cut.targets.map(ref => remapPartRef(ref, alloc)) : cut.targets).slice().sort();
  return `${kind}|tools:${tools.join(',')}|targets:${targets.join(',')}`;
}

function matchPartCutIds(prevCuts: readonly CadPartCut[], nextCuts: readonly CadPartCut[], alloc: IdAllocator): void {
  const usedPrev = new Set<string>();
  const matchedNext = new Set<string>();

  for (const includeStyle of [true, false]) {
    const prevGroups = new Map<string, CadPartCut[]>();
    for (const cut of prevCuts) {
      if (usedPrev.has(cut.id)) continue;
      const sig = partCutSignature(cut, null, includeStyle);
      prevGroups.set(sig, [...(prevGroups.get(sig) ?? []), cut]);
    }
    const nextGroups = new Map<string, CadPartCut[]>();
    for (const cut of nextCuts) {
      if (matchedNext.has(cut.id)) continue;
      const sig = partCutSignature(cut, alloc, includeStyle);
      nextGroups.set(sig, [...(nextGroups.get(sig) ?? []), cut]);
    }
    for (const [sig, nextGroup] of nextGroups) {
      const prevGroup = prevGroups.get(sig);
      if (!prevGroup || prevGroup.length !== nextGroup.length) continue;
      for (let i = 0; i < nextGroup.length; i++) {
        if (alloc.assign(nextGroup[i]!.id, prevGroup[i]!.id)) {
          usedPrev.add(prevGroup[i]!.id);
          matchedNext.add(nextGroup[i]!.id);
        }
      }
    }
  }
}

function verifyPreservedInvariants(nextDoc: CadDocument, remappedDoc: CadDocument): void {
  parseCadDocument(remappedDoc);

  // Verify every partCut tool/target reference that resolved in nextDoc still resolves in remappedDoc.
  for (let i = 0; i < (nextDoc.partCuts ?? []).length; i++) {
    const origCut = nextDoc.partCuts![i]!;
    const mappedCut = remappedDoc.partCuts![i]!;
    for (let t = 0; t < origCut.tools.length; t++) {
      if (cadPartReferenceOwner(nextDoc, origCut.tools[t]!) && !cadPartReferenceOwner(remappedDoc, mappedCut.tools[t]!)) {
        throw new Error('Part cut tool reference lost owner after ID remapping.');
      }
    }
    for (let t = 0; t < origCut.targets.length; t++) {
      if (cadPartReferenceOwner(nextDoc, origCut.targets[t]!) && !cadPartReferenceOwner(remappedDoc, mappedCut.targets[t]!)) {
        throw new Error('Part cut target reference lost owner after ID remapping.');
      }
    }
  }

  // Verify every cut's sketchId & regionId that resolved in nextDoc still resolves in remappedDoc.
  for (let i = 0; i < nextDoc.parts.length; i++) {
    const origPart = nextDoc.parts[i]!;
    const mappedPart = remappedDoc.parts[i]!;
    for (let f = 0; f < (origPart.features ?? []).length; f++) {
      const origFeat = origPart.features![f]!;
      const mappedFeat = mappedPart.features![f]!;
      if (origFeat.type !== 'cut' || mappedFeat.type !== 'cut') continue;
      const origRegions = cadSketchRegions(origPart, origFeat.sketchId);
      if (origRegions.some(r => r.id === origFeat.regionId)) {
        const mappedRegions = cadSketchRegions(mappedPart, mappedFeat.sketchId);
        if (!mappedRegions.some(r => r.id === mappedFeat.regionId)) {
          throw new Error('Cut region reference lost match after ID remapping.');
        }
      }
    }
  }
}

/**
 * Preserves stable IDs across same-session `mode: 'new'` refinement turns by matching
 * folders, variables, planes, parts, sketches, features, cuts, and joints by name/structure.
 * Validates the remapped document with `parseCadDocument` and structural invariants,
 * falling back safely to unmapped `nextDoc` if anything fails.
 */
export function preserveStableIdsByName(previousDoc: CadDocument, nextDoc: CadDocument): CadDocument {
  try {
    const nextClone = structuredClone(nextDoc);
    const alloc = createIdAllocator(collectCadDocumentIds(nextClone));

    // 1. Folders by unique name
    const matchedFolders = matchUniquePairs(previousDoc.folders ?? [], nextClone.folders ?? []);
    for (const [prevFolder, nextFolder] of matchedFolders) {
      alloc.assign(nextFolder.id, prevFolder.id);
    }

    // 2. Variables by name (globally unique in CadDocument)
    for (const [prevVar, nextVar] of matchUniquePairs(previousDoc.variables ?? [], nextClone.variables ?? [])) {
      alloc.assign(nextVar.id, prevVar.id);
    }

    // 3. Planes and mate connectors by unique name
    for (const [prevPlane, nextPlane] of matchUniquePairs(previousDoc.planes ?? [], nextClone.planes ?? [])) {
      alloc.assign(nextPlane.id, prevPlane.id);
    }
    for (const [prevConn, nextConn] of matchUniquePairs(previousDoc.mateConnectors ?? [], nextClone.mateConnectors ?? [])) {
      alloc.assign(nextConn.id, prevConn.id);
    }

    // 4. Parts by unique name globally, then uniquely within matched folders
    const matchedParts: Array<[CadPart, CadPart]> = [];
    const matchedNextPartIds = new Set<string>();
    for (const [prevPart, nextPart] of matchUniquePairs(previousDoc.parts, nextClone.parts)) {
      if (alloc.assign(nextPart.id, prevPart.id)) {
        matchedParts.push([prevPart, nextPart]);
        matchedNextPartIds.add(nextPart.id);
      }
    }
    const prevPartsById = new Map(previousDoc.parts.map(p => [p.id, p]));
    const nextPartsById = new Map(nextClone.parts.map(p => [p.id, p]));
    for (const [prevFolder, nextFolder] of matchedFolders) {
      const prevScoped = prevFolder.partIds.map(id => prevPartsById.get(id)).filter((p): p is CadPart => Boolean(p));
      const nextScoped = nextFolder.partIds
        .map(id => nextPartsById.get(id))
        .filter((p): p is CadPart => Boolean(p))
        .filter(p => !matchedNextPartIds.has(p.id));
      for (const [prevPart, nextPart] of matchUniquePairs(prevScoped, nextScoped)) {
        if (alloc.assign(nextPart.id, prevPart.id)) {
          matchedParts.push([prevPart, nextPart]);
          matchedNextPartIds.add(nextPart.id);
        }
      }
    }

    // 5. Part internals (sketches, entities, constraints, face sketches, cuts, copies, patterns, fillets, splits)
    for (const [prevPart, nextPart] of matchedParts) {
      matchPartInternals(prevPart, nextPart, alloc);
    }

    // 6. PartCuts & Joints by (operation/joint + mapped tools + mapped targets)
    matchPartCutIds(previousDoc.partCuts ?? [], nextClone.partCuts ?? [], alloc);

    // 7. CopyTransforms by mapped (partId, seed/copyId)
    const prevTransforms = previousDoc.copyTransforms ?? [];
    const nextTransforms = nextClone.copyTransforms ?? [];
    const transformSig = (t: NonNullable<CadDocument['copyTransforms']>[number], useAlloc: boolean) =>
      `${useAlloc ? alloc.remap(t.partId) : t.partId}|${t.seed ? 'seed' : useAlloc ? alloc.remap(t.copyId!) : t.copyId}`;
    const prevTransformMap = new Map<string, NonNullable<CadDocument['copyTransforms']>[number]>();
    for (const t of prevTransforms) prevTransformMap.set(transformSig(t, false), t);
    for (const t of nextTransforms) {
      const prevT = prevTransformMap.get(transformSig(t, true));
      if (prevT) alloc.assign(t.id, prevT.id);
    }

    // 7b. Construction plans by mapped (folderId, recipe)
    const prevPlans = previousDoc.constructions ?? [];
    const nextPlans = nextClone.constructions ?? [];
    for (const nextPlan of nextPlans) {
      const mappedFolderId = alloc.remap(nextPlan.folderId);
      const matches = prevPlans.filter(p => p.folderId === mappedFolderId && p.recipe === nextPlan.recipe);
      if (matches.length === 1) {
        alloc.assign(nextPlan.id, matches[0]!.id);
      }
    }

    // 8. Apply all ID & reference remappings across nextClone
    const remapped = applyCadDocumentIdRemap(nextClone, alloc);
    verifyPreservedInvariants(nextDoc, remapped);
    return remapped;
  } catch {
    return structuredClone(nextDoc);
  }
}
