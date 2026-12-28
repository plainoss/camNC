import type { PlanResult } from '@/cam/camTypes';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlanChecks } from './PlanChecks';

afterEach(cleanup);

function makePlan(overrides: Partial<PlanResult> = {}): PlanResult {
  return {
    gcode: '',
    programs: [],
    ops: [
      {
        kind: 'profile',
        name: 'Outline',
        label: 'Outline',
        tool: { number: 1, diameter: 6 },
        zTop: 12,
        zBottom: -0.3,
        depthSteps: 3,
        stepdown: 4.1,
        feeds: [1800],
        timeMin: 2,
      },
    ],
    path: [],
    safety: [],
    warnings: [],
    bits: [6],
    size: [300, 200, 12],
    timeMin: 2,
    ...overrides,
  };
}

describe('PlanChecks', () => {
  it('groups repeated per-part warnings in a collapsible card and opens Settings from the bit action', () => {
    const onOpenSettings = vi.fn();
    const plan = makePlan({
      warnings: [
        'Headboard: its inside corners are relieved for a ⌀3.175 bit, but this board is cut with a ⌀6 bit, so they stay rounded.',
        'Footboard: its inside corners are relieved for a ⌀3.175 bit, but this board is cut with a ⌀6 bit, so they stay rounded.',
        'Headboard: pocket z=2: no tool fits',
        'Footboard: pocket z=2: no tool fits',
      ],
    });
    const { container } = render(
      <PlanChecks
        boardKey="board-a:a"
        plan={plan}
        board={plan}
        checked
        releaseSafety={[]}
        partOf={() => undefined}
        canClearHole={() => true}
        onClearHole={vi.fn()}
        onOpenSettings={onOpenSettings}
      />
    );
    const details = container.querySelector('details')!;
    expect(details.open).toBe(true);
    expect(screen.getByText('2 warnings')).toBeTruthy();
    expect(screen.getByText(/2 parts have inside corners relieved for a ⌀3\.175 bit/)).toBeTruthy();
    expect(screen.getByText(/2 parts have a pocket narrower than the bit/)).toBeTruthy();
    expect(screen.getAllByText('Headboard · Footboard')).toHaveLength(2);

    fireEvent.click(screen.getAllByRole('button', { name: 'Change bit in Settings' })[0]!);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    fireEvent.click(details.querySelector('summary')!);
    expect(details.open).toBe(false);
  });

  it('renders safety failures even when layout-blocked (checked=false) so problem counts never produce an empty card', () => {
    const plan = makePlan({ safety: ['Move drops below spoilboard'] });
    render(
      <PlanChecks
        boardKey="board-a:a"
        plan={plan}
        board={plan}
        checked={false}
        releaseSafety={[]}
        partOf={() => undefined}
        canClearHole={() => true}
        onClearHole={vi.fn()}
      />
    );
    expect(screen.getByText('1 problem')).toBeTruthy();
    expect(screen.getByText('Move drops below spoilboard')).toBeTruthy();
    expect(screen.queryByText(/Safety checks passed/)).toBeNull();
  });

  it('renders a plain emerald passed banner without a collapsible wrapper when there are no issues', () => {
    const plan = makePlan();
    const { container } = render(
      <PlanChecks
        boardKey="board-a:a"
        plan={plan}
        board={plan}
        checked
        releaseSafety={[]}
        partOf={() => undefined}
        canClearHole={() => true}
        onClearHole={vi.fn()}
      />
    );
    expect(container.querySelector('details')).toBeNull();
    expect(screen.getByText(/Safety checks passed/)).toBeTruthy();
  });

  it('offers Change bit in Settings inside looseTabs problem rows when onOpenSettings is provided', () => {
    const onOpenSettings = vi.fn();
    const plan = makePlan({
      hold: [
        {
          part: 'Rail',
          id: 'rail#0',
          tabs: [
            { at: { x: 10, y: 0 }, anchored: true },
            { at: { x: 50, y: 0 }, anchored: false },
          ],
          anchored: 1,
          ok: false,
        },
      ],
    });
    const { rerender } = render(
      <PlanChecks
        boardKey="board-a:a"
        plan={plan}
        board={plan}
        checked
        releaseSafety={[]}
        partOf={() => undefined}
        canClearHole={() => true}
        onClearHole={vi.fn()}
        onOpenSettings={onOpenSettings}
      />
    );
    expect(screen.getByText(/Rail: only 1 of its 2 tabs would hold it, so it would come loose/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Change bit in Settings' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    rerender(
      <PlanChecks
        boardKey="board-a:a"
        plan={plan}
        board={plan}
        checked
        releaseSafety={[]}
        partOf={() => undefined}
        canClearHole={() => true}
        onClearHole={vi.fn()}
      />
    );
    expect(screen.getByText(/Rail: only 1 of its 2 tabs would hold it, so it would come loose/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Change bit in Settings' })).toBeNull();
  });
});
