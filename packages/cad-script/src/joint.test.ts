import { designSteps } from '@wbcnc/cad';
import { expect, it } from 'vitest';
import { editCad, type DesignEdit, type Len } from './index';

/** A shelf lying on the top plane whose back edge meets a back panel standing on the front plane, at y 200–218. */
const shelf =
  (options?: Parameters<DesignEdit['joint']>[2], into = 0) =>
  (d: DesignEdit) => {
    const back = d.newPart('Back', { thickness: 18 });
    back.profile.rect({ at: [0, 0], w: 300, h: 400 });
    back.drawOn('front', { offset: '-218mm' });
    const board = d.newPart('Shelf', { thickness: 18 });
    board.profile.rect({ at: [0, 0], w: 300, h: 200 + into });
    board.drawOn('top', { offset: '100mm' });
    d.joint(board, back, options);
  };

it('joins a shelf to a back panel with tabs through slots that the bit reaches', async () => {
  const { document, report } = await editCad(null, shelf({ cornerRelief: { dogbone: 3.175 } }));
  expect(report.errors).toEqual([]);
  expect(report.warnings).toEqual([]);
  expect(document.partCuts![0]).toMatchObject({ tools: [expect.any(String)], joint: { style: 'tabs' }, clearance: 0.1 });
  const slots = report.parts.find(part => part.name === 'Back')!.cuts;
  // A 300 mm edge gets three tabs: (300 − 20) / 5 = 56 mm each, 18 mm thick, grown by the fit on each side.
  expect(slots.map(cut => cut.size)).toEqual([
    [56.2, 18.2],
    [56.2, 18.2],
    [56.2, 18.2],
  ]);
  expect(slots.every(cut => cut.through)).toBe(true);
});

it('cuts a shelf drawn into the back panel back to its face, and makes a blind housed tenon', async () => {
  const { report } = await editCad(null, shelf({ style: 'housed', count: 1, cornerRelief: { dogbone: 3.175 } }, 9));
  expect(report.errors).toEqual([]);
  expect(report.warnings).toEqual([]);
  const cuts = report.parts.find(part => part.name === 'Back')!.cuts;
  expect(cuts.map(cut => [cut.through, cut.to])).toEqual([
    [false, 3.1],
    [false, 13.1],
  ]);
});

it('refuses an unknown joint style', async () => {
  expect((await editCad(null, shelf({ style: 'dovetail' as never }))).scriptError).toMatch(/joint.style must be/);
});

/** Two rails with tenons drawn into their profiles, through a head board and a foot board, and Cut parts steps. */
const subtractBed = (d: DesignEdit) => {
  d.variable('board', '3mm');
  d.variable('fit', '0.1mm');
  d.variable('railBottom', '8mm');
  d.variable('railHeight', '12mm');
  const end = (name: string, offset: Len) => {
    const part = d.newPart(name, { thickness: 'board' });
    part.profile.rect({ at: [0, 0], w: 60, h: 40 });
    part.drawOn('front', { offset, inward: true });
    return part;
  };
  const head = end('Headboard', 0);
  const foot = end('Footboard', '-97mm');
  const rail = (name: string, offset: number) => {
    const part = d.newPart(name, { thickness: 'board' });
    part.profile.polygon([
      [0, 10],
      [3, 10],
      [3, 8],
      [97, 8],
      [97, 10],
      [100, 10],
      [100, 18],
      [97, 18],
      [97, 20],
      [3, 20],
      [3, 18],
      [0, 18],
    ]);
    part.drawOn('right', { offset });
    return part;
  };
  const rails = [rail('Left rail', 6), rail('Right rail', 51)];
  d.subtract(head, { with: rails, clearance: 'fit' });
  d.subtract(foot, { with: rails, clearance: 'fit' });
};

it('turns a Subtract into a Joint, with the tenon parts redrawn as plain boards', async () => {
  const start = (await editCad(null, subtractBed)).document;
  const { document, report, scriptError } = await editCad(start, d => {
    // Each Subtract made a Joint, the next is Boolean 1: name them by ID.
    for (const step of start.partCuts!) d.step(step.id).set({ style: 'tabs', count: 1, shoulder: 2 });
    for (const name of ['Left rail', 'Right rail']) {
      const rail = d.part(name);
      rail.profile.clear();
      rail.profile.rect({ at: [0, 'railBottom'], w: 100, h: 'railHeight' });
    }
  });
  expect(scriptError).toBeUndefined();
  expect(report.errors).toEqual([]);
  // The steps keep their identity, tools, targets and fit.
  expect(document.partCuts!.map(step => step.id)).toEqual(start.partCuts!.map(step => step.id));
  expect(document.partCuts!.every(step => step.operation === undefined)).toBe(true);
  expect(document.partCuts!.map(step => [step.joint, step.clearanceExpression])).toEqual([
    [{ style: 'tabs', count: 1, shoulder: 2 }, 'fit'],
    [{ style: 'tabs', count: 1, shoulder: 2 }, 'fit'],
  ]);
  expect(
    designSteps(document)
      .filter(step => step.kind === 'partCut')
      .map(step => step.label)
  ).toEqual(['Joint 1', 'Joint 2']);
  // The rails are plain boards again, with one 8 mm tab drawn at each end through a slot in each end board.
  const rail = report.parts.find(part => part.name === 'Left rail')!;
  expect(rail.sketches[0]!.entities).toHaveLength(4);
  expect(rail.outline).toEqual({ at: [0, 8], size: [100, 12] });
  const steps = (report.steps ?? []).filter(step => step.kind === 'partCut');
  expect(steps.map(step => step.kind === 'partCut' && step.joint)).toEqual([
    { style: 'tabs', count: 1, shoulder: 2 },
    { style: 'tabs', count: 1, shoulder: 2 },
  ]);
  for (const name of ['Headboard', 'Footboard'])
    expect(report.parts.find(part => part.name === name)!.cuts.map(cut => [cut.size, cut.through])).toEqual([
      [[3.2, 8.2], true],
      [[3.2, 8.2], true],
    ]);
});

it("changes a Joint's settings, puts one back to its default, and refuses what isn't a joint", async () => {
  const start = (await editCad(null, shelf({ style: 'tenon', count: 2 }))).document;
  const changed = await editCad(start, d => d.step('Joint 1').set({ style: 'housed', count: null, housing: 4, cornerRelief: 'off' }));
  expect(changed.scriptError).toBeUndefined();
  expect(changed.document.partCuts![0]).toMatchObject({ joint: { style: 'housed', housing: 4 }, cornerRelief: null });
  expect(changed.document.partCuts![0]!.joint).not.toHaveProperty('count');
  expect((await editCad(start, d => d.step('Joint 1').set({ count: '2mm' }))).scriptError).toMatch(/^Count "2mm": Use a unitless value/);
  expect((await editCad(start, d => d.step('Joint 1').set({ style: 'dovetail' as never }))).scriptError).toMatch(/style must be/);
  const bed = (await editCad(null, subtractBed)).document;
  expect((await editCad(bed, d => d.step('Boolean 1').set({ count: 1 }))).scriptError).toMatch(/Give it a style/);
});
