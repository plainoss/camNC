import { describe, expect, it } from 'vitest';
import { checkStudio } from './adapters/studioModel.mjs';

const actual = {
  features: [
    { name: 'Sketch 1', state: [] },
    { name: 'Extrude 1', state: ['suppressed'] },
    { name: 'Sketch 2', state: ['hidden', 'rolled back'] },
  ],
  parts: [
    { name: 'Part 1', hidden: false },
    { name: 'Part 2', hidden: true },
  ],
  dialog: null,
};

describe('Part Studio end state', () => {
  it('checks the Feature list rows in order, and their state only where named', () => {
    expect(
      checkStudio(
        { features: ['Sketch 1', { name: 'Extrude 1', state: ['suppressed'] }, { name: 'Sketch 2', state: ['rolled back', 'hidden'] }] },
        actual
      )
    ).toEqual([]);
    expect(checkStudio({ features: ['Sketch 1', 'Extrude 1'] }, actual)).toEqual([
      'studio/features: wanted rows ["Sketch 1","Extrude 1"], got ["Sketch 1","Extrude 1","Sketch 2"]',
    ]);
    expect(checkStudio({ features: ['Sketch 1', { name: 'Extrude 1', state: [] }, 'Sketch 2'] }, actual)).toEqual([
      'studio/features/Extrude 1/state: wanted [], got ["suppressed"]',
    ]);
    expect(checkStudio({ features: [] }, { features: null })).toHaveLength(1);
  });
  it("checks a row's hover message where one is named", () => {
    const broken = { ...actual, features: [{ name: 'Extrude 1', state: ['error'], message: 'Extrude 1 did not regenerate properly: X' }] };
    expect(checkStudio({ features: [{ name: 'Extrude 1', message: 'Extrude 1 did not regenerate properly: X' }] }, broken)).toEqual([]);
    expect(checkStudio({ features: [{ name: 'Extrude 1', message: 'Something else' }] }, broken)).toHaveLength(1);
    expect(checkStudio({ features: [{ name: 'Extrude 1', message: null }] }, broken)).toHaveLength(1);
  });
  it('checks the Parts list rows, their count and hidden parts', () => {
    expect(checkStudio({ parts: ['Part 1', { name: 'Part 2', hidden: true }] }, actual)).toEqual([]);
    expect(checkStudio({ parts: ['Part 1'] }, actual)).toHaveLength(1);
    expect(checkStudio({ parts: ['Part 1', { name: 'Part 2', hidden: false }] }, actual)).toEqual([
      'studio/parts/Part 2/hidden: wanted false, got true',
    ]);
  });
  it('checks that no dialog is open', () => {
    expect(checkStudio({ dialog: null }, actual)).toEqual([]);
    expect(checkStudio({ dialog: null }, { dialog: 'Extrude · Part 1' })).toHaveLength(1);
  });
  it("checks a dialog's typed fields, its values within 0.001, checkboxes and selects, only where named", () => {
    const open = { dialogFields: { Thickness: { text: '#w * 2', value: 40 }, Realign: true, Rotation: 'About Y', Angle: { text: '-9' } } };
    expect(checkStudio({ dialogFields: { Thickness: { text: '#w * 2', value: 40.0004 }, Realign: true } }, open)).toEqual([]);
    expect(checkStudio({ dialogFields: { Thickness: { value: 41 } } }, open)).toEqual([
      'studio/dialogFields/Thickness/value: wanted 41, got 40',
    ]);
    expect(checkStudio({ dialogFields: { Angle: { value: -9 } } }, open)).toHaveLength(1);
    expect(checkStudio({ dialogFields: { Rotation: 'About Z' } }, open)).toHaveLength(1);
    expect(checkStudio({ dialogFields: null }, { dialogFields: null })).toEqual([]);
    expect(checkStudio({ dialogFields: { Realign: true } }, { dialogFields: null })).toHaveLength(1);
  });
  it('checks the active selection box, the rollback bar and the selection', () => {
    const state = {
      activeSelection: 'Origin entity',
      rollback: 'Sketch 1',
      selection: { features: ['Top'], parts: [], view: 'the top plane' },
    };
    expect(checkStudio({ activeSelection: 'Origin entity', rollback: 'Sketch 1', selection: { features: ['Top'] } }, state)).toEqual([]);
    expect(checkStudio({ activeSelection: null }, state)).toEqual(['studio/activeSelection: wanted null, got "Origin entity"']);
    expect(checkStudio({ rollback: 'Extrude 1' }, state)).toHaveLength(1);
    expect(checkStudio({ selection: { parts: ['Part 1'], view: 'the top plane' } }, state)).toEqual([
      'studio/selection/parts: wanted ["Part 1"], got []',
    ]);
  });
});
