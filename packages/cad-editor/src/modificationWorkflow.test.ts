import { addBezier, addConic, addEllipse, addLine, addRectangle, addSpline, createCadPart, splineHandleId } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { beginModification, modificationSourceIds, transitionModification } from './modificationWorkflow';

describe('modification gesture phases', () => {
  it('previews only selected curves and never silently expands one edge to a loop', () => {
    const sketch = addRectangle(createCadPart().sketch, { x: 20, y: 20, width: 100, height: 60 });
    const line = sketch.entities.find(e => e.type === 'line')!;
    const state = beginModification(sketch, 'offset', [line.id, line.id, 'missing']);
    expect(state).toMatchObject({ phase: 'offset', entityIds: [line.id], text: '5', editing: false });
    expect(transitionModification(state, { type: 'text', text: '-10' })).toMatchObject({ text: '-10', editing: true, selectAll: false });
    expect(transitionModification(state, { type: 'edit' })).toMatchObject({ editing: true, selectAll: true });
  });
  it('keeps mirror source selection separate from choosing an axis and rearms after completion', () => {
    const sketch = addLine(createCadPart().sketch, { x1: 10, y1: 20, x2: 40, y2: 20 });
    const line = sketch.entities.find(e => e.type === 'line')!;
    const selected = beginModification(sketch, 'mirror', [line.id]);
    expect(selected).toMatchObject({ picking: 'axis', entityIds: [line.id] });
    expect(transitionModification(selected, { type: 'complete' })).toMatchObject({ phase: 'mirror', picking: 'entities', entityIds: [] });
    expect(beginModification(sketch, 'mirror', [])).toMatchObject({ picking: 'entities' });
  });
  it('accepts ellipses, conics, fit splines and Béziers for mirror and offset, and open rational curves for extend', () => {
    let sketch = addEllipse(createCadPart().sketch, { center: { x: 30, y: 30 }, axis: { x: 60, y: 30 }, through: { x: 30, y: 45 } });
    sketch = addConic(sketch, { start: { x: 80, y: 10 }, end: { x: 120, y: 10 }, control: { x: 100, y: 40 }, rho: 0.5 });
    sketch = addBezier(sketch, {
      points: [
        { x: 10, y: 60 },
        { x: 40, y: 90 },
        { x: 70, y: 60 },
      ],
    });
    sketch = addSpline(sketch, {
      points: [
        { x: 80, y: 60 },
        { x: 100, y: 85 },
        { x: 120, y: 60 },
      ],
    });
    sketch = addSpline(sketch, {
      closed: true,
      points: [
        { x: 140, y: 10 },
        { x: 160, y: 20 },
        { x: 140, y: 40 },
        { x: 120, y: 20 },
      ],
    });
    const curveIds = sketch.entities.filter(e => ['ellipse', 'conic', 'bezier', 'spline'].includes(e.type)).map(e => e.id);
    const openIds = sketch.entities
      .filter(e => e.type === 'conic' || e.type === 'bezier' || (e.type === 'spline' && !e.closed))
      .map(e => e.id);
    const openSpline = sketch.entities.find(e => e.type === 'spline' && !e.closed)!;
    expect(curveIds).toHaveLength(5);
    expect(modificationSourceIds(sketch, curveIds, 'mirror')).toEqual(curveIds);
    expect(beginModification(sketch, 'mirror', curveIds)).toEqual({ phase: 'mirror', entityIds: curveIds, picking: 'axis' });
    expect(modificationSourceIds(sketch, [...curveIds, splineHandleId(openSpline.id, 'start')], 'offset')).toEqual(curveIds);
    expect(modificationSourceIds(sketch, [...curveIds, splineHandleId(openSpline.id, 'start')], 'extend')).toEqual(openIds);
  });
  it('locks an extend endpoint until completion or cancellation, independent of later pointer position', () => {
    const state = transitionModification({ phase: 'extend' }, { type: 'extendPick', entityId: 'line', end: 'start' });
    expect(state).toEqual({ phase: 'extend', entityId: 'line', end: 'start' });
    expect(transitionModification(state, { type: 'complete' })).toEqual({ phase: 'extend' });
    expect(transitionModification(state, { type: 'cancel' })).toEqual({ phase: 'idle' });
  });
});
