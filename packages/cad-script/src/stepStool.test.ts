import { beforeAll, describe, expect, it } from 'vitest';
import {
  cadPartsToCut,
  constructionReferenceIssues,
  parseCadDocument,
  setCadVariable,
  solveCadDocumentNow,
  type CadConstruction,
  type CadDocument,
} from '@wbcnc/cad';
import { editCad, type CadEditResult } from './edit';
import { addedUnplannedFurniturePieces } from './furnitureCoverage';
import { checkFurnitureHardware } from './furnitureHardware';
import { checkFurnitureConstruction, checkFurnitureJoints, planCutterDiameter } from './furnitureJoints';
import { inspectCadDocument } from './inspect';
import { stepStool } from './stepStool';

const failingJoints = (document: CadDocument, plan: CadConstruction) => {
  const solved = solveCadDocumentNow(document);
  return checkFurnitureJoints(solved.document, solved.parts, plan).filter(c => !c.passed);
};
const failingHardware = (document: CadDocument, plan: CadConstruction) => {
  const solved = solveCadDocumentNow(document);
  return checkFurnitureHardware(solved.document, solved.parts, plan, planCutterDiameter(solved.document, plan)).filter(c => !c.passed);
};
const withVariable = (document: CadDocument, name: string, expression: string) => {
  const variable = document.variables!.find(v => v.name === name)!;
  const changed = setCadVariable(document, { id: variable.id, name, expression });
  if ('error' in changed) throw new Error(changed.error);
  return changed.document;
};

describe('step stool pattern', { timeout: 90_000 }, () => {
  let result: CadEditResult, reloaded: CadDocument, reloadedSolved: ReturnType<typeof solveCadDocumentNow>, plan: CadConstruction;

  beforeAll(async () => {
    result = await editCad(null, stepStool());
    reloaded = parseCadDocument(JSON.parse(JSON.stringify(result.document)));
    reloadedSolved = solveCadDocumentNow(reloaded);
    plan = reloaded.constructions![0]!;
  }, 180_000);

  it('builds a default 350x240x220 mm plywood step stool with 0 errors/warnings and passes construction checks', () => {
    expect(result.scriptError).toBeUndefined();
    expect(result.report.errors).toEqual([]);
    expect(result.report.warnings).toEqual([]);
    expect(result.report.assembly?.collisions).toEqual([]);
    const bodies = result.report.assembly!.parts;
    expect(bodies).toHaveLength(8);
    for (const [axis, size] of [350, 240, 220].entries()) {
      expect(Math.min(...bodies.map(b => b.at[axis]!))).toBeCloseTo(0, 6);
      expect(Math.max(...bodies.map(b => b.at[axis]! + b.size[axis]!))).toBeCloseTo(size, 6);
    }
    expect(addedUnplannedFurniturePieces(null, reloaded)).toEqual([]);
    expect(constructionReferenceIssues(reloaded)).toEqual([]);
    expect(plan.recipe).toBe('frame-stool-glued-v1');
    expect(plan.materials.every(m => m.kind === 'plywood')).toBe(true);
    expect(plan.connections.filter(c => c.kind === 'glued-shouldered-tenon')).toHaveLength(10);
    expect(plan.connections.filter(c => c.kind === 'seat-attachment')).toHaveLength(2);
    expect(plan.hardware).toHaveLength(4);
    expect(plan.adhesive?.kind).toBe('PVA-wood-glue');

    const checks = checkFurnitureConstruction(reloadedSolved.document, reloadedSolved.parts, plan);
    expect(checks.filter(c => !c.passed)).toEqual([]);
    expect(checks.filter(c => c.check.includes('engages its receivers'))).toHaveLength(10);
    const webs = checks.filter(c => c.check.includes('keep a web'));
    expect(webs.length).toBeGreaterThan(0);
    expect(Math.min(...webs.map(c => c.actual!))).toBeGreaterThanOrEqual(5);

    const blanks = cadPartsToCut(reloadedSolved.document, reloadedSolved.parts).flatMap(entry => entry.names);
    expect(blanks).toHaveLength(8);
    expect(blanks.some(name => /screw|washer/i.test(name))).toBe(false);
  });

  it('supports a kids step stool prompt (18mm plywood, 35cm wide, 22cm tall) with 0 errors/warnings', async () => {
    const kids = await editCad(null, stepStool({ width: '350mm', height: '220mm', board: '18mm', name: 'Kids step stool' }));
    expect(kids.scriptError).toBeUndefined();
    expect(kids.report.errors).toEqual([]);
    expect(kids.report.warnings).toEqual([]);
    expect(addedUnplannedFurniturePieces(null, kids.document)).toEqual([]);
  });

  it.each([
    { label: 'compact minimum 15mm', width: '240mm', depth: '180mm', height: '160mm', board: '15mm', toolpaths: true },
    { label: 'compact minimum 24mm', width: '240mm', depth: '180mm', height: '160mm', board: '24mm', toolpaths: false },
    { label: 'large maximum 15mm', width: '500mm', depth: '360mm', height: '350mm', board: '15mm', toolpaths: false },
    { label: 'large maximum 24mm', width: '500mm', depth: '360mm', height: '350mm', board: '24mm', toolpaths: true },
    {
      label: 'measured stock with 0.2mm fit',
      width: '320mm',
      depth: '220mm',
      height: '200mm',
      board: '18mm',
      fit: '0.2mm',
      measuredStock: true,
      toolpaths: false,
    },
  ])('solves cleanly with 0 errors/warnings for $label', async ({ label: _label, toolpaths, ...opts }) => {
    const built = await editCad(null, stepStool(opts), { toolpaths });
    expect(built.scriptError).toBeUndefined();
    expect(built.report.errors).toEqual([]);
    expect(built.report.warnings).toEqual([]);
    expect(addedUnplannedFurniturePieces(null, built.document)).toEqual([]);
  });

  it('places cleanly beside existing work with `at`', async () => {
    const first = await editCad(null, stepStool({ name: 'First stool' }), { toolpaths: false });
    const second = await editCad(first.document, stepStool({ name: 'Second stool', at: [450, 0, 0] }), { toolpaths: false });
    expect(second.scriptError).toBeUndefined();
    expect(second.report.errors).toEqual([]);
    expect(second.report.assembly?.collisions).toEqual([]);
    expect(addedUnplannedFurniturePieces(first.document, second.document)).toEqual([]);
  });

  it('refuses shallow tenons, thin shoulders, short screws, and stance narrowed below half height after edits', () => {
    expect(failingJoints(withVariable(reloaded, 'engagement', '4mm'), plan).some(c => c.check.includes('engages its receivers'))).toBe(
      true
    );
    expect(failingJoints(withVariable(reloaded, 'shoulder', '4mm'), plan).some(c => c.check.includes('Shoulders'))).toBe(true);
    expect(failingJoints(withVariable(reloaded, 'height', '600mm'), plan).some(c => c.check.includes('half the seat height'))).toBe(true);
    expect(
      failingHardware(withVariable(reloaded, 'screwLength', '25mm'), plan).some(c => c.check.includes('engages the receiving member'))
    ).toBe(true);
  });

  it('leaves a plan in a switched-off folder unmeasured', async () => {
    const parked = { ...reloaded, folders: reloaded.folders!.map(folder => ({ ...folder, suppressed: true as const })) };
    const { report } = await inspectCadDocument(parked, new Map(), { toolpaths: false });
    expect(report.errors.filter(error => error.code === 'construction-check')).toEqual([]);
  });

  it('refuses out-of-range options and invalid dimensions', async () => {
    expect((await editCad(null, stepStool({ board: '12mm' }), { toolpaths: false })).scriptError).toContain('step-stool pattern needs');
    expect((await editCad(null, stepStool({ height: '120mm' }), { toolpaths: false })).scriptError).toContain('step-stool pattern needs');
    expect((await editCad(null, stepStool({ width: '200mm' }), { toolpaths: false })).scriptError).toContain('step-stool pattern needs');
    expect((await editCad(null, stepStool({ depth: '150mm' }), { toolpaths: false })).scriptError).toContain('step-stool pattern needs');
    expect((await editCad(null, stepStool({ cutter: '4mm' }), { toolpaths: false })).scriptError).toContain('step-stool pattern needs');
    // @ts-expect-error testing runtime unknown option check
    expect((await editCad(null, stepStool({ unknownOption: '1mm' }), { toolpaths: false })).scriptError).toContain(
      'no option unknownOption'
    );
  });
});
