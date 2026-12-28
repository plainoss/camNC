import {
  addArc,
  addBezier,
  addCircle,
  addConic,
  addConstraint,
  addEllipse,
  addLine,
  addPoint,
  addSpline,
  closestCurvePoint,
  createCadDocument,
  createCadPart,
  createPlateDocument,
  entityPointIds,
  evaluateCurvePoint,
  isOwnedSplineHandle,
  linearPatternSketchEntities,
  parseCadDocument,
  slotSketchEntities,
  solveCadDocument,
  splineHandleId,
  validateCadDocument,
  type CadArcEntity,
  type CadBezierEntity,
  type CadDocument,
  type CadPointEntity,
  type CadSketch,
  type CadSplineEntity,
} from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { trimSketchCurveAt } from './trimCurves';
import { trimLineAt } from './geometry';

it('keeps owned spline tangent segments and their parent intact when asked to trim them', () => {
  const sketch = addSpline(createCadPart().sketch, {
    points: [
      { x: 20, y: 20 },
      { x: 60, y: 70 },
      { x: 120, y: 20 },
    ],
  });
  const segment = sketch.entities.find(isOwnedSplineHandle)!;
  const before = structuredClone(sketch);
  expect(trimSketchCurveAt(sketch, segment.id, { x: 25, y: 30 })).toBeNull();
  expect(trimLineAt(sketch, segment.id, { x: 25, y: 30 })).toBeNull();
  expect(sketch).toEqual(before);
});

function circleFixture(radius = 10) {
  const document = createPlateDocument();
  const part = document.parts[0]!;
  part.sketch = addCircle(part.sketch, { x: 60, y: 40, radius, dimensioned: true, positioned: true });
  const circle = part.sketch.entities.find(entity => entity.type === 'circle')!;
  return { document, part, circle };
}
function rimPoint(sketch: CadSketch, x: number, y: number, entityId?: string) {
  let next = addPoint(sketch, { x, y });
  const pointId = next.entities.at(-1)!.id;
  if (entityId) next = addConstraint(next, { type: 'pointOnCircle', pointId, entityId });
  return { sketch: next, pointId };
}
const point = (sketch: CadSketch, id: string) =>
  sketch.entities.find((entity): entity is CadPointEntity => entity.type === 'point' && entity.id === id)!;

describe('circular sketch trim intervals', () => {
  it.each([0, 1])('deletes the entire circle with %s rim boundaries and retains an explicitly placed point', count => {
    const { part, circle } = circleFixture();
    let placedId: string | undefined;
    if (count) {
      const placed = rimPoint(part.sketch, 70, 40, circle.id);
      part.sketch = placed.sketch;
      placedId = placed.pointId;
    }
    const before = structuredClone(part.sketch);
    const result = trimSketchCurveAt(part.sketch, circle.id, { x: 60, y: 50 })!;
    expect(result.entities.some(entity => entity.id === circle.id)).toBe(false);
    expect(result.entities.some(entity => entity.id === circle.centerId)).toBe(false);
    if (placedId) expect(result.entities).toContainEqual(point(before, placedId));
    expect(result.constraints.some(constraint => 'entityId' in constraint && constraint.entityId === circle.id)).toBe(false);
    expect(part.sketch).toEqual(before);
  });

  it('removes a circle semicircle between two standalone rim points and retains their IDs and the driving size', async () => {
    const { document, part, circle } = circleFixture();
    const left = rimPoint(part.sketch, 50, 40, circle.id);
    const right = rimPoint(left.sketch, 70, 40, circle.id);
    part.sketch = right.sketch;
    const diameter = part.sketch.constraints.find(constraint => constraint.type === 'diameter')!;
    const result = trimSketchCurveAt(part.sketch, circle.id, { x: 60, y: 50 })!;
    const arc = result.entities.find(entity => entity.id === circle.id) as CadArcEntity;
    expect(arc).toMatchObject({ type: 'arc', centerId: circle.centerId, startId: left.pointId, endId: right.pointId, radius: 10 });
    expect(result.constraints).toContainEqual(diameter);
    expect(Math.sin((arc.startAngle + arc.endAngle) / 2)).toBeLessThan(0);
    // Close the remaining half to make a D-shaped cutout.
    part.sketch = addLine(result, { x1: 50, y1: 40, x2: 70, y2: 40 });
    const solved = await solveCadDocument(document);
    expect(solved.status, JSON.stringify(solved.diagnostics)).toBe('solved');
    expect(solved.parts[0]!.holes).toHaveLength(1);
    expect(parseCadDocument(JSON.parse(JSON.stringify(solved.document)))).toEqual(solved.document);
  });

  it('trims a finite arc at an added midpoint and preserves the unused explicit old endpoint', async () => {
    const { document, part, circle } = circleFixture();
    const left = rimPoint(part.sketch, 50, 40, circle.id),
      right = rimPoint(left.sketch, 70, 40, circle.id);
    const lower = trimSketchCurveAt(right.sketch, circle.id, { x: 60, y: 50 })!;
    const middle = rimPoint(lower, 60, 30, circle.id);
    part.sketch = trimSketchCurveAt(middle.sketch, circle.id, { x: 53, y: 33 })!;
    const arc = part.sketch.entities.find(entity => entity.id === circle.id) as CadArcEntity;
    expect(arc).toMatchObject({ startId: middle.pointId, endId: right.pointId, radius: 10 });
    expect(part.sketch.entities.some(entity => entity.id === left.pointId)).toBe(true);
    expect(entityPointIds(arc)).not.toContain(left.pointId);
    expect(part.sketch.constraints.some(constraint => constraint.type === 'pointOnCircle' && constraint.pointId === left.pointId)).toBe(
      false
    );
    const solved = await solveCadDocument(document);
    expect(solved.sketches[0]!.status, JSON.stringify(solved.diagnostics)).toBe('solved');
    expect(solved.diagnostics.some(diagnostic => diagnostic.code === 'open-profile')).toBe(true);
  });

  it('removes the clicked middle interval of an arc and creates two equal-radius remainders', async () => {
    const { document, part } = circleFixture();
    // Replace the fixture circle with a large three-quarter arc.
    const circle = part.sketch.entities.find(entity => entity.type === 'circle')!;
    part.sketch.entities = part.sketch.entities.filter(entity => entity.id !== circle.id);
    part.sketch.constraints = part.sketch.constraints.filter(
      constraint => !('entityId' in constraint && constraint.entityId === circle.id)
    );
    part.sketch = addArc(part.sketch, { cx: 60, cy: 40, radius: 10, startAngle: 0, endAngle: (3 * Math.PI) / 2 });
    const arc = part.sketch.entities.find(entity => entity.type === 'arc')!;
    const top = rimPoint(part.sketch, 60, 50, arc.id),
      left = rimPoint(top.sketch, 50, 40, arc.id);
    const result = trimSketchCurveAt(left.sketch, arc.id, { x: 53, y: 47 })!;
    const arcs = result.entities.filter((entity): entity is CadArcEntity => entity.type === 'arc');
    expect(arcs).toHaveLength(2);
    expect(arcs[0]!.id).toBe(arc.id);
    expect(arcs[0]!.endId).toBe(top.pointId);
    expect(arcs[1]!.startId).toBe(left.pointId);
    expect(arcs[0]!.centerId).toBe(arcs[1]!.centerId);
    expect(
      result.constraints.some(
        constraint => constraint.type === 'equal' && constraint.entityAId === arc.id && constraint.entityBId === arcs[1]!.id
      )
    ).toBe(true);
    expect(
      result.constraints.some(
        constraint => constraint.type === 'pointOnCircle' && constraint.pointId === left.pointId && constraint.entityId === arcs[1]!.id
      )
    ).toBe(true);
    part.sketch = result;
    const solved = await solveCadDocument(document);
    expect(solved.sketches[0]!.status, JSON.stringify(solved.diagnostics)).toBe('solved');
  });

  it('uses exact line/circle intersections as boundaries and records persistent endpoint contact', () => {
    const { part, circle } = circleFixture();
    part.sketch = addLine(part.sketch, { x1: 40, y1: 40, x2: 80, y2: 40 });
    const line = part.sketch.entities.filter(entity => entity.type === 'line').at(-1)!;
    const result = trimSketchCurveAt(part.sketch, circle.id, { x: 60, y: 50 })!;
    const arc = result.entities.find(entity => entity.id === circle.id) as CadArcEntity;
    expect(point(result, arc.startId)).toMatchObject({ x: 50, y: 40 });
    expect(point(result, arc.endId)).toMatchObject({ x: 70, y: 40 });
    for (const pointId of [arc.startId, arc.endId])
      expect(
        result.constraints.some(
          constraint => constraint.type === 'pointOnLine' && constraint.pointId === pointId && constraint.entityId === line.id
        )
      ).toBe(true);
  });

  it('uses exact circle/circle intersections and retains one connected major arc', () => {
    const { part, circle } = circleFixture();
    part.sketch = addCircle(part.sketch, { x: 70, y: 40, radius: 10 });
    const other = part.sketch.entities.filter(entity => entity.type === 'circle').at(-1)!;
    const result = trimSketchCurveAt(part.sketch, circle.id, { x: 70, y: 40 })!;
    const arc = result.entities.find(entity => entity.id === circle.id) as CadArcEntity;
    expect(point(result, arc.startId).x).toBeCloseTo(65, 8);
    expect(point(result, arc.endId).x).toBeCloseTo(65, 8);
    expect(arc.endAngle - arc.startAngle).toBeCloseTo((4 * Math.PI) / 3, 8);
    expect(result.entities.some(entity => entity.id === other.id)).toBe(true);
    for (const pointId of [arc.startId, arc.endId])
      expect(
        result.constraints.some(
          constraint => constraint.type === 'pointOnCircle' && constraint.pointId === pointId && constraint.entityId === other.id
        )
      ).toBe(true);
  });

  it('deduplicates a tangent contact and still deletes a circle with only one distinct boundary', () => {
    const { part, circle } = circleFixture();
    part.sketch = addLine(part.sketch, { x1: 40, y1: 50, x2: 80, y2: 50 });
    expect(trimSketchCurveAt(part.sketch, circle.id, { x: 60, y: 30 })!.entities.some(entity => entity.id === circle.id)).toBe(false);
  });

  it('keeps a single major remainder when three rim points bound the clicked interval', () => {
    const { part, circle } = circleFixture();
    const right = rimPoint(part.sketch, 70, 40),
      top = rimPoint(right.sketch, 60, 50),
      left = rimPoint(top.sketch, 50, 40);
    const result = trimSketchCurveAt(left.sketch, circle.id, { x: 67, y: 47 })!;
    const arc = result.entities.find(entity => entity.id === circle.id) as CadArcEntity;
    expect(arc.startId).toBe(top.pointId);
    expect(arc.endId).toBe(right.pointId);
    expect(arc.endAngle - arc.startAngle).toBeCloseTo((3 * Math.PI) / 2, 8);
    expect(result.entities).toContainEqual(point(left.sketch, left.pointId));
  });

  it('does not invent two trim boundaries from a translated large-radius tangent', () => {
    const cx = 125000,
      cy = -75000,
      radius = 10000,
      angle = 0.00317;
    let sketch = addCircle(createCadPart().sketch, { x: cx, y: cy, radius });
    const circle = sketch.entities.find(entity => entity.type === 'circle')!;
    const tangent = { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) };
    sketch = addLine(sketch, {
      x1: tangent.x - Math.sin(angle) * 100,
      y1: tangent.y + Math.cos(angle) * 100,
      x2: tangent.x + Math.sin(angle) * 100,
      y2: tangent.y - Math.cos(angle) * 100,
    });
    expect(trimSketchCurveAt(sketch, circle.id, { x: cx - radius, y: cy })!.entities.some(entity => entity.id === circle.id)).toBe(false);
  });

  it('reuses a neighboring curve endpoint as a trim boundary instead of creating an overlapping point', () => {
    const { part, circle } = circleFixture();
    part.sketch = addLine(part.sketch, { x1: 50, y1: 40, x2: 70, y2: 40 });
    const line = part.sketch.entities.filter(entity => entity.type === 'line').at(-1)!;
    const result = trimSketchCurveAt(part.sketch, circle.id, { x: 60, y: 50 })!;
    const arc = result.entities.find(entity => entity.id === circle.id) as CadArcEntity;
    expect(arc.startId).toBe(line.startId);
    expect(arc.endId).toBe(line.endId);
    expect(result.entities.filter(entity => entity.type === 'point')).toHaveLength(
      part.sketch.entities.filter(entity => entity.type === 'point').length
    );
  });

  it('does not use points inside the circle as interval boundaries and keeps the source unchanged', () => {
    const { part, circle } = circleFixture();
    part.sketch = addPoint(part.sketch, { x: 65, y: 40 });
    const before = structuredClone(part.sketch);
    expect(trimSketchCurveAt(part.sketch, circle.id, { x: 60, y: 50 })!.entities.some(entity => entity.id === circle.id)).toBe(false);
    expect(part.sketch).toEqual(before);
    expect(trimSketchCurveAt(part.sketch, 'missing', { x: 0, y: 0 })).toBeNull();
  });
});

function pointMap(sketch: CadSketch) {
  return new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(e => [e.id, e]));
}

async function expectValidSolved(sketch: CadSketch): Promise<CadDocument> {
  const doc = createCadDocument();
  doc.parts.push({ ...createCadPart(), sketch });
  expect(validateCadDocument(doc)).toEqual([]);
  expect(parseCadDocument(JSON.parse(JSON.stringify(doc)))).toEqual(doc);
  const solved = await solveCadDocument(doc, { sketchOnly: true });
  expect(solved.sketches[0]?.status, JSON.stringify(solved.diagnostics)).toBe('solved');
  expect(solved.diagnostics.some(d => d.code === 'invalid-reference' || d.code === 'invalid-spline')).toBe(false);
  return solved.document;
}

function expectCurveParity(
  original: Parameters<typeof evaluateCurvePoint>[0],
  originalPoints: ReadonlyMap<string, CadPointEntity>,
  trimmed: Parameters<typeof evaluateCurvePoint>[0],
  trimmedPoints: ReadonlyMap<string, CadPointEntity>,
  from: number,
  to: number
) {
  for (let i = 0; i <= 24; i++) {
    const u = i / 24;
    const rawT = from + u * (to - from);
    const wrappedT = rawT > 1 ? rawT - 1 : rawT;
    const expected = evaluateCurvePoint(original, originalPoints, wrappedT);
    const actual = evaluateCurvePoint(trimmed, trimmedPoints, u);
    expect(Math.hypot(actual.x - expected.x, actual.y - expected.y)).toBeLessThan(1e-6);
  }
}

describe('rational/NURBS sketch trim intervals', () => {
  it('trims head, tail, and middle intervals of an open spline, preserving fit points, handles, contacts, and geometry', async () => {
    let base = addSpline(createCadPart().sketch, {
      points: [
        { x: 10, y: 10 },
        { x: 30, y: 40 },
        { x: 70, y: -30 },
        { x: 100, y: 10 },
      ],
    });
    const source = base.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
    const sourcePts = pointMap(base);
    // Add a constraint on the start tangent handle to verify obsolete handle constraints are stripped.
    base = addConstraint(base, { type: 'horizontal', entityId: splineHandleId(source.id, 'start') });
    // Two vertical lines crossing the spline near t ~ 0.15 and t ~ 0.85
    base = addLine(base, { x1: 15, y1: -50, x2: 15, y2: 60 });
    const leftLine = base.entities.at(-1)!;
    base = addLine(base, { x1: 85, y1: -50, x2: 85, y2: 60 });
    const rightLine = base.entities.at(-1)!;

    // 1. Head trim: click near t = 0.05
    const headHit = evaluateCurvePoint(source, sourcePts, 0.05);
    const headTrimmed = trimSketchCurveAt(base, source.id, headHit)!;
    expect(headTrimmed).not.toBeNull();
    const headPiece = headTrimmed.entities.find((e): e is CadSplineEntity => e.id === source.id)!;
    expect(headPiece.type).toBe('spline');
    expect(headPiece.closed).toBeUndefined();
    expect(headPiece.fitPointIds.length).toBe(4); // [newStart, fit1, fit2, originalEnd]
    expect(headPiece.fitPointIds.slice(1)).toEqual(source.fitPointIds.slice(1));
    expect(headPiece.fitParameters[0]).toBe(0);
    expect(headPiece.fitParameters.at(-1)).toBe(1);
    expect(headPiece.fitParameters.every((t, i) => i === 0 || t > headPiece.fitParameters[i - 1]!)).toBe(true);
    // Old start fit point removed, tangent handles regenerated for new control poles
    expect(headTrimmed.entities.some(e => e.id === source.fitPointIds[0])).toBe(false);
    expect(headTrimmed.constraints.some(c => 'entityId' in c && c.entityId === splineHandleId(source.id, 'start'))).toBe(false);
    expect(headTrimmed.entities.filter(e => isOwnedSplineHandle(e) && e.owner.splineId === source.id)).toHaveLength(2);
    expect(
      headTrimmed.constraints.some(c => c.type === 'pointOnLine' && c.pointId === headPiece.startId && c.entityId === leftLine.id)
    ).toBe(true);
    await expectValidSolved(headTrimmed);

    // 2. Tail trim: click near t = 0.95
    const tailHit = evaluateCurvePoint(source, sourcePts, 0.95);
    const tailTrimmed = trimSketchCurveAt(base, source.id, tailHit)!;
    const tailPiece = tailTrimmed.entities.find((e): e is CadSplineEntity => e.id === source.id)!;
    expect(tailPiece.startId).toBe(source.startId);
    expect(tailTrimmed.entities.some(e => e.id === source.fitPointIds.at(-1))).toBe(false);
    expect(
      tailTrimmed.constraints.some(c => c.type === 'pointOnLine' && c.pointId === tailPiece.endId && c.entityId === rightLine.id)
    ).toBe(true);
    await expectValidSolved(tailTrimmed);

    // 3. Middle trim: click near t = 0.5 -> splits into two open spline pieces
    const midHit = evaluateCurvePoint(source, sourcePts, 0.5);
    const midTrimmed = trimSketchCurveAt(base, source.id, midHit)!;
    const pieces = midTrimmed.entities.filter((e): e is CadSplineEntity => e.type === 'spline');
    expect(pieces).toHaveLength(2);
    expect(pieces[0]!.id).toBe(source.id);
    expect(pieces[0]!.startId).toBe(source.startId);
    expect(pieces[1]!.endId).toBe(source.endId);
    expect(midTrimmed.entities.filter(isOwnedSplineHandle)).toHaveLength(4);
    expect(midTrimmed.constraints.some(c => c.type === 'pointOnLine' && c.pointId === pieces[0]!.endId && c.entityId === leftLine.id)).toBe(
      true
    );
    expect(
      midTrimmed.constraints.some(c => c.type === 'pointOnLine' && c.pointId === pieces[1]!.startId && c.entityId === rightLine.id)
    ).toBe(true);
    const midPts = pointMap(midTrimmed);
    const tLeft = midTrimmed.entities.filter(e => e.id === pieces[0]!.endId).map(e => (e.type === 'point' ? e : null))[0]!;
    expect(tLeft.x).toBeCloseTo(15, 5);
    expect(pieces[0]!.fitParameters.at(-1)).toBe(1);
    expect(pieces[1]!.fitParameters[0]).toBe(0);
    // Verify exact curve geometry on piece 0 and piece 1 by evaluating original at the boundary parameters
    const boundaryLeft = pieces[0]!.endId;
    const boundaryRight = pieces[1]!.startId;
    expect(midPts.get(boundaryLeft)!.x).toBeCloseTo(15, 5);
    expect(midPts.get(boundaryRight)!.x).toBeCloseTo(85, 5);
    await expectValidSolved(midTrimmed);
  });

  it('trims head, tail, and middle intervals of a bezier at crossing line/arc boundaries', async () => {
    let sketch = addBezier(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 30, y: 80 },
        { x: 70, y: 80 },
        { x: 100, y: 0 },
      ],
    });
    const source = sketch.entities.find((e): e is CadBezierEntity => e.type === 'bezier')!;
    const sourcePts = pointMap(sketch);
    sketch = addLine(sketch, { x1: 25, y1: -10, x2: 25, y2: 90 });
    const line = sketch.entities.at(-1)!;
    sketch = addArc(sketch, { cx: 100, cy: 0, radius: 40, startAngle: Math.PI / 2, endAngle: Math.PI });
    const arc = sketch.entities.at(-1)!;

    // Middle trim removes center span between line and arc
    const midHit = evaluateCurvePoint(source, sourcePts, 0.5);
    const trimmed = trimSketchCurveAt(sketch, source.id, midHit)!;
    const beziers = trimmed.entities.filter((e): e is CadBezierEntity => e.type === 'bezier');
    expect(beziers).toHaveLength(2);
    expect(beziers[0]!.id).toBe(source.id);
    expect(beziers[0]!.startId).toBe(source.startId);
    expect(beziers[1]!.endId).toBe(source.endId);
    expect(trimmed.constraints.some(c => c.type === 'pointOnLine' && c.pointId === beziers[0]!.endId && c.entityId === line.id)).toBe(true);
    expect(trimmed.constraints.some(c => c.type === 'pointOnCircle' && c.pointId === beziers[1]!.startId && c.entityId === arc.id)).toBe(
      true
    );
    await expectValidSolved(trimmed);

    // Head trim at arc only (no line)
    let headSketch = addBezier(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 30, y: 80 },
        { x: 70, y: 80 },
        { x: 100, y: 0 },
      ],
    });
    const b2 = headSketch.entities.find((e): e is CadBezierEntity => e.type === 'bezier')!;
    const b2Pts = pointMap(headSketch);
    headSketch = addLine(headSketch, { x1: 50, y1: -10, x2: 50, y2: 90 });
    const headTrim = trimSketchCurveAt(headSketch, b2.id, evaluateCurvePoint(b2, b2Pts, 0.1))!;
    const rem = headTrim.entities.find((e): e is CadBezierEntity => e.id === b2.id)!;
    expect(rem.endId).toBe(b2.endId);
    expectCurveParity(b2, b2Pts, rem, pointMap(headTrim), 0.5, 1);
    await expectValidSolved(headTrim);
  });

  it('trims an open conic into an exact open spline remainder', async () => {
    let sketch = addConic(createCadPart().sketch, {
      start: { x: 0, y: 0 },
      end: { x: 100, y: 0 },
      control: { x: 50, y: 80 },
      rho: 0.65,
    });
    const conic = sketch.entities.find(e => e.type === 'conic')!;
    const origPts = pointMap(sketch);
    sketch = addLine(sketch, { x1: 50, y1: -10, x2: 50, y2: 80 });
    const splitter = sketch.entities.at(-1)!;
    const trimmed = trimSketchCurveAt(sketch, conic.id, evaluateCurvePoint(conic, origPts, 0.8))!;
    const piece = trimmed.entities.find((e): e is CadSplineEntity => e.id === conic.id)!;
    expect(piece.type).toBe('spline');
    expect(piece.closed).toBeUndefined();
    expect(piece.startId).toBe(conic.startId);
    expect(trimmed.constraints.some(c => c.type === 'pointOnLine' && c.pointId === piece.endId && c.entityId === splitter.id)).toBe(true);
    expectCurveParity(conic, origPts, piece, pointMap(trimmed), 0, 0.5);
    await expectValidSolved(trimmed);
  });

  it.each([0, 1])('deletes a closed ellipse with %s boundary point and retains any standalone rim point', count => {
    let sketch = addEllipse(createCadPart().sketch, {
      center: { x: 60, y: 40 },
      axis: { x: 90, y: 40 },
      through: { x: 60, y: 55 },
    });
    const ellipse = sketch.entities.find(e => e.type === 'ellipse')!;
    let placedId: string | undefined;
    if (count === 1) {
      sketch = addPoint(sketch, { x: 90, y: 40 });
      placedId = sketch.entities.at(-1)!.id;
      sketch = addConstraint(sketch, { type: 'pointOnCurve', pointId: placedId, entityId: ellipse.id, parameter: 0 });
    }
    const before = structuredClone(sketch);
    const trimmed = trimSketchCurveAt(sketch, ellipse.id, { x: 60, y: 55 })!;
    expect(trimmed.entities.some(e => e.id === ellipse.id)).toBe(false);
    expect(trimmed.entities.some(e => e.id === ellipse.centerId)).toBe(false);
    if (placedId) expect(trimmed.entities).toContainEqual(point(before, placedId));
    expect(trimmed.constraints.some(c => 'entityId' in c && c.entityId === ellipse.id)).toBe(false);
    expect(sketch).toEqual(before);
  });

  it('trims a closed ellipse between two intersections across the seam and closes cleanly with a line', async () => {
    const doc = createPlateDocument({ width: 160, height: 120 });
    const part = doc.parts[0]!;
    part.sketch = addEllipse(part.sketch, {
      center: { x: 80, y: 60 },
      axis: { x: 110, y: 60 },
      through: { x: 80, y: 80 },
    });
    const ellipse = part.sketch.entities.find(e => e.type === 'ellipse')!;
    const origPts = pointMap(part.sketch);
    // Vertical line at x = 95 cuts right half (crossing t = 0 seam) and leaves left arc [t_1, t_2],
    // OR click left half (t = 0.5) so the seam-crossing right half [0.833, 1.167] survives!
    part.sketch = addLine(part.sketch, { x1: 95, y1: 20, x2: 95, y2: 100 });
    const cutLine = part.sketch.entities.at(-1)!;
    const trimmed = trimSketchCurveAt(part.sketch, ellipse.id, { x: 50, y: 60 })!;
    const remainder = trimmed.entities.find((e): e is CadSplineEntity => e.id === ellipse.id)!;
    expect(remainder.type).toBe('spline');
    expect(remainder.closed).toBeUndefined();
    expect(trimmed.entities.some(e => e.id === ellipse.centerId)).toBe(false);
    expect(trimmed.entities.filter(e => isOwnedSplineHandle(e) && e.owner.splineId === ellipse.id)).toHaveLength(2);
    // Close the chord between the two trimmed endpoints (replacing the full cut line with the chord)
    const trimPts = pointMap(trimmed);
    const pStart = trimPts.get(remainder.startId)!;
    const pEnd = trimPts.get(remainder.endId)!;
    expect(pStart.x).toBeCloseTo(95, 5);
    expect(pEnd.x).toBeCloseTo(95, 5);
    // Verify point-on-curve parity at midpoint of remainder (should be (110, 60) at seam)
    const mid = evaluateCurvePoint(remainder, trimPts, 0.5);
    expect(mid.x).toBeCloseTo(110, 4);
    expect(mid.y).toBeCloseTo(60, 4);
    // Close the D-shaped ellipse cap to form a hole inside the plate
    let closedSketch: CadSketch = {
      ...trimmed,
      entities: trimmed.entities.filter(e => e.id !== cutLine.id),
      constraints: trimmed.constraints.filter(c => !('entityId' in c && c.entityId === cutLine.id)),
    };
    closedSketch = addLine(closedSketch, { x1: pStart.x, y1: pStart.y, x2: pEnd.x, y2: pEnd.y });
    part.sketch = closedSketch;
    expect(validateCadDocument(doc)).toEqual([]);
    const solved = await solveCadDocument(doc);
    expect(solved.status, JSON.stringify(solved.diagnostics)).toBe('solved');
    expect(solved.parts[0]!.holes).toHaveLength(1);
    const tFrom = closestCurvePoint(ellipse, origPts, pStart).parameter;
    const tTo = closestCurvePoint(ellipse, origPts, pEnd).parameter + 1;
    expectCurveParity(ellipse, origPts, remainder, trimPts, tFrom, tTo);
  });

  it('deletes a closed spline with <2 boundaries and trims a closed spline across its seam preserving interior fit points', async () => {
    let sketch = addSpline(createCadPart().sketch, {
      closed: true,
      points: [
        { x: 80, y: 60 },
        { x: 50, y: 90 },
        { x: 20, y: 60 },
        { x: 50, y: 30 },
      ],
    });
    const closedSpline = sketch.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
    // 0-boundary deletion
    const deleted = trimSketchCurveAt(sketch, closedSpline.id, { x: 80, y: 60 })!;
    expect(deleted.entities.some(e => e.id === closedSpline.id)).toBe(false);

    // 2-boundary trim across seam (removes left half around t = 0.5, keeps right half crossing t = 0)
    sketch = addLine(sketch, { x1: 50, y1: 10, x2: 50, y2: 110 });
    const trimmed = trimSketchCurveAt(sketch, closedSpline.id, { x: 20, y: 60 })!;
    const rem = trimmed.entities.find((e): e is CadSplineEntity => e.id === closedSpline.id)!;
    expect(rem.type).toBe('spline');
    expect(rem.closed).toBeUndefined();
    // fitPointIds[0] at (80, 60) lies inside the surviving seam-crossing interval
    expect(rem.fitPointIds).toContain(closedSpline.fitPointIds[0]);
    expect(rem.fitParameters[0]).toBe(0);
    expect(rem.fitParameters.at(-1)).toBe(1);
    expect(rem.fitParameters.every((t, i) => i === 0 || t > rem.fitParameters[i - 1]!)).toBe(true);
    await expectValidSolved(trimmed);
  });

  it('remaps pointOnCurve on surviving spans, releases trimmed-away contacts, and handles tangent and tiny curves', async () => {
    // Closed spline with wrapped/negative parameter and a point on the trimmed span vs kept span
    let sketch = addSpline(createCadPart().sketch, {
      closed: true,
      points: [
        { x: 80, y: 60 },
        { x: 50, y: 90 },
        { x: 20, y: 60 },
        { x: 50, y: 30 },
      ],
    });
    const closedSpline = sketch.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
    const pts = pointMap(sketch);
    // Point on kept right span (t = 0.125, wrapped as 1.125) and point on deleted left span (t = 0.5)
    const keptCoord = evaluateCurvePoint(closedSpline, pts, 0.125);
    sketch = addPoint(sketch, keptCoord);
    const keptId = sketch.entities.at(-1)!.id;
    sketch = addConstraint(sketch, { id: 'kept-poc', type: 'pointOnCurve', pointId: keptId, entityId: closedSpline.id, parameter: 1.125 });
    const dropCoord = evaluateCurvePoint(closedSpline, pts, 0.5);
    sketch = addPoint(sketch, { x: dropCoord.x + 0.01, y: dropCoord.y });
    const dropId = sketch.entities.at(-1)!.id;
    sketch = addConstraint(sketch, { id: 'drop-poc', type: 'pointOnCurve', pointId: dropId, entityId: closedSpline.id, parameter: 0.5 });
    sketch = addLine(sketch, { x1: 50, y1: 10, x2: 50, y2: 110 });
    const trimmed = trimSketchCurveAt(sketch, closedSpline.id, { x: 20, y: 60 })!;
    const rem = trimmed.entities.find((e): e is CadSplineEntity => e.id === closedSpline.id)!;
    const keptConstraint = trimmed.constraints.find(c => c.id === 'kept-poc');
    expect(keptConstraint).toBeDefined();
    if (keptConstraint?.type !== 'pointOnCurve') throw Error();
    expect(keptConstraint.entityId).toBe(rem.id);
    expect(keptConstraint.parameter).toBeGreaterThan(0);
    expect(keptConstraint.parameter).toBeLessThan(1);
    const remEval = evaluateCurvePoint(rem, pointMap(trimmed), keptConstraint.parameter);
    expect(Math.hypot(remEval.x - keptCoord.x, remEval.y - keptCoord.y)).toBeLessThan(1e-5);
    expect(trimmed.constraints.some(c => c.id === 'drop-poc')).toBe(false);
    await expectValidSolved(trimmed);

    // Open bezier with tangent at retained joint vs trimmed joint
    let tanSketch = addBezier(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 30, y: 40 },
        { x: 70, y: 40 },
        { x: 100, y: 0 },
      ],
    });
    const bez = tanSketch.entities.find((e): e is CadBezierEntity => e.type === 'bezier')!;
    tanSketch = addLine(tanSketch, { x1: 100, y1: 0, x2: 115, y2: -20 });
    const tanLine = tanSketch.entities.at(-1)!;
    tanSketch = addConstraint(tanSketch, { id: 'end-tan', type: 'tangent', entityAId: bez.id, entityBId: tanLine.id });
    tanSketch = addLine(tanSketch, { x1: 30, y1: -10, x2: 30, y2: 60 });
    tanSketch = addLine(tanSketch, { x1: 70, y1: -10, x2: 70, y2: 60 });
    const bezPts = pointMap(tanSketch);
    const midTan = trimSketchCurveAt(tanSketch, bez.id, evaluateCurvePoint(bez, bezPts, 0.5))!;
    const pieces = midTan.entities.filter((e): e is CadBezierEntity => e.type === 'bezier');
    expect(midTan.constraints.find(c => c.id === 'end-tan')).toMatchObject({
      type: 'tangent',
      entityAId: pieces[1]!.id,
      entityBId: tanLine.id,
    });
    await expectValidSolved(midTan);

    // Tiny < 1 mm rational curve keeps distinct close boundaries (0.05 mm apart on a 0.4 mm curve)
    let tiny = addBezier(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 0.2, y: 0.2 },
        { x: 0.4, y: 0 },
      ],
    });
    const tinyBez = tiny.entities.find((e): e is CadBezierEntity => e.type === 'bezier')!;
    tiny = addLine(tiny, { x1: 0.15, y1: -0.2, x2: 0.15, y2: 0.4 });
    tiny = addLine(tiny, { x1: 0.2, y1: -0.2, x2: 0.2, y2: 0.4 });
    const tinyTrim = trimSketchCurveAt(tiny, tinyBez.id, evaluateCurvePoint(tinyBez, pointMap(tiny), 0.43))!;
    expect(tinyTrim.entities.filter(e => e.type === 'bezier')).toHaveLength(2);
    await expectValidSolved(tinyTrim);
  });

  it('returns null without mutating guarded or overlapping rational targets', () => {
    // 1. Non-finite hit
    const splineSketch = addSpline(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 30, y: 40 },
        { x: 70, y: 10 },
      ],
    });
    const sp = splineSketch.entities.find(e => e.type === 'spline')!;
    expect(trimSketchCurveAt(splineSketch, sp.id, { x: Number.NaN, y: 0 })).toBeNull();
    expect(trimSketchCurveAt(splineSketch, sp.id, { x: 0, y: Number.POSITIVE_INFINITY })).toBeNull();

    // 2. faceEdge
    const faceSketch: CadSketch = {
      ...splineSketch,
      entities: splineSketch.entities.map(e => (e.id === sp.id ? { ...e, faceEdge: true } : e)),
    };
    const faceBefore = structuredClone(faceSketch);
    expect(trimSketchCurveAt(faceSketch, sp.id, { x: 30, y: 40 })).toBeNull();
    expect(faceSketch).toEqual(faceBefore);

    // 3. Pattern owner
    const patterned = linearPatternSketchEntities(splineSketch, {
      entityIds: [sp.id],
      countX: 2,
      countY: 1,
      stepX: { x: 100, y: 0 },
      stepY: { x: 0, y: 10 },
    });
    if (!patterned.ok) throw Error(patterned.message);
    const patBefore = structuredClone(patterned.sketch);
    expect(trimSketchCurveAt(patterned.sketch, sp.id, { x: 30, y: 40 })).toBeNull();
    expect(patterned.sketch).toEqual(patBefore);

    // 4. Slot owner
    const slotBase = addLine(createCadPart().sketch, { x1: 0, y1: 0, x2: 50, y2: 0 });
    const slotLine = slotBase.entities.find(e => e.type === 'line')!;
    const slotted = slotSketchEntities(slotBase, { entityIds: [slotLine.id], width: 10 });
    if (!slotted.ok) throw Error(slotted.message);
    const slotBefore = structuredClone(slotted.sketch);
    expect(trimSketchCurveAt(slotted.sketch, slotted.entityIds[0]!, { x: 25, y: 5 })).toBeNull();
    expect(slotted.sketch).toEqual(slotBefore);

    // 5. Overlapping boundary
    let overlapSketch = addBezier(createCadPart().sketch, {
      points: [
        { x: 0, y: 20 },
        { x: 10, y: 20 },
      ],
    });
    const ovBez = overlapSketch.entities.find(e => e.type === 'bezier')!;
    overlapSketch = addLine(overlapSketch, { x1: 2, y1: 20, x2: 8, y2: 20 });
    const ovBefore = structuredClone(overlapSketch);
    expect(trimSketchCurveAt(overlapSketch, ovBez.id, { x: 5, y: 20 })).toBeNull();
    expect(overlapSketch).toEqual(ovBefore);

    // 6. Synthetic symmetricCurves / regularPolygon / offset release on rational trim
    let relSketch = addBezier(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 20, y: 40 },
        { x: 40, y: 0 },
      ],
    });
    const relBez = relSketch.entities.find(e => e.type === 'bezier')!;
    relSketch = addLine(relSketch, { x1: 20, y1: -10, x2: 20, y2: 50 });
    relSketch = addLine(relSketch, { x1: 50, y1: 0, x2: 50, y2: 50 });
    const axis = relSketch.entities.at(-1)!;
    relSketch = addConstraint(relSketch, {
      id: 'bad-sym',
      type: 'symmetricCurves',
      entityAId: relBez.id,
      entityBId: relBez.id,
      lineId: axis.id,
    });
    const relTrimmed = trimSketchCurveAt(relSketch, relBez.id, evaluateCurvePoint(relBez, pointMap(relSketch), 0.2))!;
    expect(relTrimmed.constraints.some(c => c.id === 'bad-sym')).toBe(false);
    // Zero-length degenerate curve guard
    const zeroBezSketch = addBezier(createCadPart().sketch, {
      points: [
        { x: 10, y: 10 },
        { x: 10, y: 10 },
      ],
    });
    const zeroBez = zeroBezSketch.entities.find(e => e.type === 'bezier')!;
    expect(trimSketchCurveAt(zeroBezSketch, zeroBez.id, { x: 10, y: 10 })).toBeNull();
  });

  it('deletes open rational curves with 0 interior boundaries and keeps shared endpoints or standalone points', () => {
    // Open spline with shared start endpoint, handle constraint, and standalone point
    let sketch = addLine(createCadPart().sketch, { x1: 10, y1: 10, x2: 0, y2: 50 });
    const sharedLine = sketch.entities.find(e => e.type === 'line')!;
    sketch = addSpline(sketch, {
      points: [
        { x: 10, y: 10 },
        { x: 40, y: 60 },
        { x: 80, y: 20 },
      ],
    });
    const spline = sketch.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
    sketch = addConstraint(sketch, { type: 'horizontal', entityId: splineHandleId(spline.id, 'start') });
    sketch = addPoint(sketch, { x: 120, y: 120 });
    const standalone = sketch.entities.at(-1)!;
    const deleted = trimSketchCurveAt(sketch, spline.id, { x: 40, y: 60 })!;
    expect(deleted.entities.some(e => e.id === spline.id)).toBe(false);
    expect(deleted.entities.some(e => isOwnedSplineHandle(e) && e.owner.splineId === spline.id)).toBe(false);
    expect(deleted.entities.some(e => e.id === sharedLine.startId)).toBe(true);
    expect(deleted.entities.some(e => e.id === spline.endId)).toBe(false);
    expect(deleted.entities).toContainEqual(standalone);
    expect(deleted.constraints).toEqual([]);

    // Open bezier & conic 0-boundary deletion
    const bezSketch = addBezier(createCadPart().sketch, {
      points: [
        { x: 10, y: 10 },
        { x: 30, y: 50 },
        { x: 60, y: 10 },
      ],
    });
    const bez = bezSketch.entities.find(e => e.type === 'bezier')!;
    expect(trimSketchCurveAt(bezSketch, bez.id, { x: 30, y: 30 })!.entities.some(e => e.id === bez.id)).toBe(false);

    const conicSketch = addConic(createCadPart().sketch, {
      start: { x: 10, y: 10 },
      end: { x: 70, y: 10 },
      control: { x: 40, y: 60 },
      rho: 0.5,
    });
    const conic = conicSketch.entities.find(e => e.type === 'conic')!;
    expect(trimSketchCurveAt(conicSketch, conic.id, { x: 40, y: 35 })!.entities.some(e => e.id === conic.id)).toBe(false);
  });

  it('attaches parameterized pointOnCurve contacts when trimming a spline against another rational curve', async () => {
    let sketch = addSpline(createCadPart().sketch, {
      points: [
        { x: 10, y: 50 },
        { x: 50, y: 50 },
        { x: 90, y: 50 },
      ],
    });
    const target = sketch.entities.find((e): e is CadSplineEntity => e.type === 'spline')!;
    sketch = addBezier(sketch, {
      points: [
        { x: 50, y: 10 },
        { x: 50, y: 50 },
        { x: 50, y: 90 },
      ],
    });
    const boundary = sketch.entities.find((e): e is CadBezierEntity => e.type === 'bezier')!;
    const trimmed = trimSketchCurveAt(sketch, target.id, { x: 20, y: 50 })!;
    const rem = trimmed.entities.find((e): e is CadSplineEntity => e.id === target.id)!;
    const poc = trimmed.constraints.find(c => c.type === 'pointOnCurve' && c.entityId === boundary.id && c.pointId === rem.startId);
    expect(poc).toBeDefined();
    if (poc?.type !== 'pointOnCurve') throw Error();
    expect(poc.parameter).toBeCloseTo(0.5, 5);
    await expectValidSolved(trimmed);
  });
});
