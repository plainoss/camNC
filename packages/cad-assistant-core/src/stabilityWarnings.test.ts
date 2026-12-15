import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createCadDocument, createCadPart, parseCadDocument } from '@wbcnc/cad';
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
  type CadScript,
} from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import { checkNextStep } from './checkHints';
import { assistantExamples } from './examples';
import { evaluateDesignStability, stripUnusedStarterPart } from './stabilityWarnings';
import { structuralWarnings } from './structuralWarnings';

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

  it('exempts shallow housed dado from open-joint-notch for fit 0.1 and 0.2 while still flagging deep tenon breakout', async () => {
    for (const fit of [0.1, 0.2]) {
      const housed = await editCad(
        createCadDocument(),
        d => {
          const post = d.newPart('Post', { thickness: 18 });
          post.profile.rect({ at: [0, 0], w: 40, h: 120 });
          post.drawOn('right', { offset: 0 });
          const rail = d.newPart('Rail', { thickness: 18 });
          // Spans Post's full Y width [0..40] so the shallow housing breaks both outer edges while the tenon stays inset by shoulder=8.
          rail.profile.rect({ at: [18, 0], w: 80, h: 40 });
          rail.drawOn('top', { offset: 40 });
          d.joint(rail, post, { style: 'housed', housing: 3, shoulder: 8, fit });
        },
        { toolpaths: false }
      );
      expect(housed.ok).toBe(true);
      const postEval = housed.parts.find(p => p.name === 'Post')!;
      // Confirm the shallow housing cut actually reached depth housing + fit (> 3.05) and touched the outer edge.
      expect((postEval.cuts ?? []).some(c => !c.through && c.to > 3.05)).toBe(true);
      const res = evaluateDesignStability({
        document: housed.document,
        report: housed.report,
        parts: housed.parts,
      });
      expect(res.blockingChecks.filter(c => c.requirement === 'stability:open-joint-notch')).toEqual([]);
    }

    // Deep tenon breaking out the outer edge (shoulder: 0) MUST still be blocked.
    const deepBreakout = await editCad(
      createCadDocument(),
      d => {
        const post = d.newPart('Post', { thickness: 18 });
        post.profile.rect({ at: [0, 0], w: 40, h: 120 });
        post.drawOn('right', { offset: 0 });
        const rail = d.newPart('Rail', { thickness: 18 });
        rail.profile.rect({ at: [18, 0], w: 80, h: 40 });
        rail.drawOn('top', { offset: 40 });
        d.joint(rail, post, { style: 'housed', housing: 3, shoulder: 0, fit: 0.1 });
      },
      { toolpaths: false }
    );
    const deepRes = evaluateDesignStability({
      document: deepBreakout.document,
      report: deepBreakout.report,
      parts: deepBreakout.parts,
    });
    expect(deepRes.blockingChecks.some(c => c.requirement === 'stability:open-joint-notch')).toBe(true);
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

    // When Part 1 is referenced by planes, mateConnectors, or copyTransforms, preserve it.
    const planeDoc = structuredClone(edited.document);
    planeDoc.planes = [{ id: 'pl-1', name: 'Plane 1', on: { partId: starterId, face: 'top' }, offset: 10 }];
    expect(stripUnusedStarterPart(base, planeDoc, edited.report.warnings).strippedPartName).toBeUndefined();

    const mateDoc = structuredClone(edited.document);
    mateDoc.mateConnectors = [{ id: 'mc-1', name: 'MC 1', at: { partId: starterId, edge: 'e1', side: 'top' } }];
    expect(stripUnusedStarterPart(base, mateDoc, edited.report.warnings).strippedPartName).toBeUndefined();

    const copyTxDoc = structuredClone(edited.document);
    copyTxDoc.copyTransforms = [{ id: 'tx-1', partId: starterId, seed: true, by: [10, 0, 0] }];
    expect(stripUnusedStarterPart(base, copyTxDoc, edited.report.warnings).strippedPartName).toBeUndefined();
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
      const reportWithStructural = {
        ...edited.report,
        warnings: [...edited.report.warnings, ...structuralWarnings(edited.report, edited.document, edited.parts)],
      };
      const scoped = evaluateDesignStability({
        base: doc,
        document: edited.document,
        report: reportWithStructural,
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
      if (isCadProjectScript(script)) {
        const edited = await editCadProject(null, script, { toolpaths: true, bit: 3.175 });
        if (!edited.ok && edited.studios.length === 0) {
          failures.push({
            name,
            errors: edited.scriptError ? [edited.scriptError] : [],
            blocks: [],
            warnings: [],
          });
        }
        for (const studio of edited.studios) {
          const res = evaluateDesignStability({
            document: studio.result.document,
            report: studio.result.report,
            parts: studio.result.parts,
            stage: 'complete',
          });
          if (!edited.ok || !studio.result.ok || res.blockingChecks.length > 0) {
            failures.push({
              name: `${name}:${studio.name}`,
              errors: studio.result.report.errors,
              blocks: res.blockingChecks.map(b => `${b.requirement}:${b.actual}`),
              warnings: res.warnings.map(w => `${w.code}:${w.part ?? ''}`),
            });
          }
        }
        continue;
      }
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

    // Non-stability unmet requirement must NOT append the stability retry escape even if counter >= 2.
    const nonStability = checkNextStep({
      ok: false,
      requirements: [{ requirement: 'width', passed: false, expected: 400, actual: 300 }],
      consecutiveStabilityFailures: 3,
    });
    expect(nonStability).not.toContain('interlocking-frame');
  });

  it('does not set hasOpenNotches on valid perimeter finger-jointed boxes (slotted-box)', async () => {
    const script = compileExampleScript(assistantExamples['slotted-box']!) as CadScript;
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

  it('allows adding a standalone 1-part workplane folder beside an existing cupboard while blocking an elevated 1-part folder', async () => {
    const existing = await editCad(createCadDocument(), cupboard({ name: 'Cupboard', shelves: 2 }), { toolpaths: false });
    const withBoard = await editCad(
      existing.document,
      d => {
        d.folder('CuttingBoard', f => {
          const board = f.newPart('Cutting board', { thickness: 18 });
          board.profile.rect({ at: [1000, 0], w: 300, h: 200 });
          board.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const boardStructural = structuralWarnings(withBoard.report, withBoard.document, withBoard.parts);
    expect(boardStructural.filter(w => w.code === 'floating-part')).toEqual([]);
    const boardRes = evaluateDesignStability({
      base: existing.document,
      document: withBoard.document,
      report: { ...withBoard.report, warnings: [...withBoard.report.warnings, ...boardStructural] },
      parts: withBoard.parts,
    });
    expect(boardRes.blockingChecks).toEqual([]);

    // Even if a caller manually passes a floating-part warning, a standalone workplane 1-part folder is not hard-blocked.
    const forcedWarnRes = evaluateDesignStability({
      base: existing.document,
      document: withBoard.document,
      report: {
        ...withBoard.report,
        warnings: [...withBoard.report.warnings, { code: 'floating-part', part: 'Cutting board', message: 'floating' }],
      },
      parts: withBoard.parts,
    });
    expect(forcedWarnRes.blockingChecks).toEqual([]);

    // An elevated 1-part folder hovering in mid-air MUST still emit floating-part and be hard-blocked.
    const hovering = await editCad(
      existing.document,
      d => {
        d.folder('Hovering', f => {
          const board = f.newPart('Hover board', { thickness: 18 });
          board.profile.rect({ at: [1000, 0], w: 200, h: 150 });
          board.drawOn('top', { offset: 200 });
        });
      },
      { toolpaths: false }
    );
    const hoverStructural = structuralWarnings(hovering.report, hovering.document, hovering.parts);
    expect(hoverStructural.some(w => w.code === 'floating-part' && w.part === 'Hover board')).toBe(true);
    const hoverRes = evaluateDesignStability({
      base: existing.document,
      document: hovering.document,
      report: { ...hovering.report, warnings: [...hovering.report.warnings, ...hoverStructural] },
      parts: hovering.parts,
    });
    expect(hoverRes.blockingChecks.some(c => c.requirement === 'stability:floating-part')).toBe(true);
  }, 30_000);

  it('catches joint-unresolved on scoped edits (both 0-cut joints and partial refusals) without leaking untouched joints', async () => {
    const existing = await editCad(
      createCadDocument(),
      d => {
        d.folder('Existing', f => {
          const base = f.newPart('Base', { thickness: 12 });
          base.profile.rect({ at: [0, 0], w: 120, h: 80 });
          base.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );

    // 1. Scoped edit adds a joint whose tenon end does not meet the mortise face (0 cuts, w.part === undefined).
    const brokenEdit = await editCad(
      existing.document,
      d => {
        d.folder('NewFrame', f => {
          const post = f.newPart('Post', { thickness: 12 });
          post.profile.rect({ at: [300, 0], w: 60, h: 100 });
          post.drawOn('right', { offset: 300 });
          const rail = f.newPart('Rail', { thickness: 12 });
          rail.profile.rect({ at: [350, 30], w: 60, h: 20 });
          rail.drawOn('front', { offset: '-20', inward: true });
          f.joint(rail, post, { style: 'tabs', count: 1, shoulder: 2 });
        });
      },
      { toolpaths: false }
    );
    expect(brokenEdit.report.warnings.some(w => w.code === 'joint-unresolved' && w.part === undefined)).toBe(true);
    const scopedRes = evaluateDesignStability({
      base: existing.document,
      document: brokenEdit.document,
      report: brokenEdit.report,
      parts: brokenEdit.parts,
    });
    expect(scopedRes.blockingChecks.some(c => c.requirement === 'stability:joint-unresolved')).toBe(true);

    // 2. Partial refusal warning (message prefixed with touched tool name, w.part === undefined) is caught on scoped edits.
    const partialBase = await editCad(
      createCadDocument(),
      d => {
        d.folder('Old', f => {
          const p = f.newPart('OldPlate', { thickness: 12 });
          p.profile.rect({ at: [0, 0], w: 100, h: 80 });
          p.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const partialEdit = await editCad(
      partialBase.document,
      d => {
        d.folder('Frame', f => {
          const post = f.newPart('Post', { thickness: 18 });
          post.profile.rect({ at: [0, 0], w: 60, h: 120 });
          post.drawOn('right', { offset: 300 });
          const okRail = f.newPart('OkRail', { thickness: 18 });
          okRail.profile.rect({ at: [318, 40], w: 60, h: 30 });
          okRail.drawOn('front', { offset: '-21', inward: true });
          f.joint(okRail, post, { style: 'tabs', count: 1, shoulder: 4 });
        });
      },
      { toolpaths: false }
    );
    const withPartialRefusal = evaluateDesignStability({
      base: partialBase.document,
      document: partialEdit.document,
      report: {
        ...partialEdit.report,
        warnings: [...partialEdit.report.warnings, { code: 'joint-unresolved', message: 'OkRail: too narrow for the requested tabs.' }],
      },
      parts: partialEdit.parts,
    });
    expect(withPartialRefusal.blockingChecks.some(c => c.requirement === 'stability:joint-unresolved')).toBe(true);

    // 3. Untouched folder's pre-existing joint-unresolved does NOT leak when adding a clean new folder.
    const cleanAfterBroken = await editCad(
      brokenEdit.document,
      d => {
        d.folder('CleanPlate', f => {
          const plate = f.newPart('CleanPlate', { thickness: 12 });
          plate.profile.rect({ at: [900, 0], w: 100, h: 80 });
          plate.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const cleanScoped = evaluateDesignStability({
      base: brokenEdit.document,
      document: cleanAfterBroken.document,
      report: cleanAfterBroken.report,
      parts: cleanAfterBroken.parts,
    });
    expect(cleanScoped.blockingChecks).toEqual([]);
  });

  it('accepts cross-folder d.joint and d.subtract assemblies while still catching unjoined members', async () => {
    const crossFolder = await editCad(
      createCadDocument(),
      d => {
        let legA: ReturnType<typeof d.newPart>;
        let legB: ReturnType<typeof d.newPart>;
        let top: ReturnType<typeof d.newPart>;
        d.folder('Legs', f => {
          legA = f.newPart('Leg A', { thickness: 18 });
          legA.profile.rect({ at: [0, 0], w: 80, h: 100 });
          legA.drawOn('right', { offset: 20 });
          legB = f.newPart('Leg B', { thickness: 18 });
          legB.profile.rect({ at: [0, 0], w: 80, h: 100 });
          legB.drawOn('right', { offset: 140 });
        });
        d.folder('Top', f => {
          top = f.newPart('Tabletop', { thickness: 18 });
          top.profile.rect({ at: [0, 0], w: 180, h: 120 });
          top.drawOn('top', { offset: 100 });
        });
        d.joint([legA!, legB!], top!, { style: 'tabs', count: 1, shoulder: 10 });
      },
      { toolpaths: false }
    );
    expect(crossFolder.ok).toBe(true);
    const okRes = evaluateDesignStability({
      document: crossFolder.document,
      report: crossFolder.report,
      parts: crossFolder.parts,
    });
    expect(okRes.blockingChecks).toEqual([]);

    // Adding an unjoined 3rd leg inside the same Legs folder MUST still be caught.
    const withLooseLeg = await editCad(
      createCadDocument(),
      d => {
        let legA: ReturnType<typeof d.newPart>;
        let legB: ReturnType<typeof d.newPart>;
        let top: ReturnType<typeof d.newPart>;
        d.folder('Legs', f => {
          legA = f.newPart('Leg A', { thickness: 18 });
          legA.profile.rect({ at: [0, 0], w: 80, h: 100 });
          legA.drawOn('right', { offset: 20 });
          legB = f.newPart('Leg B', { thickness: 18 });
          legB.profile.rect({ at: [0, 0], w: 80, h: 100 });
          legB.drawOn('right', { offset: 140 });
          const stray = f.newPart('Stray Leg', { thickness: 18 });
          stray.profile.rect({ at: [0, 0], w: 80, h: 100 });
          stray.drawOn('right', { offset: 260 });
        });
        d.folder('Top', f => {
          top = f.newPart('Tabletop', { thickness: 18 });
          top.profile.rect({ at: [0, 0], w: 180, h: 120 });
          top.drawOn('top', { offset: 100 });
        });
        d.joint([legA!, legB!], top!, { style: 'tabs', count: 1, shoulder: 10 });
      },
      { toolpaths: false }
    );
    const looseRes = evaluateDesignStability({
      document: withLooseLeg.document,
      report: withLooseLeg.report,
      parts: withLooseLeg.parts,
    });
    expect(looseRes.blockingChecks.some(c => c.requirement === 'stability:unjoined-part' && c.actual === 'Stray Leg')).toBe(true);
    expect(looseRes.blockingChecks.some(c => c.requirement === 'stability:disconnected-assembly')).toBe(true);
  });

  it('evaluates cutter variable units/expressions accurately, ignores suppressed variables, and scopes bit-downgrade on edits', async () => {
    const buildWithCutter = async (expr: string, suppressed = false) => {
      const built = await editCad(
        createCadDocument(),
        d => {
          d.variable('cutter', expr);
          const p = d.newPart('Plate', { thickness: 12 });
          p.profile.rect({ at: [0, 0], w: 100, h: 80 });
          p.drawOn('top', { offset: 0 });
        },
        { toolpaths: false }
      );
      if (suppressed && built.document.variables?.[0]) {
        built.document.variables[0]!.suppressed = true;
      }
      return built;
    };

    // 0.125in = 3.175mm, 1/8in = 3.175mm, 0.5cm = 5mm -> NONE should trigger bit-downgrade!
    for (const expr of ['0.125in', '1/8in', '0.5cm']) {
      const built = await buildWithCutter(expr);
      const res = evaluateDesignStability({ document: built.document, report: built.report, parts: built.parts });
      expect(res.warnings.filter(w => w.code === 'bit-downgrade')).toEqual([]);
    }

    // 6mm / 4 = 1.5mm -> MUST trigger bit-downgrade!
    const smallExpr = await buildWithCutter('6mm / 4');
    const smallRes = evaluateDesignStability({ document: smallExpr.document, report: smallExpr.report, parts: smallExpr.parts });
    expect(smallRes.warnings.some(w => w.code === 'bit-downgrade' && w.message.includes('1.5 mm'))).toBe(true);

    // Suppressed cutter = 1.5mm -> MUST NOT trigger bit-downgrade!
    const suppressed = await buildWithCutter('1.5mm', true);
    const suppRes = evaluateDesignStability({ document: suppressed.document, report: suppressed.report, parts: suppressed.parts });
    expect(suppRes.warnings.filter(w => w.code === 'bit-downgrade')).toEqual([]);

    // Editing an existing design that already had cutter = 1.5mm without touching cutter -> MUST NOT leak bit-downgrade!
    const existingSmall = await buildWithCutter('1.5mm');
    const editedOtherFolder = await editCad(
      existingSmall.document,
      d => {
        d.folder('Extra', f => {
          const p = f.newPart('ExtraPlate', { thickness: 12 });
          p.profile.rect({ at: [300, 0], w: 80, h: 60 });
          p.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const scopedRes = evaluateDesignStability({
      base: existingSmall.document,
      document: editedOtherFolder.document,
      report: editedOtherFolder.report,
      parts: editedOtherFolder.parts,
    });
    expect(scopedRes.warnings.filter(w => w.code === 'bit-downgrade')).toEqual([]);
  });

  it('catches deleted partCuts/bridging parts and avoids blocking pre-existing loose parts in root studio edits', async () => {
    // 1. Deleting a d.joint step in an edit MUST mark surviving parts touched and block with unjoined-part & disconnected-assembly.
    const joinedFrame = await editCad(
      createCadDocument(),
      d => {
        d.folder('Frame', f => {
          const post = f.newPart('Post', { thickness: 18 });
          post.profile.rect({ at: [0, 0], w: 60, h: 120 });
          post.drawOn('right', { offset: 0 });
          const rail = f.newPart('Rail', { thickness: 18 });
          rail.profile.rect({ at: [18, 40], w: 80, h: 30 });
          rail.drawOn('front', { offset: '-21', inward: true });
          f.joint(rail, post, { style: 'tabs', count: 1, shoulder: 4 });
        });
      },
      { toolpaths: false }
    );
    const withoutJointDoc = structuredClone(joinedFrame.document);
    withoutJointDoc.partCuts = [];
    if (withoutJointDoc.folders?.[0]) withoutJointDoc.folders[0]!.partCutIds = [];
    const inspectedDeletedJoint = await inspectCadDocument(withoutJointDoc, new Map(), { toolpaths: false });
    expect(inspectedDeletedJoint.parts.length).toBe(2);
    const delJointRes = evaluateDesignStability({
      base: joinedFrame.document,
      document: inspectedDeletedJoint.document,
      report: inspectedDeletedJoint.report,
      parts: inspectedDeletedJoint.parts,
    });
    expect(delJointRes.blockingChecks.some(c => c.requirement === 'stability:unjoined-part')).toBe(true);
    expect(delJointRes.blockingChecks.some(c => c.requirement === 'stability:disconnected-assembly')).toBe(true);

    // 2. Deleting a bridging rail connecting Left and Right MUST mark surviving parts touched and block.
    const bridged = await editCad(
      createCadDocument(),
      d => {
        d.folder('Bridge', f => {
          const left = f.newPart('Left', { thickness: 12 });
          left.profile.rect({ at: [0, 0], w: 60, h: 100 });
          left.drawOn('right', { offset: 0 });
          const right = f.newPart('Right', { thickness: 12 });
          right.profile.rect({ at: [0, 0], w: 60, h: 100 });
          right.drawOn('right', { offset: 120 });
          const rail = f.newPart('Rail', { thickness: 12 });
          rail.profile.rect({ at: [12, 30], w: 108, h: 24 });
          rail.drawOn('front', { offset: '-24', inward: true });
          f.joint(rail, [left, right], { style: 'tabs', count: 1, shoulder: 3 });
        });
      },
      { toolpaths: false }
    );
    const railId = bridged.document.parts.find(p => p.name === 'Rail')!.id;
    const withoutRailDoc = structuredClone(bridged.document);
    withoutRailDoc.parts = withoutRailDoc.parts.filter(p => p.id !== railId);
    withoutRailDoc.partCuts = [];
    if (withoutRailDoc.folders?.[0]) {
      withoutRailDoc.folders[0]!.partIds = withoutRailDoc.folders[0]!.partIds.filter(id => id !== railId);
      withoutRailDoc.folders[0]!.partCutIds = [];
    }
    const inspectedDeletedRail = await inspectCadDocument(withoutRailDoc, new Map(), { toolpaths: false });
    const delRailRes = evaluateDesignStability({
      base: bridged.document,
      document: inspectedDeletedRail.document,
      report: inspectedDeletedRail.report,
      parts: inspectedDeletedRail.parts,
    });
    expect(delRailRes.blockingChecks.some(c => c.requirement === 'stability:unjoined-part')).toBe(true);
    expect(delRailRes.blockingChecks.some(c => c.requirement === 'stability:disconnected-assembly')).toBe(true);

    // 3. Editing 1 joined part in a __root__ studio with pre-existing loose parts must NOT block on untouched loose parts.
    const rootStudio = await editCad(
      createCadDocument(),
      d => {
        const loose = d.newPart('PreexistingLoose', { thickness: 12 });
        loose.profile.rect({ at: [400, 0], w: 80, h: 60 });
        loose.drawOn('top', { offset: 0 });
        const post = d.newPart('Post', { thickness: 18 });
        post.profile.rect({ at: [0, 0], w: 60, h: 120 });
        post.drawOn('right', { offset: 0 });
        const rail = d.newPart('Rail', { thickness: 18 });
        rail.profile.rect({ at: [18, 40], w: 80, h: 30 });
        rail.drawOn('front', { offset: '-21', inward: true });
        d.joint(rail, post, { style: 'tabs', count: 1, shoulder: 4 });
      },
      { toolpaths: false }
    );
    const editedRoot = await editCad(
      rootStudio.document,
      d => {
        // Modify Rail length without touching PreexistingLoose.
        const rail = d.part('Rail');
        rail.profile.clear();
        rail.profile.rect({ at: [18, 40], w: 100, h: 30 });
      },
      { toolpaths: false }
    );
    const editedRootRes = evaluateDesignStability({
      base: rootStudio.document,
      document: editedRoot.document,
      report: editedRoot.report,
      parts: editedRoot.parts,
    });
    expect(editedRootRes.blockingChecks).toEqual([]);

    // Adding a NEW loose part to that same __root__ studio MUST still block on the new loose part.
    const addedNewLoose = await editCad(
      rootStudio.document,
      d => {
        const extra = d.newPart('NewLoose', { thickness: 12 });
        extra.profile.rect({ at: [700, 0], w: 80, h: 60 });
        extra.drawOn('top', { offset: 0 });
      },
      { toolpaths: false }
    );
    const addedLooseRes = evaluateDesignStability({
      base: rootStudio.document,
      document: addedNewLoose.document,
      report: addedNewLoose.report,
      parts: addedNewLoose.parts,
    });
    expect(addedLooseRes.blockingChecks.some(c => c.requirement === 'stability:unjoined-part' && c.actual === 'NewLoose')).toBe(true);
    expect(addedLooseRes.blockingChecks.some(c => c.requirement === 'stability:unjoined-part' && c.actual === 'PreexistingLoose')).toBe(
      false
    );
    expect(addedLooseRes.blockingChecks.some(c => c.requirement === 'stability:disconnected-assembly')).toBe(true);
  });

  it('deduplicates unjoined-part warnings when structuralWarnings already reported the same elevated part', async () => {
    const unjoined = await editCad(
      createCadDocument(),
      d => {
        const left = d.newPart('Left', { thickness: 6 });
        left.profile.rect({ at: [0, 0], w: 80, h: 100 });
        left.drawOn('right', { offset: 0 });
        const loft = d.newPart('Loft', { thickness: 6 });
        loft.profile.rect({ at: [6, 0], w: 80, h: 80 });
        loft.drawOn('top', { offset: 50 });
      },
      { toolpaths: false }
    );
    const struct = structuralWarnings(unjoined.report, unjoined.document, unjoined.parts);
    expect(struct.filter(w => w.code === 'unjoined-part' && w.part === 'Loft')).toHaveLength(1);
    const reportWithStruct = { ...unjoined.report, warnings: [...unjoined.report.warnings, ...struct] };
    const stability = evaluateDesignStability({
      document: unjoined.document,
      report: reportWithStruct,
      parts: unjoined.parts,
    });
    expect(stability.blockingChecks.some(c => c.requirement === 'stability:unjoined-part' && c.actual === 'Loft')).toBe(true);
    expect(stability.warnings.filter(w => w.code === 'unjoined-part' && w.part === 'Loft')).toEqual([]);
  });

  it('handles profile holes in seatsInSketchCut, non-touching/rotated drawOn, half-lap :lap IDs, and chiseled toolpath-missing scoping', async () => {
    // 1. Rail passing through a profile hole (shapeB.holes) counts as mechanically seated even on glue-free requests.
    const throughHole = await editCad(
      createCadDocument(),
      d => {
        const divider = d.newPart('Divider', { thickness: 10 });
        divider.profile.rect({ at: [0, 0], w: 80, h: 60 });
        divider.profile.rect({ at: [30, 20], w: 20, h: 10 });
        divider.drawOn('right', { offset: 40 });
        const rail = d.newPart('Rail', { thickness: 10 });
        rail.profile.rect({ at: [0, 30], w: 200, h: 20 });
        rail.drawOn('top', { offset: 20 });
      },
      { toolpaths: false }
    );
    expect(throughHole.parts.find(p => p.name === 'Divider')?.holes.length).toBe(1);
    const holeRes = evaluateDesignStability({
      document: throughHole.document,
      report: throughHole.report,
      parts: throughHole.parts,
      requests: ['Build a glue-free slotted frame'],
    });
    expect(holeRes.blockingChecks).toEqual([]);

    // 2. Non-touching drawOn with offset: 0 (sketched 200mm away) is NOT joined; rotated drawOn does NOT bypass glue-free.
    const nonTouchingDrawOn = await editCad(
      createCadDocument(),
      d => {
        const base = d.newPart('Base', { thickness: 10 });
        base.profile.rect({ at: [0, 0], w: 80, h: 80 });
        base.drawOn('top', { offset: 0 });
        const far = d.newPart('FarCap', { thickness: 10 });
        far.profile.rect({ at: [300, 0], w: 60, h: 60 });
        far.drawOn(base.face('top'), { offset: 0 });
      },
      { toolpaths: false }
    );
    const farRes = evaluateDesignStability({
      document: nonTouchingDrawOn.document,
      report: nonTouchingDrawOn.report,
      parts: nonTouchingDrawOn.parts,
    });
    expect(farRes.blockingChecks.some(c => c.requirement === 'stability:unjoined-part' && c.actual === 'FarCap')).toBe(true);

    const rotatedGlueFree = await editCad(
      createCadDocument(),
      d => {
        const wall = d.newPart('Wall', { thickness: 12 });
        wall.profile.rect({ at: [0, 0], w: 80, h: 80 });
        wall.drawOn('right', { offset: 0 });
        const roof = d.newPart('Roof', { thickness: 12 });
        roof.profile.rect({ at: [0, 0], w: 80, h: 80 });
        roof.drawOn(wall.face('top'), { offset: 0 });
        roof.rotate({ about: [0, 0, 80], axis: 'y', degrees: 20 });
      },
      { toolpaths: false }
    );
    const rotRes = evaluateDesignStability({
      document: rotatedGlueFree.document,
      report: rotatedGlueFree.report,
      parts: rotatedGlueFree.parts,
      requests: ['Build a glue-free birdhouse'],
    });
    expect(rotRes.blockingChecks.some(c => c.requirement === 'stability:unjoined-part')).toBe(true);

    // 3. Half-lap split joint (:lap cut ID on receiver) connects both perpendicular boards cleanly.
    const halfLap = await editCad(
      createCadDocument(),
      d => {
        const a = d.newPart('Divider X', { thickness: 12 });
        a.profile.rect({ at: [0, 0], w: 120, h: 60 });
        a.drawOn('front', { offset: '-54', inward: true });
        const b = d.newPart('Divider Y', { thickness: 12 });
        b.profile.rect({ at: [0, 0], w: 120, h: 60 });
        b.drawOn('right', { offset: 54 });
        d.joint(a, b, { style: 'half', fit: 0.1 });
      },
      { toolpaths: false }
    );
    const hasLapCut = halfLap.parts.some(p => (p.cuts ?? []).some(c => c.id.includes(':lap')));
    expect(hasLapCut).toBe(true);
    const lapRes = evaluateDesignStability({
      document: halfLap.document,
      report: halfLap.report,
      parts: halfLap.parts,
      requests: ['glue-free cross lap'],
    });
    expect(lapRes.blockingChecks).toEqual([]);

    // 4. Same-named touched part with an ordinary chiseled mortise (uncut non-empty) must NOT false-match
    //    an untouched folder's same-named part's "A cut wouldn't be machined" toolpath-missing warning.
    const baseTwo = await editCad(
      createCadDocument(),
      d => {
        d.folder('OldFolder', f => {
          const post = f.newPart('Post', { thickness: 12 });
          post.profile.rect({ at: [0, 0], w: 60, h: 80 });
          post.drawOn('top', { offset: 0 });
          const sk = post.sketchOn('top');
          sk.rect({ at: [20, 20], w: 2, h: 20 });
          post.cut(sk.regionAt(21, 30), { depth: 4 });
        });
      },
      { toolpaths: false }
    );
    const addedChiseled = await editCad(
      baseTwo.document,
      d => {
        d.folder('NewFolder', f => {
          const post = f.newPart('Post', { thickness: 18 });
          post.profile.rect({ at: [0, 0], w: 60, h: 120 });
          post.drawOn('right', { offset: 200 });
          const rail = f.newPart('Rail', { thickness: 18 });
          rail.profile.rect({ at: [218, 40], w: 80, h: 30 });
          rail.drawOn('front', { offset: '-21', inward: true });
          f.joint(rail, post, { style: 'tabs', count: 1, shoulder: 5, fit: 0.1, cornerRelief: 'off' });
        });
      },
      { toolpaths: false }
    );
    const inspectedTwo = await inspectCadDocument(addedChiseled.document, new Map(), { toolpaths: true, bit: 6 });
    expect(inspectedTwo.report.warnings.some(w => w.code === 'toolpath-missing' && w.part === 'Post')).toBe(true);
    const scopedChiseled = evaluateDesignStability({
      base: baseTwo.document,
      document: inspectedTwo.document,
      report: inspectedTwo.report,
      parts: inspectedTwo.parts,
      bit: 6,
      stage: 'complete',
    });
    expect(scopedChiseled.blockingChecks.filter(c => c.requirement === 'stability:toolpath-missing')).toEqual([]);

    // 5. Symmetric polygon distance catches thin-joint-cheek when an inward L-shaped part corner sits close to a slot edge.
    const lPost = await editCad(
      createCadDocument(),
      d => {
        const post = d.newPart('LPost', { thickness: 12 });
        // L-shaped profile whose inward corner at (20, 42) sits only 1.5 mm below the rail slot edge while slot vertices are >= 15 mm from outer edges.
        post.profile.polygon([
          [0, 0],
          [20, 0],
          [20, 42],
          [80, 42],
          [80, 100],
          [0, 100],
        ]);
        post.drawOn('right', { offset: 0 });
        const rail = d.newPart('Rail', { thickness: 12 });
        rail.profile.rect({ at: [12, 43.5], w: 60, h: 12 });
        rail.drawOn('front', { offset: '-10', inward: true });
        d.joint(rail, post, { style: 'tabs', count: 1, shoulder: 2, fit: 0.1 });
      },
      { toolpaths: false }
    );
    const lRes = evaluateDesignStability({
      document: lPost.document,
      report: lPost.report,
      parts: lPost.parts,
    });
    expect(lRes.warnings.some(w => w.code === 'thin-joint-cheek' && w.part === 'LPost')).toBe(true);
  }, 30_000);

  it('catches scoped inside-corner toolpath-missing, negative-Z floating parts, folder moves, and copy-to-copy noops', async () => {
    // 1. Touched part with an acute interior hole (inside: true, spans: false -> "CAM can't cut all of it. Material is left in ..." with no "hole" word)
    //    MUST still be blocked by stability:toolpath-missing on a scoped edit, without leaking across same-named parts.
    const acuteBase = await editCad(
      createCadDocument(),
      d => {
        d.folder('Old', f => {
          const panel = f.newPart('Panel', { thickness: 12 });
          panel.profile.rect({ at: [0, 0], w: 100, h: 100 });
          panel.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const withAcuteHole = await editCad(
      acuteBase.document,
      d => {
        d.folder('New', f => {
          const panel = f.newPart('Panel', { thickness: 12 });
          panel.profile.rect({ at: [200, 0], w: 120, h: 120 });
          // Sharp triangular through-hole whose acute vertices a 6 mm bit cannot reach (inside: true, spans: false).
          panel.profile.polygon([
            [230, 30],
            [290, 30],
            [260, 46],
          ]);
          panel.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const acuteInspected = await inspectCadDocument(withAcuteHole.document, new Map(), { toolpaths: true, bit: 6 });
    const acuteWarn = acuteInspected.report.warnings.find(
      w => w.code === 'toolpath-missing' && w.part === 'Panel' && w.message.startsWith("CAM can't cut all of it. Material is left in")
    );
    expect(acuteWarn).toBeDefined();
    expect(acuteWarn!.message.includes('hole')).toBe(false);
    const acuteRes = evaluateDesignStability({
      base: acuteBase.document,
      document: acuteInspected.document,
      report: acuteInspected.report,
      parts: acuteInspected.parts,
      bit: 6,
      stage: 'complete',
    });
    expect(acuteRes.blockingChecks.some(c => c.requirement === 'stability:toolpath-missing' && c.actual === 'Panel')).toBe(true);

    // Untouched folder's acute-hole warning must NOT leak when editing a clean same-named part in another folder.
    const cleanSameName = await editCad(
      withAcuteHole.document,
      d => {
        d.folder('Clean', f => {
          const panel = f.newPart('Panel', { thickness: 12 });
          panel.profile.rect({ at: [500, 0], w: 100, h: 100 });
          panel.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const cleanSameInspected = await inspectCadDocument(cleanSameName.document, new Map(), { toolpaths: true, bit: 6 });
    const cleanSameRes = evaluateDesignStability({
      base: withAcuteHole.document,
      document: cleanSameInspected.document,
      report: cleanSameInspected.report,
      parts: cleanSameInspected.parts,
      bit: 6,
      stage: 'complete',
    });
    expect(cleanSameRes.blockingChecks.filter(c => c.requirement === 'stability:toolpath-missing')).toEqual([]);

    // 2. Standalone 1-part folder floating BELOW Z=0 (-200mm) beside a cupboard MUST still emit floating-part and block,
    //    while a lone root workplane part beside a named folder stays quiet.
    const cup = await editCad(createCadDocument(), cupboard({ name: 'Cupboard', shelves: 1 }), { toolpaths: false });
    const underground = await editCad(
      cup.document,
      d => {
        d.folder('Underground', f => {
          const board = f.newPart('Low board', { thickness: 18 });
          board.profile.rect({ at: [1000, 0], w: 200, h: 150 });
          board.drawOn('top', { offset: -200 });
        });
      },
      { toolpaths: false }
    );
    const underStruct = structuralWarnings(underground.report, underground.document, underground.parts);
    expect(underStruct.some(w => w.code === 'floating-part' && w.part === 'Low board')).toBe(true);
    const underRes = evaluateDesignStability({
      base: cup.document,
      document: underground.document,
      report: { ...underground.report, warnings: [...underground.report.warnings, ...underStruct] },
      parts: underground.parts,
    });
    expect(underRes.blockingChecks.some(c => c.requirement === 'stability:floating-part')).toBe(true);

    const loneRoot = await editCad(
      cup.document,
      d => {
        const coaster = d.newPart('Coaster', { thickness: 12 });
        coaster.profile.rect({ at: [1000, 0], w: 100, h: 100 });
        coaster.drawOn('top', { offset: 0 });
      },
      { toolpaths: false }
    );
    expect(structuralWarnings(loneRoot.report, loneRoot.document, loneRoot.parts).filter(w => w.code === 'floating-part')).toEqual([]);

    // 3. Moving a pre-existing loose root part into a joined folder MUST trigger stability:unjoined-part in that folder.
    const moveBase = await editCad(
      createCadDocument(),
      d => {
        const loose = d.newPart('Loose', { thickness: 12 });
        loose.profile.rect({ at: [400, 0], w: 60, h: 60 });
        loose.drawOn('top', { offset: 0 });
        const loose2 = d.newPart('Loose2', { thickness: 12 });
        loose2.profile.rect({ at: [600, 0], w: 60, h: 60 });
        loose2.drawOn('top', { offset: 0 });
        d.folder('Frame', f => {
          const post = f.newPart('Post', { thickness: 18 });
          post.profile.rect({ at: [0, 0], w: 60, h: 120 });
          post.drawOn('right', { offset: 0 });
          const rail = f.newPart('Rail', { thickness: 18 });
          rail.profile.rect({ at: [18, 40], w: 80, h: 30 });
          rail.drawOn('front', { offset: '-21', inward: true });
          f.joint(rail, post, { style: 'tabs', count: 1, shoulder: 4 });
        });
      },
      { toolpaths: false }
    );
    const movedDoc = structuredClone(moveBase.document);
    // Loose2 is adjacent to Frame's parts, so moving it into Frame preserves contiguous folder ordering.
    const loose2Id = movedDoc.parts.find(p => p.name === 'Loose2')!.id;
    movedDoc.folders![0]!.partIds.unshift(loose2Id);
    const movedInspected = await inspectCadDocument(movedDoc, new Map(), { toolpaths: false });
    expect(movedInspected.parts.length).toBe(4);
    const movedRes = evaluateDesignStability({
      base: moveBase.document,
      document: movedInspected.document,
      report: movedInspected.report,
      parts: movedInspected.parts,
    });
    expect(movedRes.blockingChecks.some(c => c.requirement === 'stability:unjoined-part' && c.actual === 'Loose2')).toBe(true);

    // 4. Copy-to-copy non-overlapping d.subtract (p1 vs p1:copy) MUST be caught as noop-part-cut.
    const copyNoop = await editCad(
      createCadDocument(),
      d => {
        const board = d.newPart('Board', { thickness: 12 });
        board.profile.rect({ at: [0, 0], w: 80, h: 60 });
        board.drawOn('top', { offset: 0 });
        const board2 = board.copy({ at: [200, 0, 0] });
        d.subtract(board, { with: board2 });
      },
      { toolpaths: false }
    );
    const copyNoopRes = evaluateDesignStability({
      document: copyNoop.document,
      report: copyNoop.report,
      parts: copyNoop.parts,
    });
    expect(copyNoopRes.blockingChecks.some(c => c.requirement === 'stability:noop-part-cut')).toBe(true);
  }, 30_000);

  it('relaxes stability hard blocks into clear warnings when the user explicitly requests non-default construction', async () => {
    // 1. Open edge notch: blocked by default, allowed with warning when user asks for open edge notches / bridle joints.
    const openNotch = await editCad(
      createCadDocument(),
      d => {
        d.folder('Frame', f => {
          f.variable('board', '6mm');
          const end = f.newPart('End', { thickness: 'board' });
          end.profile.rect({ at: [0, 0], w: 60, h: 40 });
          end.drawOn('front', { offset: 0, inward: true });
          const rail = f.newPart('Rail', { thickness: 'board' });
          rail.profile.rect({ at: [6, 10], w: 50, h: 16 });
          rail.drawOn('right', { offset: 0 });
          f.joint(rail, end, { style: 'tabs', count: 1, shoulder: 2 });
        });
      },
      { toolpaths: false }
    );
    const defaultNotch = evaluateDesignStability({
      document: openNotch.document,
      report: openNotch.report,
      parts: openNotch.parts,
      requests: ['Build a small frame.'],
    });
    expect(defaultNotch.blockingChecks.some(c => c.requirement === 'stability:open-joint-notch')).toBe(true);

    const explicitNotch = evaluateDesignStability({
      document: openNotch.document,
      report: openNotch.report,
      parts: openNotch.parts,
      requests: ['Build a small frame using bridle joints / open edge notches.'],
    });
    expect(explicitNotch.blockingChecks.some(c => c.requirement === 'stability:open-joint-notch')).toBe(false);
    expect(explicitNotch.warnings.some(w => w.code === 'open-joint-notch')).toBe(true);

    // 2. Plain butt joints (touching, unjoined): blocked by default, allowed with warning when explicitly requested (unless glue-free).
    const buttBox = await editCad(
      createCadDocument(),
      d => {
        d.folder('Box', f => {
          const basePart = f.newPart('Base', { thickness: 12 });
          basePart.profile.rect({ at: [0, 0], w: 100, h: 80 });
          basePart.drawOn('top', { offset: 0 });
          const side = f.newPart('Side', { thickness: 12 });
          side.profile.rect({ at: [0, 0], w: 80, h: 40 });
          side.drawOn('right', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const buttReport = {
      ...buttBox.report,
      warnings: [...buttBox.report.warnings, ...structuralWarnings(buttBox.report, buttBox.document, buttBox.parts)],
    };
    expect(
      evaluateDesignStability({ document: buttBox.document, report: buttReport, parts: buttBox.parts, requests: ['Build a box.'] })
        .blockingChecks.length
    ).toBeGreaterThan(0);
    const explicitButt = evaluateDesignStability({
      document: buttBox.document,
      report: buttReport,
      parts: buttBox.parts,
      requests: ['Build a simple box with plain butt joints to glue together.'],
    });
    expect(explicitButt.blockingChecks).toEqual([]);
    expect(explicitButt.warnings.some(w => w.code === 'unjoined-part')).toBe(true);
    // Glue-free overrides butt-joint exemption.
    expect(
      evaluateDesignStability({
        document: buttBox.document,
        report: buttReport,
        parts: buttBox.parts,
        requests: ['Build a glue-free box with butt joints.'],
      }).blockingChecks.length
    ).toBeGreaterThan(0);

    // 3. Separate floating parts: plain butt joints still block floating parts, whereas explicit "set of 2 coasters" allows them.
    const coasters = await editCad(
      createCadDocument(),
      d => {
        d.folder('Coasters', f => {
          const c1 = f.newPart('Coaster A', { thickness: 8 });
          c1.profile.rect({ at: [0, 0], w: 90, h: 90 });
          c1.drawOn('top', { offset: 0 });
          const c2 = f.newPart('Coaster B', { thickness: 8 });
          c2.profile.rect({ at: [150, 0], w: 90, h: 90 });
          c2.drawOn('top', { offset: 0 });
        });
      },
      { toolpaths: false }
    );
    const coastersReport = {
      ...coasters.report,
      warnings: [...coasters.report.warnings, ...structuralWarnings(coasters.report, coasters.document, coasters.parts)],
    };
    expect(
      evaluateDesignStability({
        document: coasters.document,
        report: coastersReport,
        parts: coasters.parts,
        requests: ['Build plain butt joints.'],
      }).blockingChecks.some(c => c.requirement === 'stability:floating-part')
    ).toBe(true);
    expect(
      evaluateDesignStability({
        document: coasters.document,
        report: coastersReport,
        parts: coasters.parts,
        requests: ['Make a set of 2 coasters.'],
      }).blockingChecks
    ).toEqual([]);

    // 4. Explicit hand-chisel / secondary-bit request relaxes complete-stage relieved corner-unreachable hard block.
    const tightRelief = await editCad(
      createCadDocument(),
      d => {
        const post = d.newPart('Post', { thickness: 18 });
        post.profile.rect({ at: [0, 0], w: 60, h: 120 });
        post.drawOn('right', { offset: 0 });
        const rail = d.newPart('Rail', { thickness: 18 });
        rail.profile.rect({ at: [18, 40], w: 80, h: 30 });
        rail.drawOn('front', { offset: '-21', inward: true });
        d.joint(rail, post, { style: 'tabs', count: 1, shoulder: 5, fit: 0.1, cornerRelief: { dogbone: 1.5 } });
      },
      { toolpaths: false }
    );
    const tightCam = await inspectCadDocument(tightRelief.document, new Map(), { toolpaths: true, bit: 6 });
    expect(
      evaluateDesignStability({
        document: tightCam.document,
        report: tightCam.report,
        parts: tightCam.parts,
        requests: ['Build a frame.'],
        stage: 'complete',
      }).blockingChecks.some(c => c.requirement === 'stability:corner-unreachable')
    ).toBe(true);
    expect(
      evaluateDesignStability({
        document: tightCam.document,
        report: tightCam.report,
        parts: tightCam.parts,
        requests: ['Build a frame, I will chisel the tight corners by hand.'],
        stage: 'complete',
      }).blockingChecks.some(c => c.requirement === 'stability:corner-unreachable')
    ).toBe(false);

    // 5. Medium #7: "no dogbones" / hand-chiseling MUST NOT bypass `stability:toolpath-missing` (only secondary-bit / explicit override does).
    const narrowSlot = await editCad(
      createCadDocument(),
      d => {
        const plate = d.newPart('Plate', { thickness: 18 });
        plate.profile.rect({ at: [0, 0], w: 120, h: 80 });
        const top = plate.sketchOn('top');
        top.rect({ at: [40, 25], w: 2, h: 30 });
        plate.cut(top.regionAt(41, 40), { depth: 6 });
      },
      { toolpaths: false }
    );
    const narrowCam = await inspectCadDocument(narrowSlot.document, new Map(), { toolpaths: true, bit: 6 });
    expect(narrowCam.report.warnings.some(w => w.code === 'toolpath-missing')).toBe(true);
    expect(
      evaluateDesignStability({
        document: narrowCam.document,
        report: narrowCam.report,
        parts: narrowCam.parts,
        requests: ['Build a plate with no dogbones, I will chisel corners by hand.'],
        stage: 'complete',
      }).blockingChecks.some(c => c.requirement === 'stability:toolpath-missing')
    ).toBe(true);
    expect(
      evaluateDesignStability({
        document: narrowCam.document,
        report: narrowCam.report,
        parts: narrowCam.parts,
        requests: ['Build a plate, I will finish narrow slots with a smaller bit later.'],
        stage: 'complete',
      }).blockingChecks.some(c => c.requirement === 'stability:toolpath-missing')
    ).toBe(false);
  }, 30_000);

  it('keeps cosmetic exterior contour corners non-blocking while suppressing bit-downgrade on explicit thin stock', async () => {
    const tree = await editCad(
      createCadDocument(),
      d => {
        d.folder('Tree', f => {
          f.variable('height', '100mm');
          f.variable('width', '76mm');
          f.variable('board', '3mm');
          f.variable('cutter', '3mm');
          f.variable('fit', '0.1mm');
          const draw = (part: ReturnType<typeof f.newPart>) => {
            const p = part.profile.path([-8, 0]);
            p.lineTo([8, 0]);
            p.lineTo([8, 12]);
            p.lineTo(['width / 2', 12]);
            p.lineTo(['width * 0.16', 'height * 0.45']);
            p.lineTo(['width * 0.36', 'height * 0.45']);
            p.lineTo(['board', 'height']);
            p.lineTo(['-board', 'height']);
            p.lineTo(['-width * 0.36', 'height * 0.45']);
            p.lineTo(['-width * 0.16', 'height * 0.45']);
            p.lineTo(['-width / 2', 12]);
            p.lineTo([-8, 12]);
            p.close({ straight: true });
          };
          const a = f.newPart('Tree A', { thickness: 'board' });
          draw(a);
          a.drawOn('front', { offset: 'board / 2', inward: true });
          const b = f.newPart('Tree B', { thickness: 'board' });
          draw(b);
          b.drawOn('right', { offset: '-board / 2' });
          f.joint(a, b, { style: 'half', fit: 'fit', cornerRelief: { dogbone: 'cutter' } });
        });
      },
      { toolpaths: false }
    );
    const cam = await inspectCadDocument(tree.document, new Map(), { toolpaths: true, bit: 3 });
    expect(cam.report.warnings.some(w => w.code === 'toolpath-missing' && w.message.includes('sharp corner'))).toBe(true);
    const stability = evaluateDesignStability({
      document: cam.document,
      report: cam.report,
      parts: cam.parts,
      requests: ['tannenbaum steckbar, ca 10 cm hoch, 3mm mdf'],
      bit: 3,
      stage: 'complete',
    });
    expect(stability.blockingChecks).toEqual([]);
    expect(stability.warnings.some(w => w.code === 'bit-downgrade')).toBe(false);
  }, 30_000);

  it('gives an actionable x=0 crossing hint when a half-lap joint produces 0 cuts', async () => {
    const nonCrossing = await editCad(
      createCadDocument(),
      d => {
        const a = d.newPart('Bell A', { thickness: 4 });
        a.profile.rect({ at: [0, 0], w: 40, h: 60 });
        a.drawOn('front', { offset: 2, inward: true });
        const b = d.newPart('Bell B', { thickness: 4 });
        b.profile.rect({ at: [0, 0], w: 40, h: 60 });
        b.drawOn('right', { offset: -20 });
        d.joint(a, b, { style: 'half', fit: 0.1 });
      },
      { toolpaths: false }
    );
    const stability = evaluateDesignStability({
      document: nonCrossing.document,
      report: nonCrossing.report,
      parts: nonCrossing.parts,
      stage: 'geometry-only',
    });
    const jointBlock = stability.blockingChecks.find(c => c.requirement === 'stability:joint-unresolved');
    expect(jointBlock?.message).toContain('Center both solid profiles on x=0');
  });

  it('passes complete-stage stability at bit=3 for cross-slotted 4 mm Tree, 8-point Star, and Bell with hanging hole', async () => {
    const buildShape = async (label: string, pts: [number, number][], holeCenter?: [number, number]) => {
      const doc = await editCad(
        createCadDocument(),
        d => {
          d.variable('board', '4mm');
          d.variable('fit', '0.15mm');
          const draw = (part: ReturnType<typeof d.newPart>) => {
            part.profile.polygon(pts);
            if (holeCenter) part.profile.circle({ at: holeCenter, d: 5 });
          };
          const a = d.newPart(`${label} A`, { thickness: 'board' });
          draw(a);
          a.drawOn('front', { offset: 'board / 2', inward: true });
          const b = d.newPart(`${label} B`, { thickness: 'board' });
          draw(b);
          b.drawOn('right', { offset: '-board / 2' });
          d.joint(a, b, { style: 'half', fit: 'fit' });
        },
        { toolpaths: false }
      );
      const cam = await inspectCadDocument(doc.document, new Map(), { toolpaths: true, bit: 3 });
      const stability = evaluateDesignStability({
        document: cam.document,
        report: cam.report,
        parts: cam.parts,
        bit: 3,
        stage: 'complete',
      });
      expect(
        cam.parts.every(p => (p.cuts?.length ?? 0) === 1),
        label
      ).toBe(true);
      expect(stability.blockingChecks, label).toEqual([]);
    };

    const treePts: [number, number][] = [
      [-10, 0],
      [10, 0],
      [10, 12],
      [34, 12],
      [18, 42],
      [26, 42],
      [0, 90],
      [-26, 42],
      [-18, 42],
      [-34, 12],
      [-10, 12],
    ];
    const starPts: [number, number][] = Array.from({ length: 16 }, (_, i) => {
      const ang = (i * Math.PI) / 8;
      const r = i % 2 === 0 ? 40 : 18;
      return [+(Math.cos(ang) * r).toFixed(2), +(42 + Math.sin(ang) * r).toFixed(2)] as [number, number];
    });
    const bellPts: [number, number][] = [
      [-28, 0],
      [28, 0],
      [22, 16],
      [18, 48],
      [12, 66],
      [6, 76],
      [0, 80],
      [-6, 76],
      [-12, 66],
      [-18, 48],
      [-22, 16],
    ];

    await buildShape('Tree', treePts);
    await buildShape('Star', starPts);
    await buildShape('Bell', bellPts, [0, 70]);
  }, 30_000);
});
