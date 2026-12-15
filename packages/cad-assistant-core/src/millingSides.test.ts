import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createCadDocument, parseCadDocument } from '@wbcnc/cad';
import {
  cupboard,
  design,
  editCad,
  editCadProject,
  frameStool,
  inspectCadDocument,
  isCadProjectScript,
  panelChair,
  project,
  stepStool,
  type CadProjectScriptDescriptor,
  type CadReport,
  type CadScript,
} from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import { assistantExamples } from './examples';
import { evaluateMillingSides, findTwoSidedParts, partNeedsTwoSidedMilling, singleSidedMillingCheck } from './millingSides';
import type { ConversationMessageLike } from './userPreferences';

const goldenDesignsDir = new URL('../../cad-script/fixtures/designs/', import.meta.url);

const squareLoop = [
  { x: 0, y: 0 },
  { x: 100, y: 0 },
  { x: 100, y: 100 },
  { x: 0, y: 100 },
];

function compileExampleScript(source: string): CadScript | CadProjectScriptDescriptor {
  const cleaned = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^\s*import\s*\{([^}]+)\}\s*from\s*['"]@wbcnc\/cad-script['"];?\s*/gm, '')
    .replace(/^\s*export\s*\{[^}]+\}\s*from\s*['"]@wbcnc\/cad-script['"];?\s*/gm, '')
    .replace(/^\s*export\s+default\s+/m, '')
    .replace(/:\s*string\b/g, '')
    .replace(/:\s*boolean\b/g, '')
    .replace(/\s+as\s+const\b/g, '')
    .trim()
    .replace(/;\s*$/, '');
  const wrapped = `(function(design, project, cupboard, stepStool, frameStool, panelChair) {\nreturn (\n${cleaned}\n);\n})`;
  const fn = vm.runInNewContext(wrapped, { Math, Number, String, Array, Object, Boolean, JSON }, { timeout: 5000 });
  return fn(design, project, cupboard, stepStool, frameStool, panelChair) as CadScript | CadProjectScriptDescriptor;
}

const makeCut = (id: string, side: 'top' | 'underside', to: number, through = false) => ({
  id,
  regionId: 'r',
  side,
  from: 0,
  to,
  through,
  outline: squareLoop,
  islands: [] as (typeof squareLoop)[],
});

const makeRound = (side: 'top' | 'underside', chamfer?: true) => ({
  filletId: 'f',
  loopId: 'o',
  side,
  at: 0,
  radius: 3,
  material: 'inside' as const,
  points: squareLoop,
  ...(chamfer && { chamfer }),
});

describe('partNeedsTwoSidedMilling', () => {
  it('treats outline-only, top-only, through-only, and underside-only parts as single-sided', () => {
    expect(partNeedsTwoSidedMilling({ cuts: [] })).toBe(false);
    expect(partNeedsTwoSidedMilling({ cuts: [makeCut('top1', 'top', 6)] })).toBe(false);
    // Through-cuts (from === 0) machine from whichever face is up.
    expect(partNeedsTwoSidedMilling({ cuts: [makeCut('t1', 'top', 18, true), makeCut('u1', 'underside', 18, true)] })).toBe(false);
    // Underside-only blind cuts (e.g. seat pilot holes or underside table leg mortises) lay underside-up in camNC.
    expect(partNeedsTwoSidedMilling({ cuts: [makeCut('u1', 'underside', 8)] })).toBe(false);
    // Non-machined chamfers do not force a second setup by themselves.
    expect(partNeedsTwoSidedMilling({ cuts: [makeCut('u1', 'underside', 8)], rounds: [makeRound('top', true)] })).toBe(false);
  });

  it('detects two-sided milling when non-through cuts or machined roundovers appear on both faces', () => {
    expect(partNeedsTwoSidedMilling({ cuts: [makeCut('t1', 'top', 6), makeCut('u1', 'underside', 6)] })).toBe(true);
    expect(partNeedsTwoSidedMilling({ cuts: [makeCut('u1', 'underside', 6)], rounds: [makeRound('top')] })).toBe(true);
    expect(partNeedsTwoSidedMilling({ cuts: [], rounds: [makeRound('top'), makeRound('underside')] })).toBe(true);
  });
});

describe('evaluateMillingSides on real CAD designs', () => {
  it('blocks unrequested two-sided milling by default and accepts it once requested or confirmed', async () => {
    const built = await editCad(
      createCadDocument(),
      d => {
        const divider = d.newPart('Divider', { thickness: 18 });
        divider.profile.rect({ at: [0, 0], w: 300, h: 200 });
        const top = divider.sketchOn('top');
        top.rect({ at: [50, 50], w: 100, h: 20 });
        divider.cut(top.regionAt(100, 60), { depth: 6 });
        const under = divider.sketchOn('underside');
        under.rect({ at: [-150, 120], w: 100, h: 20 });
        divider.cut(under.regionAt(-100, 130), { depth: 6 });
      },
      { toolpaths: false }
    );
    expect(built.ok).toBe(true);

    const blocked = evaluateMillingSides({
      document: built.document,
      parts: built.parts,
      report: built.report,
      requests: ['Build a shelf divider.'],
    });
    expect(blocked.twoSidedParts).toEqual(['Divider']);
    expect(blocked.check).toMatchObject({ requirement: 'single-sided milling', passed: false, actual: ['Divider'] });
    expect(blocked.check?.message).toMatch(/ask_user|Question:/);
    expect(blocked.warning?.code).toBe('two-sided-milling');

    // Explicit user request accepts two-sided milling cleanly with a non-blocking reminder.
    const explicit = evaluateMillingSides({
      document: built.document,
      parts: built.parts,
      report: built.report,
      requests: ['Build a divider with blind dados on both faces (two-sided milling is fine).'],
    });
    expect(explicit.check).toBeUndefined();
    expect(explicit.twoSidedParts).toEqual(['Divider']);
    expect(explicit.warning).toMatchObject({ code: 'two-sided-milling', part: 'Divider' });

    // Affirmative conversation reply to an assistant question also accepts two-sided milling.
    const messages: ConversationMessageLike[] = [
      { role: 'user', text: 'Build a shelf divider.' },
      {
        role: 'assistant',
        text: '',
        calls: [{ name: 'ask_user', arguments: { question: 'Is flipping the board for two-sided milling acceptable?' } }],
      },
      { role: 'user', text: 'Yes' },
    ];
    const confirmed = evaluateMillingSides({
      document: built.document,
      parts: built.parts,
      report: built.report,
      requests: ['Build a shelf divider.', 'Yes'],
      messages,
    });
    expect(confirmed.check).toBeUndefined();
    expect(confirmed.warning?.code).toBe('two-sided-milling');
  });

  it('allows underside-only parts (single-sided upside-down) and all built-in patterns/examples with zero two-sided blocks', async () => {
    const undersideOnly = await editCad(
      createCadDocument(),
      d => {
        const seat = d.newPart('Tabletop', { thickness: 18 });
        seat.profile.rect({ at: [0, 0], w: 400, h: 300 });
        const under = seat.sketchOn('underside');
        under.rect({ at: [-100, 40], w: 40, h: 20 });
        seat.cut(under.regionAt(-80, 50), { depth: 10 });
      },
      { toolpaths: false }
    );
    expect(undersideOnly.ok).toBe(true);
    expect(
      evaluateMillingSides({
        document: undersideOnly.document,
        parts: undersideOnly.parts,
        report: undersideOnly.report,
        requests: ['Build a tabletop with underside mortises.'],
      })
    ).toEqual({ twoSidedParts: [] });

    for (const [label, pattern] of [
      ['cupboard', cupboard()],
      ['stepStool', stepStool()],
      ['frameStool', frameStool()],
      ['panelChair', panelChair()],
    ] as const) {
      const built = await editCad(createCadDocument(), pattern, { toolpaths: false });
      expect(
        singleSidedMillingCheck({ document: built.document, parts: built.parts, report: built.report }),
        `built-in pattern ${label}`
      ).toBeUndefined();
    }

    // Explicit single-sided-only request blocks even a construction-plan pattern like frameStool so the user gets single-sided parts.
    const stool = await editCad(createCadDocument(), frameStool(), { toolpaths: false });
    const stoolDefault = evaluateMillingSides({
      document: stool.document,
      parts: stool.parts,
      report: stool.report,
      requests: ['Build a 650 mm bar stool.'],
    });
    expect(stoolDefault.check).toBeUndefined();
    expect(stoolDefault.warning?.code).toBe('two-sided-milling');

    const stoolSingleSidedOnly = evaluateMillingSides({
      document: stool.document,
      parts: stool.parts,
      report: stool.report,
      requests: ['Build a 650 mm bar stool, single-sided only (no flipping).'],
    });
    expect(stoolSingleSidedOnly.check?.passed).toBe(false);
    // When user already demanded single-sided only, don't tell the assistant to ask about flipping again.
    expect(stoolSingleSidedOnly.check?.message).toMatch(/explicitly requested single-sided milling only/i);
    expect(stoolSingleSidedOnly.check?.message).not.toMatch(/ask the user/i);

    // Medium #9: explicitly switching to frameStool on a later turn supersedes the earlier single-sided-only constraint.
    const stoolSwitchedBack = evaluateMillingSides({
      document: stool.document,
      parts: stool.parts,
      report: stool.report,
      requests: ['Build a 650 mm bar stool, single-sided only (no flipping).', 'Actually, switch to frameStool.'],
    });
    expect(stoolSwitchedBack.check).toBeUndefined();
    expect(stoolSwitchedBack.warning?.code).toBe('two-sided-milling');

    // Minor #3: an unplanned plain copy of a two-sided construction member must STILL be blocked even though the base member is planned.
    const stoolWithUnplannedPlainCopy = structuredClone(stool.document);
    const plannedTwoSidedPart = stoolWithUnplannedPlainCopy.parts.find(part => stoolDefault.twoSidedParts.includes(part.name));
    expect(plannedTwoSidedPart).toBeDefined();
    plannedTwoSidedPart!.copies = [
      ...(plannedTwoSidedPart!.copies ?? []),
      { id: 'unplanned-plain-copy', placement: { position: [900, 0, 0], rotation: [0, 0, 0, 1] } },
    ];
    const unplannedCopyEval = evaluateMillingSides({
      document: stoolWithUnplannedPlainCopy,
      parts: stool.parts,
      report: stool.report,
      requests: ['Build a 650 mm bar stool.'],
    });
    expect(unplannedCopyEval.check?.passed).toBe(false);
    expect(unplannedCopyEval.check?.actual).toHaveLength(1);

    // Name collision with a construction member must NOT exempt an unplanned two-sided part in another folder.
    const stoolWithCustomCollision = await editCad(
      stool.document,
      d => {
        d.folder('Custom', f => {
          const leg = f.newPart('Leg core', { thickness: 18 });
          leg.profile.rect({ at: [1000, 0], w: 200, h: 120 });
          const top = leg.sketchOn('top');
          top.rect({ at: [1020, 20], w: 50, h: 30 });
          leg.cut(top.regionAt(1045, 35), { depth: 6 });
          const under = leg.sketchOn('underside');
          under.rect({ at: [-1150, 60], w: 50, h: 30 });
          leg.cut(under.regionAt(-1125, 75), { depth: 6 });
        });
      },
      { toolpaths: false }
    );
    const collisionCheck = evaluateMillingSides({
      base: stool.document,
      document: stoolWithCustomCollision.document,
      parts: stoolWithCustomCollision.parts,
      report: stoolWithCustomCollision.report,
      requests: ['Add a custom divider board.'],
    });
    expect(collisionCheck.check).toMatchObject({ requirement: 'single-sided milling', passed: false, actual: ['Leg core'] });

    for (const [name, source] of Object.entries(assistantExamples)) {
      const compiled = compileExampleScript(source);
      if (isCadProjectScript(compiled)) {
        const built = await editCadProject(null, compiled, { toolpaths: false });
        expect(built.ok, `assistantExample ${name}`).toBe(true);
        expect(built.studios.length, `assistantExample ${name}`).toBeGreaterThan(0);
        for (const studio of built.studios) {
          expect(
            singleSidedMillingCheck({ document: studio.result.document, parts: studio.result.parts, report: studio.result.report }),
            `assistantExample ${name} (${studio.name})`
          ).toBeUndefined();
        }
        continue;
      }
      const built = await editCad(createCadDocument(), compiled, { toolpaths: false });
      expect(
        singleSidedMillingCheck({ document: built.document, parts: built.parts, report: built.report }),
        `assistantExample ${name}`
      ).toBeUndefined();
    }
  }, 60_000);

  it('is diff-scoped: editing beside an existing two-sided fixture does not block, while turning a single-sided part two-sided does', async () => {
    const existingTwoSided = parseCadDocument(JSON.parse(await readFile(new URL('stool-two-sided-joints.json', goldenDesignsDir), 'utf8')));
    const inspectedBase = await inspectCadDocument(existingTwoSided, new Map(), { toolpaths: false });
    // Confirm the fixture itself really is two-sided on Large seat.
    expect(findTwoSidedParts({ document: inspectedBase.document, parts: inspectedBase.parts, report: inspectedBase.report })).toContain(
      'Large seat'
    );

    // Adding an unrelated single-sided plate beside it does not falsely block.
    const editedBeside = await editCad(
      existingTwoSided,
      d => {
        d.folder('Coaster', f => {
          const p = f.newPart('Coaster', { thickness: 12 });
          p.profile.rect({ at: [1500, 0], w: 90, h: 90 });
          p.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    expect(
      singleSidedMillingCheck({
        base: existingTwoSided,
        document: editedBeside.document,
        parts: editedBeside.parts,
        report: editedBeside.report,
        requests: ['Add a coaster beside the stool.'],
      })
    ).toBeUndefined();

    // Turning an existing single-sided part into a two-sided part DOES block.
    const singleBase = await editCad(
      createCadDocument(),
      d => {
        const plate = d.newPart('Plate', { thickness: 18 });
        plate.profile.rect({ at: [0, 0], w: 200, h: 150 });
        const top = plate.sketchOn('top');
        top.rect({ at: [20, 20], w: 60, h: 40 });
        plate.cut(top.regionAt(50, 40), { depth: 6 });
      },
      { toolpaths: false }
    );
    const turnedTwoSided = await editCad(
      singleBase.document,
      d => {
        const plate = d.part('Plate');
        const under = plate.sketchOn('underside');
        under.rect({ at: [-140, 80], w: 50, h: 30 });
        plate.cut(under.regionAt(-115, 95), { depth: 6 });
      },
      { toolpaths: false }
    );
    expect(
      singleSidedMillingCheck({
        base: singleBase.document,
        document: turnedTwoSided.document,
        parts: turnedTwoSided.parts,
        report: turnedTwoSided.report,
        requests: ['Add a pocket on the back too.'],
      })
    ).toMatchObject({ requirement: 'single-sided milling', passed: false, actual: ['Plate'] });
  }, 60_000);

  it('falls back to report metadata without concatenating base and copy cuts, and keys base parts by partId', async () => {
    const doc = createCadDocument();
    const report: CadReport = {
      ok: true,
      status: 'valid',
      errors: [],
      warnings: [],
      parts: [
        {
          name: 'Panel',
          thickness: 18,
          cuts: [],
          sketches: [],
          cam: { pockets: 1, throughHoles: 0, undersidePockets: 1 },
        },
        {
          name: 'Seat',
          thickness: 18,
          cuts: [],
          sketches: [],
          cam: { pockets: 0, throughHoles: 0, undersidePockets: 4 },
        },
        {
          name: 'Leg',
          thickness: 18,
          cuts: [{ ref: 'top-pocket', side: 'top', from: 0, to: 6, through: false, at: [10, 10], size: [40, 20] }],
          sketches: [],
          copyFeatures: [
            {
              // Medium #5: underside-only copy of a top-pocket base (complete cut list) is single-sided!
              ref: 'leg:copy1',
              name: 'Leg 2',
              cuts: [{ ref: 'under-pocket', side: 'underside', from: 0, to: 6, through: false, at: [10, 60], size: [40, 20] }],
            },
            {
              // A copy whose own cut list has both top and underside cuts IS two-sided.
              ref: 'leg:copy2',
              name: 'Leg 3',
              cuts: [
                { ref: 'copy-top', side: 'top', from: 0, to: 6, through: false, at: [10, 10], size: [40, 20] },
                { ref: 'copy-under', side: 'underside', from: 0, to: 6, through: false, at: [10, 60], size: [40, 20] },
              ],
            },
          ],
        },
      ],
    };
    const res = evaluateMillingSides({ document: doc, report, requests: ['Build a cabinet.'] });
    expect(res.twoSidedParts).toEqual(['Panel', 'Leg 3']);
    expect(res.check?.passed).toBe(false);

    // Minor #4: identically named parts across folders do not collide in report-fallback mode.
    const existingTwoSidedBase = await editCad(
      createCadDocument(),
      d => {
        d.folder('Old', f => {
          const panel = f.newPart('Divider', { thickness: 18 });
          panel.profile.rect({ at: [0, 0], w: 200, h: 120 });
          const top = panel.sketchOn('top');
          top.rect({ at: [20, 20], w: 50, h: 20 });
          panel.cut(top.regionAt(45, 30), { depth: 6 });
          const under = panel.sketchOn('underside');
          under.rect({ at: [-150, 70], w: 50, h: 20 });
          panel.cut(under.regionAt(-125, 80), { depth: 6 });
        });
      },
      { toolpaths: false }
    );
    const addedSameName = await editCad(
      existingTwoSidedBase.document,
      d => {
        d.folder('New', f => {
          const panel = f.newPart('Divider', { thickness: 18 });
          panel.profile.rect({ at: [400, 0], w: 200, h: 120 });
          const top = panel.sketchOn('top');
          top.rect({ at: [420, 20], w: 50, h: 20 });
          panel.cut(top.regionAt(445, 30), { depth: 6 });
          const under = panel.sketchOn('underside');
          under.rect({ at: [-550, 70], w: 50, h: 20 });
          panel.cut(under.regionAt(-525, 80), { depth: 6 });
        });
      },
      { toolpaths: false }
    );
    // Omit `parts` to exercise report-fallback keying by partId.
    const fallbackCollision = evaluateMillingSides({
      base: existingTwoSidedBase.document,
      document: addedSameName.document,
      report: addedSameName.report,
      requests: ['Add a second divider.'],
    });
    expect(fallbackCollision.check).toMatchObject({ requirement: 'single-sided milling', passed: false, actual: ['Divider'] });

    // Suppressed folder part before duplicate-named parts shifts report.parts indices relative to document.parts:
    // report-fallback must still key each active Divider to its own partId and catch the newly added one.
    const withSuppressedPrefix = structuredClone(addedSameName.document);
    const suppressedPart = structuredClone(withSuppressedPrefix.parts[0]!);
    suppressedPart.id = 'suppressed-prefix-part';
    suppressedPart.name = 'IgnoredPrefix';
    withSuppressedPrefix.folders = [
      { id: 'suppressed-folder', name: 'Suppressed', partIds: [suppressedPart.id], suppressed: true },
      ...(withSuppressedPrefix.folders ?? []),
    ];
    withSuppressedPrefix.parts = [suppressedPart, ...withSuppressedPrefix.parts];
    const activeOnlyReport: CadReport = {
      ...addedSameName.report,
      parts: addedSameName.report.parts.filter(rp => rp.name === 'Divider'),
    };
    const shiftedFallback = evaluateMillingSides({
      base: existingTwoSidedBase.document,
      document: withSuppressedPrefix,
      report: activeOnlyReport,
      requests: ['Add a second divider.'],
    });
    expect(shiftedFallback.check).toMatchObject({ requirement: 'single-sided milling', passed: false, actual: ['Divider'] });
  });
});
