import { describe, expect, it } from 'vitest';
import type { PlanModel } from './planModel';
import { fresh } from './planPlayback';

const model = (groups: [key: string, name: string][], total = 60) =>
  ({ total, groups: groups.map(([key, name]) => ({ key, op: { name } })) }) as unknown as PlanModel;

describe('plan playback across a replan', () => {
  it('keeps the selected and hidden ops when a setting changes their numbers and label', () => {
    const before = model([
      ['Hole|2', 'Platform: Hole 1'],
      ['Outline + finish lap|2', 'Platform: Outline 1'],
    ]);
    const after = model(
      [
        ['Hole|1', 'Platform: Hole 1'],
        ['Outline|1', 'Platform: Outline 1'],
      ],
      40
    );
    const ui = fresh(after, { model: before, time: 12, selected: 1, hidden: new Set([0]) });
    expect(ui.selected).toBe(1);
    expect([...ui.hidden]).toEqual([0]);
    expect(ui.time).toBe(40);
  });

  it('drops a selection whose ops are gone', () => {
    const before = model([['a', 'Platform: Outline 1']]);
    expect(fresh(model([['b', 'Rail: Outline 1']]), { model: before, time: 0, selected: 0, hidden: new Set() }).selected).toBeNull();
  });
});
