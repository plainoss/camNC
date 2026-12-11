import {
  addCircle,
  addConstraint,
  addLine,
  addSpline,
  circularPatternSketchEntities,
  linearPatternSketchEntities,
  originId,
  parseCadDocument,
  removeEntity,
  type CadDocument,
} from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { editCad } from './edit';

const edit = (...[start, script]: [Parameters<typeof editCad>[0], Parameters<typeof editCad>[1]]) =>
  editCad(start, script, { toolpaths: false });

describe('face-sketch cloning and reframing regressions', () => {
  it('preserves constraints referencing sourceOriginId on shifted plates with freedom: 0', async () => {
    const start = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      plate.place({ at: [50, 30, 0] });
      plate.sketchOn('top');
    });
    expect(start.ok).toBe(true);

    // Manually anchor a circle center ONLY via distanceX/distanceY from the face sketch's origin point (no curves touch origin).
    const doc = structuredClone(start.document);
    const face = doc.parts[0]!.features!.find(f => f.type === 'sketch')!;
    if (face.type !== 'sketch') throw new Error('missing face sketch');
    let sketch = addCircle(face.sketch, { x: 80, y: 50, radius: 15, dimensioned: true });
    const circle = sketch.entities.find(e => e.type === 'circle')!;
    if (circle.type !== 'circle') throw new Error('missing circle');
    const orig = originId(sketch);
    sketch = addConstraint(sketch, { type: 'distanceX', pointAId: orig, pointBId: circle.centerId, value: 80 });
    sketch = addConstraint(sketch, { type: 'distanceY', pointAId: orig, pointBId: circle.centerId, value: 50 });
    face.sketch = sketch;

    const res = await edit(doc, d => {
      const top = d.part('Plate').sketch(face.sketch.id);
      const boss = d.extrude(top.regionAt(80, 50), { thickness: 12, name: 'OriginAnchoredBoss' });
      boss.expect({ size: [30, 30], thickness: 12, freedom: 0 });
    });
    expect(res.scriptError).toBeUndefined();
    expect(res.ok).toBe(true);
    expect(res.report.warnings).toEqual([]);
    expect(res.report.assembly?.parts.find(p => p.name === 'OriginAnchoredBoss')).toMatchObject({
      at: [115, 65, 18],
      size: [30, 30, 12],
    });
    expect(() => parseCadDocument(JSON.parse(JSON.stringify(res.document)))).not.toThrow();
  });

  it('preserves diagonal distanceX/distanceY and single-axis positionX on 45-degree rotated faces without over-constraining', async () => {
    // 1. 45-degree rotated triangle with diagonal distanceX & distanceY constraints
    const triStart = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      plate.rotate({ about: [0, 0, 0], axis: 'z', degrees: 45 });
      plate.sketchOn('top');
    });
    const triDoc = structuredClone(triStart.document);
    const triFace = triDoc.parts[0]!.features!.find(f => f.type === 'sketch')!;
    if (triFace.type !== 'sketch') throw new Error('missing face sketch');
    let s = triFace.sketch;
    s = addLine(s, { x1: 20, y1: 20, x2: 60, y2: 20 });
    s = addLine(s, { x1: 60, y1: 20, x2: 35, y2: 50 });
    s = addLine(s, { x1: 35, y1: 50, x2: 20, y2: 20 });
    const ptAt = (x: number, y: number) => s.entities.find(e => e.type === 'point' && Math.hypot(e.x - x, e.y - y) < 1e-6)!;
    const pA = ptAt(20, 20);
    const pB = ptAt(60, 20);
    const pC = ptAt(35, 50);
    const baseLine = s.entities.find(
      e => e.type === 'line' && ((e.startId === pA.id && e.endId === pB.id) || (e.startId === pB.id && e.endId === pA.id))
    )!;
    s = addConstraint(s, { type: 'positionX', pointId: pA.id, value: 20, label: 'X' });
    s = addConstraint(s, { type: 'positionY', pointId: pA.id, value: 20, label: 'Y' });
    s = addConstraint(s, { type: 'horizontal', entityId: baseLine.id });
    s = addConstraint(s, { type: 'distance', pointAId: pA.id, pointBId: pB.id, value: 40 });
    // Diagonal distanceX and distanceY from A to apex C
    s = addConstraint(s, { type: 'distanceX', pointAId: pA.id, pointBId: pC.id, value: 15 });
    s = addConstraint(s, { type: 'distanceY', pointAId: pA.id, pointBId: pC.id, value: 30 });
    triFace.sketch = s;

    const triRes = await edit(triDoc, d => {
      const top = d.part('Plate').sketch(triFace.sketch.id);
      const boss = d.extrude(top.regionAt(38, 30), { thickness: 10, name: 'TriBoss' });
      boss.expect({ thickness: 10, freedom: 0 });
    });
    expect(triRes.scriptError).toBeUndefined();
    expect(triRes.ok).toBe(true);
    expect(triRes.report.errors).toEqual([]);
    expect(triRes.report.warnings).toEqual([]);
    expect(() => parseCadDocument(JSON.parse(JSON.stringify(triRes.document)))).not.toThrow();

    // 2. 45-degree rotated shape with a single-axis positionX on one vertex (no redundant-constraint warning, freedom: 0)
    const singleAxisDoc = structuredClone(triStart.document);
    const singleFace = singleAxisDoc.parts[0]!.features!.find(f => f.type === 'sketch')!;
    if (singleFace.type !== 'sketch') throw new Error('missing face sketch');
    let s2 = singleFace.sketch;
    s2 = addLine(s2, { x1: 20, y1: 20, x2: 60, y2: 20 });
    s2 = addLine(s2, { x1: 60, y1: 20, x2: 60, y2: 50 });
    s2 = addLine(s2, { x1: 60, y1: 50, x2: 20, y2: 50 });
    s2 = addLine(s2, { x1: 20, y1: 50, x2: 20, y2: 20 });
    const pt2 = (x: number, y: number) => s2.entities.find(e => e.type === 'point' && Math.hypot(e.x - x, e.y - y) < 1e-6)!;
    const bl = pt2(20, 20);
    const br = pt2(60, 20);
    const tr = pt2(60, 50);
    const tl = pt2(20, 50);
    const lineBetween = (aId: string, bId: string) =>
      s2.entities.find(e => e.type === 'line' && ((e.startId === aId && e.endId === bId) || (e.startId === bId && e.endId === aId)))!;
    s2 = addConstraint(s2, { type: 'horizontal', entityId: lineBetween(bl.id, br.id).id });
    s2 = addConstraint(s2, { type: 'horizontal', entityId: lineBetween(tl.id, tr.id).id });
    s2 = addConstraint(s2, { type: 'vertical', entityId: lineBetween(bl.id, tl.id).id });
    s2 = addConstraint(s2, { type: 'vertical', entityId: lineBetween(br.id, tr.id).id });
    // Constrain bl with positionX + positionY, br with ONLY positionX (single-axis!), and tl with ONLY positionY (single-axis!).
    s2 = addConstraint(s2, { type: 'positionX', pointId: bl.id, value: 20, label: 'X' });
    s2 = addConstraint(s2, { type: 'positionY', pointId: bl.id, value: 20, label: 'Y' });
    s2 = addConstraint(s2, { type: 'positionX', pointId: br.id, value: 60, label: 'X' });
    s2 = addConstraint(s2, { type: 'positionY', pointId: tl.id, value: 50, label: 'Y' });
    singleFace.sketch = s2;

    const singleRes = await edit(singleAxisDoc, d => {
      const top = d.part('Plate').sketch(singleFace.sketch.id);
      const boss = d.extrude(top.regionAt(40, 35), { thickness: 10, name: 'SingleAxisBoss' });
      boss.expect({ thickness: 10, freedom: 0 });
    });
    expect(singleRes.scriptError).toBeUndefined();
    expect(singleRes.ok).toBe(true);
    expect(singleRes.report.errors).toEqual([]);
    expect(singleRes.report.warnings).toEqual([]);
    expect(() => parseCadDocument(JSON.parse(JSON.stringify(singleRes.document)))).not.toThrow();
  });

  it('preserves linearPattern and circularPattern with excluded instances and spacing expressions on rotated faces', async () => {
    // 1. Linear pattern with excluded instance + spacingX expression on a 90-degree rotated plate
    const start = await edit(null, d => {
      d.variable('pitch', '30mm');
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      plate.rotate({ about: [0, 0, 0], axis: 'z', degrees: 90 });
      plate.sketchOn('top');
    });
    expect(start.ok).toBe(true);

    const linDoc: CadDocument = structuredClone(start.document);
    const linFace = linDoc.parts[0]!.features!.find(f => f.type === 'sketch')!;
    if (linFace.type !== 'sketch') throw new Error('missing face sketch');
    let linSketch = addCircle(linFace.sketch, { x: 30, y: 40, radius: 8, dimensioned: true, positioned: true });
    const seedCircle = linSketch.entities.find(e => e.type === 'circle')!;
    const patterned = linearPatternSketchEntities(linSketch, {
      entityIds: [seedCircle.id],
      countX: 3,
      countY: 1,
      stepX: { x: 30, y: 0 },
      stepY: { x: 0, y: 30 },
      expressions: { spacingX: 'pitch' },
    });
    if (!patterned.ok) throw new Error(patterned.message);
    const lp = patterned.sketch.constraints.find(c => c.type === 'linearPattern')!;
    if (lp.type !== 'linearPattern') throw new Error('missing linearPattern');
    const excludedCircleId = lp.instances.find(i => i.x === 1)!.idMap[seedCircle.id]!;
    linSketch = removeEntity(patterned.sketch, excludedCircleId);
    linFace.sketch = linSketch;

    const linRes = await edit(linDoc, d => {
      const top = d.part('Plate').sketch(linFace.sketch.id);
      d.extrude(top.regionAt(30, 40), { thickness: 10, name: 'LinPatBoss' });
    });
    expect(linRes.scriptError).toBeUndefined();
    expect(linRes.ok).toBe(true);
    const clonedLinPart = linRes.document.parts.find(p => p.name === 'LinPatBoss')!;
    const clonedLp = clonedLinPart.sketch.constraints.find(c => c.type === 'linearPattern');
    expect(clonedLp).toBeDefined();
    if (clonedLp?.type === 'linearPattern') {
      expect(clonedLp.expressions?.spacingX).toBe('pitch');
      expect(clonedLp.stepX.x).toBeCloseTo(0, 6);
      expect(clonedLp.stepX.y).toBeCloseTo(30, 6);
    }
    expect(() => parseCadDocument(JSON.parse(JSON.stringify(linRes.document)))).not.toThrow();

    // 2. Circular pattern with excluded instance on a 90-degree rotated plate
    const circDoc: CadDocument = structuredClone(start.document);
    const circFace = circDoc.parts[0]!.features!.find(f => f.type === 'sketch')!;
    if (circFace.type !== 'sketch') throw new Error('missing face sketch');
    let circSketch = addCircle(circFace.sketch, { x: 50, y: 50, radius: 6, dimensioned: true, positioned: true });
    const seedCirc = circSketch.entities.find(e => e.type === 'circle')!;
    const cPatterned = circularPatternSketchEntities(circSketch, {
      entityIds: [seedCirc.id],
      count: 4,
      angle: 360,
      closed: true,
      center: { x: 80, y: 50 },
    });
    if (!cPatterned.ok) throw new Error(cPatterned.message);
    const cp = cPatterned.sketch.constraints.find(c => c.type === 'circularPattern')!;
    if (cp.type !== 'circularPattern') throw new Error('missing circularPattern');
    const excludedCircId = cp.instances.find(i => i.x === 2)!.idMap[seedCirc.id]!;
    circSketch = removeEntity(cPatterned.sketch, excludedCircId);
    circFace.sketch = circSketch;

    const circRes = await edit(circDoc, d => {
      const top = d.part('Plate').sketch(circFace.sketch.id);
      d.extrude(top.regionAt(50, 50), { thickness: 10, name: 'CircPatBoss' });
    });
    expect(circRes.scriptError).toBeUndefined();
    expect(circRes.ok).toBe(true);
    const clonedCircPart = circRes.document.parts.find(p => p.name === 'CircPatBoss')!;
    expect(clonedCircPart.sketch.constraints.some(c => c.type === 'circularPattern')).toBe(true);
    expect(() => parseCadDocument(JSON.parse(JSON.stringify(circRes.document)))).not.toThrow();
  });

  it('handles zero-valued and negative diagonal distanceX/Y, origin-anchored 45-degree faces, and excluded open-spline patterns', async () => {
    const start45 = await edit(null, d => {
      d.variable('pitch', '50mm');
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      plate.rotate({ about: [0, 0, 0], axis: 'z', degrees: 45 });
      plate.sketchOn('top');
    });
    expect(start45.ok).toBe(true);

    // 1. Coincident distinct points constrained via distanceX = 0 and distanceY = 0 on a 45-degree face must not emit invalid distance: 0.
    const zeroDoc = structuredClone(start45.document);
    const zeroFace = zeroDoc.parts[0]!.features!.find(f => f.type === 'sketch')!;
    if (zeroFace.type !== 'sketch') throw new Error('missing face sketch');
    let zs = addCircle(zeroFace.sketch, { x: 40, y: 40, radius: 15, dimensioned: true });
    const zCircle = zs.entities.find(e => e.type === 'circle')!;
    if (zCircle.type !== 'circle') throw new Error('missing circle');
    const anchor = { id: 'p-anchor', type: 'point' as const, x: 40, y: 40, construction: true };
    zs = { ...zs, entities: [...zs.entities, anchor] };
    zs = addConstraint(zs, { type: 'positionX', pointId: anchor.id, value: 40, label: 'X' });
    zs = addConstraint(zs, { type: 'positionY', pointId: anchor.id, value: 40, label: 'Y' });
    zs = addConstraint(zs, { type: 'distanceX', pointAId: anchor.id, pointBId: zCircle.centerId, value: 0 });
    zs = addConstraint(zs, { type: 'distanceY', pointAId: anchor.id, pointBId: zCircle.centerId, value: 0 });
    zeroFace.sketch = zs;

    const zeroRes = await edit(zeroDoc, d => {
      const top = d.part('Plate').sketch(zeroFace.sketch.id);
      const boss = d.extrude(top.regionAt(40, 40), { thickness: 10, name: 'ZeroDistBoss' });
      boss.expect({ thickness: 10, freedom: 0 });
    });
    expect(zeroRes.scriptError).toBeUndefined();
    expect(zeroRes.ok).toBe(true);
    expect(zeroRes.report.errors).toEqual([]);
    expect(zeroRes.report.warnings).toEqual([]);

    // 2. Negative diagonal distanceX (-15) on a 45-degree rotated triangle solves cleanly with freedom: 0.
    const negDoc = structuredClone(start45.document);
    const negFace = negDoc.parts[0]!.features!.find(f => f.type === 'sketch')!;
    if (negFace.type !== 'sketch') throw new Error('missing face sketch');
    let ns = addLine(negFace.sketch, { x1: 40, y1: 20, x2: 80, y2: 20 });
    ns = addLine(ns, { x1: 80, y1: 20, x2: 25, y2: 50 });
    ns = addLine(ns, { x1: 25, y1: 50, x2: 40, y2: 20 });
    const pt = (x: number, y: number) => ns.entities.find(e => e.type === 'point' && Math.hypot(e.x - x, e.y - y) < 1e-6)!;
    const pA = pt(40, 20),
      pB = pt(80, 20),
      pC = pt(25, 50);
    const baseLine = ns.entities.find(
      e => e.type === 'line' && ((e.startId === pA.id && e.endId === pB.id) || (e.startId === pB.id && e.endId === pA.id))
    )!;
    ns = addConstraint(ns, { type: 'positionX', pointId: pA.id, value: 40, label: 'X' });
    ns = addConstraint(ns, { type: 'positionY', pointId: pA.id, value: 20, label: 'Y' });
    ns = addConstraint(ns, { type: 'horizontal', entityId: baseLine.id });
    ns = addConstraint(ns, { type: 'distance', pointAId: pA.id, pointBId: pB.id, value: 40 });
    ns = addConstraint(ns, { type: 'distanceX', pointAId: pA.id, pointBId: pC.id, value: -15 });
    ns = addConstraint(ns, { type: 'distanceY', pointAId: pA.id, pointBId: pC.id, value: 30 });
    negFace.sketch = ns;

    const negRes = await edit(negDoc, d => {
      const top = d.part('Plate').sketch(negFace.sketch.id);
      const boss = d.extrude(top.regionAt(45, 30), { thickness: 10, name: 'NegDiagBoss' });
      boss.expect({ thickness: 10, freedom: 0 });
    });
    expect(negRes.scriptError).toBeUndefined();
    expect(negRes.ok).toBe(true);
    expect(negRes.report.warnings).toEqual([]);

    // 3. Linear pattern over an open spline with an excluded instance on a 45-degree rotated plate preserves canonical :handle: IDs.
    const splineDoc = structuredClone(start45.document);
    const splineFace = splineDoc.parts[0]!.features!.find(f => f.type === 'sketch')!;
    if (splineFace.type !== 'sketch') throw new Error('missing face sketch');
    let ss = addLine(splineFace.sketch, { x1: 20, y1: 20, x2: 50, y2: 20 });
    ss = addLine(ss, { x1: 20, y1: 20, x2: 20, y2: 50 });
    ss = addLine(ss, { x1: 20, y1: 50, x2: 50, y2: 50 });
    ss = addSpline(ss, {
      points: [
        { x: 50, y: 50 },
        { x: 60, y: 35 },
        { x: 50, y: 20 },
      ],
    });
    const curveIds = ss.entities.filter(e => e.type !== 'point' && !e.construction && !e.faceEdge).map(e => e.id);
    const patterned = linearPatternSketchEntities(ss, {
      entityIds: curveIds,
      countX: 3,
      countY: 1,
      stepX: { x: 50, y: 0 },
      stepY: { x: 0, y: 50 },
      expressions: { spacingX: 'pitch' },
    });
    if (!patterned.ok) throw new Error(patterned.message);
    const lp = patterned.sketch.constraints.find(c => c.type === 'linearPattern')!;
    if (lp.type !== 'linearPattern') throw new Error('missing linearPattern');
    let nextSketch = patterned.sketch;
    for (const id of lp.instances.find(i => i.x === 1)!.activeIds) {
      if (nextSketch.entities.some(e => e.id === id)) nextSketch = removeEntity(nextSketch, id);
    }
    splineFace.sketch = nextSketch;

    const splineRes = await edit(splineDoc, d => {
      const top = d.part('Plate').sketch(splineFace.sketch.id);
      d.extrude(top.regionAt(35, 35), { thickness: 10, name: 'SplinePatBoss' });
    });
    expect(splineRes.scriptError).toBeUndefined();
    expect(splineRes.ok).toBe(true);
    const cloned = splineRes.document.parts.find(p => p.name === 'SplinePatBoss')!;
    const clonedLp = cloned.sketch.constraints.find(c => c.type === 'linearPattern');
    expect(clonedLp).toBeDefined();
    if (clonedLp?.type === 'linearPattern') expect(clonedLp.expressions?.spacingX).toBe('pitch');
    expect(() => parseCadDocument(JSON.parse(JSON.stringify(splineRes.document)))).not.toThrow();
  });
});
