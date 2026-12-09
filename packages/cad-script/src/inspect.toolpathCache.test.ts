import { createCadDocument, createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { planBoard } from '@wbcnc/cam';
import { beforeAll, expect, it, vi } from 'vitest';
import { cupboard, editCad, inspectCadDocument } from './index';

vi.mock('@wbcnc/cam', async importOriginal => {
  const cam = await importOriginal<typeof import('@wbcnc/cam')>();
  return { ...cam, planBoard: vi.fn(cam.planBoard) };
});

const summaries = (report: Awaited<ReturnType<typeof inspectCadDocument>>['report']) =>
  report.parts.map(part => [part.name, part.toolpaths]);

let design: CadDocument;
beforeAll(async () => {
  const result = await editCad(
    createPlateDocument(),
    cupboard({ name: 'Cupboard', width: '600mm', height: '400mm', depth: '300mm', board: '18mm', shelves: 1, at: [100, 0, 0] })
  );
  expect(result.ok).toBe(true);
  design = result.document;
}, 60_000);

it('plans each part once, however often the same design is inspected', async () => {
  const first = await inspectCadDocument(design);
  vi.mocked(planBoard).mockClear();
  const again = await inspectCadDocument(structuredClone(design));
  expect(planBoard).not.toHaveBeenCalled();
  expect(summaries(again.report)).toEqual(summaries(first.report));
  expect(again.report.parts.filter(part => part.toolpaths).length).toBeGreaterThan(1);
}, 60_000);

it('plans again only the parts that changed', async () => {
  await inspectCadDocument(design);
  vi.mocked(planBoard).mockClear();
  // The edit inspects its result, the way the assistant's check does.
  const deeper = await editCad(design, d => d.existingFolder('Cupboard', d => d.variable('depth', '320mm')));
  expect(deeper.ok).toBe(true);
  const cupboardParts = new Set(deeper.document.folders![0]!.partIds);
  const plate = deeper.document.parts.find(part => !cupboardParts.has(part.id))!;
  const { report } = deeper;
  // Every cupboard part got deeper, so each is planned again; the unchanged plate keeps its summary.
  const planned = vi.mocked(planBoard).mock.calls.map(([board]) => board.name);
  expect(planned.length).toBeGreaterThan(0);
  expect(planned).not.toContain(plate.name);
  expect(report.parts.find(part => part.name === plate.name)!.toolpaths).toBeDefined();
}, 60_000);

it('gives each report its own summary', async () => {
  const first = await inspectCadDocument(design);
  const part = first.report.parts.find(candidate => candidate.toolpaths)!;
  part.toolpaths!.warnings.push('changed by a caller');
  const again = await inspectCadDocument(design);
  expect(again.report.parts.find(candidate => candidate.name === part.name)!.toolpaths!.warnings).not.toContain('changed by a caller');
}, 60_000);

it('reuses cached plans across symmetric parts, translated origins, and rebuilt part IDs while keeping per-part labels', async () => {
  vi.mocked(planBoard).mockClear();
  const build = (leftName: string, rightName: string) =>
    editCad(
      createCadDocument(),
      d => {
        const left = d.newPart(leftName, { thickness: 18 });
        left.profile.rect({ at: [0, 0], w: 123, h: 87 });
        left.drawOn('top');
        const tenonA = d.newPart('TenonA', { thickness: 18 });
        tenonA.profile.rect({ at: [20, 20], w: 20, h: 12 });
        tenonA.drawOn('top', { offset: '9mm' });
        d.subtract(left, { with: tenonA, clearance: '0mm' });

        const right = d.newPart(rightName, { thickness: 18 });
        right.profile.rect({ at: [300, 150], w: 123, h: 87 });
        right.drawOn('top');
        const tenonB = d.newPart('TenonB', { thickness: 18 });
        tenonB.profile.rect({ at: [320, 170], w: 20, h: 12 });
        tenonB.drawOn('top', { offset: '9mm' });
        d.subtract(right, { with: tenonB, clearance: '0mm' });
      },
      { toolpaths: false }
    );

  const first = await build('LeftWallA', 'RightWallA');
  expect(first.ok).toBe(true);
  vi.mocked(planBoard).mockClear();
  const inspectedA = await inspectCadDocument(first.document);
  // LeftWallA and RightWallA share one plan; TenonA and TenonB share one plan => 2 planBoard calls instead of 4.
  expect(planBoard).toHaveBeenCalledTimes(2);
  const leftReport = inspectedA.report.parts.find(p => p.name === 'LeftWallA')!;
  const rightReport = inspectedA.report.parts.find(p => p.name === 'RightWallA')!;
  expect(leftReport.toolpaths?.cornerReach?.[0]?.ref).toBe('TenonA');
  expect(rightReport.toolpaths?.cornerReach?.[0]?.ref).toBe('TenonB');
  expect(rightReport.toolpaths?.warnings.every(w => w.startsWith('RightWallA:'))).toBe(true);

  // Rebuilding the same geometry from scratch (all new partIds and names) reuses every cached summary.
  const rebuilt = await build('LeftWallB', 'RightWallB');
  expect(rebuilt.ok).toBe(true);
  vi.mocked(planBoard).mockClear();
  const inspectedB = await inspectCadDocument(rebuilt.document);
  expect(planBoard).not.toHaveBeenCalled();
  const leftB = inspectedB.report.parts.find(p => p.name === 'LeftWallB')!.toolpaths!;
  expect(leftB.warnings.every(w => w.startsWith('LeftWallB:'))).toBe(true);
  expect({ ...leftB, warnings: [] }).toEqual({ ...leftReport.toolpaths, warnings: [] });

  // Changing the CAM bit invalidates and replans once per unique geometry.
  vi.mocked(planBoard).mockClear();
  const smallerBit = await inspectCadDocument(rebuilt.document, new Map(), { bit: 2 });
  expect(planBoard).toHaveBeenCalledTimes(2);
  expect(smallerBit.report.parts.find(p => p.name === 'LeftWallB')!.toolpaths!.bit).toBe(2);
}, 60_000);

it('stops before planning parts when aborted via signal', async () => {
  vi.mocked(planBoard).mockClear();
  const controller = new AbortController();
  controller.abort();
  await expect(inspectCadDocument(design, new Map(), { signal: controller.signal })).rejects.toThrow();
  expect(planBoard).not.toHaveBeenCalled();
}, 60_000);
