import type { CadDocument, EvaluatedCadPart } from '@wbcnc/cad';
import { renderCadViews, type CadDrawing, type CadViewName } from '@wbcnc/cad-script';

export type AssistantViewName = CadViewName | 'iso';

const allViews: readonly CadViewName[] = Object.freeze(['top', 'front', 'right']);
const noViews: readonly CadViewName[] = Object.freeze([]);
const validViews = new Set<string>(['iso', 'top', 'front', 'right']);

/** Explicit views bound both rendering work and image tokens; booleans retain legacy meaning. */
export function normalizeAssistantViews(input: unknown): readonly CadViewName[] {
  if (input === undefined || input === false) return noViews;
  if (input === true) return allViews;
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype || input.length > 4)
    throw new Error('views must be a boolean or an array of up to four distinct names: iso, top, front, right.');
  // Read only plain JSON data: getters/custom iterators must not run during tool validation.
  if (Reflect.ownKeys(input).length !== input.length + 1) throw new Error('views must be a dense JSON array without extra fields.');
  const selected: AssistantViewName[] = [];
  for (let index = 0; index < input.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('views must contain only JSON data fields.');
    const name = descriptor.value;
    if (typeof name !== 'string' || !validViews.has(name)) throw new Error('Unknown view name. Available: iso, top, front, right.');
    if (selected.includes(name as AssistantViewName)) throw new Error(`Duplicate view name: ${name}.`);
    selected.push(name as AssistantViewName);
  }
  return Object.freeze(selected) as readonly CadViewName[];
}

/** Only requested views are projected; callers rasterize/send exactly these returned drawings. */
export function renderAssistantViews(document: CadDocument, parts: readonly EvaluatedCadPart[], input: unknown): CadDrawing[] {
  return renderCadViews(document, parts, normalizeAssistantViews(input));
}
