import { createCadDocument } from '@wbcnc/cad';
import { editCad, frameStool, panelChair, stepStool, type CadReport } from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import { structuralWarnings } from './structuralWarnings';

const report = (parts: { name: string; at: number[]; size: number[] }[]) => ({ assembly: { parts } }) as unknown as CadReport;
const codes = (input: CadReport) => structuralWarnings(input).map(warning => `${warning.code}:${warning.part ?? ''}`);

describe('structuralWarnings', () => {
  it('flags a part that touches nothing, a tall narrow piece and a thin stick', () => {
    const tall = report([
      { name: 'Left', at: [0, 0, 0], size: [18, 250, 1800] },
      { name: 'Right', at: [282, 0, 0], size: [18, 250, 1800] },
      { name: 'Shelf', at: [18, 0, 900], size: [264, 250, 18] },
      { name: 'Loose', at: [1000, 0, 0], size: [20, 20, 650] },
    ]);
    expect(codes(tall)).toEqual(['floating-part:Loose', 'may-tip:', 'slender-part:Loose']);
  });

  it('stays quiet for a sturdy cupboard and for a single board', () => {
    const cupboard = report([
      { name: 'Left', at: [0, 0, 0], size: [18, 400, 700] },
      { name: 'Right', at: [582, 0, 0], size: [18, 400, 700] },
      { name: 'Top', at: [18, 0, 682], size: [564, 400, 18] },
    ]);
    expect(codes(cupboard)).toEqual([]);
    expect(codes(report([{ name: 'Side', at: [0, 0, 0], size: [18, 300, 1200] }]))).toEqual([]);
  });

  it('does not flag an inset door with a reveal, a shelf on pins between its sides, or ordinary stool legs', () => {
    const cabinet = report([
      { name: 'Left', at: [0, 0, 0], size: [18, 300, 700] },
      { name: 'Right', at: [482, 0, 0], size: [18, 300, 700] },
      { name: 'Top', at: [0, 0, 682], size: [500, 300, 18] },
      // Clearance of 1 mm to each side, resting on pins that aren't modelled.
      { name: 'Shelf', at: [19, 0, 350], size: [462, 280, 18] },
      // Inset between the sides with a 2 mm reveal all round.
      { name: 'Door', at: [20, -20, 2], size: [460, 18, 678] },
    ]);
    expect(codes(cabinet)).toEqual([]);
    const stool = report([
      { name: 'Seat', at: [0, 0, 650], size: [300, 300, 25] },
      ...[0, 270].flatMap(x => [0, 270].map(y => ({ name: `Leg ${x}-${y}`, at: [x, y, 0], size: [30, 30, 650] }))),
    ]);
    expect(codes(stool)).toEqual([]);
  });

  it('flags elevated unjoined parts when document is supplied and stays quiet when joined or face-attached', async () => {
    const unjoined = await editCad(
      createCadDocument(),
      d => {
        const left = d.newPart('Left', { thickness: 6 });
        left.profile.rect({ at: [0, 0], w: 80, h: 100 });
        left.drawOn('right', { offset: 0 });
        const right = d.newPart('Right', { thickness: 6 });
        right.profile.rect({ at: [0, 0], w: 80, h: 100 });
        right.drawOn('right', { offset: 94 });
        // Elevated loft floor touching the inner faces of Left/Right, but with no joint/subtract or drawnOn face attachment.
        const loft = d.newPart('Loft', { thickness: 6 });
        loft.profile.rect({ at: [6, 0], w: 88, h: 80 });
        loft.drawOn('top', { offset: 50 });
      },
      { toolpaths: false }
    );
    expect(unjoined.scriptError).toBeUndefined();
    expect(structuralWarnings(unjoined.report).map(w => w.code)).toEqual([]);
    expect(structuralWarnings(unjoined.report, unjoined.document).map(w => `${w.code}:${w.part}`)).toEqual(['unjoined-part:Loft']);

    const joined = await editCad(
      createCadDocument(),
      d => {
        const left = d.newPart('Left', { thickness: 6 });
        left.profile.rect({ at: [0, 0], w: 80, h: 100 });
        left.drawOn('right', { offset: 0 });
        const right = d.newPart('Right', { thickness: 6 });
        right.profile.rect({ at: [0, 0], w: 80, h: 100 });
        right.drawOn('right', { offset: 94 });
        const loft = d.newPart('Loft', { thickness: 6 });
        loft.profile.rect({ at: [3, 0], w: 94, h: 80 });
        loft.drawOn('top', { offset: 50 });
        d.subtract(left, { with: loft });
        d.subtract(right, { with: loft });
        // Elevated cap attached to Left's top face via drawOn.
        const cap = d.newPart('Cap', { thickness: 6 });
        cap.profile.rect({ at: [0, 0], w: 100, h: 80 });
        cap.drawOn(left.face('top'), { offset: 0 });
      },
      { toolpaths: false }
    );
    expect(joined.scriptError).toBeUndefined();
    expect(structuralWarnings(joined.report, joined.document)).toEqual([]);
  });

  it('checks source part IDs in partCuts for elevated copies', async () => {
    const familyJoined = await editCad(
      createCadDocument(),
      d => {
        const left = d.newPart('Left', { thickness: 6 });
        left.profile.rect({ at: [0, 0], w: 80, h: 120 });
        left.drawOn('right', { offset: 0 });
        const shelf = d.newPart('Shelf', { thickness: 6 });
        shelf.profile.rect({ at: [3, 0], w: 97, h: 80 });
        shelf.drawOn('top', { offset: 0 });
        shelf.copy({ at: [0, 0, 60] });
        d.subtract(left, { with: shelf });
      },
      { toolpaths: false }
    );
    expect(familyJoined.scriptError).toBeUndefined();
    expect(structuralWarnings(familyJoined.report, familyJoined.document)).toEqual([]);

    const unjoinedCopy = await editCad(
      createCadDocument(),
      d => {
        const left = d.newPart('Left', { thickness: 6 });
        left.profile.rect({ at: [0, 0], w: 80, h: 120 });
        left.drawOn('right', { offset: 0 });
        const shelf = d.newPart('Shelf', { thickness: 6 });
        shelf.profile.rect({ at: [3, 0], w: 97, h: 80 });
        shelf.drawOn('top', { offset: 0 });
        const upper = shelf.copy({ at: [0, 0, 60] });
        const top = shelf.copy({ at: [0, 0, 100] });
        d.subtract(left, { with: top });
        void upper;
      },
      { toolpaths: false }
    );
    expect(unjoinedCopy.scriptError).toBeUndefined();
    expect(structuralWarnings(unjoinedCopy.report, unjoinedCopy.document).map(w => `${w.code}:${w.part}`)).toEqual([
      'unjoined-part:Shelf 2',
    ]);
  });

  it('exempts parts joined by a document.constructions furniture plan while still flagging genuinely floating parts', async () => {
    const stoolWithFloating = await editCad(
      createCadDocument(),
      d => {
        stepStool()(d);
        const floating = d.newPart('Floating shelf', { thickness: 18 });
        floating.profile.rect({ at: [20, 20], w: 200, h: 160 });
        floating.drawOn('top', { offset: 120 });
      },
      { toolpaths: false }
    );
    expect(stoolWithFloating.scriptError).toBeUndefined();
    expect(structuralWarnings(stoolWithFloating.report, stoolWithFloating.document).map(w => `${w.code}:${w.part}`)).toEqual([
      'unjoined-part:Floating shelf',
    ]);

    for (const pattern of [stepStool(), frameStool(), panelChair()]) {
      const built = await editCad(createCadDocument(), pattern, { toolpaths: false });
      expect(built.scriptError).toBeUndefined();
      expect(structuralWarnings(built.report, built.document)).toEqual([]);
    }
  });
});
