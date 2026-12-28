import { useStore } from '@/store/store';
import { camWorkerCache } from '@/test/camWorkerCache';
import { settled } from '@/test/settled';
import { addRectangle, createCadPart, createPlateDocument } from '@wbcnc/cad';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@wbcnc/ui/components/tooltip';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { instancesOf, newBoard, reconcileBoards } from '../boards';
import { acceptDesign, saveDesignDraft } from '../cadDesign';
import { camKeys, camWorker, modelKey, wrapCamWorker } from '../camQueries';
import { activeStudioOf, createDesignJob, getJob, saveJob, type CamJobV1 } from '../jobDb';
import { moveHold, useBedEdit } from './bedEdit';
import { BedToolbar } from './BedToolbar';
import { CamBedEditor } from './CamBedEditor';
import { useCamMachine } from './camMachine';
import { CamQueueCard } from './CamQueueCard';

// The top view's editor opens the CAM job's steps; no router here.
vi.mock('@tanstack/react-router', async orig => ({ ...(await orig<object>()), useNavigate: () => () => Promise.resolve() }));

wrapCamWorker(camWorkerCache);

afterEach(() => {
  cleanup();
  useCamMachine.setState(useCamMachine.getInitialState(), true);
  localStorage.removeItem('camnc-cam-machine');
  useStore.setState(s => {
    s.toolpath = null;
    s.toolpathName = null;
  });
  useBedEdit.setState(useBedEdit.getInitialState(), true);
});

/** A real 2-part job taken to the machine: the worker plans it, the card works on what comes back. */
async function takeJob(edit: (boards: CamJobV1['boards'] & object) => CamJobV1['boards'] = b => b) {
  const empty = await createDesignJob('Queue card test');
  const document = createPlateDocument({ width: 180, height: 100, thickness: 12 });
  document.id = activeStudioOf(empty.design!).draft.id;
  const second = createCadPart('Part 2', 12);
  second.sketch = addRectangle(second.sketch, { x: 0, y: 0, width: 140, height: 90, positioned: true, dimensioned: true });
  document.parts.push(second);
  const created = await acceptDesign(await saveDesignDraft(empty, document), document);
  const model = await camWorker().importDesign(document, modelKey(created));
  const instances = instancesOf(model.parts, () => true);
  const boards = reconcileBoards(undefined, instances, 'oak');
  const job = await saveJob({ ...created, boards: edit(boards) });
  const client = new QueryClient();
  useCamMachine.getState().start(job.id);
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <CamQueueCard />
        <CamBedEditor />
        {/* Drawn beside the board in the top view's canvas. */}
        <BedToolbar />
      </TooltipProvider>
    </QueryClientProvider>
  );
  return { job, client, boards };
}

const card = () => within(screen.getByRole('region', { name: 'CAM job' }));
const entry = (name: RegExp) => {
  fireEvent.click(card().getByRole('button', { name: /^Board queue/ }));
  return within(screen.getByRole('list', { name: 'Board queue' })).findByRole('button', { name }, { timeout: 60_000 });
};
/** The angles (side A) the job's boards were asked to be planned at, other than lying straight. */
const plannedAngles = (client: QueryClient) =>
  client
    .getQueryCache()
    .findAll({ queryKey: ['cam', 'board-plan'] })
    .flatMap(query => [...JSON.stringify(query.queryKey).matchAll(/"rotationDeg":(-?[\d.]+)/g)].map(match => Number(match[1])));

describe('the machine queue with a real plan', () => {
  it('load; turn the board: checked as turned, loaded again; make a board fail a check on Boards: blocked and unloaded', async () => {
    const { job, client, boards } = await takeJob();
    fireEvent.click(await entry(/Board A/));
    await waitFor(() => expect(useStore.getState().toolpath?.gcode).toBeTruthy(), { timeout: 60_000 });
    const straight = useStore.getState().toolpath?.gcode;

    // Turned, the plan fails no check of its own: the rectangle turned with it. It's loaded again by itself.
    const boardA = boards.find(b => b.name === 'A')!.id;
    await waitFor(() => expect(useBedEdit.getState().bed?.boardId).toBe(boardA));
    expect(plannedAngles(client)).toEqual([]);
    expect(useBedEdit.getState().bed!.rotate(0.1)).toBe(true);
    expect(client.getQueryData<CamJobV1>(camKeys.job(job.id))?.boards?.find(b => b.id === boardA)?.bed?.a?.deg).toBe(0.1);
    await waitFor(
      () => {
        expect(useStore.getState().toolpath?.gcode).toBeTruthy();
        expect(useStore.getState().toolpath?.gcode).not.toBe(straight);
      },
      { timeout: 60_000 }
    );
    expect(card().queryByRole('alert')).toBeNull();
    expect(useCamMachine.getState().overlay?.rotationDeg).toBe(0.1);
    expect(plannedAngles(client)).toContain(0.1);

    // Back on Boards: a gap too narrow for the bit.
    const moved: CamJobV1 = { ...job, boards: boards.map(b => (b.name === 'A' ? { ...b, gap: 1 } : b)) };
    client.setQueryData(camKeys.job(job.id), moved);
    await waitFor(() => expect(card().getByRole('alert').textContent).toMatch(/gap between parts is too narrow.*can’t be loaded/), {
      timeout: 60_000,
    });
    expect(useStore.getState().toolpath).toBeNull();
    expect(card().queryByRole('button', { name: /^Load / })).toBeNull();
    expect(card().getByRole('button', { name: 'Done, next' })).toHaveProperty('disabled', true);
  }, 120_000);

  it('a turn the job refuses (the sheet was started over since this render): not saved, the zero stays, nothing planned at it', async () => {
    const { job, client, boards } = await takeJob(all => all.map(b => (b.name === 'A' ? { ...b, bed: { a: { x: 212, y: 98 } } } : b)));
    fireEvent.click(await entry(/Board A/));
    await waitFor(() => expect(useStore.getState().toolpath?.gcode).toBeTruthy(), { timeout: 60_000 });
    const boardA = boards.find(b => b.name === 'A')!.id;
    await waitFor(() => expect(useBedEdit.getState().bed?.boardId).toBe(boardA));
    await settled({ timeout: 60_000 });
    const straight = useStore.getState().toolpath?.gcode;
    const offset = useStore.getState().toolpathOffset.clone();
    expect([offset.x, offset.y]).toEqual([212, 98]);
    const cachedA = () => client.getQueryData<CamJobV1>(camKeys.job(job.id))?.boards?.find(b => b.id === boardA);

    // Another piece of stock was started for board A (Start over) and the top view hasn't rendered with it yet: the
    // turn is for the sheet that was on the bed, so the job doesn't take it.
    const rendered = client.getQueryData<CamJobV1>(camKeys.job(job.id))!;
    client.setQueryData<CamJobV1>(camKeys.job(job.id), {
      ...rendered,
      boards: rendered.boards!.map(b => (b.id === boardA ? { ...b, physicalSheetId: 'another-sheet' } : b)),
    });
    const bed = useBedEdit.getState().bed!;
    // About the middle, and as the knob turns it (with where its zero ends up).
    expect(bed.rotate(0.1)).toBe(false);
    expect(bed.rotate(0.1, { x: offset.x + 5, y: offset.y + 5 })).toBe(false);
    expect(cachedA()?.physicalSheetId).toBe('another-sheet');
    expect(cachedA()?.bed?.a).toEqual({ x: 212, y: 98 });
    expect(useStore.getState().toolpathOffset.toArray()).toEqual(offset.toArray());

    await settled({ timeout: 60_000 });
    expect(cachedA()?.bed?.a).toEqual({ x: 212, y: 98 });
    expect((await getJob(job.id))?.boards?.find(b => b.id === boardA)?.bed?.a).toEqual({ x: 212, y: 98 });
    expect(useStore.getState().toolpathOffset.toArray()).toEqual(offset.toArray());
    expect(plannedAngles(client)).toEqual([]);
    expect(useCamMachine.getState().overlay?.rotationDeg ?? 0).toBe(0);
    expect(useStore.getState().toolpath?.gcode).toBe(straight);
  }, 120_000);

  it('a hold moved in the top view: saved with the job, planned again, still loadable; Undo brings it back', async () => {
    // Board A was placed on the bed before: its program goes there again.
    const placed = [{ kind: 'clamp' as const, side: 'left' as const, at: 100 }];
    const { job } = await takeJob(boards =>
      boards.map(b => (b.name === 'A' ? { ...b, margin: 30, fixtures: placed, bed: { a: { x: 212, y: 98 } } } : b))
    );
    fireEvent.click(await entry(/Board A/));
    await waitFor(() => expect(useCamMachine.getState().overlay?.holds?.length).toBeGreaterThan(0), { timeout: 60_000 });
    const offset = useStore.getState().toolpathOffset;
    expect([offset.x, offset.y]).toEqual([212, 98]);
    expect(card().getByText(/on the blue marks/)).toBeTruthy();
    const before = useStore.getState().toolpath?.gcode;
    const o = useCamMachine.getState().overlay!;
    const h = o.holds![0];
    // Along its edge, a little way.
    const to = h.dir!.x
      ? { x: h.x, y: h.y + (h.y < o.holdsOn!.h / 2 ? 10 : -10) }
      : { x: h.x + (h.x < o.holdsOn!.w / 2 ? 10 : -10), y: h.y };
    const along = h.dir!.x ? to.y : to.x;
    useBedEdit.getState().apply!(moveHold(o.holds!, 0, to, o.holdsOn!, o.boardId!));
    // Fitted to its parts until now: at the machine it's a real sheet, it keeps its size and layout.
    await waitFor(
      async () => {
        const saved = (await getJob(job.id))?.boards?.find(b => b.name === 'A');
        expect(saved?.fixtures?.[0]).toMatchObject({ at: expect.closeTo(along, 0) });
        expect(saved?.size).toEqual({ fit: false, w: o.holdsOn!.w, h: o.holdsOn!.h });
      },
      { timeout: 10_000 }
    );
    await waitFor(
      () => {
        expect(useCamMachine.getState().overlay?.holds?.[0][h.dir!.x ? 'y' : 'x']).toBeCloseTo(along, 0);
        // Planned again with it: the parts stay put, still clear of it, and its program is loaded.
        expect(card().queryByRole('alert')).toBeNull();
        expect(useStore.getState().toolpath?.gcode).toBe(before);
      },
      { timeout: 60_000 }
    );
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(
      async () => {
        const saved = (await getJob(job.id))?.boards?.find(b => b.name === 'A');
        expect(saved?.fixtures).toEqual(placed);
        expect(saved?.size).toEqual({ fit: true });
      },
      { timeout: 10_000 }
    );
  }, 120_000);

  it('exact place hook saves sub-0.1mm placement with optional deg, survives board switching, leaves Undo empty, and clears on unmount', async () => {
    const { job, client, boards } = await takeJob(all => {
      const [first, ...rest] = all;
      const [i0, i1] = first.items;
      const boardA = { ...first, items: [i0], bed: { a: { x: 10, y: 20, deg: 15 } } };
      const boardB = i1 && !rest.length ? [{ ...newBoard([], 12, 'oak', [i1]), name: 'B' }] : rest;
      return [boardA, ...boardB];
    });
    const boardA = boards.find(b => b.name === 'A')!.id;
    fireEvent.click(await entry(/Board A/));
    await waitFor(() => expect(useBedEdit.getState().bed?.boardId).toBe(boardA), { timeout: 60_000 });
    await waitFor(() => expect(useStore.getState().toolpath?.gcode).toBeTruthy(), { timeout: 60_000 });
    expect(useBedEdit.getState().place).toEqual(expect.any(Function));

    expect(useBedEdit.getState().place!({ x: 12.345, y: 45.678 })).toBe(true);
    expect(client.getQueryData<CamJobV1>(camKeys.job(job.id))?.boards?.find(b => b.id === boardA)?.bed?.a).toEqual({
      x: 12.345,
      y: 45.678,
      deg: 15,
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo' }).disabled).toBe(true);
    await waitFor(
      async () => {
        expect((await getJob(job.id))?.boards?.find(b => b.id === boardA)?.bed?.a).toEqual({
          x: 12.345,
          y: 45.678,
          deg: 15,
        });
      },
      { timeout: 10_000 }
    );

    // Switch to Board B and back to Board A: exact placement is restored into toolpathOffset.
    fireEvent.click(card().getByRole('button', { name: 'Next board' }));
    await waitFor(() => expect(useBedEdit.getState().bed?.boardId).not.toBe(boardA), { timeout: 60_000 });
    useStore.getState().setToolpathOffset(useStore.getState().toolpathOffset.clone().set(0, 0, 0));

    fireEvent.click(card().getByRole('button', { name: 'Previous board' }));
    await waitFor(() => expect(useBedEdit.getState().bed?.boardId).toBe(boardA), { timeout: 60_000 });
    expect(useStore.getState().toolpathOffset.x).toBe(12.345);
    expect(useStore.getState().toolpathOffset.y).toBe(45.678);

    cleanup();
    expect(useBedEdit.getState().place).toBeNull();
  }, 120_000);
});
