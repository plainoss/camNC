import { addPartCut, addRectangle, createCadDocument, createCadPart, type CadDocument } from '@wbcnc/cad';
import type { CadReport } from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import { cutterCheck, cutterFitNotes, requestedCutter, requestedThinStock } from './cutterFit';

/** A seat and the tenon it is about to be mortised for; `mortised` adds the Subtract. */
function seat() {
  const board = createCadPart('Seat', 18);
  board.sketch = addRectangle(board.sketch, { x: 0, y: 0, width: 200, height: 200, dimensioned: true, positioned: true });
  board.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  const tenon = createCadPart('Tenon', 18);
  tenon.sketch = addRectangle(tenon.sketch, { x: 80, y: 91, width: 40, height: 18, dimensioned: true, positioned: true });
  tenon.placement = { position: [0, 0, 9], rotation: [0, 0, 0, 1] };
  const base: CadDocument = { ...createCadDocument('Seat'), parts: [board, tenon] };
  const mortised = addPartCut(base, [tenon.id], [board.id], { value: 0.2 }, { diameter: 6 }).document;
  return { base, mortised };
}
const unreached = (report: Partial<CadReport> = {}): CadReport => ({
  ok: true,
  status: 'solved',
  errors: [],
  parts: [],
  warnings: [
    {
      code: 'corner-unreachable',
      message: "The ⌀6 bit doesn't reach 4 of the 4 corners of the opening Tenon cuts in Seat, missing by up to 0.1 mm.",
      part: 'Seat',
    },
  ],
  ...report,
});

describe('cutter fit for mortise requests', () => {
  it('reads the cutter the user names, the latest one winning', () => {
    expect(requestedCutter(['Mortise the seat for the leg tenons; I cut with a 6 mm end mill.'])).toBe(6);
    expect(requestedCutter(['Use a 3.175mm bit.', 'Actually the cutter is 4 mm.'])).toBe(4);
    expect(requestedCutter(['A 1/4" bit for the dados.'])).toBe(6.35);
    expect(requestedCutter(['Make the seat 18 mm thick with mortises.'])).toBeUndefined();
    expect(requestedCutter(['Mortise the seat; 6 mm end mill.', 'Make the tenon a bit 2 mm longer.'])).toBe(6);
    expect(requestedCutter(['Make the mortises a bit 1 mm wider'])).toBeUndefined();
    expect(requestedCutter(['The bit ⌀6 mm.', 'Use a bit of 4 mm.'])).toBe(4);
    expect(requestedCutter(['Bed length: 100 mm, Board thickness: 3 mm, Cutter diameter: 1.5 mm'])).toBe(1.5);
    expect(requestedCutter(['cutter diameter = 3 mm'])).toBe(3);
    expect(requestedCutter(['tannenbaum steckbar, ca 10 cm hoch, 3mm mdf', '3mm Fräser'])).toBe(3);
    expect(requestedCutter(['Fräser: 3 mm', 'Schaftfräser 2 mm'])).toBe(2);
    expect(requestedCutter(['tannenbaum steckbar, ca 10 cm hoch, 3mm mdf'])).toBeUndefined();
    expect(requestedThinStock(['tannenbaum steckbar, ca 10 cm hoch, 3mm mdf'])).toBe(3);
    expect(requestedThinStock(['Aus 2,5 mm Sperrholz'])).toBe(2.5);
    expect(requestedThinStock(['aus 3 mm starkem MDF'])).toBe(3);
    expect(requestedThinStock(['mit 2,5 mm dickem Birkensperrholz'])).toBe(2.5);
    expect(requestedThinStock(['3mm Multiplex'])).toBe(3);
    expect(requestedThinStock(['3mm mdf', 'Actually make it 18mm birch plywood'])).toBeUndefined();
    expect(requestedThinStock(['18mm birch plywood'])).toBeUndefined();
  });

  it('recognizes German joinery requests for cutterCheck', () => {
    const { base, mortised } = seat();
    expect(cutterCheck(['tannenbaum steckbar, 3mm Fräser'], base, mortised, undefined)).toMatchObject({
      passed: false,
      expected: 3,
      actual: 3.175,
    });
    expect(cutterCheck(['tannenbaum steckbar, 3mm Fräser'], base, mortised, 3)).toBeUndefined();
  });

  it('counts a mortise check only when it was made with the named cutter', () => {
    const { base, mortised } = seat();
    const asked = ['Mortise the seat for the tenon. I cut with a 6 mm end mill.'];
    expect(cutterCheck(asked, base, mortised, undefined)).toMatchObject({ passed: false, expected: 6, actual: 3.175 });
    expect(cutterCheck(asked, base, mortised, 3.175)?.message).toMatch(/bit: 6/);
    expect(cutterCheck(asked, base, mortised, 6)).toBeUndefined();
    // No joint asked for, or no Cut parts step changed: nothing to hold to the cutter.
    expect(cutterCheck(['Make it wider. 6 mm end mill.'], base, mortised, undefined)).toBeUndefined();
    expect(cutterCheck(asked, mortised, mortised, undefined)).toBeUndefined();
  });

  it('names an unknown cutter and each mortise whose corners stay out of reach', () => {
    const { base, mortised } = seat();
    expect(cutterFitNotes(['Mortise the seat for the tenon.'], base, mortised, unreached({ warnings: [] }))).toEqual([
      expect.stringMatching(/No cutter diameter was given.*default ⌀3.175 mm bit/),
    ]);
    const notes = cutterFitNotes(['Mortise the seat for the tenon with a 6 mm cutter.'], base, mortised, unreached());
    expect(notes).toEqual([expect.stringMatching(/opening Tenon cuts in Seat/)]);
    const customBitNotes = cutterFitNotes(['Mortise the seat for the tenon.'], base, mortised, unreached({ warnings: [] }), 1.5);
    expect(customBitNotes).toEqual([expect.stringMatching(/custom ⌀1\.5 mm bit/)]);
  });
});
