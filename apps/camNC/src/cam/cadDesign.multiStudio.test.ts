import { addCircle, addLine, collectCadDocumentIds, createPlateDocument, updateDimension } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { instancesOf, newBoard } from './boards';
import { acceptDesign, addPartStudio, deletePartStudio, duplicatePartStudio, renamePartStudio, saveDesignDraft } from './cadDesign';
import { designFileName, projectFileText } from './designFile';
import { holeChoiceKey } from './holeChoices';
import { acceptedStudiosOf, activeStudioOf, createDesignJob, normalizeJobDesign, saveJob, type CamJobV1 } from './jobDb';
import { nativeCadProjectModel } from './nativeCadModel';
import { createJobFromFile } from './openModelFile';
import { kDefaultPlan, withHoleChoice } from './planSettings';

describe('multi-part-studio projects', () => {
  it('combines accepted parts from multiple Part Studios into project parts, keys, and model', async () => {
    const empty = await createDesignJob('Bookshelf Project');
    const studio1Id = activeStudioOf(empty.design!).id;
    const plate1 = { ...createPlateDocument({ name: 'Side Panel', width: 200, height: 100, thickness: 18 }), id: studio1Id };
    plate1.parts[0]!.name = 'Side';
    const withStudio1 = await renamePartStudio(await saveDesignDraft(empty, plate1), studio1Id, 'Cabinet');

    const { job: added, studio: studio2 } = await addPartStudio(withStudio1, 'Shelf');
    const plate2 = { ...createPlateDocument({ name: 'Shelf', width: 160, height: 80, thickness: 18 }), id: studio2.id };
    plate2.parts[0]!.name = 'Shelf';
    const withStudio2 = await saveDesignDraft(added, plate2);

    const accepted = await acceptDesign(withStudio2, plate2);
    expect(accepted.design!.studios).toHaveLength(2);
    expect(acceptedStudiosOf(accepted.design!).map(s => s.name)).toEqual(['Cabinet', 'Shelf']);
    expect(accepted.parts.map(p => p.name)).toEqual(['Side', 'Shelf']);

    const part1Id = plate1.parts[0]!.id;
    const part2Id = plate2.parts[0]!.id;
    expect(accepted.design!.partGeometryKeys[part1Id]).toBeTruthy();
    expect(accepted.design!.partGeometryKeys[part2Id]).toBeTruthy();

    const { model } = await nativeCadProjectModel(acceptedStudiosOf(accepted.design!).map(s => s.accepted!));
    expect(model.parts.map(p => ({ id: p.id, name: p.name, studioId: p.studioId, studioName: p.studioName }))).toEqual([
      { id: part1Id, name: 'Side', studioId: studio1Id, studioName: 'Cabinet' },
      { id: part2Id, name: 'Shelf', studioId: studio2.id, studioName: 'Shelf' },
    ]);
  });

  it('ignores a blank second Part Studio on accept while prefixing errors from an invalid non-blank tab', async () => {
    const empty = await createDesignJob('Blank tab test');
    const studio1Id = activeStudioOf(empty.design!).id;
    const plate1 = { ...createPlateDocument({ name: 'Base', width: 120, height: 80, thickness: 12 }), id: studio1Id };
    const withStudio1 = await renamePartStudio(await saveDesignDraft(empty, plate1), studio1Id, 'Base Tab');

    const { job: withBlankTab, studio: blankTab } = await addPartStudio(withStudio1, 'Spare Tab');
    const acceptedWithBlank = await acceptDesign(withBlankTab);
    expect(acceptedStudiosOf(acceptedWithBlank.design!).map(s => s.id)).toEqual([studio1Id]);
    expect(acceptedWithBlank.parts.map(p => p.id)).toEqual([plate1.parts[0]!.id]);

    const invalidDoc = structuredClone(blankTab.draft);
    invalidDoc.parts[0]!.sketch = addLine(invalidDoc.parts[0]!.sketch, { x1: 0, y1: 0, x2: 50, y2: 20 });
    invalidDoc.revision++;
    const draftedInvalid = await saveDesignDraft(acceptedWithBlank, invalidDoc);
    await expect(acceptDesign(draftedInvalid, invalidDoc)).rejects.toThrow(/^Spare Tab: /);
  });

  it('preserves Studio 2 accepted geometry, keys, tab anchors, and hole choices when editing Studio 1', async () => {
    const empty = await createDesignJob('Cross-studio preservation');
    const studio1Id = activeStudioOf(empty.design!).id;
    const doc1 = { ...createPlateDocument({ name: 'Top', width: 140, height: 80, thickness: 12 }), id: studio1Id };
    const s1Saved = await saveDesignDraft(empty, doc1);

    const { job: withS2, studio: s2 } = await addPartStudio(s1Saved, 'Holed Plate');
    const doc2 = { ...createPlateDocument({ name: 'Holed', width: 140, height: 80, thickness: 12 }), id: s2.id };
    doc2.parts[0]!.sketch = addCircle(doc2.parts[0]!.sketch, { x: 70, y: 40, radius: 15, dimensioned: true, positioned: true });
    const bothSaved = await saveDesignDraft(withS2, doc2);
    const accepted1 = await acceptDesign(bothSaved, doc2);

    const part2Id = doc2.parts[0]!.id;
    const instance2Id = `${part2Id}#0`;
    const { model } = await nativeCadProjectModel(acceptedStudiosOf(accepted1.design!).map(s => s.accepted!));
    const part2Info = model.parts.find(p => p.id === part2Id)!;
    const holeKey = holeChoiceKey(part2Info, 0)!;
    const board = {
      ...newBoard(
        [],
        12,
        'plywood',
        instancesOf(model.parts, () => true).map(i => i.id)
      ),
      tabsAt: { [instance2Id]: [{ x: 35, y: 0 }] },
    };
    const configured = await saveJob({
      ...accepted1,
      boards: [board],
      plan: withHoleChoice({ ...kDefaultPlan }, part2Id, holeKey, 'clear'),
    });

    const studio1Draft = configured.design!.studios.find(s => s.id === studio1Id)!.draft;
    const width1 = studio1Draft.parts[0]!.sketch.constraints.find(c => c.label === 'Width')!;
    const editedDoc1 = updateDimension(studio1Draft, width1.id, 180);
    const accepted2 = await acceptDesign(await saveDesignDraft(configured, editedDoc1), editedDoc1);

    expect(accepted2.design!.partGeometryKeys[part2Id]).toBe(configured.design!.partGeometryKeys[part2Id]);
    expect(accepted2.design!.studios.find(s => s.id === s2.id)!.accepted).toEqual(
      accepted1.design!.studios.find(s => s.id === s2.id)!.accepted
    );
    expect(accepted2.design!.studios.find(s => s.id === s2.id)!.acceptedRevision).toBe(1);
    expect(accepted2.design!.studios.find(s => s.id === studio1Id)!.acceptedRevision).toBe(2);
    expect(accepted2.boards![0]!.tabsAt![instance2Id]).toEqual([{ x: 35, y: 0 }]);
    expect(accepted2.plan!.holes![part2Id]).toEqual({ [holeKey]: 'clear' });
    expect(accepted2.design!.holeChoiceIssues).toBeUndefined();
  });

  it('duplicates a studio with fresh non-colliding IDs and safely deletes a studio (refusing the last tab)', async () => {
    const empty = await createDesignJob('Duplicate & Delete');
    const studio1Id = activeStudioOf(empty.design!).id;
    const doc1 = { ...createPlateDocument({ name: 'Part A', width: 100, height: 60, thickness: 12 }), id: studio1Id };
    const saved = await acceptDesign(await saveDesignDraft(empty, doc1), doc1);

    await expect(deletePartStudio(saved, studio1Id)).rejects.toThrow(/at least one Part Studio/i);

    const { job: duplicated, studio: copy } = await duplicatePartStudio(saved, studio1Id);
    const origIds = collectCadDocumentIds(doc1);
    const copyIds = collectCadDocumentIds(copy.draft);
    for (const id of copyIds) {
      expect(origIds.has(id)).toBe(false);
    }

    const acceptedBoth = await acceptDesign(duplicated, copy.draft);
    const copyPartId = copy.draft.parts[0]!.id;
    expect(acceptedBoth.design!.partGeometryKeys[copyPartId]).toBeTruthy();
    const revBeforeDelete = acceptedBoth.design!.acceptedRevision;

    const afterDelete = await deletePartStudio(acceptedBoth, copy.id);
    expect(afterDelete.design!.studios.map(s => s.id)).toEqual([studio1Id]);
    expect(afterDelete.design!.partGeometryKeys[copyPartId]).toBeUndefined();
    expect(afterDelete.design!.acceptedRevision).toBe(revBeforeDelete + 1);
  });

  it('transparently migrates legacy single-document job records via normalizeJobDesign', () => {
    const legacyDoc = createPlateDocument({ name: 'Legacy Design', width: 110, height: 70 });
    const legacyAccepted = structuredClone(legacyDoc);
    const legacyJob = {
      v: 1 as const,
      id: 'legacy-job',
      name: 'Legacy Design',
      fileName: 'Legacy Design',
      createdAt: 1,
      updatedAt: 2,
      parts: [],
      design: {
        draft: legacyDoc,
        accepted: legacyAccepted,
        acceptedRevision: 3,
        partGeometryKeys: { [legacyDoc.parts[0]!.id]: 'sha256:legacy' },
      },
    } as unknown as CamJobV1;

    const normalized = normalizeJobDesign(legacyJob);
    expect(normalized.design!.studios).toEqual([
      {
        id: legacyDoc.id,
        name: 'Legacy Design',
        draft: legacyDoc,
        accepted: legacyAccepted,
        acceptedRevision: 3,
      },
    ]);
    expect(normalized.design!.activeStudioId).toBe(legacyDoc.id);
    expect(normalized.design!.acceptedRevision).toBe(3);
  });

  it('round-trips a multi-studio project via projectFileText and createJobFromFile preserving activeStudioId', async () => {
    const empty = await createDesignJob('Project Export');
    const studio1Id = activeStudioOf(empty.design!).id;
    const doc1 = { ...createPlateDocument({ name: 'Bracket', width: 90, height: 50 }), id: studio1Id };
    const s1 = await renamePartStudio(await saveDesignDraft(empty, doc1), studio1Id, 'Bracket');
    const { job: s2, studio: studio2 } = await addPartStudio(s1, 'Spacer');
    const doc2 = { ...createPlateDocument({ name: 'Spacer', width: 60, height: 40 }), id: studio2.id };
    const both = await saveDesignDraft(s2, doc2);

    const text = projectFileText(both.name, both.design!);
    const imported = await createJobFromFile(new File([text], designFileName({ name: both.name })));
    expect(imported.design!.studios).toHaveLength(2);
    expect(imported.design!.studios.map(s => s.name)).toEqual(['Bracket', 'Spacer']);
    expect(imported.design!.activeStudioId).toBe(studio2.id);
  });
});
