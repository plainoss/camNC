import { describe, expect, it } from 'vitest';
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
  applyCadDocumentIdRemap,
  createCadDocument,
  createCadPart,
  entityPointIds,
  evaluateCadDocument,
  evaluateCurvePoint,
  evaluateCurveTangent,
  evaluateRationalCurve,
  extendSketchCurve,
  fitSplineData,
  insertPeriodicRationalKnot,
  parseCadDocument,
  insertCurveControlPoint,
  removeEntity,
  setConicRho,
  solveCadDocument,
  splitSketchCurve,
  tessellateCurve,
  validateCadDocument,
} from './index';
import { fixedConstraintConflicts } from './fixedConstraints';
import type { CadEntity, CadPointEntity, CadSketch } from './types';
const points = (sketch: CadSketch) => new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(e => [e.id, e]));
function document(sketch: CadSketch) {
  const doc = createCadDocument();
  doc.parts.push({ ...createCadPart(), sketch });
  return doc;
}
const lastCurve = (sketch: CadSketch) => sketch.entities.at(-1)! as Exclude<CadEntity, { type: 'point' }>;
describe('analytic editable sketch curves', () => {
  it('evaluates conic rho as the exact midpoint apex fraction and persists it', () => {
    let sketch = addConic(createCadPart().sketch, { start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, control: { x: 50, y: 80 }, rho: 0.25 });
    const curve = lastCurve(sketch);
    expect(evaluateCurvePoint(curve, points(sketch), 0.5).x).toBeCloseTo(50, 10);
    expect(evaluateCurvePoint(curve, points(sketch), 0.5).y).toBeCloseTo(20, 10);
    sketch = setConicRho(sketch, curve.id, 0.75);
    expect(evaluateCurvePoint(lastCurve(sketch), points(sketch), 0.5)).toEqual({ x: 50, y: 60 });
    expect(parseCadDocument(document(sketch)).parts[0]!.sketch).toEqual(sketch);
  });
  it('interpolates all spline fit points rather than using them as a control polygon', () => {
    const fits = [
      { x: 0, y: 0 },
      { x: 20, y: 40 },
      { x: 60, y: -10 },
      { x: 100, y: 0 },
      { x: 130, y: 35 },
    ];
    const sketch = addSpline(createCadPart().sketch, { points: fits });
    const curve = lastCurve(sketch);
    if (curve.type !== 'spline') throw Error();
    curve.fitParameters.forEach((t, i) => {
      const p = evaluateCurvePoint(curve, points(sketch), t);
      expect(p.x).toBeCloseTo(fits[i]!.x, 8);
      expect(p.y).toBeCloseTo(fits[i]!.y, 8);
    });
    expect(entityPointIds(curve)).toEqual(expect.arrayContaining([...curve.controlPointIds, ...curve.fitPointIds]));
  });
  it('creates a smooth periodic closed fit spline with equal endpoint tangents', async () => {
    const sketch = addSpline(createCadPart().sketch, {
      closed: true,
      points: [
        { x: 0, y: 30 },
        { x: 30, y: 0 },
        { x: 60, y: 30 },
        { x: 30, y: 60 },
      ],
    });
    const curve = lastCurve(sketch);
    const a = evaluateCurvePoint(curve, points(sketch), 0),
      b = evaluateCurvePoint(curve, points(sketch), 1);
    expect(a.x).toBeCloseTo(b.x, 8);
    expect(a.y).toBeCloseTo(b.y, 8);
    expect(evaluateCurveTangent(curve, points(sketch), 0)).toEqual(evaluateCurveTangent(curve, points(sketch), 1));
    const result = await solveCadDocument(document(sketch));
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(result.parts[0]!.outline.length).toBeGreaterThan(20);
  });
  it('bounds tessellation error for a high-degree oscillating Bézier', () => {
    const controls = Array.from({ length: 16 }, (_, i) => ({ x: i * 8, y: i === 0 || i === 15 ? 0 : i % 2 ? 60 : -60 }));
    const sketch = addBezier(createCadPart().sketch, { points: controls });
    const curve = lastCurve(sketch),
      map = points(sketch),
      path = tessellateCurve(curve, map, 0.01);
    const segmentDistance = (p: { x: number; y: number }, a: { x: number; y: number }, b: { x: number; y: number }) => {
      const dx = b.x - a.x,
        dy = b.y - a.y,
        t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
      return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy);
    };
    for (let i = 0; i <= 2000; i++) {
      const p = evaluateCurvePoint(curve, map, i / 2000);
      expect(Math.min(...path.slice(1).map((q, j) => segmentDistance(p, path[j]!, q)))).toBeLessThanOrEqual(0.010001);
    }
  });
  it('solves native conic control drag and exports its line-closed profile', async () => {
    let sketch = addConic(createCadPart().sketch, { start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, control: { x: 50, y: 60 } });
    const curve = lastCurve(sketch);
    if (curve.type !== 'conic') throw Error();
    sketch = addLine(sketch, { x1: 100, y1: 0, x2: 0, y2: 0 });
    const solved = await solveCadDocument(document(sketch), { drag: { pointId: curve.controlId, x: 65, y: 80 } });
    expect(solved.status).toBe('solved');
    expect(solved.sketches[0]!.dof).toBe(4);
    expect(points(solved.document.parts[0]!.sketch).get(curve.controlId)).toMatchObject({ x: 65, y: 80 });
  });
  it('solves fit point dragging while retaining every native interpolation equation', async () => {
    let sketch = addSpline(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 25, y: 35 },
        { x: 70, y: 20 },
        { x: 100, y: 0 },
      ],
    });
    const curve = lastCurve(sketch);
    if (curve.type !== 'spline') throw Error();
    sketch = addLine(sketch, { x1: 100, y1: 0, x2: 0, y2: 0 });
    const solved = await solveCadDocument(document(sketch), { drag: { pointId: curve.fitPointIds[1]!, x: 30, y: 60 } });
    expect(solved.status).toBe('solved');
    const out = solved.document.parts[0]!.sketch,
      map = points(out),
      s = out.entities.find(e => e.id === curve.id)!;
    if (s.type !== 'spline') throw Error();
    expect(map.get(curve.fitPointIds[1]!)!.y).toBeCloseTo(60, 5);
    s.fitParameters.forEach((t, i) => {
      const p = evaluateCurvePoint(s, map, t),
        fit = map.get(s.fitPointIds[i]!)!;
      expect(p.x).toBeCloseTo(fit.x, 5);
      expect(p.y).toBeCloseTo(fit.y, 5);
    });
  });
  it('persists a native sliding point-on-curve relation during drag', async () => {
    let sketch = addBezier(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 50, y: 100 },
        { x: 100, y: 0 },
      ],
    });
    const curve = lastCurve(sketch);
    sketch = { ...sketch, entities: sketch.entities.map(e => (e.type === 'point' ? { ...e, fixed: true } : e)) };
    sketch = addPoint(sketch, { x: 50, y: 50 });
    const id = sketch.entities.at(-1)!.id;
    sketch = addConstraint(sketch, { type: 'pointOnCurve', pointId: id, entityId: curve.id, parameter: 0.5 });
    const result = await solveCadDocument(document(sketch), { drag: { pointId: id, x: 80, y: 30 } });
    expect(result.sketches[0]!.status).toBe('solved');
    const c = result.document.parts[0]!.sketch.constraints[0]!;
    if (c.type !== 'pointOnCurve') throw Error();
    expect(c.parameter).toBeGreaterThan(0.5);
    const p = points(result.document.parts[0]!.sketch).get(id)!,
      q = evaluateCurvePoint(curve, points(sketch), c.parameter);
    expect(p.x).toBeCloseTo(q.x, 5);
    expect(p.y).toBeCloseTo(q.y, 5);
  });
  it('preserves explicit standalone points while deleting curve-owned helper points and constraints', () => {
    let sketch = addConic(createCadPart().sketch, { start: { x: 10, y: 0 }, end: { x: 100, y: 0 }, control: { x: 50, y: 60 } });
    const curve = lastCurve(sketch);
    sketch = addPoint(sketch, { x: 20, y: 15 });
    const id = sketch.entities.at(-1)!.id;
    const removed = removeEntity(sketch, curve.id);
    expect(removed.entities.some(e => e.id === id)).toBe(true);
    expect(removed.entities).toHaveLength(2);
  });
  it('rejects malformed spline basis and unsupported curve dimensions before native calls', () => {
    const sketch = addSpline(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 50, y: 50 },
        { x: 100, y: 0 },
      ],
    });
    const curve = lastCurve(sketch);
    if (curve.type !== 'spline') throw Error();
    curve.knots = [0, 1];
    expect(validateCadDocument(document(sketch)).some(d => d.code === 'invalid-spline')).toBe(true);
  });
  it('uses native endpoint tangency between a Bézier and a fixed horizontal line', async () => {
    let sketch = addLine(createCadPart().sketch, { x1: -20, y1: 0, x2: 0, y2: 0 });
    const line = lastCurve(sketch);
    sketch = { ...sketch, entities: sketch.entities.map(e => (e.type === 'point' ? { ...e, fixed: true } : e)) };
    sketch = addBezier(sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 30, y: 5 },
        { x: 70, y: 40 },
        { x: 100, y: 40 },
      ],
    });
    const curve = lastCurve(sketch);
    if (curve.type !== 'bezier') throw Error();
    sketch = addConstraint(sketch, { type: 'tangent', entityAId: line.id, entityBId: curve.id });
    const result = await solveCadDocument(document(sketch), { drag: { pointId: curve.controlPointIds[1]!, x: 35, y: 20 } });
    expect(result.sketches[0]!.status).toBe('solved');
    expect(points(result.document.parts[0]!.sketch).get(curve.controlPointIds[1]!)!.y).toBeCloseTo(0, 5);
  });

  it('rejects an exact conic-circle tangent contact hidden by inscribed export polygons', () => {
    let sketch = addConic(createCadPart().sketch, { start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, control: { x: 50, y: 60 } });
    sketch = addLine(sketch, { x1: 100, y1: 0, x2: 0, y2: 0 });
    sketch = addCircle(sketch, { x: 50, y: 40, radius: 10 });
    expect(evaluateCadDocument(document(sketch)).diagnostics.some(d => d.code === 'intersecting-profiles')).toBe(true);
  });
  it('allows an ordinary joined tangent curve and line without a false near-endpoint contact', () => {
    let sketch = addBezier(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 40, y: 0 },
        { x: 50, y: 30 },
        { x: 50, y: 50 },
      ],
    });
    sketch = addLine(sketch, { x1: 50, y1: 50, x2: -30, y2: 50 });
    sketch = addLine(sketch, { x1: -30, y1: 50, x2: -30, y2: 0 });
    sketch = addLine(sketch, { x1: -30, y1: 0, x2: 0, y2: 0 });
    expect(evaluateCadDocument(document(sketch)).diagnostics).toEqual([]);
  });

  it.each(['spline', 'bezier'] as const)('adds an editable %s control without changing the original analytic curve', async type => {
    const fits = [
      { x: 0, y: 0 },
      { x: 25, y: 50 },
      { x: 70, y: 35 },
      { x: 100, y: 0 },
    ];
    let sketch =
      type === 'spline' ? addSpline(createCadPart().sketch, { points: fits }) : addBezier(createCadPart().sketch, { points: fits });
    const curve = lastCurve(sketch);
    const before = Array.from({ length: 101 }, (_, i) => evaluateCurvePoint(curve, points(sketch), i / 100));
    sketch = insertCurveControlPoint(sketch, curve.id, 0.4);
    const after = sketch.entities.find(e => e.id === curve.id)!;
    if (after.type !== 'spline' && after.type !== 'bezier') throw Error();
    before.forEach((p, i) => {
      const q = evaluateCurvePoint(after, points(sketch), i / 100);
      expect(q.x).toBeCloseTo(p.x, 8);
      expect(q.y).toBeCloseTo(p.y, 8);
    });
    expect(after.controlPointIds.length).toBe(type === 'spline' ? 7 : 5);
    sketch = addLine(sketch, { x1: 100, y1: 0, x2: 0, y2: 0 });
    const result = await solveCadDocument(document(sketch));
    expect(result.status).toBe('solved');
    expect(parseCadDocument(result.document)).toEqual(result.document);
  });
  it('reports fully fixed native curve point and tangent contradictions', async () => {
    let sketch = addLine(createCadPart().sketch, { x1: -20, y1: 0, x2: 0, y2: 0 });
    const line = lastCurve(sketch);
    sketch = addConic(sketch, { start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, control: { x: 50, y: 60 } });
    const curve = lastCurve(sketch);
    sketch = { ...sketch, entities: sketch.entities.map(e => (e.type === 'point' ? { ...e, fixed: true } : e)) };
    sketch = addConstraint(sketch, { type: 'tangent', entityAId: line.id, entityBId: curve.id });
    const result = await solveCadDocument(document(sketch));
    expect(result.status).toBe('conflict');
    expect(result.diagnostics[0]!.code).toBe('constraint-conflict');
  });

  it('keeps fit points and independent endpoint tangent handles separately editable', async () => {
    let sketch = addSpline(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 30, y: 30 },
        { x: 65, y: 15 },
        { x: 100, y: 0 },
      ],
    });
    const curve = lastCurve(sketch);
    if (curve.type !== 'spline') throw Error();
    expect(curve.controlPointIds).toHaveLength(6);
    const before = points(sketch),
      handles = [curve.controlPointIds[1]!, curve.controlPointIds.at(-2)!];
    sketch = addLine(sketch, { x1: 100, y1: 0, x2: 0, y2: 0 });
    const moved = await solveCadDocument(document(sketch), { drag: { pointId: curve.fitPointIds[1]!, x: 30, y: 55 } });
    expect(moved.sketches[0]!.status).toBe('solved');
    expect(moved.sketches[0]!.dof).toBe(10);
    const out = points(moved.document.parts[0]!.sketch);
    for (const id of handles) {
      expect(out.get(id)!.x).toBeCloseTo(before.get(id)!.x, 6);
      expect(out.get(id)!.y).toBeCloseTo(before.get(id)!.y, 6);
    }
    const tangentEdited = await solveCadDocument(moved.document, { drag: { pointId: handles[0]!, x: 20, y: 0 } });
    expect(tangentEdited.sketches[0]!.status).toBe('solved');
    const final = points(tangentEdited.document.parts[0]!.sketch);
    for (const id of curve.fitPointIds) {
      expect(final.get(id)!.x).toBeCloseTo(out.get(id)!.x, 6);
      expect(final.get(id)!.y).toBeCloseTo(out.get(id)!.y, 6);
    }
    expect(final.get(handles[0]!)!.y).toBeCloseTo(0, 6);
    expect(evaluateCurveTangent(curve, final, 0).y).toBeCloseTo(0, 6);
  });

  it('keeps a periodic fit spline closed while dragging its seam fit point through native equations', async () => {
    const sketch = addSpline(createCadPart().sketch, {
        points: [
          { x: 0, y: 30 },
          { x: 30, y: 0 },
          { x: 60, y: 30 },
          { x: 30, y: 60 },
          { x: 0, y: 30 },
        ],
      }),
      curve = lastCurve(sketch);
    if (curve.type !== 'spline') throw Error();
    expect(curve.closed).toBe(true);
    const moved = await solveCadDocument(document(sketch), { drag: { pointId: curve.fitPointIds[0]!, x: -10, y: 35 } });
    expect(moved.status).toBe('solved');
    const out = moved.document.parts[0]!.sketch,
      map = points(out),
      after = out.entities.find(e => e.id === curve.id)!;
    if (after.type !== 'spline') throw Error();
    expect(map.get(after.fitPointIds[0]!)!.x).toBeCloseTo(-10, 6);
    expect(map.get(after.fitPointIds[0]!)!.y).toBeCloseTo(35, 6);
    after.fitParameters.forEach((t, i) => {
      const p = evaluateCurvePoint(after, map, t),
        q = map.get(after.fitPointIds[i]!)!;
      expect(p.x).toBeCloseTo(q.x, 6);
      expect(p.y).toBeCloseTo(q.y, 6);
    });
  });

  it('rejects adding a fit point beyond the portable spline limit without changing source', () => {
    const sketch = addSpline(createCadPart().sketch, {
        points: Array.from({ length: 64 }, (_, i) => ({ x: i * 3, y: 20 + Math.sin(i / 5) * 5 })),
      }),
      curve = lastCurve(sketch),
      before = structuredClone(sketch);
    expect(() => insertCurveControlPoint(sketch, curve.id, 0.4)).toThrow(/64 fit points/);
    expect(sketch).toEqual(before);
  });

  it('preserves periodic cubic spline geometry within < 1e-11 mm across spans and ring sizes', () => {
    const padPeriodic = (data: { poles: { x: number; y: number }[]; weights: number[]; knots: number[]; degree: number }) => ({
      poles: [data.poles.at(-1)!, ...data.poles, data.poles[0]!, data.poles[1]!],
      weights: [data.weights.at(-1)!, ...data.weights, data.weights[0]!, data.weights[1]!],
      knots: data.knots,
      degree: data.degree,
    });
    for (const n of [3, 4, 5, 7]) {
      const fitPts = Array.from({ length: n }, (_, i) => {
        const angle = (2 * Math.PI * i) / n;
        const r = 30 + (i % 2) * 8;
        return { x: r * Math.cos(angle), y: r * Math.sin(angle) };
      });
      const base = fitSplineData(fitPts, true);
      const paddedBefore = padPeriodic(base);
      for (const param of [0.01, 0.17, 0.5, 0.83, 0.99]) {
        const refined = insertPeriodicRationalKnot(base, param);
        expect(refined.poles).toHaveLength(n + 1);
        expect(refined.weights).toHaveLength(n + 1);
        expect(refined.knots).toHaveLength(n + 8);
        expect(refined.insertedPoleIndex).toBeGreaterThanOrEqual(0);
        expect(refined.insertedPoleIndex).toBeLessThanOrEqual(n);
        const paddedAfter = padPeriodic(refined);
        for (let k = 0; k <= 100; k++) {
          const t = k === 0 ? 0 : k === 100 ? 1 : k / 100;
          const p = evaluateRationalCurve(paddedBefore, t);
          const q = evaluateRationalCurve(paddedAfter, t);
          expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeLessThan(1e-11);
        }
        for (const seamT of [0, 0.01, 0.99, 1]) {
          const p = evaluateRationalCurve(paddedBefore, seamT);
          const q = evaluateRationalCurve(paddedAfter, seamT);
          expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeLessThan(1e-11);
        }
      }
      // Multiple sequential insertions, including repeated knot up to multiplicity 3 and rejection beyond multiplicity 3.
      const once = insertPeriodicRationalKnot(base, 0.13);
      const twice = insertPeriodicRationalKnot(once, 0.13);
      const thriceSame = insertPeriodicRationalKnot(twice, 0.13);
      const fourth = insertPeriodicRationalKnot(thriceSame, 0.89);
      const paddedFourth = padPeriodic(fourth);
      for (let k = 0; k <= 100; k++) {
        const t = k / 100;
        const p = evaluateRationalCurve(paddedBefore, t);
        const q = evaluateRationalCurve(paddedFourth, t);
        expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeLessThan(1e-11);
      }
      expect(() => insertPeriodicRationalKnot(thriceSame, 0.13)).toThrow(/maximum multiplicity/);
      expect(() => insertPeriodicRationalKnot(base, 0)).toThrow(/interior/);
      expect(() => insertPeriodicRationalKnot(base, 1)).toThrow(/interior/);
    }
  });

  it('inserts fit points into closed periodic splines including the closing span and solves drags cleanly', async () => {
    let sketch = addSpline(createCadPart().sketch, {
      closed: true,
      points: [
        { x: 0, y: 30 },
        { x: 30, y: 0 },
        { x: 60, y: 30 },
        { x: 30, y: 60 },
      ],
    });
    const curve = lastCurve(sketch);
    if (curve.type !== 'spline') throw Error();
    const before = Array.from({ length: 101 }, (_, i) => evaluateCurvePoint(curve, points(sketch), i / 100));

    // Closing span (0.75, 1) insertion keeps fitParameters strictly ascending and curve unchanged.
    sketch = insertCurveControlPoint(sketch, curve.id, 0.875);
    sketch = insertCurveControlPoint(sketch, curve.id, 0.125);
    const after = sketch.entities.find(e => e.id === curve.id)!;
    if (after.type !== 'spline') throw Error();
    expect(after.closed).toBe(true);
    expect(after.fitPointIds).toHaveLength(6);
    expect(after.controlPointIds).toHaveLength(6);
    expect(after.fitParameters).toEqual([0, 0.125, 0.25, 0.5, 0.75, 0.875]);
    before.forEach((p, i) => {
      const q = evaluateCurvePoint(after, points(sketch), i / 100);
      expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeLessThan(1e-11);
    });
    expect(validateCadDocument(document(sketch)).filter(d => d.severity === 'error')).toEqual([]);

    // Reject duplicate near seam (0 / 1) without modifying sketch.
    const snapshot = structuredClone(sketch);
    expect(() => insertCurveControlPoint(sketch, curve.id, 1 - 1e-8)).toThrow();
    expect(() => insertCurveControlPoint(sketch, curve.id, 1e-8)).toThrow();
    expect(() => insertCurveControlPoint(sketch, curve.id, 0.875)).toThrow(/already has a spline fit point/);
    expect(sketch).toEqual(snapshot);

    // Fix an existing fit point and drag the closing-span inserted fit point; verify 0 conflicts & 0 redundants.
    const fixedFitId = after.fitPointIds[0]!;
    const fixedBefore = points(sketch).get(fixedFitId)!;
    sketch = {
      ...sketch,
      entities: sketch.entities.map(e => (e.id === fixedFitId ? { ...e, fixed: true } : e)),
    };
    const newFitId = after.fitPointIds[5]!;
    const newFitBefore = points(sketch).get(newFitId)!;
    const solved = await solveCadDocument(document(sketch), {
      drag: { pointId: newFitId, x: newFitBefore.x - 8, y: newFitBefore.y + 10 },
    });
    expect(solved.status).toBe('solved');
    expect(solved.diagnostics.filter(d => d.code === 'constraint-conflict' || d.code === 'redundant-constraint')).toEqual([]);
    const out = solved.document.parts[0]!.sketch;
    const map = points(out);
    const finalCurve = out.entities.find(e => e.id === curve.id)!;
    if (finalCurve.type !== 'spline') throw Error();
    expect(map.get(fixedFitId)!).toMatchObject({ x: fixedBefore.x, y: fixedBefore.y, fixed: true });
    expect(map.get(newFitId)!.x).toBeCloseTo(newFitBefore.x - 8, 5);
    expect(map.get(newFitId)!.y).toBeCloseTo(newFitBefore.y + 10, 5);
    finalCurve.fitParameters.forEach((t, i) => {
      const p = evaluateCurvePoint(finalCurve, map, t);
      const q = map.get(finalCurve.fitPointIds[i]!)!;
      expect(p.x).toBeCloseTo(q.x, 5);
      expect(p.y).toBeCloseTo(q.y, 5);
    });

    // Minimal 3-fit-point periodic spline supports first-span and closing-span insertions with driving distance preserved.
    let minimal = addSpline(createCadPart().sketch, {
      closed: true,
      points: [
        { x: 0, y: 0 },
        { x: 40, y: 0 },
        { x: 20, y: 35 },
      ],
    });
    const minCurve = lastCurve(minimal);
    if (minCurve.type !== 'spline') throw Error();
    minimal = {
      ...minimal,
      entities: minimal.entities.map(e => (e.id === minCurve.fitPointIds[0] ? { ...e, fixed: true } : e)),
    };
    minimal = addConstraint(minimal, {
      type: 'distance',
      pointAId: minCurve.fitPointIds[0]!,
      pointBId: minCurve.fitPointIds[1]!,
      value: 40,
    });
    minimal = insertCurveControlPoint(minimal, minCurve.id, 0.08);
    minimal = insertCurveControlPoint(minimal, minCurve.id, 0.91);
    const minAfter = minimal.entities.find(e => e.id === minCurve.id)!;
    if (minAfter.type !== 'spline') throw Error();
    expect(minAfter.fitParameters).toEqual([0, 0.08, 1 / 3, 2 / 3, 0.91]);
    expect(validateCadDocument(document(minimal)).filter(d => d.severity === 'error')).toEqual([]);
    const minSolved = await solveCadDocument(document(minimal), {
      drag: { pointId: minAfter.fitPointIds[4]!, x: 5, y: 22 },
    });
    expect(minSolved.status).toBe('solved');
    expect(minSolved.diagnostics.filter(d => d.code === 'constraint-conflict' || d.code === 'redundant-constraint')).toEqual([]);
    const minMap = points(minSolved.document.parts[0]!.sketch);
    const minP0 = minMap.get(minCurve.fitPointIds[0]!)!;
    const minP1 = minMap.get(minCurve.fitPointIds[1]!)!;
    expect(Math.hypot(minP1.x - minP0.x, minP1.y - minP0.y)).toBeCloseTo(40, 5);
  });

  it('solves normal constraints for analytic, endpoint-shared BSpline, interior pointOnCurve BSpline, and two-BSpline contacts', async () => {
    // 1) Shared-endpoint Bezier + line using angle_via_point
    {
      let sketch = addLine(createCadPart().sketch, { x1: -20, y1: 0, x2: 0, y2: 0 });
      const line = lastCurve(sketch);
      sketch = { ...sketch, entities: sketch.entities.map(e => (e.type === 'point' ? { ...e, fixed: true } : e)) };
      sketch = addBezier(sketch, {
        points: [
          { x: 0, y: 0 },
          { x: 12, y: 20 },
          { x: 50, y: 40 },
          { x: 80, y: 10 },
        ],
      });
      const bez = lastCurve(sketch);
      if (bez.type !== 'bezier') throw Error();
      sketch = addConstraint(sketch, { type: 'normal', entityAId: line.id, entityBId: bez.id, pointId: bez.startId });
      const res = await solveCadDocument(document(sketch), { sketchOnly: true, drag: { pointId: bez.controlPointIds[1]!, x: 20, y: 30 } });
      expect(res.status).toBe('solved');
      expect(res.diagnostics.filter(d => d.code === 'constraint-conflict' || d.code === 'redundant-constraint')).toEqual([]);
      const map = points(res.document.parts[0]!.sketch);
      const tLine = evaluateCurveTangent(line, map, 0);
      const tBez = evaluateCurveTangent(bez, map, 0);
      expect(Math.abs(tLine.x * tBez.x + tLine.y * tBez.y) / (Math.hypot(tLine.x, tLine.y) * Math.hypot(tBez.x, tBez.y))).toBeLessThan(
        1e-6
      );
    }

    // 2) Interior pointOnCurve on Bezier + line using angle_via_point_and_param (crv1 = BSpline)
    {
      let sketch = addBezier(createCadPart().sketch, {
        points: [
          { x: 0, y: 0 },
          { x: 50, y: 60 },
          { x: 100, y: 0 },
        ],
      });
      const bez = lastCurve(sketch);
      sketch = { ...sketch, entities: sketch.entities.map(e => (e.type === 'point' ? { ...e, fixed: true } : e)) };
      sketch = addPoint(sketch, { x: 50, y: 30 });
      const ptId = sketch.entities.at(-1)!.id;
      sketch = addPoint(sketch, { x: 65, y: 80, fixed: true });
      const tipId = sketch.entities.at(-1)!.id;
      sketch = { ...sketch, entities: [...sketch.entities, { id: 'norm-line', type: 'line', startId: ptId, endId: tipId }] };
      sketch = addConstraint(sketch, { type: 'pointOnCurve', pointId: ptId, entityId: bez.id, parameter: 0.5 });
      sketch = addConstraint(sketch, { type: 'normal', entityAId: 'norm-line', entityBId: bez.id, pointId: ptId });
      const res = await solveCadDocument(document(sketch), { sketchOnly: true });
      expect(res.status).toBe('solved');
      expect(res.diagnostics.filter(d => d.code === 'constraint-conflict' || d.code === 'redundant-constraint')).toEqual([]);
      const solvedSketch = res.document.parts[0]!.sketch;
      const map = points(solvedSketch);
      const poc = solvedSketch.constraints.find(c => c.type === 'pointOnCurve')!;
      if (poc.type !== 'pointOnCurve') throw Error();
      const tLine = evaluateCurveTangent(
        solvedSketch.entities.find(e => e.id === 'norm-line')! as Exclude<CadEntity, { type: 'point' }>,
        map,
        0
      );
      const tBez = evaluateCurveTangent(bez, map, poc.parameter);
      expect(Math.abs(tLine.x * tBez.x + tLine.y * tBez.y) / (Math.hypot(tLine.x, tLine.y) * Math.hypot(tBez.x, tBez.y))).toBeLessThan(
        1e-6
      );
    }

    // 3) Two interior pointOnCurve BSplines using angle_via_point_and_two_params
    {
      let sketch = addBezier(createCadPart().sketch, {
        points: [
          { x: 0, y: 0 },
          { x: 50, y: 50 },
          { x: 100, y: 0 },
        ],
      });
      const bezA = lastCurve(sketch);
      sketch = { ...sketch, entities: sketch.entities.map(e => (e.type === 'point' ? { ...e, fixed: true } : e)) };
      sketch = addSpline(sketch, {
        points: [
          { x: 50, y: -15 },
          { x: 60, y: 25 },
          { x: 65, y: 75 },
        ],
      });
      const splB = lastCurve(sketch);
      if (splB.type !== 'spline') throw Error();
      sketch = addPoint(sketch, { x: 50, y: 25 });
      const ptId = sketch.entities.at(-1)!.id;
      sketch = addConstraint(sketch, { type: 'pointOnCurve', pointId: ptId, entityId: bezA.id, parameter: 0.5 });
      sketch = addConstraint(sketch, { type: 'pointOnCurve', pointId: ptId, entityId: splB.id, parameter: 0.45 });
      sketch = addConstraint(sketch, { type: 'normal', entityAId: bezA.id, entityBId: splB.id, pointId: ptId });
      const res = await solveCadDocument(document(sketch), { sketchOnly: true });
      expect(res.status).toBe('solved');
      expect(res.diagnostics.filter(d => d.code === 'constraint-conflict' || d.code === 'redundant-constraint')).toEqual([]);
      const solvedSketch = res.document.parts[0]!.sketch;
      const map = points(solvedSketch);
      const pocA = solvedSketch.constraints.find(c => c.type === 'pointOnCurve' && c.entityId === bezA.id)!;
      const pocB = solvedSketch.constraints.find(c => c.type === 'pointOnCurve' && c.entityId === splB.id)!;
      if (pocA.type !== 'pointOnCurve' || pocB.type !== 'pointOnCurve') throw Error();
      const ta = evaluateCurveTangent(bezA, map, pocA.parameter);
      const tb = evaluateCurveTangent(splB, map, pocB.parameter);
      expect(Math.abs(ta.x * tb.x + ta.y * tb.y) / (Math.hypot(ta.x, ta.y) * Math.hypot(tb.x, tb.y))).toBeLessThan(1e-6);
    }

    // 4) Circle + circle and ellipse + line normal contacts
    {
      let sketch = addCircle(createCadPart().sketch, { x: 0, y: 0, radius: 10 });
      const c1 = lastCurve(sketch);
      if (c1.type !== 'circle') throw Error();
      sketch = { ...sketch, entities: sketch.entities.map(e => (e.id === c1.centerId ? { ...e, fixed: true } : e)) };
      sketch = addConstraint(sketch, { type: 'radius', entityId: c1.id, value: 10 });
      sketch = addCircle(sketch, { x: 10, y: 10, radius: 10 });
      const c2 = lastCurve(sketch);
      if (c2.type !== 'circle') throw Error();
      sketch = addPoint(sketch, { x: 10, y: 0 });
      const ptId = sketch.entities.at(-1)!.id;
      sketch = addConstraint(sketch, { type: 'pointOnCircle', pointId: ptId, entityId: c1.id });
      sketch = addConstraint(sketch, { type: 'pointOnCircle', pointId: ptId, entityId: c2.id });
      sketch = addConstraint(sketch, { type: 'normal', entityAId: c1.id, entityBId: c2.id, pointId: ptId });
      const res = await solveCadDocument(document(sketch), { sketchOnly: true });
      expect(res.status).toBe('solved');
      const map = points(res.document.parts[0]!.sketch);
      const p = map.get(ptId)!,
        o1 = map.get(c1.centerId)!,
        o2 = map.get(c2.centerId)!;
      const dot = (p.x - o1.x) * (p.x - o2.x) + (p.y - o1.y) * (p.y - o2.y);
      expect(Math.abs(dot)).toBeLessThan(1e-5);
    }
    {
      let sketch = addEllipse(createCadPart().sketch, { center: { x: 0, y: 0 }, axis: { x: 10, y: 0 }, through: { x: 0, y: 6 } });
      const ell = lastCurve(sketch);
      sketch = { ...sketch, entities: sketch.entities.map(e => (e.type === 'point' ? { ...e, fixed: true } : e)) };
      sketch = addPoint(sketch, { x: 0, y: 6 });
      const ptId = sketch.entities.at(-1)!.id;
      sketch = addPoint(sketch, { x: 4, y: 15, fixed: true });
      const tipId = sketch.entities.at(-1)!.id;
      sketch = { ...sketch, entities: [...sketch.entities, { id: 'el-line', type: 'line', startId: ptId, endId: tipId }] };
      sketch = addConstraint(sketch, { type: 'pointOnCurve', pointId: ptId, entityId: ell.id, parameter: 0.25 });
      sketch = addConstraint(sketch, { type: 'normal', entityAId: ell.id, entityBId: 'el-line', pointId: ptId });
      const res = await solveCadDocument(document(sketch), { sketchOnly: true });
      expect(res.status).toBe('solved');
      expect(res.diagnostics.filter(d => d.code === 'constraint-conflict')).toEqual([]);
    }
  });

  it('validates, remaps, checks fixed conflicts, and splits/extends normal constraints cleanly', () => {
    let sketch = addLine(createCadPart().sketch, { x1: -20, y1: 0, x2: 0, y2: 0 });
    const line = lastCurve(sketch);
    sketch = addBezier(sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 20, y: 15 },
        { x: 60, y: 40 },
      ],
    });
    const bez = lastCurve(sketch);
    if (bez.type !== 'bezier') throw Error();
    const withNormal = addConstraint(sketch, { type: 'normal', entityAId: line.id, entityBId: bez.id, pointId: bez.startId });

    // Round-trip parse & remap
    const parsed = parseCadDocument(document(withNormal));
    expect(parsed.parts[0]!.sketch.constraints.find(c => c.type === 'normal')).toMatchObject({
      entityAId: line.id,
      entityBId: bez.id,
      pointId: bez.startId,
    });
    const remapped = applyCadDocumentIdRemap(parsed, { remap: id => `r:${id}` });
    expect(remapped.parts[0]!.sketch.constraints.find(c => c.type === 'normal')).toMatchObject({
      entityAId: `r:${line.id}`,
      entityBId: `r:${bez.id}`,
      pointId: `r:${bez.startId}`,
    });

    // Fixed conflict check
    const fixedSketch = {
      ...withNormal,
      entities: withNormal.entities.map(e => (e.type === 'point' ? { ...e, fixed: true } : e)),
    };
    expect(fixedConstraintConflicts(document(fixedSketch).parts[0]!).some(d => d.code === 'constraint-conflict')).toBe(true);

    // Validation catches missing pointId on curves without shared endpoint
    let unattached = addCircle(createCadPart().sketch, { x: 0, y: 0, radius: 10 });
    const c1 = lastCurve(unattached);
    unattached = addArc(unattached, { cx: 20, cy: 0, radius: 10, startAngle: Math.PI / 2, endAngle: Math.PI });
    const a1 = lastCurve(unattached);
    const badMissingPoint = addConstraint(unattached, { type: 'normal', entityAId: c1.id, entityBId: a1.id });
    expect(validateCadDocument(document(badMissingPoint)).some(d => d.code === 'invalid-reference')).toBe(true);

    // removeEntity on pointId cleans up normal; split/extend releases normal when joint breaks
    let ptSketch = addPoint(sketch, { x: 30, y: 15 });
    const loosePt = ptSketch.entities.at(-1)!.id;
    ptSketch = addConstraint(ptSketch, { type: 'pointOnCurve', pointId: loosePt, entityId: bez.id, parameter: 0.5 });
    ptSketch = addConstraint(ptSketch, { type: 'pointOnLine', pointId: loosePt, entityId: line.id });
    ptSketch = addConstraint(ptSketch, { type: 'normal', entityAId: line.id, entityBId: bez.id, pointId: loosePt });
    expect(removeEntity(ptSketch, loosePt).constraints.some(c => c.type === 'normal')).toBe(false);

    const split = splitSketchCurve(withNormal, bez.id, [0.5]);
    if (!split.ok) throw Error(split.message);
    expect(split.sketch.constraints.some(c => c.type === 'normal')).toBe(true);

    const extended = extendSketchCurve(withNormal, { entityId: line.id, end: 'end', target: { x: 20, y: 0 } });
    if (!extended.ok) throw Error(extended.message);
    expect(extended.sketch.constraints.some(c => c.type === 'normal')).toBe(false);
  });

  it('retargets interior non-rational normal constraints to the owning split piece', () => {
    let sketch = addLine(createCadPart().sketch, { x1: 0, y1: 0, x2: 100, y2: 0 });
    const line = lastCurve(sketch);
    sketch = addCircle(sketch, { x: 80, y: 15, radius: 15 });
    const circ = lastCurve(sketch);
    sketch = addPoint(sketch, { x: 80, y: 0 });
    const ptId = sketch.entities.at(-1)!.id;
    sketch = addConstraint(sketch, { type: 'pointOnLine', pointId: ptId, entityId: line.id });
    sketch = addConstraint(sketch, { type: 'pointOnCircle', pointId: ptId, entityId: circ.id });
    sketch = addConstraint(sketch, { type: 'normal', entityAId: line.id, entityBId: circ.id, pointId: ptId });

    const split = splitSketchCurve(sketch, line.id, [0.3]);
    if (!split.ok) throw Error(split.message);
    const norm = split.sketch.constraints.find(c => c.type === 'normal');
    expect(norm && norm.type === 'normal' ? norm.entityAId : undefined).toBe(split.entityIds[1]);
  });

  it('preserves normal constraints at interior spline fit points and untouched endpoints across rational extend', () => {
    let sketch = addSpline(createCadPart().sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 30, y: 40 },
        { x: 60, y: 0 },
      ],
    });
    const spl = lastCurve(sketch);
    if (spl.type !== 'spline') throw Error();
    const midFitId = spl.fitPointIds[1]!;
    sketch = addPoint(sketch, { x: 30, y: 60 });
    const topId = sketch.entities.at(-1)!.id;
    sketch = { ...sketch, entities: [...sketch.entities, { id: 'fit-line', type: 'line', startId: midFitId, endId: topId }] };
    sketch = addConstraint(sketch, { type: 'normal', entityAId: 'fit-line', entityBId: spl.id, pointId: midFitId });

    const ext = extendSketchCurve(sketch, { entityId: spl.id, end: 'end', target: { x: 80, y: -30 } });
    if (!ext.ok) throw Error(ext.message);
    expect(ext.sketch.constraints.some(c => c.type === 'normal')).toBe(true);
  });
});
