import '@/style.css';
import { TooltipProvider } from '@wbcnc/ui/components/tooltip';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpSummary, PlanResult } from '../camTypes';
import { usePlanLayout } from './planLayoutStore';
import type { PlanPlayback } from '../plan3d/planPlayback';
import { PlanOperations } from './PlanOperations';

vi.mock('../plan3d/planModel', () => ({
  groupOpsOf: (_model: unknown, idx: number) => [{ start: idx, end: idx + 10 }],
}));

afterEach(() => {
  cleanup();
  usePlanLayout.setState(usePlanLayout.getInitialState(), true);
});

describe('PlanOperations table overflow', () => {
  it('allows horizontal scrolling across Feed and Time columns inside a constrained panel', () => {
    usePlanLayout.setState({ opsView: 'table' });
    const op: OpSummary = {
      kind: 'pocket',
      label: 'Shelf pocket',
      tool: { number: 1, diameter: 3.175, shape: 'flat', name: '1/8 flat' },
      zTop: 8,
      zBottom: 3.8,
      depthSteps: 2,
      stepdown: 2.1,
      feeds: [1800, 900, 704],
    } as unknown as OpSummary;
    const plan = {
      bits: [3.175],
      programs: [{ tool: 1, diameter: 3.175, shape: 'flat', name: '1/8 flat', gcode: '', timeMin: 1 }],
    } as unknown as PlanResult;
    const playback = {
      selected: null,
      select: vi.fn(),
      model: {
        groups: [{ key: 'g1', label: 'Shelf pocket', color: '#0088cc', count: 1, members: [0], op }],
        summaries: [op],
        ops: [{ start: 0, end: 10 }],
      },
    } as unknown as PlanPlayback;

    render(
      <TooltipProvider>
        <div className="flex min-w-0 flex-col" style={{ width: 420 }}>
          <PlanOperations
            name="board A"
            plan={plan}
            playback={playback}
            editFor={() => ({
              bit: { number: 1, diameter: 3.175, name: '1/8 flat', shape: 'flat' },
              material: 'oak',
            })}
          />
        </div>
      </TooltipProvider>
    );

    const table = screen.getByRole('table', { name: 'Operations for board A' });
    const scroller = table.parentElement!;
    expect(scroller.className).toContain('overflow-x-auto');
    expect(scroller.clientWidth).toBeLessThanOrEqual(420);
    expect(scroller.scrollWidth).toBeGreaterThan(scroller.clientWidth);
    expect(screen.getByText('Feed')).toBeTruthy();
    expect(screen.getByText('Time (sim)')).toBeTruthy();
  });
});
