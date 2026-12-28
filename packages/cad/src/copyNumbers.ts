import type { CadPart, CadPartCopy } from './types';

type NamedCopies = Pick<CadPart, 'name' | 'copies' | 'pattern'>;

const CAD_MAX_PATTERN_SLOTS = 200;

/** The pattern slot a copy fills, counting from one after the part, or NaN for a copy the pattern didn't make. */
const patternSlot = (copy: CadPartCopy | undefined, count = 1) => {
  if (!copy?.pattern || !copy.id.startsWith(`${copy.pattern}:`)) return NaN;
  const suffix = copy.id.slice(copy.pattern.length + 1);
  if (!suffix.includes('.')) return Number(suffix);
  if (!/^\d+\.\d+$/.test(suffix)) return NaN;
  const [kText, rowText] = suffix.split('.');
  const k = Number(kText),
    row = Number(rowText);
  if (!Number.isInteger(k) || k < 0 || !Number.isInteger(row) || row < 1) return NaN;
  return row * Math.max(1, count) + k;
};

/**
 * How copies are numbered, counting the part itself as 1. A copy given a number keeps it. Copies without one, as every
 * copy saved before numbers were, count up from 2 in order, then each pattern slot takes the next number nobody holds.
 */
function copyNumbering(part: NamedCopies) {
  const copies = part.copies ?? [];
  const unnumbered = copies.filter(copy => !copy.pattern && copy.number === undefined);
  const held = new Set(copies.flatMap(copy => (copy.number === undefined ? [] : [copy.number])));
  const slots: number[] = [];
  let next = unnumbered.length + 2;
  /** Slot `k`'s number; excluded and absent slots keep theirs, so the ones after them don't move. */
  const slotNumber = (k: number) => {
    for (; slots.length < k; next++) if (!held.has(next)) slots.push(next);
    return slots[k - 1]!;
  };
  return { copies, unnumbered, held, slotNumber };
}

/** The number in a copy's name when it has none of its own, counting the part itself as 1. */
export function cadCopyNumber(part: NamedCopies, index: number): number {
  const copy = part.copies?.[index];
  if (copy?.number !== undefined) return copy.number;
  const { unnumbered, slotNumber } = copyNumbering(part);
  const slot = patternSlot(copy, Math.max(1, part.pattern?.count ?? 1));
  if (Number.isInteger(slot) && slot > 0) return slotNumber(slot);
  const position = copy ? unnumbered.indexOf(copy) : -1;
  return position >= 0 ? position + 2 : index + 2;
}

/** What a copy is called: its own name, or the part's with its number. */
export const cadCopyName = (part: NamedCopies, index: number): string =>
  part.copies?.[index]?.name ?? `${part.name} ${cadCopyNumber(part, index)}`;

/** The number for a copy added by hand: one past every number in use, a pattern's excluded slots included. */
export function nextCadCopyNumber(part: NamedCopies): number {
  const { copies, unnumbered, held, slotNumber } = copyNumbering(part);
  const count = Math.max(1, part.pattern?.count ?? 1);
  const rows =
    part.pattern?.second && part.pattern.second.count > 1
      ? Math.max(1, Math.min(part.pattern.second.count, Math.floor(CAD_MAX_PATTERN_SLOTS / count)))
      : 1;
  const skippedSlots = (part.pattern?.skipped ?? []).map(([k, row]) => (row === 0 ? k : row * count + k));
  const lastSlot = Math.max(
    rows * count - 1,
    ...(part.pattern?.excluded ?? []),
    ...skippedSlots,
    ...copies.map(copy => patternSlot(copy, count)).filter(slot => Number.isInteger(slot) && slot > 0)
  );
  return Math.max(unnumbered.length + 1, ...held, lastSlot > 0 ? slotNumber(lastSlot) : 1) + 1;
}

/** A copy of a part, added by hand, with the next free number. */
export const numberedCadCopy = (part: NamedCopies, copy: CadPartCopy): CadPartCopy => ({ ...copy, number: nextCadCopyNumber(part) });
