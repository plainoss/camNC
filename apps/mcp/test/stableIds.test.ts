import {
  cadSketchRegions,
  createCadDocument,
  createCadPart,
  designSteps,
  initializeCadSolver,
  parseCadDocument,
  type CadDocument,
} from '@wbcnc/cad';
import { editCad } from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import planegcsWasmModule from '../src/generated/planegcs.wasm';
import { preserveStableIdsByName } from '../src/stableIds';

async function buildDollhouse(options: { roofThickness?: string; loftOffset?: string; addBackBrace?: boolean } = {}): Promise<CadDocument> {
  await initializeCadSolver({ wasmModule: planegcsWasmModule });
  const base = createCadDocument('Untitled design');
  const result = await editCad(
    base,
    d => {
      d.folder('10cm Dollhouse', s => {
        s.variable('width', '100mm');
        s.variable('depth', '80mm');
        s.variable('board', options.roofThickness ?? '6mm');
        s.variable('fit', '0.1mm');
        s.variable('cutter', '3.175mm');

        const basePart = s.newPart('Base', { thickness: 'board' });
        basePart.profile.rect({ at: [0, 0], w: 'width', h: 'depth' });
        basePart.drawOn('top', { offset: 0 });

        const leftGable = s.newPart('Left gable', { thickness: 'board' });
        leftGable.profile.rect({ at: [0, 'board'], w: 'depth', h: 60 });
        leftGable.drawOn('right', { offset: 0 });

        const frontWall = s.newPart('Front wall', { thickness: 'board' });
        frontWall.profile.rect({ at: ['board', 'board'], w: 'width - 2 * board', h: 60 });
        const topSketch = frontWall.sketchOn('top');
        topSketch.rect({ at: [20, 20], w: 20, h: 20 });
        frontWall.cut(topSketch.regionAt(30, 30), { depth: 3 });
        frontWall.drawOn('front', { offset: 0, inward: true });

        const loft = s.newPart('Loft floor', { thickness: 'board' });
        loft.profile.rect({ at: ['board', 'board'], w: 'width - 2 * board', h: 'depth - board' });
        loft.drawOn(basePart.face('top'), { offset: options.loftOffset ?? '35mm' });

        s.joint(leftGable, basePart, { style: 'tabs', count: 2, fit: 'fit', cornerRelief: { dogbone: 'cutter' } });
        s.joint(loft, [leftGable, frontWall], { style: 'tabs', count: 2, fit: 'fit', cornerRelief: { dogbone: 'cutter' } });

        if (options.addBackBrace) {
          const brace = s.newPart('Back brace', { thickness: 'board' });
          brace.profile.rect({ at: ['board', 'board'], w: 'width - 2 * board', h: 20 });
          brace.drawOn('front', { offset: '-(depth - board)', inward: true });
        }
      });
    },
    { toolpaths: false }
  );
  expect(result.scriptError).toBeUndefined();
  expect(result.report.errors).toEqual([]);
  expect(result.ok).toBe(true);
  return result.document;
}

describe('preserveStableIdsByName', () => {
  it('preserves folder, variable, part, sketch, cut, and joint IDs across fresh-script refinements', async () => {
    const prevDoc = await buildDollhouse({ loftOffset: '35mm' });
    const nextDoc = await buildDollhouse({ loftOffset: '42mm', addBackBrace: true });

    // Confirm raw nextDoc generated brand new UUIDs for everything before preservation
    expect(nextDoc.folders![0]!.id).not.toBe(prevDoc.folders![0]!.id);
    expect(nextDoc.parts[0]!.id).not.toBe(prevDoc.parts[0]!.id);
    expect(nextDoc.partCuts![0]!.id).not.toBe(prevDoc.partCuts![0]!.id);

    const preserved = preserveStableIdsByName(prevDoc, nextDoc);

    expect(() => parseCadDocument(preserved)).not.toThrow();
    expect(preserved.folders![0]!.id).toBe(prevDoc.folders![0]!.id);
    expect(preserved.variables!.map(v => [v.name, v.id])).toEqual(prevDoc.variables!.map(v => [v.name, v.id]));
    for (const prevPart of prevDoc.parts) {
      const nextPart = preserved.parts.find(p => p.name === prevPart.name)!;
      expect(nextPart.id).toBe(prevPart.id);
      expect(nextPart.sketch.id).toBe(prevPart.sketch.id);
    }
    expect(preserved.partCuts!.map(c => c.id)).toEqual(prevDoc.partCuts!.map(c => c.id));

    // Verify Front wall's cut kept its ID and valid regionId referencing the remapped face sketch
    const prevWall = prevDoc.parts.find(p => p.name === 'Front wall')!;
    const preservedWall = preserved.parts.find(p => p.name === 'Front wall')!;
    const prevCut = prevWall.features!.find(f => f.type === 'cut')!;
    const preservedCut = preservedWall.features!.find(f => f.type === 'cut')!;
    expect(preservedCut.id).toBe(prevCut.id);
    if (preservedCut.type === 'cut') {
      const regions = cadSketchRegions(preservedWall, preservedCut.sketchId);
      expect(regions.some(r => r.id === preservedCut.regionId)).toBe(true);
    }

    // ProposalReview compares designSteps by step.id: preserved keeps every unchanged/edited step ID intact
    const prevSteps = new Map(designSteps(prevDoc).map(step => [step.id, step]));
    const nextSteps = new Map(designSteps(preserved).map(step => [step.id, step]));
    const removedSteps = [...prevSteps.values()].filter(s => !nextSteps.has(s.id)).map(s => s.label);
    const addedSteps = [...nextSteps.values()].filter(s => !prevSteps.has(s.id)).map(s => s.label);
    expect(removedSteps).toEqual([]);
    expect(addedSteps).toEqual(['Sketch · Back brace', 'Extrude · Back brace']);
  });

  it('preserves pattern and copy IDs and remaps cut regionIds cleanly even when curve IDs change sort order', async () => {
    await initializeCadSolver({ wasmModule: planegcsWasmModule });
    const prevBase = createCadDocument('Patterned');
    const prevRes = await editCad(
      prevBase,
      d => {
        const shelf = d.newPart('Shelf', { thickness: 18 });
        shelf.profile.rect({ at: [0, 0], w: 200, h: 100 });
        const top = shelf.sketchOn('top');
        top.circle({ at: [50, 50], d: 10 });
        shelf.cut(top.regionAt(50, 50), { depth: 6 });
        shelf.pattern({ axis: 'z', count: 3, spacing: 100 });
      },
      { toolpaths: false }
    );
    const nextBase = createCadDocument('Patterned');
    const nextRes = await editCad(
      nextBase,
      d => {
        const shelf = d.newPart('Shelf', { thickness: 18 });
        shelf.profile.rect({ at: [0, 0], w: 200, h: 100 });
        const top = shelf.sketchOn('top');
        top.circle({ at: [50, 50], d: 12 });
        shelf.cut(top.regionAt(50, 50), { depth: 8 });
        shelf.pattern({ axis: 'z', count: 3, spacing: 100 });
      },
      { toolpaths: false }
    );

    const preserved = preserveStableIdsByName(prevRes.document, nextRes.document);
    expect(() => parseCadDocument(preserved)).not.toThrow();
    expect(preserved.parts[0]!.pattern!.id).toBe(prevRes.document.parts[0]!.pattern!.id);
    expect(preserved.parts[0]!.copies!.map(c => c.id)).toEqual(prevRes.document.parts[0]!.copies!.map(c => c.id));
    const cut = preserved.parts[0]!.features!.find(f => f.type === 'cut');
    expect(cut?.id).toBe(prevRes.document.parts[0]!.features!.find(f => f.type === 'cut')?.id);
    if (cut?.type === 'cut') {
      expect(cadSketchRegions(preserved.parts[0]!, cut.sketchId).some(r => r.id === cut.regionId)).toBe(true);
    }
  });

  it('leaves ambiguous duplicate part names unmapped and falls back safely on invalid invariants', () => {
    const prev = createCadDocument('Dup');
    const p1 = createCadPart('Rail');
    const p2 = createCadPart('Rail');
    prev.parts.push(p1, p2);

    const next = createCadDocument('Dup');
    const n1 = createCadPart('Rail');
    const n2 = createCadPart('Rail');
    const uniquePrev = createCadPart('Unique');
    const uniqueNext = createCadPart('Unique');
    prev.parts.push(uniquePrev);
    next.parts.push(n1, n2, uniqueNext);

    const preserved = preserveStableIdsByName(prev, next);
    expect(preserved.parts.find(p => p.id === n1.id)).toBeDefined();
    expect(preserved.parts.find(p => p.id === n2.id)).toBeDefined();
    expect(preserved.parts.find(p => p.name === 'Unique')!.id).toBe(uniquePrev.id);

    // If nextDoc has a broken structure that causes parseCadDocument to throw, fallback returns unmapped nextDoc
    const brokenNext = structuredClone(next);
    brokenNext.folders = [{ id: 'f1', name: 'Bad', partIds: ['missing-part-id'] }];
    const fallback = preserveStableIdsByName(prev, brokenNext);
    expect(fallback.parts.find(p => p.name === 'Unique')!.id).toBe(uniqueNext.id);
  });
});
