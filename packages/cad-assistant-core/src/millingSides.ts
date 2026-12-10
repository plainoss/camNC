import {
  activeDesign,
  applyCadVariables,
  cadCopyName,
  consumedTools,
  evaluateCadDocument,
  evaluatedPartCopy,
  isCadBody,
  physicalJoinedCopies,
  resolveDatumPlanes,
  resolveDrawnPlacements,
  resolveExtrudeSteps,
  resolvePartPatterns,
  resolveUpTo,
  solveCadDocumentNow,
  type CadDocument,
  type EvaluatedCadPart,
} from '@wbcnc/cad';
import type { CadReport, CadReportIssue, CadReportPart } from '@wbcnc/cad-script';
import type { AssistantRequirementCheck } from './requirements';
import { hasDrawnGeometry } from './stabilityGeometry';
import { allowsTwoSidedMilling, explicitlyRequiresSingleSided, type ConversationMessageLike } from './userPreferences';

type SidedCutLike = { side?: 'top' | 'underside'; through: boolean; from: number };
type SidedRoundLike = { side: 'top' | 'underside'; chamfer?: true };

const hasTopNonThroughCut = (cuts: readonly SidedCutLike[]): boolean =>
  cuts.some(cut => cut.side !== 'underside' && (!cut.through || cut.from > 0));

const hasUndersideNonThroughCut = (cuts: readonly SidedCutLike[]): boolean =>
  cuts.some(cut => cut.side === 'underside' && (!cut.through || cut.from > 0));

const hasTopMachinedRound = (rounds: readonly SidedRoundLike[]): boolean => rounds.some(round => !round.chamfer && round.side === 'top');

const hasUndersideMachinedRound = (rounds: readonly SidedRoundLike[]): boolean =>
  rounds.some(round => !round.chamfer && round.side === 'underside');

/**
 * True when an evaluated part requires two-sided milling (flipping the board for a second setup).
 *
 * Matches camNC's single-sided auto-flip rule (`millsUndersideUp` / `asMilled`):
 * - Through cuts (with `from === 0`) machine from whichever face is up -> single-sided.
 * - Parts with blind cuts/roundovers ONLY on the underside (and none on top, such as a seat with
 *   underside pilot holes or a tabletop with underside leg mortises) lay underside-up -> single-sided.
 * - Parts with non-through cuts or machined roundovers on BOTH top and underside require flipping -> two-sided.
 */
export function partNeedsTwoSidedMilling(shape: Pick<EvaluatedCadPart, 'cuts' | 'rounds'>): boolean {
  const cuts = shape.cuts ?? [];
  const rounds = shape.rounds ?? [];
  const hasTop = hasTopNonThroughCut(cuts) || hasTopMachinedRound(rounds);
  const hasUnderside = hasUndersideNonThroughCut(cuts) || hasUndersideMachinedRound(rounds);
  return hasTop && hasUnderside;
}

function reportCutsNeedTwoSides(cuts: readonly SidedCutLike[]): boolean {
  return hasTopNonThroughCut(cuts) && hasUndersideNonThroughCut(cuts);
}

function reportPartTwoSidedEntries(rp: CadReportPart, partId?: string): TwoSidedEntry[] {
  const baseCuts = rp.cuts ?? [];
  const baseTwoSided = ((rp.cam?.pockets ?? 0) > 0 && (rp.cam?.undersidePockets ?? 0) > 0) || reportCutsNeedTwoSides(baseCuts);
  const found: TwoSidedEntry[] = [];
  if (baseTwoSided) found.push({ ...(partId && { key: `${partId}:` }), name: rp.name });
  for (const copy of rp.copyFeatures ?? []) {
    // In CadReport, copyFeatures[i].cuts is already the copy's complete cut list (from evaluated.copyCuts[id]), not a delta.
    const copyCuts = copy.cuts ?? [];
    if (reportCutsNeedTwoSides(copyCuts)) {
      found.push({ ...(copy.ref && { key: copy.ref }), name: copy.name || rp.name });
    }
  }
  return found;
}

function resolveBaseTwoSided(base: CadDocument | undefined): { keys: Set<string>; names: Set<string> } {
  const keys = new Set<string>();
  const names = new Set<string>();
  if (!base || !base.parts.some(hasDrawnGeometry)) return { keys, names };
  try {
    let active: CadDocument | undefined;
    let evaluated: readonly EvaluatedCadPart[] | undefined;
    try {
      const solved = solveCadDocumentNow(base);
      if (solved.status === 'solved') {
        active = physicalJoinedCopies(activeDesign(solved.document));
        evaluated = solved.parts;
      }
    } catch {
      // PlaneGCS may not be initialized in synthetic unit tests; fall back to variable/placement resolution below.
    }
    if (!active || !evaluated) {
      const prepared = resolveUpTo(resolveDatumPlanes(applyCadVariables(resolveExtrudeSteps(base))));
      const firstEval = evaluateCadDocument(prepared);
      const resolved = resolvePartPatterns(resolveDrawnPlacements(prepared, firstEval.parts).document);
      active = physicalJoinedCopies(activeDesign(resolved));
      evaluated = evaluateCadDocument(active).parts;
    }
    const consumed = consumedTools(active);
    const evalById = new Map(evaluated.map(part => [part.partId, part]));

    for (const part of active.parts) {
      if (!isCadBody(active, part) || consumed.has(part.id)) continue;
      const evalPart = evalById.get(part.id);
      if (!evalPart?.outline.length) continue;
      if (partNeedsTwoSidedMilling(evalPart)) {
        keys.add(`${part.id}:`);
        names.add(part.name);
      }
      for (const [index, copy] of (part.copies ?? []).entries()) {
        const copyShape = evaluatedPartCopy(evalPart, copy);
        if (copyShape.outline.length && partNeedsTwoSidedMilling(copyShape)) {
          keys.add(`${part.id}:${copy.id}`);
          names.add(cadCopyName(part, index));
        }
      }
    }
  } catch {
    // Fall back to empty base set if base cannot be evaluated cleanly.
  }
  return { keys, names };
}

export interface MillingSidesOptions {
  /** Base document before edits; pre-existing two-sided parts are excluded so edits elsewhere aren't blocked. */
  base?: CadDocument;
  /** Candidate CAD document. */
  document: CadDocument;
  /** Evaluated geometry for the candidate document (preferred when available). */
  parts?: readonly EvaluatedCadPart[];
  /** Inspection report for the candidate document (used as fallback when evaluated parts are absent). */
  report?: CadReport;
  /** Open user requests in this session/conversation. */
  requests?: readonly string[];
  /** Full conversation messages (when available, enables affirmative "Yes" replies to two-sided questions). */
  messages?: readonly ConversationMessageLike[];
}

export interface MillingSidesEvaluation {
  /** Names of newly added or newly two-sided parts requiring a flipped second setup. */
  twoSidedParts: string[];
  /** Blocking acceptance check when two-sided milling is needed without user request or consent. */
  check?: AssistantRequirementCheck;
  /** Clear warning/notice naming which parts require two-sided milling. */
  warning?: CadReportIssue;
}

interface TwoSidedEntry {
  /** Stable part/copy key (`${partId}:${copyId ?? ''}`) when evaluated parts or report refs are available. */
  key?: string;
  name: string;
  /** Base part key when this entry is an identical plain copy inheriting cuts from a flagged base part. */
  plainCopyOfKey?: string;
}

function findTwoSidedEntries(options: Pick<MillingSidesOptions, 'base' | 'document' | 'parts' | 'report'>): TwoSidedEntry[] {
  const { base, document, parts, report } = options;
  const baseTwoSided = resolveBaseTwoSided(base);
  const found: TwoSidedEntry[] = [];
  const seenKeys = new Set<string>();
  const add = (entry: TwoSidedEntry) => {
    const dedupe = entry.key ?? `name:${entry.name}`;
    if (!seenKeys.has(dedupe)) {
      seenKeys.add(dedupe);
      found.push(entry);
    }
  };

  if (parts?.length) {
    const active = physicalJoinedCopies(activeDesign(document));
    const consumed = consumedTools(active);
    const evalById = new Map(parts.map(part => [part.partId, part]));

    for (const part of active.parts) {
      if (!isCadBody(active, part) || consumed.has(part.id)) continue;
      const evalPart = evalById.get(part.id);
      if (!evalPart?.outline.length) continue;

      const baseWasTwoSided = baseTwoSided.keys.has(`${part.id}:`);
      const nowTwoSided = partNeedsTwoSidedMilling(evalPart);
      const baseFlagged = nowTwoSided && !baseWasTwoSided;
      const baseKey = `${part.id}:`;
      if (baseFlagged) add({ key: baseKey, name: part.name });

      for (const [index, copy] of (part.copies ?? []).entries()) {
        const copyKey = `${part.id}:${copy.id}`;
        if (baseTwoSided.keys.has(copyKey)) continue;
        const hasOwnCuts = Boolean(evalPart.copyCuts?.[copy.id]?.length);
        const copyShape = evaluatedPartCopy(evalPart, copy);
        if (copyShape.outline.length && partNeedsTwoSidedMilling(copyShape)) {
          add({
            key: copyKey,
            name: cadCopyName(part, index),
            ...(baseFlagged && !hasOwnCuts && { plainCopyOfKey: baseKey }),
          });
        }
      }
    }
    return found;
  }

  // Fallback when evaluated `parts` are not supplied (e.g. lightweight mocked checks): inspect report parts/warnings.
  const active = activeDesign(document);
  const consumed = consumedTools(active);
  const activeBodies = active.parts.filter(part => isCadBody(active, part) && !consumed.has(part.id));
  const docPartIds = new Set(document.parts.map(part => part.id));
  const usedPartIds = new Set<string>();
  const reportParts = report?.parts ?? [];

  const claimPart = (part: { id: string } | undefined): string | undefined => {
    if (!part) return undefined;
    usedPartIds.add(part.id);
    return part.id;
  };
  const resolveReportPartId = (index: number, rp: CadReportPart): string | undefined => {
    for (const copy of rp.copyFeatures ?? []) {
      const refPartId = copy.ref?.split(':')[0];
      if (refPartId && docPartIds.has(refPartId)) return claimPart({ id: refPartId });
    }
    if (reportParts.length === active.parts.length) {
      const byActiveIndex = active.parts[index];
      if (byActiveIndex && byActiveIndex.name === rp.name && !usedPartIds.has(byActiveIndex.id)) {
        return claimPart(byActiveIndex);
      }
    }
    if (reportParts.length === document.parts.length) {
      const byDocIndex = document.parts[index];
      if (byDocIndex && byDocIndex.name === rp.name && !usedPartIds.has(byDocIndex.id)) {
        return claimPart(byDocIndex);
      }
    }
    for (const pool of [activeBodies, active.parts, document.parts]) {
      const match = pool.find(part => part.name === rp.name && !usedPartIds.has(part.id));
      if (match) return claimPart(match);
    }
    return undefined;
  };

  for (let i = 0; i < reportParts.length; i++) {
    const rp = reportParts[i]!;
    const partId = resolveReportPartId(i, rp);
    for (const entry of reportPartTwoSidedEntries(rp, partId)) {
      if (entry.key ? !baseTwoSided.keys.has(entry.key) : !baseTwoSided.names.has(entry.name)) {
        add(entry);
      }
    }
  }
  for (const warning of report?.warnings ?? []) {
    if (
      warning.code === 'joint-two-faces' &&
      warning.part &&
      !baseTwoSided.names.has(warning.part) &&
      !found.some(entry => entry.name === warning.part)
    ) {
      add({ name: warning.part });
    }
  }
  return found;
}

function collapsePlainCopies(entries: readonly TwoSidedEntry[], keepKeys?: ReadonlySet<string>): TwoSidedEntry[] {
  const presentKeys = new Set(entries.map(entry => entry.key).filter((key): key is string => Boolean(key)));
  return entries.filter(
    entry => !entry.plainCopyOfKey || !presentKeys.has(entry.plainCopyOfKey) || (entry.key !== undefined && keepKeys?.has(entry.key))
  );
}

function uniqueNames(entries: readonly TwoSidedEntry[]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const entry of entries) {
    if (!seen.has(entry.name)) {
      seen.add(entry.name);
      names.push(entry.name);
    }
  }
  return names;
}

/**
 * Returns the names of active parts/copies in `document` that newly require two-sided milling
 * compared to `base`.
 */
export function findTwoSidedParts(options: Pick<MillingSidesOptions, 'base' | 'document' | 'parts' | 'report'>): string[] {
  return uniqueNames(collapsePlainCopies(findTwoSidedEntries(options)));
}

function constructionMemberSet(document: CadDocument): { keys: Set<string>; names: Set<string> } {
  const active = physicalJoinedCopies(activeDesign(document));
  const suppressedFolders = new Set((active.folders ?? []).filter(folder => folder.suppressed).map(folder => folder.id));
  const partById = new Map(active.parts.map(part => [part.id, part]));
  const keys = new Set<string>();
  const names = new Set<string>();
  for (const plan of active.constructions ?? []) {
    if (plan.folderId && suppressedFolders.has(plan.folderId)) continue;
    for (const member of plan.members) {
      const part = partById.get(member.partId);
      if (!part) continue;
      keys.add(`${member.partId}:${member.copyId ?? ''}`);
      if (member.copyId) {
        const index = (part.copies ?? []).findIndex(copy => copy.id === member.copyId);
        if (index >= 0) names.add(cadCopyName(part, index));
      } else {
        names.add(part.name);
      }
    }
  }
  return { keys, names };
}

/**
 * Defaults candidate designs to single-sided milled parts unless the user explicitly requested or
 * accepted two-sided milling (including replying affirmatively when asked).
 *
 * Built-in verified construction patterns (such as `frameStool`, whose laminated leg layers require
 * mortises on both faces) are not hard-blocked unless the user explicitly requested single-sided-only
 * milling, preventing deadlocks with `seatingConstructionCheck` while still surfacing a clear notice.
 */
export function evaluateMillingSides(options: MillingSidesOptions): MillingSidesEvaluation {
  const twoSidedEntries = findTwoSidedEntries(options);
  if (!twoSidedEntries.length) return { twoSidedParts: [] };

  const requests = options.requests ?? [];
  if (allowsTwoSidedMilling(requests, options.messages)) {
    const twoSidedParts = uniqueNames(collapsePlainCopies(twoSidedEntries));
    const listed =
      twoSidedParts.length > 6 ? `${twoSidedParts.slice(0, 6).join(', ')} (+${twoSidedParts.length - 6} more)` : twoSidedParts.join(', ');
    const single = twoSidedParts.length === 1;
    const partField = single ? { part: twoSidedParts[0] } : {};
    return {
      twoSidedParts,
      warning: {
        code: 'two-sided-milling',
        ...partField,
        message: `${listed} ${single ? 'requires' : 'require'} two-sided milling (flipping the board for a second setup). Allowed as requested/accepted; verify flip alignment (camera or dowels) in Boards.`,
      },
    };
  }

  const requireSingleSided = explicitlyRequiresSingleSided(requests, options.messages);
  const plannedMembers = requireSingleSided
    ? { keys: new Set<string>(), names: new Set<string>() }
    : constructionMemberSet(options.document);
  // Only collapse plain copies when their base part itself is also blocked; an unplanned plain copy of a
  // planned construction member must still be blocked.
  const rawBlocked = twoSidedEntries.filter(entry =>
    entry.key ? !plannedMembers.keys.has(entry.key) : !plannedMembers.names.has(entry.name)
  );
  const blockedEntries = collapsePlainCopies(rawBlocked);
  const blockedKeys = new Set(blockedEntries.map(entry => entry.key).filter((key): key is string => Boolean(key)));
  const twoSidedParts = uniqueNames(collapsePlainCopies(twoSidedEntries, blockedKeys));
  const listed =
    twoSidedParts.length > 6 ? `${twoSidedParts.slice(0, 6).join(', ')} (+${twoSidedParts.length - 6} more)` : twoSidedParts.join(', ');
  const single = twoSidedParts.length === 1;
  const partField = single ? { part: twoSidedParts[0] } : {};
  const blockedParts = uniqueNames(blockedEntries);

  if (!blockedParts.length) {
    return {
      twoSidedParts,
      warning: {
        code: 'two-sided-milling',
        ...partField,
        message: `${listed} ${single ? 'requires' : 'require'} two-sided milling (flipping the board for a second setup) as part of the verified construction pattern; note this for the user or ask if they prefer a single-sided custom layout.`,
      },
    };
  }

  const blockedListed =
    blockedParts.length > 6 ? `${blockedParts.slice(0, 6).join(', ')} (+${blockedParts.length - 6} more)` : blockedParts.join(', ');
  const blockedSingle = blockedParts.length === 1;
  const askOrRedesign = requireSingleSided
    ? 'The user explicitly requested single-sided milling only—redesign these parts to machine from one face instead of asking to flip.'
    : 'If two-sided milling would be genuinely much better for this request, ask the user (via ask_user / Question:) whether flipping the board for two-sided milling is acceptable before proposing it.';

  return {
    twoSidedParts,
    warning: {
      code: 'two-sided-milling',
      ...partField,
      message: `${listed} ${single ? 'has' : 'have'} non-through features on both top and underside faces, requiring two-sided milling (flipping the board for a second setup).`,
    },
    check: {
      requirement: 'single-sided milling',
      passed: false,
      expected: 'all new/modified parts machinable from a single side (unless the user requests or accepts two-sided milling)',
      actual: blockedParts.slice(0, 12),
      message: `${blockedListed} ${blockedSingle ? 'has' : 'have'} non-through features on both faces (top and underside), which requires two-sided milling (flipping the board for a second setup). Default to single-sided milling: use through-slots/through-mortises, move blind cuts onto one face (underside-only parts still mill single-sided upside-down), offset opposing cuts, or split into single-sided parts. ${askOrRedesign}`,
    },
  };
}

/** Blocking check for unrequested two-sided milling; returns undefined when single-sided or explicitly accepted. */
export function singleSidedMillingCheck(options: MillingSidesOptions): AssistantRequirementCheck | undefined {
  return evaluateMillingSides(options).check;
}
