import { init_planegcs_module, type GcsWrapper, type ModuleStatic } from '@salusoft89/planegcs';
import bundledWasmUrl from './wasmAsset';

export interface CadSolverInitOptions {
  wasmUrl?: string;
  wasmModule?: WebAssembly.Module;
}

export const cadSolverRuntime: { promise?: Promise<ModuleStatic>; module?: ModuleStatic } = {};
export const poisonedModules = new WeakSet<ModuleStatic>();
let lastInitOptions: CadSolverInitOptions | undefined;

function instantiateWasmModule(wasmModule: WebAssembly.Module): Promise<ModuleStatic> {
  // Emscripten's planegcs.js supports Module.instantiateWasm(imports, cb) at runtime even though its .d.ts only types locateFile.
  // Race against a rejection hook because planegcs.js omits a reject callback on its internal instantiateWasm promise.
  let rejectInstantiation!: (reason?: unknown) => void;
  const instantiationFailed = new Promise<never>((_resolve, reject) => {
    rejectInstantiation = reject;
  });
  const config = {
    instantiateWasm: (imports: WebAssembly.Imports, receiveInstance: (instance: WebAssembly.Instance) => void) => {
      WebAssembly.instantiate(wasmModule, imports).then(
        instance => receiveInstance(instance),
        error => rejectInstantiation(error)
      );
      return {};
    },
  } as unknown as Parameters<typeof init_planegcs_module>[0];
  return Promise.race([init_planegcs_module(config), instantiationFailed]);
}

/** Optional explicit asset URL or precompiled WebAssembly.Module for hosts without Vite/fetch/fs. WASM is bundled and runs locally. */
export async function initializeCadSolver(options?: string | CadSolverInitOptions): Promise<void> {
  if (options !== undefined) {
    lastInitOptions = typeof options === 'string' ? { wasmUrl: options } : options;
  }
  if (!cadSolverRuntime.promise) {
    const resolved = typeof options === 'string' ? { wasmUrl: options } : (options ?? lastInitOptions ?? {});
    const opening = (async () => {
      const isNode = typeof process !== 'undefined' && !!process.versions?.node;
      const url = resolved.wasmUrl ?? (isNode ? undefined : bundledWasmUrl);
      const module = resolved.wasmModule
        ? await instantiateWasmModule(resolved.wasmModule)
        : await init_planegcs_module(url ? { locateFile: () => url } : undefined);
      // An aborted Emscripten heap must never be reused, including by synchronous script queries.
      (module as ModuleStatic & { onAbort?: (reason: unknown) => void }).onAbort = () => {
        poisonedModules.add(module);
        if (cadSolverRuntime.promise === opening) {
          cadSolverRuntime.promise = undefined;
          cadSolverRuntime.module = undefined;
        }
      };
      cadSolverRuntime.module = module;
      return module;
    })();
    cadSolverRuntime.promise = opening;
    opening.catch(() => {
      if (cadSolverRuntime.promise === opening) {
        cadSolverRuntime.promise = undefined;
        cadSolverRuntime.module = undefined;
      }
    });
  }
  await cadSolverRuntime.promise;
}

export function destroyCadSolverWrapper(wrapper: GcsWrapper): void {
  // After a native trap/abort, release the whole module instead of calling back into its heap.
  if (wrapper.module && poisonedModules.has(wrapper.module)) return;
  // The upstream wrapper keeps BSpline geometries alive for constraint reuse; release
  // our cache explicitly after their copied native constraints have been cleared.
  wrapper.gcs.clear_data();
  for (const curve of wrapper.bspline_gcs_cache.values()) curve.delete();
  wrapper.bspline_gcs_cache.clear();
  wrapper.destroy_gcs_module();
}
