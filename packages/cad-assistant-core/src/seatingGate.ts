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
import { addedUnplannedFurniturePieces, furniturePieces, type CadReportIssue } from '@wbcnc/cad-script';
import type { AssistantRequirementCheck } from './requirements';
import { asksForCustomSeating, type ConversationMessageLike } from './userPreferences';

export type AssistantConversationMessage = ConversationMessageLike;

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

export interface SeatingConstructionEvaluation {
  /** Blocking acceptance check when a generic seating request adds unplanned pieces. */
  check?: AssistantRequirementCheck;
  /** Non-blocking disclaimer when an explicit custom seating request bypasses the verified patterns. */
  warning?: CadReportIssue;
}

/**
 * Evaluates load-bearing chair/stool requests against the verified seating construction patterns:
 * - Generic full-scale chair/stool requests default to frameStool, panelChair, or stepStool so retained joints and
 *   seat fastening are measured, refusing unplanned loose assemblies.
 * - Explicit custom seating requests (e.g. glued / flush / non-overlapping / blind mortise-and-tenon chairs, custom
 *   joinery, or forms the built-in patterns cannot produce) are allowed past the hard block with a clear non-blocking
 *   disclaimer; basic geometric and structural stability checks still run.
 * - Non-load-bearing miniature/toy/dollhouse builds and pieces already in the open design are left alone.
 */
export function evaluateSeatingConstruction(
  base: CadDocument,
  document: CadDocument,
  requests: readonly string[],
  messages?: readonly AssistantConversationMessage[]
): SeatingConstructionEvaluation {
  if (!requests.some(asksForSeating) || requests.some(asksForNonLoadBearing)) return {};
  const loose = addedUnplannedFurniturePieces(base, document);
  if (!loose.length || isMiniatureGeometry(base, document)) return {};
  const names = loose.slice(0, 12).map(piece => piece.name);
  if (asksForCustomSeating(requests, messages)) {
    const listed = names.length > 6 ? `${names.slice(0, 6).join(', ')} (+${names.length - 6} more)` : names.join(', ');
    return {
      warning: {
        code: 'custom-seating-unverified',
        message: `Custom seating construction (${listed}) was allowed because your request asked for non-default joinery/construction rather than a verified seating pattern (frameStool, panelChair, or stepStool). Basic geometry and joinery checks still ran, but load-bearing strength, glue area, and stability were not verified by a measured seating pattern—review carefully before building for full-scale use.`,
      },
    };
  }
  return {
    check: {
      requirement: 'seating construction',
      passed: false,
      expected: 'every new piece joined by a measured construction pattern',
      actual: names,
      message:
        'A chair or stool defaults to frameStool, panelChair or stepStool, so its retained joints and fastened seat are measured. These new pieces belong to no construction plan. Rebuild them from a pattern, or if the user wants a custom non-pattern construction (for example glued flush/blind mortise-and-tenon joinery), ask them to confirm that custom design before offering it.',
    },
  };
}

/**
 * Blocking seating construction check for generic load-bearing chair/stool requests.
 * Returns undefined when the design is planned, non-load-bearing, or explicitly asks for custom seating construction.
 */
export function seatingConstructionCheck(
  base: CadDocument,
  document: CadDocument,
  requests: readonly string[],
  messages?: readonly AssistantConversationMessage[]
): AssistantRequirementCheck | undefined {
  return evaluateSeatingConstruction(base, document, requests, messages).check;
}

/** Non-blocking disclaimer when an explicit custom seating request bypasses the measured seating patterns. */
export function seatingConstructionNotice(
  base: CadDocument,
  document: CadDocument,
  requests: readonly string[],
  messages?: readonly AssistantConversationMessage[]
): CadReportIssue | undefined {
  return evaluateSeatingConstruction(base, document, requests, messages).warning;
}
