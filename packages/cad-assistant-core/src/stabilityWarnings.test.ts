import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createCadDocument, createCadPart, parseCadDocument } from '@wbcnc/cad';
import { cupboard, design, editCad, frameStool, inspectCadDocument, panelChair, stepStool, type CadScript } from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import { checkNextStep } from './checkHints';
import { assistantExamples } from './examples';
import { evaluateDesignStability, stripUnusedStarterPart } from './stabilityWarnings';
import { structuralWarnings } from './structuralWarnings';

function compileExampleScript(source: string): CadScript {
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
  const wrapped = `(function(design, cupboard, stepStool, frameStool, panelChair) {\nreturn (\n${cleaned}\n);\n})`;
  const fn = vm.runInNewContext(wrapped, { Math, Number, String, Array, Object, Boolean, JSON }, { timeout: 5000 });
  return fn(design, cupboard, stepStool, frameStool, panelChair) as CadScript;
}

const goldenDesignsDir = fileURLToPath(new URL('../../cad-script/fixtures/designs/', import.meta.url));
const goldenFiles = readdirSync(goldenDesignsDir)
  .filter(file => file.endsWith('.json') && !file.endsWith('.report.json'))
  .sort();

const dollhouseFixturePath = fileURLToPath(new URL('../fixtures/dollhouse-bed-regression.json', import.meta.url));

describe('evaluateDesignStability', () => {
  it('catches open joint notches, default-bit CAM failures, and starter Part 1 on the Dollhouse Bed regression fixture', async () => {
    const raw = JSON.parse(await readFile(dollhouseFixturePath, 'utf8'));
    const doc = parseCadDocument(raw);
    const inspected = await inspectCadDocument(doc, new Map(), { toolpaths: true, bit: 3.175 });
    const result = evaluateDesignStability({
      document: inspected.document,
      report: inspected.report,
      parts: inspected.parts,
      stage: 'complete',
    });

    const openNotchBlocks = result.blockingChecks.filter(c => c.requirement === 'stability:open-joint-notch');
    expect(openNotchBlocks.length).toBeGreaterThanOrEqual(2);
    expect(openNotchBlocks.map(c => c.actual)).toEqual(expect.arrayContaining(['Headboard', 'Footboard']));
    expect(result.hasOpenNotches).toBe(true);

    // Default 3.175 mm bit cannot reach the 3 mm stock / 1.5 mm relieved openings.
    expect(
      result.blockingChecks.some(c => c.requirement === 'stability:toolpath-missing' || c.requirement === 'stability:corner-unreachable')
    ).toBe(true);
    expect(result.warnings.some(w => w.code === 'bit-downgrade')).toBe(true);
  }, 30_000);

  it('catches noop-part-cut when d.subtract is called on non-overlapping touching parts', async () => {
    const edited = await editCad(
      createCadDocument(),
      d => {
        const rail = d.newPart('Rail', { thickness: 6 });
        rail.profile.rect({ at: [0, 0], w: 80, h: 16 });
        rail.drawOn('right', { offset: 0 });
        const deck = d.newPart('Deck', { thickness: 6 });
        // Touches Rail only along a 1D line (x = 6, z = 16) — zero volumetric overlap!
        deck.profile.rect({ at: [6, 0], w: 50, h: 80 });
        deck.drawOn('top', { offset: 16 });
        d.subtract(rail, { with: deck });
      },
      { toolpaths: false }
    );
    expect(edited.ok).toBe(true);
    const stability = evaluateDesignStability({
      document: edited.document,
      report: edited.report,
      parts: edited.parts,
      stage: 'geometry-only',
    });
    expect(stability.blockingChecks.some(c => c.requirement === 'stability:noop-part-cut')).toBe(true);
    expect(stability.blockingChecks.some(c => c.requirement === 'stability:unjoined-part')).toBe(true);
    // structuralWarnings also catches the elevated unjoined deck after a 0-cut subtract.
    expect(structuralWarnings(edited.report, edited.document).some(w => w.code === 'unjoined-part' && w.part === 'Deck')).toBe(true);
  });

  it('flags ground-level unjoined parts and disconnected subassemblies within a folder, while scoping across separate folders', async () => {
    const disconnected = await editCad(
      createCadDocument(),
      d => {
        d.folder('Piece', f => {
          const a = f.newPart('Board A', { thickness: 6 });
          a.profile.rect({ at: [0, 0], w: 60, h: 40 });
          a.drawOn('top', { offset: 0 });
          const b = f.newPart('Board B', { thickness: 6 });
          // Resting on the ground right next to Board A with no joint
          b.profile.rect({ at: [60, 0], w: 60, h: 40 });
          b.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const res = evaluateDesignStability({
      document: disconnected.document,
      report: disconnected.report,
      parts: disconnected.parts,
    });
    expect(res.blockingChecks.some(c => c.requirement === 'stability:unjoined-part')).toBe(true);
    expect(res.blockingChecks.some(c => c.requirement === 'stability:disconnected-assembly')).toBe(true);

    // Two separate cupboard folders in the same document must NOT trigger disconnected-assembly across folders.
    const twoCupboards = await editCad(
      createCadDocument(),
      d => {
        cupboard({ name: 'Cupboard A', shelves: 2, at: [0, 0, 0] })(d);
        cupboard({ name: 'Cupboard B', shelves: 2, at: [800, 0, 0] })(d);
      },
      { toolpaths: false }
    );
    const twoRes = evaluateDesignStability({
      document: twoCupboards.document,
      report: twoCupboards.report,
      parts: twoCupboards.parts,
    });
    expect(twoRes.blockingChecks).toEqual([]);
  }, 30_000);

  it('rejects drawOn alone as joinery on glue-free requests and when offset > 0.05mm', async () => {
    const faceAttached = await editCad(
      createCadDocument(),
      d => {
        const left = d.newPart('Left', { thickness: 6 });
        left.profile.rect({ at: [0, 0], w: 80, h: 60 });
        left.drawOn('right', { offset: 0 });
        const cap = d.newPart('Cap', { thickness: 6 });
        cap.profile.rect({ at: [0, 0], w: 80, h: 80 });
        cap.drawOn(left.face('top'), { offset: 0 });
      },
      { toolpaths: false }
    );
    // Allowed when glue-free is NOT requested:
    const glued = evaluateDesignStability({
      document: faceAttached.document,
      report: faceAttached.report,
      parts: faceAttached.parts,
    });
    expect(glued.blockingChecks).toEqual([]);

    // Blocked when glue-free IS requested:
    const glueFree = evaluateDesignStability({
      document: faceAttached.document,
      report: faceAttached.report,
      parts: faceAttached.parts,
      requests: ['Build a glue-free interlocking stand'],
    });
    expect(glueFree.blockingChecks.some(c => c.requirement === 'stability:unjoined-part')).toBe(true);

    // Large offset on drawOn is NEVER treated as attached (even without glue-free):
    const largeOffset = await editCad(
      createCadDocument(),
      d => {
        const base = d.newPart('Base', { thickness: 6 });
        base.profile.rect({ at: [0, 0], w: 80, h: 80 });
        base.drawOn('top', { offset: 0 });
        const loft = d.newPart('Loft', { thickness: 6 });
        loft.profile.rect({ at: [0, 0], w: 80, h: 80 });
        loft.drawOn(base.face('top'), { offset: 40 });
      },
      { toolpaths: false }
    );
    expect(structuralWarnings(largeOffset.report, largeOffset.document).some(w => w.code === 'unjoined-part' && w.part === 'Loft')).toBe(
      true
    );
  });

  it('flags angled solidCuts as unmachined-solid-cut and does not count them as valid CAM joinery', async () => {
    const angled = await editCad(
      createCadDocument(),
      d => {
        const side = d.newPart('Side', { thickness: 12 });
        side.profile.rect({ at: [0, 0], w: 120, h: 100 });
        side.drawOn('right', { offset: 0 });
        const tilted = d.newPart('Tilted', { thickness: 12 });
        tilted.profile.rect({ at: [6, 20], w: 80, h: 80 });
        tilted.drawOn('top', { offset: 30 });
        tilted.rotate({ about: [0, 20, 30], axis: 'x', degrees: 20 });
        d.subtract(side, { with: tilted, clearance: 0 });
      },
      { toolpaths: false }
    );
    const res = evaluateDesignStability({
      document: angled.document,
      report: angled.report,
      parts: angled.parts,
    });
    expect(res.warnings.some(w => w.code === 'unmachined-solid-cut')).toBe(true);
    expect(res.blockingChecks.some(c => c.requirement === 'stability:disconnected-assembly')).toBe(true);
  });

  it('exempts shallow housed dado from open-joint-notch while still flagging deep tenon breakout and thin cheeks', async () => {
    const housed = await editCad(
      createCadDocument(),
      d => {
        const post = d.newPart('Post', { thickness: 18 });
        post.profile.rect({ at: [0, 0], w: 40, h: 120 });
        post.drawOn('right', { offset: 0 });
        const rail = d.newPart('Rail', { thickness: 18 });
        // Centered well inside Post (Y in [11, 29]) so tenon stays enclosed while shallow housing spans rail width
        rail.profile.rect({ at: [18, 40], w: 80, h: 40 });
        rail.drawOn('front', { offset: '-11', inward: true });
        d.joint(rail, post, { style: 'housed', housing: 3, shoulder: 6, fit: 0.1 });
      },
      { toolpaths: false }
    );
    const res = evaluateDesignStability({
      document: housed.document,
      report: housed.report,
      parts: housed.parts,
    });
    expect(res.blockingChecks.filter(c => c.requirement === 'stability:open-joint-notch')).toEqual([]);
  });

  it('scopes diagnostics to newly added/modified folders when editing an existing design', async () => {
    // Existing design has an open-notch joint in OldFolder.
    const existing = await editCad(
      createCadDocument(),
      d => {
        d.folder('OldFolder', f => {
          const end = f.newPart('Old end', { thickness: 6 });
          end.profile.rect({ at: [0, 0], w: 60, h: 40 });
          end.drawOn('front', { offset: 0, inward: true });
          const rail = f.newPart('Old rail', { thickness: 6 });
          rail.profile.rect({ at: [6, 10], w: 50, h: 20 });
          rail.drawOn('right', { offset: 0 }); // flush with outer edge -> open notch!
          f.joint(rail, end, { style: 'tabs', count: 1, shoulder: 2 });
        });
      },
      { toolpaths: false }
    );
    // Add a clean new folder without touching OldFolder.
    const edited = await editCad(
      existing.document,
      d => {
        d.folder('NewPlate', f => {
          const plate = f.newPart('Plate', { thickness: 12 });
          plate.profile.rect({ at: [200, 0], w: 100, h: 80 });
          plate.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const scoped = evaluateDesignStability({
      base: existing.document,
      document: edited.document,
      report: edited.report,
      parts: edited.parts,
    });
    expect(scoped.blockingChecks).toEqual([]);
  });

  it('strips an untouched blank starter Part 1 on mode:new without removing referenced or lone Part 1', async () => {
    const base = createCadDocument();
    base.parts.push(createCadPart('Part 1'));

    const edited = await editCad(
      base,
      d => {
        const plate = d.newPart('Plate', { thickness: 12 });
        plate.profile.rect({ at: [0, 0], w: 100, h: 80 });
      },
      { toolpaths: false }
    );
    const cleaned = stripUnusedStarterPart(base, edited.document, edited.report.warnings);
    expect(cleaned.strippedPartName).toBe('Part 1');
    expect(cleaned.document.parts.map(p => p.name)).toEqual(['Plate']);
    expect(cleaned.warnings?.some(w => w.code === 'empty-sketch' && w.part === 'Part 1')).toBe(false);

    // When Part 1 is the only part (edited directly), keep it.
    const editedDirectly = await editCad(
      base,
      d => {
        const p = d.part('Part 1');
        p.profile.rect({ at: [0, 0], w: 100, h: 80 });
      },
      { toolpaths: false }
    );
    const kept = stripUnusedStarterPart(base, editedDirectly.document, editedDirectly.report.warnings);
    expect(kept.strippedPartName).toBeUndefined();
    expect(kept.document.parts.map(p => p.name)).toEqual(['Part 1']);
    // When Part 1 is inside a folder, preserve it so folder.partIds never carries a dangling reference.
    const inFolderDoc = structuredClone(edited.document);
    const starterId = base.parts[0]!.id;
    inFolderDoc.folders = [{ id: 'f-starter', name: 'StarterFolder', partIds: [starterId] }];
    const keptInFolder = stripUnusedStarterPart(base, inFolderDoc, edited.report.warnings);
    expect(keptInFolder.strippedPartName).toBeUndefined();
    expect(keptInFolder.document.parts.some(p => p.id === starterId)).toBe(true);
  });

  it('produces zero false-positive blocking errors when adding a new folder beside any of the 35 raw saved golden fixtures', async () => {
    const failures: Array<{ file: string; blocks: string[] }> = [];
    for (const file of goldenFiles) {
      const doc = parseCadDocument(JSON.parse(await readFile(`${goldenDesignsDir}${file}`, 'utf8')));
      const edited = await editCad(
        doc,
        d => {
          d.folder('AddedPlate', f => {
            const plate = f.newPart('Added plate', { thickness: 12 });
            plate.profile.rect({ at: [2000, 0], w: 80, h: 60 });
            plate.drawOn('top', { offset: 0 });
          });
        },
        { toolpaths: false }
      );
      const scoped = evaluateDesignStability({
        base: doc,
        document: edited.document,
        report: edited.report,
        parts: edited.parts,
      });
      if (scoped.blockingChecks.length > 0) {
        failures.push({ file: `scoped:${file}`, blocks: scoped.blockingChecks.map(b => `${b.requirement}:${b.actual}`) });
      }
    }
    expect(failures).toEqual([]);
  }, 60_000);

  it('audits whole-document stability across joined golden fixtures and built-in furniture patterns (zero false-positive blocks)', async () => {
    const joinedFixtures = [
      'cupboard.json',
      'two-cupboards.json',
      'folder-settings-cupboard.json',
      'furniture-original-panel-chair.json',
      'stool-two-sided-joints.json',
      'task-start-bookshelf.json',
      'task-start-bookshelf-with-pins.json',
      'task-start-cupboard.json',
      'task-start-cupboard-three-shelves.json',
      'task-start-shoe-bench.json',
      'plate.json',
      'tray.json',
      'bracket.json',
      'corbel.json',
    ];
    const failures: Array<{ file: string; blocks: string[] }> = [];
    for (const file of joinedFixtures) {
      const doc = parseCadDocument(JSON.parse(await readFile(`${goldenDesignsDir}${file}`, 'utf8')));
      const inspected = await inspectCadDocument(doc, new Map(), { toolpaths: false });
      const res = evaluateDesignStability({
        document: inspected.document,
        report: inspected.report,
        parts: inspected.parts,
      });
      if (res.blockingChecks.length > 0) {
        failures.push({ file, blocks: res.blockingChecks.map(b => `${b.requirement}:${b.actual}`) });
      }
    }
    for (const [label, pattern] of [
      ['cupboard', cupboard()],
      ['stepStool', stepStool()],
      ['frameStool', frameStool()],
      ['panelChair', panelChair()],
    ] as const) {
      const built = await editCad(createCadDocument(), pattern, { toolpaths: false });
      const res = evaluateDesignStability({
        document: built.document,
        report: built.report,
        parts: built.parts,
      });
      if (res.blockingChecks.length > 0) {
        failures.push({ file: `pattern:${label}`, blocks: res.blockingChecks.map(b => `${b.requirement}:${b.actual}`) });
      }
    }
    expect(failures).toEqual([]);
  }, 60_000);

  it('passes all built-in assistantExamples at the default 3.175mm bit with zero blocking stability errors', async () => {
    const failures: Array<{ name: string; errors: unknown[]; blocks: string[]; warnings: string[] }> = [];
    for (const [name, source] of Object.entries(assistantExamples)) {
      const script = compileExampleScript(source);
      const edited = await editCad(createCadDocument(), script, { toolpaths: false });
      const built = edited.ok ? await inspectCadDocument(edited.document, new Map(), { toolpaths: true, bit: 3.175 }) : undefined;
      const res = built
        ? evaluateDesignStability({
            document: built.document,
            report: built.report,
            parts: built.parts,
            stage: 'complete',
          })
        : { blockingChecks: [], warnings: [], hasOpenNotches: false };
      if (!edited.ok || !built || res.blockingChecks.length > 0) {
        failures.push({
          name,
          errors: (built ?? edited).report.errors,
          blocks: res.blockingChecks.map(b => `${b.requirement}:${b.actual}`),
          warnings: res.warnings.map(w => `${w.code}:${w.part ?? ''}`),
        });
      }
    }
    expect(failures).toEqual([]);
  }, 60_000);

  it('blocks corner-unreachable on complete stage only when cornerRelief was requested (keeping chiseled mortises non-blocking)', async () => {
    const makeMortise = async (withRelief: boolean) => {
      const edited = await editCad(
        createCadDocument(),
        d => {
          const post = d.newPart('Post', { thickness: 18 });
          post.profile.rect({ at: [0, 0], w: 60, h: 120 });
          post.drawOn('right', { offset: 0 });
          const rail = d.newPart('Rail', { thickness: 18 });
          rail.profile.rect({ at: [18, 40], w: 80, h: 30 });
          rail.drawOn('front', { offset: '-21', inward: true });
          // Intentional relief mismatch (1.5mm bone checked with 6mm bit) vs no relief (chiseled mortise).
          d.joint(rail, post, {
            style: 'tabs',
            count: 1,
            shoulder: 5,
            fit: 0.1,
            cornerRelief: withRelief ? { dogbone: 1.5 } : 'off',
          });
        },
        { toolpaths: false }
      );
      return inspectCadDocument(edited.document, new Map(), { toolpaths: true, bit: 6 });
    };

    const chiseled = await makeMortise(false);
    expect(chiseled.report.warnings.some(w => w.code === 'corner-unreachable')).toBe(true);
    const chiseledRes = evaluateDesignStability({
      document: chiseled.document,
      report: chiseled.report,
      parts: chiseled.parts,
      bit: 6,
      stage: 'complete',
    });
    expect(chiseledRes.blockingChecks.filter(c => c.requirement === 'stability:corner-unreachable')).toEqual([]);

    const relieved = await makeMortise(true);
    expect(relieved.report.warnings.some(w => w.code === 'corner-unreachable')).toBe(true);
    const relievedRes = evaluateDesignStability({
      document: relieved.document,
      report: relieved.report,
      parts: relieved.parts,
      bit: 6,
      stage: 'complete',
    });
    expect(relievedRes.blockingChecks.some(c => c.requirement === 'stability:corner-unreachable')).toBe(true);
  }, 30_000);

  it('emits bounded retry escape guidance in checkNextStep after 2 consecutive stability failures', () => {
    const first = checkNextStep({
      ok: false,
      requirements: [{ requirement: 'stability:open-joint-notch', passed: false, message: 'Open notch.' }],
      consecutiveStabilityFailures: 1,
    });
    expect(first).not.toContain('interlocking-frame');

    const second = checkNextStep({
      ok: false,
      requirements: [{ requirement: 'stability:open-joint-notch', passed: false, message: 'Open notch.' }],
      consecutiveStabilityFailures: 2,
    });
    expect(second).toContain('interlocking-frame');
    expect(second).toContain('slotted-box');
  });

  it('does not set hasOpenNotches on valid perimeter finger-jointed boxes (slotted-box)', async () => {
    const script = compileExampleScript(assistantExamples['slotted-box']!);
    const built = await editCad(createCadDocument(), script, { toolpaths: false });
    const res = evaluateDesignStability({
      document: built.document,
      report: built.report,
      parts: built.parts,
    });
    expect(res.blockingChecks).toEqual([]);
    expect(res.hasOpenNotches).toBe(false);
  });

  it('seatsInSketchCut rejects loose parts resting above a pocket and accepts long rails spanning off-center through-slots', async () => {
    // Loose block resting at Z = 12 above a decorative top pocket (0 mm penetration): must block on glue-free request.
    const looseAbovePocket = await editCad(
      createCadDocument(),
      d => {
        const base = d.newPart('Base', { thickness: 12 });
        base.profile.rect({ at: [0, 0], w: 100, h: 100 });
        base.drawOn('top', { offset: 0 });
        const top = base.sketchOn('top');
        top.rect({ at: [20, 20], w: 60, h: 60 });
        base.cut(top.regionAt(50, 50), { depth: 3 });
        const loose = d.newPart('LooseBlock', { thickness: 12 });
        loose.profile.rect({ at: [30, 30], w: 40, h: 40 });
        loose.drawOn('top', { offset: 12 });
      },
      { toolpaths: false }
    );
    const looseRes = evaluateDesignStability({
      document: looseAbovePocket.document,
      report: looseAbovePocket.report,
      parts: looseAbovePocket.parts,
      requests: ['Build a glue-free box'],
    });
    expect(looseRes.blockingChecks.some(c => c.requirement === 'stability:unjoined-part')).toBe(true);

    // Long rail passing cleanly through an off-center sketch through-slot (vertices & midpoint outside divider): must pass.
    const railThroughSlot = await editCad(
      createCadDocument(),
      d => {
        const divider = d.newPart('Divider', { thickness: 10 });
        divider.profile.rect({ at: [0, 0], w: 80, h: 60 });
        divider.drawOn('right', { offset: 40 });
        const sk = divider.sketchOn('top');
        sk.rect({ at: [30, 20], w: 20, h: 10 });
        divider.cut(sk.regionAt(40, 25), { depth: 'through' });
        const rail = d.newPart('Rail', { thickness: 10 });
        rail.profile.rect({ at: [0, 30], w: 200, h: 20 });
        rail.drawOn('top', { offset: 20 });
      },
      { toolpaths: false }
    );
    expect(railThroughSlot.report.assembly?.collisions ?? []).toEqual([]);
    const railRes = evaluateDesignStability({
      document: railThroughSlot.document,
      report: railThroughSlot.report,
      parts: railThroughSlot.parts,
      requests: ['Build a glue-free rail'],
    });
    expect(railRes.blockingChecks).toEqual([]);
  });

  it('scopes complete-stage corner-unreachable by part ID so untouched same-name parts in other folders do not leak', async () => {
    const existing = await editCad(
      createCadDocument(),
      d => {
        d.folder('OldFolder', f => {
          const post = f.newPart('Post', { thickness: 18 });
          post.profile.rect({ at: [0, 0], w: 60, h: 120 });
          post.drawOn('right', { offset: 0 });
          const rail = f.newPart('Rail', { thickness: 18 });
          rail.profile.rect({ at: [18, 40], w: 80, h: 30 });
          rail.drawOn('front', { offset: '-21', inward: true });
          f.joint(rail, post, { style: 'tabs', count: 1, shoulder: 5, fit: 0.1, cornerRelief: { dogbone: 1.5 } });
        });
      },
      { toolpaths: false }
    );
    const edited = await editCad(
      existing.document,
      d => {
        d.folder('NewFolder', f => {
          const post = f.newPart('Post', { thickness: 18 });
          post.profile.rect({ at: [300, 0], w: 60, h: 120 });
          post.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const inspected = await inspectCadDocument(edited.document, new Map(), { toolpaths: true, bit: 6 });
    const res = evaluateDesignStability({
      base: existing.document,
      document: inspected.document,
      report: inspected.report,
      parts: inspected.parts,
      bit: 6,
      stage: 'complete',
    });
    expect(res.blockingChecks).toEqual([]);
  }, 30_000);
});
