import {
  addLine,
  addPartCopy,
  addRectangle,
  cadEdgeAt,
  cadSideFaces,
  createCadDocument,
  createCadPart,
  createPlateDocument,
  evaluateCadPart,
  sketchRegions,
  solveCadDocument,
  type CadDocument,
  type CadPart,
} from '@wbcnc/cad';
import { loadSolidKernel, loadStl } from '@wbcnc/cam';
import { describe, expect, it } from 'vitest';
import { assemblyModel } from '../assemblyModel';
import { studioStl } from './studioStl';

function volume(positions: ArrayLike<number>, indices: ArrayLike<number>) {
  let sum = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t]!, indices[t + 1]!, indices[t + 2]!].map(i => [
      positions[3 * i]!,
      positions[3 * i + 1]!,
      positions[3 * i + 2]!,
    ]) as [number[], number[], number[]];
    sum += a[0]! * (b[1]! * c[2]! - b[2]! * c[1]!) - a[1]! * (b[0]! * c[2]! - b[2]! * c[0]!) + a[2]! * (b[0]! * c[1]! - b[1]! * c[0]!);
  }
  return Math.abs(sum / 6);
}

function meshVolume(positions: ArrayLike<number>) {
  let sum = 0;
  const nTri = positions.length / 9;
  for (let t = 0; t < nTri; t++) {
    const base = t * 9;
    const ax = positions[base]!,
      ay = positions[base + 1]!,
      az = positions[base + 2]!;
    const bx = positions[base + 3]!,
      by = positions[base + 4]!,
      bz = positions[base + 5]!;
    const cx = positions[base + 6]!,
      cy = positions[base + 7]!,
      cz = positions[base + 8]!;
    sum += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
  }
  return Math.abs(sum / 6);
}

describe('studio Binary STL export', () => {
  it('writes standard little-endian binary STL with finite normals and safe header', () => {
    const document = createPlateDocument({ name: 'Plate', width: 120, height: 80, thickness: 18 });
    const model = assemblyModel(document);
    const result = studioStl(document, { headerName: 'solid dangerous-name ' + 'x'.repeat(120) });
    expect(result.problems).toEqual([]);
    expect(result.parts).toEqual(['Plate']);
    expect(result.triangleCount).toBeGreaterThan(0);
    expect(result.bytes.byteLength).toBe(84 + 50 * result.triangleCount);

    const header = new TextDecoder().decode(result.bytes.subarray(0, 80));
    expect(header.startsWith('solid ')).toBe(false);
    expect(header.startsWith('camNC Binary STL')).toBe(true);

    const view = new DataView(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength);
    expect(view.getUint32(80, true)).toBe(result.triangleCount);

    for (let t = 0; t < result.triangleCount; t++) {
      const off = 84 + t * 50;
      const nx = view.getFloat32(off, true);
      const ny = view.getFloat32(off + 4, true);
      const nz = view.getFloat32(off + 8, true);
      expect(Number.isFinite(nx)).toBe(true);
      expect(Number.isFinite(ny)).toBe(true);
      expect(Number.isFinite(nz)).toBe(true);
      expect(Math.hypot(nx, ny, nz)).toBeCloseTo(1, 5);
    }

    const expectedVol = model.meshes.reduce((sum, mesh) => sum + volume(mesh.positions, mesh.indices), 0);
    const bodies = loadStl(result.bytes);
    const stlVol = bodies.reduce((sum, body) => sum + volume(body.mesh.positions, body.mesh.indices), 0);
    expect(stlVol / expectedVol).toBeCloseTo(1, 4);
  });

  it('scales coordinates when exporting in inches vs mm', () => {
    const document = createPlateDocument({ name: 'Plate', width: 120, height: 80, thickness: 18 });
    const mmRes = studioStl(document, { unit: 'mm' });
    const inRes = studioStl(document, { unit: 'in' });
    const mmBodies = loadStl(mmRes.bytes);
    const inBodies = loadStl(inRes.bytes);
    const mmVol = mmBodies.reduce((sum, body) => sum + volume(body.mesh.positions, body.mesh.indices), 0);
    const inVol = inBodies.reduce((sum, body) => sum + volume(body.mesh.positions, body.mesh.indices), 0);
    expect((inVol * 25.4 ** 3) / mmVol).toBeCloseTo(1, 4);
  });

  it('exports slanted, drafted, boolean, and revolved parts cleanly', async () => {
    await loadSolidKernel();
    // Slanted & drafted leg subtracted from seat
    const seat: CadPart = { ...createCadPart('Seat', 22), id: 'seat', drawnOn: { on: { plane: 'top' }, offset: 0 } };
    seat.sketch = addRectangle(seat.sketch, { x: -211, y: -200, width: 422, height: 400 });
    const leg: CadPart = { ...createCadPart('Leg', 488), id: 'leg', drawnOn: { on: { plane: 'top' }, offset: 0 } };
    leg.sketch = addRectangle(leg.sketch, { x: -200, y: -22, width: 44, height: 44 });
    const plain = { ...createCadDocument(), parts: [seat, leg] };
    const at = cadEdgeAt(plain, 'seat', [-211, -200, 22], [-211, 200, 22])!;
    const sides = cadSideFaces(leg, evaluateCadPart(leg).part!).filter(face => face.normal[0] > 0.9 || face.normal[1] < -0.9);
    const drafted: CadPart = {
      ...leg,
      direction: { along: { plane: 'top' }, connector: 'mc' },
      drafts: [{ id: 'd1', neutral: { connector: 'mc' }, faces: sides.map(face => face.edge!), degrees: 3 }],
    };
    const draftedDoc: CadDocument = {
      ...plain,
      parts: [seat, drafted],
      mateConnectors: [
        {
          id: 'mc',
          name: 'Mate connector 1',
          at: { partId: 'seat', ...at },
          realign: { plane: 'top' },
          move: { rotate: { axis: 'y', degrees: -9 } },
        },
      ],
      partCuts: [{ id: 'b1', tools: ['leg'], targets: ['seat'], clearance: 0, operation: 'subtract' }],
    };
    const draftedModel = assemblyModel(draftedDoc);
    const draftedStl = studioStl(draftedDoc);
    expect(draftedStl.problems).toEqual([]);
    expect(draftedStl.parts).toEqual(['Seat', 'Leg']);
    const expectedDrafted = draftedModel.meshes.reduce((sum, mesh) => sum + volume(mesh.positions, mesh.indices), 0);
    const parsedDrafted = loadStl(draftedStl.bytes).reduce((sum, body) => sum + volume(body.mesh.positions, body.mesh.indices), 0);
    expect(parsedDrafted / expectedDrafted).toBeCloseTo(1, 4);

    // Revolved tube
    const tubePart: CadPart = { ...createCadPart('Tube', 18), id: 'tube', drawnOn: { on: { plane: 'front' }, offset: 0 } };
    tubePart.sketch = addRectangle(addLine(tubePart.sketch, { x1: 0, y1: 0, x2: 0, y2: 80 }), { x: 20, y: 10, width: 20, height: 60 });
    const axis = tubePart.sketch.entities.find(entity => entity.type === 'line')!.id;
    const region = sketchRegions(tubePart.sketch).find(candidate => candidate.points.length >= 4)!;
    const revolvedDoc: CadDocument = {
      ...createCadDocument(),
      parts: [{ ...tubePart, regions: [region.id], revolve: { type: 'full', degrees: 360, axis } }],
    };
    const revolvedModel = assemblyModel(revolvedDoc);
    const revolvedStl = studioStl(revolvedDoc);
    expect(revolvedStl.problems).toEqual([]);
    expect(revolvedStl.parts).toEqual(['Tube']);
    const expectedRev = volume(revolvedModel.meshes[0]!.positions, revolvedModel.meshes[0]!.indices);
    const parsedRev = loadStl(revolvedStl.bytes).reduce((sum, body) => sum + volume(body.mesh.positions, body.mesh.indices), 0);
    expect(parsedRev / expectedRev).toBeCloseTo(1, 4);
  });

  it('filters by only and hidden, groups joined bodies, and reports problems like studioStep', async () => {
    const base = createPlateDocument({ name: 'Base', width: 100, height: 60, thickness: 18 });
    const basePart = base.parts[0]!;
    const joined: CadPart = { ...createCadPart('Tab', 18), id: 'tab', addTo: basePart.id };
    joined.sketch = addRectangle(joined.sketch, { x: 100, y: 0, width: 20, height: 20 });
    const withCopy = addPartCopy({ ...base, parts: [basePart, joined] }, basePart.id, {
      offset: { position: [200, 0, 0], rotation: [0, 0, 0, 1] },
    }).document;
    const shelf = {
      ...createCadPart('Shelf', 12),
      id: 'shelf',
      placement: { position: [0, 150, 0] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number] },
    };
    shelf.sketch = addRectangle(shelf.sketch, { x: 0, y: 0, width: 80, height: 40 });
    const broken = {
      ...createCadPart('Broken', 12),
      id: 'broken',
      sketch: { id: 'broken-sketch', entities: [{ id: 'p', type: 'point' as const, x: 1, y: 1 }], constraints: [] },
    };
    const document = (await solveCadDocument({ ...withCopy, parts: [...withCopy.parts, shelf, broken] })).document;

    const all = studioStl(document);
    expect(all.parts).toEqual(['Plate', 'Plate 2', 'Shelf']);
    expect(all.problems.map(p => p.name)).toEqual(['Broken']);

    const onlyCopy = studioStl(document, {
      only: { partId: basePart.id, copyId: basePart.copies?.[0]?.id ?? withCopy.parts[0]!.copies![0]!.id },
    });
    expect(onlyCopy.parts).toEqual(['Plate 2']);
    expect(onlyCopy.problems).toEqual([]);

    const hiddenBroken = studioStl(document, { hidden: new Set(['broken', 'shelf']) });
    expect(hiddenBroken.parts).toEqual(['Plate', 'Plate 2']);
    expect(hiddenBroken.problems).toEqual([]);
  });

  it('returns an empty 84-byte STL when nothing can be built', () => {
    const emptyDoc = { ...createCadDocument('Empty'), parts: [createCadPart()] };
    const result = studioStl(emptyDoc);
    expect(result.triangleCount).toBe(0);
    expect(result.bytes.byteLength).toBe(84);
    expect(result.parts).toEqual([]);
    expect(result.problems).toEqual([]);
    expect(meshVolume(new Float32Array(0))).toBe(0);
  });
});
