import type { SearchCommand } from './CommandSearch';
import type { PartPatternKind } from './partPatternKind';
import { kStudioCommands, type StudioCommand } from './studioCommands';

/** The reference's other plane commands, listed under Plane as not available yet. */
const kOtherPlanes = [
  'Plane Normal To Edge',
  'Plane Containing Edges',
  'Offset Planes',
  'Intermediate Planes',
  'Surface Tangent Plane',
] as const;

export type StudioSearchId = StudioCommand | 'linearPartPattern' | 'circularPartPattern' | `plane:${(typeof kOtherPlanes)[number]}`;
interface Selection {
  command: StudioCommand;
  initialPatternKind?: PartPatternKind;
}

export function resolveStudioSearchCommand(id: SearchCommand['id']): Selection | undefined {
  if (id === 'linearPartPattern') return { command: 'pattern', initialPatternKind: 'linear' };
  if (id === 'circularPartPattern') return { command: 'pattern', initialPatternKind: 'circular' };
  const command = kStudioCommands.find(command => command.id === id);
  return command && { command: command.id };
}

export function studioSearchCommands(disabled: Partial<Record<StudioCommand, string>>): SearchCommand[] {
  return kStudioCommands.flatMap<SearchCommand>(({ id, label, hint, glyph }) => {
    // Search lists Linear pattern under Pattern, where both open the same dialog.
    if (id === 'linearPattern') return [];
    // A command that needs something first is still found, greyed with why, as its toolbar button is.
    const unavailable = disabled[id];
    const reason = unavailable ? { unavailable } : {};
    if (id === 'pattern')
      return [
        { id: 'linearPartPattern', label: 'Linear pattern', description: 'Copies of the selected part in a row', glyph, ...reason },
        {
          id: 'circularPartPattern',
          label: 'Circular pattern',
          description: 'Copies of the selected part around an axis',
          glyph,
          ...reason,
        },
      ];
    if (id === 'plane')
      return [
        { id, label, description: hint, glyph, ...reason },
        ...kOtherPlanes.map(name => ({ id: `plane:${name}` as const, label: name, glyph, unavailable: 'Not available yet' })),
      ];
    return [{ id, label, description: hint, glyph, ...reason }];
  });
}
