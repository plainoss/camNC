import { describe, expect, it } from 'vitest';
import { createPlateDocument } from './document';
import { cadSideFaces, draftedSolid, removeDraft, setDraft } from './drafts';
import { resolveDrawnPlacements } from './drawnOn';
import { evaluateCadPart } from './geometry';
import type { CadDocument } from './types';

/** A 40 × 20 block, 100 high, on the top plane, with a Draft on its +x face about the top plane. */
function block(degrees = 3) {
  const plate = createPlateDocument({ width: 40, height: 20, thickness: 100 });
  const part = { ...plate.parts[0]!, drawnOn: { on: { plane: 'top' as const }, offset: 0 } };
  const right = cadSideFaces(part, evaluateCadPart(part).part!).find(face => face.normal[0] > 0.99)!;
  const document: CadDocument = { ...plate, parts: [part] };
  return setDraft(document, part.id, { id: 'd', neutral: { on: { plane: 'top' } }, faces: [right.edge!], degrees });
}

describe('a Draft step', () => {
  it('turns a face about where it crosses the neutral plane, so the part narrows along its normal', () => {
    const document = resolveDrawnPlacements(block()).document;
    const part = document.parts[0]!;
    expect(part.drafts![0]!.plane).toEqual({ origin: [0, 0, 0], normal: [0, 0, 1] });
    const evaluated = evaluateCadPart(part).part!;
    const tilted = evaluated.convex!.find(plane => plane.normal[0] > 0.9)!;
    const t = (3 * Math.PI) / 180;
    expect(tilted.normal[0]).toBeCloseTo(Math.cos(t), 9);
    expect(tilted.normal[2]).toBeCloseTo(Math.sin(t), 9);
    // Still 40 wide on the neutral plane, narrower above it.
    expect(tilted.offset).toBeCloseTo(40 * Math.cos(t), 9);
  });

  it('says why when its part isn’t convex or its neutral plane is gone, and comes off when deleted', () => {
    const document = resolveDrawnPlacements(block()).document;
    const part = document.parts[0]!;
    const { plane: _plane, ...unplaced } = part.drafts![0]!;
    const result = draftedSolid({ ...part, drafts: [unplaced] }, evaluateCadPart(part).part!);
    expect(result).toHaveProperty('problem.message', expect.stringMatching(/neutral plane is gone/));
    const holed = {
      ...evaluateCadPart(part).part!,
      holes: [
        [
          { x: 5, y: 5 },
          { x: 6, y: 5 },
          { x: 6, y: 6 },
        ],
      ],
    };
    expect(draftedSolid(part, holed)).toHaveProperty('problem.message', expect.stringMatching(/without holes/));
    expect(removeDraft(document, part.id, 'd').parts[0]!.drafts).toBeUndefined();
  });
});
