import type { CadConstraint, CadDirection, CadDocument, CadDrawnOn, CadEntity, CadPart, CadSketch, CadUsedPointReference } from './types';

export interface CadIdMapper {
  remap(id: string): string;
}

/** Collects every entity/feature/constraint/plan/document ID referenced in a CadDocument. */
export function collectCadDocumentIds(doc: CadDocument): Set<string> {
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

export function remapPartRef(ref: string, alloc: CadIdMapper): string {
  const direct = alloc.remap(ref);
  if (direct !== ref) return direct;
  const colon = ref.indexOf(':');
  if (colon <= 0) return ref;
  const partId = ref.slice(0, colon);
  const copyId = ref.slice(colon + 1);
  return `${alloc.remap(partId)}:${alloc.remap(copyId)}`;
}

function remapStepRef(ref: string, alloc: CadIdMapper): string {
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

export function remapRegionId(regionId: string, alloc: CadIdMapper): string {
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

function remapDrawnOn(on: CadDrawnOn['on'], alloc: CadIdMapper): CadDrawnOn['on'] {
  if ('plane' in on) return on;
  return {
    ...on,
    partId: alloc.remap(on.partId),
    ...(on.copyId !== undefined && { copyId: alloc.remap(on.copyId) }),
    face: typeof on.face === 'object' && 'edge' in on.face ? { edge: alloc.remap(on.face.edge) } : on.face,
  };
}

function remapDirection(direction: CadDirection, alloc: CadIdMapper): CadDirection {
  return {
    ...direction,
    along: remapDrawnOn(direction.along, alloc),
    ...(direction.connector !== undefined && { connector: alloc.remap(direction.connector) }),
  };
}

function remapLoopId(loopId: string, alloc: CadIdMapper): string {
  const direct = alloc.remap(loopId);
  if (direct !== loopId) return direct;
  const mirrorMarker = ':mirror:';
  const mirrorIdx = loopId.lastIndexOf(mirrorMarker);
  if (mirrorIdx > 0) {
    const baseLoop = loopId.slice(0, mirrorIdx);
    const joinId = loopId.slice(mirrorIdx + mirrorMarker.length);
    return `${remapLoopId(baseLoop, alloc)}${mirrorMarker}${alloc.remap(joinId)}`;
  }
  const cutMarker = ':cut:';
  const cutIdx = loopId.indexOf(cutMarker);
  if (cutIdx > 0) {
    const by = loopId.slice(0, cutIdx);
    const region = loopId.slice(cutIdx + cutMarker.length);
    return `${alloc.remap(by)}${cutMarker}${remapRegionId(region, alloc)}`;
  }
  const profileMarker = ':profile:';
  const profileIdx = loopId.indexOf(profileMarker);
  if (profileIdx > 0) {
    const owner = loopId.slice(0, profileIdx);
    const rest = loopId.slice(profileIdx + profileMarker.length);
    if (/^hole\d+$/.test(rest)) return `${alloc.remap(owner)}${profileMarker}${rest}`;
    const mappedEntities = rest
      .split(':')
      .map(id => alloc.remap(id))
      .sort()
      .join(':');
    return `${alloc.remap(owner)}${profileMarker}${mappedEntities}`;
  }
  const suffixMatch = /^([^:]+):(outline|thin-outer|thin-inner|hole-\d+)$/.exec(loopId);
  if (suffixMatch) {
    return `${alloc.remap(suffixMatch[1]!)}:${suffixMatch[2]!}`;
  }
  return loopId;
}

function remapFeatureRef(featureId: string, alloc: CadIdMapper): string {
  const direct = alloc.remap(featureId);
  if (direct !== featureId) return direct;
  if (featureId.startsWith('fillet:')) {
    const rest = featureId.slice('fillet:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0) {
      const filletId = rest.slice(0, sep);
      const cornerId = rest.slice(sep + 1);
      return `fillet:${alloc.remap(filletId)}:${alloc.remap(cornerId)}`;
    }
  }
  if (featureId.startsWith('loop:')) {
    return `loop:${remapLoopId(featureId.slice('loop:'.length), alloc)}`;
  }
  if (featureId.startsWith('cut:')) {
    const rest = featureId.slice('cut:'.length);
    const parts = rest.split(':');
    // cut:<cutId>:<from|to>[:island:<idx>] or cut:cut-parts:<stepId>:<partId>[:<copyId>]:<from|to>...
    if (parts[0] === 'cut-parts' && parts.length >= 4) {
      const stepId = alloc.remap(parts[1]!);
      const toolId = alloc.remap(parts[2]!);
      const tail = parts.slice(3);
      if (tail[0] && tail[0] !== 'from' && tail[0] !== 'to') {
        tail[0] = alloc.remap(tail[0]);
      }
      return `cut:cut-parts:${stepId}:${toolId}:${tail.join(':')}`;
    }
    const tilde = parts[0]!.indexOf('~');
    const cutId = tilde > 0 ? `${alloc.remap(parts[0]!.slice(0, tilde))}${parts[0]!.slice(tilde)}` : alloc.remap(parts[0]!);
    return `cut:${[cutId, ...parts.slice(1)].join(':')}`;
  }
  return featureId;
}

function remapUsedRef<
  T extends {
    partId: string;
    copyId?: string;
    pointId?: string;
    entityId?: string;
    featureId?: string;
    pierce?: { a: CadUsedPointReference; b: CadUsedPointReference };
  },
>(used: T, alloc: CadIdMapper): T {
  const holeSuffix = ':hole';
  const remapEntityId = (id: string) =>
    id.endsWith(holeSuffix) ? `${alloc.remap(id.slice(0, -holeSuffix.length))}${holeSuffix}` : alloc.remap(id);
  return {
    ...used,
    partId: alloc.remap(used.partId),
    ...(used.copyId !== undefined && { copyId: alloc.remap(used.copyId) }),
    ...(used.pointId !== undefined && { pointId: alloc.remap(used.pointId) }),
    ...(used.entityId !== undefined && { entityId: remapEntityId(used.entityId) }),
    ...(used.featureId !== undefined && { featureId: remapFeatureRef(used.featureId, alloc) }),
    ...(used.pierce !== undefined && {
      pierce: {
        a: remapUsedRef(used.pierce.a, alloc),
        b: remapUsedRef(used.pierce.b, alloc),
      },
    }),
  };
}

function remapEntity(entity: CadEntity, alloc: CadIdMapper): CadEntity {
  const next = { ...entity, id: alloc.remap(entity.id) } as CadEntity;
  switch (next.type) {
    case 'point':
      if (next.used) next.used = remapUsedRef(next.used, alloc);
      return next;
    case 'line':
      next.startId = alloc.remap(next.startId);
      next.endId = alloc.remap(next.endId);
      if (next.owner) {
        next.owner = { ...next.owner, splineId: alloc.remap(next.owner.splineId) };
      }
      if (next.used) next.used = remapUsedRef(next.used, alloc);
      return next;
    case 'circle':
      next.centerId = alloc.remap(next.centerId);
      if (next.used) next.used = remapUsedRef(next.used, alloc);
      return next;
    case 'arc':
      next.centerId = alloc.remap(next.centerId);
      next.startId = alloc.remap(next.startId);
      next.endId = alloc.remap(next.endId);
      if (next.used) next.used = remapUsedRef(next.used, alloc);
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

function remapConstraint(constraint: CadConstraint, alloc: CadIdMapper): CadConstraint {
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

function remapSketch(sketch: CadSketch, alloc: CadIdMapper): CadSketch {
  return {
    id: alloc.remap(sketch.id),
    entities: sketch.entities.map(e => remapEntity(e, alloc)),
    constraints: sketch.constraints.map(c => remapConstraint(c, alloc)),
  };
}

/** Applies a CadIdMapper across every ID and internal reference in a cloned CadDocument. */
export function applyCadDocumentIdRemap(doc: CadDocument, alloc: CadIdMapper): CadDocument {
  const nextClone = structuredClone(doc);
  nextClone.id = alloc.remap(nextClone.id);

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
        id: alloc.remap(hw.id),
        lengthVariableId: alloc.remap(hw.lengthVariableId),
        holes: hw.holes.map(h => ({
          ...h,
          sketchId: alloc.remap(h.sketchId),
          entityIds: h.entityIds.map(id => alloc.remap(id)),
        })),
      })),
      connections: plan.connections.map(conn => ({
        ...conn,
        id: alloc.remap(conn.id),
        hardwareIds: conn.hardwareIds.map(id => alloc.remap(id)),
      })),
      assembly: plan.assembly.map(step => ({
        ...step,
        hardwareIds: step.hardwareIds.map(id => alloc.remap(id)),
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
    if (mappedPart.hole?.points) {
      mappedPart.hole = {
        ...mappedPart.hole,
        points: mappedPart.hole.points.map(id => alloc.remap(id)),
      };
    }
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

  return nextClone;
}
