import { describe, expect, it } from 'vitest';
import {
  addCircle,
  addCopyFaceSketch,
  addPartCopy,
  applyCadVariables,
  brokenParts,
  cadCopyName,
  cadCopyNumber,
  cadSketchRegions,
  cadVariableProblems,
  cadVariableUses,
  createCadPart,
  createPlateDocument,
  designSteps,
  detachPartCopy,
  nextCadCopyNumber,
  parseCadDocument,
  resolvePartPatterns,
  setCadVariable,
  setCutDepth,
  setPartPattern,
  solveCadDocument,
  withCadLengthUnit,
  type CadDocument,
} from './index';

function placedPlate(name = 'Tile', width = 20, height = 10, thickness = 5): CadDocument {
  const document = createPlateDocument({ name, width, height, thickness });
  document.parts[0]!.name = name;
  document.parts[0]!.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  return document;
}

describe('part pattern 2D grid and skip instances', () => {
  it('preserves 1D legacy centered behavior when second and skipped are absent', () => {
    let document = placedPlate();
    const partId = document.parts[0]!.id;
    document = setPartPattern(document, partId, { axis: 'x', count: 2, spacing: 50, centered: true });
    expect(document.parts[0]!.copies!.map(copy => copy.placement!.position)).toEqual([
      [50, 0, 0],
      [-50, 0, 0],
    ]);
    expect(document.parts[0]!.copies).toHaveLength(2);
  });

  it('lays out a 2D grid with second direction, omits seed/excluded/skipped, and preserves names & suppression', () => {
    let document = placedPlate('Shelf', 30, 20, 12);
    const partId = document.parts[0]!.id;
    document = setPartPattern(document, partId, {
      axis: 'x',
      vector: [1, 0, 0],
      count: 3,
      spacing: 40,
      excluded: [1],
      second: {
        vector: [0, 1, 0],
        count: 2,
        spacing: 25,
        countExpression: '  2  ',
        spacingExpression: '   ',
      },
      skipped: [
        [2, 1],
        [0, 1],
        [2, 1],
        [-1, 0],
        [200, 0],
      ],
    });
    const part = document.parts[0]!;
    const pid = part.pattern!.id;
    expect(part.pattern!.second).toEqual({ vector: [0, 1, 0], count: 2, spacing: 25, countExpression: '2' });
    expect(part.pattern!.skipped).toEqual([
      [0, 1],
      [2, 1],
    ]);
    expect(part.copies!.map(copy => [copy.id, copy.placement!.position])).toEqual([
      [`${pid}:2`, [80, 0, 0]],
      [`${pid}:1.1`, [40, 25, 0]],
    ]);

    // Preserve copy name and suppressed across grid resize.
    part.copies![1]!.name = 'Corner';
    part.copies![0]!.suppressed = true;
    document = setPartPattern(document, partId, {
      axis: 'x',
      vector: [1, 0, 0],
      count: 3,
      spacing: 50,
      second: { vector: [0, 1, 0], count: 2, spacing: 30 },
    });
    const grown = document.parts[0]!;
    expect(grown.pattern!.skipped).toBeUndefined();
    expect(grown.copies!.find(copy => copy.id === `${pid}:2`)).toMatchObject({
      suppressed: true,
      placement: { position: [100, 0, 0] },
    });
    expect(grown.copies!.find(copy => copy.id === `${pid}:1.1`)).toMatchObject({
      name: 'Corner',
      placement: { position: [50, 30, 0] },
    });
    expect(parseCadDocument(JSON.parse(JSON.stringify(document)))).toEqual(document);
  });

  it('handles count=1 with second direction, skipped-only 1D grids, and caps total grid at 200 instances', () => {
    let document = placedPlate();
    const partId = document.parts[0]!.id;
    document = setPartPattern(document, partId, {
      axis: 'x',
      count: 1,
      spacing: 40,
      second: { vector: [0, 0, 1], count: 3, spacing: 15 },
    });
    const pid = document.parts[0]!.pattern!.id;
    expect(document.parts[0]!.copies!.map(copy => [copy.id, copy.placement!.position])).toEqual([
      [`${pid}:0.1`, [0, 0, 15]],
      [`${pid}:0.2`, [0, 0, 30]],
    ]);

    // Skipped-only (no second) still enters 2D/skip mode and omits skipped slot.
    document = setPartPattern(document, partId, {
      axis: 'y',
      count: 4,
      spacing: 20,
      skipped: [[2, 0]],
    });
    expect(document.parts[0]!.copies!.map(copy => [copy.id, copy.placement!.position])).toEqual([
      [`${pid}:1`, [0, 20, 0]],
      [`${pid}:3`, [0, 60, 0]],
    ]);

    // Clearing skipped (empty array) restores 1D mode cleanly.
    document = setPartPattern(document, partId, { axis: 'y', count: 2, spacing: 20, skipped: [] });
    expect(document.parts[0]!.pattern).not.toHaveProperty('skipped');
    expect(document.parts[0]!.copies!.map(copy => copy.id)).toEqual([`${pid}:1`]);

    // Cap at 200 total instances (199 copies + seed).
    document = setPartPattern(document, partId, {
      axis: 'x',
      count: 100,
      spacing: 5,
      second: { vector: [0, 1, 0], count: 5, spacing: 5 },
    });
    expect(document.parts[0]!.copies).toHaveLength(199);
  });

  it('numbers 2D grid copies deterministically and accounts for second & skipped slots in nextCadCopyNumber', () => {
    let document = placedPlate('Divider');
    const partId = document.parts[0]!.id;
    document = setPartPattern(document, partId, {
      axis: 'x',
      count: 3,
      spacing: 50,
      second: { vector: [0, 1, 0], count: 2, spacing: 40 },
      skipped: [[0, 1]],
    });
    const part = document.parts[0]!;
    const pid = part.pattern!.id;
    // Grid slots (count=3, rows=2): (1,0)->1(#2), (2,0)->2(#3), (0,1)->3(#4 skipped), (1,1)->4(#5), (2,1)->5(#6).
    expect(part.copies!.map((copy, index) => [copy.id, cadCopyNumber(part, index), cadCopyName(part, index)])).toEqual([
      [`${pid}:1`, 2, 'Divider 2'],
      [`${pid}:2`, 3, 'Divider 3'],
      [`${pid}:1.1`, 5, 'Divider 5'],
      [`${pid}:2.1`, 6, 'Divider 6'],
    ]);
    expect(nextCadCopyNumber(part)).toBe(7);

    // Adding a manual copy gets #7; unskipping (0,1) reclaims #4 without collision.
    const added = addPartCopy(document, partId, {
      offset: { position: [0, 200, 0], rotation: [0, 0, 0, 1] },
    });
    expect(added.document.parts[0]!.copies!.find(copy => copy.id === added.id)!.number).toBe(7);
    const restored = setPartPattern(parseCadDocument(JSON.parse(JSON.stringify(added.document))), partId, {
      axis: 'x',
      count: 3,
      spacing: 50,
      second: { vector: [0, 1, 0], count: 2, spacing: 40 },
    });
    const restoredPart = restored.parts[0]!;
    expect(restoredPart.copies!.map((copy, index) => [copy.id, cadCopyName(restoredPart, index)])).toEqual([
      [added.id, 'Divider 7'],
      [`${pid}:1`, 'Divider 2'],
      [`${pid}:2`, 'Divider 3'],
      [`${pid}:0.1`, 'Divider 4'],
      [`${pid}:1.1`, 'Divider 5'],
      [`${pid}:2.1`, 'Divider 6'],
    ]);
  });

  it('evaluates, renames, converts units, and validates variables on pattern.second', () => {
    let document = placedPlate();
    const partId = document.parts[0]!.id;
    const rows = setCadVariable(document, { name: 'rows', expression: '3' });
    if ('error' in rows) throw new Error(rows.error);
    const gap = setCadVariable(rows.document, { name: 'rowGap', expression: '40 mm' });
    if ('error' in gap) throw new Error(gap.error);
    document = setPartPattern(gap.document, partId, {
      axis: 'x',
      count: 2,
      spacing: 30,
      second: {
        vector: [0, 1, 0],
        count: 1,
        countExpression: 'rows',
        spacing: 10,
        spacingExpression: 'rowGap',
      },
    });
    document = resolvePartPatterns(applyCadVariables(document));
    expect(document.parts[0]!.pattern!.second).toMatchObject({ count: 3, spacing: 40 });
    expect(document.parts[0]!.copies).toHaveLength(5);
    expect(cadVariableUses(document, 'rows')).toBe(1);
    expect(cadVariableUses(document, 'rowGap')).toBe(1);

    const renamed = setCadVariable(document, { id: rows.id, name: 'tiers', expression: '2' });
    if ('error' in renamed) throw new Error(renamed.error);
    const applied = resolvePartPatterns(applyCadVariables(renamed.document));
    expect(applied.parts[0]!.pattern!.second).toMatchObject({ count: 2, countExpression: 'tiers' });
    expect(applied.parts[0]!.copies).toHaveLength(3);

    // Invalid second.count keeps last good count and records a problem.
    const invalid = setCadVariable(applied, { id: rows.id, name: 'tiers', expression: '0' });
    if ('error' in invalid) throw new Error(invalid.error);
    expect(applyCadVariables(invalid.document).parts[0]!.pattern!.second!.count).toBe(2);
    expect(cadVariableProblems(invalid.document).some(p => p.message.includes('Part pattern tiers'))).toBe(true);

    // Unit conversion rewrites bare second.spacingExpression.
    const bareDoc = placedPlate();
    const bare = setPartPattern(bareDoc, bareDoc.parts[0]!.id, {
      axis: 'x',
      count: 2,
      spacing: 30,
      second: { vector: [0, 1, 0], count: 2, countExpression: '2', spacing: 25, spacingExpression: '25' },
    });
    expect(withCadLengthUnit(bare, 'in').parts[0]!.pattern!.second).toMatchObject({
      countExpression: '2',
      spacingExpression: '(25) mm',
    });
  });

  it('recognizes active 2D grid copy dependencies in brokenParts and flags removed/suppressed ones', () => {
    let document = placedPlate('Base', 40, 40, 10);
    const baseId = document.parts[0]!.id;
    document = setPartPattern(document, baseId, {
      axis: 'x',
      count: 2,
      spacing: 60,
      second: { vector: [0, 1, 0], count: 2, spacing: 60 },
    });
    const gridCopyId = `${document.parts[0]!.pattern!.id}:1.1`;
    const boss = {
      ...createCadPart('Boss', 5),
      drawnOn: { on: { partId: baseId, copyId: gridCopyId, face: 'top' as const }, offset: 0 },
    };
    document = { ...document, parts: [...document.parts, boss] };
    expect([...brokenParts(document)]).toEqual([]);
    expect(designSteps(document).filter(step => step.broken)).toEqual([]);

    // Suppressing the 2D copy breaks the dependent part.
    const suppressed = structuredClone(document);
    suppressed.parts[0]!.copies!.find(copy => copy.id === gridCopyId)!.suppressed = true;
    expect(brokenParts(suppressed).get(boss.id)).toMatch(/suppressed copy/);

    // Skipping the 2D copy (even if stale copy were still in copies, or removed by setPartPattern) marks it deleted.
    const skipped = setPartPattern(document, baseId, {
      axis: 'x',
      count: 2,
      spacing: 60,
      second: { vector: [0, 1, 0], count: 2, spacing: 60 },
      skipped: [[1, 1]],
    });
    expect(brokenParts(skipped).get(boss.id)).toMatch(/deleted copy/);
  });

  it('detaches a 2D grid copy into pattern.skipped and keeps legacy 1D centered detach valid', async () => {
    let document = placedPlate('Shelf', 100, 60, 18);
    const sourceId = document.parts[0]!.id;
    document = setPartPattern(document, sourceId, {
      axis: 'x',
      count: 2,
      spacing: 120,
      second: { vector: [0, 1, 0], count: 2, spacing: 80 },
    });
    const pid = document.parts[0]!.pattern!.id;
    const targetCopyId = `${pid}:1.1`;
    const face = addCopyFaceSketch(document, sourceId, targetCopyId, 'top');
    document = face.document;
    const sketch = document.parts[0]!.features!.find(f => f.type === 'sketch' && f.sketch.id === face.sketchId)!;
    if (sketch.type !== 'sketch') throw new Error('Expected sketch');
    sketch.sketch = addCircle(sketch.sketch, { x: 50, y: 30, radius: 6, dimensioned: true, positioned: true });
    const region = cadSketchRegions(document.parts[0]!, sketch.sketch.id).find(r => r.curveIds.length === 1)!;
    document = setCutDepth(document, sourceId, sketch.sketch.id, region.id, 4);

    const detached = detachPartCopy(document, sourceId, targetCopyId, 'Special shelf');
    if ('error' in detached) throw new Error(detached.error);
    expect(detached.document.parts[0]!.pattern!.skipped).toEqual([[1, 1]]);
    expect(detached.document.parts[0]!.pattern!.excluded).toBeUndefined();
    const detachedPart = detached.document.parts.find(p => p.id === detached.partId)!;
    expect(detachedPart.name).toBe('Special shelf');
    expect(detachedPart.placement!.position).toEqual([120, 80, 0]);
    const solved = await solveCadDocument(parseCadDocument(JSON.parse(JSON.stringify(detached.document))));
    expect(solved.status).toBe('solved');
    expect(solved.parts.find(p => p.partId === detached.partId)!.cuts).toHaveLength(1);

    // Detaching a row=0 copy appends to excluded; legacy 1D centered negative copy does not write invalid excluded.
    const rowZero = detachPartCopy(solved.document, sourceId, `${pid}:1`);
    if ('error' in rowZero) throw new Error(rowZero.error);
    expect(rowZero.document.parts[0]!.pattern!.excluded).toEqual([1]);

    let centeredDoc = placedPlate('Leg');
    const legId = centeredDoc.parts[0]!.id;
    centeredDoc = setPartPattern(centeredDoc, legId, { axis: 'x', count: 2, spacing: 50, centered: true });
    const negCopyId = `${centeredDoc.parts[0]!.pattern!.id}:-1`;
    const detachedCentered = detachPartCopy(centeredDoc, legId, negCopyId);
    if ('error' in detachedCentered) throw new Error(detachedCentered.error);
    expect(detachedCentered.document.parts[0]!.pattern!.excluded).toBeUndefined();
    expect(() => parseCadDocument(JSON.parse(JSON.stringify(detachedCentered.document)))).not.toThrow();
  });
});
