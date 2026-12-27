import { thinWallShape } from './thinWall';
import { draftedSolid } from './drafts';
import { withMirrorJoins } from './mirrorJoins';
import type {
  CadArcEntity,
  CadCircleEntity,
  CadDiagnostic,
  CadLineEntity,
  CadNurbsEntity,
  CadPart,
  CadPoint,
  CadPointEntity,
  EvaluatedCadLoop,
  EvaluatedCadPart,
} from './types';
import { curveEndpointIds, isNurbsCurve, tessellateCurve } from './curves';
import { curveContacts, isNumericalJoinedEndpointContact } from './curveContacts';
import { pointEquivalence } from './pointEquivalence';
import { CAD_GEOMETRY_TOLERANCE } from './tolerances';
import { regionProfile } from './regionProfile';
import { withEdgeFillets } from './edgeFillets';

export { CAD_GEOMETRY_TOLERANCE } from './tolerances';
export { validateCadDocument } from './validateCadDocument';
/** Absolute chord error, mm; analytic sketch geometry is retained in the source. */
export const CAD_CHORD_TOLERANCE = 0.01;

const distance = (a: CadPoint, b: CadPoint) => Math.hypot(b.x - a.x, b.y - a.y);
const cross = (a: CadPoint, b: CadPoint, c: CadPoint) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
export function polygonArea(points: CadPoint[]): number {
  return (
    points.reduce((sum, p, i) => {
      const q = points[(i + 1) % points.length]!;
      return sum + p.x * q.y - q.x * p.y;
    }, 0) / 2
  );
}

/** Whether two segments touch or cross, within the geometry tolerance. */
export function segmentsMeet(a: CadPoint, b: CadPoint, c: CadPoint, d: CadPoint): boolean {
  const eps = CAD_GEOMETRY_TOLERANCE;
  if (
    Math.max(a.x, b.x) + eps < Math.min(c.x, d.x) ||
    Math.max(c.x, d.x) + eps < Math.min(a.x, b.x) ||
    Math.max(a.y, b.y) + eps < Math.min(c.y, d.y) ||
    Math.max(c.y, d.y) + eps < Math.min(a.y, b.y)
  )
    return false;
  const ab = Math.hypot(b.x - a.x, b.y - a.y);
  const cd = Math.hypot(d.x - c.x, d.y - c.y);
  const e = eps * Math.max(1, ab, cd);
  const o1 = cross(a, b, c),
    o2 = cross(a, b, d),
    o3 = cross(c, d, a),
    o4 = cross(c, d, b);
  return !((o1 > e && o2 > e) || (o1 < -e && o2 < -e) || (o3 > e && o4 > e) || (o3 < -e && o4 < -e));
}

function selfIntersects(points: CadPoint[]): boolean {
  for (let i = 0; i < points.length; i++)
    for (let j = i + 1; j < points.length; j++) {
      if (j === i + 1 || (i === 0 && j === points.length - 1)) continue;
      if (segmentsMeet(points[i]!, points[(i + 1) % points.length]!, points[j]!, points[(j + 1) % points.length]!)) return true;
    }
  return false;
}

export function pointInPolygon(point: CadPoint, polygon: CadPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!,
      b = polygon[j]!;
    if (a.y > point.y !== b.y > point.y && point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function loopsMeet(a: CadPoint[], b: CadPoint[]): boolean {
  for (let i = 0; i < a.length; i++)
    for (let j = 0; j < b.length; j++) {
      if (segmentsMeet(a[i]!, a[(i + 1) % a.length]!, b[j]!, b[(j + 1) % b.length]!)) return true;
    }
  return false;
}

const twoPi = Math.PI * 2;
function arcSweep(start: number, end: number): number {
  const sweep = (((end - start) % twoPi) + twoPi) % twoPi;
  return sweep < 1e-10 ? twoPi : sweep;
}
function circularSegments(radius: number, sweep: number): number {
  const step = 2 * Math.acos(Math.max(-1, 1 - CAD_CHORD_TOLERANCE / radius));
  return Math.max(4, Math.min(4096, Math.ceil(sweep / step)));
}

type Curve = CadLineEntity | CadCircleEntity | CadArcEntity | CadNurbsEntity;
function curveEndpoints(curve: Curve, points: Map<string, CadPointEntity>): CadPoint[] {
  return curveEndpointIds(curve).map(id => points.get(id)!);
}
export function tessellateArc(arc: CadArcEntity, center: CadPoint): CadPoint[] {
  const sweep = arcSweep(arc.startAngle, arc.endAngle);
  const count = circularSegments(arc.radius, sweep);
  return Array.from({ length: count + 1 }, (_, i) => {
    const angle = arc.startAngle + (sweep * i) / count;
    return { x: center.x + arc.radius * Math.cos(angle), y: center.y + arc.radius * Math.sin(angle) };
  });
}

/** Solve-independent profile evaluation. Invalid contours are never partially handed to CAM. */
/** The line a thin board is drawn as, in its sketch, or why there isn't one. */
export function cadThinLine(part: CadPart): { a: CadPoint; b: CadPoint; id: string } | { error: string } {
  const curves = part.sketch.entities.filter(e => e.type !== 'point' && !e.construction);
  const line = curves[0];
  if (curves.length !== 1 || line?.type !== 'line') return { error: 'Draw one straight line where the board’s edge sits.' };
  const at = (id: string) => part.sketch.entities.find((e): e is CadPointEntity => e.type === 'point' && e.id === id);
  const a = at(line.startId),
    b = at(line.endId);
  if (!a || !b || distance(a, b) < CAD_GEOMETRY_TOLERANCE) return { error: 'The board’s line needs some length.' };
  return { a, b, id: line.id };
}

export function evaluateCadPart(part: CadPart): { part?: EvaluatedCadPart; diagnostics: CadDiagnostic[] } {
  // A Revolve: the profile as it is, turned about its axis line.
  if (part.revolve) {
    const { revolve, ...plain } = part;
    // Nothing picked yet, it says what it needs on its row.
    if (part.regions && !part.regions.length)
      return {
        diagnostics: [
          { code: 'revolve', severity: 'error', partId: part.id, message: `${part.name}: Select faces or sketch regions to revolve.` },
        ],
      };
    const made = evaluateCadPart(plain);
    if (!made.part) return made;
    // A Revolve that can't be made makes nothing, rather than its profile extruded.
    const fail = (message: string) => ({
      diagnostics: [
        ...made.diagnostics,
        { code: 'revolve', severity: 'error' as const, partId: part.id, message: `${part.name}: ${message}` },
      ],
    });
    const line = part.sketch.entities.find(entity => entity.id === revolve.axis);
    const at = (id: string) => part.sketch.entities.find(entity => entity.id === id) as CadPoint | undefined;
    // A part's edge as the axis comes as worked out where the sketch is; a sketch line as drawn.
    const a = revolve.axisEdge ? revolve.axisLine?.a : line?.type === 'line' ? at(line.startId) : undefined,
      b = revolve.axisEdge ? revolve.axisLine?.b : line?.type === 'line' ? at(line.endId) : undefined;
    if (revolve.axisEdge && (!a || !b)) return fail('Its revolve axis must be an edge lying in the sketch’s plane.');
    if (!a || !b) return fail(revolve.axis ? 'Its revolve axis is gone.' : 'Select a revolve axis.');
    // An angle goes round as far as it says modulo a full turn, and none at all is all the way round, as the reference
    // takes them.
    const turned = ((revolve.degrees % 360) + 360) % 360 || 360;
    const degrees = revolve.type === 'full' ? 360 : turned;
    const axis = { origin: { x: a.x, y: a.y }, direction: { x: b.x - a.x, y: b.y - a.y } };
    // A profile reaching across the axis would turn through itself.
    const length = Math.hypot(axis.direction.x, axis.direction.y);
    const side = (p: CadPoint) => ((p.x - a.x) * axis.direction.y - (p.y - a.y) * axis.direction.x) / length;
    const sides = [made.part.outline, ...made.part.holes].flat().map(side);
    if (sides.some(value => value > 1e-6) && sides.some(value => value < -1e-6))
      return fail('Revolve would create self-intersecting part.');
    return {
      ...made,
      part: {
        ...made.part,
        revolve: {
          axis,
          degrees,
          startDegrees: revolve.type === 'symmetric' ? -degrees / 2 : 0,
          // The kernel turns toward the sketch's normal; the reference turns the right-hand way about the axis line, from
          // its start to its end, which is the other way.
          opposite: !revolve.opposite,
        },
      },
    };
  }
  // Extruded at a slant, or drafted: the profile as it is, swept along the slant to its height, then drafted.
  const drafted = part.drafts?.some(draft => !draft.suppressed);
  if (part.slant || drafted) {
    const { slant, direction: _direction, drafts: _drafts, ...square } = part;
    const made = evaluateCadPart(square);
    if (!made.part) return made;
    const shape = slant ? { ...made.part, slant, thickness: slant[2] } : made.part;
    if (!drafted) return { ...made, part: shape };
    const solid = draftedSolid(part, shape);
    if ('problem' in solid) return { ...made, part: shape, diagnostics: [...made.diagnostics, solid.problem] };
    return { ...made, part: { ...shape, convex: solid.planes } };
  }
  // Mirror › Add steps come after everything else on the part: what's made, rounded, is joined with its mirror image.
  if (part.mirrorJoins?.length) {
    const { mirrorJoins: _joins, ...plain } = part;
    return withMirrorJoins(part, evaluateCadPart(plain));
  }
  // Fillet steps round the part's corners where it's made, leaving its sketch as drawn.
  if (part.fillets?.length) {
    const filleted = withEdgeFillets(part);
    const made = evaluateCadPart(filleted.part);
    return { ...made, diagnostics: [...filleted.diagnostics, ...made.diagnostics] };
  }
  if (part.thin) {
    // A thin board, flat as it's cut: as long as its line and as wide as its depth.
    const line = cadThinLine(part);
    if ('error' in line) return { diagnostics: [{ code: 'thin-profile', message: line.error, severity: 'error', partId: part.id }] };
    const length = distance(line.a, line.b),
      depth = part.thin.depth;
    const outline = [
      { x: 0, y: 0 },
      { x: length, y: 0 },
      { x: length, y: depth },
      { x: 0, y: depth },
    ];
    return {
      part: {
        partId: part.id,
        name: part.name,
        thickness: part.thickness,
        outline,
        holes: [],
        loops: [{ id: `${part.id}:profile:${line.id}`, entityIds: [line.id], points: outline, kind: 'outer' }],
      },
      diagnostics: [],
    };
  }
  if (part.regions) {
    const made = regionProfile(part as CadPart & { regions: string[] });
    if (!part.thinWall || !made.part) return made;
    const walled = thinWallShape(part, made.part);
    return { part: walled.part, diagnostics: [...made.diagnostics, ...walled.diagnostics] };
  }
  const diagnostics: CadDiagnostic[] = [];
  const error = (code: string, message: string, entityIds?: string[]) =>
    diagnostics.push({ code, message, severity: 'error', partId: part.id, entityIds });
  const points = new Map(part.sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));
  const equivalent = pointEquivalence(part.sketch.constraints);
  const curves = part.sketch.entities.filter(e => e.type !== 'point' && !e.construction);
  const loops: EvaluatedCadLoop[] = [];
  const loopId = (ids: string[]) => `${part.id}:profile:${[...ids].sort().join(':')}`;
  const point = (id: string) => points.get(id);
  type Edge = { id: string; a: number; b: number; points: CadPoint[] };
  const nodes: CadPoint[] = [];
  const node = (p: CadPoint) => {
    const index = nodes.findIndex(n => distance(n, p) < CAD_GEOMETRY_TOLERANCE);
    if (index >= 0) return index;
    nodes.push(p);
    return nodes.length - 1;
  };
  const edges: Edge[] = [];
  for (const e of curves) {
    if (e.type === 'circle') {
      const center = point(e.centerId);
      if (!center) {
        error('missing-point', 'A circle is missing its center.', [e.id]);
        continue;
      }
      const count = 4 * Math.ceil(Math.max(24, circularSegments(e.radius, twoPi)) / 4);
      const polygon = Array.from({ length: count }, (_, i) => ({
        x: center.x + e.radius * Math.cos((i * twoPi) / count),
        y: center.y + e.radius * Math.sin((i * twoPi) / count),
      }));
      loops.push({ id: loopId([e.id]), entityIds: [e.id], points: polygon, kind: 'hole' });
    } else if (isNurbsCurve(e)) {
      try {
        const path = tessellateCurve(e, points, CAD_CHORD_TOLERANCE);
        if (e.type === 'ellipse' || (e.type === 'spline' && e.closed)) {
          if (distance(path[0]!, path.at(-1)!) > CAD_GEOMETRY_TOLERANCE) {
            error('invalid-curve', 'A closed spline must meet its start.', [e.id]);
            continue;
          }
          loops.push({ id: loopId([e.id]), entityIds: [e.id], points: path.slice(0, -1), kind: 'hole' });
        } else {
          const a = point(e.startId),
            b = point(e.endId);
          if (!a || !b || distance(path[0]!, a) > CAD_GEOMETRY_TOLERANCE || distance(path.at(-1)!, b) > CAD_GEOMETRY_TOLERANCE) {
            error('invalid-curve-endpoints', 'Solve the curve so its endpoints match the source points.', [e.id]);
            continue;
          }
          path[0] = a;
          path[path.length - 1] = b;
          edges.push({ id: e.id, a: node(a), b: node(b), points: path });
        }
      } catch {
        error('invalid-curve', 'This curve cannot be exported at the required accuracy.', [e.id]);
      }
    } else if (e.type === 'line' || e.type === 'arc') {
      const a = point(e.startId),
        b = point(e.endId);
      if (!a || !b) {
        error('missing-point', 'A curve is missing an endpoint.', [e.id]);
        continue;
      }
      if (distance(a, b) < CAD_GEOMETRY_TOLERANCE) {
        error('zero-length', 'A cut curve has coincident endpoints.', [e.id]);
        continue;
      }
      if (e.type === 'arc') {
        const center = point(e.centerId);
        if (!center) {
          error('missing-point', 'An arc is missing its center.', [e.id]);
          continue;
        }
        const path = tessellateArc(e, center);
        if (distance(path[0]!, a) > CAD_GEOMETRY_TOLERANCE || distance(path[path.length - 1]!, b) > CAD_GEOMETRY_TOLERANCE) {
          error('invalid-arc-endpoints', 'Solve the arc so its endpoints lie on the circular curve.', [e.id]);
          continue;
        }
        // Use the common solved endpoints exactly so tessellation cannot open a loop.
        path[0] = a;
        path[path.length - 1] = b;
        edges.push({ id: e.id, a: node(a), b: node(b), points: path });
      } else edges.push({ id: e.id, a: node(a), b: node(b), points: [a, b] });
    }
  }
  const adjacency = new Map<number, Edge[]>();
  for (const e of edges) for (const n of [e.a, e.b]) adjacency.set(n, [...(adjacency.get(n) ?? []), e]);
  for (const es of adjacency.values())
    if (es.length !== 2)
      error(
        es.length < 2 ? 'open-profile' : 'ambiguous-profile',
        es.length < 2 ? 'Close every cut contour before preparing CAM.' : 'Cut contours cannot branch or touch at a vertex.',
        es.map(e => e.id)
      );
  const analyticCurves = curves.filter((e): e is Curve => e.type !== 'point');
  if (!diagnostics.length)
    for (let i = 0; i < analyticCurves.length; i++)
      for (let j = i + 1; j < analyticCurves.length; j++) {
        const a = analyticCurves[i]!,
          b = analyticCurves[j]!;
        // Polygon topology below classifies line-only self-intersections.
        if (a.type === 'line' && b.type === 'line') continue;
        const aEnds = curveEndpoints(a, points),
          bEnds = curveEndpoints(b, points);
        let contacts: CadPoint[];
        let overlap = false;
        try {
          const result = curveContacts(a, b, points, CAD_GEOMETRY_TOLERANCE);
          contacts = result.points;
          overlap = result.overlap;
        } catch {
          error('curve-complexity', 'These curves need simpler geometry before safe cutting.', [a.id, b.id]);
          continue;
        }
        const illegal = contacts.some(
          p =>
            !(
              aEnds.some(end => distance(end, p) < CAD_GEOMETRY_TOLERANCE) && bEnds.some(end => distance(end, p) < CAD_GEOMETRY_TOLERANCE)
            ) && !isNumericalJoinedEndpointContact(a, b, p, points, equivalent, CAD_GEOMETRY_TOLERANCE)
        );
        if (illegal || overlap)
          error('intersecting-profiles', 'Cut curves cannot cross or touch except at their joined endpoints.', [a.id, b.id]);
      }
  if (diagnostics.length) return { diagnostics };
  const unused = new Set(edges.map(e => e.id));
  for (const seed of edges) {
    if (!unused.has(seed.id)) continue;
    const polygon: CadPoint[] = [];
    const ids: string[] = [];
    let edge = seed,
      currentNode = seed.a;
    while (unused.has(edge.id)) {
      unused.delete(edge.id);
      ids.push(edge.id);
      const forward = edge.a === currentNode;
      const path = forward ? edge.points : [...edge.points].reverse();
      polygon.push(...path.slice(0, -1));
      currentNode = forward ? edge.b : edge.a;
      if (currentNode === seed.a) break;
      const next = adjacency.get(currentNode)?.find(candidate => unused.has(candidate.id));
      if (!next) {
        error('open-profile', 'This contour is not closed.', ids);
        break;
      }
      edge = next;
    }
    loops.push({ id: loopId(ids), entityIds: ids, points: polygon, kind: 'hole' });
  }
  if (!loops.length) error('empty-sketch', 'Draw a closed profile to create this flat part.');
  for (const loop of loops) {
    if (loop.points.length < 3 || Math.abs(polygonArea(loop.points)) < CAD_GEOMETRY_TOLERANCE)
      error('degenerate-profile', 'A cut contour needs a nonzero enclosed area.', loop.entityIds);
    if (selfIntersects(loop.points)) error('self-intersection', 'A cut contour crosses or touches itself.', loop.entityIds);
  }
  for (let i = 0; i < loops.length; i++)
    for (let j = i + 1; j < loops.length; j++) {
      if (loopsMeet(loops[i]!.points, loops[j]!.points))
        error('intersecting-profiles', 'Cut contours cannot cross or touch.', [...loops[i]!.entityIds, ...loops[j]!.entityIds]);
    }
  const sorted = [...loops].sort((a, b) => Math.abs(polygonArea(b.points)) - Math.abs(polygonArea(a.points)));
  const outer = sorted[0];
  if (outer) {
    outer.kind = 'outer';
    for (const hole of sorted.slice(1)) {
      if (!pointInPolygon(hole.points[0]!, outer.points))
        error('disconnected-profile', 'Use a separate part for each disconnected outline.', hole.entityIds);
      for (const other of sorted.slice(1))
        if (other !== hole && pointInPolygon(hole.points[0]!, other.points))
          error('nested-island', 'Nested solid islands need a separate part.', hole.entityIds);
    }
  }
  if (diagnostics.length || !outer) return { diagnostics };
  for (const loop of sorted) {
    const shouldBePositive = loop.kind === 'outer';
    if (polygonArea(loop.points) > 0 !== shouldBePositive) loop.points.reverse();
  }
  return {
    part: {
      partId: part.id,
      name: part.name,
      thickness: part.thickness,
      outline: outer.points,
      holes: sorted.slice(1).map(loop => loop.points),
      loops: sorted,
    },
    diagnostics,
  };
}
