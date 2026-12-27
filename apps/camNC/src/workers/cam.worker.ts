import { loadSolidKernel, loadStep, loadStl, planBoard, type CamSettings, type OnProgress, type StepBody } from '@wbcnc/cam';
import * as Comlink from 'comlink';
// Lazy: this worker only starts when a model is opened, and occt/manifold only load wasm when needed.
import occtWasmUrl from 'occt-import-js/dist/occt-import-js.wasm?url';
import manifoldWasm from 'manifold-3d/manifold.wasm?url';
import type { BoardRequest, ModelImport, PlanResult } from '../cam/camTypes';
import { solveCadDocument, type CadDocument, type CadSolveResult } from '@wbcnc/cad';
import { nativeCadProjectModel } from '../cam/nativeCadModel';
import { modelOfBodies, partSource, type ModelEntry } from '../cam/importedModel';

export const MAX_MODELS = 16;

/** Parts of the models imported in this worker, by model key, so generating G-code needs no re-import. */
const models = new Map<string, Map<string, ModelEntry>>();

function cacheModel(key: string, entries: Map<string, ModelEntry>) {
  if (models.has(key)) {
    models.delete(key);
  } else if (models.size >= MAX_MODELS) {
    const oldest = models.keys().next().value;
    if (oldest !== undefined) models.delete(oldest);
  }
  models.set(key, entries);
}

async function readBodies(bytes: Uint8Array, fileName: string): Promise<{ bodies: StepBody[]; readMs: number }> {
  if (/\.stl$/i.test(fileName)) {
    const t0 = performance.now();
    const bodies = loadStl(bytes, fileName.replace(/\.stl$/i, ''));
    return { bodies, readMs: performance.now() - t0 };
  }
  return loadStep(bytes, { locateFile: () => occtWasmUrl });
}

const api = {
  /** Native design -> exact solved profiles across 1..N Part Studios, without STEP serialization or mesh extraction. */
  async importDesign(
    documents: CadDocument | readonly CadDocument[],
    key: string,
    preSolved?: CadSolveResult | readonly (CadSolveResult | undefined)[]
  ): Promise<ModelImport> {
    await loadSolidKernel(manifoldWasm);
    const docs = Array.isArray(documents) ? documents : [documents];
    const solvedList = preSolved === undefined ? undefined : Array.isArray(preSolved) ? preSolved : [preSolved];
    // cam.worker.ts owns the @wbcnc/cad solve binding so vi.mock('@wbcnc/cad') intercepts reliably in browser shard runs.
    const { model, entries } = await nativeCadProjectModel(docs, solvedList, solveCadDocument);
    cacheModel(key, entries);
    return Comlink.transfer(
      model,
      model.meshes.flatMap(m => [m.positions.buffer as ArrayBuffer, m.indices.buffer as ArrayBuffer])
    );
  },
  /** STEP or STL → flat parts, identical ones grouped, with feature summaries and display meshes. */
  async importModel(bytes: Uint8Array, fileName: string, key = fileName): Promise<ModelImport> {
    const { bodies, readMs } = await readBodies(bytes, fileName);
    const { model, entries } = modelOfBodies(bodies, readMs);
    cacheModel(key, entries);
    return Comlink.transfer(
      model,
      model.meshes.flatMap(m => [m.positions.buffer as ArrayBuffer, m.indices.buffer as ArrayBuffer])
    );
  },

  /** One program for a whole board: its parts at their nested positions, operations grouped by bit. */
  async generateBoard(
    key: string,
    board: BoardRequest,
    settings: Partial<CamSettings>,
    options: { perPart?: boolean } = {},
    onProgress?: OnProgress
  ): Promise<PlanResult> {
    try {
      const entry = models.get(key);
      if (entry) cacheModel(key, entry);
      return planBoard(board, settings, partSource(entry), { ...options, onProgress: onProgress && throttled(onProgress) });
    } finally {
      // The page's end of the callback stays open until it's let go.
      (onProgress as Comlink.Remote<OnProgress> | undefined)?.[Comlink.releaseProxy]();
    }
  },
};

/** Progress to the page at most every 100 ms: each report is a message, and a plan can make thousands. 0 always goes. */
function throttled(onProgress: OnProgress): OnProgress {
  let last = -Infinity;
  return fraction => {
    const now = performance.now();
    if (fraction > 0 && now - last < 100) return;
    last = now;
    void onProgress(fraction);
  };
}

export type CamWorkerAPI = typeof api;
Comlink.expose(api);
