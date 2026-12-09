import {
  activeDesign,
  cadDrawnOnSupports,
  consumedTools,
  effectivePlacement,
  evaluateCadDocument,
  evaluatedPartCopy,
  isCadBody,
  physicalJoinedCopies,
  placePoint,
  type CadDocument,
} from '@wbcnc/cad';
import { addedUnplannedFurniturePieces, furniturePieces } from '@wbcnc/cad-script';
import type { AssistantRequirementCheck } from './requirements';

export interface AssistantConversationMessage {
  role: 'user' | 'assistant' | 'tool';
  /** Application-authored design lifecycle event rather than a user request. */
  event?: boolean;
  proposalOutcome?: 'applied' | 'discarded';
  text: string;
}

/** The requests the construction patterns cover: a chair or a stool. A bench or a seat board alone isn't matched. */
const kSeatingRequest = /\b(?:chairs?|stools?)\b/i;
/** "not a chair", "no stool", "isn't a chair": the word names what the piece is not. */
const kNegatedSeating = /\b(?:not|no|isn't|without)\s+(?:an?\s+|the\s+)?(?:chairs?|stools?)\b/gi;
/** Miniature/toy/dollhouse requests are non-load-bearing and exempt from the full-scale load-bearing seating gate. */
const kNonLoadBearingRequest = /\b(?:doll(?:'?s)?\s*houses?|miniatures?|mini|toys?|scale\s+models?)\b/i;
const kNegatedNonLoadBearing =
  /\b(?:not|no|isn't|without)\s+(?:an?\s+|the\s+)?(?:doll(?:'?s)?\s*houses?|miniatures?|mini|toys?|scale\s+models?)\b/gi;

const kMaxMiniatureThickness = 6;
const kMinLoadBearingHeight = 150;
const pieceKey = (piece: { partId: string; copyId?: string }) => `${piece.partId}:${piece.copyId ?? ''}`;

const asksForSeating = (text: string) => kSeatingRequest.test(text.replace(kNegatedSeating, ''));
const asksForNonLoadBearing = (text: string) => kNonLoadBearingRequest.test(text.replace(kNegatedNonLoadBearing, ''));

function isMiniatureGeometry(base: CadDocument, document: CadDocument): boolean {
  const existing = new Set(furniturePieces(base).map(pieceKey));
  const active = physicalJoinedCopies(activeDesign(document));
  const consumed = consumedTools(active);
  const supports = cadDrawnOnSupports(active);
  const addedParts = active.parts.flatMap(source => {
    if (!isCadBody(active, source) || consumed.has(source.id)) return [];
    return [
      ...(existing.has(pieceKey({ partId: source.id })) ? [] : [{ source, copy: undefined }]),
      ...(source.copies ?? []).flatMap(copy => (existing.has(pieceKey({ partId: source.id, copyId: copy.id })) ? [] : [{ source, copy }])),
    ];
  });
  if (!addedParts.length) return false;
  if (addedParts.every(({ source }) => source.thickness <= kMaxMiniatureThickness)) return true;

  const evaluated = evaluateCadDocument(active).parts;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const { source, copy } of addedParts) {
    const baseShape = evaluated.find(part => part.partId === source.id);
    if (!baseShape?.outline.length) continue;
    const at = copy ? copy.placement : effectivePlacement(source, supports);
    if (!at) continue;
    const shape = copy ? evaluatedPartCopy(baseShape, copy) : baseShape;
    for (const point of shape.outline) {
      for (const localZ of [0, shape.thickness]) {
        const [, , z] = placePoint(at, [point.x, point.y, localZ]);
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
  }
  return Number.isFinite(maxZ) && maxZ - Math.min(0, minZ) < kMinLoadBearingHeight;
}

/**
 * The user's requests still open in this conversation: those since the last proposal they applied. A chair built and
 * applied earlier doesn't hold a later "now add a shelf" to the seating rule.
 */
export function openRequests(messages: readonly AssistantConversationMessage[]): string[] {
  const applied = messages.findLastIndex(message => message.proposalOutcome === 'applied');
  return messages
    .slice(applied + 1)
    .filter(message => message.role === 'user' && !message.event)
    .map(message => message.text);
}

/**
 * For a load-bearing chair or stool request, every wooden piece the candidate adds must be a member of a construction
 * plan, whose joints, fit and seat fastening inspection then measures. A visually plausible assembly of loose pieces,
 * open housings or notched rails therefore can't become a proposal: the assistant has to build it from frameStool,
 * panelChair or stepStool, or explain why they can't fit. Non-load-bearing miniature/toy/dollhouse builds and pieces
 * already in the open design are left alone.
 */
export function seatingConstructionCheck(
  base: CadDocument,
  document: CadDocument,
  requests: readonly string[]
): AssistantRequirementCheck | undefined {
  if (!requests.some(asksForSeating) || requests.some(asksForNonLoadBearing)) return undefined;
  const loose = addedUnplannedFurniturePieces(base, document);
  if (!loose.length || isMiniatureGeometry(base, document)) return undefined;
  return {
    requirement: 'seating construction',
    passed: false,
    expected: 'every new piece joined by a measured construction pattern',
    actual: loose.slice(0, 12).map(piece => piece.name),
    message:
      'A chair or stool is built from frameStool, panelChair or stepStool, so its retained joints and fastened seat are measured. These new pieces belong to no construction plan. Rebuild them from a pattern, or explain the constraint that stops it, instead of offering them as a finished design.',
  };
}
