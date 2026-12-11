import {
  CAD_CHORD_TOLERANCE,
  addLine,
  cadFaceSketches,
  cadSketchRegions,
  constraintEntityIds,
  createCadPart,
  drawnOnReframe,
  evaluateCadDocument,
  newCadId,
  newExtrudeOf,
  newExtrudeOnFace,
  originId,
  partIsBuiltOn,
  pointInPolygon,
  polygonArea,
  resolveDrawnPlacements,
  resolveExtrudeSteps,
  sketchRegions,
  type CadConstraint,
  type CadDocument,
  type CadDrawnOn,
  type CadEntity,
  type CadLineEntity,
  type CadPart,
  type CadPoint,
  type CadPointEntity,
  type CadSketch,
} from '@wbcnc/cad';
import { fail } from './editExisting';
import type { CadExtrudeOptions, CadPartFace, CadRegionRef, Len, PartEdit, PartExtrudeOptions } from './editTypes';
import { regionPointInside } from './regionPoint';

export interface ExtrudeContext {
  get(): CadDocument;
  set(document: CadDocument): void;
  findPart(nameOrId: string): CadPart;
  existingPartNames?(): readonly string[];
  measure(value: Len, what: string, unit?: 'mm' | 'scalar' | 'deg'): number;
  solveForQuery(): void;
  insertPart?(part: CadPart): void;
  partEdit(partId: string): PartEdit;
}

function nextUniquePartName(document: CadDocument, base: string): string {
  if (!document.parts.some(part => part.name === base)) return base;
  let index = 2;
  while (document.parts.some(part => part.name === `${base} ${index}`)) index++;
  return `${base} ${index}`;
}

function resolveAddToTarget(ctx: ExtrudeContext, addTo: PartEdit | string, selfId?: string): CadPart {
  const target = ctx.findPart(typeof addTo === 'string' ? addTo : addTo.id);
  if (selfId && target.id === selfId) fail(`${target.name} can't be added to itself.`);
  if (target.extrude === false) fail(`Cannot add to ${target.name} because it isn't extruded yet.`);
  if (target.suppressed) fail(`Cannot add to ${target.name} because it is suppressed.`);
  return target;
}

function finalizeExtrudeDocument(ctx: ExtrudeContext, next: CadDocument): void {
  const resolved = resolveExtrudeSteps(next);
  const placed = resolved.parts.some(part => part.drawnOn)
    ? resolveDrawnPlacements(resolved, evaluateCadDocument(resolved).parts).document
    : resolved;
  ctx.set(placed);
}

/** Extrudes an unextruded sketch (`extrude: false -> true`) or updates an existing part's extrude settings. */
export function extrudeExistingPart(ctx: ExtrudeContext, partId: string, options: PartExtrudeOptions = {}): void {
  const document = ctx.get();
  const current = document.parts.find(part => part.id === partId);
  if (!current) return fail(`Part ${partId} no longer exists.`);
  if (!current.sketch.entities.some(entity => entity.type !== 'point')) return fail(`Draw ${current.name}’s sketch before extruding it.`);

  const next: CadPart = { ...current };
  if (options.thickness !== undefined) {
    const value = ctx.measure(options.thickness, 'Thickness');
    if (!(value > 0)) fail(`An extrude needs a positive thickness, not ${value}.`);
    next.thickness = value;
    if (typeof options.thickness === 'string') next.thicknessExpression = options.thickness;
    else delete next.thicknessExpression;
  } else if (!(next.thickness > 0)) {
    fail(`An extrude needs a positive thickness, not ${next.thickness}.`);
  }

  if (next.extrude === false) {
    delete next.extrude;
    delete next.suppressed;
  }

  if (options.regions !== undefined) {
    if (options.regions === null) {
      delete next.regions;
    } else {
      if (!options.regions.length) fail('extrude.regions must contain at least one region, or null for the whole sketch.');
      ctx.solveForQuery();
      const available = new Set(cadSketchRegions(current, current.sketch.id).map(region => region.id));
      for (const region of options.regions) {
        if (region.sketchId !== current.sketch.id)
          fail('extrude.regions must come from this part’s profile sketch; use d.extrude(region, options) for a face sketch region.');
        if (!available.has(region.regionId)) fail('The selected sketch region no longer exists.');
      }
      next.regions = [...new Set(options.regions.map(region => region.regionId))];
    }
  }

  if (options.inward !== undefined) {
    if (next.drawnOn) {
      next.drawnOn = { ...next.drawnOn };
      if (options.inward) next.drawnOn.inward = true;
      else delete next.drawnOn.inward;
    } else if (options.inward) {
      next.drawnOn = { on: { plane: 'top' }, offset: 0, inward: true };
    }
  }

  if (options.addTo !== undefined) {
    if (options.addTo === null) {
      delete next.addTo;
    } else {
      const target = resolveAddToTarget(ctx, options.addTo, partId);
      const blocked = partIsBuiltOn(document, current, target);
      if (blocked) fail(blocked);
      next.addTo = target.id;
    }
  }

  finalizeExtrudeDocument(ctx, {
    ...document,
    parts: document.parts.map(part => (part.id === partId ? next : part)),
  });
}

function remapConstraint(constraint: CadConstraint, mapId: (id: string) => string | undefined): CadConstraint | null {
  const id = newCadId();
  const req = (value: string) => mapId(value);
  switch (constraint.type) {
    case 'coincident':
    case 'horizontalPoints':
    case 'verticalPoints': {
      const pointAId = req(constraint.pointAId);
      const pointBId = req(constraint.pointBId);
      return pointAId && pointBId ? { ...constraint, id, pointAId, pointBId } : null;
    }
    case 'distance':
    case 'distanceX':
    case 'distanceY': {
      const pointAId = req(constraint.pointAId);
      const pointBId = req(constraint.pointBId);
      const sourceEntityId = constraint.sourceEntityId ? req(constraint.sourceEntityId) : undefined;
      if (!pointAId || !pointBId || (constraint.sourceEntityId && !sourceEntityId)) return null;
      return { ...constraint, id, pointAId, pointBId, ...(sourceEntityId && { sourceEntityId }) };
    }
    case 'horizontal':
    case 'vertical':
    case 'radius':
    case 'diameter': {
      const entityId = req(constraint.entityId);
      return entityId ? { ...constraint, id, entityId } : null;
    }
    case 'parallel':
    case 'perpendicular':
    case 'equal':
    case 'tangent':
    case 'angle':
    case 'lineLineDistance':
    case 'lineCircleDistance':
    case 'circleCircleDistance': {
      const entityAId = req(constraint.entityAId);
      const entityBId = req(constraint.entityBId);
      return entityAId && entityBId ? { ...constraint, id, entityAId, entityBId } : null;
    }
    case 'pointOnLine':
    case 'pointOnCircle':
    case 'midpoint':
    case 'pointOnCurve':
    case 'pointArcDistance':
    case 'pointLineDistance': {
      const pointId = req(constraint.pointId);
      const entityId = req(constraint.entityId);
      return pointId && entityId ? { ...constraint, id, pointId, entityId } : null;
    }
    case 'positionX':
    case 'positionY': {
      const pointId = req(constraint.pointId);
      return pointId ? { ...constraint, id, pointId } : null;
    }
    case 'symmetricPoints': {
      const pointAId = req(constraint.pointAId);
      const pointBId = req(constraint.pointBId);
      const lineId = req(constraint.lineId);
      return pointAId && pointBId && lineId ? { ...constraint, id, pointAId, pointBId, lineId } : null;
    }
    case 'symmetricCurves': {
      const entityAId = req(constraint.entityAId);
      const entityBId = req(constraint.entityBId);
      const lineId = req(constraint.lineId);
      return entityAId && entityBId && lineId ? { ...constraint, id, entityAId, entityBId, lineId } : null;
    }
    case 'regularPolygon': {
      const circleId = req(constraint.circleId);
      const edgeIds = constraint.edgeIds.map(req);
      if (!circleId || edgeIds.some(entry => !entry)) return null;
      return { ...constraint, id, circleId, edgeIds: edgeIds as string[] };
    }
    case 'slot': {
      const sourceIds = constraint.sourceIds.map(req);
      const generatedIds = constraint.generatedIds.map(req);
      const capIds = constraint.capIds.map(req);
      const widthEntityId = req(constraint.widthEntityId);
      const members = constraint.members.map(member => {
        const sourceId = req(member.sourceId);
        const targetId = req(member.targetId);
        return sourceId && targetId ? { ...member, sourceId, targetId } : null;
      });
      const idMapEntries: [string, string][] = [];
      for (const [key, val] of Object.entries(constraint.idMap)) {
        const nextVal = req(val);
        if (!nextVal) return null;
        idMapEntries.push([key, nextVal]);
      }
      if (!widthEntityId || [...sourceIds, ...generatedIds, ...capIds].some(entry => !entry) || members.some(entry => !entry)) return null;
      return {
        ...constraint,
        id,
        sourceIds: sourceIds as string[],
        generatedIds: generatedIds as string[],
        capIds: capIds as string[],
        widthEntityId,
        idMap: Object.fromEntries(idMapEntries),
        members: members as typeof constraint.members,
      };
    }
    case 'offset': {
      const members = constraint.members.map(member => {
        const sourceId = req(member.sourceId);
        const targetId = req(member.targetId);
        return sourceId && targetId ? { ...member, sourceId, targetId } : null;
      });
      if (members.some(entry => !entry)) return null;
      return { ...constraint, id, members: members as typeof constraint.members };
    }
    case 'linearPattern':
    case 'circularPattern': {
      const instances = constraint.instances.map(instance => {
        const activeIds = instance.activeIds.map(req);
        if (activeIds.some(entry => !entry)) return null;
        const mappedEntries: [string, string][] = [];
        for (const [seedKey, targetVal] of Object.entries(instance.idMap)) {
          const nextVal = req(targetVal);
          if (!nextVal) return null;
          mappedEntries.push([seedKey, nextVal]);
        }
        return { ...instance, activeIds: activeIds as string[], idMap: Object.fromEntries(mappedEntries) };
      });
      if (instances.some(entry => !entry)) return null;
      if (constraint.type === 'circularPattern') {
        const centerId = req(constraint.centerId);
        if (!centerId) return null;
        return { ...constraint, id, centerId, instances: instances as typeof constraint.instances };
      }
      return { ...constraint, id, instances: instances as typeof constraint.instances };
    }
  }
}

function cloneAndReframeSketch(
  source: CadSketch,
  reframe: (points: CadPoint[]) => CadPoint[]
): { sketch: CadSketch; idMap: Map<string, string> } {
  const [o, ex, ey] = reframe([
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 0, y: 1 },
  ]) as [CadPoint, CadPoint, CadPoint];
  const ux = ex.x - o.x;
  const uy = ex.y - o.y;
  const vx = ey.x - o.x;
  const vy = ey.y - o.y;
  const radians = Math.atan2(uy, ux);
  const isIdentity = Math.hypot(o.x, o.y) < 1e-7 && Math.hypot(ux - 1, uy) < 1e-7 && Math.hypot(vx, vy - 1) < 1e-7;
  const isTranslation = Math.hypot(ux - 1, uy) < 1e-7 && Math.hypot(vx, vy - 1) < 1e-7;
  const isRot90 = Math.hypot(ux, uy - 1) < 1e-7 && Math.hypot(vx + 1, vy) < 1e-7;
  const isFlip180 = Math.hypot(ux + 1, uy) < 1e-7 && Math.hypot(vx, vy + 1) < 1e-7;
  const isRot270 = Math.hypot(ux, uy + 1) < 1e-7 && Math.hypot(vx - 1, vy) < 1e-7;
  const isOrthogonal = isTranslation || isRot90 || isFlip180 || isRot270;

  const sketchId = newCadId();
  const nextOriginId = `${sketchId}:origin`;
  const sourceOriginId = originId(source);

  const keptEntities = source.entities.filter(entity => !entity.faceEdge);
  const sourcePoints = new Map(
    keptEntities.filter((entity): entity is CadPointEntity => entity.type === 'point').map(point => [point.id, point])
  );
  const idMap = new Map<string, string>();
  const originUsedByCurve = keptEntities.some(
    entity =>
      entity.type !== 'point' &&
      (entity.type === 'line'
        ? entity.startId === sourceOriginId || entity.endId === sourceOriginId
        : entity.type === 'circle'
          ? entity.centerId === sourceOriginId
          : entity.type === 'arc'
            ? entity.centerId === sourceOriginId || entity.startId === sourceOriginId || entity.endId === sourceOriginId
            : entity.type === 'bezier'
              ? entity.controlPointIds.includes(sourceOriginId)
              : entity.type === 'spline'
                ? entity.controlPointIds.includes(sourceOriginId) || entity.fitPointIds.includes(sourceOriginId)
                : entity.type === 'conic'
                  ? entity.startId === sourceOriginId || entity.endId === sourceOriginId || entity.controlId === sourceOriginId
                  : [
                      entity.centerId,
                      entity.focusId,
                      entity.majorStartId,
                      entity.majorEndId,
                      entity.minorStartId,
                      entity.minorEndId,
                    ].includes(sourceOriginId))
  );

  // Assign non-owned entity IDs first so owned spline tangent handles receive canonical `${splineId}:handle:${end}` IDs.
  for (const entity of keptEntities) {
    if (entity.type === 'line' && entity.owner?.type === 'splineHandle') continue;
    if (entity.id === sourceOriginId) {
      idMap.set(entity.id, isIdentity ? nextOriginId : newCadId());
    } else {
      idMap.set(entity.id, newCadId());
    }
  }
  for (const entity of keptEntities) {
    if (entity.type !== 'line' || entity.owner?.type !== 'splineHandle') continue;
    const mappedSpline = idMap.get(entity.owner.splineId);
    if (mappedSpline) idMap.set(entity.id, `${mappedSpline}:handle:${entity.owner.end}`);
  }
  const mapId = (id: string) => idMap.get(id);
  const pointByNewId = new Map<string, CadPointEntity>();
  const lineByNewId = new Map<string, CadLineEntity>();

  const entities: CadEntity[] = [];
  if (!isIdentity) {
    entities.push({ id: nextOriginId, type: 'point', x: 0, y: 0, fixed: true, construction: true });
  }
  for (const entity of keptEntities) {
    const newId = mapId(entity.id);
    if (!newId) continue;
    if (entity.type === 'point') {
      const [moved] = reframe([{ x: entity.x, y: entity.y }]) as [CadPoint];
      const wasOrigin = entity.id === sourceOriginId;
      if (wasOrigin && !isIdentity && !originUsedByCurve) {
        idMap.delete(entity.id);
        continue;
      }
      const nextPoint: CadPointEntity = {
        ...entity,
        id: newId,
        x: moved.x,
        y: moved.y,
        ...(wasOrigin && !isIdentity && { fixed: undefined, construction: undefined }),
      };
      if (wasOrigin && !isIdentity) {
        delete nextPoint.fixed;
        delete nextPoint.construction;
      }
      pointByNewId.set(newId, nextPoint);
      entities.push(nextPoint);
    } else if (entity.type === 'line') {
      const startId = mapId(entity.startId);
      const endId = mapId(entity.endId);
      if (!startId || !endId) continue;
      const nextLine: CadLineEntity = {
        ...entity,
        id: newId,
        startId,
        endId,
        ...(entity.owner && {
          owner: {
            ...entity.owner,
            splineId: mapId(entity.owner.splineId) ?? entity.owner.splineId,
          },
        }),
      };
      lineByNewId.set(newId, nextLine);
      entities.push(nextLine);
    } else if (entity.type === 'circle') {
      const centerId = mapId(entity.centerId);
      if (!centerId) continue;
      entities.push({ ...entity, id: newId, centerId });
    } else if (entity.type === 'arc') {
      const centerId = mapId(entity.centerId);
      const startId = mapId(entity.startId);
      const endId = mapId(entity.endId);
      if (!centerId || !startId || !endId) continue;
      entities.push({
        ...entity,
        id: newId,
        centerId,
        startId,
        endId,
        startAngle: isTranslation ? entity.startAngle : entity.startAngle + radians,
        endAngle: isTranslation ? entity.endAngle : entity.endAngle + radians,
      });
    } else if (entity.type === 'bezier') {
      const startId = mapId(entity.startId);
      const endId = mapId(entity.endId);
      const controlPointIds = entity.controlPointIds.map(mapId);
      if (!startId || !endId || controlPointIds.some(entry => !entry)) continue;
      entities.push({ ...entity, id: newId, startId, endId, controlPointIds: controlPointIds as string[] });
    } else if (entity.type === 'spline') {
      const startId = mapId(entity.startId);
      const endId = mapId(entity.endId);
      const controlPointIds = entity.controlPointIds.map(mapId);
      const fitPointIds = entity.fitPointIds.map(mapId);
      if (!startId || !endId || controlPointIds.some(entry => !entry) || fitPointIds.some(entry => !entry)) continue;
      entities.push({
        ...entity,
        id: newId,
        startId,
        endId,
        controlPointIds: controlPointIds as string[],
        fitPointIds: fitPointIds as string[],
      });
    } else if (entity.type === 'conic') {
      const startId = mapId(entity.startId);
      const endId = mapId(entity.endId);
      const controlId = mapId(entity.controlId);
      if (!startId || !endId || !controlId) continue;
      entities.push({ ...entity, id: newId, startId, endId, controlId });
    } else if (entity.type === 'ellipse') {
      const centerId = mapId(entity.centerId);
      const focusId = mapId(entity.focusId);
      const majorStartId = mapId(entity.majorStartId);
      const majorEndId = mapId(entity.majorEndId);
      const minorStartId = mapId(entity.minorStartId);
      const minorEndId = mapId(entity.minorEndId);
      if (!centerId || !focusId || !majorStartId || !majorEndId || !minorStartId || !minorEndId) continue;
      entities.push({ ...entity, id: newId, centerId, focusId, majorStartId, majorEndId, minorStartId, minorEndId });
    }
  }

  let axisLineId: string | undefined;
  const ensureHorizontalAxis = () => {
    if (axisLineId) return axisLineId;
    const a: CadPointEntity = { id: newCadId(), type: 'point', x: 0, y: 0, fixed: true, construction: true };
    const b: CadPointEntity = { id: newCadId(), type: 'point', x: 1, y: 0, fixed: true, construction: true };
    axisLineId = newCadId();
    entities.push(a, b, { id: axisLineId, type: 'line', startId: a.id, endId: b.id, construction: true });
    return axisLineId;
  };
  const rotateVec = (p: CadPoint): CadPoint => ({ x: ux * p.x + vx * p.y, y: uy * p.x + vy * p.y });

  const constraints: CadConstraint[] = [];
  const positionedPoints = new Set<string>();
  const pinnedOnGeneralRotate = new Set<string>();

  for (const constraint of source.constraints) {
    if (constraintEntityIds(constraint).some(ref => !mapId(ref))) continue;
    const remapped = remapConstraint(constraint, mapId);
    if (!remapped) continue;
    if (!isIdentity && 'labelPlacement' in remapped) delete remapped.labelPlacement;

    if (remapped.type === 'positionX' || remapped.type === 'positionY') {
      if (isIdentity) {
        constraints.push(remapped);
        positionedPoints.add(`${remapped.type}:${remapped.pointId}`);
        continue;
      }
      if (!isOrthogonal) {
        pinnedOnGeneralRotate.add(remapped.pointId);
        continue;
      }
      const point = pointByNewId.get(remapped.pointId);
      if (!point) continue;
      const swappedAxis = isRot90 || isRot270;
      const nextType = swappedAxis ? (remapped.type === 'positionX' ? 'positionY' : 'positionX') : remapped.type;
      const updated = {
        ...remapped,
        type: nextType,
        value: nextType === 'positionX' ? point.x : point.y,
        label: nextType === 'positionX' ? 'X' : 'Y',
      };
      delete updated.expression;
      constraints.push(updated);
      positionedPoints.add(`${nextType}:${remapped.pointId}`);
      continue;
    }

    if (
      remapped.type === 'horizontal' ||
      remapped.type === 'vertical' ||
      remapped.type === 'horizontalPoints' ||
      remapped.type === 'verticalPoints'
    ) {
      if (isTranslation || isFlip180) {
        constraints.push(remapped);
      } else if (isRot90 || isRot270) {
        const swaps = {
          horizontal: 'vertical',
          vertical: 'horizontal',
          horizontalPoints: 'verticalPoints',
          verticalPoints: 'horizontalPoints',
        } as const;
        constraints.push({ ...remapped, type: swaps[remapped.type] } as CadConstraint);
      } else {
        // General non-90° rotation: preserve line/point-pair orientation against a fixed horizontal construction axis.
        let line: CadLineEntity | undefined;
        if ('entityId' in remapped) line = lineByNewId.get(remapped.entityId);
        else {
          line = { id: newCadId(), type: 'line', startId: remapped.pointAId, endId: remapped.pointBId, construction: true };
          lineByNewId.set(line.id, line);
          entities.push(line);
        }
        const a = line && pointByNewId.get(line.startId);
        const b = line && pointByNewId.get(line.endId);
        if (line && a && b && Math.hypot(b.x - a.x, b.y - a.y) > 1e-7) {
          constraints.push({
            id: remapped.id,
            type: 'angle',
            entityAId: ensureHorizontalAxis(),
            entityBId: line.id,
            value: (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI,
            label: 'Orientation',
          });
        }
      }
      continue;
    }

    if (remapped.type === 'distanceX' || remapped.type === 'distanceY') {
      if (isTranslation) {
        constraints.push(remapped);
      } else if (isFlip180) {
        // distanceX/distanceY are signed (pointB - pointA = value); swapping endpoints preserves positive value & expression.
        constraints.push({ ...remapped, pointAId: remapped.pointBId, pointBId: remapped.pointAId });
      } else if (isRot90) {
        // (x', y') = (-y, +x) => dx' = -dy, dy' = +dx
        constraints.push(
          remapped.type === 'distanceX'
            ? { ...remapped, type: 'distanceY' }
            : { ...remapped, type: 'distanceX', pointAId: remapped.pointBId, pointBId: remapped.pointAId }
        );
      } else if (isRot270) {
        // (x', y') = (+y, -x) => dx' = +dy, dy' = -dx
        constraints.push(
          remapped.type === 'distanceX'
            ? { ...remapped, type: 'distanceY', pointAId: remapped.pointBId, pointBId: remapped.pointAId }
            : { ...remapped, type: 'distanceX' }
        );
      } else {
        const a = constraint.type === 'distanceX' || constraint.type === 'distanceY' ? sourcePoints.get(constraint.pointAId) : undefined;
        const b = constraint.type === 'distanceX' || constraint.type === 'distanceY' ? sourcePoints.get(constraint.pointBId) : undefined;
        if (a && b && Math.abs(remapped.type === 'distanceX' ? a.y - b.y : a.x - b.x) <= 1e-6) {
          const converted = { ...remapped, type: 'distance' as const, value: Math.abs(remapped.value) };
          if (remapped.value < 0) delete converted.expression;
          constraints.push(converted);
        }
      }
      continue;
    }

    if (remapped.type === 'linearPattern' && !isTranslation) {
      const rotated = {
        ...remapped,
        stepX: rotateVec(remapped.stepX),
        stepY: rotateVec(remapped.stepY),
      };
      if (rotated.expressions) {
        const nextExpr = { ...rotated.expressions };
        delete nextExpr.spacingX;
        delete nextExpr.spacingY;
        if (Object.keys(nextExpr).length) rotated.expressions = nextExpr;
        else delete rotated.expressions;
      }
      constraints.push(rotated);
      continue;
    }

    if (remapped.type === 'circleCircleDistance' && remapped.angle !== undefined && !isTranslation) {
      constraints.push({ ...remapped, angle: remapped.angle + radians });
      continue;
    }

    constraints.push(remapped);
  }

  // If the old fixed origin moved away from (0,0) and is used by a curve, pin its new point at its reframed location.
  if (!isIdentity && originUsedByCurve) {
    const movedOriginId = mapId(sourceOriginId);
    if (movedOriginId) pinnedOnGeneralRotate.add(movedOriginId);
  }
  for (const pointId of pinnedOnGeneralRotate) {
    const point = pointByNewId.get(pointId);
    if (!point || point.fixed) continue;
    if (!positionedPoints.has(`positionX:${pointId}`)) {
      constraints.push({ id: newCadId(), type: 'positionX', pointId, value: point.x, label: 'X' });
    }
    if (!positionedPoints.has(`positionY:${pointId}`)) {
      constraints.push({ id: newCadId(), type: 'positionY', pointId, value: point.y, label: 'Y' });
    }
  }

  return { sketch: { id: sketchId, entities, constraints }, idMap };
}

function polygonSketchFromLoops(loops: readonly (readonly CadPoint[])[]): CadSketch {
  const sketchId = newCadId();
  let sketch: CadSketch = {
    id: sketchId,
    entities: [{ id: `${sketchId}:origin`, type: 'point', x: 0, y: 0, fixed: true, construction: true }],
    constraints: [],
  };
  const placed = new Set<string>();
  for (const loop of loops) {
    if (loop.length < 3) continue;
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i]!;
      const b = loop[(i + 1) % loop.length]!;
      if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-7) continue;
      sketch = addLine(sketch, { x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    }
    for (const vertex of loop) {
      const point = sketch.entities.find(
        (entity): entity is CadPointEntity => entity.type === 'point' && Math.hypot(entity.x - vertex.x, entity.y - vertex.y) < 1e-7
      );
      if (point && !point.fixed && !placed.has(point.id)) {
        placed.add(point.id);
        sketch = {
          ...sketch,
          constraints: [
            ...sketch.constraints,
            { id: newCadId(), type: 'positionX', pointId: point.id, value: point.x, label: 'X' },
            { id: newCadId(), type: 'positionY', pointId: point.id, value: point.y, label: 'Y' },
          ],
        };
      }
    }
  }
  return sketch;
}

/** Extrudes a solid part face (`part.face(...)`) or a closed sketch region (`sketch.regionAt(...)`) as a boss (`addTo`) or new part. */
export function extrudeTarget(ctx: ExtrudeContext, target: CadPartFace | CadRegionRef, options: CadExtrudeOptions): PartEdit {
  if (!target || typeof target !== 'object') return fail('d.extrude(target, options) needs a part face or sketch region target.');
  if (!options || typeof options !== 'object') return fail('d.extrude(target, options) requires an options object with thickness.');
  ctx.solveForQuery();
  const thickness = ctx.measure(options.thickness, 'Thickness');
  if (!(thickness > 0)) fail(`An extrude needs a positive thickness, not ${thickness}.`);
  const document = ctx.get();
  const explicitName = options.name?.trim();
  if (options.name !== undefined && !explicitName) fail('extrude.name must be a non-empty string.');
  const existingNames = ctx.existingPartNames?.() ?? document.parts.map(part => part.name);
  if (explicitName && existingNames.includes(explicitName)) fail(`There is already a part named ${explicitName}. Choose a different name.`);

  const addTo = options.addTo !== undefined ? resolveAddToTarget(ctx, options.addTo) : undefined;
  const typedThickness = typeof options.thickness === 'string' ? { thicknessExpression: options.thickness } : {};
  let made: CadPart;

  if ('partId' in target && 'face' in target) {
    const host = document.parts.find(part => part.id === target.partId);
    if (!host) return fail('The selected face’s part no longer exists.');
    if (host.extrude === false) return fail(`Cannot extrude a face of ${host.name} because it isn't extruded yet.`);
    if (host.suppressed) return fail(`Cannot extrude a face of ${host.name} because it is suppressed.`);
    const name = explicitName ?? nextUniquePartName(document, `${host.name} extrude`);
    const face = typeof target.face === 'string' ? target.face : { edge: target.face.edge };
    try {
      made = newExtrudeOnFace(document, { partId: target.partId, face }, name);
    } catch (error) {
      return fail(error instanceof Error ? error.message : 'This face cannot be extruded.');
    }
    made = {
      ...made,
      thickness,
      ...typedThickness,
      ...(options.inward && made.drawnOn && { drawnOn: { ...made.drawnOn, inward: true } }),
      ...(addTo && { addTo: addTo.id }),
    };
  } else {
    const owner = document.parts.find(
      part => part.sketch.id === target.sketchId || cadFaceSketches(part).some(face => face.sketch.id === target.sketchId)
    );
    if (!owner) return fail('The sketch for this region no longer exists.');

    if (owner.sketch.id === target.sketchId) {
      const regions = cadSketchRegions(owner, owner.sketch.id);
      if (!regions.some(region => region.id === target.regionId)) return fail('The selected sketch region no longer exists.');
      const name = explicitName ?? nextUniquePartName(document, `${owner.name} extrude`);
      made = {
        ...newExtrudeOf(document, owner, name),
        thickness,
        ...typedThickness,
        regions: [target.regionId],
        ...(addTo && { addTo: addTo.id }),
      };
      if (options.inward) {
        made.drawnOn = made.drawnOn ? { ...made.drawnOn, inward: true } : { on: { plane: 'top' }, offset: 0, inward: true };
      }
    } else {
      const faceSketch = cadFaceSketches(owner).find(face => face.sketch.id === target.sketchId)!;
      if (owner.extrude === false) return fail(`Cannot extrude a face sketch on ${owner.name} because ${owner.name} isn't extruded yet.`);
      if (owner.suppressed) return fail(`Cannot extrude a face sketch on ${owner.name} because ${owner.name} is suppressed.`);
      if (faceSketch.copyId && addTo) return fail('A face sketch on a copy cannot use addTo yet; omit addTo to create a separate part.');

      const regions = cadSketchRegions(owner, faceSketch.sketch.id);
      const region = regions.find(candidate => candidate.id === target.regionId);
      if (!region) return fail('The selected face sketch region no longer exists.');

      let drawnOn: CadDrawnOn;
      if (typeof faceSketch.on === 'object') {
        const floorOf = faceSketch.on.floorOf;
        const evaluatedHost = evaluateCadDocument(document).parts.find(part => part.partId === owner.id);
        const hostCuts = faceSketch.copyId ? evaluatedHost?.copyCuts?.[faceSketch.copyId] : evaluatedHost?.cuts;
        const parentCut = hostCuts?.find(cut => cut.id === floorOf);
        if (!parentCut || parentCut.through) return fail('The pocket floor this sketch sits on no longer exists.');
        drawnOn = {
          on: { partId: owner.id, ...(faceSketch.copyId && { copyId: faceSketch.copyId }), face: parentCut.side },
          offset: -parentCut.to,
          ...(options.inward && { inward: true }),
        };
      } else {
        drawnOn = {
          on: { partId: owner.id, ...(faceSketch.copyId && { copyId: faceSketch.copyId }), face: faceSketch.on },
          offset: 0,
          ...(options.inward && { inward: true }),
        };
      }

      const name = explicitName ?? nextUniquePartName(document, `${owner.name} boss`);
      const probe: CadPart = { ...createCadPart(name, thickness), drawnOn };
      const reframe = drawnOnReframe(document, probe) ?? ((points: CadPoint[]) => points);
      const outlineId = `${owner.id}:outline`;
      let sketch: CadSketch;
      let selectedRegions: string[] | undefined;

      if (region.curveIds.includes(outlineId)) {
        sketch = polygonSketchFromLoops([reframe(region.points), ...region.holes.map(hole => reframe(hole))]);
      } else {
        const cloned = cloneAndReframeSketch(faceSketch.sketch, reframe);
        sketch = cloned.sketch;
        const clonedRegions = sketchRegions(sketch, CAD_CHORD_TOLERANCE);
        const mappedCurveIds = region.curveIds.map(id => cloned.idMap.get(id)).filter((id): id is string => !!id);
        const reframedOuter = reframe(region.points);
        const reframedHoles = region.holes.map(hole => reframe(hole));
        const targetArea = Math.abs(polygonArea(reframedOuter));
        const interior = regionPointInside(reframedOuter, reframedHoles);
        const matchesSpatially = (candidate: (typeof clonedRegions)[number]) =>
          candidate.holes.length === region.holes.length &&
          Math.abs(Math.abs(polygonArea(candidate.points)) - targetArea) <= 1e-2 * Math.max(1, targetArea) &&
          (!interior || (pointInPolygon(interior, candidate.points) && !candidate.holes.some(hole => pointInPolygon(interior, hole))));
        const sameCurves =
          mappedCurveIds.length === region.curveIds.length
            ? clonedRegions.filter(
                candidate =>
                  candidate.curveIds.length === mappedCurveIds.length && mappedCurveIds.every(id => candidate.curveIds.includes(id))
              )
            : [];
        // Multiple regions can share curveIds (e.g. a circle split by a chord), so always verify spatial containment.
        const matched = sameCurves.find(matchesSpatially) ?? (interior ? clonedRegions.find(matchesSpatially) : undefined);
        if (!matched) {
          // Fallback to reframed polygon loop if a complex region split didn't survive cloning identically.
          sketch = polygonSketchFromLoops([reframedOuter, ...reframedHoles]);
        } else if (clonedRegions.length > 1) {
          selectedRegions = [matched.id];
        }
      }

      made = {
        id: newCadId(),
        name,
        thickness,
        ...typedThickness,
        sketch,
        drawnOn,
        ...(selectedRegions && { regions: selectedRegions }),
        ...(addTo && { addTo: addTo.id }),
      };
    }
  }

  if (ctx.insertPart) {
    ctx.insertPart(made);
    finalizeExtrudeDocument(ctx, ctx.get());
  } else {
    finalizeExtrudeDocument(ctx, { ...document, parts: [...document.parts, made] });
  }
  return ctx.partEdit(made.id);
}
