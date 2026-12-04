import { cadSideFaceAt } from './drafts';
import { resolveDrawnPlacements } from './drawnOn';
import { evaluateCadPart } from './geometry';
import { CAD_IDENTITY_PLACEMENT, rotateVector, type Vec3 } from './placement';
import type { CadDocument } from './types';

/**
 * The side face of a part a click in the view landed on, by the sketch line it runs along: the one looking the way the
 * clicked face does (`normal`, in the studio). Null for its top, its underside, or a face no sketch line makes.
 */
export function cadSideFacePick(document: CadDocument, partId: string, normal: Vec3): string | null {
  const part = resolveDrawnPlacements(document).document.parts.find(candidate => candidate.id === partId);
  if (!part) return null;
  const { drafts: _drafts, ...undrafted } = part;
  const evaluated = evaluateCadPart(undrafted).part;
  if (!evaluated) return null;
  const [x, y, z, w] = (part.placement ?? CAD_IDENTITY_PLACEMENT).rotation;
  return cadSideFaceAt(part, evaluated, rotateVector([-x, -y, -z, w], normal));
}
