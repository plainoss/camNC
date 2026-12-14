import { describe, expect, it } from 'vitest';
import type { CamPartInfo } from './camTypes';
import { withPartNames } from './partNames';

function part(overrides: Partial<CamPartInfo> & { id: string; name: string }): CamPartInfo {
  return {
    partId: overrides.id,
    names: [overrides.name],
    thickness: 12,
    size: [100, 60, 12],
    area: 6000,
    ...overrides,
  } as CamPartInfo;
}

describe('withPartNames', () => {
  it('qualifies duplicate part names across different Part Studios while leaving unique names unqualified', () => {
    const named = withPartNames(
      [
        part({ id: 'p1', name: 'Side', studioId: 's1', studioName: 'Cabinet' }),
        part({ id: 'p2', name: 'Side', studioId: 's2', studioName: 'Drawer' }),
        part({ id: 'p3', name: 'Bottom', studioId: 's1', studioName: 'Cabinet' }),
      ],
      []
    );
    expect(named.map(p => ({ id: p.id, name: p.name, names: p.names }))).toEqual([
      { id: 'p1', name: 'Cabinet · Side', names: ['Cabinet · Side'] },
      { id: 'p2', name: 'Drawer · Side', names: ['Drawer · Side'] },
      { id: 'p3', name: 'Bottom', names: ['Bottom'] },
    ]);
  });

  it('disambiguates multiple bodies cleanly within the same studio and across colliding studios', () => {
    const named = withPartNames(
      [
        part({ id: 'p1', name: 'Part 1', names: ['Part 1', 'Part 1'], studioId: 's1', studioName: 'Left Box' }),
        part({ id: 'p2', name: 'Part 1', names: ['Part 1'], studioId: 's2', studioName: 'Right Box' }),
        part({ id: 'p3', name: 'Rail', names: ['Rail', 'Rail'], studioId: 's1', studioName: 'Left Box' }),
      ],
      []
    );
    expect(named.map(p => ({ id: p.id, name: p.name, names: p.names }))).toEqual([
      { id: 'p1', name: 'Left Box · Part 1', names: ['Left Box · Part 1a', 'Left Box · Part 1b'] },
      { id: 'p2', name: 'Right Box · Part 1', names: ['Right Box · Part 1'] },
      { id: 'p3', name: 'Rail', names: ['Rail a', 'Rail b'] },
    ]);
  });
});
