import { describe, expect, it } from 'vitest';
import {
  addArc,
  addCircle,
  addFaceSketch,
  addRectangle,
  applyCadDocumentIdRemap,
  cadSketchRegions,
  createCadDocument,
  createCadPart,
  createPlateDocument,
  parseCadDocument,
  physicalCadView,
  pointEquivalence,
  setCutDepth,
  evaluateCadDocument,
  solveCadDocument,
  arcKey,
  cadCornerSources,
  cadCurveSources,
  cadFaceFrame,
  cadSketchFrame,
  circleKey,
  cornerKey,
  withUsedPoints,
} from './index';
import type { CadArcEntity, CadCircleEntity, CadDocument, CadPart, CadPointEntity } from './types';

function design() {
  const base = { ...createCadPart('Base', 18), drawnOn: { on: { plane: 'top' as const }, offset: 0 } };
  base.sketch = addRectangle(base.sketch, { x: 0, y: 0, width: 100, height: 50 });
  const side = { ...createCadPart('Side', 18), drawnOn: { on: { plane: 'front' as const }, offset: 0 } };
  return { ...createCadDocument(), parts: [base, side] } as CadDocument;
}

describe('points used from another part’s corners', () => {
  it('are found where the corners are seen on the sketch’s plane, top and bottom', () => {
    const document = design();
    const frame = cadSketchFrame(document, document.parts[1]!)!;
    const sources = cadCornerSources(document, frame, document.parts[1]!.id);
    // Seen from the front, the base's corner at x 100 is at (100, 18) on its top and (100, 0) on its bottom.
    expect(sources.get(cornerKey(100, 18))).toMatchObject({ partId: document.parts[0]!.id, side: 'top' });
    expect(sources.get(cornerKey(100, 0))).toMatchObject({ side: 'bottom' });
  });

  it('follow the corner when the part changes', () => {
    const document = design();
    const [base, side] = document.parts as [(typeof document.parts)[0], (typeof document.parts)[0]];
    const frame = cadSketchFrame(document, side)!;
    const source = cadCornerSources(document, frame, side.id).get(cornerKey(100, 18))!;
    const used: CadPointEntity = { id: 'u', type: 'point', x: 100, y: 18, fixed: true, used: source };
    const withUsed = { ...side, sketch: { ...side.sketch, entities: [...side.sketch.entities, used] } };
    // The base made wider: its corner moves from 100 to 120.
    const wider = {
      ...base,
      sketch: {
        ...base.sketch,
        entities: base.sketch.entities.map(entity => (entity.type === 'point' && entity.x === 100 ? { ...entity, x: 120 } : entity)),
      },
    };
    const next = { ...document, parts: [wider, withUsed] };
    const moved = withUsedPoints(next, withUsed).entities.find(entity => entity.id === 'u') as CadPointEntity;
    expect([moved.x, moved.y]).toEqual([120, 18]);
  });
});

describe('points used from a part standing on the Front plane', () => {
  async function standing(options: { offset?: number; inward?: boolean } = {}) {
    const side = {
      ...createCadPart('Side', 20),
      drawnOn: { on: { plane: 'front' as const }, offset: options.offset ?? 0, inward: options.inward },
    };
    side.sketch = addRectangle(side.sketch, { x: 30, y: 0, width: 130, height: 500, dimensioned: true, positioned: true });
    const back = { ...createCadPart('Back', 20), drawnOn: { on: { plane: 'right' as const }, offset: 0 } };
    return { side, back, document: (await solveCadDocument({ ...createCadDocument(), parts: [side, back] })).document };
  }

  it('are exactly where its corners are, however far from the origin', async () => {
    const { document } = await standing();
    const [side, back] = document.parts as [CadPart, CadPart];
    // The plane's turn is saved to nine places, which would put the far corner a micrometre off.
    expect(side.placement!.rotation[0]).not.toBe(Math.SQRT1_2);
    const tall = side.sketch.constraints.find(constraint => constraint.label === 'Height')!;
    const taller = structuredClone(document);
    taller.parts[0]!.sketch.constraints = taller.parts[0]!.sketch.constraints.map(c => (c.id === tall.id ? { ...c, value: 600 } : c));
    const solved = (await solveCadDocument(taller)).document;
    const keys = [...cadCornerSources(solved, cadSketchFrame(solved, back)!, back.id).keys()];
    expect(keys.sort()).toEqual(['-20,0', '-20,600', '0,0', '0,600']);
    const used: CadPointEntity = {
      id: 'u',
      type: 'point',
      x: -20,
      y: 500,
      fixed: true,
      used: cadCornerSources(document, cadSketchFrame(document, back)!, back.id).get(cornerKey(-20, 500))!,
    };
    const moved = withUsedPoints(solved, { ...back, sketch: { ...back.sketch, entities: [...back.sketch.entities, used] } }).entities.at(
      -1
    ) as CadPointEntity;
    expect([moved.x, moved.y]).toEqual([-20, 600]);
  });

  it('sit where its faces are when it starts off the plane or grows into it', async () => {
    for (const [options, xs] of [
      [{ offset: 50 }, [-70, -50]],
      [{ inward: true }, [0, 20]],
      [{ offset: 50, inward: true }, [-50, -30]],
    ] as const) {
      const { document } = await standing(options);
      const [side, back] = document.parts as [CadPart, CadPart];
      const sources = cadCornerSources(document, cadSketchFrame(document, back)!, back.id);
      expect([...new Set([...sources.keys()].map(key => Number(key.split(',')[0])))].sort((a, b) => a - b)).toEqual(xs);
      // Each is that corner on the part's top or underside, as its placement turns and moves it.
      const top = cadFaceFrame(document, { partId: side.id, face: 'top' });
      const frame = cadSketchFrame(document, back)!;
      if ('error' in top) throw new Error(top.error);
      for (const point of side.sketch.entities)
        if (point.type === 'point' && !point.construction)
          for (const [face, down] of [
            ['top', 0],
            ['bottom', side.thickness],
          ] as const) {
            const at = [0, 1, 2].map(
              i => top.origin[i]! + top.x[i]! * point.x + top.y[i]! * point.y - top.normal[i]! * down - frame.origin[i]!
            );
            const seen = (axis: number[]) => at.reduce((sum, value, i) => sum + value * axis[i]!, 0);
            expect(sources.get(cornerKey(seen(frame.x), seen(frame.y)))?.side).toBe(face);
          }
    }
  });
});

it('keeps a used vertex bound to its exact pattern copy after a spacing edit and reload', () => {
  const document = design();
  const base = document.parts[0]!;
  base.copies = [{ id: 'copy', placement: { position: [200, 0, 0], rotation: [0, 0, 0, 1] } }];
  const target = document.parts[1]!;
  const frame = cadSketchFrame(document, target)!;
  const used = cadCornerSources(document, frame, target.id).get(cornerKey(300, 18));
  expect(used).toMatchObject({ partId: base.id, copyId: 'copy', side: 'top' });
  target.sketch.entities.push({ id: 'used-copy', type: 'point', x: 300, y: 18, fixed: true, used });
  const loaded = JSON.parse(JSON.stringify(document)) as CadDocument;
  loaded.parts[0]!.copies![0]!.placement!.position[0] = 250;
  expect(withUsedPoints(loaded, loaded.parts[1]!).entities.find(entity => entity.id === 'used-copy')).toMatchObject({
    x: 350,
    y: 18,
    used: { copyId: 'copy' },
  });
});

it('updates a copy-bound vertex from its source’s move before saved copy placements catch up', () => {
  const document = design();
  const base = document.parts[0]!;
  base.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  base.pattern = { id: 'row', axis: 'x', count: 2, spacing: 200 };
  base.copies = [{ id: 'row:1', pattern: 'row', placement: { position: [200, 0, 0], rotation: [0, 0, 0, 1] } }];
  const target = document.parts[1]!;
  const used = cadCornerSources(document, cadSketchFrame(document, target)!, target.id).get(cornerKey(300, 18));
  target.sketch.entities.push({ id: 'used-copy', type: 'point', x: 300, y: 18, fixed: true, used });
  base.moved = { by: [40, 0, 0] };
  base.pattern.spacing = 250;
  expect(withUsedPoints(document, target).entities.find(entity => entity.id === 'used-copy')).toMatchObject({ x: 390, y: 18 });
});

it('restricts corner lookup to an exact physical instance without falling back to another copy or the seed', () => {
  const document = design(),
    source = document.parts[0]!,
    target = document.parts[1]!;
  source.copies = [{ id: 'copy', placement: { position: [100, 0, 0], rotation: [0, 0, 0, 1] } }];
  const before = JSON.stringify(document),
    frame = cadSketchFrame(document, target)!;
  const copy = cadCornerSources(document, frame, target.id, { partId: source.id, copyId: 'copy' });
  expect(copy.size).toBeGreaterThan(0);
  expect([...copy.values()].every(reference => reference.partId === source.id && reference.copyId === 'copy')).toBe(true);
  const seed = cadCornerSources(document, frame, target.id, { partId: source.id });
  expect([...seed.values()].every(reference => reference.copyId === undefined)).toBe(true);
  expect(cadCornerSources(document, frame, target.id, { partId: source.id, copyId: 'gone' }).size).toBe(0);
  expect(JSON.stringify(document)).toBe(before);
});

describe('curved and cut-generated Use associations', () => {
  it('links and updates pocket cut-generated corners through depth and thickness edits', () => {
    const base = {
      ...createPlateDocument({ width: 100, height: 60, thickness: 18 }).parts[0]!,
      placement: { position: [0, 0, 0] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number] },
    };
    const side = { ...createCadPart('Side', 18), extrude: false as const, drawnOn: { on: { plane: 'front' as const }, offset: 0 } };
    let doc: CadDocument = { ...createCadDocument(), parts: [base, side] };
    const face = addFaceSketch(doc, base.id, 'top');
    doc = face.document;
    doc = {
      ...doc,
      parts: doc.parts.map(p =>
        p.id === base.id
          ? {
              ...p,
              features: p.features?.map(f =>
                f.type === 'sketch' && f.sketch.id === face.sketchId
                  ? { ...f, sketch: addRectangle(f.sketch, { x: 20, y: 10, width: 40, height: 30 }) }
                  : f
              ),
            }
          : p
      ),
    };
    const regions = cadSketchRegions(doc.parts[0]!, face.sketchId);
    const regId = regions.find(r => r.points.every(p => p.x >= 20 - 1e-3 && p.x <= 60 + 1e-3 && p.y >= 10 - 1e-3 && p.y <= 40 + 1e-3))!.id;
    doc = setCutDepth(doc, base.id, face.sketchId, regId, 6);
    const frontFrame = cadSketchFrame(doc, side)!;
    const sources = cadCornerSources(doc, frontFrame, side.id);
    const floorRef = sources.get(cornerKey(20, 12));
    expect(floorRef).toMatchObject({ partId: base.id, side: 'top' });
    const withCorner = {
      ...side,
      sketch: {
        ...side.sketch,
        entities: [...side.sketch.entities, { id: 'pocket-pt', type: 'point' as const, x: 20, y: 12, fixed: true, used: floorRef }],
      },
    };
    const deeper = setCutDepth(doc, base.id, face.sketchId, regId, 9);
    const moved = withUsedPoints(deeper, withCorner);
    expect(moved.entities.find(e => e.id === 'pocket-pt')).toMatchObject({ x: 20, y: 9 });
    // Mutate source thickness in place too (verifies no stale WeakMap caching across in-place edits).
    deeper.parts[0]!.thickness = 24;
    const thicker = withUsedPoints(deeper, withCorner);
    expect(thicker.entities.find(e => e.id === 'pocket-pt')).toMatchObject({ x: 20, y: 15 });
  });

  it('tracks cut corners from partCuts, filleted corners, analytic circles, and arcs across edits', async () => {
    // 1. Base plate with circular hole + fillet + face pocket cut
    let doc = createPlateDocument({ width: 120, height: 80, thickness: 18 });
    const base = doc.parts[0]!;
    base.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
    base.sketch = addCircle(base.sketch, { x: 40, y: 40, radius: 12 });
    const corner = base.sketch.entities.find(e => e.type === 'point' && e.x === 120 && e.y === 80)!;
    const canonicalCornerId = pointEquivalence(base.sketch.constraints).canonical(corner.id);
    base.fillets = [{ id: 'fillet-1', corners: [corner.id], radius: 10 }];

    const tool = createPlateDocument({ width: 20, height: 20, thickness: 10 }).parts[0]!;
    tool.placement = { position: [70, 0, 12], rotation: [0, 0, 0, 1] };

    const target = { ...createCadPart('Target', 18), extrude: false as const, drawnOn: { on: { plane: 'top' as const }, offset: 18 } };
    const front = { ...createCadPart('Front', 18), extrude: false as const, drawnOn: { on: { plane: 'front' as const }, offset: 0 } };
    doc = {
      ...doc,
      parts: [base, tool, target, front],
      partCuts: [{ id: 'pc-1', tools: [tool.id], targets: [base.id], clearance: 0, operation: 'subtract' }],
    };

    const topFrame = cadSketchFrame(doc, target)!;
    const frontFrame = cadSketchFrame(doc, front)!;

    // Analytic curves on top plane include hole circle and fillet arc; front plane (perpendicular) has none.
    const topCurves = cadCurveSources(doc, topFrame, target.id, base.id);
    expect(topCurves.has(circleKey(40, 40, 12))).toBe(true);
    expect(topCurves.has(arcKey(110, 70, 10, 0, Math.PI / 2))).toBe(true);
    expect(cadCurveSources(doc, frontFrame, front.id, base.id).size).toBe(0);

    // Cut corner from partCut (x=70, z=12) and fillet tangent corners (120,70) & (110,80)
    const frontCorners = cadCornerSources(doc, frontFrame, front.id, base.id);
    expect(frontCorners.get(cornerKey(70, 12))).toMatchObject({ partId: base.id, featureId: 'cut:cut-parts:pc-1:' + tool.id + ':to' });
    const topCorners = cadCornerSources(doc, topFrame, target.id, base.id);
    expect(topCorners.get(cornerKey(120, 70))).toMatchObject({ partId: base.id, featureId: `fillet:fillet-1:${canonicalCornerId}` });

    // Import circle & arc & cut corner into target / front and test withUsedPoints + solver radius lock
    const circleSpec = topCurves.get(circleKey(40, 40, 12))!;
    if (circleSpec.kind !== 'circle') throw new Error('expected circle');
    const arcSpec = topCurves.get(arcKey(110, 70, 10, 0, Math.PI / 2))!;
    if (arcSpec.kind !== 'arc') throw new Error('expected arc');

    let targetSketch = addCircle(target.sketch, { x: circleSpec.cx, y: circleSpec.cy, radius: circleSpec.r });
    targetSketch = {
      ...targetSketch,
      entities: targetSketch.entities.map(e =>
        e.type === 'point' && !e.fixed
          ? { ...e, fixed: true, used: circleSpec.centerUsed }
          : e.type === 'circle'
            ? { ...e, used: circleSpec.used }
            : e
      ),
    };
    targetSketch = addArc(targetSketch, {
      cx: arcSpec.cx,
      cy: arcSpec.cy,
      radius: arcSpec.r,
      startAngle: arcSpec.startAngle,
      endAngle: arcSpec.endAngle,
    });
    const addedArc = targetSketch.entities.find((e): e is CadArcEntity => e.type === 'arc')!;
    targetSketch = {
      ...targetSketch,
      entities: targetSketch.entities.map(e => {
        if (e.id === addedArc.id) return { ...e, used: arcSpec.used };
        if (e.id === addedArc.centerId) return { ...e, fixed: true, used: arcSpec.centerUsed };
        if (e.id === addedArc.startId) return { ...e, fixed: true, used: arcSpec.startUsed };
        if (e.id === addedArc.endId) return { ...e, fixed: true, used: arcSpec.endUsed };
        return e;
      }),
    };
    const cutCorner = frontCorners.get(cornerKey(70, 12))!;
    const frontSketch = {
      ...front.sketch,
      entities: [...front.sketch.entities, { id: 'cut-pt', type: 'point' as const, x: 70, y: 12, fixed: true, used: cutCorner }],
    };

    // Mutate source hole radius, center, fillet radius, and tool depth, then check withUsedPoints
    const holeCircle = base.sketch.entities.find((e): e is CadCircleEntity => e.type === 'circle')!;
    base.sketch = {
      ...base.sketch,
      entities: base.sketch.entities.map(e =>
        e.id === holeCircle.centerId ? { ...e, x: 45, y: 42 } : e.id === holeCircle.id ? { ...e, radius: 15 } : e
      ),
    };
    base.fillets = [{ id: 'fillet-1', corners: [corner.id], radius: 14 }];
    tool.placement = { position: [75, 0, 10], rotation: [0, 0, 0, 1] };

    const updatedTarget = withUsedPoints(doc, { ...target, sketch: targetSketch });
    const uCircle = updatedTarget.entities.find((e): e is CadCircleEntity => e.type === 'circle')!;
    const uCircleCenter = updatedTarget.entities.find((e): e is CadPointEntity => e.id === uCircle.centerId)!;
    expect(uCircle.radius).toBeCloseTo(15, 6);
    expect([uCircleCenter.x, uCircleCenter.y]).toEqual([45, 42]);

    const uArc = updatedTarget.entities.find((e): e is CadArcEntity => e.type === 'arc')!;
    const uArcCenter = updatedTarget.entities.find((e): e is CadPointEntity => e.id === uArc.centerId)!;
    expect(uArc.radius).toBeCloseTo(14, 6);
    expect([uArcCenter.x, uArcCenter.y]).toEqual([106, 66]);

    const updatedFront = withUsedPoints(doc, { ...front, sketch: frontSketch });
    expect(updatedFront.entities.find(e => e.id === 'cut-pt')).toMatchObject({ x: 75, y: 10 });

    // Parse & remap round-trip & solver radius lock
    const docToSolve: CadDocument = {
      ...doc,
      parts: [base, tool, { ...target, sketch: updatedTarget }, { ...front, sketch: updatedFront }],
    };
    const parsed = parseCadDocument(JSON.parse(JSON.stringify(docToSolve)));
    expect(parsed.parts[2]!.sketch.entities.find(e => e.type === 'circle')).toMatchObject({ used: circleSpec.used });

    const solved = await solveCadDocument(parsed, { radiusDrag: { entityId: uCircle.id, radius: 25 } });
    expect(solved.status).toBe('solved');
    expect((solved.document.parts[2]!.sketch.entities.find(e => e.id === uCircle.id) as CadCircleEntity).radius).toBeCloseTo(15, 6);

    const remapped = applyCadDocumentIdRemap(parsed, { remap: id => `copy:${id}` });
    const remappedCircle = remapped.parts[2]!.sketch.entities.find((e): e is CadCircleEntity => e.type === 'circle')!;
    expect(remappedCircle.used?.partId).toBe(`copy:${base.id}`);
    expect(remappedCircle.used?.entityId).toBe(`copy:${holeCircle.id}`);

    // physicalCadView strips used on all entity types
    const orderedDoc: CadDocument = {
      ...parsed,
      operationOrder: ['pc-1'],
      parts: parsed.parts.map(p => {
        if (p.id !== target.id) return p;
        const { extrude: _extrude, ...rest } = p;
        return { ...rest, sketch: { ...rest.sketch, entities: rest.sketch.entities.filter(e => e.type !== 'arc') } };
      }),
    };
    const evalRes = evaluateCadDocument(orderedDoc);
    const view = physicalCadView(orderedDoc, evalRes);
    const frozenTarget = view.document.parts.find(p => p.id === target.id)!;
    expect(frozenTarget.sketch.entities.every(e => !('used' in e && e.used))).toBe(true);

    // Missing source keeps last fixed geometry
    const missingDoc: CadDocument = { ...docToSolve, parts: [tool, { ...target, sketch: updatedTarget }] };
    const keptTarget = withUsedPoints(missingDoc, { ...target, sketch: updatedTarget });
    expect((keptTarget.entities.find(e => e.id === uCircle.id) as CadCircleEntity).radius).toBeCloseTo(15, 6);
  });

  it('rejects malformed used references in parseCadDocument with a plain Error', () => {
    const doc = createPlateDocument({ width: 50, height: 50, thickness: 10 });
    const bad = JSON.parse(JSON.stringify(doc)) as CadDocument;
    bad.parts[0]!.sketch.entities.push({
      id: 'bad-pt',
      type: 'point',
      x: 0,
      y: 0,
      used: { partId: 'x', side: 'top' } as CadPointEntity['used'],
    });
    expect(() => parseCadDocument(bad)).toThrowError(/Invalid used point reference target/);
  });
});
