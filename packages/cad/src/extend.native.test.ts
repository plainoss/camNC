import { expect, it } from 'vitest';
import {
  addArc,
  addBezier,
  addConic,
  addConstraint,
  addLine,
  addPoint,
  addSpline,
  createCadDocument,
  createCadPart,
  newCadId,
  parseCadDocument,
} from './document';
import { evaluateCurvePoint } from './curves';
import { extendSketchCurve, type CadExtendOptions } from './extend';
import { evaluateCadDocument } from './features';
import { polygonArea, validateCadDocument } from './geometry';
import { solveCadDocument } from './solver';
import { solvedCurveEquationsHold } from './solverPrimitives';
import type {
  CadArcEntity,
  CadBezierEntity,
  CadConicEntity,
  CadDocument,
  CadLineEntity,
  CadPointEntity,
  CadSketch,
  CadSplineEntity,
} from './types';
const point = (sketch: CadSketch, id: string) =>
  sketch.entities.find((entity): entity is CadPointEntity => entity.id === id && entity.type === 'point')!;
const lines = (sketch: CadSketch) => sketch.entities.filter((entity): entity is CadLineEntity => entity.type === 'line');
function document(sketch: CadSketch): CadDocument {
  return { ...createCadDocument('Extended'), parts: [{ ...createCadPart(), sketch }] };
}
function apply(sketch: CadSketch, options: CadExtendOptions) {
  const result = extendSketchCurve(sketch, options);
  if (!result.ok) throw new Error(result.message);
  expect(validateCadDocument(document(result.sketch))).toEqual([]);
  return result;
}
async function solve(sketch: CadSketch) {
  const solved = await solveCadDocument(document(sketch));
  expect(solved.sketches[0]!.status, JSON.stringify(solved.diagnostics)).toBe('solved');
  return solved;
}

it('keeps an ordinary extension attached while its explicitly picked construction guide moves', async () => {
  let sketch = addLine(createCadPart().sketch, { x1: 0, y1: 0, x2: 10, y2: 0 });
  sketch = addLine(sketch, { x1: 20, y1: -5, x2: 20, y2: 5, construction: true });
  const [source, guide] = lines(sketch);
  sketch = addConstraint(sketch, { type: 'horizontal', entityId: source!.id });
  for (const id of [guide!.startId, guide!.endId]) point(sketch, id).fixed = true;
  const changed = apply(sketch, { entityId: source!.id, end: 'end', target: { x: 20, y: 3 }, boundaryId: guide!.id });
  expect(changed.boundaryId).toBe(guide!.id);
  expect(changed.sketch.constraints).toContainEqual(
    expect.objectContaining({ type: 'pointOnLine', pointId: changed.pointId, entityId: guide!.id })
  );
  const before = await solve(changed.sketch);
  const moved = structuredClone(before.document.parts[0]!.sketch);
  for (const id of [guide!.startId, guide!.endId]) point(moved, id).x = 30;
  const after = await solve(moved);
  expect(point(after.document.parts[0]!.sketch, changed.pointId!)).toMatchObject({ x: expect.closeTo(30, 7), y: expect.closeTo(0, 7) });
  expect(point(after.document.parts[0]!.sketch, source!.startId)).toMatchObject({ x: 0, y: 0 });
});

it('native solve preserves neighbors and the driving boundary contact after extending a dimensioned line', async () => {
  let sketch = addLine(createCadPart().sketch, { x1: 0, y1: 0, x2: 10, y2: 0 });
  sketch = addLine(sketch, { x1: 20, y1: -5, x2: 20, y2: 5 });
  const [source, boundary] = lines(sketch);
  sketch = addConstraint(sketch, { type: 'horizontal', entityId: source!.id });
  sketch = addConstraint(sketch, {
    type: 'distance',
    pointAId: source!.startId,
    pointBId: source!.endId,
    sourceEntityId: source!.id,
    value: 10,
    label: 'Length',
  });
  for (const id of [boundary!.startId, boundary!.endId]) point(sketch, id).fixed = true;
  const changed = apply(sketch, { entityId: source!.id, end: 'end', target: { x: 25, y: 4 }, boundaryId: boundary!.id });
  const solved = await solve(changed.sketch);
  const current = solved.document.parts[0]!.sketch;
  expect(point(current, changed.pointId!)).toMatchObject({ x: 20, y: 0 });
  expect(point(current, boundary!.startId)).toMatchObject({ x: 20, y: -5 });
  expect(point(current, boundary!.endId)).toMatchObject({ x: 20, y: 5 });
  expect(current.constraints.some(constraint => 'sourceEntityId' in constraint && constraint.sourceEntityId === source!.id)).toBe(false);
  const movedBoundary = structuredClone(current);
  for (const id of [boundary!.startId, boundary!.endId]) point(movedBoundary, id).x = 24;
  const followed = await solve(movedBoundary);
  expect(point(followed.document.parts[0]!.sketch, changed.pointId!).x).toBeCloseTo(24, 7);
});

it('native solve retains tangent line/arc support while the old joined endpoint becomes interior', async () => {
  let sketch = addLine(createCadPart().sketch, { x1: 0, y1: 0, x2: 10, y2: 0 });
  sketch = addArc(sketch, { cx: 10, cy: 10, radius: 10, startAngle: -Math.PI / 2, endAngle: 0 });
  const source = lines(sketch)[0]!,
    neighbor = sketch.entities.find((entity): entity is CadArcEntity => entity.type === 'arc')!;
  point(sketch, neighbor.centerId).fixed = true;
  sketch = addConstraint(sketch, { type: 'horizontal', entityId: source.id });
  sketch = addConstraint(sketch, { type: 'tangent', entityAId: source.id, entityBId: neighbor.id });
  sketch = addConstraint(sketch, { type: 'radius', entityId: neighbor.id, value: 10 });
  const before = structuredClone(sketch);
  const changed = apply(sketch, { entityId: source.id, end: 'end', target: { x: 25, y: 0 } });
  const solved = await solve(changed.sketch);
  const current = solved.document.parts[0]!.sketch;
  expect(point(current, changed.pointId!).x).toBeCloseTo(25, 7);
  for (const id of [neighbor.centerId, neighbor.startId, neighbor.endId]) {
    expect(point(current, id).x).toBeCloseTo(point(before, id).x, 7);
    expect(point(current, id).y).toBeCloseTo(point(before, id).y, 7);
  }
  expect(current.constraints).toContainEqual(expect.objectContaining({ type: 'tangent', entityAId: source.id, entityBId: neighbor.id }));
});

it('native solve preserves transitive coincidence aliases when detaching a shared junction', async () => {
  let sketch = addLine(createCadPart().sketch, { x1: 0, y1: 0, x2: 10, y2: 0 });
  const source = lines(sketch)[0]!;
  const alias = { id: newCadId(), type: 'point' as const, x: 10, y: 0 };
  const far = { id: newCadId(), type: 'point' as const, x: 10, y: 10, fixed: true };
  const neighbor = { id: newCadId(), type: 'line' as const, startId: alias.id, endId: far.id };
  sketch = { ...sketch, entities: [...sketch.entities, alias, far, neighbor] };
  point(sketch, source.endId).fixed = true;
  sketch = addConstraint(sketch, { type: 'coincident', pointAId: source.endId, pointBId: alias.id });
  sketch = addConstraint(sketch, { type: 'horizontal', entityId: source.id });
  const changed = apply(sketch, { entityId: source.id, end: 'end', target: { x: 20, y: 0 } });
  const solved = await solve(changed.sketch);
  const current = solved.document.parts[0]!.sketch;
  expect(point(current, alias.id)).toMatchObject({ x: 10, y: 0 });
  expect(current.constraints).toContainEqual(expect.objectContaining({ type: 'coincident', pointAId: source.endId, pointBId: alias.id }));
  expect(current.constraints).toContainEqual(expect.objectContaining({ type: 'pointOnLine', pointId: source.endId, entityId: source.id }));
  expect(point(current, changed.pointId!)).toMatchObject({ x: 20, y: 0 });
});

it('native full-circle completion remains a closed exportable profile with radius and standalone point attachment', async () => {
  let sketch = addPoint(createCadPart().sketch, { x: 10, y: 0 });
  const explicit = sketch.entities.at(-1)!;
  sketch = addArc(sketch, { cx: 0, cy: 0, radius: 10, startAngle: 0, endAngle: Math.PI });
  const source = sketch.entities.find((entity): entity is CadArcEntity => entity.type === 'arc')!;
  sketch = addConstraint(sketch, { type: 'radius', entityId: source.id, value: 10 });
  const changed = apply(sketch, { entityId: source.id, end: 'end', target: { x: 10, y: 0 } });
  expect(changed.kind).toBe('circle');
  expect(changed.sketch.entities).toContainEqual(explicit);
  expect(changed.sketch.constraints).toContainEqual(
    expect.objectContaining({ type: 'pointOnCircle', pointId: explicit.id, entityId: source.id })
  );
  const solved = await solve(changed.sketch);
  expect(solved.status, JSON.stringify(solved.diagnostics)).toBe('solved');
  expect(solved.parts[0]!.loops[0]!.entityIds).toEqual([source.id]);
  expect(parseCadDocument(JSON.parse(JSON.stringify(solved.document)))).toEqual(solved.document);
});

it('native extension closes a real four-edge gap into one machinable profile using the existing origin identity', async () => {
  let sketch = createCadPart().sketch;
  for (const [x1, y1, x2, y2] of [
    [0, 0, 20, 0],
    [20, 0, 20, 10],
    [20, 10, 0, 10],
    [0, 10, 0, 3],
  ])
    sketch = addLine(sketch, { x1: x1!, y1: y1!, x2: x2!, y2: y2! });
  const source = lines(sketch).at(-1)!;
  const changed = apply(sketch, { entityId: source.id, end: 'end', target: { x: 0, y: -5 } });
  const solved = await solve(changed.sketch);
  expect(solved.status, JSON.stringify(solved.diagnostics)).toBe('solved');
  expect(solved.parts[0]!.loops[0]!.entityIds).toHaveLength(4);
  expect(Math.abs(polygonArea(solved.parts[0]!.outline))).toBeCloseTo(200, 7);
  expect(evaluateCadDocument(solved.document).diagnostics).toEqual([]);
});

it('native rational boundary contact persists on the true Bezier curve after extension', async () => {
  let sketch = addLine(createCadPart().sketch, { x1: 0, y1: 0, x2: 10, y2: 0 });
  const source = lines(sketch)[0]!;
  sketch = addBezier(sketch, {
    points: [
      { x: 20, y: -5 },
      { x: 16, y: 0 },
      { x: 20, y: 5 },
    ],
  });
  const boundary = sketch.entities.find(entity => entity.type === 'bezier')!;
  if (boundary.type !== 'bezier') throw Error('Missing boundary');
  for (const id of boundary.controlPointIds) point(sketch, id).fixed = true;
  sketch = addConstraint(sketch, { type: 'horizontal', entityId: source.id });
  const changed = apply(sketch, { entityId: source.id, end: 'end', target: { x: 30, y: 0 } });
  expect(changed.sketch.constraints).toContainEqual(
    expect.objectContaining({ type: 'pointOnCurve', entityId: boundary.id, pointId: changed.pointId })
  );
  const solved = await solve(changed.sketch);
  const current = solved.document.parts[0]!.sketch;
  expect(point(current, changed.pointId!).x).toBeCloseTo(18, 6);
  expect(point(current, changed.pointId!).y).toBeCloseTo(0, 6);
  for (const id of boundary.controlPointIds) expect(point(current, id)).toEqual(point(sketch, id));
});

it('native solve maintains conic extension boundary contact when the fixed boundary shifts', async () => {
  let sketch = addConic(createCadPart().sketch, {
    start: { x: 10, y: 0 },
    end: { x: 0, y: 10 },
    control: { x: 10, y: 10 },
    rho: Math.SQRT2 - 1,
  });
  const conic = sketch.entities.find((e): e is CadConicEntity => e.type === 'conic')!;
  point(sketch, conic.startId).fixed = true;
  sketch = addLine(sketch, { x1: -5, y1: -5, x2: -5, y2: 15 });
  const boundary = lines(sketch).at(-1)!;
  for (const id of [boundary.startId, boundary.endId]) point(sketch, id).fixed = true;
  const changed = apply(sketch, { entityId: conic.id, end: 'end', target: { x: -5, y: 8 }, boundaryId: boundary.id });
  expect(changed.sketch.constraints).toContainEqual(
    expect.objectContaining({ type: 'pointOnLine', pointId: changed.pointId, entityId: boundary.id })
  );
  const solved = await solve(changed.sketch);
  expect(solvedCurveEquationsHold(solved.document.parts[0]!)).toBe(true);
  const moved = structuredClone(solved.document.parts[0]!.sketch);
  for (const id of [boundary.startId, boundary.endId]) point(moved, id).x = -6;
  const after = await solve(moved);
  expect(point(after.document.parts[0]!.sketch, changed.pointId!).x).toBeCloseTo(-6, 6);
  // Also verify shared/fixed old conic endpoint retains valid Mobius-mapped pointOnCurve under native solve
  const pocSketch = addConic(createCadPart().sketch, {
    start: { x: 10, y: 0 },
    end: { x: 0, y: 10 },
    control: { x: 10, y: 10 },
    rho: Math.SQRT2 - 1,
  });
  const pocConic = pocSketch.entities.find((e): e is CadConicEntity => e.type === 'conic')!;
  point(pocSketch, pocConic.startId).fixed = true;
  point(pocSketch, pocConic.endId).fixed = true;
  const pocExt = apply(pocSketch, { entityId: pocConic.id, end: 'end', target: { x: -10 * Math.SQRT1_2, y: 10 * Math.SQRT1_2 } });
  const pocSolved = await solve(pocExt.sketch);
  expect(solvedCurveEquationsHold(pocSolved.document.parts[0]!)).toBe(true);
});

it('native solve detaches Bezier endpoint tangency when extending that end and keeps unmoved-end tangency', async () => {
  let sketch = addLine(createCadPart().sketch, { x1: -20, y1: 0, x2: 0, y2: 0 });
  const lead = lines(sketch)[0]!;
  sketch = addBezier(sketch, {
    points: [
      { x: 0, y: 0 },
      { x: 25, y: 0 },
      { x: 60, y: 30 },
      { x: 80, y: 30 },
    ],
  });
  const bezier = sketch.entities.find((e): e is CadBezierEntity => e.type === 'bezier')!;
  for (const id of [lead.startId, lead.endId]) point(sketch, id).fixed = true;
  sketch = addConstraint(sketch, { type: 'tangent', entityAId: lead.id, entityBId: bezier.id });
  // Extend the unjoined 'end' -> tangency at 'start' remains intact
  const farExt = apply(sketch, { entityId: bezier.id, end: 'end', target: { x: 110, y: 20 } });
  expect(farExt.sketch.constraints).toContainEqual(expect.objectContaining({ type: 'tangent', entityAId: lead.id, entityBId: bezier.id }));
  const farSolved = await solve(farExt.sketch);
  expect(solvedCurveEquationsHold(farSolved.document.parts[0]!)).toBe(true);

  // Extend the tangent-joined 'start' -> tangency must detach cleanly instead of crashing native solve
  const startExt = apply(sketch, { entityId: bezier.id, end: 'start', target: { x: -15, y: 0 } });
  expect(startExt.sketch.constraints.some(c => c.type === 'tangent')).toBe(false);
  const startSolved = await solve(startExt.sketch);
  expect(solvedCurveEquationsHold(startSolved.document.parts[0]!)).toBe(true);
});

it('native solve preserves open spline fit points, handle editing, and old-junction pointOnCurve after extend and shorten', async () => {
  let sketch = addSpline(createCadPart().sketch, {
    points: [
      { x: 0, y: 0 },
      { x: 30, y: 40 },
      { x: 70, y: 25 },
      { x: 100, y: 0 },
    ],
  });
  const spline = sketch.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
  point(sketch, spline.startId).fixed = true;
  point(sketch, spline.endId).fixed = true;
  sketch = addLine(sketch, { x1: 140, y1: -100, x2: 140, y2: 150 });
  const boundary = lines(sketch).at(-1)!;
  for (const id of [boundary.startId, boundary.endId]) point(sketch, id).fixed = true;

  const ext = apply(sketch, { entityId: spline.id, end: 'end', target: { x: 140, y: 0 }, boundaryId: boundary.id });
  const solvedExt = await solve(ext.sketch);
  expect(solvedCurveEquationsHold(solvedExt.document.parts[0]!)).toBe(true);
  const extSketch = solvedExt.document.parts[0]!.sketch;
  const extSpline = extSketch.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
  expect(point(extSketch, ext.pointId!).x).toBeCloseTo(140, 6);
  expect(point(extSketch, spline.endId)).toMatchObject({ x: 100, y: 0, fixed: true });
  expect(extSketch.constraints).toContainEqual(
    expect.objectContaining({ type: 'pointOnCurve', pointId: spline.endId, entityId: spline.id })
  );
  // Dragging a handle on the extended spline still solves cleanly
  const handlePtId = extSpline.controlPointIds.at(-2)!;
  const handlePt = point(extSketch, handlePtId);
  const dragged = await solveCadDocument(solvedExt.document, {
    drag: { pointId: handlePtId, x: handlePt.x + 5, y: handlePt.y + 5 },
  });
  expect(dragged.sketches[0]!.status, JSON.stringify(dragged.diagnostics)).toBe('solved');
  expect(solvedCurveEquationsHold(dragged.document.parts[0]!)).toBe(true);

  // Shortening solves and validates cleanly
  const map = new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));
  const shTarget = evaluateCurvePoint(spline, map, 0.45);
  const sh = apply(sketch, { entityId: spline.id, end: 'end', target: shTarget });
  const solvedSh = await solve(sh.sketch);
  expect(solvedCurveEquationsHold(solvedSh.document.parts[0]!)).toBe(true);
});
