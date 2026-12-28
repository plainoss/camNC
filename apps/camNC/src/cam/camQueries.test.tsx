import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardRequest, PlanResult } from './camTypes';
import { camKeys, camWorker, disposeCamWorker, modelKey, useBoardPlans, useSaveCamJob, wrapCamWorker } from './camQueries';
import { createJob, replaceModel, type CamJobV1 } from './jobDb';
import { kDefaultPlan } from './planSettings';

// Saves that finish in the order the test says, like IndexedDB writes on a slow machine.
const pending = vi.hoisted(() => [] as { job: CamJobV1; resolve: (j: CamJobV1) => void }[]);
vi.mock('./jobDb', async importOriginal => ({
  ...(await importOriginal<typeof import('./jobDb')>()),
  saveJob: (job: CamJobV1) => new Promise<CamJobV1>(resolve => pending.push({ job, resolve })),
}));

const job = (boards: string[]): CamJobV1 =>
  ({
    v: 1,
    id: 'j',
    name: 'j',
    fileName: 'j.step',
    createdAt: 0,
    updatedAt: 0,
    parts: [],
    boards: boards.map(name => ({ name })),
  }) as unknown as CamJobV1;

describe('saving a CAM job', () => {
  it('keeps the newest edit when an older save finishes last', async () => {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useSaveCamJob(), { wrapper });
    const boardsNow = () => client.getQueryData<CamJobV1>(camKeys.job('j'))!.boards!.map(b => b.name);

    await act(async () => result.current.mutate(job(['A', 'B'])));
    await act(async () => result.current.mutate(job(['A', 'B', 'C'])));
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(boardsNow()).toEqual(['A', 'B', 'C']);
    // The first save finishes now: it must not bring back the job without board C.
    await act(async () => pending[0].resolve({ ...pending[0].job, updatedAt: 1 }));
    expect(boardsNow()).toEqual(['A', 'B', 'C']);
    await act(async () => pending[1].resolve({ ...pending[1].job, updatedAt: 2 }));
    expect(boardsNow()).toEqual(['A', 'B', 'C']);
    expect(client.getQueryData<CamJobV1>(camKeys.job('j'))!.updatedAt).toBe(2);
  });

  it('two saves built from the same render, with no render between them: the second keeps what the first changed', async () => {
    pending.length = 0;
    const board = (id: string, over: object) => ({ id, name: id, items: [], ...over });
    const rendered = { ...job([]), boards: [board('A', { items: ['p'] }), board('C', {})] } as unknown as CamJobV1;
    const client = new QueryClient();
    client.setQueryData(camKeys.job('j'), rendered);
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useSaveCamJob(rendered), { wrapper });
    const save = result.current;
    await act(async () => {
      // The drop moves p to C; right after it, a size field on C commits, from the same render where C is still empty.
      save.mutate({ ...rendered, boards: [board('A', {}), board('C', { items: ['p'] })] } as unknown as CamJobV1);
      save.mutate({ ...rendered, boards: [board('A', { items: ['p'] }), board('C', { margin: 9 })] } as unknown as CamJobV1);
    });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    // The last write to the database has both, and neither board lost its part.
    const c = pending[1].job.boards!.find(b => b.id === 'C')!;
    expect(c.items).toEqual(['p']);
    expect(c.margin).toBe(9);
    expect(pending[1].job.boards!.find(b => b.id === 'A')!.items).toEqual([]);
    expect(client.getQueryData<CamJobV1>(camKeys.job('j'))!.boards!.find(b => b.id === 'C')!.items).toEqual(['p']);
  });
});

describe('the model of a job', () => {
  it('a replaced file of the same name is another model: its key and the worker’s change', async () => {
    const original = await createJob(new File(['one'], 'same.step'));
    const replaced = await replaceModel(original, new File(['two'], 'same.step'));
    expect(replaced.fileName).toBe(original.fileName);
    expect(modelKey(replaced)).not.toBe(modelKey(original));
    expect(camKeys.model(modelKey(replaced))).not.toEqual(camKeys.model(modelKey(original)));
    expect(modelKey(await replaceModel(replaced, new File(['three'], 'same.step')))).not.toBe(modelKey(replaced));
    // Saved jobs from before there were revisions.
    expect(modelKey({ ...original, modelRevision: undefined })).toBe(modelKey(original));
  });
});

describe('CAM worker lifecycle and crash recovery', () => {
  afterEach(() => {
    disposeCamWorker();
    vi.unstubAllGlobals();
  });

  it('rejects in-flight calls and respawns a fresh worker on error, messageerror, and dispose', async () => {
    const spawned: FakeWorker[] = [];
    class FakeWorker extends EventTarget {
      postMessage = vi.fn();
      terminate = vi.fn();
      start = vi.fn();
      constructor() {
        super();
        spawned.push(this);
      }
    }
    vi.stubGlobal('Worker', FakeWorker);

    const firstCall = camWorker().importModel(new Uint8Array([1]), 'a.step', 'a');
    expect(spawned).toHaveLength(1);
    spawned[0]!.dispatchEvent(new ErrorEvent('error', { message: 'worker crashed' }));
    await expect(firstCall).rejects.toThrow('worker crashed');
    expect(spawned[0]!.terminate).toHaveBeenCalledTimes(1);

    const secondCall = camWorker().importModel(new Uint8Array([2]), 'b.step', 'b');
    expect(spawned).toHaveLength(2);
    spawned[1]!.dispatchEvent(new MessageEvent('messageerror'));
    await expect(secondCall).rejects.toThrow('unreadable message');
    expect(spawned[1]!.terminate).toHaveBeenCalledTimes(1);

    const thirdCall = camWorker().importModel(new Uint8Array([3]), 'c.step', 'c');
    expect(spawned).toHaveLength(3);
    disposeCamWorker();
    await expect(thirdCall).rejects.toThrow('closed');
    expect(spawned[2]!.terminate).toHaveBeenCalledTimes(1);
  });
});

describe('useBoardPlans', () => {
  afterEach(() => {
    disposeCamWorker();
    vi.unstubAllGlobals();
  });

  it('clears stale placeholder plan data when a board becomes empty and after re-populating it', async () => {
    class FakeWorker extends EventTarget {
      postMessage = vi.fn();
      terminate = vi.fn();
      start = vi.fn();
    }
    vi.stubGlobal('Worker', FakeWorker);

    const makeRequest = (parts: BoardRequest['parts']): BoardRequest => ({
      id: 'board-a',
      name: 'A',
      w: 300,
      h: 200,
      thickness: 12,
      stockTop: 12,
      holdDown: 'tabs',
      tabs: { width: 5, height: 2, minCount: 3 },
      parts,
    });
    const makePlan = (gcode: string): PlanResult => ({
      gcode,
      timeMin: 1,
      warnings: [],
      safety: [],
      ops: [],
      bits: [6],
      programs: [],
      size: [300, 200, 12],
      path: [],
    });

    let resolveSecond!: (plan: PlanResult) => void;
    const generateBoard = vi
      .fn()
      .mockResolvedValueOnce(makePlan('G1 X10'))
      .mockImplementationOnce(
        () =>
          new Promise<PlanResult>(resolve => {
            resolveSecond = resolve;
          })
      );
    wrapCamWorker(
      real =>
        new Proxy(real, {
          get: (target, prop, receiver) => (prop === 'generateBoard' ? generateBoard : Reflect.get(target, prop, receiver)),
        })
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const testJob = job(['A']);
    const partA = [{ id: 'i1', partId: 'p1', name: 'Side', x: 10, y: 10, rotated: false }];
    const partB = [{ id: 'i2', partId: 'p2', name: 'Top', x: 20, y: 20, rotated: false }];

    const { result, rerender } = renderHook(({ boards }) => useBoardPlans(testJob, boards, true, { keepShown: true }), {
      wrapper,
      initialProps: { boards: [{ request: makeRequest(partA), material: kDefaultPlan.material }] },
    });

    await vi.waitFor(() => expect(result.current[0]?.data?.gcode).toBe('G1 X10'));
    expect(result.current[0]?.isPlaceholderData).toBe(false);

    // Emptying the board clears the cached placeholder instead of showing the previous program.
    rerender({ boards: [{ request: makeRequest([]), material: kDefaultPlan.material }] });
    expect(result.current[0]?.data).toBeUndefined();
    expect(result.current[0]?.isPlaceholderData).toBe(false);

    // Adding new work while planning must not revive the cleared pre-empty plan.
    rerender({ boards: [{ request: makeRequest(partB), material: kDefaultPlan.material }] });
    expect(result.current[0]?.data).toBeUndefined();

    await act(async () => resolveSecond(makePlan('G1 X20')));
    await vi.waitFor(() => expect(result.current[0]?.data?.gcode).toBe('G1 X20'));
  });
});
