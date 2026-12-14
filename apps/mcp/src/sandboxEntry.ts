import { initializeCadSolver, parseCamncProjectFile } from '@wbcnc/cad';
import {
  cupboard,
  editCad,
  editCadProject,
  frameStool,
  isCadProjectScript,
  panelChair,
  project,
  stepStool,
  type CadScript,
} from '@wbcnc/cad-script';
// Resolved by Cloudflare Dynamic Worker Loader from modules['planegcs.wasm'] = { wasm: ArrayBuffer }.
import planegcsWasm from './planegcs.wasm';
// Resolved by Cloudflare Dynamic Worker Loader from modules['user-script.js'].
// @ts-expect-error External dynamic-worker module
import userScriptFactory from './user-script.js';

const kPatterns = { cupboard, panelChair, frameStool, stepStool };

function located(error: unknown, source: string): string {
  const stack = error instanceof Error ? (error.stack ?? '') : '';
  const match = stack.match(/user-script\.js:(\d+):(\d+)/);
  if (!match) return '';
  // prepareUntrustedScriptModule adds one header line before the script body.
  const line = Number(match[1]) - 1;
  const text = source.split('\n')[line - 1]?.trim();
  return text ? ` (script line ${line}: ${text.length > 160 ? `${text.slice(0, 160)}…` : text})` : ` (script line ${line})`;
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405 });
    }
    let source = '';
    try {
      const body = (await request.json()) as { base: unknown; source?: string; toolpaths?: boolean };
      source = typeof body.source === 'string' ? body.source : '';
      const baseProject = parseCamncProjectFile(body.base);
      const start = baseProject.studios[0]!;
      await initializeCadSolver({ wasmModule: planegcsWasm as WebAssembly.Module });

      // Defense in depth alongside globalOutbound: null inside Dynamic Worker Loader.
      for (const name of [
        'fetch',
        'XMLHttpRequest',
        'WebSocket',
        'EventSource',
        'Worker',
        'SharedWorker',
        'indexedDB',
        'caches',
        'localStorage',
        'sessionStorage',
      ]) {
        try {
          Object.defineProperty(globalThis, name, {
            configurable: false,
            get() {
              throw new Error(`Scripts cannot access ${name}.`);
            },
          });
        } catch {
          // Some host globals may already be non-configurable; globalOutbound: null still blocks network.
        }
      }

      const factory = userScriptFactory as (
        design: (fn: CadScript) => CadScript,
        projectFn: typeof project,
        cupboardFn: typeof cupboard,
        panelChairFn: typeof panelChair,
        frameStoolFn: typeof frameStool,
        stepStoolFn: typeof stepStool
      ) => unknown;
      const script = factory(fn => fn, project, kPatterns.cupboard, kPatterns.panelChair, kPatterns.frameStool, kPatterns.stepStool);

      if (isCadProjectScript(script)) {
        let thrown: unknown;
        const wrappedDescriptor = {
          ...script,
          run: (p: Parameters<typeof script.run>[0]) => {
            try {
              return script.run(p);
            } catch (error) {
              thrown = error;
              throw error;
            }
          },
        };
        const projectResult = await editCadProject(baseProject, wrappedDescriptor, {
          toolpaths: body.toolpaths !== false,
        });
        if (projectResult.scriptError && thrown) {
          projectResult.scriptError += located(thrown, source);
        }
        return Response.json({ kind: 'project', ...projectResult });
      }

      if (typeof script !== 'function') {
        return Response.json({
          ok: false,
          document: start,
          parts: [],
          scriptError: 'Export default design(d => { ... }) or project(name, p => { ... }).',
          report: { ok: false, status: 'invalid', errors: [], warnings: [], parts: [] },
        });
      }

      let thrown: unknown;
      const result = await editCad(
        start,
        d => {
          try {
            const returned = (script as CadScript)(d) as unknown;
            if (returned && typeof returned === 'object' && 'then' in returned) {
              throw new Error('Design scripts must finish synchronously.');
            }
          } catch (error) {
            thrown = error;
            throw error;
          }
        },
        { toolpaths: body.toolpaths !== false }
      );
      if (result.scriptError && thrown) {
        result.scriptError += located(thrown, source);
      }
      return Response.json(result);
    } catch (error) {
      const name = error instanceof Error && error.name !== 'Error' && !error.message.startsWith(error.name) ? `${error.name}: ` : '';
      return Response.json({
        ok: false,
        parts: [],
        scriptError:
          error instanceof Error ? `${name}${error.message}${located(error, source)}` : 'The dynamic sandbox script check failed.',
        report: { ok: false, status: 'invalid', errors: [], warnings: [], parts: [] },
      });
    }
  },
};
