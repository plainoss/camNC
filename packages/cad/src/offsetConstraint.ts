import type { SketchPrimitive } from '@salusoft89/planegcs';
import { closestCurvePoint, evaluateCurvePoint, evaluateCurveTangent } from './curves';
import type { CadConstraint, CadEntity, CadOffsetMember, CadPoint, CadPointEntity, CadSketch } from './types';
import { pointEquivalence } from './pointEquivalence';
import { CAD_GEOMETRY_TOLERANCE } from './tolerances';
import { intersectOffsetSupports, offsetSupport, projectOffsetSupport, type OffsetSupport } from './offsetGeometry';
import { recomputeRationalOffset } from './offsetRational';

type Offset = Extract<CadConstraint, { type: 'offset' }>;
const isRationalMember = (member: CadOffsetMember) =>
  member.kind === 'ellipse' || member.kind === 'conic' || member.kind === 'bezier' || member.kind === 'spline';

const point = (entities: ReadonlyMap<string, CadEntity>, id: string) => {
  const p = entities.get(id);
  return p?.type === 'point' ? p : undefined;
};
const pointMap = (entities: ReadonlyMap<string, CadEntity>): ReadonlyMap<string, CadPoint> =>
  new Map([...entities].filter((entry): entry is [string, CadPointEntity] => entry[1].type === 'point'));

const invalidRationalCache = new WeakMap<CadSketch, Set<string>>();

export function rationalOffsetTargetIds(sketch: CadSketch): Set<string> {
  const entities = new Map(sketch.entities.map(entity => [entity.id, entity]));
  const ids = new Set<string>();
  for (const c of sketch.constraints) {
    if (c.type !== 'offset' || c.driven) continue;
    for (const member of c.members) {
      if (!isRationalMember(member)) continue;
      if (entities.get(member.targetId)?.type === 'spline') ids.add(member.targetId);
    }
  }
  return ids;
}

/** Gap witnesses remain independent of annotation placement and of the retained driving value. */
export function offsetMemberWitness(member: CadOffsetMember, entities: ReadonlyMap<string, CadEntity>): [CadPoint, CadPoint] | null {
  const source = entities.get(member.sourceId),
    target = entities.get(member.targetId);
  if (member.kind === 'line' && source?.type === 'line' && target?.type === 'line') {
    const endKey = !member.endpoints && member.openEnd === 'end' ? 'endId' : 'startId';
    const a = point(entities, source.startId),
      b = point(entities, source.endId),
      p = point(entities, target[endKey]);
    if (!a || !b || !p) return null;
    if (member.endpoints) return [a, p];
    if (member.openEnd) return [endKey === 'endId' ? b : a, p];
    const dx = b.x - a.x,
      dy = b.y - a.y,
      squared = dx * dx + dy * dy;
    if (!squared) return null;
    const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / squared;
    return [{ x: a.x + t * dx, y: a.y + t * dy }, p];
  }
  if ((source?.type === 'circle' || source?.type === 'arc') && (target?.type === 'circle' || target?.type === 'arc')) {
    const a = point(entities, source.centerId),
      b = point(entities, target.centerId);
    if (!a || !b) return null;
    if (member.kind === 'arc' && !member.endpoints && member.openEnd && source.type === 'arc' && target.type === 'arc') {
      const s = point(entities, source[`${member.openEnd}Id`]),
        t = point(entities, target[`${member.openEnd}Id`]);
      if (s && t) return [s, t];
    }
    const angle = target.type === 'arc' ? target.startAngle : 0;
    return [
      { x: a.x + source.radius * Math.cos(angle), y: a.y + source.radius * Math.sin(angle) },
      { x: b.x + target.radius * Math.cos(angle), y: b.y + target.radius * Math.sin(angle) },
    ];
  }
  if (isRationalMember(member) && source?.type === member.kind && target?.type === 'spline') {
    const pts = pointMap(entities);
    try {
      if ('openEnd' in member && !member.endpoints && member.openEnd) {
        const t = member.openEnd === 'start' ? 0 : 1;
        const pSource = evaluateCurvePoint(source, pts, t);
        const pTarget = point(entities, target[`${member.openEnd}Id`]) ?? closestCurvePoint(target, pts, pSource).point;
        return [pSource, pTarget];
      }
      const pSource = evaluateCurvePoint(source, pts, 0.5);
      const pTarget = closestCurvePoint(target, pts, pSource).point;
      return [pSource, pTarget];
    } catch {
      return null;
    }
  }
  return null;
}

export function measureOffset(sketch: CadSketch, offset: Pick<Offset, 'members'>): number | null {
  const member = offset.members[0];
  if (!member) return null;
  const entities = new Map(sketch.entities.map(entity => [entity.id, entity]));
  const source = entities.get(member.sourceId),
    target = entities.get(member.targetId);
  if (member.kind === 'line' && source?.type === 'line') {
    const a = point(entities, source.startId),
      b = point(entities, source.endId),
      witness = offsetMemberWitness(member, entities);
    if (!a || !b || !witness) return null;
    const dx = b.x - a.x,
      dy = b.y - a.y,
      length = Math.hypot(dx, dy);
    return length ? (dx * (witness[1].y - a.y) - dy * (witness[1].x - a.x)) / length / member.side : null;
  }
  if ((source?.type === 'circle' || source?.type === 'arc') && (target?.type === 'circle' || target?.type === 'arc'))
    return (target.radius - source.radius) / member.side;
  if (isRationalMember(member) && source?.type === member.kind && target?.type === 'spline') {
    const pts = pointMap(entities);
    const witness = offsetMemberWitness(member, entities);
    if (!witness) return null;
    const t = 'openEnd' in member && !member.endpoints && member.openEnd ? (member.openEnd === 'start' ? 0 : 1) : 0.5;
    try {
      const tan = evaluateCurveTangent(source, pts, t);
      const length = Math.hypot(tan.x, tan.y);
      if (!length) return null;
      const nx = -tan.y / length,
        ny = tan.x / length;
      return ((witness[1].x - witness[0].x) * nx + (witness[1].y - witness[0].y) * ny) / member.side;
    } catch {
      return null;
    }
  }
  return null;
}

/** Native auxiliaries belong to this one source relation and never become user geometry. */
export function offsetNativePrimitives(
  c: Offset,
  entities: ReadonlyMap<string, CadEntity>,
  constraints: readonly CadConstraint[]
): SketchPrimitive[] {
  const result: SketchPrimitive[] = [];
  const equivalent = pointEquivalence(constraints);
  const pinnedPoints = new Set<string>();
  const lineArcCorners = new Map<
    string,
    { member: { endpoints: boolean }; source: CadEntity; target: CadEntity; sourcePointId: string; end: 'start' | 'end' }[]
  >();
  for (const member of c.members) {
    if (member.kind !== 'line' && member.kind !== 'arc') continue;
    const source = entities.get(member.sourceId),
      target = entities.get(member.targetId);
    if ((source?.type !== 'line' && source?.type !== 'arc') || (target?.type !== 'line' && target?.type !== 'arc')) continue;
    for (const end of ['start', 'end'] as const) {
      const key = equivalent.canonical(target[`${end}Id`]);
      const list = lineArcCorners.get(key) ?? [];
      list.push({ member, source, target, sourcePointId: source[`${end}Id`], end });
      lineArcCorners.set(key, list);
    }
  }
  c.members.forEach((member, index) => {
    const prefix = `${c.id}:offset:${index}`;
    const source = entities.get(member.sourceId)!,
      target = entities.get(member.targetId)!;
    if (member.kind === 'line' && source.type === 'line' && target.type === 'line') {
      let pairs: [string, string][];
      if (member.endpoints) {
        pairs = [
          [source.startId, target.startId],
          [source.endId, target.endId],
        ];
      } else if (member.openEnd) {
        result.push({ id: `${prefix}:parallel`, type: 'parallel', l1_id: source.id, l2_id: target.id });
        const from = member.openEnd === 'start' ? source.startId : source.endId;
        const to = member.openEnd === 'start' ? target.startId : target.endId;
        pairs = [[from, to]];
      } else {
        const witness = offsetMemberWitness(member, entities)!;
        result.push({ id: `${prefix}:foot`, type: 'point', ...witness[0], fixed: false });
        result.push({ id: `${prefix}:on-line`, type: 'point_on_line_pl', p_id: `${prefix}:foot`, l_id: source.id });
        result.push({ id: `${prefix}:parallel`, type: 'parallel', l1_id: source.id, l2_id: target.id });
        pairs = [[`${prefix}:foot`, target.startId]];
      }
      pairs.forEach(([from, to], end) => {
        const normal = `${prefix}:normal:${end}`;
        result.push({ id: normal, type: 'line', p1_id: from!, p2_id: to! });
        result.push({
          id: `${prefix}:direction:${end}`,
          type: 'l2l_angle_ll',
          l1_id: source.id,
          l2_id: normal,
          angle: (member.side * Math.sign(c.value) * Math.PI) / 2,
        });
        result.push({ id: `${prefix}:gap:${end}`, type: 'p2p_distance', p1_id: from!, p2_id: to!, distance: `${c.id}:offset-magnitude` });
      });
    } else if ((source.type === 'circle' || source.type === 'arc') && (target.type === 'circle' || target.type === 'arc')) {
      result.push({ id: `${prefix}:center`, type: 'p2p_coincident', p1_id: source.centerId, p2_id: target.centerId });
      result.push({
        id: `${prefix}:radius`,
        type: 'difference',
        param1: { o_id: member.side === 1 ? source.id : target.id, prop: 'radius' },
        param2: { o_id: member.side === 1 ? target.id : source.id, prop: 'radius' },
        difference: `${c.id}:offset-value`,
      });
      if (member.kind === 'arc' && source.type === 'arc' && target.type === 'arc') {
        const props = member.endpoints
          ? (['start_angle', 'end_angle'] as const)
          : member.openEnd
            ? ([member.openEnd === 'start' ? 'start_angle' : 'end_angle'] as const)
            : ([] as const);
        for (const prop of props)
          result.push({ id: `${prefix}:${prop}`, type: 'equal', param1: { o_id: source.id, prop }, param2: { o_id: target.id, prop } });
      }
    } else if (isRationalMember(member) && source?.type === member.kind && target?.type === 'spline') {
      const pointIds = [...new Set([...target.fitPointIds, ...target.controlPointIds])];
      pointIds.forEach((ptId, pIdx) => {
        const canon = equivalent.canonical(ptId);
        if (pinnedPoints.has(canon)) return;
        pinnedPoints.add(canon);
        const pt = point(entities, ptId);
        if (!pt || pt.fixed) return;
        const isEndpoint = !target.closed && (ptId === target.startId || ptId === target.endId);
        const neighbors = isEndpoint ? (lineArcCorners.get(canon) ?? []) : [];
        if (neighbors.length === 0) {
          result.push(
            { id: `${prefix}:pin:${pIdx}:x`, type: 'coordinate_x', p_id: ptId, x: pt.x },
            { id: `${prefix}:pin:${pIdx}:y`, type: 'coordinate_y', p_id: ptId, y: pt.y }
          );
        } else if (neighbors.length === 1 && !neighbors[0]!.member.endpoints) {
          const neighbor = neighbors[0]!;
          if (neighbor.target.type === 'arc' && neighbor.source.type === 'arc') {
            const prop = neighbor.end === 'start' ? 'start_angle' : 'end_angle';
            result.push({
              id: `${prefix}:pin:${pIdx}:${prop}`,
              type: 'equal',
              param1: { o_id: neighbor.source.id, prop },
              param2: { o_id: neighbor.target.id, prop },
            });
          } else if (neighbor.target.type === 'line' && neighbor.source.type === 'line') {
            const srcPt = point(entities, neighbor.sourcePointId);
            if (!srcPt) return;
            const rayId = `${prefix}:pin:${pIdx}:ray`;
            result.push(
              { id: rayId, type: 'line', p1_id: srcPt.id, p2_id: ptId },
              { id: `${prefix}:pin:${pIdx}:perp`, type: 'perpendicular_ll', l1_id: rayId, l2_id: neighbor.source.id }
            );
          }
        }
      });
    }
  });
  for (const join of tangentJoins(c, entities, constraints))
    result.push({
      id: `${c.id}:offset:tangent:${join.i}:${join.j}`,
      type: 'angle_via_point',
      crv1_id: join.targetA.id,
      crv2_id: join.targetB.id,
      p_id: join.targetPointId,
      angle: join.angle,
    });
  return result;
}

/** Tangency follows a real source driver or two immutable, analytically tangent supports. */
function tangentJoins(c: Offset, entities: ReadonlyMap<string, CadEntity>, constraints: readonly CadConstraint[]) {
  const result: {
    i: number;
    j: number;
    sourceA: CadEntity;
    sourceB: CadEntity;
    targetA: CadEntity;
    targetB: CadEntity;
    sourcePointId: string;
    targetPointId: string;
    angle: number;
  }[] = [];
  const equivalent = pointEquivalence(constraints);
  const ends = (entity: CadEntity) => (entity.type === 'line' || entity.type === 'arc' ? [entity.startId, entity.endId] : []);
  const fixed = (entity: CadEntity) =>
    [...ends(entity), ...(entity.type === 'arc' ? [entity.centerId] : [])].every(id => point(entities, id)?.fixed);
  for (let i = 0; i < c.members.length; i++)
    for (let j = i + 1; j < c.members.length; j++) {
      const first = c.members[i]!,
        second = c.members[j]!;
      if (!('endpoints' in first) || !('endpoints' in second) || first.endpoints || second.endpoints) continue;
      const a = entities.get(first.sourceId)!,
        b = entities.get(second.sourceId)!;
      if (a.type !== 'arc' && b.type !== 'arc') continue;
      const sourceJoin = equivalent.match(ends(a), ends(b));
      const targetA = entities.get(first.targetId)!,
        targetB = entities.get(second.targetId)!;
      const targetJoin = equivalent.match(ends(targetA), ends(targetB));
      if (!sourceJoin || !targetJoin) continue;
      const joint = point(entities, sourceJoin[0])!;
      const normal = (curve: CadEntity): CadPoint => {
        if (curve.type === 'line') {
          const start = point(entities, curve.startId)!,
            end = point(entities, curve.endId)!;
          return { x: start.y - end.y, y: end.x - start.x };
        }
        const center = point(entities, (curve as Extract<CadEntity, { type: 'arc' }>).centerId)!;
        return { x: center.x - joint.x, y: center.y - joint.y };
      };
      const na = normal(a),
        nb = normal(b),
        lengths = Math.hypot(na.x, na.y) * Math.hypot(nb.x, nb.y);
      const explicit = constraints.some(
        relation =>
          relation.type === 'tangent' &&
          ((relation.entityAId === a.id && relation.entityBId === b.id) || (relation.entityBId === a.id && relation.entityAId === b.id))
      );
      if (!lengths || (!explicit && !(fixed(a) && fixed(b) && Math.abs(na.x * nb.y - na.y * nb.x) / lengths <= Number.EPSILON * 64)))
        continue;
      result.push({
        i,
        j,
        sourceA: a,
        sourceB: b,
        targetA,
        targetB,
        sourcePointId: sourceJoin[0],
        targetPointId: targetJoin[0],
        angle: na.x * nb.x + na.y * nb.y >= 0 ? 0 : Math.PI,
      });
    }
  return result;
}

function orderedOffsets(constraints: readonly CadConstraint[]): Offset[] {
  const pending = new Set(constraints.filter((c): c is Offset => c.type === 'offset' && !c.driven));
  const out: Offset[] = [];
  while (pending.size) {
    // Offset chains seed their upstream copies first, independent of source array order.
    const c = [...pending].find(
      candidate =>
        ![...pending].some(
          other =>
            other !== candidate && candidate.members.some(member => other.members.some(upstream => upstream.targetId === member.sourceId))
        )
    );
    if (!c) break; // A cyclic graph is left entirely to the native solver.
    pending.delete(c);
    out.push(c);
  }
  return out;
}

/** Native initial guesses only: no fixed flags, dimensions, source entities or history are changed. */
export function offsetNativeSeed(sketch: CadSketch): ReadonlyMap<string, CadEntity> {
  const entities = new Map(sketch.entities.map(entity => [entity.id, entity]));
  const movePoint = (id: string, value: CadPoint) => {
    const old = point(entities, id);
    if (old && !old.fixed) entities.set(id, { ...old, x: value.x, y: value.y });
  };
  const equivalent = pointEquivalence(sketch.constraints);
  for (const c of orderedOffsets(sketch.constraints)) {
    const points = new Map(
      [...entities.values()]
        .filter((entity): entity is Extract<CadEntity, { type: 'point' }> => entity.type === 'point')
        .map(p => [p.id, p])
    );
    const joins = new Map<string, { support: OffsetSupport; sourcePointId: string; targetPointId: string }[]>();
    for (const member of c.members) {
      const source = entities.get(member.sourceId)!,
        target = entities.get(member.targetId)!;
      if (source.type !== 'line' && source.type !== 'arc') continue;
      if (target.type !== source.type || !('endpoints' in member)) continue;
      const support = offsetSupport(source, points, member.side, c.value);
      if (typeof support === 'string') continue;
      for (const end of ['start', 'end'] as const) {
        const endId = `${end}Id` as const;
        if (member.endpoints || member.openEnd === end) movePoint(target[endId], projectOffsetSupport(support, points.get(source[endId])!));
        else {
          const key = equivalent.canonical(target[endId]),
            entries = joins.get(key) ?? [];
          entries.push({ support, sourcePointId: source[endId], targetPointId: target[endId] });
          joins.set(key, entries);
        }
      }
    }
    for (const entries of joins.values()) {
      if (entries.length !== 2) continue;
      const first = entries[0]!,
        second = entries[1]!,
        sourcePoint = points.get(first.sourcePointId)!;
      const candidates = intersectOffsetSupports(first.support, second.support, sourcePoint)
        .filter(p => Number.isFinite(p.x) && Number.isFinite(p.y))
        .sort((a, b) => Math.hypot(a.x - sourcePoint.x, a.y - sourcePoint.y) - Math.hypot(b.x - sourcePoint.x, b.y - sourcePoint.y));
      if (!candidates.length) continue;
      movePoint(first.targetPointId, candidates[0]!);
      movePoint(second.targetPointId, candidates[0]!);
    }
    for (const member of c.members) {
      const source = entities.get(member.sourceId)!,
        target = entities.get(member.targetId)!;
      if ((source.type !== 'circle' && source.type !== 'arc') || (target.type !== 'circle' && target.type !== 'arc')) continue;
      const center = point(entities, source.centerId)!,
        radius = source.radius + member.side * c.value;
      if (radius <= CAD_GEOMETRY_TOLERANCE) continue;
      entities.set(target.id, { ...target, radius });
      movePoint(target.centerId, center);
      if (member.kind === 'arc' && source.type === 'arc' && target.type === 'arc') {
        if (member.endpoints) {
          entities.set(target.id, { ...target, radius, startAngle: source.startAngle, endAngle: source.endAngle });
          for (const end of ['start', 'end'] as const) {
            const angle = source[`${end}Angle`];
            movePoint(target[`${end}Id`], { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) });
          }
        } else if (member.openEnd) {
          const angleProp = `${member.openEnd}Angle` as const;
          const angle = source[angleProp];
          entities.set(target.id, { ...target, radius, [angleProp]: angle });
          movePoint(target[`${member.openEnd}Id`], { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) });
        }
      }
    }
    for (const join of tangentJoins(c, entities, sketch.constraints)) {
      const source = join.sourceA.type === 'arc' ? join.sourceA : join.sourceB;
      const target = join.targetA.type === 'arc' ? join.targetA : join.targetB;
      if (source.type !== 'arc' || target.type !== 'arc') continue;
      const center = point(entities, source.centerId)!,
        sourcePoint = point(entities, join.sourcePointId)!;
      const length = Math.hypot(sourcePoint.x - center.x, sourcePoint.y - center.y);
      if (!length) continue;
      movePoint(join.targetPointId, {
        x: center.x + ((sourcePoint.x - center.x) * target.radius) / length,
        y: center.y + ((sourcePoint.y - center.y) * target.radius) / length,
      });
    }
    for (const member of c.members) {
      const source = entities.get(member.sourceId)!,
        target = entities.get(member.targetId)!;
      if (source.type !== 'arc' || target.type !== 'arc') continue;
      const center = point(entities, target.centerId)!,
        start = point(entities, target.startId)!,
        end = point(entities, target.endId)!;
      const change = (angle: number, previous: number) => Math.atan2(Math.sin(angle - previous), Math.cos(angle - previous));
      const startAngle = source.startAngle + change(Math.atan2(start.y - center.y, start.x - center.x), source.startAngle);
      const endAngle = source.endAngle + change(Math.atan2(end.y - center.y, end.x - center.x), source.endAngle);
      entities.set(target.id, { ...target, startAngle, endAngle });
    }
    if (c.members.some(isRationalMember)) recomputeRationalOffset(c, entities, sketch.constraints, true);
  }
  return entities;
}

/** Recompute solver-derived rational offset target splines in topological order from solved sources. */
export function refreshRationalOffsets(sketch: CadSketch): string[] {
  const entities = new Map(sketch.entities.map(entity => [entity.id, entity]));
  const invalid = new Set<string>();
  for (const c of orderedOffsets(sketch.constraints)) {
    if (!c.members.some(isRationalMember)) continue;
    if (!recomputeRationalOffset(c, entities, sketch.constraints, true)) invalid.add(c.id);
  }
  sketch.entities = sketch.entities.map(entity => entities.get(entity.id) ?? entity);
  invalidRationalCache.set(sketch, invalid);
  return [...invalid];
}

/** Infinite support equations cannot distinguish a consumed edge from its reversed continuation. */
export function invalidOffsetBranches(sketch: CadSketch): string[] {
  const entities = new Map(sketch.entities.map(entity => [entity.id, entity]));
  let rationalInvalid = invalidRationalCache.get(sketch);
  if (!rationalInvalid) {
    rationalInvalid = new Set<string>();
    const working = new Map(entities);
    for (const c of orderedOffsets(sketch.constraints)) {
      if (!c.members.some(isRationalMember)) continue;
      if (!recomputeRationalOffset(c, working, sketch.constraints, true)) rationalInvalid.add(c.id);
    }
  }
  return sketch.constraints
    .filter((c): c is Offset => c.type === 'offset' && !c.driven)
    .filter(
      c =>
        rationalInvalid.has(c.id) ||
        c.members.some(member => {
          const source = entities.get(member.sourceId)!,
            target = entities.get(member.targetId)!;
          if (source.type === 'line' && target.type === 'line' && member.kind === 'line' && !member.endpoints) {
            const a = point(entities, source.startId)!,
              b = point(entities, source.endId)!;
            const p = point(entities, target.startId)!,
              q = point(entities, target.endId)!;
            const dx = b.x - a.x,
              dy = b.y - a.y;
            return dx * (q.x - p.x) + dy * (q.y - p.y) <= CAD_GEOMETRY_TOLERANCE * Math.hypot(dx, dy);
          }
          return (target.type === 'circle' || target.type === 'arc') && target.radius <= CAD_GEOMETRY_TOLERANCE;
        })
    )
    .map(c => c.id);
}
