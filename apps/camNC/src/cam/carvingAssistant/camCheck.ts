import type { BoardCarving, Operation } from '@wbcnc/cam';
import type { CamWorkerRequest } from './camCheck.worker';
import type { PrepareCarvingGeometryInput, PreparedCarvingArt } from './prepareGeometry';

interface CamWorkerResponse {
  operations?: Operation[];
  result?: PreparedCarvingArt;
  error?: string;
}

function runCamWorker<T>(
  request: CamWorkerRequest,
  pick: (response: CamWorkerResponse) => T | undefined,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new DOMException('Artwork preparation stopped.', 'AbortError'));
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./camCheck.worker.ts', import.meta.url), { type: 'module' });
    let settled = false;
    const finish = (value?: T, error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stopped);
      worker.terminate();
      if (error) reject(error);
      else resolve(value as T);
    };
    const stopped = () => finish(undefined, new DOMException('Artwork preparation stopped.', 'AbortError'));
    const timer = setTimeout(() => finish(undefined, new Error('The carving check exceeded 30 seconds. Use simpler artwork.')), 30_000);
    signal?.addEventListener('abort', stopped, { once: true });
    worker.onmessage = (event: MessageEvent<CamWorkerResponse>) => {
      if (event.data.error) {
        finish(undefined, new Error(event.data.error));
        return;
      }
      try {
        finish(pick(event.data));
      } catch (error) {
        finish(undefined, error instanceof Error ? error : new Error('The carving check worker returned an invalid response.'));
      }
    };
    worker.onerror = () => finish(undefined, new Error('The carving check worker failed.'));
    try {
      worker.postMessage(request);
    } catch (error) {
      finish(undefined, error instanceof Error ? error : new Error('The carving check could not start.'));
    }
  });
}

/** Disposable worker: Stop terminates even a synchronous polygon-offset/CAM operation. */
export function checkCarvingInWorker(carving: BoardCarving, thickness: number, signal?: AbortSignal): Promise<Operation[]> {
  return runCamWorker({ carving, thickness }, data => data.operations ?? [], signal);
}

/** Disposable worker: runs polygon cleanup, problem-area detection, and bounded CAM off the main thread. */
export function prepareCarvingInWorker(input: PrepareCarvingGeometryInput, signal?: AbortSignal): Promise<PreparedCarvingArt> {
  return runCamWorker(
    { kind: 'prepare', input },
    data => {
      if (!data.result) throw new Error('The carving check worker returned no result.');
      return data.result;
    },
    signal
  );
}
