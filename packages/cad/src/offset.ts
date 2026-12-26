import { entityPointIds, newCadId } from './document';
import { curveContacts } from './curveContacts';
import { offsetSupport, projectOffsetSupport } from './offsetGeometry';
import {
  checkSingleRationalOffset,
  createRationalOffsetSupport,
  fitRationalOffsetSpline,
  intersectAnySupports,
  isChainEndpointContactAllowed,
  isClosedOffsetCurve,
  isRationalSource,
  rationalDefaultSampleCount,
  validateRationalSource,
  type AnyOffsetSupport,
} from './offsetRational';
import { tessellateCurve } from './curves';
import { CAD_CHORD_TOLERANCE, CAD_GEOMETRY_TOLERANCE, evaluateCadPart, polygonArea } from './geometry';
import { pointEquivalence } from './pointEquivalence';
import { isOwnedSplineHandle, withSplineHandleSegments } from './splineHandles';
import type {
  CadArcEntity,
  CadBezierEntity,
  CadCircleEntity,
  CadConicEntity,
  CadEntity,
  CadLineEntity,
  CadOffsetMember,
  CadPoint,
  CadPointEntity,
  CadSketch,
  CadSplineEntity,
} from './types';

export interface CadOffsetOptions {
  entityIds: readonly string[];
  /** Positive closed-profile values go inward; a single line uses its source-left normal. */
  value: number;
  /** Explicitly include connected curves. A single selected edge stays single by default. */
  wholeLoop?: boolean;
}

export type CadOffsetResult =
  | { ok: true; sketch: CadSketch; sourceIds: string[]; entityIds: string[]; dimensionId: string }
  | { ok: false; message: string };

type Curve = Exclude<CadEntity, { type: 'point' }>;
type Edge = CadLineEntity | CadArcEntity | CadConicEntity | CadBezierEntity | CadSplineEntity;
type Step = { curve: Edge; forward: boolean };

const tau = 2 * Math.PI;
const tolerance = CAD_GEOMETRY_TOLERANCE;
const distance = (a: CadPoint, b: CadPoint) => Math.hypot(a.x - b.x, a.y - b.y);
const wrap = (angle: number) => ((angle % tau) + tau) % tau;
const angularChange = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
const supported = (entity: CadEntity): entity is Curve => entity.type !== 'point';

function endpoints(curve: Edge): [string, string] {
  return [curve.startId, curve.endId];
}

function selectCurves(sketch: CadSketch, options: CadOffsetOptions): Curve[] | string {
  const selected = new Set(options.entityIds);
  if (!selected.size) return 'Select a curve or every edge of a closed profile to offset.';
  for (const id of selected) {
    const entity = sketch.entities.find(candidate => candidate.id === id);
    if (!entity || !supported(entity)) return 'Offset supports lines, circles, arcs, ellipses, conics, Bézier curves and splines.';
  }
  if (options.wholeLoop) {
    const equivalent = pointEquivalence(sketch.constraints);
    const pending = sketch.entities.filter(
      (entity): entity is Edge => selected.has(entity.id) && supported(entity) && !isClosedOffsetCurve(entity)
    );
    while (pending.length) {
      const curve = pending.pop()!;
      const vertices = endpoints(curve).map(equivalent.canonical);
      for (const entity of sketch.entities) {
        if (
          entity.type === 'point' ||
          isClosedOffsetCurve(entity) ||
          isOwnedSplineHandle(entity) ||
          selected.has(entity.id) ||
          !!entity.construction !== !!curve.construction
        )
          continue;
        if (!endpoints(entity as Edge).some(id => vertices.includes(equivalent.canonical(id)))) continue;
        selected.add(entity.id);
        pending.push(entity as Edge);
      }
    }
  }
  return sketch.entities.filter((entity): entity is Curve => selected.has(entity.id) && supported(entity));
}

function components(curves: Curve[], sketch: CadSketch): Curve[][] {
  const equivalent = pointEquivalence(sketch.constraints);
  const rest = [...curves],
    out: Curve[][] = [];
  while (rest.length) {
    const first = rest.shift()!;
    const group = [first];
    if (!isClosedOffsetCurve(first)) {
      const vertices = new Set(endpoints(first as Edge).map(equivalent.canonical));
      for (let i = 0; i < group.length; i++) {
        for (let j = rest.length - 1; j >= 0; j--) {
          const curve = rest[j]!;
          if (isClosedOffsetCurve(curve) || !endpoints(curve as Edge).some(id => vertices.has(equivalent.canonical(id)))) continue;
          group.push(curve);
          endpoints(curve as Edge).forEach(id => vertices.add(equivalent.canonical(id)));
          rest.splice(j, 1);
        }
      }
    }
    out.push(group);
  }
  return out;
}

function orderLoop(curves: Edge[], sketch: CadSketch): Step[] | null {
  const equivalent = pointEquivalence(sketch.constraints);
  const degree = new Map<string, number>();
  for (const curve of curves)
    for (const id of endpoints(curve)) degree.set(equivalent.canonical(id), (degree.get(equivalent.canonical(id)) ?? 0) + 1);
  if ([...degree.values()].some(count => count !== 2)) return null;
  const first = curves[0]!;
  const out: Step[] = [{ curve: first, forward: true }];
  const remaining = curves.slice(1);
  let cursor = equivalent.canonical(first.endId);
  while (remaining.length) {
    const index = remaining.findIndex(curve => endpoints(curve).some(id => equivalent.canonical(id) === cursor));
    if (index < 0) return null;
    const curve = remaining.splice(index, 1)[0]!;
    const forward = equivalent.canonical(curve.startId) === cursor;
    out.push({ curve, forward });
    cursor = equivalent.canonical(forward ? curve.endId : curve.startId);
  }
  return cursor === equivalent.canonical(first.startId) ? out : null;
}

function orderChain(curves: Edge[], sketch: CadSketch): Step[] | null {
  const equivalent = pointEquivalence(sketch.constraints);
  const degree = new Map<string, number>();
  for (const curve of curves)
    for (const id of endpoints(curve)) degree.set(equivalent.canonical(id), (degree.get(equivalent.canonical(id)) ?? 0) + 1);
  let openEndCount = 0;
  for (const count of degree.values()) {
    if (count > 2 || (count !== 1 && count !== 2)) return null;
    if (count === 1) openEndCount++;
  }
  if (openEndCount !== 2) return null;
  const first = curves[0]!,
    s0 = equivalent.canonical(first.startId),
    e0 = equivalent.canonical(first.endId);
  let startCursor: string;
  if (degree.get(s0) === 1) {
    startCursor = s0;
  } else if (degree.get(e0) === 1) {
    startCursor = e0;
  } else {
    let back = s0;
    const visited = new Set<string>([first.id]);
    while (degree.get(back) === 2) {
      const prev = curves.find(curve => !visited.has(curve.id) && endpoints(curve).some(id => equivalent.canonical(id) === back));
      if (!prev) return null;
      visited.add(prev.id);
      back = equivalent.canonical(equivalent.canonical(prev.startId) === back ? prev.endId : prev.startId);
    }
    if (degree.get(back) !== 1) return null;
    startCursor = back;
  }
  const out: Step[] = [];
  const remaining = [...curves];
  let cursor = startCursor;
  while (remaining.length) {
    const index = remaining.findIndex(curve => endpoints(curve).some(id => equivalent.canonical(id) === cursor));
    if (index < 0) return null;
    const curve = remaining.splice(index, 1)[0]!;
    const forward = equivalent.canonical(curve.startId) === cursor;
    out.push({ curve, forward });
    cursor = equivalent.canonical(forward ? curve.endId : curve.startId);
  }
  return degree.get(cursor) === 1 ? out : null;
}

function profile(curves: Curve[], points: CadPointEntity[], sketch: CadSketch) {
  return evaluateCadPart({
    id: 'offset-validation',
    name: 'Offset validation',
    thickness: 1,
    sketch: {
      id: sketch.id,
      entities: [...points, ...curves.map(curve => ({ ...curve, construction: false }))],
      constraints: sketch.constraints.filter(constraint => constraint.type === 'coincident'),
    },
  }).part;
}

/** Create a detached linked offset. No source entity, source constraint, document revision or history is mutated. */
export function offsetSketch(sketch: CadSketch, options: CadOffsetOptions): CadOffsetResult {
  if (!Number.isFinite(options.value) || Math.abs(options.value) <= tolerance)
    return { ok: false, message: 'Enter a finite nonzero offset distance.' };
  const selected = selectCurves(sketch, options);
  if (typeof selected === 'string') return { ok: false, message: selected };
  if (selected.some(isOwnedSplineHandle))
    return { ok: false, message: 'Spline tangent handles belong to their curve and cannot be offset separately.' };
  const equivalent = pointEquivalence(sketch.constraints);
  const points = new Map(
    sketch.entities.filter((entity): entity is CadPointEntity => entity.type === 'point').map(point => [point.id, point])
  );
  for (const curve of selected) {
    if (isRationalSource(curve)) {
      const issue = validateRationalSource(curve, points);
      if (issue) return { ok: false, message: issue };
      continue;
    }
    const references =
      curve.type === 'circle'
        ? [curve.centerId]
        : curve.type === 'arc'
          ? [curve.centerId, curve.startId, curve.endId]
          : [curve.startId, curve.endId];
    if (
      references.some(id => {
        const p = points.get(id);
        return !p || !Number.isFinite(p.x) || !Number.isFinite(p.y);
      }) ||
      (curve.type !== 'line' && (!Number.isFinite(curve.radius) || curve.radius <= tolerance)) ||
      (curve.type === 'arc' && (!Number.isFinite(curve.startAngle) || !Number.isFinite(curve.endAngle)))
    )
      return { ok: false, message: 'Repair the missing or invalid source geometry before offsetting it.' };
  }
  const addedPoints: CadPointEntity[] = [],
    addedCurves: Curve[] = [],
    members: CadOffsetMember[] = [];
  const point = (position: CadPoint, construction?: boolean): CadPointEntity => {
    const result: CadPointEntity = { x: position.x, y: position.y, id: newCadId(), type: 'point', ...(construction && { construction }) };
    addedPoints.push(result);
    return result;
  };
  const fail = (message: string): CadOffsetResult => ({ ok: false, message });

  for (const group of components(selected, sketch)) {
    if (group.length === 1 && isClosedOffsetCurve(group[0]!)) {
      const source = group[0]!;
      if (source.type === 'circle') {
        const originalCenter = points.get(source.centerId);
        const radius = source.radius - options.value;
        if (!originalCenter || !Number.isFinite(radius) || radius <= tolerance)
          return fail('This offset would collapse a circular radius. Choose a smaller value.');
        const center = point(originalCenter, source.construction);
        const target: CadCircleEntity = { ...source, id: newCadId(), centerId: center.id, radius };
        addedCurves.push(target);
        members.push({ kind: 'circle', sourceId: source.id, targetId: target.id, side: -1 });
        continue;
      }
      if (source.type !== 'ellipse' && source.type !== 'spline')
        return fail('Repair the missing or invalid source geometry before offsetting it.');
      let side: 1 | -1 = 1;
      if (source.type === 'spline') {
        const sourcePoly = tessellateCurve(source, points, CAD_CHORD_TOLERANCE).slice(0, -1);
        const area = polygonArea(sourcePoly);
        if (sourcePoly.length < 3 || !Number.isFinite(area) || Math.abs(area) <= tolerance)
          return fail('Repair the missing or invalid source geometry before offsetting it.');
        side = area > 0 ? 1 : -1;
      }
      const support = createRationalOffsetSupport(source, points, side, options.value);
      if (typeof support === 'string') return fail(support);
      const fitted = fitRationalOffsetSpline(support, 0, 1, rationalDefaultSampleCount(source), true);
      if (!fitted.ok) return fail(fitted.message);
      const fitPointIds = fitted.samples.map(p => point(p, !source.faceEdge && source.construction).id);
      const controlPointIds = fitted.fit.poles.map(p => point(p, true).id);
      const target: CadSplineEntity = {
        id: newCadId(),
        type: 'spline',
        startId: fitPointIds[0]!,
        endId: fitPointIds[0]!,
        controlPointIds,
        fitPointIds,
        fitParameters: fitted.fit.parameters,
        degree: fitted.fit.degree,
        knots: fitted.fit.knots,
        weights: fitted.fit.weights,
        closed: true,
        ...(!source.faceEdge && source.construction && { construction: true }),
      };
      const allPoints = new Map<string, CadPoint>(points);
      for (const p of addedPoints) allPoints.set(p.id, p);
      const issue = checkSingleRationalOffset(source, target, allPoints, options.value, true);
      if (issue) return fail(issue);
      addedCurves.push(target);
      members.push({ kind: source.type, sourceId: source.id, targetId: target.id, side });
      continue;
    }

    const edges = group as Edge[];
    const loop = edges.length > 1 ? orderLoop(edges, sketch) : null;
    const chain = edges.length > 1 && !loop ? orderChain(edges, sketch) : null;
    if (edges.length > 1 && !loop && !chain)
      return fail('Select one finite edge, an unbranched chain, or every edge of a closed, unbranched profile.');
    const steps = loop ?? chain ?? [{ curve: edges[0]!, forward: true }];
    const sourcePoints: CadPoint[] = [];
    if (loop) {
      for (const step of steps) {
        const samples = tessellateCurve(step.curve, points, CAD_CHORD_TOLERANCE);
        if (!step.forward) samples.reverse();
        sourcePoints.push(...(sourcePoints.length ? samples.slice(1) : samples));
      }
    }
    const area = loop ? polygonArea(sourcePoints) : 0;
    if (loop && (!Number.isFinite(area) || Math.abs(area) <= tolerance || !profile(edges, [...points.values()], sketch)))
      return fail('Repair the closed source profile before offsetting it.');
    const supports: AnyOffsetSupport[] = [];
    const inward = loop ? (area > 0 ? 1 : -1) : 1;
    for (const step of steps) {
      const direction = step.forward ? 1 : -1;
      const side = (step.curve.type === 'arc' ? -inward * direction : inward * direction) as 1 | -1;
      const built = isRationalSource(step.curve)
        ? createRationalOffsetSupport(step.curve, points, side, options.value)
        : offsetSupport(step.curve, points, side, options.value);
      if (typeof built === 'string') return fail(built);
      supports.push(built);
    }

    const stepRanges = steps.map(() => ({ uStart: 0, uEnd: 1 }));
    const vertices: CadPointEntity[] = [];
    const construction = edges.every(edge => !!edge.construction && !edge.faceEdge);
    const addJoin = (prevIndex: number, nextIndex: number, original: CadPoint | undefined) => {
      if (!original) return fail('Repair the missing source endpoints before offsetting.');
      const prevStep = steps[prevIndex]!,
        nextStep = steps[nextIndex]!;
      const prevSup = supports[prevIndex]!,
        nextSup = supports[nextIndex]!;
      const candidates = intersectAnySupports(prevSup, prevStep.forward, nextSup, nextStep.forward, original)
        .filter(candidate => Number.isFinite(candidate.point.x) && Number.isFinite(candidate.point.y))
        .sort((a, b) => distance(a.point, original) - distance(b.point, original));
      if (!candidates.length) return fail('This offset would disconnect or collapse a corner. Choose a smaller value.');
      if (
        candidates[1] &&
        distance(candidates[0]!.point, candidates[1].point) > tolerance &&
        Math.abs(distance(candidates[0]!.point, original) - distance(candidates[1].point, original)) <= tolerance
      )
        return fail('This offset corner is ambiguous. Choose a smaller value.');
      const chosen = candidates[0]!;
      vertices.push(point(chosen.point, construction));
      if (prevSup.kind === 'rational') {
        if (prevStep.forward) stepRanges[prevIndex]!.uEnd = chosen.uPrev;
        else stepRanges[prevIndex]!.uStart = chosen.uPrev;
      }
      if (nextSup.kind === 'rational') {
        if (nextStep.forward) stepRanges[nextIndex]!.uStart = chosen.uNext;
        else stepRanges[nextIndex]!.uEnd = chosen.uNext;
      }
      return null;
    };
    const openEndpoint = (support: AnyOffsetSupport, atEnd: boolean, original: CadPoint) =>
      support.kind === 'rational' ? support.evaluate(atEnd ? 1 : 0) : projectOffsetSupport(support, original);

    if (loop) {
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i]!,
          original = points.get(step.forward ? step.curve.startId : step.curve.endId);
        const error = addJoin((i + steps.length - 1) % steps.length, i, original);
        if (error) return error;
      }
    } else if (chain) {
      const first = steps[0]!,
        last = steps.at(-1)!;
      const originalStart = points.get(first.forward ? first.curve.startId : first.curve.endId);
      if (!originalStart) return fail('Repair the missing source endpoints before offsetting.');
      vertices.push(point(openEndpoint(supports[0]!, !first.forward, originalStart), construction));
      for (let i = 1; i < steps.length; i++) {
        const step = steps[i]!,
          original = points.get(step.forward ? step.curve.startId : step.curve.endId);
        const error = addJoin(i - 1, i, original);
        if (error) return error;
      }
      const originalEnd = points.get(last.forward ? last.curve.endId : last.curve.startId);
      if (!originalEnd) return fail('Repair the missing source endpoints before offsetting.');
      vertices.push(point(openEndpoint(supports.at(-1)!, last.forward, originalEnd), construction));
    } else {
      const source = edges[0]!;
      const start = points.get(source.startId),
        end = points.get(source.endId);
      if (!start || !end || ((source.type === 'line' || source.type === 'arc') && distance(start, end) <= tolerance))
        return fail('Use a circle for a complete circular offset, or repair the source endpoints.');
      const edgeConstruction = !!source.construction && !source.faceEdge;
      vertices.push(
        point(openEndpoint(supports[0]!, false, start), edgeConstruction),
        point(openEndpoint(supports[0]!, true, end), edgeConstruction)
      );
    }

    const targets: Edge[] = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!,
        s = supports[i]!;
      const from = vertices[i]!,
        to = vertices[loop ? (i + 1) % vertices.length : i + 1]!;
      const start = step.forward ? from : to,
        end = step.forward ? to : from;
      if (s.kind !== 'rational' && distance(start, end) <= tolerance)
        return fail('This offset would consume an entire edge. Choose a smaller value.');
      let target: Edge;
      if (s.kind === 'line') {
        const originalA = points.get(s.curve.startId)!,
          originalB = points.get(s.curve.endId)!;
        if (
          (end.x - start.x) * (originalB.x - originalA.x) + (end.y - start.y) * (originalB.y - originalA.y) <=
          tolerance * distance(originalA, originalB)
        )
          return fail('This offset would reverse or consume an edge. Choose a smaller value.');
        target = { ...s.curve, id: newCadId(), startId: start.id, endId: end.id };
      } else if (s.kind === 'arc') {
        const center = point(s.center, s.curve.construction);
        const startAngle = s.curve.startAngle + angularChange(Math.atan2(start.y - center.y, start.x - center.x), s.curve.startAngle);
        const endChange = angularChange(Math.atan2(end.y - center.y, end.x - center.x), s.curve.endAngle);
        const sweep = (wrap(s.curve.endAngle - s.curve.startAngle) || tau) + endChange - (startAngle - s.curve.startAngle);
        if (sweep <= 1e-10 || sweep >= tau - 1e-10) return fail('This offset would collapse or reverse an arc. Choose a smaller value.');
        target = {
          ...s.curve,
          id: newCadId(),
          centerId: center.id,
          startId: start.id,
          endId: end.id,
          radius: s.radius,
          startAngle,
          endAngle: startAngle + sweep,
        };
      } else {
        const range = stepRanges[i]!;
        const fitted = fitRationalOffsetSpline(
          s,
          range.uStart,
          range.uEnd,
          rationalDefaultSampleCount(step.curve as CadConicEntity | CadBezierEntity | CadSplineEntity),
          false,
          start,
          end
        );
        if (!fitted.ok) return fail(fitted.message);
        const edgeConstruction = !!step.curve.construction && !step.curve.faceEdge;
        const fitPointIds = fitted.samples.map((p, idx) =>
          idx === 0 ? start.id : idx === fitted.samples.length - 1 ? end.id : point(p, edgeConstruction).id
        );
        const controlPointIds = fitted.fit.poles.map((p, idx) =>
          idx === 0 ? start.id : idx === fitted.fit.poles.length - 1 ? end.id : point(p, true).id
        );
        target = {
          id: newCadId(),
          type: 'spline',
          startId: start.id,
          endId: end.id,
          controlPointIds,
          fitPointIds,
          fitParameters: fitted.fit.parameters,
          degree: fitted.fit.degree,
          knots: fitted.fit.knots,
          weights: fitted.fit.weights,
          closed: false,
          ...(edgeConstruction && { construction: true }),
        };
      }
      targets.push(target);
      const openEnd = chain
        ? i === 0
          ? step.forward
            ? 'start'
            : 'end'
          : i === steps.length - 1
            ? step.forward
              ? 'end'
              : 'start'
            : undefined
        : undefined;
      members.push({
        kind: step.curve.type,
        sourceId: step.curve.id,
        targetId: target.id,
        side: s.side,
        endpoints: !loop && !chain,
        ...(openEnd && { openEnd }),
      });
    }
    const allPointsMap = new Map<string, CadPoint>(points);
    for (const p of addedPoints) allPointsMap.set(p.id, p);
    if (loop) {
      const allPoints = [...points.values(), ...addedPoints];
      const targetProfile = profile(targets, allPoints, sketch);
      const sourceProfile = profile(edges, [...points.values()], sketch)!;
      if (!targetProfile || !profile([...edges, ...targets], allPoints, sketch))
        return fail('This offset would cross, touch, or collapse its source profile. Choose a smaller value.');
      const sourceArea = Math.abs(polygonArea(sourceProfile.outline)),
        targetArea = Math.abs(polygonArea(targetProfile.outline));
      if (options.value > 0 ? targetArea >= sourceArea - tolerance : targetArea <= sourceArea + tolerance)
        return fail('This offset would reverse the profile. Choose a smaller value.');
    } else if (chain) {
      for (let i = 0; i < targets.length; i++) {
        for (let j = i + 1; j < targets.length; j++) {
          const contacts = curveContacts(targets[i]!, targets[j]!, allPointsMap, tolerance);
          if (j === i + 1) {
            const join = vertices[i + 1]!;
            if (
              contacts.overlap ||
              contacts.points.some(
                p => !isChainEndpointContactAllowed(targets[i]!, targets[j]!, p, join, allPointsMap, equivalent, tolerance)
              )
            )
              return fail('This offset would cross or overlap itself. Choose a smaller value.');
          } else if (contacts.overlap || contacts.points.length > 0) {
            return fail('This offset would cross or overlap itself. Choose a smaller value.');
          }
        }
        for (const source of edges) {
          const contacts = curveContacts(targets[i]!, source, allPointsMap, tolerance);
          if (contacts.overlap || contacts.points.length > 0)
            return fail('This offset would cross or touch its source chain. Choose a smaller value.');
        }
      }
    } else if (isRationalSource(edges[0]!)) {
      const issue = checkSingleRationalOffset(edges[0]!, targets[0] as CadSplineEntity, allPointsMap, options.value, false);
      if (issue) return fail(issue);
    }
    addedCurves.push(...targets);
  }

  // An offset of a face's edge is geometry of the drawing's own, as the face's edges themselves aren't.
  const fromFace = new Set(
    members.filter(member => sketch.entities.some(e => e.id === member.sourceId && e.faceEdge)).map(m => m.targetId)
  );
  const faceOffsets = new Set([
    ...fromFace,
    ...addedCurves
      .filter(curve => fromFace.has(curve.id))
      .flatMap(curve => (curve.type === 'spline' ? curve.fitPointIds : entityPointIds(curve))),
  ]);
  const own = <E extends CadEntity>(entity: E): E => {
    if (!faceOffsets.has(entity.id)) return entity;
    const result = { ...entity };
    delete result.faceEdge;
    delete result.taken;
    delete result.construction;
    return result;
  };
  const dimensionId = newCadId();
  const nextSketch = withSplineHandleSegments({
    ...sketch,
    entities: [...sketch.entities, ...addedPoints.map(own), ...addedCurves.map(own)],
    constraints: [...sketch.constraints, { id: dimensionId, type: 'offset', label: 'Offset', value: options.value, members }],
  });
  return {
    ok: true,
    sketch: nextSketch,
    sourceIds: selected.map(curve => curve.id),
    entityIds: addedCurves.map(curve => curve.id),
    dimensionId,
  };
}
