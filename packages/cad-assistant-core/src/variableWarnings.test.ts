import { createCadDocument, type CadDocument } from '@wbcnc/cad';
import { editCad, type DesignEdit } from '@wbcnc/cad-script';
import { describe, expect, it } from 'vitest';
import { fixedSizeWarnings } from './variableWarnings';

type Sizes = { board: string | number; length: string | number; width: string | number; clearance: string | number; bit: string | number };

/**
 * A dollhouse bed as the assistant built one: a headboard and footboard on the front plane, two rails between them on
 * the right plane, and a base housed half a board into the rails, with dogboned joints. `sizes` either gives every size
 * as a number, worked out by hand from a 3 mm board, or as an expression of the board, bit and clearance variables.
 */
function bed(d: DesignEdit, v: Sizes) {
  const fixed = typeof v.board === 'number';
  const n = (expression: string, value: number) => (fixed ? value : expression);
  if (!fixed) {
    d.variable('board', '3mm');
    d.variable('length', '100mm');
    d.variable('width', '66mm');
    d.variable('cutter', '2mm');
    d.variable('fit', '0.1mm');
  }
  const head = d.newPart('Headboard', { thickness: v.board });
  head.profile.rect({ at: [0, 0], w: v.width, h: 40 });
  head.drawOn('front', { offset: 0, inward: true });
  const foot = d.newPart('Footboard', { thickness: v.board });
  foot.profile.rect({ at: [0, 0], w: v.width, h: 25 });
  foot.drawOn('front', { offset: n('-(length - board)', -97), inward: true });
  const rails = ['Left rail', 'Right rail'].map((name, i) => {
    const rail = d.newPart(name, { thickness: v.board });
    rail.profile.rect({ at: [0, 8], w: v.length, h: 12 });
    rail.drawOn('right', { offset: i ? n('width - 2*board', 60) : v.board });
    return rail;
  });
  const base = d.newPart('Base', { thickness: v.board });
  base.profile.rect({ at: [n('board*1.5', 4.5), v.board], w: n('width - 3*board', 57), h: n('length - 2*board', 94) });
  base.drawOn('top', { offset: 11 });
  const joint = { clearance: v.clearance, cornerRelief: { dogbone: v.bit } };
  d.subtract(head, { with: rails, ...joint });
  d.subtract(foot, { with: rails, ...joint });
  for (const rail of rails) d.subtract(rail, { with: base, ...joint });
}

const build = async (start: CadDocument, sizes: Sizes) => {
  const result = await editCad(start, d => bed(d, sizes), { toolpaths: false });
  expect(result.scriptError).toBeUndefined();
  return result.document;
};
const codes = (start: CadDocument, candidate: CadDocument) => fixedSizeWarnings(start, candidate).map(warning => warning.code);

describe('fixed sizes in an assistant design', () => {
  it('flags a bed whose thickness, offsets, sizes, clearance and bit are all fixed numbers', async () => {
    const start = createCadDocument('Bed');
    const fixed = await build(start, { board: 3, length: 100, width: 66, clearance: 0.1, bit: 2 });
    const warnings = fixedSizeWarnings(start, fixed);
    expect(warnings.map(warning => warning.code)).toEqual([
      'fixed-thickness',
      'fixed-offset',
      'fixed-board-size',
      'fixed-clearance',
      'fixed-bit',
    ]);
    expect(warnings[0]!.message).toContain('Headboard (3 mm)');
    expect(warnings[1]!.message).toContain('Footboard (offset -97 mm)');
    expect(warnings[2]!.message).toContain('Base');
  });

  it('passes the same bed written from variables, and re-flows it when the board changes', async () => {
    const start = createCadDocument('Bed');
    const sizes = { board: 'board', length: 'length', width: 'width', clearance: 'fit', bit: 'cutter' };
    const flowing = await build(start, sizes);
    expect(codes(start, flowing)).toEqual([]);

    const thicker = await editCad(flowing, d => d.variable('board', '6mm'), { toolpaths: false });
    expect(thicker.scriptError).toBeUndefined();
    const part = (name: string) => thicker.document.parts.find(candidate => candidate.name === name)!;
    expect(part('Headboard').thickness).toBe(6);
    expect(part('Footboard').drawnOn).toMatchObject({ offset: -94 });
    expect(part('Right rail').drawnOn).toMatchObject({ offset: 54 });
    expect(
      part('Base')
        .sketch.constraints.filter(c => c.type === 'distanceX' || c.type === 'positionX')
        .map(c => 'value' in c && c.value)
    ).toEqual(expect.arrayContaining([48, 9]));
  });

  it('leaves parts and steps the script did not touch alone', async () => {
    const start = await build(createCadDocument('Bed'), { board: 3, length: 100, width: 66, clearance: 0.1, bit: 2 });
    const renamed = await editCad(start, d => d.variable('unused', '1mm'), { toolpaths: false });
    expect(codes(start, renamed.document)).toEqual([]);
  });

  it('does not false-positive fixed-board-size on unrelated sketch constants, fillets, small clearances, or 6 mm slots/holes', async () => {
    const start = createCadDocument('Laptop stand');
    const result = await editCad(
      start,
      d => {
        d.variable('board', '6mm');
        d.variable('width', '240mm');
        d.variable('depth', '200mm');
        d.variable('cutter', '3.175mm');
        d.variable('fit', '0.1mm');

        const left = d.newPart('Left cheek', { thickness: 'board' });
        const outline = left.profile
          .path([0, 0])
          .lineTo(['depth', 0])
          .lineTo(['depth', 31])
          .lineTo([187, 48])
          .lineTo([48, 100])
          .lineTo([13, 60])
          .lineTo([0, 20])
          .close({ straight: true });
        left.profile.fillet([outline.corners[1]!], 6);
        // Inner cable slot and mounting holes using 6 mm and unrelated constants.
        left.profile.rect({ at: [20, 6], w: 6, h: 31 });
        left.profile.circle({ at: [6, 12], d: 6 });
        left.drawOn('right', { offset: 0 });

        const right = d.newPart('Right cheek', { thickness: 'board' });
        right.profile.rect({ at: [0, 0], w: 'depth', h: 60 });
        right.drawOn('right', { offset: 'width - board' });

        const brace = d.newPart('Rear brace', { thickness: 'board' });
        brace.profile.rect({ at: [0, 0], w: 'width - 2*board', h: 48 });
        brace.drawOn('front', { offset: '-13', inward: true });

        const lip = d.newPart('Front lip', { thickness: 'board' });
        lip.profile.rect({ at: [0, 0], w: 'width', h: 20 });
        lip.drawOn('top', { offset: 0.05 });

        d.joint([brace], [left, right], { style: 'tabs', count: 1, fit: 'fit', cornerRelief: { dogbone: 'cutter' } });
      },
      { toolpaths: false }
    );
    expect(result.scriptError).toBeUndefined();
    expect(codes(start, result.document)).toEqual([]);
  });
});
