import { describe, expect, it } from 'vitest';
import {
  addPartJoint,
  assemblyReport,
  createCadDocument,
  createPlateDocument,
  parseCadDocument,
  pointInPolygon,
  solveCadDocument,
  type CadDocument,
  type CadPart,
  type CadPartJoint,
  type EvaluatedCadPart,
} from './index';

const quarterY: [number, number, number, number] = [0, Math.SQRT1_2, 0, Math.SQRT1_2];
const plate = (
  name: string,
  width: number,
  height: number,
  thickness: number,
  position: [number, number, number],
  rotation = [0, 0, 0, 1]
) => ({
  ...createPlateDocument({ width, height, thickness }).parts[0]!,
  name,
  placement: { position, rotation: rotation as [number, number, number, number] },
});

/**
 * A shelf lying flat, 300 × 200 × 18 at x 0–300, z 100–118, ending against an upright side 18 thick at x 300–318. The
 * side's sketch x runs down world z, so its sketch frame is x 282–300 for the shelf's height, y 0–200 across.
 */
function shelfAndSide(shelfLength = 300): { document: CadDocument; shelf: CadPart; side: CadPart } {
  const shelf = plate('Shelf', shelfLength, 200, 18, [0, 0, 100]);
  const side = plate('Side', 400, 200, 18, [300, 0, 400], quarterY);
  return { document: { ...createCadDocument(), parts: [shelf, side] }, shelf, side };
}

const solve = async (document: CadDocument) => {
  const solved = await solveCadDocument(document);
  const byName = (name: string) => solved.parts.find(part => part.name === name)!;
  return { solved, shelf: byName('Shelf'), side: byName('Side') };
};
const xs = (part: EvaluatedCadPart) => part.outline.map(p => p.x);

describe('Joint step', () => {
  it('draws through tabs into the shelf and cuts matching slots through the side', async () => {
    const { document, shelf, side } = shelfAndSide();
    const joined = addPartJoint(document, [shelf.id], [side.id], { style: 'tabs' }, { value: 0.1 }).document;
    const { solved, shelf: tenon, side: mortise } = await solve(joined);
    expect(solved.diagnostics.filter(d => d.severity === 'warning')).toEqual([]);
    // 200 mm edge: two tabs, 10 mm shoulders, tabs and gap equal: (200 − 20) / 3 = 60 mm each.
    expect(Math.max(...xs(tenon))).toBeCloseTo(318);
    const tips = tenon.outline
      .filter(p => Math.abs(p.x - 318) < 1e-6)
      .map(p => p.y)
      .sort((a, b) => a - b);
    expect(tips).toEqual([10, 70, 130, 190].map(value => expect.closeTo(value, 6)));
    expect(mortise.cuts).toHaveLength(2);
    for (const cut of mortise.cuts!) {
      expect(cut.through).toBe(true);
      // The shelf's thickness and a tab's width, each grown by the clearance on both sides.
      expect(cut.opening!.x1 - cut.opening!.x0).toBeCloseTo(18.2);
      expect(cut.opening!.y1 - cut.opening!.y0).toBeCloseTo(60.2);
    }
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
  });

  it('puts bones in the slot corners and at each tab root when a bit is given', async () => {
    const { document, shelf, side } = shelfAndSide();
    const joined = addPartJoint(document, [shelf.id], [side.id], { style: 'tabs', count: 1 }, { value: 0.1 }, { diameter: 6 }).document;
    const { shelf: tenon, side: mortise } = await solve(joined);
    expect(mortise.cuts).toHaveLength(1);
    expect(mortise.cuts![0]!.outline.length).toBeGreaterThan(4);
    // Each tab root gets a bone: the bit reaches the corner, cutting a little into the shoulder.
    expect(Math.min(...tenon.outline.filter(p => p.x < 300 && p.x > 290).map(p => p.x))).toBeLessThan(299.5);
    // The tab stays full width where it sits in the slot.
    expect(pointInPolygon({ x: 305, y: 10.5 }, tenon.outline)).toBe(true);
    expect(pointInPolygon({ x: 305, y: 189.5 }, tenon.outline)).toBe(true);
  });

  it('keeps the bones at the tab roots when short tabs leave less room than two bones would take', async () => {
    const { document, shelf, side } = shelfAndSide();
    const joint = { style: 'tabs', count: 1, depth: 3 } as const;
    const joined = addPartJoint(document, [shelf.id], [side.id], joint, { value: 0.1 }, { diameter: 3.175 }).document;
    const { solved, shelf: tenon } = await solve(joined);
    expect(solved.diagnostics.filter(d => d.code === 'corner-relief-skipped')).toEqual([]);
    expect(Math.max(...xs(tenon))).toBeCloseTo(303);
    // Each root's bone reaches past the corner into the shoulder.
    expect(Math.min(...tenon.outline.filter(p => p.x < 300 && p.x > 297).map(p => p.x))).toBeLessThan(299.6);
    expect(pointInPolygon({ x: 301.5, y: 100 }, tenon.outline)).toBe(true);
  });

  it('cuts a shelf drawn running into the side back to its face before adding the tabs', async () => {
    const { document, shelf, side } = shelfAndSide(309);
    const joined = addPartJoint(document, [shelf.id], [side.id], { style: 'tabs', count: 1 }, { value: 0 }).document;
    const { solved, shelf: tenon, side: mortise } = await solve(joined);
    expect(solved.diagnostics.filter(d => d.severity === 'warning')).toEqual([]);
    const ends = tenon.outline.filter(p => p.x > 299.999).map(p => p.x);
    expect(new Set(ends.map(x => Math.round(x)))).toEqual(new Set([300, 318]));
    expect(pointInPolygon({ x: 305, y: 5 }, tenon.outline)).toBe(false);
    expect(mortise.cuts).toHaveLength(1);
  });

  it.each<[CadPartJoint['style'], number, boolean]>([
    ['tenon', 12, false],
    ['flush', 12, false],
    ['housed', 12, false],
  ])('makes a %s with a blind mortise from the face the shelf meets', async (style, depth, through) => {
    const { document, shelf, side } = shelfAndSide();
    const joined = addPartJoint(document, [shelf.id], [side.id], { style }, { value: 0.1 }, { diameter: 6 }).document;
    const { solved, shelf: tenon, side: mortise } = await solve(joined);
    expect(solved.diagnostics.filter(d => d.severity === 'warning')).toEqual([]);
    // Two thirds of the side's 18 mm.
    expect(Math.max(...xs(tenon))).toBeCloseTo(300 + depth);
    const deepest = mortise.cuts!.reduce((a, b) => (a.to > b.to ? a : b));
    expect(deepest.through).toBe(through);
    expect(deepest.side).toBe('underside');
    expect(deepest.to).toBeCloseTo(depth + 1 + 0.1);
    if (style === 'flush') {
      const pocket = tenon.cuts!.find(cut => cut.id.includes(':flush:'))!;
      expect(pocket).toMatchObject({ side: 'top', to: 9 });
      // Only the lower half of the shelf's thickness goes in.
      expect(deepest.opening!.x1 - deepest.opening!.x0).toBeCloseTo(9.2);
    }
    if (style === 'housed') {
      expect(mortise.cuts).toHaveLength(2);
      const housing = mortise.cuts!.find(cut => cut !== deepest)!;
      expect(housing.to).toBeCloseTo(3.1);
      expect(housing.opening!.y1 - housing.opening!.y0).toBeCloseTo(200);
    }
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
  });

  it('joins every copy of a shelf, and warns when the side would need mortises in both faces', async () => {
    const { document, shelf, side } = shelfAndSide();
    const left = plate('Shelf', 300, 200, 18, [-318, 0, 200]);
    const both = { ...document, parts: [shelf, side, { ...left, name: 'Left shelf' }] };
    // The left shelf meets the side's other face, at x 318.
    both.parts[2]!.placement!.position = [318, 0, 200];
    const joined = addPartJoint(both, [shelf.id, both.parts[2]!.id], [side.id], { style: 'tenon' }, { value: 0.1 }).document;
    const { solved } = await solve(joined);
    expect(solved.diagnostics).toContainEqual(expect.objectContaining({ code: 'joint-two-faces' }));
  });

  it('joins each copy of a shelf to the side, and every copy of the side the shelves reach', async () => {
    const { document, shelf, side } = shelfAndSide();
    const copies = [150, 250].map(z => ({
      id: `shelf-${z}`,
      placement: { position: [0, 0, z] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number] },
    }));
    const shelves = { ...shelf, copies };
    const joined = addPartJoint(
      { ...document, parts: [shelves, side] },
      [shelf.id],
      [side.id],
      { style: 'tabs', count: 1 },
      { value: 0 }
    ).document;
    const { solved, side: mortise } = await solve(joined);
    expect(solved.diagnostics.filter(d => d.severity === 'warning')).toEqual([]);
    expect(mortise.cuts).toHaveLength(3);
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
  });

  it('says so when the parts do not meet end-on', async () => {
    const { document, shelf, side } = shelfAndSide(250);
    const joined = addPartJoint(document, [shelf.id], [side.id], { style: 'tabs' }, { value: 0.1 }).document;
    const { solved } = await solve(joined);
    expect(solved.diagnostics).toContainEqual(expect.objectContaining({ code: 'joint-unresolved' }));
  });

  it('saves and loads a joint, and refuses invalid settings', () => {
    const { document, shelf, side } = shelfAndSide();
    const joined = addPartJoint(document, [shelf.id], [side.id], { style: 'housed', count: 2, housing: 4 }, { value: 0.1 }).document;
    expect(parseCadDocument(JSON.parse(JSON.stringify(joined))).partCuts![0]!.joint).toEqual({ style: 'housed', count: 2, housing: 4 });
    const broken = structuredClone(joined);
    (broken.partCuts![0]!.joint as { style: string }).style = 'dovetail';
    expect(() => parseCadDocument(broken)).toThrow();
    expect(() => addPartJoint(document, [shelf.id], [side.id], { style: 'tabs', count: 0 }, { value: 0 })).toThrow();
  });
});
