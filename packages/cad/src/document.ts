import { removeUnusedSlotWidths } from './slot';
import { materializePatternJoins, removeUnusedPatternCenters } from './patternTopology';
import { sketchPatternOwner, afterPatternEntityRemoval } from './pattern';
import { refreshDimensionMeasurement } from './dimensions';
import { CAD_DOCUMENT_VERSION } from './types';
import type {
  CadArcEntity,
  CadCircleEntity,
  CadConstraint,
  CadDocument,
  CadEntity,
  CadPart,
  CadPoint,
  CadPointEntity,
  CadSketch,
  CadSplineEntity,
  NewCadConstraint,
} from './types';
import {
  elevateBezierData,
  evaluateCurvePoint,
  fitSplineData,
  insertPeriodicRationalKnot,
  insertRationalKnot,
  rationalCurveData,
} from './curves';
import { rectangleCorners } from './rectangleCorners';
import { isOwnedSplineHandle, splineHandleEntities, splineHandleOwner } from './splineHandles';
import { constraintEntityIds, entityPointIds } from './entityReferences';

export { constraintEntityIds, entityPointIds } from './entityReferences';
export { parseCadDocument } from './parseCadDocument';

export const newCadId = (): string => crypto.randomUUID();
export const originId = (sketch: CadSketch): string => `${sketch.id}:origin`;

export function createCadDocument(name = 'Untitled design'): CadDocument {
  return { version: CAD_DOCUMENT_VERSION, id: newCadId(), name, revision: 0, parts: [] };
}

export function createCadPart(name = 'Part 1', thickness = 18): CadPart {
  const sketch: CadSketch = { id: newCadId(), entities: [], constraints: [] };
  sketch.entities.push({ id: originId(sketch), type: 'point', x: 0, y: 0, fixed: true, construction: true });
  return { id: newCadId(), name, thickness, sketch };
}

export function createPlateDocument(options: { name?: string; width?: number; height?: number; thickness?: number } = {}): CadDocument {
  const document = createCadDocument(options.name ?? 'Plate');
  const part = createCadPart('Plate', options.thickness ?? 18);
  part.sketch = addRectangle(part.sketch, {
    x: 0,
    y: 0,
    width: options.width ?? 120,
    height: options.height ?? 80,
    dimensioned: true,
  });
  const firstEdge = part.sketch.entities.find(entity => entity.type === 'line')!;
  part.sketch = addConstraint(part.sketch, {
    type: 'coincident',
    pointAId: firstEdge.startId,
    pointBId: originId(part.sketch),
  });
  document.parts.push(part);
  return document;
}

export function addConstraint(sketch: CadSketch, constraint: NewCadConstraint): CadSketch {
  return { ...sketch, constraints: [...sketch.constraints, { ...constraint, id: constraint.id ?? newCadId() } as CadConstraint] };
}

export function removeConstraint(sketch: CadSketch, id: string): CadSketch {
  const constraint = sketch.constraints.find(c => c.id === id);
  const next =
    constraint?.type === 'linearPattern' || constraint?.type === 'circularPattern'
      ? materializePatternJoins(sketch, sketch, constraint)
      : sketch;
  return removeUnusedSlotWidths(
    sketch,
    removeUnusedPatternCenters(sketch, { ...next, constraints: next.constraints.filter(c => c.id !== id) })
  );
}

/** Each edit is a detached JSON value suitable for undo history and persistence. */
export function updateDimension(document: CadDocument, id: string, value: number, expression?: string): CadDocument {
  const sourceExpression = expression?.trim() || undefined;
  const next = structuredClone(document);
  let changed = false;
  for (const part of next.parts) {
    for (const c of part.sketch.constraints) {
      if (c.id === id && 'value' in c && !c.driven && (c.value !== value || c.expression !== sourceExpression)) {
        c.value = value;
        if (sourceExpression === undefined) delete c.expression;
        else c.expression = sourceExpression;
        changed = true;
      }
    }
  }
  if (changed) next.revision++;
  return next;
}

/** Convert a numeric driver to a reference, or restore driving at its current measured value. */
export function setDimensionDriven(document: CadDocument, id: string, driven: boolean): CadDocument {
  const next = structuredClone(document);
  let changed = false;
  for (const part of next.parts) {
    part.sketch.constraints = part.sketch.constraints.map(constraint => {
      if (constraint.id !== id || !('value' in constraint) || !!constraint.driven === driven) return constraint;
      changed = true;
      const measured = refreshDimensionMeasurement(part.sketch, constraint);
      if (driven) {
        const reference = { ...measured, driven: true };
        delete reference.expression;
        return reference;
      }
      const restored = { ...measured };
      delete restored.driven;
      return restored;
    });
  }
  if (changed) next.revision++;
  return next;
}

export function updatePoint(document: CadDocument, id: string, point: CadPoint): CadDocument {
  const next = structuredClone(document);
  let changed = false;
  for (const part of next.parts) {
    const e = part.sketch.entities.find((e): e is CadPointEntity => e.id === id && e.type === 'point');
    if (e && !e.fixed && (e.x !== point.x || e.y !== point.y)) {
      e.x = point.x;
      e.y = point.y;
      changed = true;
    }
  }
  if (changed) next.revision++;
  return next;
}

export function isSplineTangentHandle(sketch: CadSketch, entityId: string): boolean {
  return splineHandleOwner(sketch, entityId) !== undefined;
}

/** Deleting a point removes dependent curves; deleting a curve removes only unused points. */
export function removeEntity(sketch: CadSketch, id: string): CadSketch {
  // The origin, and the edges of the face the part is drawn on, are where the sketch starts from.
  if (id === originId(sketch) || sketch.entities.some(e => e.id === id && e.faceEdge)) return sketch;
  // Endpoint tangent handles belong to the fit spline definition. They remain
  // editable/dimensionable, but deleting a handle must never delete its curve.
  if (isSplineTangentHandle(sketch, id)) return sketch;
  const removed = new Set([id]);
  const dependents = new Map<string, string[]>();
  for (const entity of sketch.entities) {
    const refs = [...entityPointIds(entity), ...(isOwnedSplineHandle(entity) ? [entity.owner.splineId] : [])];
    for (const reference of refs) dependents.set(reference, [...(dependents.get(reference) ?? []), entity.id]);
  }
  const pending = [id];
  while (pending.length)
    for (const dependent of dependents.get(pending.pop()!) ?? []) {
      if (removed.has(dependent)) continue;
      removed.add(dependent);
      pending.push(dependent);
    }
  let entities = sketch.entities.filter(e => !removed.has(e.id));
  const used = new Set(entities.flatMap(entityPointIds));
  const removedPointIds = new Set(sketch.entities.filter(e => removed.has(e.id)).flatMap(entityPointIds));
  entities = entities.filter(e => {
    const remove = e.type === 'point' && !e.standalone && e.id !== originId(sketch) && removedPointIds.has(e.id) && !used.has(e.id);
    if (remove) removed.add(e.id);
    return !remove;
  });
  return removeUnusedSlotWidths(
    sketch,
    afterPatternEntityRemoval(
      sketch,
      {
        ...sketch,
        entities,
        constraints: sketch.constraints.filter(
          c => c.type === 'linearPattern' || c.type === 'circularPattern' || !constraintEntityIds(c).some(e => removed.has(e))
        ),
      },
      removed
    )
  );
}

function pointAt(sketch: CadSketch, p: CadPoint, construction?: boolean): CadPointEntity {
  // Reuse shared endpoints, including the fixed origin, when drawing a chain.
  const existing = sketch.entities.find((e): e is CadPointEntity => e.type === 'point' && Math.hypot(e.x - p.x, e.y - p.y) < 1e-7);
  return existing ?? { id: newCadId(), type: 'point', ...p, construction };
}

/** Standalone reference geometry stays editable and can later be constrained onto curves. */
export function addPoint(
  sketch: CadSketch,
  options: CadPoint & { construction?: boolean; fixed?: boolean; standalone?: boolean }
): CadSketch {
  return { ...sketch, entities: [...sketch.entities, { id: newCadId(), type: 'point', standalone: true, ...options }] };
}

export function addConic(
  sketch: CadSketch,
  options: { start: CadPoint; end: CadPoint; control: CadPoint; rho?: number; construction?: boolean }
): CadSketch {
  const rho = options.rho ?? 0.5;
  if (!Number.isFinite(rho) || rho <= 0 || rho >= 1) throw new Error('Conic rho must be between zero and one.');
  const entities = [...sketch.entities];
  const refs = [options.start, options.end].map(p => {
    const point = pointAt({ ...sketch, entities }, p, options.construction);
    if (!entities.some(e => e.id === point.id)) entities.push(point);
    return point.id;
  });
  const control = { id: newCadId(), type: 'point' as const, ...options.control, standalone: false, construction: true };
  entities.push(control, {
    id: newCadId(),
    type: 'conic',
    startId: refs[0]!,
    endId: refs[1]!,
    controlId: control.id,
    rho,
    construction: options.construction,
  });
  return { ...sketch, entities };
}

export function setConicRho(sketch: CadSketch, entityId: string, rho: number): CadSketch {
  if (sketchPatternOwner(sketch, entityId, true)) throw new Error('Edit the source conic to change a pattern shape.');
  if (!Number.isFinite(rho) || rho <= 0 || rho >= 1) throw new Error('Conic rho must be between zero and one.');
  return { ...sketch, entities: sketch.entities.map(e => (e.id === entityId && e.type === 'conic' ? { ...e, rho } : e)) };
}

export function addBezier(sketch: CadSketch, options: { points: CadPoint[]; construction?: boolean }): CadSketch {
  if (options.points.length < 2 || options.points.length > 16 || options.points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y)))
    throw new Error('A Bézier curve needs 2–16 finite control points (degree 1–15).');
  const entities = [...sketch.entities];
  const ids = options.points.map((p, i) => {
    const point =
      i === 0 || i === options.points.length - 1
        ? pointAt({ ...sketch, entities }, p, options.construction)
        : { id: newCadId(), type: 'point' as const, ...p, standalone: false, construction: true };
    if (!entities.some(e => e.id === point.id)) entities.push(point);
    return point.id;
  });
  entities.push({
    id: newCadId(),
    type: 'bezier',
    startId: ids[0]!,
    endId: ids.at(-1)!,
    controlPointIds: ids,
    construction: options.construction,
  });
  return { ...sketch, entities };
}

export function addSpline(sketch: CadSketch, options: { points: CadPoint[]; closed?: boolean; construction?: boolean }): CadSketch {
  const repeatedEnd =
    options.points.length > 3 &&
    Math.hypot(options.points[0]!.x - options.points.at(-1)!.x, options.points[0]!.y - options.points.at(-1)!.y) < 1e-7;
  const closed = options.closed ?? repeatedEnd,
    fitPoints = closed && repeatedEnd ? options.points.slice(0, -1) : options.points;
  const fit = fitSplineData(fitPoints, closed);
  const entities = [...sketch.entities];
  const fitPointIds = fitPoints.map(p => {
    const point = pointAt({ ...sketch, entities }, p, options.construction);
    if (!entities.some(e => e.id === point.id)) entities.push(point);
    return point.id;
  });
  const controlPointIds = fit.poles.map((p, i) => {
    if (!closed && (i === 0 || i === fit.poles.length - 1)) return i === 0 ? fitPointIds[0]! : fitPointIds.at(-1)!;
    const point = { id: newCadId(), type: 'point' as const, ...p, construction: true, standalone: false };
    entities.push(point);
    return point.id;
  });
  const spline: CadSplineEntity = {
    id: newCadId(),
    type: 'spline',
    startId: fitPointIds[0]!,
    endId: closed ? fitPointIds[0]! : fitPointIds.at(-1)!,
    controlPointIds,
    fitPointIds,
    fitParameters: fit.parameters,
    degree: fit.degree,
    knots: fit.knots,
    weights: fit.weights,
    closed,
    construction: options.construction,
  };
  entities.push(...splineHandleEntities(spline), spline);
  return { ...sketch, entities };
}

export function insertCurveControlPoint(sketch: CadSketch, entityId: string, parameter = 0.5): CadSketch {
  if (sketchPatternOwner(sketch, entityId, true)) throw new Error('Edit the source curve to change the control points of a pattern.');
  const curve = sketch.entities.find(e => e.id === entityId);
  if (curve?.type !== 'spline' && curve?.type !== 'bezier') throw new Error('Select a spline or Bézier curve to add a control point.');
  if (curve.type === 'spline' && curve.fitPointIds.length >= 64) throw new Error('A spline supports at most 64 fit points.');
  if (curve.controlPointIds.length >= (curve.type === 'bezier' ? 16 : 128))
    throw new Error('This curve has reached its control point limit.');
  const points = new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(e => [e.id, e]));
  if (curve.type === 'spline') {
    if (!Number.isFinite(parameter) || (curve.closed ? parameter <= 1e-7 || parameter >= 1 - 1e-7 : parameter <= 0 || parameter >= 1))
      throw new Error('Choose an interior point on the spline.');
    if (
      curve.fitParameters.some(
        t => Math.abs(t - parameter) < 1e-7 || (curve.closed && (Math.abs(t + 1 - parameter) < 1e-7 || Math.abs(t - 1 - parameter) < 1e-7))
      )
    )
      throw new Error('That location already has a spline fit point.');
  }
  const data =
    curve.type === 'spline' && curve.closed
      ? {
          poles: curve.controlPointIds.map(id => {
            const p = points.get(id);
            if (!p) throw new Error('Curve references a missing point.');
            return p;
          }),
          weights: curve.weights,
          knots: curve.knots,
          degree: curve.degree,
        }
      : rationalCurveData(curve, points);
  const refined =
    curve.type === 'bezier'
      ? elevateBezierData(data)
      : curve.closed
        ? insertPeriodicRationalKnot(data, parameter)
        : insertRationalKnot(data, parameter);
  const newId = newCadId(),
    ids = [...curve.controlPointIds];
  const insertAt =
    'insertedPoleIndex' in refined && typeof refined.insertedPoleIndex === 'number'
      ? refined.insertedPoleIndex
      : 'insertedIndex' in refined && typeof refined.insertedIndex === 'number'
        ? refined.insertedIndex
        : ids.length - 1;
  ids.splice(insertAt, 0, newId);
  if (curve.type === 'spline' && !curve.closed) {
    // The visible white points have semantic identities independent of where the
    // knot-refinement algorithm inserts a new internal pole.
    for (const [id, slot] of [
      [curve.controlPointIds[1]!, 1],
      [curve.controlPointIds.at(-2)!, ids.length - 2],
    ] as const) {
      const previous = ids.indexOf(id);
      [ids[previous], ids[slot]] = [ids[slot]!, ids[previous]!];
    }
  }
  const protectedHandles = new Set<string>();
  if (curve.type === 'spline' && !curve.closed)
    for (const id of [curve.controlPointIds[1]!, curve.controlPointIds.at(-2)!])
      if (
        sketch.constraints.some(
          c =>
            (!('value' in c) || !c.driven) &&
            constraintEntityIds(c).some(
              reference =>
                reference === id || sketch.entities.some(e => e.id === reference && e.type !== 'spline' && entityPointIds(e).includes(id))
            )
        )
      )
        protectedHandles.add(id);
  const replacements = new Map(ids.map((id, i) => [id, refined.poles[i]!]));
  const entities = sketch.entities.map(e =>
    e.type === 'point' && !e.fixed && !protectedHandles.has(e.id) && replacements.has(e.id) ? { ...e, ...replacements.get(e.id)! } : e
  );
  const inserted = refined.poles[ids.indexOf(newId)]!;
  entities.push({ id: newId, type: 'point', ...inserted, standalone: false, construction: true });
  const fitId = newCadId(),
    fit = evaluateCurvePoint(curve, points, parameter);
  const fitPointIds = curve.type === 'spline' ? [...curve.fitPointIds] : [],
    fitParameters = curve.type === 'spline' ? [...curve.fitParameters] : [];
  if (curve.type === 'spline') {
    const rawIndex = fitParameters.findIndex(t => t > parameter);
    const index = rawIndex < 0 ? fitParameters.length : rawIndex;
    fitPointIds.splice(index, 0, fitId);
    fitParameters.splice(index, 0, parameter);
    entities.push({ id: fitId, type: 'point', ...fit, standalone: false });
  }
  return {
    ...sketch,
    entities: entities.map(e =>
      e.id !== curve.id
        ? e
        : e.type === 'bezier'
          ? { ...e, controlPointIds: ids }
          : e.type === 'spline'
            ? { ...e, controlPointIds: ids, weights: refined.weights, knots: refined.knots, fitPointIds, fitParameters }
            : e
    ),
  };
}

/** Fit handles are always visible; construction controls are shown for a selected curve. */
export function visibleSketchPointIds(sketch: CadSketch, selectedEntityIds: readonly string[] = []): Set<string> {
  const hidden = new Set<string>(),
    visible = new Set<string>();
  for (const entity of sketch.entities) {
    if (entity.type === 'ellipse') hidden.add(entity.focusId);
    if (entity.type === 'conic') visible.add(entity.controlId);
    if (entity.type === 'bezier') entity.controlPointIds.forEach(id => visible.add(id));
    if (entity.type === 'spline') {
      entity.controlPointIds.forEach(id => hidden.add(id));
      entity.fitPointIds.forEach(id => visible.add(id));
      if (!entity.closed) {
        visible.add(entity.controlPointIds[1]!);
        visible.add(entity.controlPointIds.at(-2)!);
      }
    }
    if (entity.type !== 'point' && entity.type !== 'spline' && selectedEntityIds.includes(entity.id))
      entityPointIds(entity)
        .filter(id => entity.type !== 'ellipse' || id !== entity.focusId)
        .forEach(id => visible.add(id));
  }
  return new Set(
    sketch.entities
      .filter((e): e is CadPointEntity => e.type === 'point' && (!hidden.has(e.id) || visible.has(e.id) || !!e.standalone))
      .map(e => e.id)
  );
}

export function addLine(
  sketch: CadSketch,
  options: {
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    construction?: boolean;
  }
): CadSketch {
  const a = pointAt(sketch, { x: options.x1, y: options.y1 }, options.construction);
  const b = pointAt(sketch, { x: options.x2, y: options.y2 }, options.construction);
  const entities = [...sketch.entities];
  for (const p of [a, b]) if (!entities.some(e => e.id === p.id)) entities.push(p);
  entities.push({ id: newCadId(), type: 'line', startId: a.id, endId: b.id, construction: options.construction });
  return { ...sketch, entities };
}

export function addRectangle(
  sketch: CadSketch,
  options: {
    x: number;
    y: number;
    width: number;
    height: number;
    construction?: boolean;
    /** Intentional numeric creation: constrain the size rather than only providing an initial shape. */
    dimensioned?: boolean;
    /** Explicitly constrain the lower-left location. Free drawing never adds these dimensions. */
    positioned?: boolean;
  }
): CadSketch {
  const { x, y, width: w, height: h, construction } = options;
  const corners: [CadPoint, CadPoint, CadPoint, CadPoint] = [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
  ];
  const graph = rectangleCorners(corners, { createId: newCadId, construction });
  const entities = [...sketch.entities, ...graph.entities];
  const [bottom, right, top, left] = graph.edges;
  const constraints: CadConstraint[] = [
    ...sketch.constraints,
    ...graph.coincidences,
    // Each side horizontal or vertical, as the reference's corner rectangle draws it: a side dimensioned to zero leaves
    // the others straight, as a line.
    { id: newCadId(), type: 'horizontal', entityId: bottom.id },
    { id: newCadId(), type: 'horizontal', entityId: top.id },
    { id: newCadId(), type: 'vertical', entityId: right.id },
    { id: newCadId(), type: 'vertical', entityId: left.id },
  ];
  if (options.dimensioned)
    constraints.push(
      {
        id: newCadId(),
        type: 'distanceX',
        pointAId: bottom.startId,
        pointBId: bottom.endId,
        value: w,
        label: 'Width',
        sourceEntityId: bottom.id,
      },
      {
        id: newCadId(),
        type: 'distanceY',
        pointAId: right.startId,
        pointBId: right.endId,
        value: h,
        label: 'Height',
        sourceEntityId: right.id,
      }
    );
  if (options.positioned)
    constraints.push(
      { id: newCadId(), type: 'positionX', pointId: bottom.startId, value: x, label: 'X' },
      { id: newCadId(), type: 'positionY', pointId: bottom.startId, value: y, label: 'Y' }
    );
  return { ...sketch, entities, constraints };
}

/** A center rectangle keeps its clicked center through a persistent diagonal midpoint relation. */
export function addCenterRectangle(
  sketch: CadSketch,
  options: {
    x: number;
    y: number;
    width: number;
    height: number;
    construction?: boolean;
    /** Constrain width and height for intentional numeric creation. */
    dimensioned?: boolean;
    /** Add explicit center X/Y dimensions; omitted for free drawing. */
    positioned?: boolean;
  }
): CadSketch {
  const { x, y, width, height } = options;
  // A matching coordinate is not an external attachment. The caller's explicit snap relation owns that intent.
  const center: CadPointEntity = { id: newCadId(), type: 'point', x, y, construction: true, standalone: false };
  const centered = { ...sketch, entities: [...sketch.entities, center] };
  const rectangle = addRectangle(centered, {
    ...options,
    x: x - width / 2,
    y: y - height / 2,
    positioned: false,
  });
  const edges = rectangle.entities.slice(centered.entities.length).filter(e => e.type === 'line');
  const first = edges[0]!,
    opposite = edges[2]!;
  const diagonalId = newCadId();
  const entities: CadEntity[] = [
    ...rectangle.entities,
    { id: diagonalId, type: 'line', startId: first.startId, endId: opposite.startId, construction: true },
    { id: newCadId(), type: 'line', startId: first.endId, endId: opposite.endId, construction: true },
  ];
  const constraints: CadConstraint[] = [
    ...rectangle.constraints,
    { id: newCadId(), type: 'midpoint', pointId: center.id, entityId: diagonalId },
  ];
  if (options.positioned)
    constraints.push(
      { id: newCadId(), type: 'positionX', pointId: center.id, value: x, label: 'Center X' },
      { id: newCadId(), type: 'positionY', pointId: center.id, value: y, label: 'Center Y' }
    );
  return { ...sketch, entities, constraints };
}

export function addCircle(
  sketch: CadSketch,
  options: {
    x: number;
    y: number;
    radius: number;
    construction?: boolean;
    /** Constrain diameter for intentional numeric creation. */
    dimensioned?: boolean;
    /** Add explicit center X/Y dimensions; omitted for free drawing. */
    positioned?: boolean;
  }
): CadSketch {
  const center = pointAt(sketch, { x: options.x, y: options.y }, options.construction);
  const circle: CadCircleEntity = {
    id: newCadId(),
    type: 'circle',
    centerId: center.id,
    radius: options.radius,
    construction: options.construction,
  };
  const entities = sketch.entities.some(e => e.id === center.id) ? [...sketch.entities, circle] : [...sketch.entities, center, circle];
  const constraints: CadConstraint[] = [...sketch.constraints];
  if (options.dimensioned)
    constraints.push({ id: newCadId(), type: 'diameter', entityId: circle.id, value: 2 * options.radius, label: 'Diameter' });
  if (options.positioned && !center.fixed)
    constraints.push(
      { id: newCadId(), type: 'positionX', pointId: center.id, value: options.x, label: 'Center X' },
      { id: newCadId(), type: 'positionY', pointId: center.id, value: options.y, label: 'Center Y' }
    );
  return { ...sketch, entities, constraints };
}

export function addArc(
  sketch: CadSketch,
  options: {
    cx: number;
    cy: number;
    radius: number;
    startAngle: number;
    endAngle: number;
    construction?: boolean;
  }
): CadSketch {
  const { cx, cy, radius, startAngle, endAngle, construction } = options;
  const points = [
    pointAt(sketch, { x: cx, y: cy }, construction),
    pointAt(sketch, { x: cx + radius * Math.cos(startAngle), y: cy + radius * Math.sin(startAngle) }, construction),
    pointAt(sketch, { x: cx + radius * Math.cos(endAngle), y: cy + radius * Math.sin(endAngle) }, construction),
  ];
  const entities = [...sketch.entities];
  for (const p of points) if (!entities.some(e => e.id === p.id)) entities.push(p);
  const arc: CadArcEntity = {
    id: newCadId(),
    type: 'arc',
    centerId: points[0]!.id,
    startId: points[1]!.id,
    endId: points[2]!.id,
    radius,
    startAngle,
    endAngle,
    construction,
  };
  entities.push(arc);
  return { ...sketch, entities };
}
