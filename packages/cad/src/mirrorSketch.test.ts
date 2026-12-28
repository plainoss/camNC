import { describe, expect, it } from 'vitest';
import {
  addBezier,
  addConic,
  addConstraint,
  addEllipse,
  addLine,
  addPoint,
  addSpline,
  createCadDocument,
  createCadPart,
  entityPointIds,
  evaluateCurvePoint,
  isOwnedSplineHandle,
  mirrorSketchEntities,
  parseCadDocument,
  reflectAcrossLine,
  solveCadDocument,
  splineHandleId,
  validateCadDocument,
  withSplineHandleSegments,
  type CadBezierEntity,
  type CadConicEntity,
  type CadDocument,
  type CadEllipseEntity,
  type CadLineEntity,
  type CadPoint,
  type CadPointEntity,
  type CadSketch,
  type CadSplineEntity,
} from './index';

const documentOf = (sketch: CadSketch): CadDocument => ({ ...createCadDocument(), parts: [{ ...createCadPart(), sketch }] });
const pointMap = (sketch: CadSketch) => new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));
const fixAxis = (sketch: CadSketch, axis: CadLineEntity): CadSketch => ({
  ...sketch,
  entities: sketch.entities.map(e => (e.type === 'point' && (e.id === axis.startId || e.id === axis.endId) ? { ...e, fixed: true } : e)),
});

function expectReflected(actual: CadPoint, source: CadPoint, axisStart: CadPoint, axisEnd: CadPoint) {
  const expected = reflectAcrossLine(source, axisStart, axisEnd)!;
  expect(actual.x).toBeCloseTo(expected.x, 4);
  expect(actual.y).toBeCloseTo(expected.y, 4);
}

async function solveClean(sketch: CadSketch, drag?: { pointId: string; x: number; y: number }) {
  const result = await solveCadDocument(documentOf(sketch), drag ? { drag } : undefined);
  expect(result.sketches[0]!.status, JSON.stringify(result.diagnostics)).toBe('solved');
  expect(result.diagnostics.filter(d => d.code === 'constraint-conflict' || d.code === 'redundant-constraint')).toEqual([]);
  return result;
}

describe('linked sketch mirror for ellipses, conics, fit splines and Béziers', () => {
  it('mirrors an ellipse with only symmetricCurves(focusSign: 1) and keeps it symmetric under drag', async () => {
    let sketch = addLine(createCadPart().sketch, { x1: 100, y1: -50, x2: 140, y2: 150, construction: true });
    const axis = sketch.entities.find(e => e.type === 'line') as CadLineEntity;
    sketch = fixAxis(sketch, axis);
    sketch = addEllipse(sketch, { center: { x: 40, y: 40 }, axis: { x: 75, y: 55 }, through: { x: 30, y: 65 } });
    const ellipse = sketch.entities.find(e => e.type === 'ellipse') as CadEllipseEntity;

    const mirrored = mirrorSketchEntities(sketch, { entityIds: [ellipse.id], axisId: axis.id });
    expect(mirrored.ok).toBe(true);
    if (!mirrored.ok) throw Error(mirrored.message);

    expect(mirrored.entityIds).toHaveLength(1);
    const copy = mirrored.sketch.entities.find(e => e.id === mirrored.entityIds[0]) as CadEllipseEntity;
    expect(copy.type).toBe('ellipse');
    expect(copy.radius).toBeCloseTo(ellipse.radius, 9);
    expect(copy.primaryAxis).toBe(ellipse.primaryAxis);

    const addedConstraints = mirrored.sketch.constraints.filter(c => mirrored.constraintIds.includes(c.id));
    expect(addedConstraints).toEqual([
      expect.objectContaining({ type: 'symmetricCurves', entityAId: ellipse.id, entityBId: copy.id, lineId: axis.id, focusSign: 1 }),
    ]);
    expect(mirrored.sketch.constraints.some(c => c.type === 'symmetricPoints')).toBe(false);

    const solved = await solveClean(mirrored.sketch, { pointId: ellipse.centerId, x: 25, y: 70 });
    const solvedSketch = solved.document.parts[0]!.sketch;
    const pts = pointMap(solvedSketch);
    const axisA = pts.get(axis.startId)!,
      axisB = pts.get(axis.endId)!;
    const solvedSource = solvedSketch.entities.find(e => e.id === ellipse.id) as CadEllipseEntity;
    const solvedCopy = solvedSketch.entities.find(e => e.id === copy.id) as CadEllipseEntity;
    expect(solvedCopy.radius).toBeCloseTo(solvedSource.radius, 4);
    expectReflected(pts.get(solvedCopy.centerId)!, pts.get(solvedSource.centerId)!, axisA, axisB);
    expectReflected(pts.get(solvedCopy.focusId)!, pts.get(solvedSource.focusId)!, axisA, axisB);
    for (const [aId, bId] of [
      [solvedSource.majorStartId, solvedCopy.majorStartId],
      [solvedSource.majorEndId, solvedCopy.majorEndId],
      [solvedSource.minorStartId, solvedCopy.minorStartId],
      [solvedSource.minorEndId, solvedCopy.minorEndId],
    ] as const) {
      const a = pts.get(aId)!;
      const b = pts.get(bId)!;
      expectReflected(b, a, axisA, axisB);
    }
  });

  it.each(['line-first', 'ellipse-first'] as const)(
    'skips symmetricPoints on all 6 ellipse points even when co-selected with a shared line or point (%s)',
    async order => {
      let sketch = addLine(createCadPart().sketch, { x1: 120, y1: -40, x2: 120, y2: 160, construction: true });
      const axis = sketch.entities.find(e => e.type === 'line') as CadLineEntity;
      sketch = fixAxis(sketch, axis);
      sketch = addEllipse(sketch, { center: { x: 50, y: 50 }, axis: { x: 85, y: 50 }, through: { x: 50, y: 70 } });
      const ellipse = sketch.entities.find(e => e.type === 'ellipse') as CadEllipseEntity;
      const pts0 = pointMap(sketch);
      const majorStart = pts0.get(ellipse.majorStartId)!;
      sketch = addLine(sketch, { x1: majorStart.x, y1: majorStart.y, x2: 95, y2: 95 });
      const sharedLine = sketch.entities.at(-1) as CadLineEntity;
      sketch = addPoint(sketch, { x: pts0.get(ellipse.centerId)!.x, y: pts0.get(ellipse.centerId)!.y });
      const sharedPoint = sketch.entities.at(-1) as CadPointEntity;
      sketch = addConstraint(sketch, { type: 'coincident', pointAId: sharedPoint.id, pointBId: ellipse.centerId });

      const entityIds = order === 'line-first' ? [sharedLine.id, sharedPoint.id, ellipse.id] : [ellipse.id, sharedLine.id, sharedPoint.id];
      const mirrored = mirrorSketchEntities(sketch, { entityIds, axisId: axis.id });
      expect(mirrored.ok).toBe(true);
      if (!mirrored.ok) throw Error(mirrored.message);

      const symPoints = mirrored.sketch.constraints.filter(c => c.type === 'symmetricPoints');
      expect(symPoints).toHaveLength(1);
      expect(symPoints[0]).toMatchObject({ pointAId: sharedLine.endId, lineId: axis.id });

      const copyEllipse = mirrored.sketch.entities.find(e => e.type === 'ellipse' && e.id !== ellipse.id) as CadEllipseEntity;
      const copyLine = mirrored.sketch.entities.find(e => e.type === 'line' && e.id !== axis.id && e.id !== sharedLine.id) as CadLineEntity;
      expect(copyLine.startId).toBe(copyEllipse.majorStartId);

      const solved = await solveClean(mirrored.sketch, { pointId: ellipse.centerId, x: 35, y: 65 });
      const solvedSketch = solved.document.parts[0]!.sketch;
      const pts = pointMap(solvedSketch);
      expectReflected(pts.get(copyLine.endId)!, pts.get(sharedLine.endId)!, pts.get(axis.startId)!, pts.get(axis.endId)!);
      expectReflected(pts.get(copyEllipse.centerId)!, pts.get(ellipse.centerId)!, pts.get(axis.startId)!, pts.get(axis.endId)!);
    }
  );

  it('mirrors a conic preserving rho and control point flags, and keeps it symmetric under drag', async () => {
    let sketch = addLine(createCadPart().sketch, { x1: 100, y1: 0, x2: 100, y2: 120, construction: true });
    const axis = sketch.entities.find(e => e.type === 'line') as CadLineEntity;
    sketch = fixAxis(sketch, axis);
    sketch = addConic(sketch, { start: { x: 20, y: 20 }, end: { x: 75, y: 30 }, control: { x: 45, y: 85 }, rho: 0.72 });
    const conic = sketch.entities.find(e => e.type === 'conic') as CadConicEntity;

    const mirrored = mirrorSketchEntities(sketch, { entityIds: [conic.id], axisId: axis.id });
    expect(mirrored.ok).toBe(true);
    if (!mirrored.ok) throw Error(mirrored.message);

    const copy = mirrored.sketch.entities.find(e => e.id === mirrored.entityIds[0]) as CadConicEntity;
    expect(copy.rho).toBe(0.72);
    const copyPts = pointMap(mirrored.sketch);
    expect(copyPts.get(copy.controlId)).toMatchObject({ construction: true, standalone: false });
    expect(mirrored.sketch.constraints.filter(c => c.type === 'symmetricPoints')).toHaveLength(3);

    const solved = await solveClean(mirrored.sketch, { pointId: conic.controlId, x: 55, y: 105 });
    const solvedSketch = solved.document.parts[0]!.sketch;
    const pts = pointMap(solvedSketch);
    const axisA = pts.get(axis.startId)!,
      axisB = pts.get(axis.endId)!;
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      expectReflected(evaluateCurvePoint(copy, pts, t), evaluateCurvePoint(conic, pts, t), axisA, axisB);
    }
  });

  it('mirrors a Bézier curve and maintains symmetry across all control points on drag', async () => {
    let sketch = addLine(createCadPart().sketch, { x1: 0, y1: 100, x2: 200, y2: 100, construction: true });
    const axis = sketch.entities.find(e => e.type === 'line') as CadLineEntity;
    sketch = fixAxis(sketch, axis);
    sketch = addBezier(sketch, {
      points: [
        { x: 20, y: 20 },
        { x: 50, y: 75 },
        { x: 95, y: 80 },
        { x: 130, y: 25 },
      ],
    });
    const bezier = sketch.entities.find(e => e.type === 'bezier') as CadBezierEntity;

    const mirrored = mirrorSketchEntities(sketch, { entityIds: [bezier.id], axisId: axis.id });
    expect(mirrored.ok).toBe(true);
    if (!mirrored.ok) throw Error(mirrored.message);

    const copy = mirrored.sketch.entities.find(e => e.id === mirrored.entityIds[0]) as CadBezierEntity;
    expect(copy.controlPointIds).toHaveLength(4);
    const copyPts = pointMap(mirrored.sketch);
    expect(copyPts.get(copy.controlPointIds[1]!)).toMatchObject({ construction: true, standalone: false });
    expect(copyPts.get(copy.controlPointIds[2]!)).toMatchObject({ construction: true, standalone: false });
    expect(mirrored.sketch.constraints.filter(c => c.type === 'symmetricPoints')).toHaveLength(4);

    const solved = await solveClean(mirrored.sketch, { pointId: bezier.controlPointIds[1]!, x: 60, y: 40 });
    const solvedSketch = solved.document.parts[0]!.sketch;
    const pts = pointMap(solvedSketch);
    const axisA = pts.get(axis.startId)!,
      axisB = pts.get(axis.endId)!;
    for (const t of [0, 0.25, 0.5, 0.75, 1]) {
      expectReflected(evaluateCurvePoint(copy, pts, t), evaluateCurvePoint(bezier, pts, t), axisA, axisB);
    }
  });

  it('mirrors an open fit spline with handle hydration, control-only symmetry, round-trip equality and drag re-solve', async () => {
    let sketch = addLine(createCadPart().sketch, { x1: 120, y1: -20, x2: 120, y2: 140, construction: true });
    const axis = sketch.entities.find(e => e.type === 'line') as CadLineEntity;
    sketch = fixAxis(sketch, axis);
    sketch = addSpline(sketch, {
      points: [
        { x: 20, y: 20 },
        { x: 45, y: 70 },
        { x: 80, y: 55 },
        { x: 105, y: 25 },
      ],
    });
    const spline = sketch.entities.find(e => e.type === 'spline') as CadSplineEntity;

    const mirrored = mirrorSketchEntities(sketch, { entityIds: [spline.id], axisId: axis.id });
    expect(mirrored.ok).toBe(true);
    if (!mirrored.ok) throw Error(mirrored.message);

    expect(mirrored.entityIds).toEqual([mirrored.entityIds[0]]);
    const copy = mirrored.sketch.entities.find(e => e.id === mirrored.entityIds[0]) as CadSplineEntity;
    expect(copy.type).toBe('spline');
    expect(copy.closed).toBe(false);

    const startHandleId = splineHandleId(copy.id, 'start');
    const endHandleId = splineHandleId(copy.id, 'end');
    expect(mirrored.entityIds).not.toContain(startHandleId);
    expect(mirrored.entityIds).not.toContain(endHandleId);
    expect(mirrored.createdEntityIds).toContain(startHandleId);
    expect(mirrored.createdEntityIds).toContain(endHandleId);
    expect(mirrored.sketch.entities.filter(isOwnedSplineHandle).map(h => h.id)).toEqual(
      expect.arrayContaining([splineHandleId(spline.id, 'start'), splineHandleId(spline.id, 'end'), startHandleId, endHandleId])
    );

    const roundTripped = parseCadDocument(JSON.parse(JSON.stringify(documentOf(mirrored.sketch))));
    expect(roundTripped.parts[0]!.sketch).toEqual(mirrored.sketch);
    expect(withSplineHandleSegments(mirrored.sketch)).toBe(mirrored.sketch);

    // Symmetry only on all controlPointIds (6), never on interior fitPointIds.
    const symPoints = mirrored.sketch.constraints.filter(c => c.type === 'symmetricPoints');
    expect(symPoints).toHaveLength(spline.controlPointIds.length);
    const symSources = new Set(symPoints.map(c => (c.type === 'symmetricPoints' ? c.pointAId : '')));
    for (const id of spline.controlPointIds) expect(symSources.has(id)).toBe(true);
    for (const id of spline.fitPointIds.slice(1, -1)) expect(symSources.has(id)).toBe(false);

    const solved = await solveClean(mirrored.sketch, { pointId: spline.fitPointIds[1]!, x: 50, y: 95 });
    const solvedSketch = solved.document.parts[0]!.sketch;
    const pts = pointMap(solvedSketch);
    const axisA = pts.get(axis.startId)!,
      axisB = pts.get(axis.endId)!;
    spline.controlPointIds.forEach((srcId, i) => {
      expectReflected(pts.get(copy.controlPointIds[i]!)!, pts.get(srcId)!, axisA, axisB);
    });
    spline.fitPointIds.forEach((srcId, i) => {
      expectReflected(pts.get(copy.fitPointIds[i]!)!, pts.get(srcId)!, axisA, axisB);
    });
  });

  it('mirrors a closed fit spline with control-only symmetry, no tangent handles and live drag re-solve', async () => {
    let sketch = addLine(createCadPart().sketch, { x1: 110, y1: -20, x2: 110, y2: 140, construction: true });
    const axis = sketch.entities.find(e => e.type === 'line') as CadLineEntity;
    sketch = fixAxis(sketch, axis);
    sketch = addSpline(sketch, {
      closed: true,
      points: [
        { x: 30, y: 30 },
        { x: 75, y: 25 },
        { x: 85, y: 75 },
        { x: 35, y: 80 },
      ],
    });
    const spline = sketch.entities.find(e => e.type === 'spline') as CadSplineEntity;

    const mirrored = mirrorSketchEntities(sketch, { entityIds: [spline.id], axisId: axis.id });
    expect(mirrored.ok).toBe(true);
    if (!mirrored.ok) throw Error(mirrored.message);

    const copy = mirrored.sketch.entities.find(e => e.id === mirrored.entityIds[0]) as CadSplineEntity;
    expect(copy.closed).toBe(true);
    expect(mirrored.sketch.entities.filter(isOwnedSplineHandle)).toEqual([]);

    const symPoints = mirrored.sketch.constraints.filter(c => c.type === 'symmetricPoints');
    expect(symPoints).toHaveLength(spline.controlPointIds.length);
    const symSources = new Set(symPoints.map(c => (c.type === 'symmetricPoints' ? c.pointAId : '')));
    for (const id of spline.controlPointIds) expect(symSources.has(id)).toBe(true);
    for (const id of spline.fitPointIds) expect(symSources.has(id)).toBe(false);

    const solved = await solveClean(mirrored.sketch, { pointId: spline.fitPointIds[2]!, x: 92, y: 90 });
    const solvedSketch = solved.document.parts[0]!.sketch;
    const pts = pointMap(solvedSketch);
    const axisA = pts.get(axis.startId)!,
      axisB = pts.get(axis.endId)!;
    spline.controlPointIds.forEach((srcId, i) => {
      expectReflected(pts.get(copy.controlPointIds[i]!)!, pts.get(srcId)!, axisA, axisB);
    });
    spline.fitPointIds.forEach((srcId, i) => {
      expectReflected(pts.get(copy.fitPointIds[i]!)!, pts.get(srcId)!, axisA, axisB);
    });
  });

  it('deduplicates shared and coincident endpoints across mixed curves without duplicate constraints', async () => {
    let sketch = addLine(createCadPart().sketch, { x1: 140, y1: -20, x2: 140, y2: 140, construction: true });
    const axis = sketch.entities.find(e => e.type === 'line') as CadLineEntity;
    sketch = fixAxis(sketch, axis);
    sketch = addConic(sketch, { start: { x: 20, y: 20 }, end: { x: 60, y: 40 }, control: { x: 30, y: 60 }, rho: 0.5 });
    sketch = addBezier(sketch, {
      points: [
        { x: 60, y: 40 },
        { x: 80, y: 75 },
        { x: 105, y: 25 },
      ],
    });
    const conic = sketch.entities.find(e => e.type === 'conic') as CadConicEntity;
    const bezier = sketch.entities.find(e => e.type === 'bezier') as CadBezierEntity;
    expect(bezier.startId).toBe(conic.endId);

    // Also attach a spline whose interior fit point is co-selected with a line.
    sketch = addSpline(sketch, {
      points: [
        { x: 20, y: 80 },
        { x: 55, y: 110 },
        { x: 95, y: 90 },
      ],
    });
    const spline = sketch.entities.find(e => e.type === 'spline') as CadSplineEntity;
    const fitPt = pointMap(sketch).get(spline.fitPointIds[1]!)!;
    sketch = addLine(sketch, { x1: fitPt.x, y1: fitPt.y, x2: 55, y2: 130 });
    const branchLine = sketch.entities.at(-1) as CadLineEntity;

    const mirrored = mirrorSketchEntities(sketch, {
      entityIds: [conic.id, bezier.id, branchLine.id, spline.id],
      axisId: axis.id,
    });
    expect(mirrored.ok).toBe(true);
    if (!mirrored.ok) throw Error(mirrored.message);

    const copyConic = mirrored.sketch.entities.find(e => e.id === mirrored.entityIds[0]) as CadConicEntity;
    const copyBezier = mirrored.sketch.entities.find(e => e.id === mirrored.entityIds[1]) as CadBezierEntity;
    expect(copyBezier.startId).toBe(copyConic.endId);

    const symPairs = mirrored.sketch.constraints
      .filter(c => c.type === 'symmetricPoints')
      .map(c => (c.type === 'symmetricPoints' ? c.pointAId : ''));
    expect(new Set(symPairs).size).toBe(symPairs.length);
    expect(symPairs).not.toContain(spline.fitPointIds[1]);

    await solveClean(mirrored.sketch);
  });

  it('mirrors face-edge curves into ordinary drawing geometry and clears faceEdge/construction/taken flags', async () => {
    let sketch = addLine(createCadPart().sketch, { x1: 120, y1: -20, x2: 120, y2: 140, construction: true });
    const axis = sketch.entities.find(e => e.type === 'line') as CadLineEntity;
    sketch = fixAxis(sketch, axis);
    sketch = addConic(sketch, { start: { x: 20, y: 20 }, end: { x: 70, y: 20 }, control: { x: 45, y: 60 }, rho: 0.6 });
    const conic = sketch.entities.find(e => e.type === 'conic') as CadConicEntity;
    const faceIds = new Set([conic.id, ...entityPointIds(conic)]);
    sketch = {
      ...sketch,
      entities: sketch.entities.map(e =>
        faceIds.has(e.id) ? { ...e, faceEdge: true, construction: true, ...(e.id === conic.id ? { taken: true as const } : {}) } : e
      ),
    };

    const mirrored = mirrorSketchEntities(sketch, { entityIds: [conic.id], axisId: axis.id });
    expect(mirrored.ok).toBe(true);
    if (!mirrored.ok) throw Error(mirrored.message);

    const copy = mirrored.sketch.entities.find(e => e.id === mirrored.entityIds[0]) as CadConicEntity;
    expect(copy.faceEdge).toBeUndefined();
    expect(copy.taken).toBeUndefined();
    expect(copy.construction).toBeUndefined();
    for (const pointId of entityPointIds(copy)) {
      const pt = pointMap(mirrored.sketch).get(pointId)!;
      expect(pt.faceEdge).toBeUndefined();
      expect(pt.construction).toBe(false);
    }
    expect(validateCadDocument(documentOf(mirrored.sketch))).toEqual([]);
    expect(parseCadDocument(JSON.parse(JSON.stringify(documentOf(mirrored.sketch)))).parts[0]!.sketch).toEqual(mirrored.sketch);
    await solveClean(mirrored.sketch);
  });

  it('rejects degenerate or malformed ellipses, conics, Béziers, splines and spline handle selections cleanly', () => {
    let sketch = addLine(createCadPart().sketch, { x1: 100, y1: 0, x2: 100, y2: 100, construction: true });
    const axis = sketch.entities.find(e => e.type === 'line') as CadLineEntity;
    sketch = addEllipse(sketch, { center: { x: 30, y: 30 }, axis: { x: 60, y: 30 }, through: { x: 30, y: 50 } });
    const ellipse = sketch.entities.find(e => e.type === 'ellipse') as CadEllipseEntity;
    sketch = addConic(sketch, { start: { x: 10, y: 10 }, end: { x: 40, y: 10 }, control: { x: 25, y: 30 }, rho: 0.5 });
    const conic = sketch.entities.find(e => e.type === 'conic') as CadConicEntity;
    sketch = addBezier(sketch, {
      points: [
        { x: 10, y: 60 },
        { x: 30, y: 80 },
        { x: 50, y: 60 },
      ],
    });
    const bezier = sketch.entities.find(e => e.type === 'bezier') as CadBezierEntity;
    sketch = addSpline(sketch, {
      points: [
        { x: 10, y: 90 },
        { x: 30, y: 110 },
        { x: 50, y: 95 },
      ],
    });
    const spline = sketch.entities.find(e => e.type === 'spline') as CadSplineEntity;

    const badEllipse: CadSketch = {
      ...sketch,
      entities: sketch.entities.map(e => (e.id === ellipse.id && e.type === 'ellipse' ? { ...e, radius: 0 } : e)),
    };
    expect(mirrorSketchEntities(badEllipse, { entityIds: [ellipse.id], axisId: axis.id }).ok).toBe(false);

    for (const badRho of [0, 1, -0.5, Number.NaN]) {
      const badConic: CadSketch = {
        ...sketch,
        entities: sketch.entities.map(e => (e.id === conic.id && e.type === 'conic' ? { ...e, rho: badRho } : e)),
      };
      expect(mirrorSketchEntities(badConic, { entityIds: [conic.id], axisId: axis.id }).ok).toBe(false);
    }

    const badBezier: CadSketch = {
      ...sketch,
      entities: sketch.entities.map(e => (e.id === bezier.id && e.type === 'bezier' ? { ...e, controlPointIds: [bezier.startId] } : e)),
    };
    expect(mirrorSketchEntities(badBezier, { entityIds: [bezier.id], axisId: axis.id }).ok).toBe(false);

    const badSpline: CadSketch = {
      ...sketch,
      entities: sketch.entities.map(e => (e.id === spline.id && e.type === 'spline' ? { ...e, weights: [1] } : e)),
    };
    expect(mirrorSketchEntities(badSpline, { entityIds: [spline.id], axisId: axis.id }).ok).toBe(false);

    expect(mirrorSketchEntities(sketch, { entityIds: [splineHandleId(spline.id, 'start')], axisId: axis.id }).ok).toBe(false);
  });
});
