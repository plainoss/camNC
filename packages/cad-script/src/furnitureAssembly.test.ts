import { setImmediate } from 'node:timers/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  addRectangle,
  createCadPart,
  parseCadDocument,
  setCadVariable,
  solveCadDocumentNow,
  type CadConstructionAssemblyStep,
  type CadDocument,
  type EvaluatedCadPart,
} from '@wbcnc/cad';
import { editCad, type CadEditResult } from './edit';
import { checkFurnitureAssembly } from './furnitureAssembly';
import { checkFurnitureHardware } from './furnitureHardware';
import { planCutterDiameter } from './furnitureJoints';
import { frameStool } from './frameStool';
import { panelChair } from './panelChair';

const assembly = (document: CadDocument) => {
  const solved = solveCadDocumentNow(document);
  return checkFurnitureAssembly(solved.document, solved.parts, solved.document.constructions![0]!);
};
const assemblyWithParts = (document: CadDocument, parts: readonly EvaluatedCadPart[]) =>
  checkFurnitureAssembly(document, parts, document.constructions![0]!);
const failing = (document: CadDocument) => assembly(document).filter(check => !check.passed);
const failingWithParts = (document: CadDocument, parts: readonly EvaluatedCadPart[]) =>
  assemblyWithParts(document, parts).filter(check => !check.passed);
const withVariable = (document: CadDocument, name: string, expression: string) => {
  const variable = document.variables!.find(v => v.name === name)!;
  const changed = setCadVariable(document, { id: variable.id, name, expression });
  if ('error' in changed) throw new Error(changed.error);
  return changed.document;
};
const withAssembly = (document: CadDocument, change: (steps: CadDocument['constructions'] & object) => void) => {
  const next = structuredClone(document);
  change(next.constructions!);
  return next;
};

let stoolResult: CadEditResult, stoolReloaded: CadDocument, stoolReloadedSolved: ReturnType<typeof solveCadDocumentNow>;
let chairResult: CadEditResult, chairReloaded: CadDocument, chairReloadedSolved: ReturnType<typeof solveCadDocumentNow>;
let chair20Solved: ReturnType<typeof solveCadDocumentNow> | undefined;
const solvedChair20 = () => (chair20Solved ??= solveCadDocumentNow(withVariable(chairReloaded, 'board', '20mm')));
beforeAll(async () => {
  stoolResult = await editCad(null, frameStool(), { toolpaths: false });
  // Yield between synchronous multi-part solves/sweeps so Vitest's worker RPC never starves (see testSetup.ts).
  await setImmediate();
  stoolReloaded = parseCadDocument(JSON.parse(JSON.stringify(stoolResult.document)));
  stoolReloadedSolved = solveCadDocumentNow(stoolReloaded);
  await setImmediate();
  chairResult = await editCad(null, panelChair(), { toolpaths: false });
  await setImmediate();
  chairReloaded = parseCadDocument(JSON.parse(JSON.stringify(chairResult.document)));
  chairReloadedSolved = solveCadDocumentNow(chairReloaded);
}, 180_000);

describe.each([
  {
    name: 'frame stool',
    built: () => ({ result: stoolResult, reloaded: stoolReloaded, solved: stoolReloadedSolved }),
    edit: ['board', '22mm'] as const,
  },
  {
    name: 'panel chair',
    built: () => ({ result: chairResult, reloaded: chairReloaded, solved: chairReloadedSolved }),
    edit: ['board', '20mm'] as const,
  },
] as const)('$name assembly order', { timeout: 90_000 }, ({ built, edit }) => {
  it('inserts every piece along its stated direction, also after reload and a stock edit', async () => {
    const { result, reloaded, solved } = built();
    expect(result.scriptError).toBeUndefined();
    const checks = assemblyWithParts(solved.document, solved.parts);
    expect(checks.filter(c => !c.passed)).toEqual([]);
    // Every step that brings pieces together was swept, not skipped.
    const plan = reloaded.constructions![0]!;
    expect(checks.filter(c => c.check.includes('travel into place'))).toHaveLength(plan.assembly.filter(s => s.moving).length);
    await setImmediate();
    const [name, expression] = edit;
    if (name === 'board' && expression === '20mm' && reloaded === chairReloaded) {
      const chair20 = solvedChair20();
      expect(failingWithParts(chair20.document, chair20.parts)).toEqual([]);
    } else expect(failing(withVariable(reloaded, name, expression))).toEqual([]);
  });

  it('refuses an impossible order: the second side fitted before the crosspieces go in', () => {
    const { solved } = built();
    const swapped = withAssembly(solved.document, ([plan]) => {
      const fit = plan!.assembly.findIndex(s => s.action === 'fit-second-side');
      const [step] = plan!.assembly.splice(fit, 1);
      plan!.assembly.unshift(step!);
    });
    expect(failingWithParts(swapped, solved.parts).some(c => c.check.includes('travel into place'))).toBe(true);
  });

  it('refuses a piece pushed in the wrong way, and a step that names no moving piece', async () => {
    const { solved } = built();
    const reversed = withAssembly(solved.document, ([plan]) => {
      const fit = plan!.assembly.find(s => s.action === 'fit-second-side')!;
      fit.axis = fit.axis === '-x' ? '+x' : '-x';
    });
    expect(failingWithParts(reversed, solved.parts).some(c => c.check.includes('travel into place') && c.id.includes('meets'))).toBe(true);
    await setImmediate();
    const unstated = withAssembly(solved.document, ([plan]) => {
      delete plan!.assembly.find(s => s.action === 'fit-second-side')!.moving;
    });
    expect(failingWithParts(unstated, solved.parts).some(c => c.check.includes('says which members move'))).toBe(true);
  });
});

it('refuses a seat screw a block below the cleat hides from the driver', () => {
  const plan = stoolReloadedSolved.document.constructions![0]!;
  const cutter = planCutterDiameter(stoolReloadedSolved.document, plan);
  expect(checkFurnitureHardware(stoolReloadedSolved.document, stoolReloadedSolved.parts, plan, cutter).filter(c => !c.passed)).toEqual([]);
  // A block inside the frame, not part of the plan, right where the screws are driven up from.
  const block = createCadPart('Shelf block', 18);
  block.sketch = addRectangle(block.sketch, { x: 70, y: 100, width: 200, height: 140, dimensioned: true, positioned: true });
  block.placement = { position: [0, 0, 570], rotation: [0, 0, 0, 1] };
  const blocked = solveCadDocumentNow({ ...stoolResult.document, parts: [...stoolResult.document.parts, block] });
  const failures = checkFurnitureHardware(blocked.document, blocked.parts, plan, cutter).filter(c => !c.passed);
  expect(failures.some(c => c.check.includes('access below the attachment'))).toBe(true);
}, 180_000);

it("refuses the chair's seat keys going in before the front apron's once 20 mm stock makes them meet", async () => {
  const chair20 = solvedChair20();
  expect(chair20.status).toBe('solved');
  expect(chair20.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  await setImmediate();
  const seatFirst = withAssembly(chair20.document, ([plan]) => {
    const seatKey = (step: CadConstructionAssemblyStep) => step.action === 'install-keys' && step.roles[0]!.startsWith('Seat-');
    const keys = plan!.assembly.filter(seatKey);
    plan!.assembly = plan!.assembly.filter(step => !seatKey(step));
    plan!.assembly.splice(
      plan!.assembly.findIndex(step => step.action === 'install-keys'),
      0,
      ...keys
    );
  });
  expect(failingWithParts(seatFirst, chair20.parts).find(c => c.check.includes('travel into place'))?.id).toMatch(
    /Front apron-.*-key-1 meets Seat-/
  );
}, 180_000);
