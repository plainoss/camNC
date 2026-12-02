import { cadDirectionVector } from './directions';
import { CAD_IDENTITY_PLACEMENT, rotateVector, type Vec3 } from './placement';
import type { CadDiagnostic, CadDocument, CadPart } from './types';

const tidy = (value: number) => Math.round(value * 1e9) / 1e9 || 0;

/**
 * Each part extruded along a picked direction gets its `slant`: that direction in the part's own frame, as long as the
 * part's thickness. One whose direction lies in its sketch's plane, or is gone, is extruded square and says why.
 */
export function resolveExtrudeSlants(document: CadDocument): { document: CadDocument; diagnostics: CadDiagnostic[] } {
  if (!document.parts.some(part => part.direction || part.slant)) return { document, diagnostics: [] };
  const diagnostics: CadDiagnostic[] = [];
  const square = (part: CadPart) => {
    if (!part.slant) return part;
    const { slant: _slant, ...rest } = part;
    return rest;
  };
  const parts = document.parts.map(part => {
    if (!part.direction) return square(part);
    const problem = (message: string) => {
      diagnostics.push({ code: 'extrude-direction', severity: 'error', partId: part.id, message: `${part.name}: ${message}` });
      return square(part);
    };
    const world = cadDirectionVector(document, part.direction);
    if (!world) return problem('What it was extruded along is gone.');
    const [x, y, z, w] = (part.placement ?? CAD_IDENTITY_PLACEMENT).rotation;
    const local = rotateVector([-x, -y, -z, w], world);
    if (local[2] < 1e-6)
      return problem(
        Math.abs(local[2]) < 1e-6
          ? 'Extrude direction can’t be parallel to the profile it extrudes.'
          : 'Extrude direction points back through its sketch: flip it.'
      );
    const slant = local.map(value => tidy(value * part.thickness)) as Vec3;
    return part.slant && part.slant.every((value, axis) => value === slant[axis]) ? part : { ...part, slant };
  });
  return {
    document: parts.every((part, i) => part === document.parts[i]) ? document : { ...document, parts },
    diagnostics,
  };
}
