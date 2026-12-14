import {
  createCadDocument,
  createCadPart,
  initializeCadSolver,
  parseCadDocument,
  parseCamncProjectFile,
  type CadDocument,
  type CamncProjectFileV1,
  type EvaluatedCadPart,
} from '@wbcnc/cad';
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
import {
  inspectCadDocument,
  kMaxProjectStudios,
  type CadDrawing,
  type CadEditResult,
  type CadProjectEditResult,
  type CadProjectStudioEditResult,
  type CadReport,
  type CadReportIssue,
} from '@wbcnc/cad-script';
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
const kAllowedImports = new Set<string>(['design', 'project', ...kAllowedPatterns]);
const keepLines = (match: string) => '\n'.repeat(match.split('\n').length - 1);

export type SandboxProjectCheckResult = { kind: 'single'; result: CadEditResult } | { kind: 'project'; result: CadProjectEditResult };

export interface ProjectAwareCadSandbox extends CadSandbox {
  checkScript?(
    source: string,
    base: CadDocument | CamncProjectFileV1,
    options?: CadSandboxCheckOptions
  ): Promise<SandboxProjectCheckResult>;
}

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
        throw new Error(`Only design, project, ${kAllowedPatterns.join(', ')} may be imported in a design script.`);
      }
      return keepLines(_line);
    })
    .replace(/^\s*export\s*\{\s*(?:cupboard|panelChair|frameStool|stepStool)\s*\}\s*from\s*['"]@wbcnc\/cad-script['"];?\s*/m, keepLines)
    .replace(/^\s*export\s+default\s+/m, keepLines)
    .replace(/;\s*$/, '');

  // Reject any remaining import/export declarations outside the stripped @wbcnc/cad-script header.
  if (/(?:^|\n)\s*(?:import|export)\b/.test(expression)) {
    throw new Error(`Scripts may only import design, project, ${kAllowedPatterns.join(', ')} from @wbcnc/cad-script.`);
  }
  return `export default (design, project, ${kAllowedPatterns.join(', ')}) => (\n${expression}\n);\n`;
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

function failedProjectResult(project: CamncProjectFileV1, message: string): CadProjectEditResult {
  return {
    ok: false,
    project,
    studios: [],
    scriptError: message,
  };
}

function sanitizeRetainedWarnings(rawWarnings: unknown): CadReportIssue[] {
  if (!Array.isArray(rawWarnings)) return [];
  const out: CadReportIssue[] = [];
  for (const item of rawWarnings) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.code !== 'close-straight' || typeof rec.message !== 'string') continue;
    out.push({
      code: 'close-straight',
      message: rec.message,
      ...(typeof rec.part === 'string' && { part: rec.part }),
      ...(Array.isArray(rec.entities) && {
        entities: rec.entities.filter((entity): entity is string => typeof entity === 'string'),
      }),
    });
  }
  return out;
}

function sanitizeExpectationErrors(rawErrors: unknown): CadReportIssue[] {
  if (!Array.isArray(rawErrors)) return [];
  const out: CadReportIssue[] = [];
  for (const item of rawErrors) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.code !== 'expectation-failed' || typeof rec.message !== 'string') continue;
    out.push({
      code: 'expectation-failed',
      message: rec.message,
      ...(typeof rec.part === 'string' && { part: rec.part }),
    });
  }
  return out;
}

function blankStudioForWarningCheck(name: string, candidateDoc: CadDocument): CadDocument {
  const doc = createCadDocument(name);
  doc.id = candidateDoc.id;
  const starter = candidateDoc.parts.find(part => part.name === 'Part 1');
  const blankPart = createCadPart('Part 1');
  if (starter) {
    blankPart.id = starter.id;
    blankPart.sketch.id = starter.sketch.id;
  }
  doc.parts.push(blankPart);
  return doc;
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
export class DynamicWorkerSandbox implements ProjectAwareCadSandbox {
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
    const checked = await this.checkScript(source, base, options);
    if (checked.kind === 'single') return checked.result;
    if (!checked.result.ok) {
      return failedEditResult(base, checked.result.scriptError ?? 'The project script check failed.');
    }
    if (checked.result.studios.length === 1) {
      return checked.result.studios[0]!.result;
    }
    return failedEditResult(base, 'Multi-studio project(...) script returned multiple studios.');
  }

  async checkScript(
    source: string,
    base: CadDocument | CamncProjectFileV1,
    options: CadSandboxCheckOptions = {}
  ): Promise<SandboxProjectCheckResult> {
    throwIfAborted(options.signal);
    const baseProject = parseCamncProjectFile(structuredClone(base));
    const singleBase = baseProject.studios[0]!;
    let userScriptModule: string;
    try {
      userScriptModule = prepareUntrustedScriptModule(source);
    } catch (error) {
      return {
        kind: 'single',
        result: failedEditResult(singleBase, error instanceof Error ? error.message : 'Invalid script.'),
      };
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

    let raw: (CadEditResult | ({ kind: 'project' } & CadProjectEditResult)) & { kind?: string };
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
        return { kind: 'single', result: failedEditResult(singleBase, await response.text()) };
      }
      raw = (await response.json()) as typeof raw;
    } catch (error) {
      return {
        kind: 'single',
        result: failedEditResult(singleBase, error instanceof Error ? error.message : 'The dynamic sandbox script check failed.'),
      };
    }

    if (!raw || typeof raw !== 'object' || typeof raw.ok !== 'boolean') {
      return { kind: 'single', result: failedEditResult(singleBase, 'The sandbox returned an incomplete check result.') };
    }

    if (raw.kind === 'project') {
      const rawProject = raw as { kind: 'project' } & Partial<CadProjectEditResult>;
      const rawStudios = Array.isArray(rawProject.studios) ? rawProject.studios : [];
      if (typeof rawProject.scriptError === 'string' && rawProject.scriptError) {
        return { kind: 'project', result: failedProjectResult(baseProject, rawProject.scriptError) };
      }
      if (rawStudios.length === 0 || rawStudios.length > kMaxProjectStudios) {
        return {
          kind: 'project',
          result: failedProjectResult(
            baseProject,
            rawProject.ok
              ? `A project must contain between 1 and ${kMaxProjectStudios} Part Studios.`
              : 'The dynamic sandbox project check failed.'
          ),
        };
      }
      try {
        const candidateStudios: Array<{ id: string; name: string; doc: CadDocument; rawStudio: CadProjectStudioEditResult }> = [];
        for (let i = 0; i < rawStudios.length; i++) {
          const rawStudio = rawStudios[i];
          if (!rawStudio || typeof rawStudio !== 'object' || !rawStudio.result || typeof rawStudio.result !== 'object') {
            return {
              kind: 'project',
              result: failedProjectResult(baseProject, 'The sandbox returned an invalid Part Studio entry.'),
            };
          }
          const parsedDoc = parseCadDocument(rawStudio.result.document);
          candidateStudios.push({
            id: parsedDoc.id,
            name: typeof rawStudio.name === 'string' && rawStudio.name.trim() ? rawStudio.name.trim() : parsedDoc.name,
            doc: parsedDoc,
            rawStudio,
          });
        }

        const candidateProject = rawProject.project
          ? parseCamncProjectFile(rawProject.project)
          : parseCamncProjectFile({
              version: 1,
              kind: 'camnc-project',
              name: baseProject.name,
              studios: candidateStudios.map(item => item.doc),
              activeStudioId: candidateStudios[0]!.id,
            });
        if (candidateProject.studios.length === 0 || candidateProject.studios.length > kMaxProjectStudios) {
          return {
            kind: 'project',
            result: failedProjectResult(baseProject, `A project must contain between 1 and ${kMaxProjectStudios} Part Studios.`),
          };
        }

        await initializeCadSolver({ wasmModule: this.hostWasmModule });
        const studioResults: CadProjectStudioEditResult[] = [];
        const trustedDocs: CadDocument[] = [];
        const usedBaseStudioIds = new Set<string>();
        for (let i = 0; i < candidateProject.studios.length; i++) {
          const candidate = candidateProject.studios[i]!;
          const matchedRaw = candidateStudios.find(s => s.id === candidate.id)?.rawStudio ?? candidateStudios[i]?.rawStudio;
          const baseStudio =
            baseProject.studios.find(s => !usedBaseStudioIds.has(s.id) && s.id === candidate.id) ??
            baseProject.studios.find(
              s => !usedBaseStudioIds.has(s.id) && s.name.trim().toLowerCase() === candidate.name.trim().toLowerCase()
            );
          if (baseStudio) usedBaseStudioIds.add(baseStudio.id);
          const compareBase = baseStudio ?? blankStudioForWarningCheck(candidate.name, candidate);

          const trusted = await inspectCadDocument(candidate, new Map(), {
            toolpaths: options.toolpaths,
            bit: options.bit,
          });
          appendUniqueWarnings(trusted.report, [
            ...sanitizeRetainedWarnings(matchedRaw?.result?.report?.warnings),
            ...structuralWarnings(trusted.report, candidate, trusted.parts),
            ...fixedSizeWarnings(compareBase, candidate),
          ]);
          const expectationErrors = !rawProject.ok ? sanitizeExpectationErrors(matchedRaw?.result?.report?.errors) : [];
          for (const err of expectationErrors) {
            trusted.report.errors.push(err);
          }
          const rawFailed = !rawProject.ok || matchedRaw?.result?.ok === false || expectationErrors.length > 0;
          if (rawFailed) {
            trusted.report.ok = false;
            trusted.report.status = 'invalid';
          }
          const studioScriptError =
            typeof matchedRaw?.result?.scriptError === 'string' && matchedRaw.result.scriptError
              ? matchedRaw.result.scriptError
              : undefined;
          const studioResult: CadEditResult = {
            ...trusted,
            ok: trusted.report.ok && !rawFailed && !studioScriptError,
            ...(studioScriptError && { scriptError: studioScriptError }),
          };
          studioResults.push({ id: candidate.id, name: candidate.name, result: studioResult });
          trustedDocs.push(trusted.document);
        }
        return {
          kind: 'project',
          result: {
            ok: Boolean(rawProject.ok) && studioResults.every(s => s.result.ok),
            project: rawProject.ok
              ? {
                  ...candidateProject,
                  studios: trustedDocs,
                  activeStudioId: trustedDocs.some(d => d.id === candidateProject.activeStudioId)
                    ? candidateProject.activeStudioId
                    : trustedDocs[0]!.id,
                }
              : baseProject,
            studios: studioResults,
          },
        };
      } catch (error) {
        return {
          kind: 'project',
          result: failedProjectResult(baseProject, error instanceof Error ? error.message : 'Invalid project result.'),
        };
      }
    }

    const rawSingle = raw as CadEditResult;
    if (!rawSingle.report) {
      return { kind: 'single', result: failedEditResult(singleBase, 'The sandbox returned an incomplete check result.') };
    }
    if (!rawSingle.ok) {
      return { kind: 'single', result: { ...rawSingle, document: singleBase } };
    }

    try {
      // Untrusted JS could mutate prototypes or report data inside its isolate: reinspect outside it.
      const candidate = parseCadDocument(rawSingle.document);
      if (candidate.id !== singleBase.id) {
        return { kind: 'single', result: failedEditResult(singleBase, 'A script must edit the same design.') };
      }
      await initializeCadSolver({ wasmModule: this.hostWasmModule });
      const trusted = await inspectCadDocument(candidate, new Map(), {
        toolpaths: options.toolpaths,
        bit: options.bit,
      });
      const retained = sanitizeRetainedWarnings(rawSingle.report.warnings);
      appendUniqueWarnings(trusted.report, [
        ...retained,
        ...structuralWarnings(trusted.report, candidate, trusted.parts),
        ...fixedSizeWarnings(singleBase, candidate),
      ]);
      return { kind: 'single', result: { ...trusted, ok: trusted.report.ok } };
    } catch (error) {
      return {
        kind: 'single',
        result: failedEditResult(singleBase, error instanceof Error ? error.message : 'Invalid design result.'),
      };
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
