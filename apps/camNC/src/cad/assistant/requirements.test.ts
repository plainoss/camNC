import { createCadDocument, createPlateDocument, setCadFolderSuppressed } from '@wbcnc/cad';
import { editCad, inspectCadDocument } from '@wbcnc/cad-script';
import { cadProposal } from '@wbcnc/cad-editor/proposal';
import { expect, it } from 'vitest';
import { checkAssistantRequirements, validateAssistantRequirements } from './requirements';
import { bindProposalRequirements, confirmRequirements, readRequirements, requirementProposalRefusal } from './requirementStore';

it('checks trusted measured geometry independently of script expectations', async () => {
  const base = createPlateDocument();
  const checked = await editCad(
    base,
    d => {
      const tray = d.newPart('Tray', { thickness: 40 });
      tray.profile.rect({ at: [0, 0], w: 280, h: 190 });
      const pocket = tray.sketchOn('top');
      pocket.rect({ at: [18, 18], w: 244, h: 154 });
      tray.cut(pocket.regionAt(100, 100), { depth: 30 });
      tray.expect({ size: [280, 190] });
    },
    { toolpaths: false }
  );
  expect(checked.ok).toBe(true);
  const requirements = {
    part: 'Tray',
    width: 280,
    height: 190,
    thickness: 40,
    pocketDepth: 30,
    minimumFloor: 10,
    minimumWall: 18,
    holeCount: 0,
    pocketCount: 1,
  };
  expect(checkAssistantRequirements(requirements, base, checked.document, checked.report, checked.parts).ok).toBe(true);
  const wrong = checkAssistantRequirements(
    { ...requirements, width: 300, minimumWall: 20 },
    base,
    checked.document,
    checked.report,
    checked.parts
  );
  expect(wrong.ok).toBe(false);
  expect(wrong.checks.filter(check => !check.passed).map(check => check.requirement)).toEqual(['width', 'minimumWall']);
  expect(checkAssistantRequirements({ width: 280 }, base, checked.document, checked.report, checked.parts).ok).toBe(false);
});

it('refuses removed existing identities and malformed or unsupported requirements', () => {
  const base = createPlateDocument();
  const candidate = structuredClone(base);
  candidate.parts = [];
  const result = checkAssistantRequirements(
    { preserveExistingIds: true },
    base,
    candidate,
    { ok: true, status: 'solved', errors: [], warnings: [], parts: [] },
    []
  );
  expect(result.ok).toBe(false);
  expect(() => validateAssistantRequirements({ width: NaN })).toThrow();
  expect(() => validateAssistantRequirements({ holeCount: 1.5 })).toThrow();
  expect(() => validateAssistantRequirements({ tolerance: 100 } as never)).toThrow(/Unknown/);
});

it('invalidates an already reviewed proposal when confirmed requirements change', () => {
  const base = createPlateDocument();
  const confirmed = confirmRequirements(base.id, { width: 280 });
  const proposal = cadProposal(base, base);
  bindProposalRequirements(proposal, confirmed.revision);
  expect(requirementProposalRefusal(proposal)).toBeUndefined();
  confirmRequirements(base.id, { width: 280 });
  expect(readRequirements(base.id).revision).toBe(confirmed.revision);
  confirmRequirements(base.id, { width: 300 });
  expect(requirementProposalRefusal(proposal)).toMatch(/requirements changed/);
  expect(requirementProposalRefusal(cadProposal(base, base))).toBeUndefined();
});

it('canonicalizes cleared optional fields without retaining an active empty contract', () => {
  const base = createPlateDocument();
  confirmRequirements(base.id, { width: 280 });
  const cleared = confirmRequirements(base.id, { width: undefined, preserveExistingIds: undefined });
  expect(cleared.requirements).toEqual({});
  expect(confirmRequirements(base.id, {}).revision).toBe(cleared.revision);
});

it('checks board thickness across every outlined part of a multi-part assembly without requiring a single part', async () => {
  const emptyBase = createCadDocument();
  const base = (
    await editCad(
      emptyBase,
      d => {
        d.newPart('Part 1', { thickness: 18 });
      },
      { toolpaths: false }
    )
  ).document;
  const checked = await editCad(
    base,
    d => {
      d.folder('Dollhouse bed', f => {
        f.variable('board', '3mm');
        const head = f.newPart('Headboard', { thickness: 'board' });
        head.profile.rect({ at: [0, 0], w: 60, h: 50 });
        head.drawOn('front', { offset: '-board' });

        const foot = f.newPart('Footboard', { thickness: 'board' });
        foot.profile.rect({ at: [0, 0], w: 60, h: 30 });
        foot.drawOn('front', { offset: '-100mm' });

        const left = f.newPart('Left rail', { thickness: 'board' });
        left.profile.rect({ at: ['board', 8], w: 94, h: 12 });
        left.drawOn('right', { offset: 6 });

        const right = f.newPart('Right rail', { thickness: 'board' });
        right.profile.rect({ at: ['board', 8], w: 94, h: 12 });
        right.drawOn('right', { offset: 51 });

        const bedBase = f.newPart('Base', { thickness: 'board' });
        bedBase.profile.rect({ at: [0, 'board'], w: 60, h: 94 });
        bedBase.drawOn('top', { offset: 20 });
      });
    },
    { toolpaths: false }
  );
  expect(checked.ok).toBe(true);
  // Empty starter Part 1 has no outline and is ignored; all 5 outlined boards are 3 mm thick.
  const brief = { assemblyWidth: 60, assemblyDepth: 100, assemblyHeight: 50, thickness: 3 };
  const passed = checkAssistantRequirements(brief, base, checked.document, checked.report, checked.parts);
  expect(passed.ok).toBe(true);
  expect(passed.checks.every(check => check.passed)).toBe(true);

  // Single-part outline requirements without a target still require an unambiguous part and name the field.
  const ambiguous = checkAssistantRequirements({ width: 60, thickness: 3 }, base, checked.document, checked.report, checked.parts);
  expect(ambiguous.ok).toBe(false);
  const targetCheck = ambiguous.checks.find(check => !check.passed);
  expect(targetCheck?.requirement).toBe('target');
  expect(targetCheck?.message).toContain('width');
  expect(targetCheck?.message).toContain('assemblyWidth');

  // A multi-part design where one outlined board has the wrong thickness fails thickness clearly, not target.
  const mixed = await editCad(
    base,
    d => {
      d.folder('A', f => f.newPart('Panel', { thickness: 3 }).profile.rect({ at: [0, 0], w: 60, h: 50 }));
      d.folder('B', f => f.newPart('Panel', { thickness: 18 }).profile.rect({ at: [80, 0], w: 60, h: 50 }));
      d.folder('C', f => f.newPart('Panel', { thickness: 6 }).profile.rect({ at: [160, 0], w: 60, h: 50 }));
    },
    { toolpaths: false }
  );
  expect(mixed.ok).toBe(true);
  const failed = checkAssistantRequirements({ thickness: 3 }, base, mixed.document, mixed.report, mixed.parts);
  expect(failed.ok).toBe(false);
  expect(failed.checks).toHaveLength(1);
  expect(failed.checks[0]).toMatchObject({
    requirement: 'thickness',
    passed: false,
    expected: 3,
    actual: [
      { part: 'Panel', thickness: 18 },
      { part: 'Panel', thickness: 6 },
    ],
  });
  expect(failed.checks[0]!.message).toContain('18 mm');
  expect(failed.checks[0]!.message).toContain('6 mm');
  // Duplicate part names across folders include their report handles so the mismatch is unambiguous.
  expect(failed.checks[0]!.message).toMatch(/Panel \[[0-9a-f]+\]: 18 mm/);
  expect(failed.checks[0]!.message).toMatch(/Panel \[[0-9a-f]+\]: 6 mm/);

  // An explicit part target still checks only that part's thickness.
  const named = await editCad(
    base,
    d => {
      d.newPart('Headboard', { thickness: 3 }).profile.rect({ at: [0, 0], w: 60, h: 50 });
      d.newPart('Footboard', { thickness: 6 }).profile.rect({ at: [80, 0], w: 60, h: 30 });
    },
    { toolpaths: false }
  );
  expect(checkAssistantRequirements({ part: 'Headboard', thickness: 3 }, base, named.document, named.report, named.parts).ok).toBe(true);

  // Zero outlined parts fails thickness cleanly (both an empty document and one with only an empty sketch).
  const emptyDoc = await inspectCadDocument(emptyBase, new Map(), { toolpaths: false });
  const empty = checkAssistantRequirements({ thickness: 3 }, emptyBase, emptyDoc.document, emptyDoc.report, emptyDoc.parts);
  expect(empty.ok).toBe(false);
  expect(empty.checks[0]).toMatchObject({ requirement: 'thickness', passed: false, expected: 3, actual: null });

  const blankPart = await inspectCadDocument(base, new Map(), { toolpaths: false });
  const unoutlined = checkAssistantRequirements({ thickness: 3 }, base, blankPart.document, blankPart.report, blankPart.parts);
  expect(unoutlined.ok).toBe(false);
  expect(unoutlined.checks[0]).toMatchObject({ requirement: 'thickness', passed: false, expected: 3, actual: null });
});

it('ignores suppressed parts, suppressed folders, unextruded sketches, remove steps and consumed tools for multi-part thickness', async () => {
  const base = createCadDocument();
  const built = await editCad(
    base,
    d => {
      d.folder('Bed', f => {
        const head = f.newPart('Headboard', { thickness: 3 });
        head.profile.rect({ at: [0, 0], w: 60, h: 50 });
        head.drawOn('front', { offset: 0, inward: true });
        const foot = f.newPart('Footboard', { thickness: 3 });
        foot.profile.rect({ at: [0, 0], w: 60, h: 30 });
        foot.drawOn('front', { offset: '-97mm', inward: true });
        const cutout = f.newPart('Arch cutout', { thickness: 10 });
        cutout.profile.rect({ at: [20, 20], w: 20, h: 20 });
        cutout.drawOn('front', { offset: '3mm', inward: true });
        f.cutParts(head, { with: cutout });
      });
      d.folder('Archived', f => {
        const old = f.newPart('Old board', { thickness: 18 });
        old.profile.rect({ at: [200, 0], w: 60, h: 50 });
        old.drawOn('top', { offset: 0 });
      });
      const inactive = d.newPart('Suppressed board', { thickness: 24 });
      inactive.profile.rect({ at: [300, 0], w: 60, h: 50 });
      const guideSketch = d.newPart('Layout sketch', { thickness: 18 });
      guideSketch.profile.rect({ at: [400, 0], w: 60, h: 50 });
    },
    { toolpaths: false }
  );
  expect(built.ok).toBe(true);
  let doc = structuredClone(built.document);
  doc.partCuts![0]!.consumeTools = true;
  const archived = doc.folders!.find(folder => folder.name === 'Archived')!;
  const suppressedFolder = setCadFolderSuppressed(doc, archived.id, true);
  if ('error' in suppressedFolder) throw new Error(suppressedFolder.error);
  doc = suppressedFolder.document;
  doc.parts.find(part => part.name === 'Suppressed board')!.suppressed = true;
  doc.parts.find(part => part.name === 'Layout sketch')!.extrude = false;
  const inspected = await inspectCadDocument(doc, new Map(), { toolpaths: false });
  expect(inspected.report.ok).toBe(true);

  const result = checkAssistantRequirements({ thickness: 3 }, base, inspected.document, inspected.report, inspected.parts);
  expect(result.ok).toBe(true);
  expect(result.checks).toEqual([{ requirement: 'thickness', passed: true, expected: 3, actual: 3 }]);

  // If every active board is suppressed, thickness fails cleanly instead of reading suppressed boards.
  const allOff = structuredClone(inspected.document);
  for (const part of allOff.parts)
    if (part.name === 'Headboard' || part.name === 'Footboard' || part.name === 'Arch cutout') part.suppressed = true;
  const noneActive = await inspectCadDocument(allOff, new Map(), { toolpaths: false });
  const failed = checkAssistantRequirements({ thickness: 3 }, base, noneActive.document, noneActive.report, noneActive.parts);
  expect(failed.ok).toBe(false);
  expect(failed.checks[0]).toMatchObject({ requirement: 'thickness', passed: false, expected: 3, actual: null });
});
