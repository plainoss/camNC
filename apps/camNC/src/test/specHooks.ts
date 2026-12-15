/**
 * Spec-runner bridge exposed on `window.__camncSpecHooks` in dev mode and `VITE_SPEC_HOOKS=1` preview builds.
 * Normal production builds tree-shake this module completely out via the static guard in `src/main.tsx`.
 */

import { activeStudioOf, createDesignJob, getJob, saveJob, type CamJobV1 } from '@/cam/jobDb';
import { getCncApi } from '@/lib/fluidnc/machine';
import type { createRouter } from '@/router';
import type { CadLengthUnit } from '@wbcnc/cad';

export interface CamncSpecHooks {
  /** Read-only lookup of a saved job (used by sketch/studio adapters to verify persisted design and board state). */
  getJob: (id: string) => Promise<CamJobV1 | null>;
  /** Read-only lookup of the React Three Fiber root for a 3D canvas (used to project viewport picks and read camera direction). */
  getR3fRoot: (canvas: HTMLCanvasElement) => Promise<{ store: { getState: () => { camera: unknown } } } | undefined>;
  /** Read-only access to the app's FluidNC client for machine-step failure diagnostics. */
  getCncApi: typeof getCncApi;
  /** Create a blank native design in the requested unit and open it in the Part Studio without cycling through Design settings. */
  createDesign: (lengthUnit?: CadLengthUnit) => Promise<string>;
}

declare global {
  interface Window {
    __camncSpecHooks?: CamncSpecHooks;
  }
}

export function installSpecHooks(router: ReturnType<typeof createRouter>) {
  if (typeof window === 'undefined') return;
  window.__camncSpecHooks = {
    getJob,
    async getR3fRoot(canvas) {
      const { _roots } = await import('@react-three/fiber');
      return _roots.get(canvas);
    },
    getCncApi,
    async createDesign(lengthUnit = 'mm') {
      const job = await createDesignJob();
      const active = job.design && activeStudioOf(job.design);
      if (job.design && active && active.draft.lengthUnit !== lengthUnit) {
        await saveJob({
          ...job,
          design: {
            ...job.design,
            studios: job.design.studios.map(studio =>
              studio.id === active.id ? { ...studio, draft: { ...studio.draft, lengthUnit } } : studio
            ),
          },
        });
      }
      await router.navigate({ to: '/cam/$jobId/design', params: { jobId: job.id } });
      return job.id;
    },
  };
}
