import {
  addCircle,
  addFaceSketch,
  addRectangle,
  cadSketchRegions,
  createCadPart,
  createPlateDocument,
  pointInPolygon,
  polygonArea,
  setCutDepth,
  type CadDocument,
} from '@wbcnc/cad';
import { nativeCadModel, type NativeCadEntry } from './nativeCadModel';
import type { ModelImport } from './camTypes';

function regionAt(document: CadDocument, partIndex: number, sketchId: string, x: number, y: number) {
  return cadSketchRegions(document.parts[partIndex]!, sketchId)
    .filter(region => pointInPolygon({ x, y }, region.points) && !region.holes.some(hole => pointInPolygon({ x, y }, hole)))
    .sort((a, b) => Math.abs(polygonArea(a.points)) - Math.abs(polygonArea(b.points)))[0]!;
}

/**
 * Compact 2-part, 2-sided CAD document (12 mm thick):
 * Part 1 has a through hole, a top pocket, and an underside pocket (needs flip / Side B);
 * Part 2 has a through hole and a top pocket.
 */
export function twoSidedTestDocument(): CadDocument {
  let doc = createPlateDocument({ width: 200, height: 120, thickness: 12 });
  const part1Id = doc.parts[0]!.id;
  doc.parts[0]!.sketch = addCircle(doc.parts[0]!.sketch, { x: 35, y: 60, radius: 8 });
  doc.parts[0]!.sketch = addRectangle(doc.parts[0]!.sketch, { x: 70, y: 35, width: 45, height: 50 });
  doc = setCutDepth(doc, part1Id, doc.parts[0]!.sketch.id, regionAt(doc, 0, doc.parts[0]!.sketch.id, 92, 60).id, 3);

  const under = addFaceSketch(doc, part1Id, 'underside');
  const face = under.document.parts[0]!.features!.find(f => f.type === 'sketch')!;
  if (face.type !== 'sketch') throw new Error('Expected underside sketch');
  face.sketch = addRectangle(face.sketch, { x: -175, y: 35, width: 45, height: 50 });
  doc = setCutDepth(under.document, part1Id, under.sketchId, regionAt(under.document, 0, under.sketchId, -152, 60).id, 4);

  const part2 = createCadPart('Part 2', 12);
  part2.sketch = addRectangle(part2.sketch, { x: 0, y: 0, width: 160, height: 100 });
  part2.sketch = addCircle(part2.sketch, { x: 40, y: 50, radius: 8 });
  part2.sketch = addRectangle(part2.sketch, { x: 85, y: 30, width: 45, height: 40 });
  doc = { ...doc, parts: [...doc.parts, part2] };
  doc = setCutDepth(doc, part2.id, part2.sketch.id, regionAt(doc, 1, part2.sketch.id, 107, 50).id, 3);
  return doc;
}

let cachedTwoSided: Promise<{ model: ModelImport; entries: Map<string, NativeCadEntry> }> | undefined;

/** Compact 2-part, 2-sided board built through `nativeCadModel` (~200-400 ms per planBoard vs ~15 s for besteckkasten.step). */
export function twoSidedTestBoard(): Promise<{ model: ModelImport; entries: Map<string, NativeCadEntry> }> {
  cachedTwoSided ??= nativeCadModel(twoSidedTestDocument());
  return cachedTwoSided;
}
