import { addArc, addBezier, addCircle, addConstraint, addLine, addPoint, addSpline, createCadPart } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { buildConstraintForSelection } from './constraintCommands';

function setup() {
  let sketch = addLine(createCadPart().sketch, { x1: 10, y1: 20, x2: 50, y2: 25 });
  sketch = addCircle(sketch, { x: 30, y: 40, radius: 5 });
  const line = sketch.entities.find(e => e.type === 'line')!;
  const circle = sketch.entities.find(e => e.type === 'circle')!;
  return { sketch, line, circle };
}

describe('sketch constraint commands', () => {
  it('accepts tangency at distinct endpoints connected by transitive coincidence', () => {
    let sketch = addLine(createCadPart().sketch, { x1: -20, y1: 0, x2: 0, y2: 0 });
    const line = sketch.entities.find(entity => entity.type === 'line')!;
    sketch = addBezier(sketch, {
      points: [
        { x: 5, y: 5 },
        { x: 30, y: 10 },
        { x: 70, y: 40 },
      ],
    });
    const curve = sketch.entities.at(-1)!;
    if (curve.type !== 'bezier') throw Error();
    sketch = addPoint(sketch, { x: 0, y: 0 });
    const bridge = sketch.entities.at(-1)!;
    sketch = addConstraint(sketch, { type: 'coincident', pointAId: line.endId, pointBId: bridge.id });
    sketch = addConstraint(sketch, { type: 'coincident', pointAId: bridge.id, pointBId: curve.startId });
    expect(buildConstraintForSelection(sketch, 'tangent', [line.id, curve.id]).constraint).toEqual({
      type: 'tangent',
      entityAId: line.id,
      entityBId: curve.id,
    });
    expect(buildConstraintForSelection(sketch, 'coincident', [line.endId, curve.startId]).alreadyApplied).toBe(true);
    expect(buildConstraintForSelection(sketch, 'midpoint', [line.id, bridge.id]).constraint).toBeUndefined();
    expect(buildConstraintForSelection(sketch, 'coincident', [line.id, bridge.id]).alreadyApplied).toBe(true);
  });
  it('makes a line normal to a circle through its center, and two lines normal as perpendicular', () => {
    const { sketch, line, circle } = setup();
    if (circle.type !== 'circle') throw Error();
    expect(buildConstraintForSelection(sketch, 'normal', [line.id]).needsMore).toBe(true);
    expect(buildConstraintForSelection(sketch, 'normal', [circle.id, line.id]).constraint).toEqual({
      type: 'pointOnLine',
      pointId: circle.centerId,
      entityId: line.id,
      label: 'Normal',
    });
    const crossed = addLine(sketch, { x1: 0, y1: 0, x2: 0, y2: 30 });
    const other = crossed.entities.at(-1)!;
    expect(buildConstraintForSelection(crossed, 'normal', [line.id, other.id]).constraint).toEqual({
      type: 'perpendicular',
      entityAId: line.id,
      entityBId: other.id,
    });
    expect(buildConstraintForSelection(sketch, 'pierce', [line.endId, circle.id]).constraint).toBeUndefined();
  });
  it('accepts a line or point pair for H/V and keeps tool-first point selection pending', () => {
    const { sketch, line } = setup();
    expect(buildConstraintForSelection(sketch, 'horizontal', []).needsMore).toBe(true);
    expect(buildConstraintForSelection(sketch, 'horizontal', [line.startId]).needsMore).toBe(true);
    expect(buildConstraintForSelection(sketch, 'horizontal', [line.startId, line.endId]).constraint).toEqual({
      type: 'horizontalPoints',
      pointAId: line.startId,
      pointBId: line.endId,
    });
    expect(buildConstraintForSelection(sketch, 'vertical', [line.id]).constraint).toEqual({ type: 'vertical', entityId: line.id });
  });

  it('makes Coincident work between points and curves in either selection order', () => {
    const { sketch, line, circle } = setup();
    expect(buildConstraintForSelection(sketch, 'coincident', [circle.centerId, line.id]).constraint).toEqual({
      type: 'pointOnLine',
      pointId: circle.centerId,
      entityId: line.id,
    });
    expect(buildConstraintForSelection(sketch, 'coincident', [circle.id, line.startId]).constraint).toEqual({
      type: 'pointOnCircle',
      pointId: line.startId,
      entityId: circle.id,
    });
    expect(buildConstraintForSelection(sketch, 'coincident', [line.startId, line.endId]).constraint?.type).toBe('coincident');
  });

  it('rejects impossible center-on-circumference and midpoint-of-own-endpoint requests', () => {
    const { sketch, line, circle } = setup();
    expect(buildConstraintForSelection(sketch, 'coincident', [circle.id, circle.centerId]).constraint).toBeUndefined();
    expect(buildConstraintForSelection(sketch, 'midpoint', [line.id, line.startId]).constraint).toBeUndefined();
    expect(buildConstraintForSelection(sketch, 'midpoint', [circle.centerId, line.id]).constraint).toEqual({
      type: 'midpoint',
      pointId: circle.centerId,
      entityId: line.id,
    });
  });

  it('does not add duplicate or unsupported constraints', () => {
    const { sketch, line, circle } = setup();
    const constrained = addConstraint(sketch, { type: 'horizontalPoints', pointAId: line.startId, pointBId: line.endId });
    expect(buildConstraintForSelection(constrained, 'horizontal', [line.endId, line.startId]).alreadyApplied).toBe(true);
    expect(buildConstraintForSelection(sketch, 'parallel', [line.id, circle.id]).constraint).toBeUndefined();
    expect(buildConstraintForSelection(sketch, 'equal', [line.id, circle.id]).constraint).toBeUndefined();
    expect(buildConstraintForSelection(sketch, 'tangent', [line.id, circle.id]).constraint?.type).toBe('tangent');
  });

  it('supports Normal on shared-endpoint curves and 2 curves + 1 point in any order with auto pointOn* attachment', () => {
    // 2 curves sharing an endpoint -> { type: 'normal', entityAId, entityBId, pointId }
    let sketch = addLine(createCadPart().sketch, { x1: -20, y1: 0, x2: 0, y2: 0 });
    const line = sketch.entities.find(e => e.type === 'line')!;
    sketch = addBezier(sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 20, y: 15 },
        { x: 50, y: 40 },
      ],
    });
    const bez = sketch.entities.at(-1)!;
    if (bez.type !== 'bezier') throw Error();
    const sharedRes = buildConstraintForSelection(sketch, 'normal', [line.id, bez.id]);
    expect(sharedRes.constraint).toEqual({
      type: 'normal',
      entityAId: line.id,
      entityBId: bez.id,
      pointId: bez.startId,
    });

    // 2 curves without shared endpoint -> needsMore asking for intersection point
    let nonShared = addCircle(createCadPart().sketch, { x: 0, y: 0, radius: 10 });
    const c1 = nonShared.entities.find(e => e.type === 'circle')!;
    nonShared = addCircle(nonShared, { x: 14, y: 0, radius: 10 });
    const c2 = nonShared.entities.at(-1)!;
    const missingPtRes = buildConstraintForSelection(nonShared, 'normal', [c1.id, c2.id]);
    expect(missingPtRes.needsMore).toBe(true);
    expect(missingPtRes.message).toMatch(/intersection point/i);

    // 2 curves + 1 point in any order auto-emits missing pointOnCircle + normal
    nonShared = addPoint(nonShared, { x: 7, y: 7 });
    const pt = nonShared.entities.at(-1)!;
    const threeWay = buildConstraintForSelection(nonShared, 'normal', [pt.id, c1.id, c2.id]);
    expect(threeWay.needsMore).toBe(false);
    expect(threeWay.constraints).toEqual([
      { type: 'pointOnCircle', pointId: pt.id, entityId: c1.id },
      { type: 'pointOnCircle', pointId: pt.id, entityId: c2.id },
      { type: 'normal', entityAId: c1.id, entityBId: c2.id, pointId: pt.id },
    ]);

    // Existing attachment is not duplicated, and duplicate normal at same point is refused while a second intersection is allowed
    let splineSketch = addSpline(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 30, y: 40 },
        { x: 70, y: 10 },
      ],
    });
    const spl = splineSketch.entities.find(e => e.type === 'spline')!;
    splineSketch = addArc(splineSketch, { cx: 30, cy: 0, radius: 30, startAngle: 0, endAngle: Math.PI });
    const arc = splineSketch.entities.at(-1)!;
    splineSketch = addPoint(splineSketch, { x: 30, y: 30 });
    const p1 = splineSketch.entities.at(-1)!;
    splineSketch = addConstraint(splineSketch, { type: 'pointOnCurve', pointId: p1.id, entityId: spl.id, parameter: 0.4 });
    const withArc = buildConstraintForSelection(splineSketch, 'normal', [spl.id, p1.id, arc.id]);
    expect(withArc.constraints).toEqual([
      { type: 'pointOnCircle', pointId: p1.id, entityId: arc.id },
      { type: 'normal', entityAId: spl.id, entityBId: arc.id, pointId: p1.id },
    ]);
    const afterAdd = withArc.constraints!.reduce((s, c) => addConstraint(s, c), splineSketch);
    expect(buildConstraintForSelection(afterAdd, 'normal', [spl.id, arc.id, p1.id]).alreadyApplied).toBe(true);
    const secondCross = addPoint(afterAdd, { x: 58, y: 12 });
    const p2 = secondCross.entities.at(-1)!;
    expect(buildConstraintForSelection(secondCross, 'normal', [spl.id, arc.id, p2.id]).constraints?.at(-1)).toEqual({
      type: 'normal',
      entityAId: spl.id,
      entityBId: arc.id,
      pointId: p2.id,
    });
  });
});
