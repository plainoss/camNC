import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { hasWork } from './carving';
import * as Comlink from 'comlink';
import type { CamWorkerAPI } from '../workers/cam.worker';
import type { BoardRequest, ModelImport, PlanResult } from './camTypes';
import { useStore } from '@/store/store';
import { useCamMachine } from './machine/camMachine';
import { kDefaultPlan, roundBallFor, toCamSettings } from './planSettings';
import { offeredBits, useToolLibrary } from './toolLibrary';
import { rebaseJob } from './rebaseJob';
import { useCuttingData } from './cuttingData';
import { acceptedStudiosOf, getJob, getModelBytes, listJobs, modelKey, saveJob, updateJobForModel, type CamJobV1 } from './jobDb';
import { modelReadError } from './openModelFile';
import { carriedParts, matchReplacedParts, partPrint, remapBoards, replaceWarning } from './partMatch';
import { withPartNames } from './partNames';
import { useCallback, useEffect, useRef } from 'react';
import { nativeRunHistoryChanged } from './machine/nativeRunHistory';
import { boardGeometryKey } from './cadDesign';
import { followPlan } from './planProgress';
import { solveCadDocument } from '@/lib/cad/solveCad';
import { trackCalls } from '@/lib/settled';

export { modelKey } from './jobDb';

interface CamWorkerClient {
  raw: Worker;
  remote: Comlink.Remote<CamWorkerAPI>;
  pending: Set<(error: Error) => void>;
}

let client: CamWorkerClient | undefined;
let worker: Comlink.Remote<CamWorkerAPI> | undefined;
const workerResetListeners = new Set<() => void>();

function failClient(target: CamWorkerClient, error: Error) {
  if (client === target) {
    client = undefined;
    worker = undefined;
  }
  for (const reject of target.pending) reject(error);
  target.pending.clear();
  (target.remote as { [Comlink.releaseProxy]?: () => void })[Comlink.releaseProxy]?.();
  target.raw.terminate?.();
  for (const listener of workerResetListeners) listener();
}

function wrapPending(target: CamWorkerClient): Comlink.Remote<CamWorkerAPI> {
  return new Proxy(target.remote, {
    get(remote, name, receiver) {
      const value: unknown = Reflect.get(remote, name, receiver);
      if (typeof name === 'symbol' || name === 'then' || typeof value !== 'function') return value;
      return (...args: unknown[]) =>
        new Promise((resolve, reject) => {
          const cancel = (error: Error) => reject(error);
          target.pending.add(cancel);
          void Promise.resolve((value as (...a: unknown[]) => unknown)(...args))
            .then(resolve, reject)
            .finally(() => target.pending.delete(cancel));
        });
    },
  });
}

/** One long-lived worker, started on the first model: occt's wasm is 2.3 MB brotli. */
export function camWorker() {
  if (!worker) {
    const raw = new Worker(new URL('../workers/cam.worker.ts', import.meta.url), { type: 'module' });
    const target: CamWorkerClient = { raw, remote: Comlink.wrap<CamWorkerAPI>(raw), pending: new Set() };
    raw.addEventListener?.('error', event => {
      const message = (event as ErrorEvent | undefined)?.message || 'The CAM worker crashed. Try again.';
      failClient(target, new Error(message));
    });
    raw.addEventListener?.('messageerror', () => {
      failClient(target, new Error('The CAM worker returned an unreadable message.'));
    });
    client = target;
    worker = trackCalls('worker', wrapPending(target));
  }
  return worker;
}

/** Terminates the active CAM worker and rejects any in-flight calls so subsequent requests respawn a fresh one. */
export function disposeCamWorker() {
  if (client) failClient(client, new Error('The CAM worker was closed.'));
  else worker = undefined;
}

if (import.meta.hot) import.meta.hot.dispose(disposeCamWorker);

/** Puts something in front of the worker: browser route tests reuse results between tests (`src/test/camWorkerCache.ts`). */
export function wrapCamWorker(wrap: (real: Comlink.Remote<CamWorkerAPI>) => Comlink.Remote<CamWorkerAPI>) {
  worker = wrap(camWorker());
}

export const camKeys = {
  jobs: ['cam', 'jobs'] as const,
  job: (id: string) => ['cam', 'job', id] as const,
  model: (key: string) => ['cam', 'model', key] as const,
};

export const useCamJobs = () => useQuery({ queryKey: camKeys.jobs, queryFn: listJobs });

/** Per job id, the number of the newest save started (see useSaveCamJob and useCamModel). */
const latestSave = new Map<string, number>();

export function useCamJob(id: string) {
  const client = useQueryClient();
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === id) void client.invalidateQueries({ queryKey: camKeys.job(id) });
    };
    window.addEventListener(nativeRunHistoryChanged, changed);
    return () => window.removeEventListener(nativeRunHistoryChanged, changed);
  }, [client, id]);
  return useQuery({ queryKey: camKeys.job(id), queryFn: () => getJob(id), staleTime: Infinity });
}

/**
 * The imported model of a job (parts + display meshes). Recomputed from the stored file per session; on the first
 * import the job's part list is filled in, later imports keep `milled` and the user's names by part id, and a replaced
 * model's by what the parts are (`partMatch`). The parts
 * come named as the job names them (renames, one name per body: see `withPartNames`).
 */
export function useCamModel(job: CamJobV1 | null | undefined) {
  const queryClient = useQueryClient();
  const key = job ? modelKey(job) : '';
  useEffect(() => {
    if (!key) return;
    const onReset = () => void queryClient.invalidateQueries({ queryKey: camKeys.model(key) });
    workerResetListeners.add(onReset);
    return () => {
      workerResetListeners.delete(onReset);
    };
  }, [queryClient, key]);
  const jobParts = job?.parts;
  const select = useCallback(
    (model: ModelImport): ModelImport => ({ ...model, parts: withPartNames(model.parts, jobParts ?? []) }),
    [jobParts]
  );
  return useQuery({
    select,
    queryKey: camKeys.model(key),
    enabled: !!job,
    staleTime: Infinity,
    gcTime: 5 * 60_000,
    // A file that can't be read fails the same way again: say so now, not after three slow retries.
    retry: false,
    queryFn: async (): Promise<ModelImport> => {
      // A carving has no parts: its board's request carries the artwork.
      if (job!.carving) return { parts: [], meshes: [], readMs: 0, analyzeMs: 0 };
      if (job!.design) {
        const docs = acceptedStudiosOf(job!.design).map(studio => studio.accepted!);
        if (!docs.length) return { parts: [], meshes: [], readMs: 0, analyzeMs: 0 };
        const preSolved = await Promise.all(docs.map(doc => solveCadDocument(doc)));
        return camWorker().importDesign(docs, modelKey(job!), preSolved);
      }
      // Importing can outlive a replacement or deletion. The storage transaction checks model identity and existence;
      // the save counter and cache check also protect edits started while that transaction is running.
      const write = async (update: (current: CamJobV1) => CamJobV1 | null) => {
        const key = camKeys.job(job!.id);
        const cached = queryClient.getQueryData<CamJobV1 | null>(key);
        if (cached === null || (cached && modelKey(cached) !== modelKey(job!))) return;
        let save: number | undefined;
        const saved = await updateJobForModel(job!, current => {
          const now = queryClient.getQueryData<CamJobV1 | null>(key);
          if (now === null || (now && modelKey(now) !== modelKey(job!))) return null;
          const merged = now ? rebaseJob(job!, now, current) : current;
          const next = update(merged);
          if (next) {
            save = (latestSave.get(next.id) ?? 0) + 1;
            latestSave.set(next.id, save);
          }
          // Before returning to the event loop: subsequent edits rebase onto the imported fields too. Another tab
          // may have already saved this import; refresh the cache then without writing the same document again.
          queryClient.setQueryData(key, next ?? merged);
          return next;
        });
        if (!saved) return;
        if (save === latestSave.get(saved.id))
          queryClient.setQueryData<CamJobV1 | null>(key, now => (now === null || (now && modelKey(now) !== modelKey(saved)) ? now : saved));
        void queryClient.invalidateQueries({ queryKey: camKeys.jobs });
      };
      let model: ModelImport;
      try {
        const bytes = await getModelBytes(job!.id);
        if (!bytes) throw new Error('The model file of this job is missing.');
        model = await camWorker().importModel(Comlink.transfer(bytes, [bytes.buffer as ArrayBuffer]), job!.fileName, modelKey(job!));
      } catch (e) {
        // Kept on the job, so the job list shows it failed.
        const readError = modelReadError(job!.fileName, e);
        await write(now => (now.readError === readError ? null : { ...now, readError }));
        throw new Error(readError, { cause: e });
      }
      await write(now => {
        const revision = now.modelRevision ?? 0;
        const partsFrom = { revision, prints: Object.fromEntries(model.parts.map(p => [p.id, partPrint(p)])) };
        const from = now.partsFrom;
        // An importer update can split or reorder groups without replacing the stored model file.
        const replaced = !!from && (from.revision !== revision || JSON.stringify(from.prints) !== JSON.stringify(partsFrom.prints));
        const match = replaced
          ? matchReplacedParts(
              now.parts.flatMap(p => (from.prints[p.id] ? [{ id: p.id, name: p.name, print: from.prints[p.id] }] : [])),
              model.parts.map(p => ({ id: p.id, print: partsFrom.prints[p.id] }))
            )
          : null;
        const parts = carriedParts(model.parts, now.parts, match && { matched: match.matched, prints: from!.prints });
        if (
          !match &&
          JSON.stringify(parts) === JSON.stringify(now.parts) &&
          JSON.stringify(partsFrom) === JSON.stringify(from) &&
          !now.readError
        )
          return null;
        const next = {
          ...now,
          parts,
          partsFrom,
          ...(match && {
            replaceWarning: replaceWarning(match.affected),
            ...(now.boards && { boards: remapBoards(now.boards, match.matched) }),
          }),
        };
        delete next.readError;
        return next;
      });
      return model;
    },
  });
}

/**
 * Programs for every board (they decide the queue order by their bits); recomputed when a board or setting changes.
 * `keepShown`: while one is recomputed, its last program stays (`isPlaceholderData`), so what's shown doesn't blink
 * away; never hand such a stale one to the machine.
 */
export function useBoardPlans(
  job: CamJobV1 | null | undefined,
  boards: { request: BoardRequest; material: string }[],
  modelReady: boolean,
  { keepShown = false } = {}
) {
  const stored = useToolLibrary(s => s.bits);
  const jobPlan = job?.plan ?? kDefaultPlan;
  // Rounded edges are finished with the job's ball bit, else the largest one offered.
  const plan = { ...jobPlan, roundBall: roundBallFor(jobPlan, offeredBits(stored)) };
  const saved = useCuttingData(s => s.saved);
  const pauseEachTab = useCamMachine(s => s.pauseEachTab);
  const spindle = useStore(s => s.machinePrefs.spindleSwitch ?? 'hand');
  // Per board id, its last program (a changed setting is a new query: useQueries keeps no placeholder across keys).
  const last = useRef(new Map<string, PlanResult>());
  const results = useQueries({
    queries: boards.map(({ request, material }) => {
      const settings = { ...toCamSettings(plan, material as typeof plan.material, saved), spindle };
      const sourceKey = job
        ? (boardGeometryKey(
            job,
            request.parts.map(p => p.partId)
          ) ?? modelKey(job))
        : '';
      // The guided tab removal is planned with the board: only boards that have one plan again when this changes.
      const perPart = request.holdDown === 'tabs-guided' && !pauseEachTab;
      return {
        queryKey: ['cam', 'board-plan', sourceKey, request, settings, perPart] as const,
        enabled: !!job && modelReady && hasWork(request),
        staleTime: Infinity,
        gcTime: 60_000,
        queryFn: async (): Promise<PlanResult> => {
          const progress = followPlan(request.id);
          try {
            const plan = await camWorker().generateBoard(
              modelKey(job!),
              request,
              settings,
              { perPart },
              Comlink.proxy(progress.onProgress)
            );
            return { ...plan, sourceKey };
          } finally {
            progress.end();
          }
        },
      };
    }),
  });
  if (!keepShown) return results;
  return results.map((r, i) => {
    const id = boards[i].request.id;
    if (r.data) {
      last.current.set(id, r.data);
      return { ...r, isPlaceholderData: false };
    }
    if (!hasWork(boards[i].request) || (!r.isFetching && !r.isPending)) last.current.delete(id);
    // A failed or idle (e.g. empty board with no work) query shows its actual state, not stale placeholder data.
    const shown = r.isError || !hasWork(boards[i].request) || (!r.isFetching && !r.isPending) ? undefined : last.current.get(id);
    return shown ? { ...r, data: shown, isPlaceholderData: true } : r;
  });
}

/**
 * Saves the job. `rendered`: the job the caller builds its saves from; what a save changed from it goes on top of the job
 * as it is now, so a save right after another (before the next render) doesn't undo it (`rebaseJob`).
 */
export function useSaveCamJob(rendered?: CamJobV1 | null) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: ({ job, base }: { job: CamJobV1; base?: CamJobV1 }) => saveJob(job, base),
    onMutate: ({ job }) => {
      const save = (latestSave.get(job.id) ?? 0) + 1;
      latestSave.set(job.id, save);
      return { save };
    },
    onSuccess: (saved, _job, context) => {
      // Only the newest save writes back: a slow earlier one must not bring back the job it held.
      if (context?.save === latestSave.get(saved.id)) queryClient.setQueryData(camKeys.job(saved.id), saved);
      void queryClient.invalidateQueries({ queryKey: camKeys.jobs });
    },
  });
  const base = useRef(rendered);
  base.current = rendered;
  const edit = (job: CamJobV1) => {
    const current = queryClient.getQueryData<CamJobV1>(camKeys.job(job.id));
    const next = base.current && current ? rebaseJob(base.current, job, current) : job;
    // Now, not in onMutate (a tick later): the next save may come before that.
    queryClient.setQueryData(camKeys.job(next.id), next);
    // The transaction rebases too: an import may commit after this snapshot but before this save reaches IndexedDB.
    return { job: next, base: current ?? base.current ?? undefined };
  };
  const editCurrent = (update: (current: CamJobV1) => CamJobV1 | null) => {
    const cached = rendered && queryClient.getQueryData<CamJobV1 | null>(camKeys.job(rendered.id));
    const current = cached === undefined ? base.current : cached;
    if (!current) return null;
    const next = update(current);
    if (!next) return null;
    queryClient.setQueryData(camKeys.job(next.id), next);
    return { job: next, base: current };
  };
  return {
    ...mutation,
    mutate: (job: CamJobV1) => mutation.mutate(edit(job)),
    mutateAsync: (job: CamJobV1) => mutation.mutateAsync(edit(job)),
    /**
     * Apply an action to the latest cached job, including boards just derived by an earlier action. False when the
     * action declined it (it returned null) or there is no job to apply it to.
     */
    mutateCurrent: (update: (current: CamJobV1) => CamJobV1 | null) => {
      const next = editCurrent(update);
      if (next) mutation.mutate(next);
      return !!next;
    },
  };
}
