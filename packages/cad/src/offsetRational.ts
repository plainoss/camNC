import { curveContacts, isNumericalJoinedEndpointContact } from './curveContacts';
import { closestCurvePoint, curveEndpointIds, evaluateCurveTangent, fitSplineData, isNurbsCurve } from './curves';
import { evaluateCadPart, polygonArea, segmentsMeet } from './geometry';
import { intersectOffsetSupports, offsetSupport, projectOffsetSupport, type OffsetSupport } from './offsetGeometry';
import {
  type AnyOffsetSupport,
  checkSingleRationalOffset,
  createRationalOffsetSupport,
  distance,
  dot,
  fitRationalOffsetSpline,
  intersectRationalWithArc,
  intersectRationalWithLine,
  isClosedOffsetCurve,
  isRationalSource,
  type JoinCandidate,
  lineSupportRayIntersection,
  minus,
  rationalDefaultSampleCount,
  type RationalOffsetSupport,
  rationalOffsetTolerance as tolerance,
  rationalPointAndDerivatives,
  type RationalSourceCurve,
  validateRationalSource,
} from './offsetRationalMath';
import { pointEquivalence, type CadPointEquivalence } from './pointEquivalence';
import type {
  CadArcEntity,
  CadBezierEntity,
  CadConicEntity,
  CadConstraint,
  CadEntity,
  CadLineEntity,
  CadOffsetMember,
  CadPoint,
  CadPointEntity,
  CadSplineEntity,
} from './types';

export {
  checkSingleRationalOffset,
  createRationalOffsetSupport,
  fitRationalOffsetSpline,
  isClosedOffsetCurve,
  isRationalSource,
  rationalDefaultSampleCount,
  rationalPointAndDerivatives,
  validateRationalSource,
};
export type { AnyOffsetSupport, JoinCandidate, RationalOffsetSupport, RationalSourceCurve };

function intersectRationalPair(
  prev: RationalOffsetSupport,
  prevForward: boolean,
  next: RationalOffsetSupport,
  nextForward: boolean
): JoinCandidate[] {
  const out: JoinCandidate[] = [];
  const steps = 64;
  const ptsA = Array.from({ length: steps + 1 }, (_, i) => prev.evaluate(i / steps));
  const ptsB = Array.from({ length: steps + 1 }, (_, i) => next.evaluate(i / steps));
  for (let i = 0; i < steps; i++) {
    for (let j = 0; j < steps; j++) {
      if (!segmentsMeet(ptsA[i]!, ptsA[i + 1]!, ptsB[j]!, ptsB[j + 1]!)) continue;
      let u = (i + 0.5) / steps,
        v = (j + 0.5) / steps;
      for (let it = 0; it < 20; it++) {
        const pa = prev.evaluate(u),
          pb = next.evaluate(v);
        const fx = pa.x - pb.x,
          fy = pa.y - pb.y;
        if (Math.hypot(fx, fy) <= 1e-11) break;
        const da = prev.derivative(Math.max(0, Math.min(1, u))),
          db = next.derivative(Math.max(0, Math.min(1, v)));
        const det = da.x * -db.y - da.y * -db.x;
        if (Math.abs(det) <= 1e-14) break;
        const du = (-fx * -db.y - -fy * -db.x) / det;
        const dv = (da.x * -fy - da.y * -fx) / det;
        u = Math.max(-0.02, Math.min(1.02, u + du));
        v = Math.max(-0.02, Math.min(1.02, v + dv));
      }
      if (u >= -1e-4 && u <= 1 + 1e-4 && v >= -1e-4 && v <= 1 + 1e-4) {
        const uc = Math.max(0, Math.min(1, u)),
          vc = Math.max(0, Math.min(1, v));
        const pa = prev.evaluate(uc),
          pb = next.evaluate(vc);
        if (distance(pa, pb) <= 1e-3) out.push({ point: { x: 0.5 * (pa.x + pb.x), y: 0.5 * (pa.y + pb.y) }, uPrev: uc, uNext: vc });
      }
    }
  }
  const prevOrigin = prevForward ? prev.p1 : prev.p0;
  const prevDir = prevForward ? prev.t1 : { x: -prev.t0.x, y: -prev.t0.y };
  const nextOrigin = nextForward ? next.p0 : next.p1;
  const nextDir = nextForward ? { x: -next.t0.x, y: -next.t0.y } : next.t1;

  const prevRayLine: Extract<OffsetSupport, { kind: 'line' }> = {
    kind: 'line',
    curve: { id: '', type: 'line', startId: '', endId: '' },
    a: prevOrigin,
    b: { x: prevOrigin.x + prevDir.x, y: prevOrigin.y + prevDir.y },
    u: prevDir,
    side: 1,
  };
  for (const hit of intersectRationalWithLine(next, prevRayLine, false, false)) {
    const s = dot(minus(hit.point, prevOrigin), prevDir);
    if (s > tolerance) out.push({ point: hit.point, uPrev: prevForward ? 1 + s : -s, uNext: hit.u });
  }
  const nextRayLine: Extract<OffsetSupport, { kind: 'line' }> = {
    kind: 'line',
    curve: { id: '', type: 'line', startId: '', endId: '' },
    a: nextOrigin,
    b: { x: nextOrigin.x + nextDir.x, y: nextOrigin.y + nextDir.y },
    u: nextDir,
    side: 1,
  };
  for (const hit of intersectRationalWithLine(prev, nextRayLine, false, false)) {
    const s = dot(minus(hit.point, nextOrigin), nextDir);
    if (s > tolerance) out.push({ point: hit.point, uPrev: hit.u, uNext: nextForward ? -s : 1 + s });
  }
  const sPrev = lineSupportRayIntersection(prevOrigin, prevDir, nextOrigin, nextDir);
  if (sPrev !== null && sPrev > tolerance) {
    const pt = { x: prevOrigin.x + sPrev * prevDir.x, y: prevOrigin.y + sPrev * prevDir.y };
    const sNext = dot(minus(pt, nextOrigin), nextDir);
    if (sNext > tolerance) out.push({ point: pt, uPrev: prevForward ? 1 + sPrev : -sPrev, uNext: nextForward ? -sNext : 1 + sNext });
  }
  return out;
}

export function intersectAnySupports(
  prev: AnyOffsetSupport,
  prevForward: boolean,
  next: AnyOffsetSupport,
  nextForward: boolean,
  original: CadPoint
): JoinCandidate[] {
  const endpointOf = (s: AnyOffsetSupport, atEnd: boolean) =>
    s.kind === 'rational' ? s.evaluate(atEnd ? 1 : 0) : projectOffsetSupport(s, original);
  const pPrev = endpointOf(prev, prevForward);
  const pNext = endpointOf(next, !nextForward);
  const uPrevEnd = prevForward ? 1 : 0;
  const uNextStart = nextForward ? 0 : 1;
  if (distance(pPrev, pNext) <= tolerance) {
    return [{ point: { x: 0.5 * (pPrev.x + pNext.x), y: 0.5 * (pPrev.y + pNext.y) }, uPrev: uPrevEnd, uNext: uNextStart }];
  }
  if (prev.kind !== 'rational' && next.kind !== 'rational') {
    return intersectOffsetSupports(prev, next, original).map(point => ({ point, uPrev: 0, uNext: 0 }));
  }
  let raw: JoinCandidate[];
  if (prev.kind === 'rational' && next.kind === 'rational') {
    raw = intersectRationalPair(prev, prevForward, next, nextForward);
  } else if (prev.kind === 'rational') {
    const hits =
      next.kind === 'line'
        ? intersectRationalWithLine(prev, next, !prevForward, prevForward)
        : intersectRationalWithArc(prev, next as Extract<OffsetSupport, { kind: 'arc' }>, !prevForward, prevForward);
    raw = hits.map(hit => ({ point: hit.point, uPrev: hit.u, uNext: 0 }));
  } else {
    const rat = next as RationalOffsetSupport;
    const hits =
      prev.kind === 'line'
        ? intersectRationalWithLine(rat, prev, nextForward, !nextForward)
        : intersectRationalWithArc(rat, prev, nextForward, !nextForward);
    raw = hits.map(hit => ({ point: hit.point, uPrev: 0, uNext: hit.u }));
  }
  const valid = raw.filter(c => {
    if (!Number.isFinite(c.point.x) || !Number.isFinite(c.point.y)) return false;
    if (prev.kind === 'rational') {
      if (prevForward ? c.uPrev < -tolerance : c.uPrev > 1 + tolerance) return false;
    }
    if (next.kind === 'rational') {
      if (nextForward ? c.uNext > 1 + tolerance : c.uNext < -tolerance) return false;
    }
    return true;
  });
  const distinct: JoinCandidate[] = [];
  for (const cand of valid.sort((a, b) => distance(a.point, original) - distance(b.point, original))) {
    if (!distinct.some(existing => distance(existing.point, cand.point) <= tolerance)) distinct.push(cand);
  }
  return distinct;
}

export function isChainEndpointContactAllowed(
  a: Exclude<CadEntity, { type: 'point' }>,
  b: Exclude<CadEntity, { type: 'point' }>,
  contact: CadPoint,
  join: CadPoint,
  points: ReadonlyMap<string, CadPoint>,
  equivalent: CadPointEquivalence,
  tol: number
): boolean {
  if (distance(contact, join) <= tol) return true;
  if (isNumericalJoinedEndpointContact(a, b, contact, points, equivalent, tol)) return true;
  if (!isNurbsCurve(a) && !isNurbsCurve(b)) return false;
  const endpointParam = (curve: Exclude<CadEntity, { type: 'point' }>) => {
    const pts = curveEndpointIds(curve);
    if (pts.length < 2) return 0;
    const d0 = distance(points.get(pts[0]!)!, join);
    const d1 = distance(points.get(pts[1]!)!, join);
    return d0 <= d1 ? 0 : 1;
  };
  const ta = evaluateCurveTangent(a, points, endpointParam(a));
  const tb = evaluateCurveTangent(b, points, endpointParam(b));
  const la = Math.hypot(ta.x, ta.y),
    lb = Math.hypot(tb.x, tb.y);
  if (la <= 1e-9 || lb <= 1e-9) return false;
  // Smooth tangent rational joins can yield a tiny numerical sliver slightly wider than 1e-6 along the common tangent.
  if (Math.abs(ta.x * tb.y - ta.y * tb.x) / (la * lb) > 1e-3) return false;
  if (distance(contact, join) > 0.05) return false;
  return closestCurvePoint(a, points, contact).distance <= tol && closestCurvePoint(b, points, contact).distance <= tol;
}

type OpenEdge = CadLineEntity | CadArcEntity | CadConicEntity | CadBezierEntity | CadSplineEntity;
type OffsetConstraint = Extract<CadConstraint, { type: 'offset' }>;

function orderMemberSteps(
  members: readonly CadOffsetMember[],
  entities: ReadonlyMap<string, CadEntity>,
  equivalent: CadPointEquivalence
): { kind: 'loop' | 'chain'; steps: { member: CadOffsetMember; source: OpenEdge; target: OpenEdge; forward: boolean }[] } | null {
  const items = members.map(member => {
    const source = entities.get(member.sourceId),
      target = entities.get(member.targetId);
    if (
      !source ||
      !target ||
      source.type === 'point' ||
      source.type === 'circle' ||
      source.type === 'ellipse' ||
      (source.type === 'spline' && source.closed) ||
      target.type === 'point' ||
      target.type === 'circle' ||
      target.type === 'ellipse' ||
      (target.type === 'spline' && target.closed)
    )
      return null;
    return { member, source: source as OpenEdge, target: target as OpenEdge };
  });
  if (items.some(item => !item)) return null;
  const list = items as { member: CadOffsetMember; source: OpenEdge; target: OpenEdge }[];
  const degree = new Map<string, number>();
  for (const { source } of list)
    for (const id of [source.startId, source.endId]) degree.set(equivalent.canonical(id), (degree.get(equivalent.canonical(id)) ?? 0) + 1);
  const counts = [...degree.values()];
  const isLoop = counts.every(c => c === 2);
  let startCursor: string;
  if (isLoop) {
    startCursor = equivalent.canonical(list[0]!.source.startId);
  } else {
    let openEnds = 0;
    for (const c of counts) {
      if (c !== 1 && c !== 2) return null;
      if (c === 1) openEnds++;
    }
    if (openEnds !== 2) return null;
    const first = list[0]!.source,
      s0 = equivalent.canonical(first.startId),
      e0 = equivalent.canonical(first.endId);
    if (degree.get(s0) === 1) startCursor = s0;
    else if (degree.get(e0) === 1) startCursor = e0;
    else {
      let back = s0;
      const visited = new Set([first.id]);
      while (degree.get(back) === 2) {
        const prev = list.find(
          item => !visited.has(item.source.id) && [item.source.startId, item.source.endId].some(id => equivalent.canonical(id) === back)
        );
        if (!prev) return null;
        visited.add(prev.source.id);
        back = equivalent.canonical(equivalent.canonical(prev.source.startId) === back ? prev.source.endId : prev.source.startId);
      }
      if (degree.get(back) !== 1) return null;
      startCursor = back;
    }
  }
  const remaining = [...list];
  const steps: { member: CadOffsetMember; source: OpenEdge; target: OpenEdge; forward: boolean }[] = [];
  let cursor = startCursor;
  while (remaining.length) {
    const index = remaining.findIndex(item => [item.source.startId, item.source.endId].some(id => equivalent.canonical(id) === cursor));
    if (index < 0) return null;
    const picked = remaining.splice(index, 1)[0]!;
    const forward = equivalent.canonical(picked.source.startId) === cursor;
    steps.push({ ...picked, forward });
    cursor = equivalent.canonical(forward ? picked.source.endId : picked.source.startId);
  }
  if (isLoop && cursor !== startCursor) return null;
  if (!isLoop && degree.get(cursor) !== 1) return null;
  return { kind: isLoop ? 'loop' : 'chain', steps };
}

export function recomputeRationalOffset(
  c: OffsetConstraint,
  entities: Map<string, CadEntity>,
  constraints: readonly CadConstraint[],
  respectFixed: boolean
): boolean {
  if (!Number.isFinite(c.value) || Math.abs(c.value) <= tolerance) return false;
  const equivalent = pointEquivalence(constraints);
  const working = new Map(entities);
  const pointsMap = () =>
    new Map([...working.values()].filter((entity): entity is CadPointEntity => entity.type === 'point').map(point => [point.id, point]));
  const movePoint = (id: string, pos: CadPoint) => {
    const old = working.get(id);
    if (old?.type !== 'point') return;
    if (respectFixed && old.fixed) return;
    working.set(id, { ...old, x: pos.x, y: pos.y });
  };
  const applySplineFit = (
    target: CadSplineEntity,
    fit: ReturnType<typeof fitSplineData>,
    samples: CadPoint[],
    pinEnds?: [CadPoint, CadPoint]
  ): CadSplineEntity | null => {
    const n = target.fitPointIds.length;
    if (samples.length !== n) return null;
    if (target.closed ? target.controlPointIds.length !== n : target.controlPointIds.length !== n + 2) return null;
    if (target.closed) {
      target.fitPointIds.forEach((id, i) => movePoint(id, samples[i]!));
      target.controlPointIds.forEach((id, i) => movePoint(id, fit.poles[i]!));
    } else {
      target.fitPointIds.forEach((id, i) => {
        if (i === 0 && pinEnds) movePoint(id, pinEnds[0]);
        else if (i === n - 1 && pinEnds) movePoint(id, pinEnds[1]);
        else movePoint(id, samples[i]!);
      });
      target.controlPointIds.forEach((id, i) => {
        if (i === 0 || i === target.controlPointIds.length - 1) return;
        movePoint(id, fit.poles[i]!);
      });
    }
    const updated: CadSplineEntity = {
      ...target,
      fitParameters: fit.parameters,
      knots: fit.knots,
      weights: fit.weights,
      degree: fit.degree,
    };
    working.set(target.id, updated);
    return updated;
  };
  const commit = () => {
    for (const [id, entity] of working) entities.set(id, entity);
    return true;
  };

  const points = pointsMap();
  if (c.members.length === 1) {
    const member = c.members[0]!;
    const source = working.get(member.sourceId),
      target = working.get(member.targetId);
    if (!source || !target || source.type !== member.kind || target.type !== 'spline') return false;
    const isClosed = member.kind === 'ellipse' || (source.type === 'spline' && !!source.closed);
    if (!isClosed && 'endpoints' in member && !member.endpoints) {
      // Single-member open chain edge falls through to general open handling below.
    } else {
      if (!isRationalSource(source) || !!target.closed !== isClosed) return false;
      const support = createRationalOffsetSupport(source, points, member.side, c.value);
      if (typeof support === 'string') return false;
      const fitted = fitRationalOffsetSpline(support, 0, 1, target.fitPointIds.length, isClosed);
      if (!fitted.ok) return false;
      const updated = applySplineFit(target, fitted.fit, fitted.samples);
      if (!updated) return false;
      if (checkSingleRationalOffset(source, updated, pointsMap(), c.value, isClosed)) return false;
      return commit();
    }
  }

  const ordered = orderMemberSteps(c.members, working, equivalent);
  if (!ordered) return false;
  const isLoop = ordered.kind === 'loop';
  const steps = ordered.steps;
  const supports: AnyOffsetSupport[] = [];
  for (const step of steps) {
    const built = isRationalSource(step.source)
      ? createRationalOffsetSupport(step.source, points, step.member.side, c.value)
      : offsetSupport(step.source, points, step.member.side, c.value);
    if (typeof built === 'string') return false;
    supports.push(built);
  }

  const stepRanges = steps.map(() => ({ uStart: 0, uEnd: 1 }));
  const vertexPositions: CadPoint[] = [];
  for (let i = 0; i < (isLoop ? steps.length : 1); i++) {
    if (!isLoop) {
      const first = steps[0]!;
      const origStart = points.get(first.forward ? first.source.startId : first.source.endId);
      if (!origStart) return false;
      vertexPositions.push(
        supports[0]!.kind === 'rational' ? supports[0]!.evaluate(first.forward ? 0 : 1) : projectOffsetSupport(supports[0]!, origStart)
      );
      break;
    }
    const prevIdx = (i + steps.length - 1) % steps.length;
    const prevStep = steps[prevIdx]!,
      nextStep = steps[i]!;
    const prevSup = supports[prevIdx]!,
      nextSup = supports[i]!;
    const original = points.get(nextStep.forward ? nextStep.source.startId : nextStep.source.endId);
    if (!original) return false;
    const candidates = intersectAnySupports(prevSup, prevStep.forward, nextSup, nextStep.forward, original)
      .filter(cand => Number.isFinite(cand.point.x) && Number.isFinite(cand.point.y))
      .sort((a, b) => distance(a.point, original) - distance(b.point, original));
    if (!candidates.length) return false;
    if (
      candidates[1] &&
      distance(candidates[0]!.point, candidates[1].point) > tolerance &&
      Math.abs(distance(candidates[0]!.point, original) - distance(candidates[1].point, original)) <= tolerance
    )
      return false;
    const chosen = candidates[0]!;
    vertexPositions.push(chosen.point);
    if (prevSup.kind === 'rational') {
      if (prevStep.forward) stepRanges[prevIdx]!.uEnd = chosen.uPrev;
      else stepRanges[prevIdx]!.uStart = chosen.uPrev;
    }
    if (nextSup.kind === 'rational') {
      if (nextStep.forward) stepRanges[i]!.uStart = chosen.uNext;
      else stepRanges[i]!.uEnd = chosen.uNext;
    }
  }
  if (!isLoop) {
    for (let i = 1; i < steps.length; i++) {
      const prevStep = steps[i - 1]!,
        nextStep = steps[i]!;
      const prevSup = supports[i - 1]!,
        nextSup = supports[i]!;
      const original = points.get(nextStep.forward ? nextStep.source.startId : nextStep.source.endId);
      if (!original) return false;
      const candidates = intersectAnySupports(prevSup, prevStep.forward, nextSup, nextStep.forward, original)
        .filter(cand => Number.isFinite(cand.point.x) && Number.isFinite(cand.point.y))
        .sort((a, b) => distance(a.point, original) - distance(b.point, original));
      if (!candidates.length) return false;
      if (
        candidates[1] &&
        distance(candidates[0]!.point, candidates[1].point) > tolerance &&
        Math.abs(distance(candidates[0]!.point, original) - distance(candidates[1].point, original)) <= tolerance
      )
        return false;
      const chosen = candidates[0]!;
      vertexPositions.push(chosen.point);
      if (prevSup.kind === 'rational') {
        if (prevStep.forward) stepRanges[i - 1]!.uEnd = chosen.uPrev;
        else stepRanges[i - 1]!.uStart = chosen.uPrev;
      }
      if (nextSup.kind === 'rational') {
        if (nextStep.forward) stepRanges[i]!.uStart = chosen.uNext;
        else stepRanges[i]!.uEnd = chosen.uNext;
      }
    }
    const last = steps.at(-1)!;
    const origEnd = points.get(last.forward ? last.source.endId : last.source.startId);
    if (!origEnd) return false;
    const lastSup = supports.at(-1)!;
    vertexPositions.push(lastSup.kind === 'rational' ? lastSup.evaluate(last.forward ? 1 : 0) : projectOffsetSupport(lastSup, origEnd));
  }

  const tau = 2 * Math.PI;
  const wrap = (angle: number) => ((angle % tau) + tau) % tau;
  const angularChange = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  const updatedTargets: OpenEdge[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!,
      s = supports[i]!;
    const from = vertexPositions[i]!,
      to = vertexPositions[isLoop ? (i + 1) % vertexPositions.length : i + 1]!;
    const startPt = step.forward ? from : to,
      endPt = step.forward ? to : from;
    for (const aliasId of equivalent.members(step.target.startId)) movePoint(aliasId, startPt);
    for (const aliasId of equivalent.members(step.target.endId)) movePoint(aliasId, endPt);
    if (s.kind === 'line' && step.target.type === 'line') {
      if (distance(startPt, endPt) <= tolerance) return false;
      const origA = points.get(s.curve.startId)!,
        origB = points.get(s.curve.endId)!;
      if ((endPt.x - startPt.x) * (origB.x - origA.x) + (endPt.y - startPt.y) * (origB.y - origA.y) <= tolerance * distance(origA, origB))
        return false;
      updatedTargets.push(step.target);
    } else if (s.kind === 'arc' && step.target.type === 'arc') {
      if (distance(startPt, endPt) <= tolerance) return false;
      movePoint(step.target.centerId, s.center);
      const startAngle = s.curve.startAngle + angularChange(Math.atan2(startPt.y - s.center.y, startPt.x - s.center.x), s.curve.startAngle);
      const endChange = angularChange(Math.atan2(endPt.y - s.center.y, endPt.x - s.center.x), s.curve.endAngle);
      const sweep = (wrap(s.curve.endAngle - s.curve.startAngle) || tau) + endChange - (startAngle - s.curve.startAngle);
      if (sweep <= 1e-10 || sweep >= tau - 1e-10) return false;
      const updatedArc: CadArcEntity = { ...step.target, radius: s.radius, startAngle, endAngle: startAngle + sweep };
      working.set(updatedArc.id, updatedArc);
      updatedTargets.push(updatedArc);
    } else if (s.kind === 'rational' && step.target.type === 'spline') {
      const range = stepRanges[i]!;
      const fitted = fitRationalOffsetSpline(s, range.uStart, range.uEnd, step.target.fitPointIds.length, false, startPt, endPt);
      if (!fitted.ok) return false;
      const updatedSpline = applySplineFit(step.target, fitted.fit, fitted.samples, [startPt, endPt]);
      if (!updatedSpline) return false;
      updatedTargets.push(updatedSpline);
    } else return false;
  }

  const nextPoints = pointsMap();
  if (isLoop) {
    const allPoints = [...nextPoints.values()];
    const checkProfile = (curves: OpenEdge[]) =>
      evaluateCadPart({
        id: 'offset-validation',
        name: 'Offset validation',
        thickness: 1,
        sketch: {
          id: 'offset-validation',
          entities: [...allPoints, ...curves.map(curve => ({ ...curve, construction: false }))],
          constraints: constraints.filter(constraint => constraint.type === 'coincident'),
        },
      }).part;
    const sources = steps.map(step => step.source);
    const targetProfile = checkProfile(updatedTargets);
    const sourceProfile = checkProfile(sources);
    if (!targetProfile || !sourceProfile || !checkProfile([...sources, ...updatedTargets])) return false;
    const sourceArea = Math.abs(polygonArea(sourceProfile.outline)),
      targetArea = Math.abs(polygonArea(targetProfile.outline));
    if (c.value > 0 ? targetArea >= sourceArea - tolerance : targetArea <= sourceArea + tolerance) return false;
  } else {
    for (let i = 0; i < updatedTargets.length; i++) {
      for (let j = i + 1; j < updatedTargets.length; j++) {
        const contacts = curveContacts(updatedTargets[i]!, updatedTargets[j]!, nextPoints, tolerance);
        if (j === i + 1) {
          const join = vertexPositions[i + 1]!;
          if (
            contacts.overlap ||
            contacts.points.some(
              p => !isChainEndpointContactAllowed(updatedTargets[i]!, updatedTargets[j]!, p, join, nextPoints, equivalent, tolerance)
            )
          )
            return false;
        } else if (contacts.overlap || contacts.points.length > 0) return false;
      }
      for (const step of steps) {
        const contacts = curveContacts(updatedTargets[i]!, step.source, nextPoints, tolerance);
        if (contacts.overlap || contacts.points.length > 0) return false;
      }
    }
  }
  return commit();
}
