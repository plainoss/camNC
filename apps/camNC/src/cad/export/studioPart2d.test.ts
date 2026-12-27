import {
  addCircle,
  addLine,
  addPartCopy,
  addRectangle,
  createCadDocument,
  createCadPart,
  createPlateDocument,
  evaluateCadPart,
  resolveExtrudeSteps,
  sketchRegions,
  solveCadDocument,
  type CadDocument,
  type CadPart,
} from '@wbcnc/cad';
import { loadSolidKernel } from '@wbcnc/cam';
import { describe, expect, it } from 'vitest';
import { splitPartWith } from '../splitPart';
import { studioPart2d } from './studioPart2d';

function dxfPolylines(text: string): { layer: string; points: [number, number][] }[] {
  const lines = text.trim().split('\n');
  const out: { layer: string; points: [number, number][] }[] = [];
  for (let i = 0; i < lines.length; i += 2) {
    if (lines[i] === '0' && lines[i + 1] === 'LWPOLYLINE') {
      let layer = '';
      const points: [number, number][] = [];
      let x: number | null = null;
      for (i += 2; i < lines.length; i += 2) {
        const code = lines[i]!;
        const val = lines[i + 1]!;
        if (code === '0') {
          i -= 2;
          break;
        }
        if (code === '8') layer = val;
        if (code === '10') x = Number(val);
        if (code === '20' && x !== null) {
          points.push([x, Number(val)]);
          x = null;
        }
      }
      out.push({ layer, points });
    }
  }
  return out;
}

describe('studio 2D cut-profile export (DXF & SVG)', () => {
  it('exports outline, through-holes, blind top pockets, and underside pockets on distinct layers/groups', async () => {
    const base = createPlateDocument({ name: 'Board', width: 120, height: 80, thickness: 18 });
    const part = base.parts[0]!;
    // Through-hole inside the plate
    part.sketch = addCircle(part.sketch, { x: 25, y: 25, radius: 6 });
    // Blind top pocket
    const topPocket: CadPart = {
      ...createCadPart('TopPocket', 18),
      id: 'top-pocket',
      drawnOn: { on: { partId: part.id, face: 'top' }, offset: 0 },
      remove: { depth: 6 },
    };
    topPocket.sketch = addRectangle(topPocket.sketch, { x: 50, y: 20, width: 30, height: 20 });
    // Blind underside pocket (non-overlapping; underside sketches mirror X, so x = -74..-50 lands at 50..74)
    const underPocket: CadPart = {
      ...createCadPart('UnderPocket', 18),
      id: 'under-pocket',
      drawnOn: { on: { partId: part.id, face: 'underside' }, offset: 0 },
      remove: { depth: 5 },
    };
    underPocket.sketch = addRectangle(underPocket.sketch, { x: -74, y: 50, width: 24, height: 16 });

    const doc = (await solveCadDocument({ ...base, parts: [part, topPocket, underPocket] })).document;

    const dxf = studioPart2d(doc, { only: { partId: part.id }, format: 'dxf', unit: 'mm' });
    expect(dxf.problems).toEqual([]);
    expect(dxf.parts).toEqual(['Plate']);
    const polys = dxfPolylines(dxf.text);
    expect(polys.filter(p => p.layer === 'OUTLINE')).toHaveLength(1);
    expect(polys.filter(p => p.layer === 'HOLES')).toHaveLength(1);
    expect(polys.filter(p => p.layer === 'POCKETS')).toHaveLength(1);
    expect(polys.filter(p => p.layer === 'UNDERSIDE_POCKETS')).toHaveLength(1);

    const noPocketsDxf = studioPart2d(doc, { only: { partId: part.id }, format: 'dxf', includePockets: false });
    const noPocketPolys = dxfPolylines(noPocketsDxf.text);
    expect(noPocketPolys.filter(p => p.layer === 'OUTLINE')).toHaveLength(1);
    expect(noPocketPolys.filter(p => p.layer === 'HOLES')).toHaveLength(1);
    expect(noPocketPolys.filter(p => p.layer === 'POCKETS')).toHaveLength(0);
    expect(noPocketPolys.filter(p => p.layer === 'UNDERSIDE_POCKETS')).toHaveLength(0);

    const svg = studioPart2d(doc, { only: { partId: part.id }, format: 'svg', unit: 'mm' });
    expect(svg.problems).toEqual([]);
    expect(svg.text).toContain('<g id="outline"');
    expect(svg.text).toContain('<g id="holes"');
    expect(svg.text).toContain('<g id="pockets"');
    expect(svg.text).toContain('<g id="underside-pockets"');
    // 120 x 80 mm + 0.25 mm stroke padding
    expect(svg.text).toMatch(/width="120\.25mm" height="80\.25mm"/);

    const noPocketsSvg = studioPart2d(doc, { only: { partId: part.id }, format: 'svg', includePockets: false });
    expect(noPocketsSvg.text).toContain('<g id="outline"');
    expect(noPocketsSvg.text).toContain('<g id="holes"');
    expect(noPocketsSvg.text).not.toContain('<g id="pockets"');
    expect(noPocketsSvg.text).not.toContain('<g id="underside-pockets"');
  });

  it('includes evaluated corner fillets, split pieces, and mirrored copies', async () => {
    const part: CadPart = { ...createCadPart('Bracket', 18), id: 'bracket', drawnOn: { on: { plane: 'top' }, offset: 0 } };
    part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 100, height: 60 });
    const points = part.sketch.entities.filter(e => e.type === 'point' && !e.construction);
    part.fillets = [{ id: 'f1', corners: [points[0]!.id], radius: 10 }];
    const withCopy = addPartCopy({ ...createCadDocument(), parts: [part] }, part.id, {
      mirrored: true,
      offset: { position: [150, 0, 0], rotation: [0, 0, 0, 1] },
    }).document;
    const solved = (await solveCadDocument(withCopy)).document;

    const copyId = solved.parts[0]!.copies![0]!.id;
    const dxf = studioPart2d(solved, { only: { partId: part.id, copyId }, format: 'dxf' });
    expect(dxf.problems).toEqual([]);
    const outline = dxfPolylines(dxf.text).find(p => p.layer === 'OUTLINE')!;
    // Filleted rectangle has more than 4 vertices
    expect(outline.points.length).toBeGreaterThan(4);

    // Split a board in two and export the split piece
    const boardPart = { ...createCadPart('Panel', 18), id: 'panel', drawnOn: { on: { plane: 'top' as const }, offset: 0 } };
    boardPart.sketch = addRectangle(boardPart.sketch, { x: -40, y: 0, width: 100, height: 60 });
    const baseDoc = resolveExtrudeSteps({
      ...createCadDocument(),
      parts: [{ ...boardPart, regions: sketchRegions(boardPart.sketch).map(r => r.id) }],
    });
    const splitRes = splitPartWith(baseDoc, 'panel', { across: { plane: 'right' } }, 'split1');
    if ('error' in splitRes) throw new Error(splitRes.error);
    const piece = splitRes.document.parts.find(p => p.pieceOf)!;
    const pieceDxf = studioPart2d(splitRes.document, { only: { partId: piece.id }, format: 'dxf' });
    expect(pieceDxf.problems).toEqual([]);
    const pieceOutline = dxfPolylines(pieceDxf.text).find(p => p.layer === 'OUTLINE')!;
    const pieceXs = pieceOutline.points.map(([x]) => x);
    const keptDxf = studioPart2d(splitRes.document, { only: { partId: 'panel' }, format: 'dxf' });
    const keptOutline = dxfPolylines(keptDxf.text).find(p => p.layer === 'OUTLINE')!;
    const keptXs = keptOutline.points.map(([x]) => x);
    expect([Math.max(...keptXs) - Math.min(...keptXs), Math.max(...pieceXs) - Math.min(...pieceXs)].sort((a, b) => a - b)).toEqual([
      40, 60,
    ]);
  });

  it('uses valid SVG units for m and ft via svgSize mapping and scales DXF coordinates', () => {
    const doc = createPlateDocument({ name: 'Plate', width: 254, height: 127, thickness: 18 });
    const partId = doc.parts[0]!.id;

    const dxfIn = studioPart2d(doc, { only: { partId }, format: 'dxf', unit: 'in' });
    expect(dxfIn.text).toMatch(/\$INSUNITS\n70\n1\n/);
    expect(dxfIn.text).toMatch(/\$MEASUREMENT\n70\n0\n/);
    const xs = dxfPolylines(dxfIn.text)[0]!.points.map(([x]) => x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(10, 4);

    const svgM = studioPart2d(doc, { only: { partId }, format: 'svg', unit: 'm' });
    expect(svgM.text).toMatch(/width="25\.425cm" height="12\.725cm"/);
    const svgFt = studioPart2d(doc, { only: { partId }, format: 'svg', unit: 'ft' });
    expect(svgFt.text).toMatch(/width="10\.009843in" height="5\.009843in"/);
  });

  it('includes coplanar joined bodies and refuses out-of-plane joined bodies', () => {
    const top: CadPart = { ...createCadPart('Main', 18), id: 'main', drawnOn: { on: { plane: 'top' }, offset: 0 } };
    top.sketch = addRectangle(top.sketch, { x: 0, y: 0, width: 100, height: 60 });
    const coplanar: CadPart = { ...createCadPart('Wing', 18), id: 'wing', drawnOn: { on: { plane: 'top' }, offset: 0 }, addTo: 'main' };
    coplanar.sketch = addRectangle(coplanar.sketch, { x: 100, y: 10, width: 30, height: 40 });
    const coplanarDoc = { ...createCadDocument(), parts: [top, coplanar] };
    const coplanarRes = studioPart2d(coplanarDoc, { only: { partId: 'main' }, format: 'dxf' });
    expect(coplanarRes.problems).toEqual([]);
    const mergedOutline = dxfPolylines(coplanarRes.text).filter(p => p.layer === 'OUTLINE');
    expect(mergedOutline).toHaveLength(1);
    expect(Math.max(...mergedOutline[0]!.points.map(([x]) => x))).toBeCloseTo(130, 3);

    // Disjoint coplanar joined body stays a second outline in the primary flat frame.
    const disjoint: CadPart = { ...createCadPart('Island', 18), id: 'island', drawnOn: { on: { plane: 'top' }, offset: 0 }, addTo: 'main' };
    disjoint.sketch = addRectangle(disjoint.sketch, { x: 110, y: 10, width: 30, height: 40 });
    const disjointRes = studioPart2d({ ...createCadDocument(), parts: [top, disjoint] }, { only: { partId: 'main' }, format: 'dxf' });
    expect(disjointRes.problems).toEqual([]);
    const disjointOutlines = dxfPolylines(disjointRes.text).filter(p => p.layer === 'OUTLINE');
    expect(disjointOutlines).toHaveLength(2);
    expect(Math.max(...disjointOutlines.flatMap(o => o.points.map(([x]) => x)))).toBeCloseTo(140, 3);

    // Out-of-plane joined leg below and perpendicular flange on Front plane
    const leg: CadPart = {
      ...createCadPart('Leg', 100),
      id: 'leg',
      drawnOn: { on: { plane: 'top' }, offset: -100 },
      addTo: 'main',
    };
    leg.sketch = addRectangle(leg.sketch, { x: 10, y: 10, width: 20, height: 20 });
    const outOfPlaneZ = studioPart2d({ ...createCadDocument(), parts: [top, leg] }, { only: { partId: 'main' }, format: 'dxf' });
    expect(outOfPlaneZ.parts).toEqual([]);
    expect(outOfPlaneZ.problems[0]?.message).toContain('joined geometry out of the cut plane');

    const flange: CadPart = {
      ...createCadPart('Flange', 18),
      id: 'flange',
      drawnOn: { on: { plane: 'front' }, offset: 0 },
      addTo: 'main',
    };
    flange.sketch = addRectangle(flange.sketch, { x: 0, y: 0, width: 40, height: 40 });
    const outOfPlaneNormal = studioPart2d({ ...createCadDocument(), parts: [top, flange] }, { only: { partId: 'main' }, format: 'svg' });
    expect(outOfPlaneNormal.parts).toEqual([]);
    expect(outOfPlaneNormal.problems[0]?.message).toContain('joined geometry out of the cut plane');
  });

  it('refuses slanted, drafted, and revolved parts cleanly', async () => {
    await loadSolidKernel();
    const revolved: CadPart = { ...createCadPart('Tube', 18), id: 'tube', drawnOn: { on: { plane: 'front' }, offset: 0 } };
    revolved.sketch = addRectangle(addLine(revolved.sketch, { x1: 0, y1: 0, x2: 0, y2: 80 }), { x: 20, y: 10, width: 20, height: 60 });
    const axis = revolved.sketch.entities.find(e => e.type === 'line')!.id;
    const region = sketchRegions(revolved.sketch).find(r => r.points.length >= 4)!;
    const revDoc: CadDocument = {
      ...createCadDocument(),
      parts: [{ ...revolved, regions: [region.id], revolve: { type: 'full', degrees: 360, axis } }],
    };
    const revRes = studioPart2d(revDoc, { only: { partId: 'tube' }, format: 'dxf' });
    expect(revRes.parts).toEqual([]);
    expect(revRes.text).toBe('');
    expect(revRes.problems[0]?.message).toContain('Slanted or revolved parts');

    const base: CadPart = { ...createCadPart('Base', 18), id: 'base', drawnOn: { on: { plane: 'top' }, offset: 0 } };
    base.sketch = addRectangle(base.sketch, { x: 0, y: 0, width: 100, height: 60 });
    const drafted: CadPart = {
      ...base,
      drafts: [
        {
          id: 'd1',
          neutral: { on: { plane: 'top' } },
          faces: [evaluateCadPart(base).part!.outline[0] ? base.sketch.entities.find(e => e.type === 'line')!.id : ''],
          degrees: 5,
        },
      ],
    };
    const draftRes = studioPart2d({ ...createCadDocument(), parts: [drafted] }, { only: { partId: 'base' }, format: 'svg' });
    expect(draftRes.parts).toEqual([]);
    expect(draftRes.problems[0]?.message).toContain('Slanted or revolved parts');
  });
});
