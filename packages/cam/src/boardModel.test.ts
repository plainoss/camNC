import { describe, expect, it } from 'vitest';
import { boardGap, boardLabel, boardNameProblem, defaultMargin, defaultMaterial, fixtureCount, holdDownOf, tabRoomFix } from './boardModel';

describe('boardModel pure helpers', () => {
  it('derives hold-down mode, margins, and gaps', () => {
    expect(holdDownOf({ retention: 'tabs', guidedTabs: true })).toBe('tabs-guided');
    expect(holdDownOf({ retention: 'skin', taped: true })).toBe('fixture-tape');
    expect(defaultMargin(6, 'tabs')).toBe(9.5);
    expect(boardGap(6, 'tabs')).toBe(16);
    expect(tabRoomFix({ gap: 10, margin: 8 }, 6, 1)).toContain('widen the gap between parts');
  });

  it('validates board labels, names, fixtures, and default material', () => {
    expect(boardLabel({ name: 'A' })).toBe('Board A');
    expect(boardLabel({ name: 'Oak Panel' })).toBe('Oak Panel');
    expect(boardNameProblem('A/B', [], '1')).toContain('G-code');
    expect(boardNameProblem('A', [{ id: '2', name: 'A' }], '1')).toContain('already');
    expect(fixtureCount([{ kind: 'clamp' }, { kind: 'clamp' }, { kind: 'screw' }])).toBe('2 clamps, 1 screw');
    expect(defaultMaterial(6, 'oak')).toBe('plywood');
    expect(defaultMaterial(6, 'mdf')).toBe('mdf');
  });
});
