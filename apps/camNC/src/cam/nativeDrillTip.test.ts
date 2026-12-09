import { addPoint, addRectangle, createCadDocument, createCadPart, resolveExtrudeSteps, type CadDocument, type CadPart } from '@wbcnc/cad';
import { loadStep } from '@wbcnc/cam';
import occtWasmUrl from 'occt-import-js/dist/occt-import-js.wasm?url';
import { expect, it } from 'vitest';
import { studioStep } from '../cad/export/studioStep';
import { nativeCadModel } from './nativeCadModel';

/** A 100 × 40 × 10 block with a ⌀10 hole drilled 5 deep from its top at (50, 20), its drill point `tipAngle`. */
function drilled(depth: number | 'through', tipAngle?: number): CadDocument {
  const block: CadPart = { ...createCadPart('Part 1', 10), id: 'block' };
  block.sketch = addRectangle(block.sketch, { x: 0, y: 0, width: 100, height: 40 });
  const hole: CadPart = {
    ...createCadPart('Part 2', 10),
    id: 'hole',
    drawnOn: { on: { partId: 'block', face: 'top' }, offset: 0 },
    hole: { diameter: 10, drillSize: 10, ...(tipAngle && { tipAngle }) },
    remove: { depth },
  };
  hole.sketch = addPoint(hole.sketch, { x: 50, y: 20 });
  return resolveExtrudeSteps({ ...createCadDocument(), parts: [block, hole] });
}

function volume(positions: ArrayLike<number>, indices: ArrayLike<number>) {
  let sum = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [0, 1, 2].map(k => [0, 1, 2].map(axis => positions[indices[t + k]! * 3 + axis]!)) as [number[], number[], number[]];
    sum += a[0]! * (b[1]! * c[2]! - b[2]! * c[1]!) - a[1]! * (b[0]! * c[2]! - b[2]! * c[0]!) + a[2]! * (b[0]! * c[1]! - b[1]! * c[0]!);
  }
  return Math.abs(sum / 6);
}

// The hole's cylinder and the 118° drill point below it, as the reference measures a drilled hole.
const cylinder = Math.PI * 25 * 5,
  point = (Math.PI * 25 * (5 / Math.tan((59 * Math.PI) / 180))) / 3;

it('ends a blind drilled hole in the drill’s 118° point, in the view and in STEP', async () => {
  const document = drilled(5);
  const { model, entries } = await nativeCadModel(document);
  const mesh = model.meshes.find(candidate => candidate.partId === 'block')!;
  // The tessellated circle is a little short of the true one; the point is what's compared.
  expect(volume(mesh.positions, mesh.indices) / (40000 - cylinder - point)).toBeCloseTo(1, 3);
  // CAM drills to the hole's floor, 5 deep: the point is the drill's own.
  const cuts = [...entries.values()].find(entry => entry.part.name === 'Part 1')!.features.pockets;
  expect(cuts.map(pocket => +(10 - pocket.floorZ).toFixed(3))).toEqual([5]);
  const result = studioStep(document);
  expect(result.problems).toEqual([]);
  expect(result.text).toContain('CONICAL_SURFACE');
  const { bodies } = await loadStep(new TextEncoder().encode(result.text), { locateFile: () => occtWasmUrl });
  expect(bodies).toHaveLength(1);
  expect(volume(bodies[0]!.mesh.positions, bodies[0]!.mesh.indices) / (40000 - cylinder - point)).toBeCloseTo(1, 3);
});

it('gives a hole through the part no point, and follows a hole’s own tip angle', async () => {
  const through = (await nativeCadModel(drilled('through'))).model.meshes.find(mesh => mesh.partId === 'block')!;
  expect(volume(through.positions, through.indices) / (40000 - Math.PI * 25 * 10)).toBeCloseTo(1, 3);
  const flat = (await nativeCadModel(drilled(5, 179.999))).model.meshes.find(mesh => mesh.partId === 'block')!;
  expect(volume(flat.positions, flat.indices) / (40000 - cylinder)).toBeCloseTo(1, 3);
});
