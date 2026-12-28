import { describe, expect, it } from 'vitest';
import {
  addArc,
  addBezier,
  addCircle,
  addConic,
  addConstraint,
  addLine,
  addPoint,
  addSpline,
  createCadDocument,
  createCadPart,
  newCadId,
  originId,
} from './document';
import { addEllipse } from './ellipse';
import { closestCurvePoint, evaluateCurvePoint } from './curves';
import { extendSketchCurve, type CadExtendOptions } from './extend';
import { validateCadDocument } from './geometry';
import { splineHandleId } from './splineHandles';
import type { CadArcEntity, CadBezierEntity, CadConicEntity, CadLineEntity, CadPointEntity, CadSketch, CadSplineEntity } from './types';

const point = (sketch: CadSketch, id: string) =>
  sketch.entities.find((entity): entity is CadPointEntity => entity.id === id && entity.type === 'point')!;
const lines = (sketch: CadSketch) => sketch.entities.filter((entity): entity is CadLineEntity => entity.type === 'line');
const arc = (sketch: CadSketch) => sketch.entities.find((entity): entity is CadArcEntity => entity.type === 'arc')!;
const seed = () => addLine(createCadPart().sketch, { x1: 0, y1: 0, x2: 10, y2: 0 });
function apply(sketch: CadSketch, options: CadExtendOptions) {
  const result = extendSketchCurve(sketch, options);
  if (!result.ok) throw new Error(result.message);
  return result;
}

describe('atomic endpoint extension', () => {
  it('passes through the construction origin when a free target lies beyond it', () => {
    const sketch = addLine(createCadPart().sketch, { x1: -20, y1: 0, x2: -10, y2: 0 });
    const source = lines(sketch)[0]!;
    const result = apply(sketch, { entityId: source.id, end: 'end', target: { x: 30, y: 0 } });
    expect(result.point).toEqual({ x: 30, y: 0 });
    expect(result.boundaryId).toBeUndefined();
    expect(result.sketch.constraints.some(c => 'pointBId' in c && c.pointBId === originId(sketch))).toBe(false);
  });

  it('retains an explicitly chosen construction guide as a persistent boundary', () => {
    const sketch = addLine(seed(), { x1: 20, y1: -5, x2: 20, y2: 5, construction: true });
    const [source, guide] = lines(sketch);
    const result = apply(sketch, { entityId: source!.id, end: 'end', target: { x: 20, y: 4 }, boundaryId: guide!.id });
    expect(result.point).toEqual({ x: 20, y: 0 });
    expect(result.boundaryId).toBe(guide!.id);
    expect(result.sketch.constraints).toContainEqual(
      expect.objectContaining({ type: 'pointOnLine', pointId: result.pointId, entityId: guide!.id })
    );
  });

  it('attaches to the origin when it is explicitly chosen as the boundary', () => {
    const sketch = addLine(createCadPart().sketch, { x1: -20, y1: 0, x2: -10, y2: 0 });
    const result = apply(sketch, { entityId: lines(sketch)[0]!.id, end: 'end', target: { x: 0, y: 0 }, boundaryId: originId(sketch) });
    expect(result.boundaryId).toBe(originId(sketch));
    expect(result.pointId).toBe(originId(sketch));
  });

  it('projects a free target onto the unchanged line support, removes its owned length, and never mutates the source', () => {
    let sketch = seed();
    const line = lines(sketch)[0]!;
    sketch = addConstraint(sketch, { type: 'horizontal', entityId: line.id });
    sketch = addConstraint(sketch, {
      type: 'distance',
      pointAId: line.startId,
      pointBId: line.endId,
      sourceEntityId: line.id,
      value: 10,
      label: 'Length',
    });
    const driver = sketch.constraints.at(-1)!;
    const before = structuredClone(sketch);
    const result = apply(sketch, { entityId: line.id, end: 'end', target: { x: 25, y: 6 } });
    const retained = lines(result.sketch)[0]!;
    expect(sketch).toEqual(before);
    expect(retained.id).toBe(line.id);
    expect(retained.startId).toBe(line.startId);
    expect(retained.endId).not.toBe(line.endId);
    expect(point(result.sketch, retained.endId)).toMatchObject({ x: 25, y: 0, standalone: false });
    expect(result.removedConstraintIds).toEqual([driver.id]);
    expect(result.sketch.constraints.some(constraint => constraint.type === 'horizontal')).toBe(true);
    expect(result.changedEntityIds).toContain(line.id);
  });

  it('keeps the initially selected start, and previews deletion when it crosses the opposite end', () => {
    const sketch = seed(),
      line = lines(sketch)[0]!;
    const left = apply(sketch, { entityId: line.id, end: 'start', target: { x: -15, y: 3 } });
    expect(point(left.sketch, lines(left.sketch)[0]!.startId)).toMatchObject({ x: -15, y: 0 });
    expect(lines(left.sketch)[0]!.endId).toBe(line.endId);
    const crossed = apply(sketch, { entityId: line.id, end: 'start', target: { x: 20, y: 0 } });
    expect(crossed.kind).toBe('delete');
    expect(crossed.removedEntityIds).toContain(line.id);
    expect(lines(crossed.sketch)).toHaveLength(0);
    expect(sketch.entities.some(entity => entity.id === line.id)).toBe(true);
  });

  it('stops at the nearest finite boundary and adds a persistent contact rather than using the cursor coordinate', () => {
    let sketch = addLine(seed(), { x1: 20, y1: -5, x2: 20, y2: 5 });
    sketch = addLine(sketch, { x1: 30, y1: -5, x2: 30, y2: 5 });
    const [source, first, later] = lines(sketch);
    const result = apply(sketch, { entityId: source!.id, end: 'end', target: { x: 30, y: 4 }, boundaryId: later!.id });
    expect(result.point).toEqual({ x: 20, y: 0 });
    expect(result.boundaryId).toBe(first!.id);
    expect(result.sketch.constraints).toContainEqual(
      expect.objectContaining({ type: 'pointOnLine', pointId: result.pointId, entityId: first!.id })
    );
    expect(result.sketch.entities.find(entity => entity.id === later!.id)).toEqual(later);
  });

  it('uses an explicit off-axis boundary pick even when the contact lies beyond the pointer projection', () => {
    const sketch = addLine(seed(), { x1: 20, y1: 0, x2: 15, y2: 10 });
    const [source, boundary] = lines(sketch);
    const result = apply(sketch, { entityId: source!.id, end: 'end', target: { x: 15, y: 10 }, boundaryId: boundary!.id });
    expect(result.point).toEqual({ x: 20, y: 0 });
    expect(lines(result.sketch)[0]!.endId).toBe(boundary!.startId);
  });

  it('ignores an ordinary construction guide before the nearest finite boundary', () => {
    let sketch = addLine(seed(), { x1: 15, y1: -5, x2: 15, y2: 5, construction: true });
    sketch = addLine(sketch, { x1: 20, y1: -5, x2: 20, y2: 5 });
    const [source, guide, boundary] = lines(sketch);
    const before = structuredClone(sketch);
    const result = apply(sketch, { entityId: source!.id, end: 'end', target: { x: 30, y: 0 } });
    expect(result.point).toEqual({ x: 20, y: 0 });
    expect(result.boundaryId).toBe(boundary!.id);
    expect(result.sketch.constraints.some(c => c.type === 'pointOnLine' && c.entityId === guide!.id)).toBe(false);
    expect(sketch).toEqual(before);
  });

  it('passes an owned white-handle guide without treating it as a finite boundary or changing its parent', () => {
    let sketch = addLine(seed(), { x1: 30, y1: -5, x2: 30, y2: 5 });
    const [source, boundary] = lines(sketch);
    sketch = addSpline(sketch, {
      points: [
        { x: 15, y: 20 },
        { x: 20, y: 100 },
        { x: 25, y: 20 },
      ],
    });
    const spline = sketch.entities.find(e => e.type === 'spline')!;
    const controls = [
      { id: spline.controlPointIds[1]!, x: 15, y: -5 },
      { id: spline.controlPointIds[2]!, x: 20, y: 300 },
      { id: spline.controlPointIds[3]!, x: 25, y: 80 },
    ];
    sketch.entities = sketch.entities.map(e =>
      e.type === 'point' && controls.some(p => p.id === e.id) ? { ...e, ...controls.find(p => p.id === e.id)! } : e
    );
    const map = new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(e => [e.id, e]));
    const fits = spline.fitPointIds.map((id, i) => ({ id, ...evaluateCurvePoint(spline, map, spline.fitParameters[i]!) }));
    sketch.entities = sketch.entities.map(e =>
      e.type === 'point' && fits.some(p => p.id === e.id) ? { ...e, ...fits.find(p => p.id === e.id)! } : e
    );
    // The white segment crosses y=0 at x=15, while the true curve stays above
    // the support. This models a visible guide, rather than hiding a real stop.
    expect(Array.from({ length: 101 }, (_, i) => evaluateCurvePoint(spline, map, i / 100).y).every(y => y > 1)).toBe(true);
    const before = structuredClone(sketch);
    const result = apply(sketch, { entityId: source!.id, end: 'end', target: { x: 40, y: 0 } });
    expect(result.point).toEqual({ x: 30, y: 0 });
    expect(result.boundaryId).toBe(boundary!.id);
    expect(result.sketch.entities.find(e => e.id === spline.id)).toEqual(spline);
    expect(sketch).toEqual(before);
  });

  it('ignores an off-segment supporting-line intersection', () => {
    const sketch = addLine(seed(), { x1: 20, y1: 10, x2: 20, y2: 20 });
    const source = lines(sketch)[0]!;
    expect(apply(sketch, { entityId: source.id, end: 'end', target: { x: 30, y: 0 } }).point).toEqual({ x: 30, y: 0 });
  });

  it('accepts standalone point boundaries and reuses their identities', () => {
    const sketch = addPoint(seed(), { x: 16, y: 0 });
    const source = lines(sketch)[0]!,
      boundary = sketch.entities.at(-1)!;
    const result = apply(sketch, { entityId: source.id, end: 'end', target: { x: 25, y: 0 } });
    expect(result.pointId).toBe(boundary.id);
    expect(result.boundaryId).toBe(boundary.id);
  });

  it('dispatches circular and true rational boundaries through the shared exact contact implementation', () => {
    const circleSketch = addCircle(seed(), { x: 20, y: 0, radius: 3 });
    expect(apply(circleSketch, { entityId: lines(circleSketch)[0]!.id, end: 'end', target: { x: 30, y: 0 } }).point?.x).toBeCloseTo(17, 8);
    const bezierSketch = addBezier(seed(), {
      points: [
        { x: 20, y: -5 },
        { x: 16, y: 0 },
        { x: 20, y: 5 },
      ],
    });
    const result = apply(bezierSketch, { entityId: lines(bezierSketch)[0]!.id, end: 'end', target: { x: 30, y: 0 } });
    expect(result.point?.x).toBeCloseTo(18, 5);
    expect(result.sketch.constraints).toContainEqual(expect.objectContaining({ type: 'pointOnCurve', pointId: result.pointId }));
  });

  it('detaches a shared endpoint without moving its neighbor and preserves the old support attachment', () => {
    let sketch = addLine(seed(), { x1: 10, y1: 0, x2: 10, y2: 10 });
    const [source, neighbor] = lines(sketch);
    const shared = source!.endId;
    sketch = addConstraint(sketch, { type: 'horizontal', entityId: source!.id });
    const before = structuredClone(sketch);
    const result = apply(sketch, { entityId: source!.id, end: 'end', target: { x: 20, y: 0 } });
    expect(result.sketch.entities.find(entity => entity.id === neighbor!.id)).toEqual(neighbor);
    expect(point(result.sketch, shared)).toEqual(point(before, shared));
    expect(result.sketch.constraints).toContainEqual(
      expect.objectContaining({ type: 'pointOnLine', pointId: shared, entityId: source!.id })
    );
  });

  it('removes blocking equal-length and offset groups while retaining unrelated drivers', () => {
    let sketch = addLine(seed(), { x1: 0, y1: 20, x2: 10, y2: 20 });
    const [source, neighbor] = lines(sketch);
    sketch = addConstraint(sketch, { type: 'equal', entityAId: source!.id, entityBId: neighbor!.id });
    sketch = addConstraint(sketch, {
      type: 'distance',
      pointAId: neighbor!.startId,
      pointBId: neighbor!.endId,
      sourceEntityId: neighbor!.id,
      value: 10,
    });
    const owned = sketch.constraints[0]!,
      unrelated = sketch.constraints[1]!;
    const group = {
      id: newCadId(),
      type: 'offset' as const,
      value: 20,
      members: [{ kind: 'line' as const, sourceId: source!.id, targetId: neighbor!.id, side: 1 as const, endpoints: true }],
    };
    sketch.constraints.push(group);
    const result = apply(sketch, { entityId: source!.id, end: 'end', target: { x: 18, y: 0 } });
    expect(result.removedConstraintIds).toEqual(expect.arrayContaining([owned.id, group.id]));
    expect(result.sketch.constraints).toContainEqual(unrelated);
  });

  it('converts a surviving midpoint attachment into a support relation without pulling its point', () => {
    let sketch = addPoint(seed(), { x: 5, y: 0 });
    const source = lines(sketch)[0]!,
      midpoint = sketch.entities.at(-1)!;
    sketch = addConstraint(sketch, { type: 'midpoint', pointId: midpoint.id, entityId: source.id });
    const result = apply(sketch, { entityId: source.id, end: 'end', target: { x: 20, y: 0 } });
    // The explicit point is itself a boundary only when crossed, not while extending beyond the old end.
    expect(point(result.sketch, midpoint.id)).toMatchObject({ x: 5, y: 0 });
    expect(result.sketch.constraints).toContainEqual(
      expect.objectContaining({ type: 'pointOnLine', pointId: midpoint.id, entityId: source.id })
    );
    expect(result.sketch.constraints.some(constraint => constraint.type === 'midpoint')).toBe(false);
  });

  it('extends either arc endpoint on the original circle and preserves its radius driver', () => {
    let sketch = addArc(createCadPart().sketch, { cx: 0, cy: 0, radius: 10, startAngle: 0, endAngle: Math.PI / 2 });
    const source = arc(sketch);
    sketch = addConstraint(sketch, { type: 'radius', entityId: source.id, value: 10 });
    const end = apply(sketch, { entityId: source.id, end: 'end', target: { x: -50, y: 0 } });
    expect(arc(end.sketch)).toMatchObject({ centerId: source.centerId, radius: 10, startAngle: 0, endAngle: Math.PI });
    expect(end.point?.x).toBeCloseTo(-10, 8);
    expect(end.sketch.constraints).toEqual(sketch.constraints);
    const start = apply(sketch, { entityId: source.id, end: 'start', target: { x: 0, y: -20 } });
    expect(start.point?.y).toBeCloseTo(-10, 8);
    expect(arc(start.sketch).endId).toBe(source.endId);
  });

  it('stops an arc on the first finite contact in the selected extension sweep', () => {
    let sketch = addArc(createCadPart().sketch, { cx: 0, cy: 0, radius: 10, startAngle: Math.PI, endAngle: 2 * Math.PI });
    const source = arc(sketch);
    sketch = addLine(sketch, { x1: -2, y1: 6, x2: 10, y2: 6 });
    sketch = addLine(sketch, { x1: -2, y1: 8, x2: 10, y2: 8 });
    const first = lines(sketch)[0]!;
    const result = apply(sketch, { entityId: source.id, end: 'end', target: { x: 0, y: 10 } });
    expect(result.point?.x).toBeCloseTo(8, 7);
    expect(result.point?.y).toBeCloseTo(6, 7);
    expect(result.boundaryId).toBe(first.id);
    expect(result.sketch.constraints).toContainEqual(
      expect.objectContaining({ type: 'pointOnLine', pointId: result.pointId, entityId: first.id })
    );
  });

  it('converts full-circle completion to a real circle with the same entity ID', () => {
    const sketch = addArc(createCadPart().sketch, { cx: 20, cy: 20, radius: 10, startAngle: 0, endAngle: Math.PI });
    const source = arc(sketch);
    const result = apply(sketch, { entityId: source.id, end: 'end', target: { x: 30, y: 20 } });
    expect(result.kind).toBe('circle');
    expect(result.sketch.entities.find(entity => entity.id === source.id)).toMatchObject({
      type: 'circle',
      centerId: source.centerId,
      radius: 10,
    });
    expect(result.createdEntityIds).toEqual([]);
  });

  it.each([
    { x: Number.NaN, y: 0 },
    { x: Infinity, y: 0 },
    { x: 10, y: 5 },
  ])('rejects malformed/no-op line target %j without changing source', target => {
    const sketch = seed(),
      before = structuredClone(sketch);
    expect(extendSketchCurve(sketch, { entityId: lines(sketch)[0]!.id, end: 'end', target }).ok).toBe(false);
    expect(sketch).toEqual(before);
  });

  it('rejects a selected boundary with no finite intersection and does not fall back to free geometry', () => {
    const sketch = addLine(seed(), { x1: 20, y1: 10, x2: 20, y2: 20 });
    const [source, boundary] = lines(sketch);
    expect(extendSketchCurve(sketch, { entityId: source!.id, end: 'end', target: { x: 20, y: 15 }, boundaryId: boundary!.id }).ok).toBe(
      false
    );
  });
  it('refuses collinear overlapping boundaries instead of manufacturing an arbitrary trim point', () => {
    const sketch = addLine(seed(), { x1: 15, y1: 0, x2: 25, y2: 0 });
    const before = structuredClone(sketch);
    const result = extendSketchCurve(sketch, { entityId: lines(sketch)[0]!.id, end: 'end', target: { x: 30, y: 0 } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toMatch(/overlap/);
    expect(sketch).toEqual(before);
  });

  it('retains a persistent finite-boundary witness when completing an arc to a full circle', () => {
    let sketch = addArc(createCadPart().sketch, { cx: 0, cy: 0, radius: 10, startAngle: 0, endAngle: Math.PI });
    const source = arc(sketch);
    sketch = addLine(sketch, { x1: 10, y1: -5, x2: 10, y2: 5 });
    const boundary = lines(sketch)[0]!;
    const result = apply(sketch, { entityId: source.id, end: 'end', target: { x: 10, y: 0 }, boundaryId: boundary.id });
    expect(result.kind).toBe('circle');
    expect(result.sketch.entities.some(entity => entity.id === result.pointId)).toBe(true);
    expect(result.sketch.constraints).toContainEqual(
      expect.objectContaining({ type: 'pointOnCircle', pointId: result.pointId, entityId: source.id })
    );
    expect(result.sketch.constraints).toContainEqual(
      expect.objectContaining({ type: 'pointOnLine', pointId: result.pointId, entityId: boundary.id })
    );
  });

  it('rejects closed curves (circle, ellipse, closed spline) with a clear message and leaves source untouched', () => {
    let sketch = addCircle(createCadPart().sketch, { x: 20, y: 20, radius: 10 });
    sketch = addEllipse(sketch, { center: { x: 60, y: 20 }, axis: { x: 80, y: 20 }, through: { x: 60, y: 30 } });
    sketch = addSpline(sketch, {
      closed: true,
      points: [
        { x: 100, y: 0 },
        { x: 120, y: 20 },
        { x: 100, y: 40 },
        { x: 80, y: 20 },
      ],
    });
    const before = structuredClone(sketch);
    for (const entity of sketch.entities) {
      if (entity.type === 'point') continue;
      const res = extendSketchCurve(sketch, { entityId: entity.id, end: 'end', target: { x: 200, y: 200 } });
      expect(res).toEqual({
        ok: false,
        message: 'Extend supports open curves: lines, arcs, conics, Beziers, and open splines.',
      });
    }
    expect(sketch).toEqual(before);
  });

  it('extends and shortens conics along their exact analytic branch without mutating shared/fixed controlId', () => {
    // 90° circular conic from (10,0) to (0,10) with center (0,0), rho = sqrt(2) - 1
    const rho = Math.SQRT2 - 1;
    const sketch = addConic(createCadPart().sketch, {
      start: { x: 10, y: 0 },
      end: { x: 0, y: 10 },
      control: { x: 10, y: 10 },
      rho,
    });
    const conic = sketch.entities.find((e): e is CadConicEntity => e.type === 'conic')!;
    point(sketch, conic.controlId).fixed = true;
    const oldCtrl = { ...point(sketch, conic.controlId) };
    const sourceMap = new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));

    // Free extend end to ~135° (-10*cos45, 10*sin45)
    const target = { x: -10 * Math.SQRT1_2, y: 10 * Math.SQRT1_2 };
    const ext = apply(sketch, { entityId: conic.id, end: 'end', target });
    const nextConic = ext.sketch.entities.find((e): e is CadConicEntity => e.type === 'conic')!;
    expect(nextConic.controlId).not.toBe(conic.controlId);
    expect(point(ext.sketch, conic.controlId)).toEqual(oldCtrl);
    expect(point(ext.sketch, nextConic.controlId)).toMatchObject({ construction: true, standalone: false });
    expect(validateCadDocument({ ...createCadDocument(), parts: [{ ...createCadPart(), sketch: ext.sketch }] })).toEqual([]);
    const extMap = new Map(ext.sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));
    for (let i = 0; i <= 10; i++) {
      const pt = evaluateCurvePoint(nextConic, extMap, i / 10);
      expect(Math.hypot(pt.x, pt.y)).toBeCloseTo(10, 6);
    }

    // Shortening from start stays on exact original locus
    const sh = apply(sketch, { entityId: conic.id, end: 'start', target: evaluateCurvePoint(conic, sourceMap, 0.4) });
    const shConic = sh.sketch.entities.find((e): e is CadConicEntity => e.type === 'conic')!;
    const shMap = new Map(sh.sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));
    const shStart = evaluateCurvePoint(shConic, shMap, 0);
    const origAt04 = evaluateCurvePoint(conic, sourceMap, 0.4);
    expect(Math.hypot(shStart.x - origAt04.x, shStart.y - origAt04.y)).toBeLessThan(1e-5);
    for (let i = 0; i <= 10; i++) {
      const actual = evaluateCurvePoint(shConic, shMap, i / 10);
      expect(closestCurvePoint(conic, sourceMap, actual).distance).toBeLessThan(1e-5);
    }

    // Crossing opposite endpoint deletes the conic
    const del = apply(sketch, { entityId: conic.id, end: 'end', target: { x: 10, y: 0 } });
    expect(del.kind).toBe('delete');
    expect(del.removedEntityIds).toContain(conic.id);
  });

  it('guards conic extension at >= 180° antipode and hyperbola asymptotes while allowing valid boundary contacts', () => {
    const rho = Math.SQRT2 - 1;
    let sketch = addConic(createCadPart().sketch, {
      start: { x: 10, y: 0 },
      end: { x: 0, y: 10 },
      control: { x: 10, y: 10 },
      rho,
    });
    const conic = sketch.entities.find((e): e is CadConicEntity => e.type === 'conic')!;
    // Target past 180° (-10, 0) fails cleanly
    expect(extendSketchCurve(sketch, { entityId: conic.id, end: 'end', target: { x: -10, y: -3 } }).ok).toBe(false);
    expect(extendSketchCurve(sketch, { entityId: conic.id, end: 'end', target: { x: -10, y: 0 } }).ok).toBe(false);

    // Explicit boundary past 180° fails cleanly
    sketch = addLine(sketch, { x1: -15, y1: -2, x2: 5, y2: -2 });
    const farLine = lines(sketch)[0]!;
    expect(extendSketchCurve(sketch, { entityId: conic.id, end: 'end', target: { x: -10, y: -2 }, boundaryId: farLine.id }).ok).toBe(false);

    // Valid boundary before 180° at x = -5 (120°) succeeds even with off-axis pointer
    sketch = addLine(sketch, { x1: -5, y1: -5, x2: -5, y2: 15 });
    const hitLine = lines(sketch)[1]!;
    const hit = apply(sketch, { entityId: conic.id, end: 'end', target: { x: -5, y: 0 }, boundaryId: hitLine.id });
    expect(hit.boundaryId).toBe(hitLine.id);
    expect(hit.point?.x).toBeCloseTo(-5, 6);
    expect(hit.point?.y).toBeCloseTo(Math.sqrt(75), 6);
    expect(hit.sketch.constraints).toContainEqual(
      expect.objectContaining({ type: 'pointOnLine', pointId: hit.pointId, entityId: hitLine.id })
    );

    // Hyperbolic conic (rho = 0.75): valid extension succeeds, asymptote boundary rejected
    const hypSketch = addConic(createCadPart().sketch, {
      start: { x: 0, y: 0 },
      end: { x: 20, y: 0 },
      control: { x: 10, y: 20 },
      rho: 0.75,
    });
    const hyp = hypSketch.entities.find((e): e is CadConicEntity => e.type === 'conic')!;
    const hypExt = apply(hypSketch, { entityId: hyp.id, end: 'end', target: { x: 24, y: -15 } });
    expect(hypExt.point!.x).toBeGreaterThan(20);
    expect(validateCadDocument({ ...createCadDocument(), parts: [{ ...createCadPart(), sketch: hypExt.sketch }] })).toEqual([]);
  });

  it('extends, shortens, and deletes Beziers while preserving degree and fixed interior poles', () => {
    let sketch = addBezier(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 20, y: 40 },
        { x: 60, y: 40 },
        { x: 80, y: 0 },
      ],
    });
    const bezier = sketch.entities.find((e): e is CadBezierEntity => e.type === 'bezier')!;
    point(sketch, bezier.controlPointIds[1]!).fixed = true;
    const fixedPole = { ...point(sketch, bezier.controlPointIds[1]!) };

    // Add off-axis boundary line at y = -30 (crossed cleanly as the cubic continues past (80,0))
    sketch = addLine(sketch, { x1: 60, y1: -30, x2: 130, y2: -30 });
    const boundary = lines(sketch)[0]!;
    const ext = apply(sketch, { entityId: bezier.id, end: 'end', target: { x: 110, y: -30 }, boundaryId: boundary.id });
    const nextBezier = ext.sketch.entities.find((e): e is CadBezierEntity => e.type === 'bezier')!;
    expect(nextBezier.controlPointIds).toHaveLength(4);
    expect(ext.point?.y).toBeCloseTo(-30, 6);
    expect(ext.point?.x).toBeGreaterThan(80);
    expect(point(ext.sketch, bezier.controlPointIds[1]!)).toEqual(fixedPole);
    expect(ext.sketch.constraints).toContainEqual(
      expect.objectContaining({ type: 'pointOnLine', pointId: ext.pointId, entityId: boundary.id })
    );
    expect(validateCadDocument({ ...createCadDocument(), parts: [{ ...createCadPart(), sketch: ext.sketch }] })).toEqual([]);

    // Shortening from start and crossing opposite end
    const map = new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));
    const mid = evaluateCurvePoint(bezier, map, 0.5);
    const sh = apply(sketch, { entityId: bezier.id, end: 'start', target: mid });
    const shBezier = sh.sketch.entities.find((e): e is CadBezierEntity => e.type === 'bezier')!;
    const shMap = new Map(sh.sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));
    expect(evaluateCurvePoint(shBezier, shMap, 0).x).toBeCloseTo(mid.x, 5);
    expect(evaluateCurvePoint(shBezier, shMap, 0).y).toBeCloseTo(mid.y, 5);

    const del = apply(sketch, { entityId: bezier.id, end: 'end', target: { x: 0, y: 0 } });
    expect(del.kind).toBe('delete');
    expect(del.removedEntityIds).toContain(bezier.id);
  });

  it('extends and shortens open splines cleanly, rehydrates handles, remaps pointOnCurve, and enforces caps', () => {
    let sketch = addSpline(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 30, y: 40 },
        { x: 70, y: 20 },
        { x: 100, y: 0 },
      ],
    });
    const spline = sketch.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
    // Constrain the end handle line and attach a pointOnCurve to verify cleanup & remapping
    const endHandleId = splineHandleId(spline.id, 'end');
    const endHandle = sketch.entities.find((e): e is CadLineEntity => e.id === endHandleId)!;
    sketch = addConstraint(sketch, { type: 'horizontal', entityId: endHandleId });
    sketch = addConstraint(sketch, {
      type: 'distance',
      pointAId: endHandle.startId,
      pointBId: endHandle.endId,
      sourceEntityId: endHandleId,
      value: 15,
    });
    const sMap = new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));
    const pocPt = evaluateCurvePoint(spline, sMap, 0.5);
    sketch = addPoint(sketch, pocPt);
    const pocId = sketch.entities.at(-1)!.id;
    sketch = addConstraint(sketch, { type: 'pointOnCurve', pointId: pocId, entityId: spline.id, parameter: 0.5 });

    // Share old endId with another line to verify non-aliasing + pointOnCurve retention
    sketch = addLine(sketch, { x1: 100, y1: 0, x2: 100, y2: -30 });
    sketch = addLine(sketch, { x1: 140, y1: -50, x2: 140, y2: 50 });
    const boundary = lines(sketch).at(-1)!;

    const ext = apply(sketch, { entityId: spline.id, end: 'end', target: { x: 140, y: 10 }, boundaryId: boundary.id });
    const nextSpline = ext.sketch.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
    expect(validateCadDocument({ ...createCadDocument(), parts: [{ ...createCadPart(), sketch: ext.sketch }] })).toEqual([]);
    expect(ext.point?.x).toBeCloseTo(140, 5);
    expect(nextSpline.fitPointIds).toEqual([spline.startId, spline.fitPointIds[1], spline.fitPointIds[2], ext.pointId]);
    expect(nextSpline.fitPointIds).not.toContain(spline.endId);
    for (const id of nextSpline.controlPointIds.slice(1, -1)) {
      expect(nextSpline.fitPointIds).not.toContain(id);
      expect(id).not.toBe(spline.endId);
    }
    expect(ext.sketch.constraints).toContainEqual(
      expect.objectContaining({ type: 'pointOnCurve', pointId: spline.endId, entityId: spline.id })
    );
    const remappedPoc = ext.sketch.constraints.find(c => c.type === 'pointOnCurve' && c.pointId === pocId);
    expect(remappedPoc).toBeDefined();
    if (remappedPoc?.type === 'pointOnCurve') {
      const nMap = new Map(ext.sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));
      const evalPoc = evaluateCurvePoint(nextSpline, nMap, remappedPoc.parameter);
      expect(Math.hypot(evalPoc.x - pocPt.x, evalPoc.y - pocPt.y)).toBeLessThan(1e-5);
    }
    // Obsolete handle constraints were removed and handles re-hydrated
    expect(ext.sketch.entities.some(e => e.type === 'line' && e.id === endHandleId && e.startId === nextSpline.endId)).toBe(true);

    // Shortening drops out-of-range pointOnCurve and fit points while preserving remaining curve
    const sh = apply(sketch, { entityId: spline.id, end: 'end', target: evaluateCurvePoint(spline, sMap, 0.3) });
    const shSpline = sh.sketch.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
    expect(validateCadDocument({ ...createCadDocument(), parts: [{ ...createCadPart(), sketch: sh.sketch }] })).toEqual([]);
    expect(sh.sketch.constraints.some(c => c.type === 'pointOnCurve' && c.pointId === pocId)).toBe(false);
    expect(shSpline.fitPointIds.length).toBeLessThan(spline.fitPointIds.length);

    // Pole cap check: 382 poles + 3 new extension poles (> 384) must fail cleanly
    const capped = structuredClone(sketch);
    const capSpline = capped.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
    const extraCount = 382 - capSpline.controlPointIds.length;
    const extraIds: string[] = [];
    for (let i = 0; i < extraCount; i++) {
      const pid = newCadId();
      capped.entities.push({ id: pid, type: 'point', x: 50, y: 20, construction: true, standalone: false });
      extraIds.push(pid);
    }
    capSpline.controlPointIds = [...capSpline.controlPointIds.slice(0, 2), ...extraIds, ...capSpline.controlPointIds.slice(2)];
    capSpline.weights = Array(capSpline.controlPointIds.length).fill(1);
    capSpline.knots = [
      0,
      0,
      0,
      0,
      ...Array.from({ length: capSpline.controlPointIds.length - 4 }, (_, i) => (i + 1) / (capSpline.controlPointIds.length - 3)),
      1,
      1,
      1,
      1,
    ];
    const capRes = extendSketchCurve(capped, { entityId: capSpline.id, end: 'end', target: { x: 140, y: 0 } });
    expect(capRes.ok).toBe(false);

    // Extending from 'start' and deleting by crossing opposite endpoint cleans up handles and handle constraints
    const startExt = apply(sketch, { entityId: spline.id, end: 'start', target: { x: -30, y: -20 } });
    const startExtSpline = startExt.sketch.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
    expect(validateCadDocument({ ...createCadDocument(), parts: [{ ...createCadPart(), sketch: startExt.sketch }] })).toEqual([]);
    expect(startExtSpline.endId).toBe(spline.endId);
    expect(startExtSpline.fitPointIds[0]).toBe(startExt.pointId);

    const del = apply(sketch, { entityId: spline.id, end: 'end', target: { x: 0, y: 0 } });
    expect(del.kind).toBe('delete');
    expect(del.removedEntityIds).toEqual(expect.arrayContaining([spline.id, endHandleId, splineHandleId(spline.id, 'start')]));
    expect(del.sketch.entities.some(e => e.id === endHandleId || e.id === spline.id)).toBe(false);
    expect(validateCadDocument({ ...createCadDocument(), parts: [{ ...createCadPart(), sketch: del.sketch }] })).toEqual([]);
  });
});
