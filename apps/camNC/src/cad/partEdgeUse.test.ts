import {
  addCircle,
  addFaceSketch,
  addPoint,
  addRectangle,
  applyCadDocumentIdRemap,
  cadSketchFrame,
  createCadDocument,
  createCadPart,
  createPlateDocument,
  evaluateCadDocument,
  originId,
  parseCadDocument,
  setCutDepth,
  sketchRegions,
  withUsedPoints,
  CAD_CHORD_TOLERANCE,
  type CadArcEntity,
  type CadCircleEntity,
  type CadDocument,
} from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { assemblyModel } from './assemblyModel';
import { extrudedSketch } from './editorHelpers';
import { partEdgesOnPlane, piercingEdgesOnPlane } from './partEdges';
import { addPiercePointConstraint, addUsedPartEdges } from './partEdgeUse';
import { partVertices } from './partVertices';

function design() {
  const decoy = createPlateDocument({ width: 100, height: 20, thickness: 18 }).parts[0]!,
    source = createPlateDocument({ width: 120, height: 20, thickness: 18 }).parts[0]!,
    target = createCadPart('Target');
  decoy.placement = source.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  target.drawnOn = { on: { plane: 'front' }, offset: 0 };
  const document: CadDocument = { ...createCadDocument(), parts: [decoy, source, target] };
  return { document, decoy, source, target };
}

const bound = (sketch: ReturnType<typeof addUsedPartEdges>['sketch']) =>
  sketch.entities.flatMap(entity => (entity.type === 'point' && entity.used ? [entity.used] : []));

describe('the physical source of a used edge', () => {
  it('binds both endpoints to the picked owner when another part shares one projected corner', () => {
    const { document, source, target } = design(),
      before = JSON.stringify(document),
      edge = { key: 'picked', partId: source.id, x1: 0, y1: 18, x2: 120, y2: 18, onPlane: true };
    const used = addUsedPartEdges(target.sketch, [edge], [edge.key], document, cadSketchFrame(document, target), target.id);
    expect(bound(used.sketch)).toHaveLength(2);
    expect(bound(used.sketch).every(reference => reference.partId === source.id && reference.copyId === undefined)).toBe(true);
    expect(JSON.stringify(document)).toBe(before);
  });

  it('keeps a selected copy at a shared seed endpoint and follows that copy after reload', () => {
    const { document, source, target } = design();
    source.copies = [{ id: 'copy', placement: { position: [-120, 0, 0], rotation: [0, 0, 0, 1] } }];
    const before = JSON.stringify(document),
      edge = { key: 'copy-edge', partId: source.id, copyId: 'copy', x1: -120, y1: 18, x2: 0, y2: 18, onPlane: true };
    const used = addUsedPartEdges(target.sketch, [edge], [edge.key], document, cadSketchFrame(document, target), target.id);
    expect(bound(used.sketch)).toHaveLength(2);
    expect(bound(used.sketch).every(reference => reference.partId === source.id && reference.copyId === 'copy')).toBe(true);
    const loaded = JSON.parse(JSON.stringify(document)) as CadDocument;
    loaded.parts[1]!.copies![0]!.placement!.position[0] = -150;
    const moved = withUsedPoints(loaded, { ...target, sketch: used.sketch });
    expect(moved.entities.flatMap(entity => (entity.type === 'point' && entity.used ? [[entity.x, entity.y]] : []))).toEqual([
      [-150, 18],
      [-30, 18],
    ]);
    expect(JSON.stringify(document)).toBe(before);
  });

  it('retains rotated mirrored-copy ownership for edges and vertices', () => {
    const { document, source, target } = design();
    source.sketch = createPlateDocument({ width: 100, height: 20 }).parts[0]!.sketch;
    source.copies = [{ id: 'mirror', mirrored: true, placement: { position: [100, 20, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] } }];
    target.drawnOn = { on: { plane: 'top' }, offset: 0 };
    const before = JSON.stringify(document),
      edge = { key: 'mirror-edge', partId: source.id, copyId: 'mirror', x1: 100, y1: 20, x2: 100, y2: -80, onPlane: true },
      frame = cadSketchFrame(document, target);
    const used = addUsedPartEdges(target.sketch, [edge], [edge.key], document, frame, target.id);
    expect(bound(used.sketch)).toHaveLength(2);
    expect(bound(used.sketch).every(reference => reference.partId === source.id && reference.copyId === 'mirror')).toBe(true);
    const vertex = addUsedPartEdges(target.sketch, [edge], [partVertices([edge])[0]!.key], document, frame, target.id);
    expect(bound(vertex.sketch)).toHaveLength(1);
    expect(bound(vertex.sketch)[0]).toMatchObject({ partId: source.id, copyId: 'mirror' });
    expect(JSON.stringify(document)).toBe(before);
  });

  it('refuses an unavailable authored endpoint instead of binding a coincident corner from a different part', () => {
    const { document, source, target } = design(),
      before = JSON.stringify(document),
      edge = { key: 'unavailable', partId: source.id, x1: 0, y1: 18, x2: 100, y2: 18, onPlane: true };
    const used = addUsedPartEdges(target.sketch, [edge], [edge.key], document, cadSketchFrame(document, target), target.id);
    expect(used.sketch).toBe(target.sketch);
    expect(used.selected).toEqual([]);
    expect('problem' in used && used.problem).toMatch(/source corners|linked/i);
    expect(JSON.stringify(document)).toBe(before);
  });

  it('refuses an ambiguous projected edge without adding unlinked geometry', () => {
    const { document, source, target } = design(),
      before = JSON.stringify(document),
      edge = { key: 'ambiguous', partId: source.id, x1: 0, y1: 18, x2: 120, y2: 18, onPlane: true, ambiguous: true };
    const used = addUsedPartEdges(target.sketch, [edge], [edge.key], document, cadSketchFrame(document, target), target.id);
    expect(used.sketch).toBe(target.sketch);
    expect('problem' in used && used.problem).toMatch(/more than one|ambiguous|overlap/i);
    expect(JSON.stringify(document)).toBe(before);
  });

  it('does not reuse a previously bound target point for another physical owner at the same location', () => {
    const { document, source, decoy, target } = design(),
      frame = cadSketchFrame(document, target),
      first = { key: 'first', partId: decoy.id, x1: 0, y1: 18, x2: 100, y2: 18, onPlane: true },
      second = { key: 'second', partId: source.id, x1: 0, y1: 18, x2: 120, y2: 18, onPlane: true };
    const one = addUsedPartEdges(target.sketch, [first], [first.key], document, frame, target.id);
    const two = addUsedPartEdges(one.sketch, [second], [second.key], document, frame, target.id);
    expect(bound(two.sketch).map(reference => reference.partId)).toEqual([decoy.id, decoy.id, source.id, source.id]);
    const original = JSON.stringify(one.sketch);
    source.thickness = 21;
    const moved = withUsedPoints(document, { ...target, sketch: two.sketch });
    expect(moved.entities.flatMap(entity => (entity.type === 'point' && entity.used ? [entity.y] : []))).toEqual([18, 18, 21, 21]);
    expect(JSON.stringify(one.sketch)).toBe(original);
  });

  it('imports analytic circles and fillet arcs with Use, follows source edits, and treats them as projected regions', () => {
    const source = createPlateDocument({ width: 120, height: 80, thickness: 18 }).parts[0]!;
    source.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
    source.sketch = addCircle(source.sketch, { x: 40, y: 40, radius: 10 });
    const corner = source.sketch.entities.find(e => e.type === 'point' && e.x === 120 && e.y === 80)!;
    source.fillets = [{ id: 'f1', corners: [corner.id], radius: 8 }];
    const target = createCadPart('Target', 18);
    target.drawnOn = { on: { plane: 'top' }, offset: 18 };
    const doc: CadDocument = { ...createCadDocument(), parts: [source, target] };
    const model = assemblyModel({ ...doc, parts: [source] });
    const frame = cadSketchFrame(doc, target)!;
    const edges = partEdgesOnPlane(model.meshes, frame, model.instances, doc, model.placements);
    const circleEdge = edges.find(e => e.curve?.kind === 'circle')!;
    const arcEdge = edges.find(e => e.curve?.kind === 'arc')!;
    expect(circleEdge).toBeDefined();
    expect(arcEdge).toBeDefined();

    const used = addUsedPartEdges(target.sketch, edges, [circleEdge.key, arcEdge.key], doc, frame, target.id);
    expect(used.problem).toBeUndefined();
    const circle = used.sketch.entities.find((e): e is CadCircleEntity => e.type === 'circle')!;
    const arc = used.sketch.entities.find((e): e is CadArcEntity => e.type === 'arc')!;
    expect(circle.radius).toBeCloseTo(10, 6);
    expect(circle.used).toMatchObject({ partId: source.id });
    expect(arc.radius).toBeCloseTo(8, 6);
    expect(arc.used).toMatchObject({ partId: source.id, featureId: expect.stringMatching(/^fillet:f1:/) });

    // Adding an owned rectangle makes extrudedSketch skip the projected-only Use circle region.
    const withOwnRect = addRectangle(used.sketch, { x: 5, y: 5, width: 20, height: 20 });
    const extrudeDraft = { ...target, sketch: withOwnRect, extrude: false as const };
    const made = extrudedSketch({ ...doc, parts: [source, extrudeDraft] }, extrudeDraft, true);
    expect(made.regions).toHaveLength(1);
    expect(made.regions![0]).toBe(sketchRegions(withOwnRect, CAD_CHORD_TOLERANCE).find(r => r.curveIds.length === 4)!.id);

    // Mutate source hole radius & fillet radius in place and verify withUsedPoints updates both.
    const hole = source.sketch.entities.find((e): e is CadCircleEntity => e.type === 'circle')!;
    hole.radius = 14;
    source.fillets = [{ id: 'f1', corners: [corner.id], radius: 14 }];
    const updated = withUsedPoints(doc, { ...target, sketch: used.sketch });
    expect((updated.entities.find(e => e.id === circle.id) as CadCircleEntity).radius).toBeCloseTo(14, 6);
    expect((updated.entities.find(e => e.id === arc.id) as CadArcEntity).radius).toBeCloseTo(14, 6);
  });

  it('imports cut-generated pocket edges and tracks pocket depth changes', () => {
    const source = createPlateDocument({ width: 100, height: 60, thickness: 20 }).parts[0]!;
    source.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
    const target = createCadPart('Target', 18);
    target.drawnOn = { on: { plane: 'front' }, offset: 0 };
    let doc: CadDocument = { ...createCadDocument(), parts: [source, target] };
    const face = addFaceSketch(doc, source.id, 'top');
    doc = face.document;
    doc = {
      ...doc,
      parts: doc.parts.map(p =>
        p.id === source.id
          ? {
              ...p,
              features: p.features?.map(f =>
                f.type === 'sketch' && f.sketch.id === face.sketchId
                  ? { ...f, sketch: addRectangle(f.sketch, { x: 20, y: 0, width: 40, height: 30 }) }
                  : f
              ),
            }
          : p
      ),
    };
    const faceFeat = doc.parts[0]!.features!.find(f => f.type === 'sketch')!;
    if (faceFeat.type !== 'sketch') throw new Error('expected face sketch');
    const regId = sketchRegions(faceFeat.sketch, CAD_CHORD_TOLERANCE, {
      boundary: {
        id: `${source.id}:outline`,
        points: evaluateCadDocument({ ...doc, parts: [{ ...doc.parts[0]!, features: [] }] }).parts[0]!.outline,
      },
    }).find(r => Math.abs(r.points[0]!.x - 20) <= 40 && r.points.every(p => p.x >= 20 - 1e-3 && p.x <= 60 + 1e-3))!.id;
    doc = setCutDepth(doc, source.id, face.sketchId, regId, 7);

    const frame = cadSketchFrame(doc, target)!;
    const model = assemblyModel({ ...doc, parts: [doc.parts[0]!] });
    const edges = partEdgesOnPlane(model.meshes, frame, model.instances, doc, model.placements);
    // Floor of the 7mm cut sits at y = 20 - 7 = 13 from x = 20..60.
    const floorEdge = edges.find(e => e.y1 === 13 && e.y2 === 13 && Math.min(e.x1, e.x2) === 20 && Math.max(e.x1, e.x2) === 60)!;
    expect(floorEdge).toBeDefined();

    const used = addUsedPartEdges(target.sketch, edges, [floorEdge.key], doc, frame, target.id);
    expect(used.problem).toBeUndefined();
    expect(bound(used.sketch)).toHaveLength(2);

    const deeper = setCutDepth(doc, source.id, face.sketchId, regId, 11);
    const updated = withUsedPoints(deeper, { ...target, sketch: used.sketch });
    expect(updated.entities.flatMap(e => (e.type === 'point' && e.used ? [e.y] : []))).toEqual([9, 9]);
  });

  it('pierces a 3D plane-crossing edge onto a sketch point, tracks dynamic edits, and protects origin/faceEdge/ambiguous picks', () => {
    // Upright plate standing on top plane (z=0..18) pierced by a horizontal sketch at offset z=9
    const source = createPlateDocument({ width: 80, height: 40, thickness: 18 }).parts[0]!;
    source.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
    const target = createCadPart('Target', 10);
    target.drawnOn = { on: { plane: 'top' }, offset: 9 };
    target.sketch = addPoint(target.sketch, { x: 10, y: 10 });
    const ptId = target.sketch.entities.at(-1)!.id;
    const doc: CadDocument = { ...createCadDocument(), parts: [source, target] };
    const frame = cadSketchFrame(doc, target)!;
    const model = assemblyModel({ ...doc, parts: [source] });
    const piercing = piercingEdgesOnPlane(model.meshes, frame, model.instances);
    const cornerPierce = piercing.find(p => p.x === 80 && p.y === 40)!;
    expect(cornerPierce).toBeDefined();

    // Refuses origin, faceEdge, and ambiguous piercing edge
    expect(addPiercePointConstraint(target.sketch, originId(target.sketch), cornerPierce, doc, frame, target.id).problem).toMatch(
      /origin/i
    );
    const withFace = {
      ...target.sketch,
      entities: [...target.sketch.entities, { id: 'face-pt', type: 'point' as const, x: 0, y: 0, faceEdge: true }],
    };
    expect(addPiercePointConstraint(withFace, 'face-pt', cornerPierce, doc, frame, target.id).problem).toMatch(/face/i);
    expect(addPiercePointConstraint(target.sketch, ptId, { ...cornerPierce, ambiguous: true }, doc, frame, target.id).problem).toMatch(
      /more than one|ambiguous/i
    );

    // Valid pierce binds distinct 3D endpoint references a and b
    const pierced = addPiercePointConstraint(target.sketch, ptId, cornerPierce, doc, frame, target.id);
    expect(pierced.problem).toBeUndefined();
    const piercedPt = pierced.sketch.entities.find(e => e.id === ptId)!;
    if (piercedPt.type !== 'point') throw Error();
    expect(piercedPt.x).toBe(80);
    expect(piercedPt.y).toBe(40);
    expect(piercedPt.fixed).toBe(true);
    expect(piercedPt.used?.pierce).toBeDefined();
    expect(piercedPt.used?.pierce?.a.side).not.toBe(piercedPt.used?.pierce?.b.side);

    // Parse & ID remap round-trip
    const withPiercedTarget = { ...target, sketch: pierced.sketch };
    const parsed = parseCadDocument({ ...doc, parts: [source, withPiercedTarget] });
    const remapped = applyCadDocumentIdRemap(parsed, { remap: id => `m:${id}` });
    const remappedPt = remapped.parts[1]!.sketch.entities.find(e => e.id === `m:${ptId}`)!;
    if (remappedPt.type !== 'point') throw Error();
    expect(remappedPt.used?.pierce?.a.partId).toBe(`m:${source.id}`);

    // Moving the source part's corner (or rotating) dynamically updates the pierced point
    const resizedSource = {
      ...source,
      sketch: {
        ...source.sketch,
        entities: source.sketch.entities.map(e => (e.type === 'point' && e.x === 80 ? { ...e, x: 110 } : e)),
      },
    };
    const updated = withUsedPoints({ ...doc, parts: [resizedSource, withPiercedTarget] }, withPiercedTarget);
    expect(updated.entities.find(e => e.id === ptId)).toMatchObject({ x: 110, y: 40 });

    // Moving the source part completely off the sketch plane preserves last valid (x, y) fixed
    const offPlaneSource = {
      ...resizedSource,
      placement: { position: [0, 0, 50] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number] },
    };
    const preserved = withUsedPoints({ ...doc, parts: [offPlaneSource, { ...target, sketch: updated }] }, { ...target, sketch: updated });
    expect(preserved.entities.find(e => e.id === ptId)).toMatchObject({ x: 110, y: 40, fixed: true });
  });
});
