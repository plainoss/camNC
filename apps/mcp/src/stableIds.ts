import {
  cadPartReferenceOwner,
  cadSketchRegions,
  parseCadDocument,
  type CadBooleanOperation,
  type CadConstraint,
  type CadDirection,
  type CadDocument,
  type CadDrawnOn,
  type CadEntity,
  type CadFaceSketch,
  type CadPart,
  type CadPartCut,
  type CadSketch,
} from '@wbcnc/cad';

function collectAllIds(doc: CadDocument): Set<string> {
  const ids = new Set<string>([doc.id]);
  for (const v of doc.variables ?? []) ids.add(v.id);
  for (const p of doc.planes ?? []) ids.add(p.id);
  for (const m of doc.mateConnectors ?? []) ids.add(m.id);
  for (const c of doc.partCuts ?? []) ids.add(c.id);
  for (const t of doc.copyTransforms ?? []) ids.add(t.id);
  for (const f of doc.folders ?? []) ids.add(f.id);
  for (const plan of doc.constructions ?? []) {
    ids.add(plan.id);
    for (const conn of plan.connections) ids.add(conn.id);
    for (const hw of plan.hardware) ids.add(hw.id);
  }
  for (const part of doc.parts) {
    ids.add(part.id);
    for (const copy of part.copies ?? []) ids.add(copy.id);
    if (part.pattern) ids.add(part.pattern.id);
    for (const fillet of part.fillets ?? []) ids.add(fillet.id);
    for (const draft of part.drafts ?? []) ids.add(draft.id);
    for (const join of part.mirrorJoins ?? []) ids.add(join.id);
    if (part.split) ids.add(part.split.id);
    for (const split of part.moreSplits ?? []) ids.add(split.id);
    for (const feature of part.features ?? []) {
      ids.add(feature.id);
      if (feature.type === 'sketch') {
        ids.add(feature.sketch.id);
        for (const e of feature.sketch.entities) ids.add(e.id);
        for (const c of feature.sketch.constraints) ids.add(c.id);
      }
    }
    ids.add(part.sketch.id);
    for (const e of part.sketch.entities) ids.add(e.id);
    for (const c of part.sketch.constraints) ids.add(c.id);
  }
  return ids;
}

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

interface IdAllocator {
  assign(nextId: string, prevId: string): boolean;
  remap(id: string): string;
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

function remapPartRef(ref: string, alloc: IdAllocator): string {
  const direct = alloc.remap(ref);
  if (direct !== ref) return direct;
  const colon = ref.indexOf(':');
  if (colon <= 0) return ref;
  const partId = ref.slice(0, colon);
  const copyId = ref.slice(colon + 1);
  return `${alloc.remap(partId)}:${alloc.remap(copyId)}`;
}

function remapStepRef(ref: string, alloc: IdAllocator): string {
  const direct = alloc.remap(ref);
  if (direct !== ref) return direct;
  for (const suffix of [':sketch', ':extrude', ':move']) {
    if (ref.endsWith(suffix)) {
      const partId = ref.slice(0, -suffix.length);
      return `${alloc.remap(partId)}${suffix}`;
    }
  }
  return ref;
}

function remapRegionId(regionId: string, alloc: IdAllocator): string {
  const marker = ':region:';
  const idx = regionId.indexOf(marker);
  if (idx <= 0) return regionId;
  const sketchId = regionId.slice(0, idx);
  const rest = regionId.slice(idx + marker.length);
  const hashIdx = rest.search(/#\d+$/);
  const body = hashIdx >= 0 ? rest.slice(0, hashIdx) : rest;
  const suffix = hashIdx >= 0 ? rest.slice(hashIdx) : '';

  const remappedSides = body
    .split('|')
    .map(sideToken => {
      const lastColon = sideToken.lastIndexOf(':');
      if (lastColon <= 0) return sideToken;
      const curveId = sideToken.slice(0, lastColon);
      const side = sideToken.slice(lastColon + 1);
      return `${alloc.remap(curveId)}:${side}`;
    })
    .sort();

  return `${alloc.remap(sketchId)}${marker}${remappedSides.join('|')}${suffix}`;
}

function remapDrawnOn(on: CadDrawnOn['on'], alloc: IdAllocator): CadDrawnOn['on'] {
  if ('plane' in on) return on;
  return {
    ...on,
    partId: alloc.remap(on.partId),
    ...(on.copyId !== undefined && { copyId: alloc.remap(on.copyId) }),
    face: typeof on.face === 'object' && 'edge' in on.face ? { edge: alloc.remap(on.face.edge) } : on.face,
  };
}

function remapDirection(direction: CadDirection, alloc: IdAllocator): CadDirection {
  return {
    ...direction,
    along: remapDrawnOn(direction.along, alloc),
    ...(direction.connector !== undefined && { connector: alloc.remap(direction.connector) }),
  };
}

function remapLoopId(loopId: string, alloc: IdAllocator): string {
  const direct = alloc.remap(loopId);
  if (direct !== loopId) return direct;
  const cutMarker = ':cut:';
  const cutIdx = loopId.indexOf(cutMarker);
  if (cutIdx > 0) {
    const by = loopId.slice(0, cutIdx);
    const region = loopId.slice(cutIdx + cutMarker.length);
    return `${alloc.remap(by)}${cutMarker}${remapRegionId(region, alloc)}`;
  }
  return loopId;
}

function remapEntity(entity: CadEntity, alloc: IdAllocator): CadEntity {
  const next = { ...entity, id: alloc.remap(entity.id) } as CadEntity;
  switch (next.type) {
    case 'point':
      if (next.used) {
        next.used = {
          ...next.used,
          partId: alloc.remap(next.used.partId),
          ...(next.used.copyId !== undefined && { copyId: alloc.remap(next.used.copyId) }),
          pointId: alloc.remap(next.used.pointId),
        };
      }
      return next;
    case 'line':
      next.startId = alloc.remap(next.startId);
      next.endId = alloc.remap(next.endId);
      if (next.owner) {
        next.owner = { ...next.owner, splineId: alloc.remap(next.owner.splineId) };
      }
      return next;
    case 'circle':
      next.centerId = alloc.remap(next.centerId);
      return next;
    case 'arc':
      next.centerId = alloc.remap(next.centerId);
      next.startId = alloc.remap(next.startId);
      next.endId = alloc.remap(next.endId);
      return next;
    case 'conic':
      next.startId = alloc.remap(next.startId);
      next.endId = alloc.remap(next.endId);
      next.controlId = alloc.remap(next.controlId);
      return next;
    case 'bezier':
      next.startId = alloc.remap(next.startId);
      next.endId = alloc.remap(next.endId);
      next.controlPointIds = next.controlPointIds.map(id => alloc.remap(id));
      return next;
    case 'spline':
      next.startId = alloc.remap(next.startId);
      next.endId = alloc.remap(next.endId);
      next.controlPointIds = next.controlPointIds.map(id => alloc.remap(id));
      next.fitPointIds = next.fitPointIds.map(id => alloc.remap(id));
      return next;
    case 'ellipse':
      next.centerId = alloc.remap(next.centerId);
      next.focusId = alloc.remap(next.focusId);
      next.majorStartId = alloc.remap(next.majorStartId);
      next.majorEndId = alloc.remap(next.majorEndId);
      next.minorStartId = alloc.remap(next.minorStartId);
      next.minorEndId = alloc.remap(next.minorEndId);
      return next;
  }
}

function remapConstraint(constraint: CadConstraint, alloc: IdAllocator): CadConstraint {
  const c = { ...constraint, id: alloc.remap(constraint.id) } as Record<string, unknown>;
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
    if (typeof c[key] === 'string') {
      c[key] = alloc.remap(c[key] as string);
    }
  }
  for (const key of ['edgeIds', 'sourceIds', 'generatedIds', 'capIds', 'seedKeys']) {
    if (Array.isArray(c[key])) {
      c[key] = (c[key] as string[]).map(id => alloc.remap(id));
    }
  }
  if (c.idMap && typeof c.idMap === 'object' && !Array.isArray(c.idMap)) {
    const mapped: Record<string, string> = {};
    for (const [k, v] of Object.entries(c.idMap as Record<string, string>)) {
      mapped[alloc.remap(k)] = alloc.remap(v);
    }
    c.idMap = mapped;
  }
  if (Array.isArray(c.members)) {
    c.members = (c.members as Array<Record<string, unknown>>).map(m => ({
      ...m,
      ...(typeof m.sourceId === 'string' && { sourceId: alloc.remap(m.sourceId) }),
      ...(typeof m.targetId === 'string' && { targetId: alloc.remap(m.targetId) }),
    }));
  }
  if (Array.isArray(c.instances)) {
    c.instances = (c.instances as Array<Record<string, unknown>>).map(inst => {
      const nextInst = { ...inst };
      if (inst.idMap && typeof inst.idMap === 'object' && !Array.isArray(inst.idMap)) {
        const mapped: Record<string, string> = {};
        for (const [k, v] of Object.entries(inst.idMap as Record<string, string>)) {
          mapped[alloc.remap(k)] = alloc.remap(v);
        }
        nextInst.idMap = mapped;
      }
      if (Array.isArray(inst.activeIds)) {
        nextInst.activeIds = (inst.activeIds as string[]).map(id => alloc.remap(id));
      }
      if (inst.constructionOverrides && typeof inst.constructionOverrides === 'object') {
        const mapped: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(inst.constructionOverrides as Record<string, boolean>)) {
          mapped[alloc.remap(k)] = v;
        }
        nextInst.constructionOverrides = mapped;
      }
      return nextInst;
    });
  }
  if (Array.isArray(c.exclusions)) {
    c.exclusions = (c.exclusions as Array<Record<string, unknown>>).map(ex => ({
      ...ex,
      ...(typeof ex.seedKey === 'string' && { seedKey: alloc.remap(ex.seedKey) }),
    }));
  }
  return c as unknown as CadConstraint;
}

function remapSketch(sketch: CadSketch, alloc: IdAllocator): CadSketch {
  return {
    id: alloc.remap(sketch.id),
    entities: sketch.entities.map(e => remapEntity(e, alloc)),
    constraints: sketch.constraints.map(c => remapConstraint(c, alloc)),
  };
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
    const alloc = createIdAllocator(collectAllIds(nextClone));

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
    if (nextClone.constructions) {
      nextClone.constructions = nextClone.constructions.map(plan => ({
        ...plan,
        id: alloc.remap(plan.id),
        folderId: alloc.remap(plan.folderId),
        parameters: plan.parameters.map(p => ({ ...p, variableId: alloc.remap(p.variableId) })),
        members: plan.members.map(m => ({
          ...m,
          partId: alloc.remap(m.partId),
          ...(m.copyId !== undefined && { copyId: alloc.remap(m.copyId) }),
        })),
        materials: plan.materials.map(m => ({ ...m, stockVariableId: alloc.remap(m.stockVariableId) })),
        hardware: plan.hardware.map(hw => ({
          ...hw,
          lengthVariableId: alloc.remap(hw.lengthVariableId),
          holes: hw.holes.map(h => ({
            ...h,
            sketchId: alloc.remap(h.sketchId),
            entityIds: h.entityIds.map(id => alloc.remap(id)),
          })),
        })),
      }));
    }
    if (nextClone.folders) {
      nextClone.folders = nextClone.folders.map(folder => ({
        ...folder,
        id: alloc.remap(folder.id),
        partIds: folder.partIds.map(id => alloc.remap(id)),
        ...(folder.partCutIds && { partCutIds: folder.partCutIds.map(id => alloc.remap(id)) }),
        ...(folder.planeIds && { planeIds: folder.planeIds.map(id => alloc.remap(id)) }),
      }));
    }

    if (nextClone.variables) {
      nextClone.variables = nextClone.variables.map(variable => ({
        ...variable,
        id: alloc.remap(variable.id),
        ...(variable.folderId !== undefined && { folderId: alloc.remap(variable.folderId) }),
        ...(variable.before !== undefined && { before: remapStepRef(variable.before, alloc) }),
        ...(variable.after !== undefined && { after: remapStepRef(variable.after, alloc) }),
      }));
    }

    if (nextClone.planes) {
      nextClone.planes = nextClone.planes.map(plane => ({
        ...plane,
        id: alloc.remap(plane.id),
        on: remapDrawnOn(plane.on, alloc),
        ...(plane.after !== undefined && { after: remapStepRef(plane.after, alloc) }),
      }));
    }

    if (nextClone.mateConnectors) {
      nextClone.mateConnectors = nextClone.mateConnectors.map(conn => ({
        ...conn,
        id: alloc.remap(conn.id),
        at: {
          ...conn.at,
          partId: alloc.remap(conn.at.partId),
          ...(conn.at.copyId !== undefined && { copyId: alloc.remap(conn.at.copyId) }),
          edge: alloc.remap(conn.at.edge),
        },
        ...(conn.after !== undefined && { after: remapStepRef(conn.after, alloc) }),
        ...(conn.realign !== undefined && { realign: remapDrawnOn(conn.realign, alloc) }),
      }));
    }

    if (nextClone.partCuts) {
      nextClone.partCuts = nextClone.partCuts.map(cut => ({
        ...cut,
        id: alloc.remap(cut.id),
        tools: cut.tools.map(ref => remapPartRef(ref, alloc)),
        targets: cut.targets.map(ref => remapPartRef(ref, alloc)),
      }));
    }

    if (nextClone.copyTransforms) {
      nextClone.copyTransforms = nextClone.copyTransforms.map(t =>
        t.seed
          ? { ...t, id: alloc.remap(t.id), partId: alloc.remap(t.partId) }
          : { ...t, id: alloc.remap(t.id), partId: alloc.remap(t.partId), copyId: alloc.remap(t.copyId) }
      );
    }

    if (nextClone.operationOrder) {
      nextClone.operationOrder = nextClone.operationOrder.map(id => alloc.remap(id));
    }
    if (nextClone.legacyPartCutIds) {
      nextClone.legacyPartCutIds = nextClone.legacyPartCutIds.map(id => alloc.remap(id));
    }

    nextClone.parts = nextClone.parts.map(part => {
      const mappedPart: CadPart = {
        ...part,
        id: alloc.remap(part.id),
        sketch: remapSketch(part.sketch, alloc),
      };
      if (mappedPart.upTo !== undefined) mappedPart.upTo = remapDrawnOn(mappedPart.upTo, alloc);
      if (mappedPart.upToDatum !== undefined) mappedPart.upToDatum = alloc.remap(mappedPart.upToDatum);
      if (mappedPart.direction !== undefined) mappedPart.direction = remapDirection(mappedPart.direction, alloc);
      if (mappedPart.moved && !('by' in mappedPart.moved)) {
        mappedPart.moved = { ...remapDirection(mappedPart.moved, alloc), distance: mappedPart.moved.distance };
      }
      if (mappedPart.regions) mappedPart.regions = mappedPart.regions.map(r => remapRegionId(r, alloc));
      if (mappedPart.addedRegions) mappedPart.addedRegions = mappedPart.addedRegions.map(r => remapRegionId(r, alloc));
      if (mappedPart.sketchOf !== undefined) mappedPart.sketchOf = alloc.remap(mappedPart.sketchOf);
      if (mappedPart.extrudedWith !== undefined) mappedPart.extrudedWith = alloc.remap(mappedPart.extrudedWith);
      if (mappedPart.addTo !== undefined && mappedPart.addTo !== '') mappedPart.addTo = alloc.remap(mappedPart.addTo);
      if (mappedPart.remove?.targets) {
        mappedPart.remove = { ...mappedPart.remove, targets: mappedPart.remove.targets.map(id => alloc.remap(id)) };
      }
      if (mappedPart.drawnOn) {
        mappedPart.drawnOn = {
          ...mappedPart.drawnOn,
          on: remapDrawnOn(mappedPart.drawnOn.on, alloc),
          ...(mappedPart.drawnOn.datum !== undefined && { datum: alloc.remap(mappedPart.drawnOn.datum) }),
        };
      }
      if (mappedPart.piece) {
        mappedPart.piece = {
          sketchId: alloc.remap(mappedPart.piece.sketchId),
          regionId: remapRegionId(mappedPart.piece.regionId, alloc),
          by: alloc.remap(mappedPart.piece.by),
        };
      }
      if (mappedPart.pieceOf) {
        mappedPart.pieceOf = {
          partId: alloc.remap(mappedPart.pieceOf.partId),
          by: alloc.remap(mappedPart.pieceOf.by),
        };
      }
      if (mappedPart.revolve) {
        mappedPart.revolve = {
          ...mappedPart.revolve,
          ...(mappedPart.revolve.axis !== undefined && { axis: alloc.remap(mappedPart.revolve.axis) }),
          ...(mappedPart.revolve.axisEdge && {
            axisEdge: {
              ...mappedPart.revolve.axisEdge,
              partId: alloc.remap(mappedPart.revolve.axisEdge.partId),
              ...(mappedPart.revolve.axisEdge.copyId !== undefined && { copyId: alloc.remap(mappedPart.revolve.axisEdge.copyId) }),
              edge: alloc.remap(mappedPart.revolve.axisEdge.edge),
            },
          }),
          ...(mappedPart.revolve.scope && { scope: mappedPart.revolve.scope.map(id => alloc.remap(id)) }),
        };
      }
      if (mappedPart.thinEdges) mappedPart.thinEdges = mappedPart.thinEdges.map(id => alloc.remap(id));
      if (mappedPart.fillets) {
        mappedPart.fillets = mappedPart.fillets.map(fillet => ({
          ...fillet,
          id: alloc.remap(fillet.id),
          corners: fillet.corners.map(id => alloc.remap(id)),
          ...(fillet.after !== undefined && { after: remapStepRef(fillet.after, alloc) }),
          ...(fillet.rims && {
            rims: fillet.rims.map(rim => ({
              ...rim,
              loops: rim.loops.map(l => remapLoopId(l, alloc)),
              ...(rim.lines && { lines: rim.lines.map(id => alloc.remap(id)) }),
            })),
          }),
        }));
      }
      if (mappedPart.drafts) {
        mappedPart.drafts = mappedPart.drafts.map(draft => ({
          ...draft,
          id: alloc.remap(draft.id),
          faces: draft.faces.map(id => alloc.remap(id)),
          neutral:
            'connector' in draft.neutral
              ? { connector: alloc.remap(draft.neutral.connector) }
              : { on: remapDrawnOn(draft.neutral.on, alloc) },
        }));
      }
      if (mappedPart.mirrorJoins) {
        mappedPart.mirrorJoins = mappedPart.mirrorJoins.map(join => ({
          ...join,
          id: alloc.remap(join.id),
          across: remapDrawnOn(join.across, alloc),
          ...(join.datum !== undefined && { datum: alloc.remap(join.datum) }),
        }));
      }
      if (mappedPart.split) {
        mappedPart.split = {
          ...mappedPart.split,
          id: alloc.remap(mappedPart.split.id),
          across: remapDrawnOn(mappedPart.split.across, alloc),
          ...(mappedPart.split.datum !== undefined && { datum: alloc.remap(mappedPart.split.datum) }),
          ...(mappedPart.split.after !== undefined && { after: remapStepRef(mappedPart.split.after, alloc) }),
        };
      }
      if (mappedPart.moreSplits) {
        mappedPart.moreSplits = mappedPart.moreSplits.map(split => ({
          ...split,
          id: alloc.remap(split.id),
          across: remapDrawnOn(split.across, alloc),
          ...(split.datum !== undefined && { datum: alloc.remap(split.datum) }),
          ...(split.after !== undefined && { after: remapStepRef(split.after, alloc) }),
        }));
      }
      if (mappedPart.pattern) {
        mappedPart.pattern = {
          ...mappedPart.pattern,
          id: alloc.remap(mappedPart.pattern.id),
          ...(mappedPart.pattern.direction && { direction: remapDirection(mappedPart.pattern.direction, alloc) }),
        };
      }
      if (mappedPart.copies) {
        mappedPart.copies = mappedPart.copies.map(copy => ({
          ...copy,
          id: alloc.remap(copy.id),
          ...(copy.pattern !== undefined && { pattern: alloc.remap(copy.pattern) }),
          ...(copy.along && {
            along: {
              ...remapDirection(copy.along, alloc),
              distance: copy.along.distance,
              ...(copy.along.distanceExpression !== undefined && { distanceExpression: copy.along.distanceExpression }),
            },
          }),
          ...(copy.mirror && {
            mirror: {
              across: remapDrawnOn(copy.mirror.across, alloc),
              ...(copy.mirror.datum !== undefined && { datum: alloc.remap(copy.mirror.datum) }),
            },
          }),
        }));
      }
      if (mappedPart.features) {
        mappedPart.features = mappedPart.features.map(feature => {
          if (feature.type === 'sketch') {
            return {
              ...feature,
              id: alloc.remap(feature.id),
              on: typeof feature.on === 'object' ? { floorOf: alloc.remap(feature.on.floorOf) } : feature.on,
              sketch: remapSketch(feature.sketch, alloc),
              ...(feature.copyId !== undefined && { copyId: alloc.remap(feature.copyId) }),
              ...(feature.removedBy !== undefined && { removedBy: alloc.remap(feature.removedBy) }),
            };
          }
          return {
            ...feature,
            id: alloc.remap(feature.id),
            sketchId: alloc.remap(feature.sketchId),
            regionId: remapRegionId(feature.regionId, alloc),
            ...(feature.copyId !== undefined && { copyId: alloc.remap(feature.copyId) }),
            ...(feature.removedBy !== undefined && { removedBy: alloc.remap(feature.removedBy) }),
          };
        });
      }
      return mappedPart;
    });

    verifyPreservedInvariants(nextDoc, nextClone);
    return nextClone;
  } catch {
    return structuredClone(nextDoc);
  }
}
