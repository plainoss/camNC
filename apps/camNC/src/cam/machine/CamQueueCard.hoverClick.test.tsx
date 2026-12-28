import '@/style.css';
import { getCncApi } from '@/lib/fluidnc/machine';
import { useStore } from '@/store/store';
import { TooltipProvider } from '@wbcnc/ui/components/tooltip';
import { cleanup, render, screen, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { FolderOpen } from 'lucide-react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settled } from '@/test/settled';
import { FluidncButton } from '@/visualize/toolbar/FluidncButton';
import { TooltipIconButton } from '@/visualize/toolbar/TooltipIconButton';
import type { CamPartInfo, PlanResult } from '../camTypes';
import type { JobBoard } from '../useJobBoards';
import { CamTopViewShow } from './CamTopViewShow';
import { CamQueueCard } from './CamQueueCard';
import { currentEntry, machineQueue, useCamMachine, type QueueContext, type QueueEntry } from './camMachine';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: ReactNode; to?: string }) => <a href={to ?? '#'}>{children}</a>,
}));

const hook = vi.hoisted(() => ({ value: {} as Record<string, unknown>, use: (): unknown => undefined }));
vi.mock('./useMachineQueue', () => ({ useMachineQueue: () => hook.use() }));

function useFromStore() {
  const { active, done } = useCamMachine();
  return { ...hook.value, done, current: currentEntry(hook.value.queue as QueueEntry[], active, done) };
}
hook.use = useFromStore;

const gcodeOf = (name: string) => `(${name})\nG21 G90\nG0 Z10\nG0 X1 Y1\nG1 Z1 F100\nG1 X5 F500\nG0 Z10`;

const partInfo: CamPartInfo = {
  id: 'p1',
  name: 'Part 1',
  names: ['Part 1'],
  size: [40, 30, 8],
  thickness: 8,
  summary: { area: 1200, holes: 0, pockets: 0 } as unknown as CamPartInfo['summary'],
  shape: {
    outlines: [
      [
        [0, 0],
        [40, 0],
        [40, 30],
        [0, 30],
      ],
    ],
    holes: [],
    pockets: [],
  },
};

const plan = (bits: number[], name = 'a'): PlanResult =>
  ({
    gcode: gcodeOf(`${name} all`),
    timeMin: 1,
    warnings: [],
    safety: [],
    ops: [{}],
    bits,
    programs: bits.map((d, i) => ({ tool: i + 1, diameter: d, gcode: gcodeOf(`${name} T${i + 1}`), timeMin: 1 })),
    size: [100, 80, 8.3],
    path: [],
  }) as unknown as PlanResult;

const board = (name: string): JobBoard =>
  ({
    board: { id: name, name, thickness: 8 },
    nest: { gap: 10, margin: 5, unplaced: [] },
    request: {
      w: 100,
      h: 80,
      parts: [{ id: 'p1', partId: 'p1', name: 'Part 1', x: 10, y: 10, rotated: false, angleDeg: 0 }],
      holdDown: 'tabs',
    },
  }) as unknown as JobBoard;

const context: QueueContext = { bit: 3.175, missing: [] };

function setupThreeProgramQueue() {
  const boards = [board('A')];
  const plans = [plan([2, 3.175, 6], 'a')];
  const queue = machineQueue(boards, plans, context);
  hook.value = {
    job: { id: 'j1', name: '3-program job' },
    queue,
    stale: new Set<string>(),
    loading: false,
    parts: [partInfo],
    instances: [],
    nestBit: 3.175,
    setStockThickness: vi.fn(),
  };
  return queue;
}

function descriptionOf(el: Element) {
  const ids = el.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? [];
  return ids
    .map(id => document.getElementById(id)?.textContent ?? '')
    .join(' ')
    .trim();
}

function Harness({ withProvider = true }: { withProvider?: boolean }) {
  const content = (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex items-center gap-2">
        <TooltipIconButton label="Open G-code file" icon={<FolderOpen />} onClick={() => {}} />
        <CamTopViewShow />
        <FluidncButton />
      </div>
      <CamQueueCard />
    </div>
  );
  return withProvider ? <TooltipProvider delayDuration={0}>{content}</TooltipProvider> : content;
}

describe('CamQueueCard hover + click regression under /visualize/2DView header controls', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let pageErrors: unknown[];
  const onWindowError = (event: ErrorEvent) => {
    pageErrors.push(event.error ?? event.message);
  };
  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    pageErrors.push(event.reason);
  };

  beforeEach(() => {
    pageErrors = [];
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    window.addEventListener('error', onWindowError);
    window.addEventListener('unhandledrejection', onUnhandledRejection);

    useCamMachine.setState({ ...useCamMachine.getInitialState(), jobId: 'j1' }, true);
    useStore.setState(s => {
      s.toolpath = null;
      s.toolpathName = null;
    });
  });

  afterEach(() => {
    cleanup();
    window.removeEventListener('error', onWindowError);
    window.removeEventListener('unhandledrejection', onUnhandledRejection);
    consoleErrorSpy.mockRestore();

    const api = getCncApi();
    api.zZeroedAt.value = null;
    api.zInvalidatedReason.value = null;
    api.currentZero.value = null;
    api.status.value = null;
    useCamMachine.setState(useCamMachine.getInitialState(), true);
    useStore.setState(s => {
      s.toolpath = null;
      s.toolpathName = null;
    });
  });

  it('advances a 3-program queue (1/3 -> 2/3 -> 3/3 -> done) with real hover and click alongside header triggers without #185 errors', async () => {
    const queue = setupThreeProgramQueue();
    expect(queue).toHaveLength(3);

    render(<Harness />);
    await settled();

    const card = within(screen.getByRole('region', { name: 'CAM job' }));
    const openFileBtn = screen.getByRole('button', { name: 'Open G-code file' });
    const topViewShowBtn = screen.getByRole('button', { name: 'Show in the top view' });
    const fluidncBtn = screen.getByRole('button', { name: 'Machine/FluidNC' });

    // Hover header controls covering standalone TooltipIconButton, PopoverTrigger->span->TooltipIconButton, and DropdownMenuTrigger->TooltipIconButton.
    await userEvent.hover(openFileBtn);
    await settled();
    expect(await screen.findByRole('tooltip')).toBeTruthy();

    await userEvent.hover(topViewShowBtn);
    await settled();
    expect(topViewShowBtn.closest('[aria-haspopup="dialog"]')).toBeTruthy();

    await userEvent.hover(fluidncBtn);
    await settled();
    expect(fluidncBtn.getAttribute('aria-haspopup')).toBe('menu');

    // Step 1/3 -> 2/3: hover "Done, next", verify tooltip/ARIA, then click.
    expect(card.getByText('1/3')).toBeTruthy();
    const doneBtn1 = card.getByRole('button', { name: 'Done, next' });
    expect(descriptionOf(doneBtn1)).toMatch(/loads the next program/);
    await userEvent.hover(doneBtn1);
    await settled();
    expect(await screen.findByRole('tooltip')).toBeTruthy();
    await userEvent.click(doneBtn1);
    await settled();

    expect(card.getByText('2/3')).toBeTruthy();
    expect(useCamMachine.getState().active).toBe('A:bit:1');

    // Hover header controls again mid-queue (while 2/3 is active) and open/close Popover & DropdownMenu to verify focus restoration and ref stability.
    await userEvent.hover(topViewShowBtn);
    await settled();
    await userEvent.click(topViewShowBtn);
    await settled();
    expect(await screen.findByRole('radiogroup', { name: 'Show in the top view' })).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    await settled();
    expect(screen.queryByRole('radiogroup', { name: 'Show in the top view' })).toBeNull();

    await userEvent.hover(fluidncBtn);
    await settled();
    await userEvent.click(fluidncBtn);
    await settled();
    expect(await screen.findByRole('menu')).toBeTruthy();
    await userEvent.keyboard('{Escape}');
    await settled();
    expect(document.activeElement).toBe(fluidncBtn);

    // Step 2/3 -> 3/3: hover and click "Done, next".
    const doneBtn2 = card.getByRole('button', { name: 'Done, next' });
    await userEvent.hover(doneBtn2);
    await settled();
    await userEvent.click(doneBtn2);
    await settled();

    expect(card.getByText('3/3')).toBeTruthy();
    expect(useCamMachine.getState().active).toBe('A:bit:2');

    // Step 3/3 -> done: hover header button then hover + click "Done, next".
    await userEvent.hover(openFileBtn);
    await settled();
    const doneBtn3 = card.getByRole('button', { name: 'Done, next' });
    await userEvent.hover(doneBtn3);
    await settled();
    await userEvent.click(doneBtn3);
    await settled();

    expect(card.getByText('All boards are cut.')).toBeTruthy();
    expect(useCamMachine.getState().active).toBeNull();
    expect(useStore.getState().toolpath).toBeNull();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(pageErrors).toEqual([]);
  });

  it('works standalone without an ancestor TooltipProvider during hover + click across the queue', async () => {
    setupThreeProgramQueue();
    render(<Harness withProvider={false} />);
    await settled();

    const card = within(screen.getByRole('region', { name: 'CAM job' }));
    await userEvent.hover(screen.getByRole('button', { name: 'Show in the top view' }));
    await userEvent.hover(screen.getByRole('button', { name: 'Machine/FluidNC' }));

    for (const expectedStep of ['2/3', '3/3'] as const) {
      const btn = card.getByRole('button', { name: 'Done, next' });
      await userEvent.hover(btn);
      await userEvent.click(btn);
      await settled();
      expect(card.getByText(expectedStep)).toBeTruthy();
    }

    const finalBtn = card.getByRole('button', { name: 'Done, next' });
    await userEvent.hover(finalBtn);
    await userEvent.click(finalBtn);
    await settled();

    expect(card.getByText('All boards are cut.')).toBeTruthy();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(pageErrors).toEqual([]);
  });
});
