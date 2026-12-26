import { expect, it } from 'vitest';
import {
  CAD_CHORD_TOLERANCE,
  addCircle,
  addFaceSketch,
  addLine,
  addRectangle,
  cadPartsToCut,
  cadSketchRegions,
  consumedTools,
  createCadDocument,
  createCadPart,
  mergedWithAll,
  parseCadDocument,
  polygonArea,
  setCutDepth,
  sketchRegions,
  solveCadDocument,
  type CadDocument,
  type CadPart,
  type EvaluatedCadPart,
} from './index';

const board = (name: string, width: number, height: number, thickness: number, offset = 0): CadPart => {
  const part = { ...createCadPart(name, thickness), id: name, drawnOn: { on: { plane: 'top' as const }, offset } };
  part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width, height });
  return part;
};
const boxBoard = (name: string, x: number, y: number, width: number, height: number, thickness: number, offset = 0): CadPart => {
  const part = { ...createCadPart(name, thickness), id: name, drawnOn: { on: { plane: 'top' as const }, offset } };
  part.sketch = addRectangle(part.sketch, { x, y, width, height });
  return part;
};
const cutArea = (cut: NonNullable<EvaluatedCadPart['cuts']>[number]) =>
  Math.abs(polygonArea(cut.outline)) - cut.islands.reduce((sum, island) => sum + Math.abs(polygonArea(island)), 0);
const volume = (part: EvaluatedCadPart) =>
  (Math.abs(polygonArea(part.outline)) - part.holes.reduce((sum, hole) => sum + Math.abs(polygonArea(hole)), 0)) * part.thickness -
  (part.cuts ?? []).reduce((sum, cut) => sum + cutArea(cut) * (cut.to - cut.from), 0);
const union = (parts: CadPart[], keep = false): CadDocument => ({
  ...createCadDocument(),
  parts,
  partCuts: [
    {
      id: 'b1',
      operation: 'union',
      targets: [parts[0]!.id],
      tools: parts.slice(1).map(p => p.id),
      clearance: 0,
      ...(!keep && { consumeTools: true as const }),
    },
  ],
});

it('joins two boards drawn on one plane into the first, as high as the higher and stepped down where only the lower was', async () => {
  const document = union([board('Part 1', 100, 40, 10), board('Part 2', 40, 80, 30)]);
  const solved = await solveCadDocument(document);
  const parts = cadPartsToCut(solved.document, solved.parts);
  expect(parts.map(entry => entry.part.name)).toEqual(['Part 1']);
  const [joined] = parts;
  expect(joined!.part.thickness).toBe(30);
  expect(volume(joined!.part)).toBeCloseTo(120_000, 3);
  expect(consumedTools(document)).toEqual(new Set(['Part 2']));
  // Saved and loaded, it's still a Boolean step.
  expect(parseCadDocument(JSON.parse(JSON.stringify(document))).partCuts![0]!.operation).toBe('union');
});

it('keeps the tools as parts when asked, and refuses boards on planes apart, with a gap between them', async () => {
  const kept = await solveCadDocument(union([board('Part 1', 100, 40, 10), board('Part 2', 40, 80, 30)], true));
  expect(cadPartsToCut(kept.document, kept.parts).map(entry => [entry.part.name, entry.part.thickness])).toEqual([
    ['Part 1', 30],
    ['Part 2', 30],
  ]);
  const apart = await solveCadDocument(union([board('Part 1', 100, 40, 10), board('Part 2', 40, 80, 30, 15)]));
  expect(apart.diagnostics.some(d => d.code === 'boolean-unresolved')).toBe(true);
});

it('changes nothing and uses up no tools when it can’t join them: copies, cuts from other steps, or apart', async () => {
  const refused = async (document: CadDocument) => {
    const solved = await solveCadDocument(document);
    expect(solved.diagnostics.some(d => d.code === 'boolean-unresolved')).toBe(true);
    expect(consumedTools(document)).toEqual(new Set());
    return cadPartsToCut(solved.document, solved.parts).map(entry => [entry.part.name, entry.part.thickness]);
  };
  const copied = union([
    board('Part 1', 100, 40, 10),
    { ...board('Part 2', 40, 80, 30), copies: [{ id: 'c1', placement: { position: [200, 0, 0], rotation: [0, 0, 0, 1] } }] },
  ]);
  expect((await refused(copied)).map(([name]) => name)).toContain('Part 2');
  const cut = union([board('Part 1', 100, 40, 10), board('Part 2', 40, 80, 30), board('Peg', 10, 10, 30)]);
  cut.partCuts = [
    { id: 'c0', operation: 'subtract', tools: ['Peg'], targets: ['Part 2'], clearance: 0 },
    { ...cut.partCuts![0]!, tools: ['Part 2'] },
  ];
  expect(await refused(cut)).toContainEqual(['Part 1', 10]);
  const apart = union([
    board('Part 1', 100, 40, 10),
    { ...board('Part 2', 40, 80, 30), drawnOn: { on: { plane: 'top' as const }, offset: 15 } },
  ]);
  expect(await refused(apart)).toEqual([
    ['Part 1', 10],
    ['Part 2', 30],
  ]);
});

it('intersects two boards drawn on one plane into what they share, as high as the lower', async () => {
  const document = union([board('Part 1', 100, 40, 10), board('Part 2', 40, 80, 30)]);
  document.partCuts = [{ ...document.partCuts![0]!, operation: 'intersect' }];
  const solved = await solveCadDocument(document);
  const parts = cadPartsToCut(solved.document, solved.parts);
  expect(parts.map(entry => [entry.part.name, entry.part.thickness, volume(entry.part)])).toEqual([['Part 1', 10, 16_000]]);
});

it('merges an Add with Merge with all into every board it runs into, and stays its own part when it runs into none', async () => {
  const left = board('Part 1', 30, 30, 10);
  const right = { ...board('Part 2', 30, 30, 10), placement: undefined };
  right.sketch = addRectangle(createCadPart('x').sketch, { x: 70, y: 0, width: 30, height: 30 });
  const bar = { ...board('Bar', 100, 10, 5), mergeAll: true as const };
  const document: CadDocument = { ...createCadDocument(), parts: [left, right, bar] };
  const solved = await solveCadDocument(document);
  const parts = cadPartsToCut(solved.document, solved.parts);
  expect(parts.map(entry => [entry.part.name, entry.part.thickness, volume(entry.part)])).toEqual([['Part 1', 10, 20_000]]);
  expect(consumedTools(document)).toEqual(new Set(['Part 2', 'Bar']));
  const apart = { ...document, parts: [left, { ...bar, drawnOn: { on: { plane: 'top' as const }, offset: 20 } }] };
  expect(consumedTools(apart)).toEqual(new Set());
});

it('leaves chained merges, and merges into a part another step uses, apart rather than losing material', async () => {
  const left = board('Part 1', 30, 30, 10);
  const right = board('Part 2', 30, 30, 10);
  right.sketch = addRectangle(createCadPart('x').sketch, { x: 70, y: 0, width: 30, height: 30 });
  const bar = { ...board('Bar', 100, 10, 5), mergeAll: true as const };
  const stub = { ...board('Stub', 10, 30, 5), mergeAll: true as const };
  const chained: CadDocument = { ...createCadDocument(), parts: [left, right, bar, stub] };
  expect(consumedTools(chained)).toEqual(new Set());
  const solved = await solveCadDocument(chained);
  expect(solved.diagnostics.some(d => d.code === 'merge-all-unresolved')).toBe(true);
  expect(
    cadPartsToCut(solved.document, solved.parts)
      .map(entry => entry.part.name)
      .sort()
  ).toEqual(['Bar', 'Part 1', 'Part 2', 'Stub']);
  const ordered: CadDocument = { ...createCadDocument(), operationOrder: [], parts: [left, right, bar] };
  expect(consumedTools(ordered)).toEqual(new Set());
});

it('joins four boards apart with a disc sunk into their tops by Merge with all, as one part', async () => {
  const at = (name: string, draw: (sketch: CadPart['sketch']) => CadPart['sketch']) => {
    const part = { ...createCadPart(name, 18), id: name, drawnOn: { on: { plane: 'top' as const }, offset: 0 } };
    return { ...part, sketch: draw(part.sketch) };
  };
  const parts = [
    at('A', sketch => addRectangle(sketch, { x: -47, y: -27, width: 14, height: 18 })),
    at('B', sketch => addCircle(sketch, { x: -37, y: 32, radius: 9.9 })),
    at('C', sketch => addCircle(sketch, { x: 18, y: 32, radius: 8.54 })),
    at('D', sketch => addCircle(sketch, { x: 18, y: -27, radius: 27.59 })),
  ];
  const disc = {
    ...at('Disc', sketch => addCircle(sketch, { x: 0, y: 0, radius: 41.68 })),
    thickness: 1.2,
    drawnOn: { on: { plane: 'top' as const }, offset: 18, inward: true as const },
    mergeAll: true as const,
  };
  const document = await solveCadDocument({ ...createCadDocument(), parts: [...parts, disc] });
  const made = cadPartsToCut(document.document, document.parts);
  expect(made.map(({ part }) => part.name)).toEqual(['A']);
  const [joined] = made;
  expect(joined!.part.thickness).toBeCloseTo(18, 6);
  // The four prisms, and the disc's 1.2 around and between them, its top level with theirs: about 61 600 mm³.
  expect(Math.abs(volume(joined!.part) / 61_617 - 1)).toBeLessThan(0.005);
  // Pocketed from below where only the disc is, 16.8 up.
  expect(joined!.part.cuts!.some(cut => Math.abs(cut.to - cut.from - 16.8) < 1e-6)).toBe(true);
});

it('joins only bodies that meet, by an area or a shared face, and refuses a part that would start above the first', async () => {
  const unresolved = async (document: CadDocument) =>
    (await solveCadDocument(document)).diagnostics.some(d => d.code === 'boolean-unresolved');
  // On a plane 15 up and off to the side, the second board meets the first nowhere.
  const floating = {
    ...board('Part 2', 40, 40, 30, 15),
    sketch: addRectangle(createCadPart().sketch, { x: 200, y: 0, width: 40, height: 40 }),
  };
  expect(await unresolved(union([board('Part 1', 100, 40, 10), floating]))).toBe(true);
  // Side by side on one plane, they share a face and join.
  const beside = { ...board('Part 2', 40, 40, 10), sketch: addRectangle(createCadPart().sketch, { x: 100, y: 0, width: 40, height: 40 }) };
  expect(await unresolved(union([board('Part 1', 100, 40, 10), beside]))).toBe(false);
  // On top but only along an edge of the first, it shares no face.
  const edge = {
    ...board('Part 2', 40, 40, 10, 10),
    sketch: addRectangle(createCadPart().sketch, { x: 100, y: 0, width: 40, height: 40 }),
  };
  expect(await unresolved(union([board('Part 1', 100, 40, 10), edge]))).toBe(true);
  // An Add standing off its part's top face stays a body of its own.
  const host = board('Base', 100, 40, 10);
  const off = {
    ...board('Boss', 20, 20, 5, 10),
    addTo: 'Base',
    sketch: addRectangle(createCadPart().sketch, { x: 150, y: 0, width: 20, height: 20 }),
  };
  expect(mergedWithAll({ ...createCadDocument(), parts: [host, off] }, off)).toBeNull();
  // A disc intersected into the top of a board keeps only 1.2 mm up there, which can't stand on the board's plane.
  const sunk = {
    ...board('Disc', 20, 20, 1.2, 10),
    drawnOn: { on: { plane: 'top' as const }, offset: 10, inward: true as const },
  };
  const intersect: CadDocument = { ...union([board('Part 1', 100, 40, 10), sunk]) };
  intersect.partCuts = [{ ...intersect.partCuts![0]!, operation: 'intersect' }];
  expect(await unresolved(intersect)).toBe(true);
});

it('joins and intersects boards with through-holes and hollow thinWall rings', async () => {
  const host = board('Host', 100, 60, 10);
  host.sketch = addRectangle(host.sketch, { x: 10, y: 20, width: 20, height: 20 });
  host.sketch = addRectangle(host.sketch, { x: 70, y: 20, width: 20, height: 20 });
  // Tool covers the right hole (filling it to 6 mm, stepped down from 10 mm) while leaving the left hole open.
  const filler = boxBoard('Filler', 60, 0, 40, 60, 6);
  const solvedUnion = await solveCadDocument(union([host, filler]));
  const [joined] = cadPartsToCut(solvedUnion.document, solvedUnion.parts);
  expect(joined!.part.thickness).toBe(10);
  expect(joined!.part.holes).toHaveLength(1);
  // 100*60*10 - 20*20*10 - 20*20*(10-6) = 60000 - 4000 - 1600 = 54400
  expect(volume(joined!.part)).toBeCloseTo(54_400, 3);
  expect(joined!.part.cuts?.some(cut => Math.abs(cut.to - cut.from - 4) < 1e-6)).toBe(true);

  // Intersecting keeps the host's unoccluded hole in the overlap.
  const clip = boxBoard('Clip', 0, 0, 50, 60, 12);
  const intersectDoc = union([host, clip]);
  intersectDoc.partCuts = [{ ...intersectDoc.partCuts![0]!, operation: 'intersect' }];
  const solvedIntersect = await solveCadDocument(intersectDoc);
  const [shared] = cadPartsToCut(solvedIntersect.document, solvedIntersect.parts);
  expect(shared!.part.thickness).toBe(10);
  expect(shared!.part.holes).toHaveLength(1);
  expect(volume(shared!.part)).toBeCloseTo((50 * 60 - 20 * 20) * 10, 3);

  // Hollow thinWall ring joined with a solid crossbar across it.
  const ringPart = board('Ring', 60, 60, 10);
  const ringRegion = sketchRegions(ringPart.sketch, CAD_CHORD_TOLERANCE)[0]!;
  const ring: CadPart = { ...ringPart, regions: [ringRegion.id], thinWall: { thickness1: 5, thickness2: 5 } };
  const bar = boxBoard('Bar', -10, 25, 80, 10, 10);
  const solvedRing = await solveCadDocument(union([ring, bar]));
  expect(solvedRing.diagnostics.filter(d => d.severity === 'error' || d.code === 'boolean-unresolved')).toEqual([]);
  const [ringJoined] = cadPartsToCut(solvedRing.document, solvedRing.parts);
  expect(ringJoined!.part.holes).toHaveLength(2);
  // Ring outer 70x70 (-5..65) minus inner 50x50 (5..55) = 2400; bar adds two 5x10 ends outside + two 50x10 spans inside = 2400 + 600 = 3000 mm² -> 30_000 mm³
  expect(volume(ringJoined!.part)).toBeCloseTo(30_000, 2);
});

it('preserves and fills blind and through pockets with islands on top and underside faces, while refusing gaps and tapered cuts', async () => {
  const withCut = (
    base: CadPart,
    on: 'top' | 'underside',
    rect: { x: number; y: number; width: number; height: number },
    depth: number | 'through',
    island?: { x: number; y: number; width: number; height: number }
  ) => {
    let doc: CadDocument = { ...createCadDocument(), parts: [base] };
    const added = addFaceSketch(doc, base.id, on);
    doc = added.document;
    doc = {
      ...doc,
      parts: doc.parts.map(p =>
        p.id !== base.id
          ? p
          : {
              ...p,
              features: p.features?.map(f => {
                if (f.type !== 'sketch' || f.sketch.id !== added.sketchId) return f;
                let sketch = addRectangle(f.sketch, rect);
                if (island) sketch = addRectangle(sketch, island);
                return { ...f, sketch };
              }),
            }
      ),
    };
    const partAfterSketch = doc.parts[0]!;
    const regions = cadSketchRegions(partAfterSketch, added.sketchId);
    const outerRegion = regions.find(
      r => !r.curveIds.includes(`${base.id}:outline`) && (island ? r.holes.length > 0 : r.holes.length === 0)
    )!;
    doc = setCutDepth(doc, base.id, added.sketchId, outerRegion.id, depth);
    return doc.parts[0]!;
  };

  // Top pocket with an island (10..50 x 10..50, depth 4, island 20..40 x 20..40) + underside pocket (60..90 x 10..50, depth 3).
  let host = boxBoard('Host', 0, 0, 100, 60, 10);
  host = withCut(host, 'top', { x: 10, y: 10, width: 40, height: 40 }, 4, { x: 20, y: 20, width: 20, height: 20 });
  host = withCut(host, 'underside', { x: -90, y: 10, width: 30, height: 40 }, 3);
  // Tool covers the right half of the underside pocket (80..120) solidly and leaves the rest intact.
  const tool = boxBoard('Tool', 80, 0, 40, 60, 10);
  const solved = await solveCadDocument(union([host, tool]));
  expect(solved.diagnostics.filter(d => d.severity === 'error' || d.code === 'boolean-unresolved')).toEqual([]);
  const [joined] = cadPartsToCut(solved.document, solved.parts);
  expect(joined!.part.thickness).toBe(10);
  const topCut = joined!.part.cuts?.find(c => c.side === 'top');
  const underCut = joined!.part.cuts?.find(c => c.side === 'underside');
  expect(topCut).toBeDefined();
  expect(topCut!.to - topCut!.from).toBeCloseTo(4, 6);
  expect(topCut!.islands).toHaveLength(1);
  expect(underCut).toBeDefined();
  expect(underCut!.to - underCut!.from).toBeCloseTo(3, 6);
  // Total solid: 120*60*10 - ((40*40 - 20*20)*4) - (20*40*3) = 72000 - 4800 - 2400 = 64800
  expect(volume(joined!.part)).toBeCloseTo(64_800, 3);

  // Intersecting keeps the top pocket with its island.
  const clip = boxBoard('Clip', 0, 0, 55, 60, 12);
  const intersectDoc = union([host, clip]);
  intersectDoc.partCuts = [{ ...intersectDoc.partCuts![0]!, operation: 'intersect' }];
  const solvedIntersect = await solveCadDocument(intersectDoc);
  const [shared] = cadPartsToCut(solvedIntersect.document, solvedIntersect.parts);
  expect(shared!.part.thickness).toBe(10);
  expect(volume(shared!.part)).toBeCloseTo(55 * 60 * 10 - (40 * 40 - 20 * 20) * 4, 3);

  // Internal vertical air gap: raised tool overlaps host solidly at x=0..10 but leaves a [6, 8] air gap over the top pocket.
  const bridged = boxBoard('Bridge', 0, 0, 45, 60, 4, 8);
  const gapSolved = await solveCadDocument(union([host, bridged]));
  expect(gapSolved.diagnostics.some(d => d.code === 'boolean-unresolved')).toBe(true);
  expect(consumedTools(union([host, bridged]))).toEqual(new Set());

  // Tapered cut (tipAngle) is refused cleanly.
  const tapered: CadPart = {
    ...board('Tapered', 40, 40, 10),
    features: host.features!.slice(0, 2).map((f, idx) => (idx === 1 && f.type === 'cut' ? { ...f, tipAngle: 118 } : f)),
  };
  const taperedSolved = await solveCadDocument(union([tapered, boxBoard('Plain', 30, 0, 30, 40, 10)]));
  expect(taperedSolved.diagnostics.some(d => d.code === 'boolean-unresolved')).toBe(true);

  // Unsupported non-prismatic solids (revolve, draft/convex, slant) are refused cleanly.
  const draftedBase = boxBoard('Drafted', 0, 0, 40, 40, 10);
  const draftLine = draftedBase.sketch.entities.find(e => e.type === 'line')!.id;
  const drafted: CadPart = {
    ...draftedBase,
    drafts: [{ id: 'd1', neutral: { on: { plane: 'top' } }, faces: [draftLine], degrees: 10 }],
  };
  const draftSolved = await solveCadDocument(union([board('Base', 40, 40, 10), drafted]));
  expect(draftSolved.diagnostics.some(d => d.code === 'boolean-unresolved')).toBe(true);

  let revPart = boxBoard('Revolved', 10, 0, 20, 20, 10);
  revPart.sketch = addLine(revPart.sketch, { x1: 0, y1: 0, x2: 0, y2: 20, construction: true });
  const axisId = revPart.sketch.entities.filter(e => e.type === 'line').at(-1)!.id;
  revPart = { ...revPart, revolve: { axis: axisId, type: 'one', degrees: 90 } };
  const revSolved = await solveCadDocument(union([board('Base', 40, 40, 10), revPart]));
  expect(revSolved.diagnostics.some(d => d.code === 'boolean-unresolved')).toBe(true);

  const tiltSupport = {
    ...board('TiltSupport', 40, 40, 10),
    placement: {
      position: [0, 0, 0] as [number, number, number],
      rotation: [Math.sin(Math.PI / 12), 0, 0, Math.cos(Math.PI / 12)] as [number, number, number, number],
    },
  };
  const slanted: CadPart = {
    ...board('Slanted', 40, 40, 10),
    direction: { along: { partId: 'TiltSupport', face: 'top' } },
  };
  const slantSolved = await solveCadDocument({
    ...createCadDocument(),
    parts: [tiltSupport, board('Base', 40, 40, 10), slanted],
    partCuts: [{ id: 'b1', operation: 'union', targets: ['Base'], tools: ['Slanted'], clearance: 0 }],
  });
  expect(slantSolved.diagnostics.some(d => d.code === 'boolean-unresolved')).toBe(true);
});

it('joins and intersects symmetric and parallel thin extrudes, and refuses overhanging or perpendicular ones', async () => {
  const host = board('Host', 60, 40, 10);
  // Symmetric drawn at offset 5 with thickness 10 spans [0, 10] in host-local Z.
  const symMatch: CadPart = { ...boxBoard('SymMatch', 40, 0, 40, 40, 10, 5), symmetric: true };
  const solvedSym = await solveCadDocument(union([host, symMatch]));
  expect(solvedSym.diagnostics.filter(d => d.code === 'boolean-unresolved')).toEqual([]);
  expect(volume(cadPartsToCut(solvedSym.document, solvedSym.parts)[0]!.part)).toBeCloseTo(80 * 40 * 10, 3);

  // Symmetric drawn at offset 15 with thickness 10 spans [10, 20], stacking cleanly on top of host [0, 10].
  const symStack: CadPart = { ...boxBoard('SymStack', 10, 10, 20, 20, 10, 15), symmetric: true };
  const solvedStack = await solveCadDocument(union([host, symStack]));
  expect(solvedStack.diagnostics.filter(d => d.code === 'boolean-unresolved')).toEqual([]);
  const [stacked] = cadPartsToCut(solvedStack.document, solvedStack.parts);
  expect(stacked!.part.thickness).toBe(20);
  expect(volume(stacked!.part)).toBeCloseTo(60 * 40 * 10 + 20 * 20 * 10, 3);

  // Symmetric drawn at offset 0 with thickness 10 reaches z = -5 below host's sketch plane -> refused.
  const symBelow: CadPart = { ...boxBoard('SymBelow', 20, 0, 40, 40, 10, 0), symmetric: true };
  const solvedBelow = await solveCadDocument(union([host, symBelow]));
  expect(solvedBelow.diagnostics.some(d => d.code === 'boolean-unresolved')).toBe(true);

  // Root symmetric part (without drawnOn) at placement z = 5 uses [0, thickness] in placement space -> [5, 15].
  const rootSym: CadPart = {
    ...createCadPart('RootSym', 10),
    id: 'RootSym',
    symmetric: true,
    placement: { position: [0, 0, 5], rotation: [0, 0, 0, 1] },
  };
  rootSym.sketch = addRectangle(rootSym.sketch, { x: 40, y: 0, width: 40, height: 40 });
  const solvedRootSym = await solveCadDocument(union([host, rootSym]));
  expect(solvedRootSym.diagnostics.filter(d => d.code === 'boolean-unresolved')).toEqual([]);
  expect(cadPartsToCut(solvedRootSym.document, solvedRootSym.parts)[0]!.part.thickness).toBe(15);

  // Intersect with symmetric part.
  const symIntersect = union([host, symMatch]);
  symIntersect.partCuts = [{ ...symIntersect.partCuts![0]!, operation: 'intersect' }];
  const solvedSymIntersect = await solveCadDocument(symIntersect);
  expect(volume(cadPartsToCut(solvedSymIntersect.document, solvedSymIntersect.parts)[0]!.part)).toBeCloseTo(20 * 40 * 10, 3);

  // Parallel thin extrude: drawn on front plane inward with horizontal line -> extrusion normal is +Z (parallel to top host).
  const thinParallel: CadPart = {
    ...createCadPart('ThinParallel', 10),
    id: 'ThinParallel',
    drawnOn: { on: { plane: 'front' as const }, offset: 0, inward: true },
    thin: { depth: 40 },
  };
  thinParallel.sketch = addLine(thinParallel.sketch, { x1: 60, y1: 0, x2: 100, y2: 0 });
  const solvedThin = await solveCadDocument(union([host, thinParallel]));
  expect(solvedThin.diagnostics.filter(d => d.code === 'boolean-unresolved')).toEqual([]);
  expect(volume(cadPartsToCut(solvedThin.document, solvedThin.parts)[0]!.part)).toBeCloseTo(100 * 40 * 10, 3);

  // Perpendicular thin extrude (drawn on top plane -> extrusion normal in XY) -> refused cleanly.
  const thinPerp: CadPart = {
    ...createCadPart('ThinPerp', 10),
    id: 'ThinPerp',
    drawnOn: { on: { plane: 'top' as const }, offset: 0 },
    thin: { depth: 20 },
  };
  thinPerp.sketch = addLine(thinPerp.sketch, { x1: 0, y1: 0, x2: 50, y2: 0 });
  const solvedPerp = await solveCadDocument(union([host, thinPerp]));
  expect(solvedPerp.diagnostics.some(d => d.code === 'boolean-unresolved')).toBe(true);
});

it('checks genuine solid contact in connected() across holes and cuts', async () => {
  const unresolved = async (document: CadDocument) =>
    (await solveCadDocument(document)).diagnostics.some(d => d.code === 'boolean-unresolved');

  // Board with a 40..60 x 10..30 through-hole.
  const perforated = board('Perforated', 100, 40, 10);
  perforated.sketch = addRectangle(perforated.sketch, { x: 40, y: 10, width: 20, height: 20 });

  // Sitting loose inside the hole touches nothing -> refused.
  expect(await unresolved(union([perforated, boxBoard('Loose', 45, 15, 10, 10, 10)]))).toBe(true);
  // Fitting tightly into the hole shares all four solid hole walls -> joins cleanly!
  expect(await unresolved(union([perforated, boxBoard('Plug', 40, 10, 20, 20, 10)]))).toBe(false);

  // Board with a through cut along its right edge (x = 80..100, y = 10..30): another board meeting ONLY that open edge touches nothing.
  let notched = board('Notched', 100, 40, 10);
  const notchSketch = addFaceSketch({ ...createCadDocument(), parts: [notched] }, notched.id, 'top');
  const notchPart = notchSketch.document.parts[0]!;
  notched = {
    ...notchPart,
    features: notchPart.features!.map(f =>
      f.type === 'sketch' && f.sketch.id === notchSketch.sketchId
        ? { ...f, sketch: addRectangle(f.sketch, { x: 80, y: 10, width: 20, height: 20 }) }
        : f
    ),
  };
  const notchRegion = cadSketchRegions(notched, notchSketch.sketchId).sort(
    (a, b) => Math.abs(polygonArea(a.points)) - Math.abs(polygonArea(b.points))
  )[0]!;
  notched = setCutDepth({ ...createCadDocument(), parts: [notched] }, notched.id, notchSketch.sketchId, notchRegion.id, 9.9).parts[0]!;
  // At y = 10..30 along x = 100, notched only has 0.1 mm left ([0, 0.1]), so a board sitting at z = 5..15 has zero Z-overlap -> refused!
  expect(await unresolved(union([notched, boxBoard('BesideGap', 100, 10, 20, 20, 10, 5)]))).toBe(true);
  // Whereas a board at z = 0..10 overlaps the remaining 0.1 mm solid wall -> joins!
  expect(await unresolved(union([notched, boxBoard('BesideSolid', 100, 10, 20, 20, 10, 0)]))).toBe(false);
});

it('handles face-sketch through cuts, activeDesign suppression normalization, and feature diagnostics', async () => {
  let host = board('Host', 100, 40, 10);
  const added = addFaceSketch({ ...createCadDocument(), parts: [host] }, host.id, 'top');
  host = {
    ...added.document.parts[0]!,
    features: added.document.parts[0]!.features!.map(f =>
      f.type === 'sketch' && f.sketch.id === added.sketchId
        ? { ...f, sketch: addRectangle(f.sketch, { x: 20, y: 10, width: 20, height: 20 }) }
        : f
    ),
  };
  const cutRegion = cadSketchRegions(host, added.sketchId).find(r => !r.curveIds.includes(`${host.id}:outline`))!;
  const throughHost = setCutDepth({ ...createCadDocument(), parts: [host] }, host.id, added.sketchId, cutRegion.id, 'through').parts[0]!;

  // Face-sketch through cut survives as a hole when unoccluded, and turns into an underside pocket when bridged from z=6..10.
  const sideTool = boxBoard('Side', 80, 0, 40, 40, 10);
  const solvedHole = await solveCadDocument(union([throughHost, sideTool]));
  const [withHole] = cadPartsToCut(solvedHole.document, solvedHole.parts);
  expect(withHole!.part.holes).toHaveLength(1);
  expect(volume(withHole!.part)).toBeCloseTo((120 * 40 - 20 * 20) * 10, 3);

  const capTool = boxBoard('Cap', 10, 0, 40, 40, 4, 6);
  const solvedCap = await solveCadDocument(union([throughHost, capTool]));
  const [capped] = cadPartsToCut(solvedCap.document, solvedCap.parts);
  expect(capped!.part.holes).toHaveLength(0);
  expect(capped!.part.cuts?.some(c => c.side === 'underside' && Math.abs(c.to - c.from - 6) < 1e-6)).toBe(true);
  expect(volume(capped!.part)).toBeCloseTo(100 * 40 * 10 - 20 * 20 * 6, 3);

  // Suppressed other partCut does not block union after activeDesign normalization.
  const docWithSuppressedOther = union([throughHost, sideTool]);
  docWithSuppressedOther.partCuts = [
    { id: 'old', suppressed: true, operation: 'subtract', targets: [throughHost.id], tools: ['Ghost'], clearance: 0 },
    ...docWithSuppressedOther.partCuts!,
  ];
  const solvedSuppressed = await solveCadDocument(docWithSuppressedOther);
  expect(solvedSuppressed.diagnostics.some(d => d.code === 'boolean-unresolved')).toBe(false);

  // Feature error diagnostic (cut too deep) is refused cleanly without consuming tools.
  const badCutHost = setCutDepth({ ...createCadDocument(), parts: [host] }, host.id, added.sketchId, cutRegion.id, 15).parts[0]!;
  const badDoc = union([badCutHost, sideTool]);
  const badSolved = await solveCadDocument(badDoc);
  expect(badSolved.diagnostics.some(d => d.code === 'boolean-unresolved')).toBe(true);
  expect(consumedTools(badDoc)).toEqual(new Set());
});
