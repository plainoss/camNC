import { entityPointIds, newCadId } from './document';
import { pointEquivalence } from './pointEquivalence';
import { CAD_GEOMETRY_TOLERANCE } from './tolerances';
import { splineHandleEntities, splineHandleOwner } from './splineHandles';
import type { CadEntity, CadPoint, CadPointEntity, CadSketch, CadSplineEntity } from './types';

export interface CadMirrorOptions {
  entityIds: readonly string[];
  axisId: string;
}
export type CadMirrorResult =
  | { ok: true; sketch: CadSketch; sourceIds: string[]; entityIds: string[]; createdEntityIds: string[]; constraintIds: string[] }
  | { ok: false; message: string };

const MIRRORABLE_TYPES = new Set(['point', 'line', 'circle', 'arc', 'ellipse', 'conic', 'bezier', 'spline']);

function curveMirrorIssue(entity: CadEntity): string | null {
  if (entity.type === 'circle') {
    if (!Number.isFinite(entity.radius) || entity.radius <= CAD_GEOMETRY_TOLERANCE)
      return 'Repair the selected circle before mirroring it.';
  } else if (entity.type === 'arc') {
    const tau = 2 * Math.PI,
      sweep = (((entity.endAngle - entity.startAngle) % tau) + tau) % tau;
    if (
      !Number.isFinite(entity.radius) ||
      entity.radius <= CAD_GEOMETRY_TOLERANCE ||
      !Number.isFinite(entity.startAngle) ||
      !Number.isFinite(entity.endAngle) ||
      sweep * entity.radius <= CAD_GEOMETRY_TOLERANCE
    )
      return 'Repair the selected arc before mirroring it.';
  } else if (entity.type === 'ellipse') {
    if (
      !Number.isFinite(entity.radius) ||
      entity.radius <= CAD_GEOMETRY_TOLERANCE ||
      (entity.primaryAxis !== 'major' && entity.primaryAxis !== 'minor')
    )
      return 'Repair the selected ellipse before mirroring it.';
  } else if (entity.type === 'conic') {
    if (!Number.isFinite(entity.rho) || entity.rho <= 0 || entity.rho >= 1) return 'Repair the selected conic before mirroring it.';
  } else if (entity.type === 'bezier') {
    if (
      !Array.isArray(entity.controlPointIds) ||
      entity.controlPointIds.length < 2 ||
      entity.controlPointIds.length > 16 ||
      entity.startId !== entity.controlPointIds[0] ||
      entity.endId !== entity.controlPointIds.at(-1)
    )
      return 'Repair the selected Bézier curve before mirroring it.';
  } else if (entity.type === 'spline') {
    const minPoints = entity.closed ? 3 : 2;
    if (
      !Array.isArray(entity.fitPointIds) ||
      !Array.isArray(entity.controlPointIds) ||
      !Array.isArray(entity.knots) ||
      !Array.isArray(entity.weights) ||
      !Array.isArray(entity.fitParameters) ||
      entity.fitPointIds.length < minPoints ||
      entity.controlPointIds.length < minPoints ||
      entity.knots.length <= entity.controlPointIds.length ||
      entity.weights.length !== entity.controlPointIds.length ||
      entity.fitParameters.length !== entity.fitPointIds.length ||
      !Number.isInteger(entity.degree) ||
      entity.degree < 1 ||
      entity.degree > 3 ||
      (entity.closed && entity.degree !== 3) ||
      new Set(entity.controlPointIds).size !== entity.controlPointIds.length ||
      entity.weights.some(w => !Number.isFinite(w) || w <= 0) ||
      entity.knots.some((k, i) => !Number.isFinite(k) || (i > 0 && k < entity.knots[i - 1]!)) ||
      entity.fitParameters.some((t, i) => !Number.isFinite(t) || t < 0 || t > 1 || (i > 0 && t <= entity.fitParameters[i - 1]!)) ||
      entity.startId !== entity.fitPointIds[0] ||
      entity.endId !== (entity.closed ? entity.fitPointIds[0] : entity.fitPointIds.at(-1)) ||
      (!entity.closed && (entity.controlPointIds[0] !== entity.startId || entity.controlPointIds.at(-1) !== entity.endId))
    )
      return 'Repair the selected spline before mirroring it.';
  }
  return null;
}

/** Linked mirror geometry, with native symmetry over real source points, ellipses and rational curves. */
export function mirrorSketchEntities(sketch: CadSketch, { entityIds, axisId }: CadMirrorOptions): CadMirrorResult {
  const entities = new Map(sketch.entities.map(entity => [entity.id, entity]));
  const axis = entities.get(axisId);
  if (axis?.type !== 'line') return { ok: false, message: 'Choose a straight mirror line.' };
  const a = entities.get(axis.startId),
    b = entities.get(axis.endId);
  if (a?.type !== 'point' || b?.type !== 'point') return { ok: false, message: 'Repair the mirror line endpoints first.' };
  const dx = b.x - a.x,
    dy = b.y - a.y,
    squared = dx * dx + dy * dy;
  if (!Number.isFinite(squared) || squared <= CAD_GEOMETRY_TOLERANCE ** 2)
    return { ok: false, message: 'The mirror line needs distinct finite endpoints.' };
  const sourceIds = [...new Set(entityIds)];
  if (!sourceIds.length || sourceIds.includes(axisId)) return { ok: false, message: 'Select geometry separate from its mirror line.' };
  const sources = sourceIds.map(id => entities.get(id));
  if (sourceIds.some(id => splineHandleOwner(sketch, id)))
    return { ok: false, message: 'Spline tangent handles belong to their curve and cannot be mirrored separately.' };
  if (sources.some(entity => !entity || !MIRRORABLE_TYPES.has(entity.type)))
    return {
      ok: false,
      message: 'Select points, lines, circles, arcs, ellipses, conics, Bézier curves or splines to mirror.',
    };
  for (const entity of sources as CadEntity[]) {
    const issue = curveMirrorIssue(entity);
    if (issue) return { ok: false, message: issue };
  }
  const equivalent = pointEquivalence(sketch.constraints);
  // Ellipses carry native symmetry over center, focus and minor radius; mirror points of their 6 defining anchors
  // must not also emit point-to-point symmetry constraints, even if shared with another selected entity.
  const ellipseOwnedPoints = new Set<string>();
  const splineControlPoints = new Set<string>();
  for (const source of sources as CadEntity[]) {
    if (source.type === 'ellipse') {
      for (const pointId of entityPointIds(source)) ellipseOwnedPoints.add(equivalent.canonical(pointId));
    } else if (source.type === 'spline') {
      for (const pointId of source.controlPointIds) splineControlPoints.add(equivalent.canonical(pointId));
    }
  }
  const splineInteriorFitPoints = new Set<string>();
  for (const source of sources as CadEntity[]) {
    if (source.type === 'spline') {
      for (const pointId of source.fitPointIds) {
        const canonical = equivalent.canonical(pointId);
        if (!splineControlPoints.has(canonical)) splineInteriorFitPoints.add(canonical);
      }
    }
  }
  const reflect = (point: CadPoint): CadPoint => {
    const x = point.x - a.x,
      y = point.y - a.y,
      t = (x * dx + y * dy) / squared;
    return { x: a.x + 2 * t * dx - x, y: a.y + 2 * t * dy - y };
  };
  const next = structuredClone(sketch);
  const pointCopies = new Map<string, string>();
  const entityCopies = new Map<string, string>();
  const createdEntityIds: string[] = [],
    constraintIds: string[] = [];
  const copyPoint = (id: string): string => {
    const sourceId = equivalent.canonical(id);
    const previous = pointCopies.get(sourceId);
    if (previous) return previous;
    const source = entities.get(sourceId);
    if (source?.type !== 'point' || ![source.x, source.y].every(Number.isFinite))
      throw Error('A selected curve has a missing or invalid point.');
    const mirrored = reflect(source);
    if (![mirrored.x, mirrored.y].every(Number.isFinite)) throw Error('The mirror is outside the supported geometry range.');
    const copy: CadPointEntity = {
      id: newCadId(),
      type: 'point',
      ...mirrored,
      // A face's edge mirrors into geometry of the drawing's own.
      construction: source.construction && !source.faceEdge,
      standalone: equivalent.members(sourceId).some(member => (entities.get(member) as CadPointEntity | undefined)?.standalone),
    };
    pointCopies.set(sourceId, copy.id);
    next.entities.push(copy);
    createdEntityIds.push(copy.id);
    if (!ellipseOwnedPoints.has(sourceId) && !splineInteriorFitPoints.has(sourceId)) {
      const constraintId = newCadId();
      next.constraints.push({ id: constraintId, type: 'symmetricPoints', pointAId: sourceId, pointBId: copy.id, lineId: axisId });
      constraintIds.push(constraintId);
    }
    return copy.id;
  };
  try {
    for (const source of sources as CadEntity[]) {
      if (source.type === 'point') {
        entityCopies.set(source.id, copyPoint(source.id));
        continue;
      }
      entityPointIds(source).forEach(copyPoint);
      const id = newCadId();
      let copy: CadEntity;
      if (source.type === 'line') copy = { ...source, id, startId: copyPoint(source.startId), endId: copyPoint(source.endId) };
      else if (source.type === 'circle') {
        copy = { ...source, id, centerId: copyPoint(source.centerId) };
        const constraintId = newCadId();
        next.constraints.push({ id: constraintId, type: 'equal', entityAId: source.id, entityBId: id });
        constraintIds.push(constraintId);
      } else if (source.type === 'arc') {
        const centerId = copyPoint(source.centerId),
          startId = copyPoint(source.endId),
          endId = copyPoint(source.startId);
        const center = next.entities.find(entity => entity.id === centerId) as CadPointEntity;
        const start = next.entities.find(entity => entity.id === startId) as CadPointEntity;
        const tau = 2 * Math.PI,
          sweep = (((source.endAngle - source.startAngle) % tau) + tau) % tau;
        const startAngle = Math.atan2(start.y - center.y, start.x - center.x);
        copy = { ...source, id, centerId, startId, endId, startAngle, endAngle: startAngle + sweep };
      } else if (source.type === 'ellipse') {
        copy = {
          ...source,
          id,
          centerId: copyPoint(source.centerId),
          focusId: copyPoint(source.focusId),
          majorStartId: copyPoint(source.majorStartId),
          majorEndId: copyPoint(source.majorEndId),
          minorStartId: copyPoint(source.minorStartId),
          minorEndId: copyPoint(source.minorEndId),
        };
        const constraintId = newCadId();
        next.constraints.push({
          id: constraintId,
          type: 'symmetricCurves',
          entityAId: source.id,
          entityBId: id,
          lineId: axisId,
          focusSign: 1,
        });
        constraintIds.push(constraintId);
      } else if (source.type === 'conic') {
        copy = {
          ...source,
          id,
          startId: copyPoint(source.startId),
          controlId: copyPoint(source.controlId),
          endId: copyPoint(source.endId),
        };
      } else if (source.type === 'bezier') {
        const controlPointIds = source.controlPointIds.map(pointId => copyPoint(pointId));
        copy = {
          ...source,
          id,
          startId: controlPointIds[0]!,
          endId: controlPointIds.at(-1)!,
          controlPointIds,
        };
      } else if (source.type === 'spline') {
        const controlPointIds = source.controlPointIds.map(pointId => copyPoint(pointId));
        const fitPointIds = source.fitPointIds.map(pointId => copyPoint(pointId));
        const splineCopy: CadSplineEntity = {
          ...source,
          id,
          startId: fitPointIds[0]!,
          endId: source.closed ? fitPointIds[0]! : fitPointIds.at(-1)!,
          controlPointIds,
          fitPointIds,
          fitParameters: [...source.fitParameters],
          knots: [...source.knots],
          weights: [...source.weights],
        };
        copy = splineCopy;
      } else throw Error('This curve cannot be mirrored.');
      if (copy.faceEdge) {
        delete copy.faceEdge;
        delete copy.taken;
        delete copy.construction;
      }
      if (copy.type === 'spline' && !copy.closed && copy.controlPointIds.length >= 4) {
        const handles = splineHandleEntities(copy);
        next.entities.push(...handles);
        createdEntityIds.push(...handles.map(handle => handle.id));
      }
      next.entities.push(copy);
      createdEntityIds.push(id);
      entityCopies.set(source.id, id);
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'The selected geometry could not be mirrored.' };
  }
  return {
    ok: true,
    sketch: next,
    sourceIds,
    entityIds: [...new Set(sourceIds.map(id => entityCopies.get(id)!))],
    createdEntityIds,
    constraintIds,
  };
}
