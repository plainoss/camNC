import { newCadId } from './document';
import { cadMirrorFaceCopy, cadMirrorPlaneFrame } from './mirrorPlane';
import { cadPartReference } from './partReferences';
import { cadDrawnOnSupports, effectivePlacement } from './drawnOn';
import { CAD_IDENTITY_PLACEMENT, mirroredPlacement, rotateVector, turnAbout } from './placement';
import { cadDirectionVector } from './directions';
import { circularPartPatternStep, circularPartPatternStepOffset } from './circularPartPattern';
import { numberedCadCopy } from './copyNumbers';
import type { CadDocument, CadMirrorJoin, CadPart, CadPartCopy, CadPartPattern, CadPartSplit, CadPlacement } from './types';

const kAxes = { x: 0, y: 1, z: 2 } as const;
/** The most pieces a pattern makes, counting the part itself. */
export const CAD_MAX_PART_PATTERN = 200;

export { circularPartPatternStepOffset } from './circularPartPattern';
export { cadCopyName, cadCopyNumber, nextCadCopyNumber, numberedCadCopy } from './copyNumbers';

/**
 * A pattern's copies, laid out from where the part sits, which for an unplaced part others are drawn on is the origin.
 * Copies keep their names from one layout to the next.
 */
function patternCopies(
  part: CadPart,
  pattern: CadPartPattern,
  at: CadPlacement | undefined,
  along: [number, number, number] | null
): CadPartCopy[] {
  const before = new Map((part.copies ?? []).map(copy => [copy.id, copy]));
  const axis = kAxes[pattern.axis];
  const circular = pattern.circular;
  const steps = Array.from({ length: Math.max(0, pattern.count - 1) }, (_, i) => i + 1).filter(n => !pattern.excluded?.includes(n));
  if (circular) {
    const angle = circularPartPatternStep(circular, pattern.count);
    return steps.map(slot => {
      const id = `${pattern.id}:${slot}`;
      const { name, suppressed } = before.get(id) ?? {};
      const copy: CadPartCopy = { id, pattern: pattern.id, ...(name && { name }), ...(suppressed && { suppressed }) };
      if (at) {
        const offset = circularPartPatternStepOffset(pattern.count, slot, pattern.centered);
        copy.placement = turnAbout(at, circular.origin, circular.axis, offset * angle);
      }
      return copy;
    });
  }
  if (!pattern.second && !pattern.skipped) {
    // Centered, a linear pattern repeats its count on both sides of the part, as the reference lays it out.
    const offsets = pattern.centered ? [...steps, ...steps.map(n => -n)] : steps;
    return offsets
      .map(n => n - 1)
      .map(i => {
        const id = `${pattern.id}:${i + 1}`;
        const { name, suppressed } = before.get(id) ?? {};
        const copy: CadPartCopy = { id, pattern: pattern.id, ...(name && { name }), ...(suppressed && { suppressed }) };
        if (at) {
          const position = [...at.position] as [number, number, number];
          if (along) for (const k of [0, 1, 2]) position[k]! += (i + 1) * pattern.spacing * along[k]!;
          else position[axis] += (i + 1) * pattern.spacing;
          copy.placement = { position, rotation: at.rotation };
        }
        return copy;
      });
  }
  const second = pattern.second;
  const dir1: [number, number, number] = along ?? [axis === 0 ? 1 : 0, axis === 1 ? 1 : 0, axis === 2 ? 1 : 0];
  const dir2: [number, number, number] = second?.vector ?? [0, 0, 0];
  const rows =
    second && second.count > 1 ? Math.max(1, Math.min(second.count, Math.floor(CAD_MAX_PART_PATTERN / Math.max(1, pattern.count)))) : 1;
  const copies: CadPartCopy[] = [];
  for (let row = 0; row < rows; row++)
    for (let k = 0; k < pattern.count; k++) {
      if (k === 0 && row === 0) continue;
      if (row === 0 && pattern.excluded?.includes(k)) continue;
      if (pattern.skipped?.some(([i, j]) => i === k && j === row)) continue;
      const id = row === 0 ? `${pattern.id}:${k}` : `${pattern.id}:${k}.${row}`;
      const { name, suppressed } = before.get(id) ?? {};
      const copy: CadPartCopy = { id, pattern: pattern.id, ...(name && { name }), ...(suppressed && { suppressed }) };
      if (at) {
        const a = k * pattern.spacing;
        const b = second ? row * second.spacing : 0;
        const position = [...at.position] as [number, number, number];
        if (a) for (const c of [0, 1, 2]) position[c]! += a * dir1[c]!;
        if (b) for (const c of [0, 1, 2]) position[c]! += b * dir2[c]!;
        copy.placement = { position, rotation: at.rotation };
      }
      copies.push(copy);
    }
  return copies;
}

/**
 * Lays out every part pattern's copies from where its part now is, so they follow the part, its count and its spacing.
 * A part's other copies stay as they are, ahead of the pattern's.
 */
export function resolvePartPatterns(document: CadDocument): CadDocument {
  let changed = false;
  const supports = cadDrawnOnSupports(document);
  const parts = document.parts.map(part => {
    // A Remove's pattern repeats its cuts in the board it cuts, rather than making copies.
    if (part.remove || (!part.pattern && !part.copies?.some(copy => copy.pattern || copy.offset || copy.along || copy.mirror))) return part;
    const at = effectivePlacement(part, supports);
    // A transformed copy sits where its offset puts it from the part.
    const own = (part.copies ?? [])
      .filter(copy => !copy.pattern)
      .map(copy => {
        // Along a picked direction, the offset follows from where that face is now.
        const vector = copy.along && cadDirectionVector(document, copy.along);
        if (copy.along && vector)
          copy = {
            ...copy,
            offset: { position: vector.map(value => value * copy.along!.distance) as [number, number, number], rotation: [0, 0, 0, 1] },
          };
        if (copy.mirror) return copy;
        if (!copy.offset) return copy;
        const { placement: _placement, ...rest } = copy;
        if (!at) return rest;
        // Turned first, about a line through where the part is.
        const from = copy.turn ? turnAbout(at, copy.turn.about, copy.turn.axis, copy.turn.degrees) : at;
        const position = from.position.map((value, axis) => value + copy.offset!.position[axis]!) as [number, number, number];
        return { ...rest, placement: { position, rotation: from.rotation } };
      });
    const along = part.pattern?.direction ? cadDirectionVector(document, part.pattern.direction) : (part.pattern?.vector ?? null);
    const copies = [...own, ...(part.pattern ? patternCopies(part, part.pattern, at, along) : [])];
    if (JSON.stringify(copies) === JSON.stringify(part.copies ?? [])) return part;
    changed = true;
    const next: CadPart = { ...part, copies };
    if (!copies.length) delete next.copies;
    return next;
  });
  // Lay out pattern and transform copies first: a mirror must follow this edit's picked instance, not its old placement.
  const resolved = new Map<string, CadPartCopy>();
  const visiting = new Set<string>();
  const failed = new Set<string>();
  const resolve = (part: CadPart, copy: CadPartCopy): CadPartCopy | null => {
    const key = cadPartReference(part.id, copy.id);
    if (resolved.has(key)) return resolved.get(key)!;
    // Cyclic copy-face dependencies must not move on each regeneration.
    if (visiting.has(key) || failed.has(key)) return null;
    if (!copy.mirror) return copy;
    visiting.add(key);
    const on = copy.mirror.across;
    if ('partId' in on) {
      const support = cadMirrorFaceCopy({ ...document, parts }, cadPartReference(on.partId, on.copyId));
      if (support && !resolve(support.part, support.copy)) {
        failed.add(key);
        visiting.delete(key);
        return null;
      }
    }
    const current = {
      ...document,
      parts: parts.map(candidate => ({
        ...candidate,
        copies: candidate.copies?.map(c => resolved.get(cadPartReference(candidate.id, c.id)) ?? c),
      })),
    };
    const at = effectivePlacement(part, supports);
    const frame = at && cadMirrorPlaneFrame(current, copy.mirror);
    const next = frame && !('error' in frame) ? { ...copy, mirrored: true, placement: mirroredPlacement(at!, frame) } : copy;
    visiting.delete(key);
    resolved.set(key, next);
    return next;
  };
  const mirrored = parts.map(part => {
    const copies = part.copies?.map(copy => resolve(part, copy) ?? copy);
    if (JSON.stringify(copies) === JSON.stringify(part.copies)) return part;
    changed = true;
    return { ...part, copies };
  });
  // A Mirror › Add follows where its plane crosses the part, wherever either has moved.
  const placed = { ...document, parts: mirrored };
  const joined = mirrored.map(part => {
    if (!part.mirrorJoins?.length && !part.split) return part;
    const at = effectivePlacement(part, supports) ?? CAD_IDENTITY_PLACEMENT;
    const mirrorJoins = part.mirrorJoins?.map(({ line: _line, ...join }) => {
      const line = mirrorJoinLine(placed, at, join);
      return line ? { ...join, line } : join;
    });
    // A Split follows where its plane crosses the part, as a Mirror › Add does.
    const placedSplit = (given: CadPartSplit): CadPartSplit => {
      const { line: _line, ...plain } = given;
      const line = mirrorJoinLine(placed, at, { id: plain.id, across: plain.across, ...(plain.datum && { datum: plain.datum }) });
      // The part keeps the side behind the plane, against its normal, and the side in front is the new part: split by
      // the Right plane, the part keeps the side toward the Origin.
      return line ? { ...plain, line: { ...line, nx: -line.nx || 0, ny: -line.ny || 0 } } : plain;
    };
    const split = part.split && placedSplit(part.split);
    const moreSplits = part.moreSplits?.map(placedSplit);
    if (
      JSON.stringify(mirrorJoins) === JSON.stringify(part.mirrorJoins) &&
      JSON.stringify(split) === JSON.stringify(part.split) &&
      JSON.stringify(moreSplits) === JSON.stringify(part.moreSplits)
    )
      return part;
    changed = true;
    return { ...part, ...(mirrorJoins && { mirrorJoins }), ...(split && { split }), ...(moreSplits && { moreSplits }) };
  });
  const named = namedCopies(joined);
  return changed || named !== joined ? { ...document, parts: named } : document;
}

const kDefaultPartName = /^Part \d+$/;

/**
 * Copies of a part still called by its default name ("Part 1") are parts of their own, named as a new part is: the
 * next "Part N" nobody has, once, so the copies of a pattern are Part 2, Part 3 and on. Copies of a part given a name
 * of its own keep theirs ("Leg 2").
 */
function namedCopies(parts: CadPart[]): CadPart[] {
  if (!parts.some(part => kDefaultPartName.test(part.name) && part.copies?.some(copy => !copy.name))) return parts;
  const taken = new Set(parts.flatMap(part => [part.name, ...(part.copies ?? []).flatMap(copy => (copy.name ? [copy.name] : []))]));
  let n = 1;
  const next = () => {
    while (taken.has(`Part ${n}`)) n++;
    taken.add(`Part ${n}`);
    return `Part ${n}`;
  };
  return parts.map(part =>
    kDefaultPartName.test(part.name) && part.copies?.some(copy => !copy.name)
      ? { ...part, copies: part.copies.map(copy => (copy.name ? copy : { ...copy, name: next() })) }
      : part
  );
}

/** Sets a part's pattern, or removes it with `null`, and lays its copies out. */
export function setPartPattern(document: CadDocument, partId: string, pattern: Omit<CadPartPattern, 'id'> | null): CadDocument {
  return resolvePartPatterns({
    ...document,
    revision: document.revision + 1,
    parts: document.parts.map(part => {
      if (part.id !== partId) return part;
      if (!pattern) {
        const next = { ...part };
        delete next.pattern;
        return next;
      }
      const sameKind = !!pattern.circular === !!part.pattern?.circular;
      const excluded =
        'excluded' in pattern
          ? pattern.excluded?.length
            ? [...new Set(pattern.excluded)].filter(n => Number.isInteger(n) && n >= 1 && n < CAD_MAX_PART_PATTERN).sort((a, b) => a - b)
            : undefined
          : part.pattern?.excluded;
      const centered =
        'centered' in pattern ? (pattern.centered ? (true as const) : undefined) : sameKind ? part.pattern?.centered : undefined;
      const second =
        !pattern.circular && pattern.second
          ? (() => {
              const countExpression = pattern.second.countExpression?.trim();
              const spacingExpression = pattern.second.spacingExpression?.trim();
              return {
                vector: pattern.second.vector,
                count: pattern.second.count,
                spacing: pattern.second.spacing,
                ...(countExpression && { countExpression }),
                ...(spacingExpression && { spacingExpression }),
                ...(pattern.second.centered && { centered: true as const }),
              };
            })()
          : undefined;
      const sortedSkipped = !pattern.circular
        ? pattern.skipped
            ?.filter(
              (at): at is [number, number] =>
                Array.isArray(at) &&
                at.length === 2 &&
                Number.isInteger(at[0]) &&
                Number.isInteger(at[1]) &&
                at[0] >= 0 &&
                at[0] < CAD_MAX_PART_PATTERN &&
                at[1] >= 0 &&
                at[1] < CAD_MAX_PART_PATTERN
            )
            .sort((a, b) => a[0] - b[0] || a[1] - b[1])
        : undefined;
      const skipped = sortedSkipped?.length
        ? sortedSkipped.filter(
            (at, index) => index === 0 || at[0] !== sortedSkipped[index - 1]![0] || at[1] !== sortedSkipped[index - 1]![1]
          )
        : undefined;
      const { excluded: _excluded, centered: _centered, second: _second, skipped: _skipped, ...rest } = pattern;
      const next: CadPartPattern = {
        id: part.pattern?.id ?? newCadId(),
        ...rest,
        ...(excluded?.length && { excluded }),
        ...(centered && { centered }),
        ...(second && { second }),
        ...(skipped?.length && { skipped }),
      };
      if (!next.countExpression) delete next.countExpression;
      if (!next.spacingExpression) delete next.spacingExpression;
      return { ...part, pattern: next };
    }),
  });
}

/** Names one copy of a part, or gives it back the part's name with a number when `name` is empty. */
export function renamePartCopy(document: CadDocument, partId: string, copyId: string, name: string): CadDocument {
  return {
    ...document,
    revision: document.revision + 1,
    parts: document.parts.map(part =>
      part.id !== partId
        ? part
        : {
            ...part,
            copies: part.copies?.map(copy => {
              if (copy.id !== copyId) return copy;
              const next: CadPartCopy = { ...copy, name: name.trim() };
              if (!next.name) delete next.name;
              return next;
            }),
          }
    ),
  };
}

/** Adds a mirror image of a part across a plane or a face; its placement follows from both. */
export function addPartMirror(
  document: CadDocument,
  partId: string,
  across: NonNullable<CadPartCopy['mirror']>
): { document: CadDocument; id: string } {
  const id = newCadId();
  const copy: CadPartCopy = { id, mirrored: true, mirror: across.datum ? across : { across: across.across } };
  const next = {
    ...document,
    revision: document.revision + 1,
    parts: document.parts.map(part =>
      part.id === partId ? { ...part, copies: [...(part.copies ?? []), numberedCadCopy(part, copy)] } : part
    ),
  };
  return { document: resolvePartPatterns(next), id };
}

/**
 * Where a Mirror › Add's plane crosses the sketch plane of a part placed `at`, in the sketch's coordinates, or none when
 * the plane can't be found or doesn't stand across the sketch plane.
 */
function mirrorJoinLine(document: CadDocument, at: CadPlacement, join: CadMirrorJoin): CadMirrorJoin['line'] | undefined {
  const frame = cadMirrorPlaneFrame(document, join.datum ? { across: join.across, datum: join.datum } : { across: join.across });
  if (!frame || 'error' in frame) return undefined;
  const back = [-at.rotation[0], -at.rotation[1], -at.rotation[2], at.rotation[3]];
  const normal = rotateVector(back, frame.normal);
  const across = Math.hypot(normal[0], normal[1]);
  if (Math.abs(normal[2]) > 1e-6 || across < 1e-9) return undefined;
  const origin = rotateVector(back, [0, 1, 2].map(axis => frame.origin[axis]! - at.position[axis]!) as [number, number, number]);
  const tidy = (value: number) => Math.round(value * 1e9) / 1e9;
  return { x: tidy(origin[0]), y: tidy(origin[1]), nx: tidy(normal[0] / across), ny: tidy(normal[1] / across) };
}
