import '@/style.css';
import { addRectangle, createCadDocument, createCadPart } from '@wbcnc/cad';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { page, userEvent } from '@vitest/browser/context';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newBoard, type BoardV1 } from '@/cam/boards';
import { SelectedBoardHead } from '@/cam/boards/DrawingChrome';
import type { JobBoard } from '@/cam/useJobBoards';
import { acceptDesign, saveDesignDraft } from '@/cam/cadDesign';
import { activeStudioOf, createDesignJob, getJob, saveJob } from '@/cam/jobDb';
import { kDefaultPlan } from '@/cam/planSettings';
import { Route } from './$jobId.boards';

const params = vi.hoisted(() => ({ jobId: '' }));
vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  useParams: () => params,
  useSearch: () => ({}),
  useNavigate: () => () => undefined,
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock('@/components/page-header', () => ({ PageHeader: () => null }));

const BoardsStep = (Route as unknown as { options: { component: ComponentType } }).options.component;

beforeEach(() => page.viewport(1280, 800));
afterEach(cleanup);

async function openOverflowJob(retention: BoardV1['retention'] = 'tabs') {
  const empty = await createDesignJob('Margin Fix');
  const document = { ...createCadDocument(), id: activeStudioOf(empty.design!).draft.id };
  const part = createCadPart('Puck', 30);
  part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 80, height: 80, positioned: true, dimensioned: true });
  document.parts.push(part);
  const accepted = await acceptDesign(await saveDesignDraft(empty, document), document);
  const id = `${part.id}#0`;
  const saved: BoardV1 = {
    ...newBoard([], 30, 'oak', [id]),
    size: { fit: false, w: 90, h: 90 },
    retention,
    margin: 8,
    gap: 10,
  };
  const job = await saveJob(
    {
      ...accepted,
      boards: [saved],
      plan: { ...kDefaultPlan, bit: { ...kDefaultPlan.bit, diameter: 6, stickout: 35 } },
    },
    accepted
  );
  params.jobId = job.id;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BoardsStep />
    </QueryClientProvider>
  );
  await screen.findByRole('region', { name: 'Board A drawing' }, { timeout: 60_000 });
  return job;
}

describe('CAM boards unified sidebar, honest heading, CAD callouts, and margin fix bar', () => {
  it('shows live overflow fix bar across both views, switches to honest All boards heading, and rescues with one click', async () => {
    const job = await openOverflowJob('tabs');

    // Focused view shows the amber live fix bar with both 1-click actions (5 mm < 6 + 3.5 mm tab margin).
    await waitFor(() => expect(document.querySelector('[data-margin-fix-bar]')).toBeTruthy());
    expect(document.querySelector('[data-margin-fix-bar]')!.textContent).toContain(
      'Board A doesn’t fit 90 × 90 at edge margin 8 mm — max is 5 mm'
    );
    expect(screen.getByRole('button', { name: 'Set margin 5 mm' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use bottom skin' })).toBeTruthy();
    expect(screen.getByLabelText('Edge margin').getAttribute('aria-invalid')).toBe('true');

    // Switch to All boards via the focused header back button: honest heading, fix bar still visible, unified sidebar stays open.
    fireEvent.click(screen.getByRole('button', { name: 'Back to all boards' }));
    expect(document.querySelector('[data-board-head]')!.textContent).toContain('All boards (1)');
    expect(document.querySelector('[data-margin-fix-bar]')!.textContent).toContain('max is 5 mm');
    expect(screen.getByLabelText('Edge margin')).toBeTruthy();
    expect(screen.getByLabelText('Gap between parts')).toBeTruthy();
    expect(screen.getByLabelText('Bottom skin', { selector: '#skin' })).toBeTruthy();

    // One-click "Use bottom skin" rescues the board and switches retention.
    fireEvent.click(screen.getByRole('button', { name: 'Use bottom skin' }));
    await waitFor(
      async () => {
        const b = (await getJob(job.id))!.boards![0]!;
        expect(b.retention).toBe('skin');
        expect(b.margin).toBe(5);
      },
      { timeout: 10_000 }
    );
    await waitFor(() => expect(document.querySelector('[data-margin-fix-bar]')).toBeNull());
    expect(screen.getByLabelText('Edge margin').getAttribute('aria-invalid')).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Board A drawing' })).getByText('edge 5 mm')).toBeTruthy();
  }, 90_000);

  it('edits unselected Board B callout from All boards overview without overlapping callout with spacing offer', async () => {
    const empty = await createDesignJob('Two Boards Callout');
    const documentModel = { ...createCadDocument(), id: activeStudioOf(empty.design!).draft.id };
    const oak = createCadPart('Oak Puck', 30);
    oak.sketch = addRectangle(oak.sketch, { x: 0, y: 0, width: 80, height: 80, positioned: true, dimensioned: true });
    const birch = createCadPart('Birch Panel', 18);
    birch.sketch = addRectangle(birch.sketch, { x: 0, y: 0, width: 120, height: 100, positioned: true, dimensioned: true });
    documentModel.parts.push(oak, birch);
    const accepted = await acceptDesign(await saveDesignDraft(empty, documentModel), documentModel);
    const boardA: BoardV1 = { ...newBoard([], 30, 'oak', [`${oak.id}#0`]), size: { fit: true }, retention: 'skin', margin: 8, gap: 10 };
    const boardB: BoardV1 = {
      ...newBoard([boardA], 18, 'plywood', [`${birch.id}#0`]),
      size: { fit: true },
      retention: 'skin',
      margin: 8,
      gap: 10,
    };
    const job = await saveJob(
      { ...accepted, boards: [boardA, boardB], plan: { ...kDefaultPlan, bit: { ...kDefaultPlan.bit, diameter: 6, stickout: 35 } } },
      accepted
    );
    params.jobId = job.id;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BoardsStep />
      </QueryClientProvider>
    );
    const regionB = await screen.findByRole('region', { name: 'Board B drawing' }, { timeout: 60_000 });
    fireEvent.click(screen.getByRole('button', { name: 'All boards' }));
    expect(document.querySelector('[data-board-head]')!.textContent).toContain('Click any edge 8 mm callout to edit');

    fireEvent.click(within(regionB).getByRole('button', { name: 'Edit Board B edge margin (8 mm)' }));
    const input = within(regionB).getByLabelText('Edit edge margin') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '12' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(
      async () => {
        const saved = (await getJob(job.id))!.boards!;
        expect(saved[0]!.margin).toBe(8);
        expect(saved[1]!.margin).toBe(12);
      },
      { timeout: 10_000 }
    );
    // Once margins diverge, overview hint stops claiming a single number.
    await waitFor(() => expect(document.querySelector('[data-board-head]')!.textContent).toContain('Click any edge callout to edit'));
    // Offer toolbar sits strictly above the edge callout (no vertical overlap).
    const offer = await screen.findByRole('toolbar', { name: 'Apply spacing to all boards' });
    const callout = within(regionB).getByRole('button', { name: 'Edit Board B edge margin (12 mm)' });
    expect(offer.getBoundingClientRect().bottom).toBeLessThanOrEqual(callout.getBoundingClientRect().top);

    // Clicking another board's CAD callout dismisses Board B's offer immediately and does not remount it on return.
    const regionA = screen.getByRole('region', { name: 'Board A drawing' });
    fireEvent.pointerDown(within(regionA).getByRole('button', { name: 'Edit Board A edge margin (8 mm)' }));
    fireEvent.click(within(regionA).getByRole('button', { name: 'Edit Board A edge margin (8 mm)' }));
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Apply spacing to all boards' })).toBeNull());
    fireEvent.keyDown(within(regionA).getByLabelText('Edit edge margin'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Board B' }));
    expect(screen.queryByRole('toolbar', { name: 'Apply spacing to all boards' })).toBeNull();

    // Switching boards via the rail without pointerDown (keyboard navigation) also clears spacingOfferBoardId.
    fireEvent.click(screen.getByRole('button', { name: 'All boards' }));
    fireEvent.click(within(regionB).getByRole('button', { name: 'Edit Board B edge margin (12 mm)' }));
    const input2 = within(regionB).getByLabelText('Edit edge margin') as HTMLInputElement;
    fireEvent.change(input2, { target: { value: '10' } });
    fireEvent.keyDown(input2, { key: 'Enter' });
    await screen.findByRole('toolbar', { name: 'Apply spacing to all boards' });
    fireEvent.click(screen.getByRole('button', { name: 'Board A' }));
    await waitFor(() => expect(screen.queryByRole('toolbar', { name: 'Apply spacing to all boards' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Board B' }));
    expect(screen.queryByRole('toolbar', { name: 'Apply spacing to all boards' })).toBeNull();
  }, 90_000);

  it('shows a visible keyboard focus ring on focused CAD callout pills in Chromium', async () => {
    await openOverflowJob('skin');
    const boardA = screen.getByRole('region', { name: 'Board A drawing' });
    const callout = within(boardA).getByRole('button', { name: 'Edit Board A edge margin (8 mm)' });
    const pill = callout.querySelector('rect')!;
    const unfocusedStrokeWidth = parseFloat(getComputedStyle(pill).strokeWidth);
    const unfocusedFill = getComputedStyle(pill).fill;

    // Tab through real keyboard modality so Chromium evaluates `:focus-visible`.
    const backBtn = screen.getByRole('button', { name: 'Back to all boards' });
    backBtn.focus();
    for (let i = 0; i < 20 && document.activeElement !== callout; i++) {
      await userEvent.tab();
    }
    expect(document.activeElement).toBe(callout);
    expect(callout.matches(':focus-visible')).toBe(true);
    expect(parseFloat(getComputedStyle(pill).strokeWidth)).toBeGreaterThan(unfocusedStrokeWidth);
    expect(getComputedStyle(pill).strokeWidth).toBe('2.5px');
    // Keep overflow fill at /15 on focus-visible so light-mode text contrast stays >= 4.5:1 (4.75:1 vs 3.97:1 at /25).
    expect(getComputedStyle(pill).fill).toBe(unfocusedFill);
  }, 90_000);

  it('does not mark Edge margin aria-invalid when reducing margin cannot fix overflow', async () => {
    const empty = await createDesignJob('Non-margin overflow');
    const documentModel = { ...createCadDocument(), id: activeStudioOf(empty.design!).draft.id };
    const part = createCadPart('Oversize', 18);
    part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 100, height: 100, positioned: true, dimensioned: true });
    documentModel.parts.push(part);
    const accepted = await acceptDesign(await saveDesignDraft(empty, documentModel), documentModel);
    const saved: BoardV1 = {
      ...newBoard([], 18, 'plywood', [`${part.id}#0`]),
      size: { fit: false, w: 90, h: 90 },
      retention: 'skin',
      margin: 8,
      gap: 10,
    };
    const job = await saveJob(
      { ...accepted, boards: [saved], plan: { ...kDefaultPlan, bit: { ...kDefaultPlan.bit, diameter: 6, stickout: 35 } } },
      accepted
    );
    params.jobId = job.id;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BoardsStep />
      </QueryClientProvider>
    );
    const boardA = await screen.findByRole('region', { name: 'Board A drawing' }, { timeout: 60_000 });
    expect(document.querySelector('[data-margin-fix-bar]')).toBeNull();
    expect(screen.getByLabelText('Edge margin').getAttribute('aria-invalid')).toBeNull();
    const callout = within(boardA).getByRole('button', { name: 'Edit Board A edge margin (8 mm)' });
    expect(callout.querySelector('rect')!.getAttribute('class')).not.toContain('stroke-destructive');
    expect(boardA.querySelector('[data-margin-line]')!.getAttribute('class')).not.toContain('border-destructive');
  }, 90_000);

  it('keeps the edge margin CAD leader callout visible and editable when zoomed out narrower than 240 px', async () => {
    const job = await openOverflowJob('skin');

    for (let i = 0; i < 12; i++) fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }));
    const boardA = screen.getByRole('region', { name: 'Board A drawing' });
    await waitFor(() => {
      const frame = boardA.querySelector('[data-board-frame]')!.getBoundingClientRect();
      expect(frame.width).toBeLessThan(240);
    });

    const callout = within(boardA).getByRole('button', { name: 'Edit Board A edge margin (8 mm)' });
    expect(callout).toBeTruthy();
    fireEvent.click(callout);
    const input = within(boardA).getByLabelText('Edit edge margin') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '4' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(async () => expect((await getJob(job.id))!.boards![0]!.margin).toBe(4), { timeout: 10_000 });
    await waitFor(() => expect(document.querySelector('[data-margin-fix-bar]')).toBeNull());
  }, 90_000);

  it('hides the overview edit hint when every board is already cut', () => {
    const cutBoard: BoardV1 = {
      ...newBoard([], 18, 'plywood', ['p1']),
      cut: { at: 1, keys: ['k1'] },
    };
    const jobBoard: JobBoard = {
      board: cutBoard,
      nest: {
        board: { w: 200, h: 150 },
        placements: [],
        unplaced: [],
        yield: 0,
        gap: 10,
        margin: 8,
        bit: 6,
        holds: [],
        stickout: 30,
        nutAbove: 10,
      },
      request: {} as JobBoard['request'],
    };
    render(
      <SelectedBoardHead
        boards={[jobBoard]}
        allShown
        selJob={jobBoard}
        selNest={jobBoard.nest}
        selHere={false}
        selOffcut={null}
        onAll={() => {}}
        showAll={() => {}}
        onBoardChange={() => {}}
      />
    );
    const head = document.querySelector('[data-board-head]')!;
    expect(head.textContent).toContain('All boards (1)');
    expect(head.textContent).not.toContain('callout to edit');
  });
});
