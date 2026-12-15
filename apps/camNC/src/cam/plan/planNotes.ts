import { loose } from '@/cam/boardBlock';
import type { OutlineNotches } from '@wbcnc/cam';
import { describeOutlineNotches } from '@wbcnc/cam/outlineNotchNote';
import type { PlanResult } from '../camTypes';

/** A check or warning line, grouped across parts when 2+ parts share the exact same note. */
export interface GroupedNote {
  key: string;
  message: string;
  /** Affected part names when 2+ instances were combined into this single line; empty for single-part or board-wide notes. */
  parts: string[];
  /** Blocking safety issue (rendered in red). */
  block?: boolean;
  /** Quick action when the note suggests changing the job's bit. */
  action?: 'settings';
}

/** Listed on their own, with a way to clear the hole. */
export const kLooseHoleWarning = /through hole \d+: .* comes loose on the last pass/;

const suggestsBitChange = (text: string) => /choose a smaller bit|relieved for a ⌀|flutes are only|longer bit/i.test(text);

/** Board-wide sentences emitted by `friendly()` that contain `: ` clauses and must not be split as `<Part>: <body>`. */
const kBoardWideFriendly = /^(?:Inside corners stay rounded|Features on the bottom face|Small sloped faces|The ⌀[\d.]+ bit cuts )/;

/** The CAM core's notes, in words a user can act on. */
export function friendly(w: string) {
  const scope = w.startsWith('Side B: ') ? 'Side B: ' : '';
  const rest = scope ? w.slice(scope.length) : w;

  const corners = rest.match(/left in corners\/narrow spots with D=([\d.]+)/);
  if (corners)
    return `${scope}Inside corners stay rounded to the bit radius (${+(+corners[1] / 2).toFixed(2)} mm). A second, smaller bit doesn’t clean them up yet.`;
  if (rest.includes('no tool fits')) {
    const nested = rest.match(/^(.*?):\s*([^:]+):\s*no tool fits\b/);
    if (nested) {
      const part = nested[1].trim();
      const detail = nested[2].trim();
      const what = /^pocket\b/i.test(detail) ? 'a pocket is' : /^through hole\b/i.test(detail) ? 'a through hole is' : 'a feature is';
      return `${scope}${part}: ${what} narrower than the bit — choose a smaller bit.`;
    }
    return `${scope}${rest.split(':')[0].trim()}: narrower than the bit, choose a smaller bit.`;
  }
  if (rest.includes('flipped')) return `${scope}Features on the bottom face are not cut: they need a second, flipped setup.`;
  if (rest.includes('sloped')) return `${scope}Small sloped faces (chamfers, fillets) come out square.`;
  const flutes = rest.match(/bit D=([\d.]+) cuts ([\d.]+) mm deep from the stock top, its flutes are ([\d.]+) mm long/);
  if (flutes)
    return `${scope}The ⌀${flutes[1]} bit cuts ${flutes[2]} mm deep but its flutes are only ${flutes[3]} mm long: the shank would rub. Use a longer bit or thinner stock.`;
  return w;
}

/**
 * What the outline and hole paths of a board leave uncut, one line per part however many copies of it are on the
 * board, side B's after side A's. `nameOf`: a body's part name, from its instance id.
 */
export function uncutNotes(
  plan: { outlineNotches?: OutlineNotches[]; sideB?: { outlineNotches?: OutlineNotches[] } },
  nameOf: (instance: string) => string | undefined
): string[] {
  const lines = (notches: OutlineNotches[] | undefined, prefix: string) =>
    (notches ?? []).map(n => {
      const name = n.part ? nameOf(n.part) : undefined;
      return `${prefix}${name ? `${name}: ` : ''}${describeOutlineNotches(n)}`;
    });
  return [...new Set([...lines(plan.outlineNotches, ''), ...lines(plan.sideB?.outlineNotches, 'Side B: ')])];
}

type TimelineEvent = NonNullable<PlanResult['timeline']>[number];

const kLoosePatterns: { suffix: string; plural: (n: number) => string; action?: 'settings' }[] = [
  {
    suffix: 'comes loose when its outline is cut through, as you chose: nothing holds the parts. Keep an eye on it.',
    plural: n => `${n} parts come loose when cut through, as you chose: nothing holds the parts. Keep an eye on them.`,
  },
  {
    suffix: 'comes loose when its outline is cut through: no tabs into stock that is held.',
    plural: n => `${n} parts come loose when cut through: no tabs into stock that is held.`,
  },
  {
    suffix:
      'has no two opposite edges where tabs would hold it, so it would come loose when its outline is cut through. On the Boards step, give it room for tabs between the cuts: widen the gap or margin between parts, or move it. Or use a smaller bit, or switch the board to a bottom skin.',
    plural: n =>
      `${n} parts have no two opposite edges where tabs would hold them, so they would come loose when cut through. On the Boards step, widen the gap or margin between parts, move them, use a smaller bit, or switch to a bottom skin.`,
    action: 'settings',
  },
];

/**
 * Collapses repeated per-part stability events (e.g. 5 parts with `retention: 'none'`, or 2 copies of the same part)
 * into one scannable line with the affected part names, while keeping single-part messages verbatim.
 */
export function groupTimelineEvents(events: TimelineEvent[]): GroupedNote[] {
  const result: GroupedNote[] = [];
  const grouped = new Map<
    string,
    { index: number; total: number; counts: Map<string, number>; block: boolean; plural: (n: number) => string; action?: 'settings' }
  >();

  for (const ev of events) {
    const match =
      ev.kind === 'loose' && ev.message.startsWith(`${ev.what} `)
        ? kLoosePatterns.find(p => ev.message.slice(ev.what.length + 1) === p.suffix)
        : undefined;

    if (!match) {
      result.push({
        key: `${ev.kind}-${ev.id ?? ev.what}-${ev.step}`,
        message: ev.message,
        parts: [],
        block: ev.block,
      });
      continue;
    }

    const bucketKey = `loose:${ev.block ? 'block' : 'warn'}:${match.suffix}`;
    const existing = grouped.get(bucketKey);
    if (!existing) {
      const index = result.length;
      result.push({
        key: bucketKey,
        message: ev.message,
        parts: [],
        block: ev.block,
        ...(match.action && { action: match.action }),
      });
      grouped.set(bucketKey, {
        index,
        total: 1,
        counts: new Map([[ev.what, 1]]),
        block: ev.block,
        plural: match.plural,
        action: match.action,
      });
    } else {
      existing.total += 1;
      existing.counts.set(ev.what, (existing.counts.get(ev.what) ?? 0) + 1);
      result[existing.index] = {
        key: bucketKey,
        message: existing.plural(existing.total),
        parts: [...existing.counts.entries()].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)),
        block: existing.block,
        ...(existing.action && { action: existing.action }),
      };
    }
  }
  return result;
}

/**
 * Formats a plural headline when 2+ parts share the exact same `: <body>` warning text.
 */
function pluralWarningBody(scope: string, count: number, body: string): string {
  const relief = body.match(
    /^its inside corners are relieved for a ⌀([\d.]+) bit, but this board is cut with a ⌀([\d.]+) bit, so they stay rounded\.$/
  );
  if (relief)
    return `${scope}${count} parts have inside corners relieved for a ⌀${relief[1]} bit, but this board is cut with a ⌀${relief[2]} bit, so they stay rounded.`;
  const narrow = body.match(/^a (pocket|through hole|feature) is narrower than the bit — choose a smaller bit\.$/);
  if (narrow) return `${scope}${count} parts have a ${narrow[1]} narrower than the bit — choose a smaller bit.`;
  return `${scope}${count} parts: ${body}`;
}

/**
 * Deduplicates `plan.warnings` (excluding loose hole middles, shown separately) and groups repeated per-part warnings
 * into one line with the affected part names.
 */
export function groupPlanWarnings(warnings: string[]): GroupedNote[] {
  const unique = [...new Set(warnings.filter(w => !kLooseHoleWarning.test(w)).map(friendly))];
  const result: GroupedNote[] = [];
  const grouped = new Map<string, { index: number; scope: string; body: string; parts: string[] }>();

  for (const text of unique) {
    const scope = text.startsWith('Side B: ') ? 'Side B: ' : '';
    const rest = scope ? text.slice(scope.length) : text;
    const action = suggestsBitChange(text) ? ('settings' as const) : undefined;
    if (kBoardWideFriendly.test(rest)) {
      result.push({ key: text, message: text, parts: [], ...(action && { action }) });
      continue;
    }
    const colon = rest.lastIndexOf(': ');
    // Match `<Part>: <body>` where the part prefix is not a multi-sentence clause (use last `: ` for part names with colons).
    const part = colon > 0 && colon <= 60 ? rest.slice(0, colon) : '';
    const body = colon > 0 && colon <= 60 ? rest.slice(colon + 2) : '';

    if (!part || !body || /[.!?]/.test(part)) {
      result.push({ key: text, message: text, parts: [], ...(action && { action }) });
      continue;
    }

    const bucketKey = `${scope}${body}`;
    const existing = grouped.get(bucketKey);
    if (!existing) {
      const index = result.length;
      result.push({ key: text, message: text, parts: [], ...(action && { action }) });
      grouped.set(bucketKey, { index, scope, body, parts: [part] });
    } else {
      if (!existing.parts.includes(part)) existing.parts.push(part);
      result[existing.index] = {
        key: `group:${bucketKey}`,
        message: pluralWarningBody(existing.scope, existing.parts.length, existing.body),
        parts: [...existing.parts],
        ...(action && { action }),
      };
    }
  }
  return result;
}

export type LooseHoleItem = NonNullable<PlanResult['holeMiddles']>[number] & { partId: string; name: string };

/**
 * Single source of truth for the board's check items and counts, shared between `PlanChecks` and the Operations tab
 * badge so their severity, counts, and rendered items always agree.
 */
export function collectPlanChecks(
  plan: PlanResult,
  board: PlanResult,
  releaseSafety: string[],
  partOf: (instance: string) => { partId: string; name: string } | undefined
) {
  const looseHoles: LooseHoleItem[] = [
    ...new Map(
      (board.holeMiddles ?? [])
        .filter(m => m.state === 'loose')
        .flatMap(m => {
          const part = m.part ? partOf(m.part) : undefined;
          return part ? [[`${part.partId}/${m.hole}`, { ...m, partId: part.partId, name: part.name }] as const] : [];
        })
    ).values(),
  ];
  const looseTabs = loose(board);
  const timeline = groupTimelineEvents(
    (board.timeline ?? []).filter(e => !(e.kind === 'loose' && looseTabs.some(h => (h.id ? h.id === e.id : h.part === e.what))))
  );
  const warnings = groupPlanWarnings(plan.warnings);
  const failed = [...plan.safety, ...releaseSafety];
  const uncut = uncutNotes(board, instance => partOf(instance)?.name);
  const holdClashCount = (board.holdClash ?? []).length;

  const problemCount = looseTabs.length + (holdClashCount > 0 ? 1 : 0) + timeline.filter(e => e.block).length + failed.length;
  const warningCount = timeline.filter(e => !e.block).length + uncut.length + looseHoles.length + warnings.length;
  // Flip registration problems are displayed in SideSwitch above the 3D view, and still flag the Operations tab red.
  const tabProblemCount = problemCount + (board.flip?.problem ? 1 : 0);

  return {
    looseHoles,
    looseTabs,
    holdClashCount,
    timeline,
    warnings,
    failed,
    uncut,
    problemCount,
    warningCount,
    tabProblemCount,
  };
}
