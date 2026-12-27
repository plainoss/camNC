import { constraintEntityIds, entityPointIds, newCadId, originId } from './document';
import { constraintForCurveContact, curveContacts } from './curveContacts';
import { closestCurvePoint, curveEndpointIds, evaluateCurvePoint } from './curves';
import { pointEquivalence } from './pointEquivalence';
import { rationalCurveInterval } from './split';
import { isOwnedSplineHandle, withSplineHandleSegments } from './splineHandles';
import {
  computeBoundaryExtensionLimit,
  conicSubinterval,
  createUnclampedModel,
  distance,
  epsilon,
  findClosestUnclampedParameter,
  finite,
  goldenMin,
  reparameterizeHomogeneous,
  sketchExtent,
  weightEpsilon,
  xy,
  type ExtendContact,
  type Homogeneous,
  type RationalOpenCurve,
  type UnclampedRationalModel,
} from './extendRationalMath';
import type { CadConstraint, CadEntity, CadPoint, CadPointEntity, CadSketch } from './types';
import type { CadExtendOptions, CadExtendResult } from './extend';

export type { ExtendContact, RationalOpenCurve };

type BuildResultFn = (
  before: CadSketch,
  next: CadSketch,
  options: CadExtendOptions,
  kind: 'extend' | 'delete' | 'circle',
  extra?: { point?: CadPoint; pointId?: string; boundaryId?: string }
) => CadExtendResult;

const splineMaxPoles = 384;
const splineMaxFitPoints = 66;

function deleteRationalCurve(
  sketch: CadSketch,
  source: RationalOpenCurve,
  options: CadExtendOptions,
  target: CadPoint,
  buildResult: BuildResultFn
): CadExtendResult {
  const next = structuredClone(sketch);
  const obsoleteHandles = new Set(sketch.entities.filter(e => isOwnedSplineHandle(e) && e.owner.splineId === source.id).map(e => e.id));
  next.entities = next.entities.filter(e => e.id !== source.id && !obsoleteHandles.has(e.id));
  const equivalent = pointEquivalence(sketch.constraints);
  const used = equivalent.expand(next.entities.flatMap(entityPointIds));
  const formerlyOwned = new Set(entityPointIds(source));
  const removed = new Set(
    next.entities
      .filter(
        e => e.type === 'point' && formerlyOwned.has(e.id) && !e.standalone && !e.fixed && e.id !== originId(sketch) && !used.has(e.id)
      )
      .map(e => e.id)
  );
  next.entities = next.entities.filter(e => !removed.has(e.id));
  next.constraints = next.constraints.filter(
    c => !constraintEntityIds(c).some(id => id === source.id || obsoleteHandles.has(id) || removed.has(id))
  );
  return buildResult(sketch, withSplineHandleSegments(next), options, 'delete', { point: target });
}

function applyRationalUpdate(
  sketch: CadSketch,
  source: RationalOpenCurve,
  model: UnclampedRationalModel,
  options: CadExtendOptions,
  uFinal: number,
  target: CadPoint,
  contact: ExtendContact | undefined,
  buildResult: BuildResultFn
): CadExtendResult {
  const points = new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(pt => [pt.id, pt]));
  const oldMovingId = options.end === 'start' ? source.startId : source.endId;
  const fixedEndId = options.end === 'start' ? source.endId : source.startId;
  const equivalent = pointEquivalence(sketch.constraints);
  const from = options.end === 'end' ? 0 : uFinal;
  const to = options.end === 'end' ? uFinal : 1;
  if (to - from <= 1e-9) return { ok: false, message: 'Choose a different endpoint position.' };

  const next = structuredClone(sketch);
  const obsoleteHandles = new Set(sketch.entities.filter(e => isOwnedSplineHandle(e) && e.owner.splineId === source.id).map(e => e.id));
  if (obsoleteHandles.size) next.entities = next.entities.filter(e => !obsoleteHandles.has(e.id));

  let pointId: string;
  let attachCoincidentTo: string | undefined;
  const candidate = contact?.pointId ? points.get(contact.pointId) : undefined;
  if (candidate && !equivalent.equivalent(candidate.id, fixedEndId)) {
    pointId = candidate.id;
  } else {
    pointId = newCadId();
    next.entities.push({ id: pointId, type: 'point', x: target.x, y: target.y, standalone: false, construction: source.construction });
    if (candidate) attachCoincidentTo = candidate.id;
  }
  const newStartId = options.end === 'start' ? pointId : source.startId;
  const newEndId = options.end === 'end' ? pointId : source.endId;
  const newPoint = (pt: CadPoint) => {
    const id = newCadId();
    next.entities.push({ id, type: 'point', x: pt.x, y: pt.y, standalone: false, construction: true });
    return id;
  };

  let conicSub: ReturnType<typeof conicSubinterval> = null;
  let replacement: RationalOpenCurve;
  if (source.type === 'conic') {
    const sub = conicSubinterval(model.conicPoles!, from, to);
    if (!sub) {
      return {
        ok: false,
        message:
          source.rho < 0.5
            ? 'A single conic cannot extend to or past 180°.'
            : 'This conic extension approaches or crosses a hyperbola asymptote.',
      };
    }
    conicSub = sub;
    const newCtrlPt = xy(sub.q1);
    if (!finite(newCtrlPt)) return { ok: false, message: 'This conic extension produces non-finite geometry.' };
    const oldCtrl = points.get(source.controlId)!;
    const ctrlUsedElsewhere =
      sketch.entities.some(e => e.id !== source.id && entityPointIds(e).includes(source.controlId)) ||
      sketch.constraints.some(c => constraintEntityIds(c).includes(source.controlId)) ||
      equivalent.expand([source.controlId]).size > 1;
    let controlId = source.controlId;
    if (oldCtrl.fixed || oldCtrl.standalone || oldCtrl.id === originId(sketch) || ctrlUsedElsewhere) {
      controlId = newPoint(newCtrlPt);
    } else {
      next.entities = next.entities.map(e =>
        e.id === source.controlId && e.type === 'point' ? { ...e, x: newCtrlPt.x, y: newCtrlPt.y } : e
      );
    }
    replacement = { ...source, startId: newStartId, endId: newEndId, controlId, rho: sub.rho };
  } else if (source.type === 'bezier') {
    if (model.bezierPoles!.length > 16) return { ok: false, message: 'Bézier degree cannot exceed 15.' };
    const pts = reparameterizeHomogeneous(model.bezierPoles!, from, to).map(c => ({ x: c[0], y: c[1] }));
    if (pts.some(p => !finite(p))) return { ok: false, message: 'This Bézier extension produces non-finite geometry.' };
    const ids = pts.map((pt, i) => (i === 0 ? newStartId : i === pts.length - 1 ? newEndId : newPoint(pt)));
    replacement = { ...source, startId: newStartId, endId: newEndId, controlPointIds: ids };
  } else {
    const clamped = model.clampedSpline!;
    const d = clamped.degree;
    let poles: CadPoint[];
    let weights: number[];
    let knots: number[];
    if (from >= 0 && to <= 1) {
      const data = rationalCurveInterval(clamped, from, to);
      poles = data.poles;
      weights = data.weights;
      knots = data.knots;
    } else {
      const extendEnd = to > 1;
      const span = extendEnd ? model.splineLastSpan! : model.splineFirstSpan!;
      const extControls = extendEnd
        ? reparameterizeHomogeneous(span.controls, 1, (to - span.start) / (1 - span.start))
        : reparameterizeHomogeneous(span.controls, from / span.end, 0);
      if (extControls.some(h => !h.every(Number.isFinite) || h[2] <= weightEpsilon)) {
        return { ok: false, message: 'This spline extension exceeds positive-weight bounds.' };
      }
      const scale = (extendEnd ? clamped.weights.at(-1)! : clamped.weights[0]!) / (extendEnd ? extControls[0]![2] : extControls.at(-1)![2]);
      const added = (extendEnd ? extControls.slice(1) : extControls.slice(0, -1)).map(
        (h): Homogeneous => [h[0] * scale, h[1] * scale, h[2] * scale]
      );
      poles = extendEnd ? [...clamped.poles, ...added.map(xy)] : [...added.map(xy), ...clamped.poles];
      weights = extendEnd ? [...clamped.weights, ...added.map(h => h[2])] : [...added.map(h => h[2]), ...clamped.weights];
      knots = extendEnd
        ? [...clamped.knots.slice(0, -1), ...Array(d + 1).fill(to)].map(k => k / to)
        : [...Array(d + 1).fill(from), ...clamped.knots.slice(1)].map(k => (k - from) / (1 - from));
    }
    if (poles.length > splineMaxPoles) return { ok: false, message: `This spline extension exceeds the ${splineMaxPoles}-pole limit.` };
    if (poles.some(p => !finite(p)) || weights.some(w => !Number.isFinite(w) || w <= weightEpsilon)) {
      return { ok: false, message: 'This spline extension produces non-finite or non-positive weights.' };
    }
    const controlPointIds = poles.map((pt, i) => (i === 0 ? newStartId : i === poles.length - 1 ? newEndId : newPoint(pt)));
    const fits: { id: string; t: number }[] = [{ id: newStartId, t: 0 }];
    const interior = source.fitPointIds
      .slice(1, -1)
      .map((fitId, idx) => ({ id: fitId, oldT: source.fitParameters[idx + 1]! }))
      .filter(({ id, oldT }) => id !== newStartId && id !== newEndId && oldT > from + 1e-12 && oldT < to - 1e-12)
      .map(({ id, oldT }) => ({ id, t: (oldT - from) / (to - from) }))
      .filter(fit => fit.t > 1e-8 && fit.t < 1 - 1e-8)
      .sort((a, b) => a.t - b.t);
    for (const fit of interior) if (fit.t > fits.at(-1)!.t + 1e-12) fits.push(fit);
    fits.push({ id: newEndId, t: 1 });
    if (fits.length > splineMaxFitPoints) return { ok: false, message: `This spline exceeds the ${splineMaxFitPoints}-fit-point limit.` };
    replacement = {
      ...source,
      startId: newStartId,
      endId: newEndId,
      controlPointIds,
      fitPointIds: fits.map(f => f.id),
      fitParameters: fits.map(f => f.t),
      degree: d,
      knots,
      weights,
    };
  }

  next.entities = next.entities.map(entity => (entity.id === source.id ? replacement : entity));
  if (attachCoincidentTo) next.constraints.push({ id: newCadId(), type: 'coincident', pointAId: pointId, pointBId: attachCoincidentTo });

  const remapParam = (t: number): number => {
    const s = (t - from) / (to - from);
    if (s <= 0) return 0;
    if (s >= 1) return 1;
    if (!conicSub) return s;
    const sw0 = Math.sqrt(conicSub.q0[2]);
    const sw2 = Math.sqrt(conicSub.q2[2]);
    return (s * sw2) / ((1 - s) * sw0 + s * sw2);
  };

  next.constraints = next.constraints.flatMap((constraint): CadConstraint[] => {
    const refs = constraintEntityIds(constraint);
    if (refs.some(id => obsoleteHandles.has(id))) return [];
    if ('sourceEntityId' in constraint && constraint.sourceEntityId === source.id) return [];
    if (constraint.type === 'offset' && refs.includes(source.id)) return [];
    if (constraint.type === 'pointOnCurve' && constraint.entityId === source.id) {
      if (equivalent.equivalent(constraint.pointId, newStartId) || equivalent.equivalent(constraint.pointId, newEndId)) return [];
      const mapped = (constraint.parameter - from) / (to - from);
      if (mapped < -1e-8 || mapped > 1 + 1e-8) return [];
      return [{ ...constraint, parameter: Math.max(0, Math.min(1, remapParam(constraint.parameter))) }];
    }
    if (
      (constraint.type === 'tangent' || constraint.type === 'normal') &&
      [constraint.entityAId, constraint.entityBId].includes(source.id)
    ) {
      const other = sketch.entities.find(
        entity => entity.id === (constraint.entityAId === source.id ? constraint.entityBId : constraint.entityAId)
      );
      if (constraint.type === 'normal' && constraint.pointId) {
        const poc = sketch.constraints.find(
          rel => rel.type === 'pointOnCurve' && rel.entityId === source.id && equivalent.equivalent(rel.pointId, constraint.pointId!)
        );
        if (poc && poc.type === 'pointOnCurve') {
          const mapped = (poc.parameter - from) / (to - from);
          if (mapped < -1e-8 || mapped > 1 + 1e-8) return [];
        } else if (equivalent.equivalent(constraint.pointId, fixedEndId)) {
          // Untouched endpoint stays pinned to replacement and preserves its joint with `other`.
        } else if (replacement.type === 'spline' && replacement.fitPointIds.some(id => equivalent.equivalent(id, constraint.pointId!))) {
          // Surviving spline fit point remains attached to `replacement`.
        } else if (other && !equivalent.match(curveEndpointIds(replacement), curveEndpointIds(other))) {
          return [];
        }
      } else if (other && !equivalent.match(curveEndpointIds(replacement), curveEndpointIds(other))) {
        return [];
      }
    }
    return [constraint];
  });

  const formerlyOwned = new Set(entityPointIds(source));
  const used = equivalent.expand(next.entities.flatMap(entityPointIds));
  const removed = new Set(
    next.entities
      .filter(
        e => e.type === 'point' && formerlyOwned.has(e.id) && !used.has(e.id) && !e.standalone && !e.fixed && e.id !== originId(sketch)
      )
      .map(e => e.id)
  );
  next.entities = next.entities.filter(e => !removed.has(e.id));
  next.constraints = next.constraints.filter(c => !constraintEntityIds(c).some(id => removed.has(id)));

  const nextPoints = new Map(next.entities.filter((e): e is CadPointEntity => e.type === 'point').map(pt => [pt.id, pt]));
  if (contact) {
    for (const boundaryId of contact.boundaryIds) {
      const boundary = sketch.entities.find(e => e.id === boundaryId);
      if (!boundary || boundary.type === 'point' || curveEndpointIds(boundary).includes(pointId)) continue;
      const relation = constraintForCurveContact(pointId, boundary, nextPoints, target);
      if (!next.constraints.some(c => c.type === relation.type && 'pointId' in c && c.pointId === pointId && c.entityId === boundaryId)) {
        next.constraints.push({ id: newCadId(), ...relation });
      }
    }
  }

  const oldParam = remapParam(options.end === 'end' ? 1 : 0);
  if (
    oldParam > 1e-8 &&
    oldParam < 1 - 1e-8 &&
    !removed.has(oldMovingId) &&
    next.entities.some(e => e.id === oldMovingId) &&
    !curveEndpointIds(replacement).some(id => equivalent.equivalent(id, oldMovingId)) &&
    !next.constraints.some(c => c.type === 'pointOnCurve' && c.pointId === oldMovingId && c.entityId === source.id)
  ) {
    next.constraints.push({ id: newCadId(), type: 'pointOnCurve', pointId: oldMovingId, entityId: source.id, parameter: oldParam });
  }

  return buildResult(sketch, withSplineHandleSegments(next), options, 'extend', {
    point: target,
    pointId,
    ...(contact && { boundaryId: contact.boundaryIds.includes(options.boundaryId ?? '') ? options.boundaryId : contact.boundaryIds[0] }),
  });
}

/** Extend or shorten an open conic, Bezier, or open spline along its exact unclamped continuation. */
export function extendRationalCurve(
  sketch: CadSketch,
  source: RationalOpenCurve,
  options: CadExtendOptions,
  points: ReadonlyMap<string, CadPointEntity>,
  moving: CadPoint,
  boundary: CadEntity | undefined,
  findFirstContact: (
    sketch: CadSketch,
    source: Exclude<CadEntity, { type: 'point' }>,
    points: ReadonlyMap<string, CadPointEntity>,
    maximum: number,
    contacts: (candidate: CadEntity) => CadPoint[],
    progress: (point: CadPoint) => number,
    preferred?: string
  ) => ExtendContact | undefined,
  buildResult: BuildResultFn
): CadExtendResult {
  const model = createUnclampedModel(source, points);
  if (!model) return { ok: false, message: 'Repair this curve’s parameters before extending.' };

  const closest = findClosestUnclampedParameter(model, options.end, options.target, moving, sketchExtent(sketch, options.target));
  if (!closest) return { ok: false, message: 'Choose a valid target along the curve continuation.' };

  if (!boundary) {
    if ((options.end === 'end' && closest.u <= epsilon) || (options.end === 'start' && closest.u >= 1 - epsilon)) {
      return deleteRationalCurve(sketch, source, options, closest.point, buildResult);
    }
    if (distance(closest.point, moving) <= epsilon) return { ok: false, message: 'Choose a different endpoint position.' };
  }

  const buildProbe = (from: number, to: number) => {
    const probe = model.buildSegment(from, to);
    if (!probe) return null;
    let span = 0;
    let prev = moving;
    for (let i = 1; i <= 16; i++) {
      const sPt = evaluateCurvePoint(probe.curve, probe.points, i / 16);
      span += distance(prev, sPt);
      prev = sPt;
    }
    span = Math.max(1, span);
    const sEps = Math.min(0.05, epsilon / span);
    const contacts = (candidate: CadEntity): CadPoint[] => {
      if (candidate.type === 'point') return closestCurvePoint(probe.curve, probe.points, candidate).distance <= epsilon ? [candidate] : [];
      const merged = new Map<string, CadPointEntity>([...points, ...probe.points]);
      const found = curveContacts(probe.curve, candidate, merged, epsilon);
      if (found.overlap) throw new Error('The boundary overlaps the extension support. Choose an isolated intersection.');
      return found.points;
    };
    const progress = (point: CadPoint): number => {
      if (distance(point, moving) <= epsilon) return 0;
      const s = closestCurvePoint(probe.curve, probe.points, point).parameter;
      return s <= sEps ? 0 : s * span;
    };
    return { from, to, probe, span, contacts, progress };
  };

  let chosen: ReturnType<typeof buildProbe> = null;
  let limit = 0;
  const segFrom = options.end === 'end' ? 1 : 0;
  if (boundary) {
    const tan = model.tangent(segFrom);
    const extending =
      Math.abs(closest.u - segFrom) <= 1e-6
        ? (tan ? ((options.target.x - moving.x) * tan.x + (options.target.y - moving.y) * tan.y) * (options.end === 'end' ? 1 : -1) : 1) >=
          0
        : options.end === 'end'
          ? closest.u > 1
          : closest.u < 0;
    const probeDir = (ext: boolean) => {
      const cand = buildProbe(
        segFrom,
        ext ? computeBoundaryExtensionLimit(model, options.end, moving, boundary, points) : options.end === 'end' ? 0 : 1
      );
      if (!cand) return null;
      const hits = cand
        .contacts(boundary)
        .map(pt => ({ point: pt, along: cand.progress(pt) }))
        .filter(c => c.along > epsilon && c.along <= cand.span + epsilon)
        .sort((a, b) => a.along - b.along);
      return hits.length ? { cand, along: hits[0]!.along } : null;
    };
    const found = probeDir(extending) ?? (!extending ? probeDir(true) : null);
    if (!found) return { ok: false, message: 'The selected boundary does not intersect this endpoint’s extension.' };
    chosen = found.cand;
    limit = found.along;
  } else {
    chosen = buildProbe(segFrom, closest.u);
    if (!chosen) return { ok: false, message: 'Choose a different endpoint position.' };
    limit = chosen.span;
  }

  const contact = findFirstContact(sketch, source, points, limit, chosen.contacts, chosen.progress, options.boundaryId);
  let uFinal = closest.u;
  let finalPoint = closest.point;
  if (contact) {
    const sContact = closestCurvePoint(chosen.probe.curve, chosen.probe.points, contact.point).parameter;
    const uGuess = chosen.from + sContact * (chosen.to - chosen.from);
    const margin = Math.max(1e-4, Math.abs(chosen.to - chosen.from) * 0.02);
    uFinal = goldenMin(
      Math.max(Math.min(chosen.from, chosen.to), uGuess - margin),
      Math.min(Math.max(chosen.from, chosen.to), uGuess + margin),
      u => {
        const p = model.evaluate(u);
        return p ? distance(p, contact.point) : Infinity;
      }
    );
    finalPoint = contact.point;
  } else if (boundary) {
    return { ok: false, message: 'The selected boundary does not intersect this endpoint’s extension.' };
  }

  if ((options.end === 'end' && uFinal <= epsilon) || (options.end === 'start' && uFinal >= 1 - epsilon)) {
    return deleteRationalCurve(sketch, source, options, finalPoint, buildResult);
  }
  return applyRationalUpdate(sketch, source, model, options, uFinal, finalPoint, contact, buildResult);
}
