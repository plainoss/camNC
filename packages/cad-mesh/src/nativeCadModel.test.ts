import { addRectangle, createCadDocument, createCadPart } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { nativeCadProjectModel } from './nativeCadModel';

function singlePlateDoc(studioName: string, partName: string, w: number, h: number, thickness: number) {
  const part = createCadPart(partName, thickness);
  part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: w, height: h, dimensioned: true, positioned: true });
  part.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  return { ...createCadDocument(studioName), parts: [part] };
}

describe('nativeCadProjectModel', () => {
  it('combines independent Part Studios into one ModelImport with studioId and studioName metadata', async () => {
    const docA = singlePlateDoc('Star Studio', 'Part 1', 50, 50, 3);
    const docB = singlePlateDoc('Snowflake Studio', 'Part 1', 60, 60, 3);
    const { model, entries } = await nativeCadProjectModel([docA, docB]);

    expect(model.parts).toHaveLength(2);
    expect(model.meshes).toHaveLength(2);
    expect(entries.size).toBe(2);
    expect(model.parts[0]).toMatchObject({ studioId: docA.id, studioName: 'Star Studio', name: 'Part 1', thickness: 3 });
    expect(model.parts[1]).toMatchObject({ studioId: docB.id, studioName: 'Snowflake Studio', name: 'Part 1', thickness: 3 });
    expect(model.parts[0]!.id).not.toBe(model.parts[1]!.id);
  });
});
