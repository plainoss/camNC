import { parseCadDocument, type CadDocument } from '@wbcnc/cad';
import { inspectCadDocument, type CadEditResult } from '@wbcnc/cad-script';
import { structuralWarnings } from './structuralWarnings';

const kRetainedWarningCodes = new Set([
  'close-straight',
  'fixed-thickness',
  'fixed-offset',
  'fixed-board-size',
  'fixed-clearance',
  'fixed-bit',
]);

const stopped = (document: CadDocument, message = 'The candidate check was stopped.'): CadEditResult => ({
  ok: false,
  document,
  parts: [],
  scriptError: message,
  report: { ok: false, status: 'invalid', errors: [], warnings: [], parts: [] },
});

const raceAbort = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) return Promise.reject(new DOMException('The candidate check was stopped.', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('The candidate check was stopped.', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
};

/** Full trusted acceptance inspects the checked source, never reruns potentially nondeterministic user JavaScript. */
export async function finalizeBrowserCandidate(
  checked: CadEditResult,
  signal: AbortSignal,
  options: { bit?: number } = {}
): Promise<CadEditResult> {
  if (signal.aborted) return stopped(checked.document);
  // Earlier script/expectation failures remain failures; adding toolpaths must not convert them into success.
  if (!checked.ok || checked.scriptError || !checked.report.ok || checked.report.errors.length) return { ...checked, ok: false };
  try {
    const candidate = parseCadDocument(structuredClone(checked.document));
    const trusted = await raceAbort(inspectCadDocument(candidate, new Map(), { toolpaths: true, bit: options.bit, signal }), signal);
    if (signal.aborted) return stopped(candidate);
    const retained = checked.report.warnings.filter(warning => kRetainedWarningCodes.has(warning.code));
    const structural = structuralWarnings(trusted.report, candidate, trusted.parts);
    const known = new Set(trusted.report.warnings.map(warning => JSON.stringify(warning)));
    for (const warning of [...retained, ...structural]) {
      const key = JSON.stringify(warning);
      if (!known.has(key)) {
        known.add(key);
        trusted.report.warnings.push(warning);
      }
    }
    return { ...trusted, ok: trusted.report.ok };
  } catch (error) {
    if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return stopped(checked.document);
    return stopped(checked.document, error instanceof Error ? error.message : 'The full candidate check failed.');
  }
}
