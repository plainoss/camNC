import { expect, it } from 'vitest';
import { editCad, type DesignEdit } from './index';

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
