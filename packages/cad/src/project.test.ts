import { describe, expect, it } from 'vitest';
import {
  addLine,
  addPartCut,
  addRectangle,
  addSpline,
  collectCadDocumentIds,
  createCadDocument,
  createCadFolder,
  createCadPart,
  parseCamncProjectFile,
  serializeCamncProjectFile,
  cloneCadDocumentWithFreshIds,
  solveCadDocument,
  type CadDocument,
} from './index';

function sampleTwoPartDocument(name: string): CadDocument {
  const board = createCadPart('Base', 3);
  board.sketch = addRectangle(board.sketch, { x: 0, y: 0, width: 100, height: 60, dimensioned: true, positioned: true });
  board.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };

  const tab = createCadPart('Tab', 3);
  tab.sketch = addRectangle(tab.sketch, { x: 20, y: 20, width: 20, height: 3, dimensioned: true, positioned: true });
  tab.placement = { position: [0, 0, 3], rotation: [0, 0, 0, 1] };

  const base: CadDocument = {
    ...createCadDocument(name),
    variables: [{ id: 'var-board', name: 'board', expression: '3mm' }],
    parts: [board, tab],
  };
  const cut = addPartCut(base, [tab.id], [board.id], { value: 0.1 }, { diameter: 3 }).document;
  const folded = createCadFolder(cut, { name: 'Tree', partIds: [board.id, tab.id] });
  if ('error' in folded) throw new Error(folded.error);
  return folded.document;
}

describe('project envelope & fresh ID cloning', () => {
  it('round-trips multi-studio project files and normalizes legacy single-doc files', () => {
    const docA = sampleTwoPartDocument('Tannenbaum');
    const docB = sampleTwoPartDocument('Snowflake');
    const serialized = serializeCamncProjectFile({
      name: 'Christmas 3mm MDF',
      studios: [docA, docB],
      activeStudioId: docB.id,
    });
    const parsed = parseCamncProjectFile(JSON.parse(JSON.stringify(serialized)));
    expect(parsed.kind).toBe('camnc-project');
    expect(parsed.name).toBe('Christmas 3mm MDF');
    expect(parsed.studios).toHaveLength(2);
    expect(parsed.activeStudioId).toBe(docB.id);

    const legacy = parseCamncProjectFile(JSON.parse(JSON.stringify(docA)));
    expect(legacy.kind).toBe('camnc-project');
    expect(legacy.studios).toHaveLength(1);
    expect(legacy.studios[0]!.id).toBe(docA.id);
    expect(legacy.activeStudioId).toBe(docA.id);
  });

  it('clones a CadDocument with zero overlapping IDs and solves cleanly', async () => {
    const orig = sampleTwoPartDocument('Original Studio');
    const cloned = cloneCadDocumentWithFreshIds(orig, 'Cloned Studio');
    expect(cloned.name).toBe('Cloned Studio');

    const origIds = collectCadDocumentIds(orig);
    const clonedIds = collectCadDocumentIds(cloned);
    for (const id of clonedIds) {
      expect(origIds.has(id)).toBe(false);
    }

    const solved = await solveCadDocument(cloned);
    expect(solved.status).toBe('solved');
    expect(solved.parts).toHaveLength(2);
  });

  it('preserves open fit spline tangent handle identity when cloning with fresh IDs', async () => {
    const doc = createCadDocument('Spline Studio');
    const part = createCadPart('Curved Profile', 6);
    part.sketch = addSpline(part.sketch, {
      points: [
        { x: 0, y: 0 },
        { x: 40, y: 30 },
        { x: 80, y: 0 },
      ],
      closed: false,
    });
    part.sketch = addLine(part.sketch, { x1: 80, y1: 0, x2: 0, y2: 0 });
    doc.parts.push(part);

    const origSpline = part.sketch.entities.find(e => e.type === 'spline')!;
    const cloned = cloneCadDocumentWithFreshIds(doc, 'Cloned Spline Studio');
    const clonedSpline = cloned.parts[0]!.sketch.entities.find(e => e.type === 'spline')!;
    expect(clonedSpline.id).not.toBe(origSpline.id);
    const clonedHandleIds = cloned.parts[0]!.sketch.entities.filter(
      e => e.type === 'line' && 'owner' in e && e.owner?.type === 'splineHandle'
    ).map(e => e.id);
    expect(clonedHandleIds).toEqual([`${clonedSpline.id}:handle:start`, `${clonedSpline.id}:handle:end`]);

    const solved = await solveCadDocument(cloned);
    expect(solved.status).toBe('solved');
  });
});
