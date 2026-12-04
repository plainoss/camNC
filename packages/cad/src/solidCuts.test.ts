import { describe, expect, it } from 'vitest';
import { applyPartCuts } from './cutParts';
import { createPlateDocument } from './document';
import { evaluateCadPart } from './geometry';
import type { CadDocument, CadPart } from './types';

/** Two 60 × 40 boards 20 thick; the second turned `degrees` about the vertical through (70, 40). */
function boards(degrees: number, boolean = true): CadDocument {
  const plate = createPlateDocument({ width: 60, height: 40, thickness: 20 });
  const half = (degrees * Math.PI) / 360;
  const a: CadPart = { ...plate.parts[0]!, id: 'a', name: 'Part 1', placement: { position: [0, 0, 0], rotation: [0, 0, 0, 1] } };
  // Turned about (70, 40): its corner at (40, 20) goes where the turn takes it.
  const c = Math.cos(2 * half),
    s = Math.sin(2 * half);
  const corner = [70 + (40 - 70) * c - (20 - 40) * s, 40 + (40 - 70) * s + (20 - 40) * c, 0] as [number, number, number];
  const b: CadPart = {
    ...plate.parts[0]!,
    id: 'b',
    name: 'Part 2',
    placement: { position: corner, rotation: [0, 0, Math.sin(half), Math.cos(half)] },
  };
  return {
    ...plate,
    parts: [a, b],
    partCuts: [{ id: 'cut', tools: ['b'], targets: ['a'], clearance: 0, ...(boolean && { operation: 'subtract' as const }) }],
  };
}

describe('a tool turned out of square with its target', () => {
  it('is taken out by a Boolean subtract with the solid kernel, where it sits in the target', () => {
    const document = boards(30);
    const { parts, diagnostics } = applyPartCuts(
      document,
      document.parts.map(part => evaluateCadPart(part).part!)
    );
    expect(diagnostics).toEqual([]);
    const target = parts.find(part => part.partId === 'a')!;
    expect(target.cuts ?? []).toEqual([]);
    expect(target.solidCuts).toHaveLength(1);
    const { placement } = target.solidCuts![0]!;
    expect(placement.rotation[2]).toBeCloseTo(Math.sin(Math.PI / 12), 9);
  });

  it('is still refused by Cut parts, which makes cuts to machine', () => {
    const document = boards(30, false);
    const { parts, diagnostics } = applyPartCuts(
      document,
      document.parts.map(part => evaluateCadPart(part).part!)
    );
    expect(parts.find(part => part.partId === 'a')!.solidCuts).toBeUndefined();
    expect(diagnostics.map(d => d.message).join(' ')).toMatch(/isn't square/);
  });
});
