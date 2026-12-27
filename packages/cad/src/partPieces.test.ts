import { describe, expect, it } from 'vitest';
import { addCircle, addLine, addRectangle, createCadDocument, createCadPart, parseCadDocument } from './document';
import { addFaceSketch, setCutDepth, evaluateCadFeatures } from './features';
import { evaluateCadPart, pointInPolygon, polygonArea, validateCadDocument } from './geometry';
import { holeAwareInteriorPoint, splitHalves, splitSides, withPartPieces } from './partPieces';
import { sketchRegions } from './sketchRegions';
import type { CadDocument, CadPart } from './types';

const area = (pts: { x: number; y: number }[]) => Math.abs(polygonArea(pts));

function makePolygonPart(id: string, name: string, outer: { x: number; y: number }[], holes: { x: number; y: number }[][] = []): CadPart {
  let sketch = createCadPart(name, 18).sketch;
  for (const loop of [outer, ...holes]) {
    loop.forEach((a, i) => {
      const b = loop[(i + 1) % loop.length]!;
      sketch = addLine(sketch, { x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    });
  }
  return { ...createCadPart(name, 18), id, sketch };
}

describe('holeAwareInteriorPoint', () => {
  it('finds a valid point outside large central holes even when ear centroids land inside the hole', () => {
    const outer = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ];
    const hole = [
      { x: 5, y: 5 },
      { x: 95, y: 5 },
      { x: 95, y: 95 },
      { x: 5, y: 95 },
    ];
    const pt = holeAwareInteriorPoint(outer, [hole]);
    expect(pt).not.toBeNull();
    expect(pointInPolygon(pt!, outer)).toBe(true);
    expect(pointInPolygon(pt!, hole)).toBe(false);
  });
});

describe('splitSides & withPartPieces', () => {
  it('preserves wholly contained through-holes on both halves and turns straddling holes into open notches', () => {
    const part = { ...createCadPart('Board', 18), id: 'b1' };
    part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 100, height: 60 });
    part.sketch = addCircle(part.sketch, { x: 25, y: 30, radius: 6 });
    part.sketch = addCircle(part.sketch, { x: 75, y: 30, radius: 6 });
    part.sketch = addCircle(part.sketch, { x: 50, y: 30, radius: 8 });
    part.split = {
      id: 's1',
      across: { plane: 'right' },
      line: { x: 50, y: 0, nx: -1, ny: 0 },
    };

    const basePart = evaluateCadPart({ ...part, split: undefined }).part!;
    const baseNet = area(basePart.outline) - basePart.holes.reduce((sum, h) => sum + area(h), 0);

    const doc: CadDocument = withPartPieces({ ...createCadDocument(), parts: [part] });
    expect(doc.parts).toHaveLength(2);

    const ownerEval = evaluateCadFeatures(doc.parts[0]!, evaluateCadPart(doc.parts[0]!).part!);
    expect(ownerEval.diagnostics).toEqual([]);
    expect(ownerEval.part.holes).toHaveLength(1);
    expect(ownerEval.part.outline.length).toBeGreaterThan(6);
    expect(area(ownerEval.part.holes[0]!)).toBeCloseTo(Math.PI * 36, 0);

    const piece = doc.parts[1]!;
    expect(piece.id).toBe('b1-s1');
    const pieceBase = evaluateCadPart(piece);
    expect(pieceBase.diagnostics).toEqual([]);
    expect(pieceBase.part!.holes).toHaveLength(1);
    expect(pieceBase.part!.outline.length).toBeGreaterThan(6);
    expect(area(pieceBase.part!.holes[0]!)).toBeCloseTo(Math.PI * 36, 0);

    // Total net material area equals original tessellated board minus all three holes.
    const ownerNet = area(ownerEval.part.outline) - area(ownerEval.part.holes[0]!);
    const pieceNet = area(pieceBase.part!.outline) - area(pieceBase.part!.holes[0]!);
    expect(ownerNet + pieceNet).toBeCloseTo(baseNet, 3);

    const reparsed = parseCadDocument(JSON.parse(JSON.stringify(doc)));
    expect(reparsed.parts).toHaveLength(2);
    expect(validateCadDocument(reparsed).filter(d => d.code === 'duplicate-id')).toEqual([]);
  });

  it('splits a concave U-shaped board into separate non-self-intersecting pieces with deterministic IDs', () => {
    const uShape = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 80 },
      { x: 75, y: 80 },
      { x: 75, y: 30 },
      { x: 25, y: 30 },
      { x: 25, y: 80 },
      { x: 0, y: 80 },
    ];
    const uPart: CadPart = {
      ...makePolygonPart('u1', 'U-Board', uShape),
      split: {
        id: 's1',
        across: { plane: 'front' },
        line: { x: 0, y: 50, nx: 0, ny: -1 },
      },
    };
    const sides = splitSides(uPart)!;
    expect(sides.appliedIds).toEqual(['s1']);
    expect(sides.pieces.map(p => p.id)).toEqual(['u1-s1', 'u1-s1-2']);

    const doc = withPartPieces({ ...createCadDocument(), parts: [uPart] });
    expect(doc.parts.map(p => p.id)).toEqual(['u1', 'u1-s1', 'u1-s1-2']);
    for (const p of doc.parts) {
      const evaluated = evaluateCadFeatures(p, evaluateCadPart(p).part!);
      expect(evaluated.diagnostics).toEqual([]);
    }
    expect(area(evaluateCadFeatures(doc.parts[0]!, evaluateCadPart(doc.parts[0]!).part!).part.outline)).toBeCloseTo(100 * 50 - 50 * 20, 3);
    expect(area(evaluateCadPart(doc.parts[1]!).part!.outline)).toBeCloseTo(25 * 30, 3);
    expect(area(evaluateCadPart(doc.parts[2]!).part!.outline)).toBeCloseTo(25 * 30, 3);
  });

  it('emits extra kept-side disconnected arms with -near-k / -far-k IDs when keep is near or far', () => {
    const uShape = [
      { x: 0, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 80 },
      { x: 75, y: 80 },
      { x: 75, y: 30 },
      { x: 25, y: 30 },
      { x: 25, y: 80 },
      { x: 0, y: 80 },
    ];
    // Normal points to +Y (into the two arms), keep === 'near' keeps the two arms and discards the bottom bar.
    const nearU: CadPart = {
      ...makePolygonPart('u1', 'U-Board', uShape),
      split: { id: 's1', across: { plane: 'front' }, keep: 'near', line: { x: 0, y: 50, nx: 0, ny: 1 } },
    };
    const nearDoc = withPartPieces({ ...createCadDocument(), parts: [nearU] });
    expect(nearDoc.parts.map(p => p.id)).toEqual(['u1', 'u1-s1-near-2']);
    expect(area(evaluateCadFeatures(nearDoc.parts[0]!, evaluateCadPart(nearDoc.parts[0]!).part!).part.outline)).toBeCloseTo(750, 3);
    expect(area(evaluateCadPart(nearDoc.parts[1]!).part!.outline)).toBeCloseTo(750, 3);

    // Normal points to -Y, keep === 'far' keeps the two arms and discards the bottom bar.
    const farU: CadPart = {
      ...makePolygonPart('u1', 'U-Board', uShape),
      split: { id: 's1', across: { plane: 'front' }, keep: 'far', line: { x: 0, y: 50, nx: 0, ny: -1 } },
    };
    const farDoc = withPartPieces({ ...createCadDocument(), parts: [farU] });
    expect(farDoc.parts.map(p => p.id)).toEqual(['u1', 'u1-s1-far-2']);
    expect(area(evaluateCadFeatures(farDoc.parts[0]!, evaluateCadPart(farDoc.parts[0]!).part!).part.outline)).toBeCloseTo(750, 3);
    expect(area(evaluateCadPart(farDoc.parts[1]!).part!.outline)).toBeCloseTo(750, 3);
  });

  it('retains blind cuts on split pieces with unique remapped IDs and filters missing cuts on owner', () => {
    const part = { ...createCadPart('Board', 18), id: 'b1' };
    part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 100, height: 60 });
    let doc: CadDocument = { ...createCadDocument(), parts: [part] };

    // Top face sketch with two blind cuts (one near, one far)
    const topAdd = addFaceSketch(doc, 'b1', 'top');
    doc = topAdd.document;
    doc = {
      ...doc,
      parts: doc.parts.map(p => ({
        ...p,
        features: p.features?.map(f =>
          f.type === 'sketch' && f.sketch.id === topAdd.sketchId
            ? {
                ...f,
                sketch: addRectangle(addRectangle(f.sketch, { x: 10, y: 10, width: 20, height: 20 }), {
                  x: 65,
                  y: 15,
                  width: 20,
                  height: 20,
                }),
              }
            : f
        ),
      })),
    };
    const topSketch = doc.parts[0]!.features!.find(f => f.type === 'sketch' && f.sketch.id === topAdd.sketchId) as Extract<
      NonNullable<CadPart['features']>[number],
      { type: 'sketch' }
    >;
    const topRegions = sketchRegions(topSketch.sketch);
    const nearRegion = topRegions.find(r => r.points.every(pt => pt.x < 50))!;
    const farRegion = topRegions.find(r => r.points.every(pt => pt.x > 50))!;
    doc = setCutDepth(doc, 'b1', topAdd.sketchId, nearRegion.id, 5);
    doc = setCutDepth(doc, 'b1', topAdd.sketchId, farRegion.id, 8);

    // Underside face sketch with one blind cut on far side (x in [60, 80] => underside x in [-80, -60])
    const underAdd = addFaceSketch(doc, 'b1', 'underside');
    doc = underAdd.document;
    doc = {
      ...doc,
      parts: doc.parts.map(p => ({
        ...p,
        features: p.features?.map(f =>
          f.type === 'sketch' && f.sketch.id === underAdd.sketchId
            ? { ...f, sketch: addRectangle(f.sketch, { x: -80, y: 20, width: 20, height: 20 }) }
            : f
        ),
      })),
    };
    const underSketch = doc.parts[0]!.features!.find(f => f.type === 'sketch' && f.sketch.id === underAdd.sketchId) as Extract<
      NonNullable<CadPart['features']>[number],
      { type: 'sketch' }
    >;
    const underRegion = sketchRegions(underSketch.sketch)[0]!;
    doc = setCutDepth(doc, 'b1', underAdd.sketchId, underRegion.id, 4);

    // Empty top face sketch (should be dropped on split-off piece)
    const emptyAdd = addFaceSketch(doc, 'b1', 'top');
    doc = emptyAdd.document;

    doc = {
      ...doc,
      parts: doc.parts.map(p => ({
        ...p,
        split: { id: 's1', across: { plane: 'right' }, line: { x: 50, y: 0, nx: -1, ny: 0 } },
      })),
    };

    const splitDoc = withPartPieces(doc);
    expect(splitDoc.parts).toHaveLength(2);
    const [owner, piece] = splitDoc.parts;

    // Save/reload validation must succeed with zero duplicate IDs.
    const reloaded = parseCadDocument(JSON.parse(JSON.stringify(splitDoc)));
    expect(validateCadDocument(reloaded).filter(d => d.code === 'duplicate-id')).toEqual([]);

    // Owner gets only the near cut and zero cut-region-missing diagnostics.
    const ownerEval = evaluateCadFeatures(owner!, evaluateCadPart(owner!).part!);
    expect(ownerEval.diagnostics).toEqual([]);
    expect(ownerEval.part.cuts).toHaveLength(1);
    expect(ownerEval.part.cuts![0]!.to).toBe(5);

    // Piece retains top far cut + underside far cut (not the empty face sketch) and zero diagnostics.
    const pieceFaceSketches = (piece!.features ?? []).filter(f => f.type === 'sketch');
    expect(pieceFaceSketches).toHaveLength(2);
    const pieceEval = evaluateCadFeatures(piece!, evaluateCadPart(piece!).part!);
    expect(pieceEval.diagnostics).toEqual([]);
    expect(pieceEval.part.cuts).toHaveLength(2);
    expect(pieceEval.part.cuts!.map(c => c.to).sort((a, b) => a - b)).toEqual([4, 8]);
  });

  it('supports keep: near/far and chained splits with effectiveLine', () => {
    const base = { ...createCadPart('Board', 18), id: 'b1' };
    base.sketch = addRectangle(base.sketch, { x: 0, y: 0, width: 100, height: 60 });

    const keepNear: CadPart = {
      ...base,
      split: { id: 's1', across: { plane: 'right' }, keep: 'near', line: { x: 40, y: 0, nx: -1, ny: 0 } },
    };
    const nearSides = splitSides(keepNear)!;
    expect(nearSides.appliedIds).toEqual(['s1']);
    expect(nearSides.pieces).toEqual([]);
    expect(splitHalves(keepNear)).toBeNull();
    expect(withPartPieces({ ...createCadDocument(), parts: [keepNear] }).parts).toHaveLength(1);
    expect(area(evaluateCadFeatures(keepNear, evaluateCadPart(keepNear).part!).part.outline)).toBeCloseTo(2400, 3);

    // Chained: keep far side [40, 100] from s1, then split at x = 70 keeping both -> owner [40, 70], piece [70, 100].
    const chained: CadPart = {
      ...base,
      split: { id: 's1', across: { plane: 'right' }, keep: 'far', line: { x: 40, y: 0, nx: -1, ny: 0 } },
      moreSplits: [
        { id: 's2', across: { plane: 'right' }, line: { x: 70, y: 0, nx: -1, ny: 0 } },
        { id: 's3_miss', across: { plane: 'right' }, line: { x: 20, y: 0, nx: -1, ny: 0 } },
      ],
    };
    const chainedSides = splitSides(chained)!;
    expect(chainedSides.appliedIds).toEqual(['s1', 's2']);
    expect(chainedSides.pieces.map(p => p.id)).toEqual(['b1-s2']);

    const chainedDoc = withPartPieces({ ...createCadDocument(), parts: [chained] });
    expect(chainedDoc.parts.map(p => p.id)).toEqual(['b1', 'b1-s2']);
    expect(area(evaluateCadFeatures(chainedDoc.parts[0]!, evaluateCadPart(chainedDoc.parts[0]!).part!).part.outline)).toBeCloseTo(
      30 * 60,
      3
    );
    expect(area(evaluateCadPart(chainedDoc.parts[1]!).part!.outline)).toBeCloseTo(30 * 60, 3);

    // Invalid keep rejected on load.
    const invalidDoc = JSON.parse(JSON.stringify(chainedDoc));
    invalidDoc.parts[0].split.keep = 'middle';
    expect(() => parseCadDocument(invalidDoc)).toThrow(/Invalid CAD split/);
  });

  it('retains interior face-sketch through-cuts on emitted split pieces just like keep: far on the owner', () => {
    const part = { ...createCadPart('Board', 18), id: 'ft1' };
    part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 120, height: 60 });
    let doc: CadDocument = { ...createCadDocument(), parts: [part] };

    const topAdd = addFaceSketch(doc, 'ft1', 'top');
    doc = topAdd.document;
    doc = {
      ...doc,
      parts: doc.parts.map(p => ({
        ...p,
        features: p.features?.map(f =>
          f.type === 'sketch' && f.sketch.id === topAdd.sketchId ? { ...f, sketch: addCircle(f.sketch, { x: 90, y: 30, radius: 8 }) } : f
        ),
      })),
    };
    const topSketch = doc.parts[0]!.features!.find(f => f.type === 'sketch' && f.sketch.id === topAdd.sketchId) as Extract<
      NonNullable<CadPart['features']>[number],
      { type: 'sketch' }
    >;
    const region = sketchRegions(topSketch.sketch)[0]!;
    doc = setCutDepth(doc, 'ft1', topAdd.sketchId, region.id, 'through');

    const keepFarDoc = withPartPieces({
      ...doc,
      parts: doc.parts.map(p => ({
        ...p,
        split: { id: 's1', across: { plane: 'right' }, keep: 'far', line: { x: 50, y: 0, nx: -1, ny: 0 } },
      })),
    });
    const farOwnerEval = evaluateCadFeatures(keepFarDoc.parts[0]!, evaluateCadPart(keepFarDoc.parts[0]!).part!);
    expect(farOwnerEval.diagnostics).toEqual([]);
    expect(farOwnerEval.part.cuts).toHaveLength(1);
    expect(farOwnerEval.part.cuts![0]!.through).toBe(true);

    const keepBothDoc = withPartPieces({
      ...doc,
      parts: doc.parts.map(p => ({
        ...p,
        split: { id: 's1', across: { plane: 'right' }, keep: 'both', line: { x: 50, y: 0, nx: -1, ny: 0 } },
      })),
    });
    expect(keepBothDoc.parts).toHaveLength(2);
    expect(validateCadDocument(parseCadDocument(JSON.parse(JSON.stringify(keepBothDoc)))).filter(d => d.code === 'duplicate-id')).toEqual(
      []
    );
    const pieceEval = evaluateCadFeatures(keepBothDoc.parts[1]!, evaluateCadPart(keepBothDoc.parts[1]!).part!);
    expect(pieceEval.diagnostics).toEqual([]);
    expect(pieceEval.part.cuts).toHaveLength(1);
    expect(pieceEval.part.cuts![0]!.through).toBe(true);
  });

  it('drops straddling face-sketch through-cuts cleanly on both owner and piece without diagnostics', () => {
    const part = { ...createCadPart('Board', 18), id: 'ft2' };
    part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 120, height: 60 });
    let doc: CadDocument = { ...createCadDocument(), parts: [part] };

    const topAdd = addFaceSketch(doc, 'ft2', 'top');
    doc = topAdd.document;
    doc = {
      ...doc,
      parts: doc.parts.map(p => ({
        ...p,
        features: p.features?.map(f =>
          f.type === 'sketch' && f.sketch.id === topAdd.sketchId ? { ...f, sketch: addCircle(f.sketch, { x: 50, y: 30, radius: 8 }) } : f
        ),
      })),
    };
    const topSketch = doc.parts[0]!.features!.find(f => f.type === 'sketch' && f.sketch.id === topAdd.sketchId) as Extract<
      NonNullable<CadPart['features']>[number],
      { type: 'sketch' }
    >;
    const region = sketchRegions(topSketch.sketch)[0]!;
    doc = setCutDepth(doc, 'ft2', topAdd.sketchId, region.id, 'through');
    doc = {
      ...doc,
      parts: doc.parts.map(p => ({
        ...p,
        split: { id: 's1', across: { plane: 'right' }, keep: 'both', line: { x: 50, y: 0, nx: -1, ny: 0 } },
      })),
    };

    const splitDoc = withPartPieces(doc);
    expect(splitDoc.parts).toHaveLength(2);
    for (const p of splitDoc.parts) {
      const evaluated = evaluateCadFeatures(p, evaluateCadPart(p).part!);
      expect(evaluated.diagnostics).toEqual([]);
      expect(evaluated.part.cuts ?? []).toEqual([]);
    }
  });
});
