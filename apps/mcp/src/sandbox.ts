import { initializeCadSolver, parseCadDocument, type CadDocument, type EvaluatedCadPart } from '@wbcnc/cad';
import planegcsWasmModule from './generated/planegcs.wasm';
import {
  finalizeBrowserCandidate,
  fixedSizeWarnings,
  renderAssistantViews,
  structuralWarnings,
  type CadSandbox,
  type CadSandboxCheckOptions,
  type CadSandboxFinalizeOptions,
  type CadSandboxRenderViewsOptions,
} from '@wbcnc/cad-assistant-core';
import { inspectCadDocument, type CadDrawing, type CadEditResult, type CadReport, type CadReportIssue } from '@wbcnc/cad-script';
import type { Env, WorkerLoader } from './env';
import planegcsWasmBytes from './generated/planegcs.bin';
import sandboxWorkerCode from './generated/sandbox-worker.txt';
import { rasterizeSvgToPngBase64 } from './rasterize';

export const SANDBOX_CHECK_TIMEOUT_MS = 8_000;

export interface SandboxDrawing extends CadDrawing {
  pngBase64?: string;
}

export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SandboxUnavailableError';
  }
}

const kAllowedPatterns = ['cupboard', 'panelChair', 'frameStool', 'stepStool'] as const;
const kAllowedImports = new Set<string>(['design', ...kAllowedPatterns]);
const keepLines = (match: string) => '\n'.repeat(match.split('\n').length - 1);

/**
 * Validates and wraps an untrusted design script into an isolated ES module for `env.LOADER`
 * without `eval` or `new Function`.
 */
export function prepareUntrustedScriptModule(source: string): string {
  if (typeof source !== 'string' || source.length > 256_000) {
    throw new Error('A script must be JavaScript text of at most 256 KB.');
  }
  const expression = source
    .replace(/^\s*import\s*\{([^}]+)\}\s*from\s*['"]@wbcnc\/cad-script['"];?\s*/, (_line, names: string) => {
      if (names.split(',').some(name => !kAllowedImports.has(name.trim()))) {
        throw new Error(`Only design, ${kAllowedPatterns.join(', ')} may be imported in a design script.`);
      }
      return keepLines(_line);
    })
    .replace(/^\s*export\s*\{\s*(?:cupboard|panelChair|frameStool|stepStool)\s*\}\s*from\s*['"]@wbcnc\/cad-script['"];?\s*/m, keepLines)
    .replace(/^\s*export\s+default\s+/m, keepLines)
    .replace(/;\s*$/, '');

  // Reject any remaining import/export declarations outside the stripped @wbcnc/cad-script header.
  if (/(?:^|\n)\s*(?:import|export)\b/.test(expression)) {
    throw new Error(`Scripts may only import design, ${kAllowedPatterns.join(', ')} from @wbcnc/cad-script.`);
  }
  return `export default (design, ${kAllowedPatterns.join(', ')}) => (\n${expression}\n);\n`;
}

const kFixedWarningCodes = new Set(['fixed-thickness', 'fixed-offset', 'fixed-board-size', 'fixed-clearance', 'fixed-bit']);

export function appendUniqueWarnings(report: CadReport, warnings: readonly CadReportIssue[]): void {
  const known = new Set(report.warnings.map(warning => JSON.stringify(warning)));
  for (const warning of warnings) {
    const key = JSON.stringify(warning);
    if (!known.has(key)) {
      known.add(key);
      report.warnings.push(warning);
    }
  }
}

function failedEditResult(document: CadDocument, message: string): CadEditResult {
  return {
    ok: false,
    document,
    parts: [],
    scriptError: message,
    report: { ok: false, status: 'invalid', errors: [], warnings: [], parts: [] },
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('The sandbox operation was aborted.');
}

async function fetchWithTimeout(stub: Fetcher, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error(`The script check exceeded ${timeoutMs / 1000} seconds.`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([stub.fetch('https://sandbox/check', { ...init, signal: controller.signal }), timeoutPromise]);
  } catch (error) {
    if (timedOut) throw new Error(`The script check exceeded ${timeoutMs / 1000} seconds.`);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export interface DynamicWorkerSandboxConfig {
  loader: WorkerLoader;
  planegcsWasm?: ArrayBuffer;
  workerCode?: string;
  hostWasmModule?: WebAssembly.Module;
  timeoutMs?: number;
  rasterize?: (svg: string) => Promise<string>;
}

/**
 * Sole `CadSandbox` implementation: executes untrusted user scripts inside an ephemeral
 * Cloudflare Dynamic Worker isolate (`env.LOADER` with `globalOutbound: null` and `planegcs.wasm`
 * passed via `{ wasm: ArrayBuffer }`, 8s timeout), then runs trusted `parseCadDocument` and
 * `inspectCadDocument` reinspection outside the isolate.
 */
export class DynamicWorkerSandbox implements CadSandbox {
  private readonly planegcsWasm: ArrayBuffer;
  private readonly workerCode: string;
  private readonly hostWasmModule: WebAssembly.Module;
  private readonly timeoutMs: number;
  private readonly rasterize: (svg: string) => Promise<string>;

  constructor(private readonly config: DynamicWorkerSandboxConfig) {
    this.planegcsWasm = config.planegcsWasm ?? planegcsWasmBytes;
    this.workerCode = config.workerCode ?? sandboxWorkerCode;
    this.hostWasmModule = config.hostWasmModule ?? planegcsWasmModule;
    this.timeoutMs = config.timeoutMs ?? SANDBOX_CHECK_TIMEOUT_MS;
    this.rasterize = config.rasterize ?? (svg => rasterizeSvgToPngBase64(svg, 800));
  }

  async check(source: string, base: CadDocument, options: CadSandboxCheckOptions = {}): Promise<CadEditResult> {
    throwIfAborted(options.signal);
    let userScriptModule: string;
    try {
      userScriptModule = prepareUntrustedScriptModule(source);
    } catch (error) {
      return failedEditResult(base, error instanceof Error ? error.message : 'Invalid script.');
    }

    const worker = this.config.loader.get(`cad-check-${crypto.randomUUID()}`, async () => ({
      compatibilityDate: '2026-03-01',
      mainModule: 'worker.js',
      globalOutbound: null,
      modules: {
        'worker.js': this.workerCode,
        'user-script.js': userScriptModule,
        'planegcs.wasm': { wasm: this.planegcsWasm },
      },
    }));
    const stub = worker.getEntrypoint();

    let raw: CadEditResult;
    try {
      const response = await fetchWithTimeout(
        stub,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ base, source, toolpaths: false }),
        },
        this.timeoutMs,
        options.signal
      );
      if (!response.ok) {
        return failedEditResult(base, await response.text());
      }
      raw = (await response.json()) as CadEditResult;
    } catch (error) {
      return failedEditResult(base, error instanceof Error ? error.message : 'The dynamic sandbox script check failed.');
    }

    if (!raw || typeof raw !== 'object' || !raw.report || typeof raw.ok !== 'boolean') {
      return failedEditResult(base, 'The sandbox returned an incomplete check result.');
    }
    if (!raw.ok) {
      return { ...raw, document: base };
    }

    try {
      // Untrusted JS could mutate prototypes or report data inside its isolate: reinspect outside it.
      const candidate = parseCadDocument(raw.document);
      if (candidate.id !== base.id) {
        return failedEditResult(base, 'A script must edit the same design.');
      }
      await initializeCadSolver({ wasmModule: this.hostWasmModule });
      const trusted = await inspectCadDocument(candidate, new Map(), {
        toolpaths: options.toolpaths,
        bit: options.bit,
      });
      const retained = (raw.report.warnings ?? []).filter(warning => warning.code === 'close-straight');
      appendUniqueWarnings(trusted.report, [
        ...retained,
        ...structuralWarnings(trusted.report, candidate, trusted.parts),
        ...fixedSizeWarnings(base, candidate),
      ]);
      return { ...trusted, ok: trusted.report.ok };
    } catch (error) {
      return failedEditResult(base, error instanceof Error ? error.message : 'Invalid design result.');
    }
  }

  async finalize(checked: CadEditResult, options: CadSandboxFinalizeOptions & { base?: CadDocument } = {}): Promise<CadEditResult> {
    throwIfAborted(options.signal);
    await initializeCadSolver({ wasmModule: this.hostWasmModule });
    const signal = options.signal ?? new AbortController().signal;
    const finalized = await finalizeBrowserCandidate(checked, signal, { ...(options.bit !== undefined && { bit: options.bit }) });
    if (!finalized.ok || finalized.scriptError) return finalized;
    const retainedFixed = options.base
      ? fixedSizeWarnings(options.base, finalized.document)
      : (checked.report.warnings ?? []).filter(warning => kFixedWarningCodes.has(warning.code));
    appendUniqueWarnings(finalized.report, [
      ...structuralWarnings(finalized.report, finalized.document, finalized.parts),
      ...retainedFixed,
    ]);
    return finalized;
  }

  async renderViews(
    document: CadDocument,
    parts: readonly EvaluatedCadPart[],
    options: CadSandboxRenderViewsOptions = {}
  ): Promise<SandboxDrawing[]> {
    throwIfAborted(options.signal);
    const drawings = renderAssistantViews(document, parts, options.views ?? true);
    const results: SandboxDrawing[] = [];
    for (const drawing of drawings) {
      throwIfAborted(options.signal);
      results.push({
        ...drawing,
        pngBase64: await this.rasterize(drawing.svg),
      });
    }
    return results;
  }
}

export interface CadSandboxFactoryOptions {
  loader?: WorkerLoader;
  planegcsWasm?: ArrayBuffer;
  workerCode?: string;
  hostWasmModule?: WebAssembly.Module;
  timeoutMs?: number;
  rasterize?: (svg: string) => Promise<string>;
}

export function createCadSandbox(env: Env, _userId: string, options: CadSandboxFactoryOptions = {}): CadSandbox {
  const loader = options.loader ?? env.LOADER;
  if (!loader) {
    throw new SandboxUnavailableError('Dynamic Worker Loader binding (env.LOADER) is required.');
  }
  return new DynamicWorkerSandbox({
    loader,
    planegcsWasm: options.planegcsWasm,
    workerCode: options.workerCode,
    hostWasmModule: options.hostWasmModule,
    timeoutMs: options.timeoutMs,
    rasterize: options.rasterize,
  });
}
