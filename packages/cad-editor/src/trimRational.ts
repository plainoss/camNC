import {
  CAD_GEOMETRY_TOLERANCE,
  closestCurvePoint,
  constraintEntityIds,
  constraintForCurveContact,
  curveContacts,
  curveEndpointIds,
  entityPointIds,
  evaluateCurvePoint,
  evaluateRationalCurve,
  isClosedSketchCurve,
  isOwnedSplineHandle,
  newCadId,
  originId,
  pointEquivalence,
  rationalCurveData,
  rationalCurveInterval,
  removeEntity,
  tessellateRationalCurve,
  withSplineHandleSegments,
  type CadBezierEntity,
  type CadConstraint,
  type CadNurbsEntity,
  type CadPoint,
  type CadPointEntity,
  type CadSketch,
  type CadSplineEntity,
  type RationalCurveData,
} from '@wbcnc/cad';

const epsilon = CAD_GEOMETRY_TOLERANCE;
const wrapParam = (value: number) => ((value % 1) + 1) % 1;
const distance = (a: CadPoint, b: CadPoint) => Math.hypot(a.x - b.x, a.y - b.y);

interface RationalBoundary {
  point: CadPoint;
  parameter: number;
  pointId?: string;
  contactEntityIds: string[];
}

interface RemainderInterval {
  fromBoundary: RationalBoundary;
  toBoundary: RationalBoundary;
  from: number;
  to: number;
}

function rationalCurveLength(data: RationalCurveData): number | null {
  const samples = Array.from({ length: 65 }, (_, i) => evaluateRationalCurve(data, i / 64));
  if (samples.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return null;
  let sampleLength = 0;
  let minX = samples[0]!.x;
  let maxX = samples[0]!.x;
  let minY = samples[0]!.y;
  let maxY = samples[0]!.y;
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1]!;
    const curr = samples[i]!;
    sampleLength += distance(prev, curr);
    if (curr.x < minX) minX = curr.x;
    if (curr.x > maxX) maxX = curr.x;
    if (curr.y < minY) minY = curr.y;
    if (curr.y > maxY) maxY = curr.y;
  }
  const extent = Math.hypot(maxX - minX, maxY - minY);
  const poly = tessellateRationalCurve(data, Math.max(epsilon, extent * 1e-4));
  let tessLength = 0;
  for (let i = 1; i < poly.length; i++) tessLength += distance(poly[i - 1]!, poly[i]!);
  return Math.max(sampleLength, tessLength);
}

function validRationalCurve(curve: CadNurbsEntity, points: ReadonlyMap<string, CadPointEntity>): boolean {
  const pointIds = entityPointIds(curve);
  if (
    !pointIds.length ||
    pointIds.some(id => {
      const point = points.get(id);
      return !point || !Number.isFinite(point.x) || !Number.isFinite(point.y);
    })
  )
    return false;
  if (curve.type === 'ellipse') return Number.isFinite(curve.radius) && curve.radius > epsilon;
  if (curve.type === 'conic') return Number.isFinite(curve.rho) && curve.rho > 0 && curve.rho < 1;
  if (curve.type === 'bezier') return curve.controlPointIds.length >= 2 && curve.controlPointIds.length <= 16;
  return (
    curve.fitPointIds.length >= (curve.closed ? 3 : 2) &&
    curve.fitPointIds.length === curve.fitParameters.length &&
    curve.fitParameters.every(Number.isFinite) &&
    curve.knots.every(Number.isFinite) &&
    curve.weights.length === curve.controlPointIds.length &&
    curve.weights.every(w => Number.isFinite(w) && w > 0)
  );
}

function deleteWholeRational(sketch: CadSketch, curveId: string): CadSketch {
  const obsoleteHandles = new Set(sketch.entities.filter(e => isOwnedSplineHandle(e) && e.owner.splineId === curveId).map(e => e.id));
  const stripped: CadSketch = obsoleteHandles.size
    ? {
        ...sketch,
        entities: sketch.entities.filter(e => !obsoleteHandles.has(e.id)),
        constraints: sketch.constraints.filter(c => !constraintEntityIds(c).some(id => obsoleteHandles.has(id))),
      }
    : sketch;
  return withSplineHandleSegments(removeEntity(stripped, curveId));
}

/** Trim a clicked rational/NURBS curve interval using exact homogeneous restriction. */
export function trimRationalAt(sketch: CadSketch, curve: CadNurbsEntity, hit: CadPoint): CadSketch | null {
  if (![hit.x, hit.y].every(Number.isFinite)) return null;
  const points = new Map(
    sketch.entities.filter((entity): entity is CadPointEntity => entity.type === 'point').map(point => [point.id, point])
  );
  if (!validRationalCurve(curve, points)) return null;

  let rational: RationalCurveData;
  let curveLength: number | null;
  try {
    rational = rationalCurveData(curve, points);
    curveLength = rationalCurveLength(rational);
  } catch {
    return null;
  }
  if (curveLength === null || !Number.isFinite(curveLength) || curveLength <= epsilon) return null;

  const closed = isClosedSketchCurve(curve);
  const [openStartId, openEndId] = curveEndpointIds(curve);
  const startPt = openStartId ? points.get(openStartId) : undefined;
  const endPt = openEndId ? points.get(openEndId) : undefined;
  if (!closed && (!openStartId || !openEndId || !startPt || !endPt)) return null;

  const paramTol = Math.min(0.49, epsilon / curveLength);
  const equivalent = pointEquivalence(sketch.constraints);
  const boundaries: RationalBoundary[] = [];
  const sameParam = (a: number, b: number) =>
    closed ? Math.min(Math.abs(a - b), 1 - Math.abs(a - b)) <= paramTol : Math.abs(a - b) <= paramTol;

  const add = (point: CadPoint, parameter: number, pointId?: string, contactEntityIds?: string[]) => {
    const normalized = closed ? wrapParam(parameter) : parameter;
    if (!closed) {
      if (normalized <= paramTol || normalized >= 1 - paramTol) return;
      if (distance(point, startPt!) <= epsilon || distance(point, endPt!) <= epsilon) return;
    }
    const previous = boundaries.find(boundary => sameParam(boundary.parameter, normalized));
    if (previous) {
      previous.pointId ??= pointId;
      if (contactEntityIds?.length) {
        previous.contactEntityIds = [...new Set([...previous.contactEntityIds, ...contactEntityIds])];
      }
    } else {
      boundaries.push({
        point,
        parameter: normalized,
        pointId,
        contactEntityIds: contactEntityIds ? [...new Set(contactEntityIds)] : [],
      });
    }
  };

  const attachedPoints = new Set(
    sketch.constraints.flatMap(c => (c.type === 'pointOnCurve' && c.entityId === curve.id ? [c.pointId] : []))
  );
  const ownedPoints = new Set(sketch.entities.flatMap(entityPointIds));
  for (const point of points.values()) {
    const eligible = attachedPoints.has(point.id) || point.standalone || (!ownedPoints.has(point.id) && point.id !== originId(sketch));
    if (!eligible) continue;
    if (!closed && (point.id === openStartId || point.id === openEndId)) continue;
    const proj = closestCurvePoint(curve, points, point);
    if (proj.distance <= epsilon) add(proj.point, proj.parameter, point.id);
  }

  try {
    for (const other of sketch.entities) {
      if (other.id === curve.id || other.type === 'point' || other.construction || isOwnedSplineHandle(other)) continue;
      const contacts = curveContacts(curve, other, points, epsilon);
      if (contacts.overlap) return null;
      for (const contact of contacts.points) {
        const proj = closestCurvePoint(curve, points, contact);
        const endpoint = curveEndpointIds(other)
          .map(pointId => points.get(pointId))
          .find(candidate => candidate && distance(contact, candidate) <= epsilon);
        const equivalentExisting = endpoint
          ? [...points.values()].find(
              candidate =>
                (candidate.standalone || attachedPoints.has(candidate.id)) &&
                equivalent.equivalent(candidate.id, endpoint.id) &&
                distance(contact, candidate) <= epsilon
            )
          : undefined;
        add(contact, proj.parameter, equivalentExisting?.id ?? endpoint?.id, [other.id]);
      }
    }
  } catch {
    // Keep the source intact when a boundary cannot be analyzed safely.
    return null;
  }

  boundaries.sort((a, b) => a.parameter - b.parameter);
  if (closed && boundaries.length < 2) return deleteWholeRational(sketch, curve.id);
  if (!closed && boundaries.length === 0) return deleteWholeRational(sketch, curve.id);

  let hitT = closestCurvePoint(curve, points, hit).parameter;
  if (closed) hitT = wrapParam(hitT);

  const intervals: RemainderInterval[] = [];
  if (closed) {
    const nextIdx = boundaries.findIndex(boundary => boundary.parameter > hitT + paramTol);
    const hi = nextIdx < 0 ? 0 : nextIdx;
    const lo = (hi + boundaries.length - 1) % boundaries.length;
    const from = boundaries[hi]!.parameter;
    const rawTo = boundaries[lo]!.parameter + (lo < hi ? 1 : 0);
    const to = rawTo <= from ? rawTo + 1 : rawTo;
    intervals.push({ fromBoundary: boundaries[hi]!, toBoundary: boundaries[lo]!, from, to });
  } else {
    const allBoundaries: RationalBoundary[] = [
      { point: startPt!, parameter: 0, pointId: openStartId!, contactEntityIds: [] },
      ...boundaries,
      { point: endPt!, parameter: 1, pointId: openEndId!, contactEntityIds: [] },
    ];
    const nextIdx = allBoundaries.findIndex(boundary => boundary.parameter > hitT + paramTol);
    const index = nextIdx < 0 ? allBoundaries.length - 2 : Math.max(0, nextIdx - 1);
    if (index === 0) {
      intervals.push({
        fromBoundary: allBoundaries[1]!,
        toBoundary: allBoundaries.at(-1)!,
        from: allBoundaries[1]!.parameter,
        to: 1,
      });
    } else if (index === allBoundaries.length - 2) {
      intervals.push({
        fromBoundary: allBoundaries[0]!,
        toBoundary: allBoundaries[index]!,
        from: 0,
        to: allBoundaries[index]!.parameter,
      });
    } else {
      intervals.push(
        {
          fromBoundary: allBoundaries[0]!,
          toBoundary: allBoundaries[index]!,
          from: 0,
          to: allBoundaries[index]!.parameter,
        },
        {
          fromBoundary: allBoundaries[index + 1]!,
          toBoundary: allBoundaries.at(-1)!,
          from: allBoundaries[index + 1]!.parameter,
          to: 1,
        }
      );
    }
  }

  const next = structuredClone(sketch);
  const obsoleteHandles = new Set(sketch.entities.filter(e => isOwnedSplineHandle(e) && e.owner.splineId === curve.id).map(e => e.id));
  next.entities = next.entities.filter(entity => entity.id !== curve.id && !obsoleteHandles.has(entity.id));

  const externallyUsed = new Set(next.entities.flatMap(entityPointIds));
  const internalSourcePoles = new Set(
    (curve.type === 'spline' || curve.type === 'bezier' ? curve.controlPointIds : []).filter(
      id =>
        id !== (curve.type === 'spline' && !curve.closed ? curve.startId : '') &&
        id !== (curve.type === 'spline' && !curve.closed ? curve.endId : '') &&
        !(curve.type === 'spline' && curve.fitPointIds.includes(id)) &&
        !externallyUsed.has(id)
    )
  );
  const fullyFixed = entityPointIds(curve).every(id => points.get(id)?.fixed);
  const newPoint = (point: CadPoint, construction: boolean | undefined, fixed?: boolean) => {
    const entity: CadPointEntity = {
      id: newCadId(),
      type: 'point',
      ...point,
      construction,
      standalone: false,
      ...(fixed ? { fixed: true } : {}),
    };
    next.entities.push(entity);
    return entity.id;
  };

  const claimedFitIds = new Set<string>();
  const resolveEndpoint = (boundary: RationalBoundary, avoidId?: string): string => {
    if (boundary.pointId && boundary.pointId !== avoidId) return boundary.pointId;
    if (!boundary.pointId && curve.type === 'spline') {
      const tol = Math.max(1e-8, paramTol);
      const fitIndex = curve.fitParameters.findIndex((t, i) => {
        const fitId = curve.fitPointIds[i]!;
        if (fitId === avoidId || claimedFitIds.has(fitId)) return false;
        const matchParam = closed
          ? Math.min(Math.abs(t - boundary.parameter), 1 - Math.abs(t - boundary.parameter)) < tol
          : Math.abs(t - boundary.parameter) < tol;
        return matchParam && distance(points.get(fitId)!, evaluateCurvePoint(curve, points, boundary.parameter)) <= epsilon;
      });
      if (fitIndex >= 0) {
        const fitId = curve.fitPointIds[fitIndex]!;
        claimedFitIds.add(fitId);
        boundary.pointId = fitId;
        return fitId;
      }
    }
    if (!boundary.pointId) {
      const existing = next.entities.find(
        (entity): entity is CadPointEntity =>
          entity.type === 'point' &&
          entity.id !== avoidId &&
          (!internalSourcePoles.has(entity.id) || !!entity.standalone) &&
          distance(entity, boundary.point) <= epsilon
      );
      if (existing) {
        boundary.pointId = existing.id;
        return existing.id;
      }
    }
    const createdId = newPoint(boundary.point, curve.construction);
    boundary.pointId ??= createdId;
    return createdId;
  };

  const remainders: {
    entity: CadBezierEntity | CadSplineEntity;
    from: number;
    to: number;
    trimmedBoundaries: [RationalBoundary, string][];
  }[] = [];
  for (const [index, interval] of intervals.entries()) {
    const startId = resolveEndpoint(interval.fromBoundary);
    const endId = resolveEndpoint(interval.toBoundary, startId);
    if (startId === endId) return null;

    let data: RationalCurveData;
    let pieceLength: number | null;
    try {
      data = rationalCurveInterval(rational, interval.from, interval.to);
      pieceLength = rationalCurveLength(data);
    } catch {
      return null;
    }
    if (pieceLength === null || !Number.isFinite(pieceLength) || pieceLength <= epsilon) return null;
    if (curve.type !== 'bezier' && data.poles.length > 384) return null;

    const controlPointIds = data.poles.map((pt, i) =>
      i === 0 ? startId : i === data.poles.length - 1 ? endId : newPoint(pt, true, fullyFixed)
    );
    const id = index === 0 ? curve.id : newCadId();

    let piece: CadBezierEntity | CadSplineEntity;
    if (curve.type === 'bezier') {
      if (controlPointIds.length < 2 || controlPointIds.length > 16) return null;
      piece = {
        id,
        type: 'bezier',
        startId,
        endId,
        controlPointIds,
        construction: curve.construction,
      };
    } else {
      const fits: { id: string; t: number }[] = [{ id: startId, t: 0 }];
      if (curve.type === 'spline') {
        const interior: { id: string; t: number }[] = [];
        curve.fitPointIds.forEach((fitId, i) => {
          let t = curve.fitParameters[i]!;
          if (closed && t < interval.from) t += 1;
          if (fitId === startId || fitId === endId) return;
          if (t <= interval.from + 1e-12 || t >= interval.to - 1e-12) return;
          const normT = (t - interval.from) / (interval.to - interval.from);
          if (normT <= 1e-8 || normT >= 1 - 1e-8) return;
          interior.push({ id: fitId, t: normT });
        });
        interior.sort((a, b) => a.t - b.t);
        for (const fit of interior) {
          if (fit.t > fits.at(-1)!.t + 1e-12) fits.push(fit);
        }
      }
      fits.push({ id: endId, t: 1 });
      if (fits.length > 66) return null;
      piece = {
        id,
        type: 'spline',
        startId,
        endId,
        controlPointIds,
        fitPointIds: fits.map(f => f.id),
        fitParameters: fits.map(f => f.t),
        degree: data.degree,
        knots: data.knots,
        weights: data.weights,
        construction: curve.construction,
      };
    }
    next.entities.push(piece);
    const trimmedBoundaries: [RationalBoundary, string][] = [];
    if (interval.fromBoundary.contactEntityIds.length) trimmedBoundaries.push([interval.fromBoundary, startId]);
    if (interval.toBoundary.contactEntityIds.length) trimmedBoundaries.push([interval.toBoundary, endId]);
    remainders.push({ entity: piece, from: interval.from, to: interval.to, trimmedBoundaries });
  }

  for (const remainder of remainders) {
    for (const [boundary, boundaryPointId] of remainder.trimmedBoundaries) {
      for (const contactId of boundary.contactEntityIds) {
        const contactCurve = sketch.entities.find(entity => entity.id === contactId);
        if (!contactCurve || contactCurve.type === 'point') continue;
        if (curveEndpointIds(contactCurve).some(epId => equivalent.equivalent(epId, boundaryPointId))) continue;
        const relation = constraintForCurveContact(boundaryPointId, contactCurve, points, boundary.point);
        if (
          !next.constraints.some(
            constraint =>
              constraint.type === relation.type &&
              'pointId' in constraint &&
              constraint.pointId === boundaryPointId &&
              constraint.entityId === contactId
          )
        ) {
          next.constraints.push({ id: newCadId(), ...relation });
        }
      }
    }
  }

  next.constraints = next.constraints.flatMap((constraint): CadConstraint[] => {
    const refs = constraintEntityIds(constraint);
    if (refs.some(id => obsoleteHandles.has(id))) return [];
    if (!refs.includes(curve.id)) return [constraint];
    if (constraint.type === 'pointOnCurve' && constraint.entityId === curve.id) {
      const endpointMatch = remainders.find(r => r.entity.startId === constraint.pointId || r.entity.endId === constraint.pointId);
      if (endpointMatch) {
        return [
          {
            ...constraint,
            entityId: endpointMatch.entity.id,
            parameter: endpointMatch.entity.startId === constraint.pointId ? 0 : 1,
          },
        ];
      }
      const param = closed ? wrapParam(constraint.parameter) : constraint.parameter;
      const target = remainders.find(r => {
        const u = closed && param < r.from ? param + 1 : param;
        return u >= r.from - 1e-8 && u <= r.to + 1e-8;
      });
      if (!target) return [];
      const u = closed && param < target.from ? param + 1 : param;
      return [
        {
          ...constraint,
          entityId: target.entity.id,
          parameter: Math.max(0, Math.min(1, (u - target.from) / (target.to - target.from))),
        },
      ];
    }
    if (constraint.type === 'tangent' && [constraint.entityAId, constraint.entityBId].includes(curve.id)) {
      const otherId = constraint.entityAId === curve.id ? constraint.entityBId : constraint.entityAId;
      const other = sketch.entities.find(entity => entity.id === otherId);
      const joint = other && equivalent.match(curveEndpointIds(curve), curveEndpointIds(other));
      const piece = joint && remainders.find(r => curveEndpointIds(r.entity).some(pointId => equivalent.equivalent(pointId, joint[0])));
      return piece
        ? [
            {
              ...constraint,
              entityAId: constraint.entityAId === curve.id ? piece.entity.id : constraint.entityAId,
              entityBId: constraint.entityBId === curve.id ? piece.entity.id : constraint.entityBId,
            },
          ]
        : [];
    }
    return [];
  });

  const used = new Set(next.entities.flatMap(entityPointIds));
  const formerlyOwned = new Set(entityPointIds(curve));
  const removed = new Set(
    next.entities
      .filter(
        entity =>
          entity.type === 'point' &&
          formerlyOwned.has(entity.id) &&
          !entity.standalone &&
          entity.id !== originId(sketch) &&
          !used.has(entity.id)
      )
      .map(entity => entity.id)
  );
  next.entities = next.entities.filter(entity => !removed.has(entity.id));
  next.constraints = next.constraints.filter(constraint => !constraintEntityIds(constraint).some(id => removed.has(id)));
  return withSplineHandleSegments(next);
}
