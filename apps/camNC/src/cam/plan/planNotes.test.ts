import { camPart, type OutlineNotches } from '@wbcnc/cam';
import { describe, expect, it } from 'vitest';
import type { PlanResult } from '../camTypes';
import { collectPlanChecks, friendly, groupPlanWarnings, groupTimelineEvents, uncutNotes } from './planNotes';

/** A 200 x 60 x 12 board whose right end has 15 fingers of 4 mm, every other one cut 12 mm deep. */
function fingerBoard() {
  const end = Array.from({ length: 15 }, (_, i) => [
    { x: i % 2 ? 188 : 200, y: i * 4 },
    { x: i % 2 ? 188 : 200, y: (i + 1) * 4 },
  ]).flat();
  const outline = [{ x: 0, y: 0 }, ...end, { x: 0, y: 60 }];
  return {
    thickness: 12,
    footprint: [outline],
    outlines: [outline],
    throughHoles: [],
    levels: [{ z: 12, region: [outline], area: 200 * 60 - 7 * 4 * 12 }],
    pockets: [],
    bottomFaces: [],
    slopedArea: 0,
  };
}

function emptyPlan(overrides: Partial<PlanResult> = {}): PlanResult {
  return {
    gcode: '',
    programs: [],
    ops: [],
    path: [],
    safety: [],
    warnings: [],
    bits: [6],
    size: [200, 200, 12],
    timeMin: 1,
    ...overrides,
  };
}

describe('Plan notes', () => {
  it('fingers narrower than the bit: one line per part, naming it, with the width against the bit', () => {
    const { outlineNotches } = camPart(fingerBoard(), { tools: [{ number: 1, diameter: 6, name: 'flat end mill' }] });
    // Two copies of Front on the board, and one on side B.
    const on = (part: string) => (outlineNotches ?? []).map((n): OutlineNotches => ({ ...n, part }));
    const names: Record<string, string> = { 'front#0': 'Front', 'front#1': 'Front' };
    expect(
      uncutNotes({ outlineNotches: [...on('front#0'), ...on('front#1')], sideB: { outlineNotches: on('front#0') } }, i => names[i])
    ).toEqual(
      ['', 'Side B: '].map(
        side =>
          `${side}Front: 7 notches about 4 mm wide, such as a finger joint’s fingers, are narrower than the ⌀6 bit and won’t be cut: the outline runs straight across (${+outlineNotches![0]!.area.toFixed(1)} mm² left). Choose a smaller bit, or make the fingers wider.`
      )
    );
  });

  it('nothing left uncut: no lines', () => {
    expect(uncutNotes({}, () => 'Front')).toEqual([]);
  });

  it('names the narrow feature and preserves Side B prefixes and colons inside part names', () => {
    expect(friendly('Headboard: pocket z=2: no tool fits')).toBe('Headboard: a pocket is narrower than the bit — choose a smaller bit.');
    expect(friendly('Headboard: through hole 1: no tool fits')).toBe(
      'Headboard: a through hole is narrower than the bit — choose a smaller bit.'
    );
    expect(friendly('Side B: Headboard: pocket z=2: no tool fits')).toBe(
      'Side B: Headboard: a pocket is narrower than the bit — choose a smaller bit.'
    );
    expect(friendly('Part: A: pocket z=2: no tool fits')).toBe('Part: A: a pocket is narrower than the bit — choose a smaller bit.');
  });

  it('groups repeated per-part warnings into one line with part names and a bit-change action, keeping single-part warnings verbatim', () => {
    const single = groupPlanWarnings([
      'Plate: its inside corners are relieved for a ⌀3.175 bit, but this board is cut with a ⌀6 bit, so they stay rounded.',
    ]);
    expect(single).toEqual([
      {
        key: 'Plate: its inside corners are relieved for a ⌀3.175 bit, but this board is cut with a ⌀6 bit, so they stay rounded.',
        message: 'Plate: its inside corners are relieved for a ⌀3.175 bit, but this board is cut with a ⌀6 bit, so they stay rounded.',
        parts: [],
        action: 'settings',
      },
    ]);

    const grouped = groupPlanWarnings([
      'Headboard: pocket z=2: no tool fits',
      'Footboard: pocket z=2: no tool fits',
      'Headboard: its inside corners are relieved for a ⌀3.175 bit, but this board is cut with a ⌀6 bit, so they stay rounded.',
      'Footboard: its inside corners are relieved for a ⌀3.175 bit, but this board is cut with a ⌀6 bit, so they stay rounded.',
      'Bed deck: its inside corners are relieved for a ⌀3.175 bit, but this board is cut with a ⌀6 bit, so they stay rounded.',
    ]);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({
      message: '2 parts have a pocket narrower than the bit — choose a smaller bit.',
      parts: ['Headboard', 'Footboard'],
      action: 'settings',
    });
    expect(grouped[1]).toMatchObject({
      message: '3 parts have inside corners relieved for a ⌀3.175 bit, but this board is cut with a ⌀6 bit, so they stay rounded.',
      parts: ['Headboard', 'Footboard', 'Bed deck'],
      action: 'settings',
    });
  });

  it('keeps Side B warnings grouped separately, skips loose-hole warnings, and does not misgroup multi-bit short-flute warnings', () => {
    const grouped = groupPlanWarnings([
      'Side B: Headboard: pocket z=2: no tool fits',
      'Side B: Footboard: pocket z=2: no tool fits',
      'Plate: through hole 1: 34 mm piece comes loose on the last pass',
      'bit D=3 cuts 8 mm deep from the stock top, its flutes are 6 mm long',
      'bit D=6 cuts 18 mm deep from the stock top, its flutes are 14 mm long',
    ]);
    expect(grouped).toHaveLength(3);
    expect(grouped[0]).toMatchObject({
      message: 'Side B: 2 parts have a pocket narrower than the bit — choose a smaller bit.',
      parts: ['Headboard', 'Footboard'],
      action: 'settings',
    });
    expect(grouped[1]).toMatchObject({
      message: 'The ⌀3 bit cuts 8 mm deep but its flutes are only 6 mm long: the shank would rub. Use a longer bit or thinner stock.',
      parts: [],
      action: 'settings',
    });
    expect(grouped[2]).toMatchObject({
      message: 'The ⌀6 bit cuts 18 mm deep but its flutes are only 14 mm long: the shank would rub. Use a longer bit or thinner stock.',
      parts: [],
      action: 'settings',
    });
  });

  it('groups repeated loose-part timeline events including duplicate part copies without emitting "1 parts"', () => {
    const at = { x: 0, y: 0 };
    const mk = (what: string, id: string, step: number, block = false) => ({
      step,
      after: `${what} outline`,
      kind: 'loose' as const,
      id,
      what,
      at,
      block,
      message: block
        ? `${what} comes loose when its outline is cut through: no tabs into stock that is held.`
        : `${what} comes loose when its outline is cut through, as you chose: nothing holds the parts. Keep an eye on it.`,
    });
    expect(groupTimelineEvents([mk('Plate', 'plate#0', 1)])).toEqual([
      {
        key: 'loose:warn:comes loose when its outline is cut through, as you chose: nothing holds the parts. Keep an eye on it.',
        message: 'Plate comes loose when its outline is cut through, as you chose: nothing holds the parts. Keep an eye on it.',
        parts: [],
        block: false,
      },
    ]);
    expect(groupTimelineEvents([mk('Shelf', 'shelf#0', 1), mk('Shelf', 'shelf#1', 2)])).toEqual([
      {
        key: 'loose:warn:comes loose when its outline is cut through, as you chose: nothing holds the parts. Keep an eye on it.',
        message: '2 parts come loose when cut through, as you chose: nothing holds the parts. Keep an eye on them.',
        parts: ['Shelf ×2'],
        block: false,
      },
    ]);
    expect(groupTimelineEvents([mk('Headboard', 'hb#0', 1), mk('Footboard', 'fb#0', 2), mk('Bed deck', 'bd#0', 3, true)])).toEqual([
      {
        key: 'loose:warn:comes loose when its outline is cut through, as you chose: nothing holds the parts. Keep an eye on it.',
        message: '2 parts come loose when cut through, as you chose: nothing holds the parts. Keep an eye on them.',
        parts: ['Headboard', 'Footboard'],
        block: false,
      },
      {
        key: 'loose:block:comes loose when its outline is cut through: no tabs into stock that is held.',
        message: 'Bed deck comes loose when its outline is cut through: no tabs into stock that is held.',
        parts: [],
        block: true,
      },
    ]);
  });

  it('collectPlanChecks keeps card counts, tab problem counts, loose holes, and uncut notches in sync', () => {
    const { outlineNotches } = camPart(fingerBoard(), { tools: [{ number: 1, diameter: 6, name: 'flat end mill' }] });
    const sideA = emptyPlan({
      outlineNotches: (outlineNotches ?? []).map(n => ({ ...n, part: 'front#0' })),
      holeMiddles: [
        { part: 'front#0', hole: 0, state: 'loose', size: 34, addMinutes: 0.5 },
        { part: 'stale#0', hole: 0, state: 'loose', size: 30, addMinutes: 0.4 },
      ],
      flip: { registration: 'dowels', problem: 'No room for dowel pins' },
    });
    const sideB = emptyPlan({
      warnings: ['Plate: through hole 1: 34 mm piece comes loose on the last pass'],
    });
    const partOf = (id: string) => (id === 'front#0' ? { partId: 'front', name: 'Front' } : undefined);
    const collected = collectPlanChecks(sideB, sideA, ['Release safety error'], partOf);
    expect(collected.looseHoles).toHaveLength(1);
    expect(collected.uncut).toHaveLength(1);
    expect(collected.warnings).toHaveLength(0);
    expect(collected.problemCount).toBe(1);
    expect(collected.tabProblemCount).toBe(2);
    expect(collected.warningCount).toBe(2);
  });
});
