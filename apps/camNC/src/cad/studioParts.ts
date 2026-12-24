import { activeDesign, consumedTools, isCadPart, rolledBackTo, unionOf, type CadDocument, type CadPart } from '@wbcnc/cad';
import { isBlank } from './editorHelpers';
import type { StudioDialog } from './studioDialog';
import { unpickedExtrudePreview } from './unpickedExtrude';

/** Physical parts in the studio: suppressed copies and consumed tools retain source settings but have no visible row. */
export function builtStudioParts(document: CadDocument): CadPart[] {
  const active = activeDesign(document),
    consumed = consumedTools(active);
  // An Extrude Add body is listed under its host part, rather than as another part.
  return active.parts.filter(part => isCadPart(part) && !consumed.has(part.id));
}

/**
 * The parts the studio's Parts list shows: a new design's untouched placeholder Part 1 is not one yet, nor is the part
 * of an open Extrude with no region picked, nor one made only after the step the design is rolled back to.
 */
export function listedStudioParts(document: CadDocument, dialog?: StudioDialog | null, rolledTo?: string | null): CadPart[] {
  if (isBlankDesign(document)) return [];
  if (rolledTo) document = rolledBackTo(document, rolledTo);
  const built = builtStudioParts(unpickedExtrudePreview(document, dialog?.kind === 'extrude' ? dialog.partId : null));
  // A Boolean › Union's or Intersect's part is as thick as the part it makes, once it can make it.
  const joined = new Map<string, number>();
  const active = activeDesign(document);
  for (const step of active.partCuts ?? []) {
    const made = step.operation === 'union' || step.operation === 'intersect' ? unionOf(active, step) : null;
    if (made && 'part' in made) joined.set(made.part.partId, made.part.thickness);
  }
  return joined.size ? built.map(part => (joined.has(part.id) ? { ...part, thickness: joined.get(part.id)! } : part)) : built;
}

/** A new design, untouched: its only part is the placeholder sketch with nothing drawn yet. */
export const isBlankDesign = (document: CadDocument) => document.parts.length === 1 && isBlank(document.parts[0]!);

import type { StudioCommand } from './StudioToolbar';

export function disabledStudioCommands(part: CadPart | undefined, partHasOutline: boolean, partCount: number) {
  const studioDisabled: Partial<Record<StudioCommand, string>> = {
    // A sketch not yet extruded can be extruded; patterns and transforms need a part.
    ...(part?.extrude === false
      ? { pattern: 'Extrude the sketch first', transform: 'Extrude the sketch first' }
      : part && !isCadPart(part)
        ? { pattern: 'Select a part first', transform: 'Select a part first' }
        : !partHasOutline && {
            extrude: 'Select a part first',
            revolve: 'Select a sketch first',
            pattern: 'Select a part first',
            transform: 'Select a part first',
          }),
    ...(partCount < 2 && { boolean: 'A Boolean needs two parts' }),
    ...(partCount < 1 && {
      linearPattern: 'A pattern needs a part',
      joint: 'A joint needs a part',
      hole: 'A hole needs a part',
      fillet: 'A fillet needs a part',
      chamfer: 'A chamfer needs a part',
      draft: 'A draft needs a part',
      split: 'A split needs a part',
    }),
  };
  // A mirror image is of a part, as a pattern is.
  if (studioDisabled.pattern) studioDisabled.mirror = studioDisabled.pattern;
  return studioDisabled;
}

/**
 * The design the Parts list shows while a dialog is open: a Transform's, a Pattern's or a Split's preview, with its moved
 * parts, copies or pieces; an Extrude's shown design; otherwise the saved one.
 */
export const studioListSource = (kind: string | undefined, preview: CadDocument, shown: CadDocument, saved: CadDocument) =>
  kind === 'transform' || kind === 'pattern' || kind === 'split' ? preview : kind === 'extrude' ? shown : saved;
