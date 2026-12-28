import {
  addLine,
  constraintEntityIds,
  newCadId,
  originId,
  type CadConstraint,
  type CadEntity,
  type CadLineEntity,
  type CadPoint,
  type CadPointEntity,
  type CadSketch,
} from '@wbcnc/cad';

export function mirrorLoop(loop: readonly CadPoint[]): CadPoint[] {
  return loop.map(point => ({ x: -point.x, y: point.y })).reverse();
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
    case 'normal': {
      const entityAId = req(constraint.entityAId);
      const entityBId = req(constraint.entityBId);
      const pointId = constraint.pointId ? req(constraint.pointId) : undefined;
      if (!entityAId || !entityBId || (constraint.pointId && !pointId)) return null;
      return { ...constraint, id, entityAId, entityBId, ...(pointId && { pointId }) };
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

export function cloneAndReframeSketch(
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
  const keptIds = new Set(keptEntities.map(entity => entity.id));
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
  const originUsedByConstraint = source.constraints.some(constraint => {
    const refs = constraintEntityIds(constraint);
    return refs.includes(sourceOriginId) && refs.every(ref => keptIds.has(ref));
  });
  const keepMovedOrigin = originUsedByCurve || originUsedByConstraint;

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
      if (wasOrigin && !isIdentity && !keepMovedOrigin) {
        idMap.delete(entity.id);
        continue;
      }
      const nextPoint: CadPointEntity = {
        ...entity,
        id: newId,
        x: moved.x,
        y: moved.y,
      };
      if (wasOrigin && !isIdentity) {
        delete nextPoint.fixed;
        if (originUsedByCurve) delete nextPoint.construction;
        else nextPoint.construction = true;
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

  // Reserve fresh IDs for inactive/excluded pattern instance idMap entries so patterns with excluded instances survive cloning.
  for (const constraint of source.constraints) {
    if (constraint.type !== 'linearPattern' && constraint.type !== 'circularPattern') continue;
    if (constraintEntityIds(constraint).some(ref => !idMap.has(ref))) continue;
    const reserved = constraint.instances.flatMap(instance => Object.values(instance.idMap));
    for (const reservedId of reserved) {
      if (!idMap.has(reservedId) && !reservedId.includes(':handle:')) idMap.set(reservedId, newCadId());
    }
    for (const reservedId of reserved) {
      if (idMap.has(reservedId)) continue;
      const match = reservedId.match(/^(.*):handle:(start|end)$/);
      idMap.set(reservedId, match && idMap.has(match[1]!) ? `${idMap.get(match[1]!)!}:handle:${match[2]!}` : newCadId());
    }
  }

  const addFixedConstructionLine = (aPos: CadPoint, bPos: CadPoint): string => {
    const a: CadPointEntity = { id: newCadId(), type: 'point', x: aPos.x, y: aPos.y, fixed: true, construction: true };
    const b: CadPointEntity = { id: newCadId(), type: 'point', x: bPos.x, y: bPos.y, fixed: true, construction: true };
    const lineId = newCadId();
    entities.push(a, b, { id: lineId, type: 'line', startId: a.id, endId: b.id, construction: true });
    return lineId;
  };

  let axisLineId: string | undefined;
  const ensureHorizontalAxis = () => (axisLineId ??= addFixedConstructionLine({ x: 0, y: 0 }, { x: 1, y: 0 }));
  let uAxisLineId: string | undefined;
  const ensureUAxis = () => (uAxisLineId ??= addFixedConstructionLine({ x: 0, y: 0 }, { x: ux, y: uy }));
  let vAxisLineId: string | undefined;
  const ensureVAxis = () => (vAxisLineId ??= addFixedConstructionLine({ x: 0, y: 0 }, { x: vx, y: vy }));
  const rotateVec = (p: CadPoint): CadPoint => ({ x: ux * p.x + vx * p.y, y: uy * p.x + vy * p.y });

  // On non-90° rotations, track whether each point had both positionX & positionY (pin both axes) or only one (guide line).
  const nonOrthogonalPosAxes = new Map<string, { x: boolean; y: boolean }>();
  if (!isOrthogonal) {
    for (const constraint of source.constraints) {
      if ((constraint.type !== 'positionX' && constraint.type !== 'positionY') || constraint.driven) continue;
      const mappedPointId = mapId(constraint.pointId);
      if (!mappedPointId) continue;
      const entry = nonOrthogonalPosAxes.get(mappedPointId) ?? { x: false, y: false };
      if (constraint.type === 'positionX') entry.x = true;
      else entry.y = true;
      nonOrthogonalPosAxes.set(mappedPointId, entry);
    }
  }

  const constraints: CadConstraint[] = [];
  const positionedPoints = new Set<string>();
  const pinnedPoints = new Set<string>();

  for (const constraint of source.constraints) {
    if (constraintEntityIds(constraint).some(ref => !mapId(ref))) continue;
    const remapped = remapConstraint(constraint, mapId);
    if (!remapped) continue;
    if (!isIdentity && 'labelPlacement' in remapped) delete remapped.labelPlacement;

    if (remapped.type === 'positionX' || remapped.type === 'positionY') {
      if (isIdentity) {
        constraints.push(remapped);
        if (!remapped.driven) positionedPoints.add(`${remapped.type}:${remapped.pointId}`);
        continue;
      }
      const point = pointByNewId.get(remapped.pointId);
      if (!point) continue;
      if (!isOrthogonal) {
        if (remapped.driven) continue;
        const axes = nonOrthogonalPosAxes.get(remapped.pointId);
        if (axes?.x && axes.y) {
          pinnedPoints.add(remapped.pointId);
        } else {
          // Single-axis positionX/Y on a non-90° rotation restricts the point to a single rotated guide line (1 DOF).
          const dir = remapped.type === 'positionX' ? { x: vx, y: vy } : { x: ux, y: uy };
          const guideId = addFixedConstructionLine({ x: point.x, y: point.y }, { x: point.x + dir.x, y: point.y + dir.y });
          constraints.push({ id: remapped.id, type: 'pointOnLine', pointId: remapped.pointId, entityId: guideId });
        }
        continue;
      }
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
      if (!updated.driven) positionedPoints.add(`${nextType}:${remapped.pointId}`);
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
        let a: CadPointEntity | undefined;
        let b: CadPointEntity | undefined;
        if ('entityId' in remapped) {
          line = lineByNewId.get(remapped.entityId);
          a = line && pointByNewId.get(line.startId);
          b = line && pointByNewId.get(line.endId);
        } else {
          a = pointByNewId.get(remapped.pointAId);
          b = pointByNewId.get(remapped.pointBId);
          if (a && b && Math.hypot(b.x - a.x, b.y - a.y) > 1e-7) {
            line = { id: newCadId(), type: 'line', startId: remapped.pointAId, endId: remapped.pointBId, construction: true };
            lineByNewId.set(line.id, line);
            entities.push(line);
          }
        }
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
        if (remapped.pointAId === remapped.pointBId) continue;
        const a = constraint.type === 'distanceX' || constraint.type === 'distanceY' ? sourcePoints.get(constraint.pointAId) : undefined;
        const b = constraint.type === 'distanceX' || constraint.type === 'distanceY' ? sourcePoints.get(constraint.pointBId) : undefined;
        if (a && b && Math.abs(remapped.value) > 1e-6 && Math.abs(remapped.type === 'distanceX' ? a.y - b.y : a.x - b.x) <= 1e-6) {
          const converted = { ...remapped, type: 'distance' as const, value: Math.abs(remapped.value) };
          if (remapped.value < 0) delete converted.expression;
          constraints.push(converted);
        } else {
          // Diagonal distanceX/distanceY on a non-90° rotation: project pointB onto a rotated perpendicular reference line through pointA.
          const aMoved = pointByNewId.get(remapped.pointAId);
          if (!aMoved) continue;
          const perpDir = remapped.type === 'distanceX' ? { x: vx, y: vy } : { x: ux, y: uy };
          const perpAxisId = remapped.type === 'distanceX' ? ensureVAxis() : ensureUAxis();
          const refPoint: CadPointEntity = {
            id: newCadId(),
            type: 'point',
            x: aMoved.x + perpDir.x,
            y: aMoved.y + perpDir.y,
            construction: true,
          };
          const refLine: CadLineEntity = {
            id: newCadId(),
            type: 'line',
            startId: remapped.pointAId,
            endId: refPoint.id,
            construction: true,
          };
          entities.push(refPoint, refLine);
          constraints.push(
            { id: newCadId(), type: 'distance', pointAId: remapped.pointAId, pointBId: refPoint.id, value: 1 },
            { id: newCadId(), type: 'parallel', entityAId: refLine.id, entityBId: perpAxisId },
            {
              id: remapped.id,
              type: 'pointLineDistance',
              pointId: remapped.pointBId,
              entityId: refLine.id,
              value: Math.abs(remapped.value),
              ...(remapped.value >= 0 && remapped.expression && { expression: remapped.expression }),
              ...(remapped.label && { label: remapped.label }),
              ...(remapped.driven && { driven: true }),
            }
          );
        }
      }
      continue;
    }

    if (remapped.type === 'linearPattern' && !isTranslation) {
      // Rotation is rigid (scale === 1), so spacingX/spacingY expressions remain valid along the rotated step vectors.
      constraints.push({
        ...remapped,
        stepX: rotateVec(remapped.stepX),
        stepY: rotateVec(remapped.stepY),
      });
      continue;
    }

    if (remapped.type === 'circleCircleDistance' && remapped.angle !== undefined && !isTranslation) {
      constraints.push({ ...remapped, angle: remapped.angle + radians });
      continue;
    }

    constraints.push(remapped);
  }

  // If the old fixed origin moved away from (0,0) and is referenced by any curve or constraint, pin its new point at its reframed location.
  if (!isIdentity && keepMovedOrigin) {
    const movedOriginId = mapId(sourceOriginId);
    if (movedOriginId) pinnedPoints.add(movedOriginId);
  }
  for (const pointId of pinnedPoints) {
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

export function polygonSketchFromLoops(loops: readonly (readonly CadPoint[])[]): CadSketch {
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
