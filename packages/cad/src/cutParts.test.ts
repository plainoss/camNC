import { describe, expect, it } from 'vitest';
import { updatePartCut, withPartCuts } from './cutParts';
import {
  cadStepReport,
  cadVariableProblems,
  removeCadVariable,
  addCircle,
  polygonArea,
  addLine,
  createCadPart,
  addPartCut,
  addPartJoint,
  assemblyReport,
  createCadDocument,
  createPlateDocument,
  evaluateCadPart,
  parseCadDocument,
  removePartCut,
  renamePartCopy,
  setPartPattern,
  cadPartsToCut,
  setCadVariable,
  solveCadDocument,
  type CadDimension,
  type CadDocument,
  type CadPart,
  type CadPartCut,
  type CadPartJoint,
  type EvaluatedCadCut,
} from './index';

const kStanding = [0, -Math.SQRT1_2, 0, Math.SQRT1_2] as [number, number, number, number];
/** A panel whose sketch width and height follow expressions, placed with a typed x and z. */
function panel(name: string, width: string, height: string, x: string, z: string, standing: boolean): CadPart {
  const part = { ...createPlateDocument({ width: 100, height: 100, thickness: 18 }).parts[0]!, name, thicknessExpression: 'board' };
  const dimension = (label: string) => part.sketch.constraints.find((c): c is CadDimension => c.label === label && 'value' in c)!;
  dimension('Width').expression = width;
  dimension('Height').expression = height;
  part.placement = {
    position: [0, 0, 0],
    rotation: standing ? kStanding : [0, 0, 0, 1],
    positionExpressions: [x, null, z],
  };
  return part;
}
const variables = async (document: CadDocument, values: Record<string, string>) => {
  for (const [name, expression] of Object.entries(values)) {
    const result = setCadVariable(document, { id: document.variables?.find(v => v.name === name)?.id, name, expression });
    if ('error' in result) throw new Error(result.error);
    document = result.document;
  }
  return solveCadDocument(document);
};
/** Two sides `height` high and `depth` deep, and a shelf 20 mm shallower reaching `housing` into each, housed with `fit` to spare. */
function carcass(): CadDocument {
  const document: CadDocument = {
    ...createCadDocument(),
    parts: [
      panel('Left', 'height', 'depth', 'board', '0', true),
      panel('Right', 'height', 'depth', 'width', '0', true),
      panel('Shelf', 'width - 2*board + 2*housing', 'depth - 20', 'board - housing', 'height/2', false),
    ],
  };
  const [left, right, shelf] = document.parts.map(part => part.id);
  return addPartCut(document, [shelf!], [left!, right!], { value: 0.2, expression: 'fit' }).document;
}
const housing = (parts: { partId: string; cuts?: EvaluatedCadCut[] }[], partId: string) => {
  const cut = parts.find(part => part.partId === partId)!.cuts![0]!;
  const xs = cut.outline.map(p => p.x),
    ys = cut.outline.map(p => p.y);
  return { depth: cut.to - cut.from, across: Math.max(...xs) - Math.min(...xs), along: Math.max(...ys) - Math.min(...ys), side: cut.side };
};

describe('a shelf housed in two sides', () => {
  it('cuts each side where the shelf reaches in, with the clearance around it, and stays right as width and board change', async () => {
    let document = carcass();
    const changes: Record<string, string>[] = [
      { height: '720mm', depth: '300mm', width: '600mm', board: '18mm', housing: '8mm', fit: '0.2mm' },
      { width: '900mm', board: '19mm', fit: '0.3mm' },
    ];
    for (const values of changes) {
      const solved = await variables(document, values);
      document = solved.document;
      const [left, right] = document.parts.map(part => part.id);
      const board = values.board === '19mm' ? 19 : 18,
        fit = values.fit === '0.3mm' ? 0.3 : 0.2;
      for (const side of [left!, right!]) {
        const cut = housing(solved.parts, side);
        // As deep as the shelf reaches in plus the fit. Across the shelf's thickness, the fit on both sides; along its
        // depth, open at the front and the fit at the back.
        expect(cut.depth).toBeCloseTo(8 + fit, 6);
        expect(cut.across).toBeCloseTo(board + 2 * fit, 6);
        expect(cut.along).toBeCloseTo(280 + fit, 6);
      }
      expect(solved.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
      expect(assemblyReport(document, solved.parts)!.collisions).toEqual([]);
    }
    expect(parseCadDocument(JSON.parse(JSON.stringify(document)))).toEqual(document);
  });

  it('houses a mirrored side on its own inner face, in assembly and CAM', async () => {
    const document = carcass();
    const [left, right, shelf] = document.parts;
    left!.copies = [
      {
        id: 'right',
        name: 'Right',
        mirrored: true,
        placement: { ...right!.placement!, positionExpressions: ['width', null, 'height'] },
      },
    ];
    document.parts = [left!, shelf!];
    document.partCuts![0]!.targets = [left!.id];
    const solved = await variables(document, {
      height: '720mm',
      depth: '300mm',
      width: '600mm',
      board: '18mm',
      housing: '8mm',
      fit: '0.2mm',
    });
    const side = solved.parts[0]!;
    expect(side.cuts).toHaveLength(1);
    expect(side.cuts![0]!.side).toBe('underside');
    expect(side.cuts![0]!.opening!.x0).toBeCloseTo(359.8, 6);
    expect(side.cuts![0]!.opening!.x1).toBeCloseTo(378.2, 6);
    expect(side.copyCuts?.right).toHaveLength(1);
    expect(side.copyCuts!.right![0]!.side).toBe('top');
    expect(side.copyCuts!.right![0]!.opening!.x0).toBeCloseTo(341.8, 6);
    expect(side.copyCuts!.right![0]!.opening!.x1).toBeCloseTo(360.2, 6);
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
    expect(withPartCuts(solved.document, evaluateCadPart(solved.document.parts[0]!).part!)).toEqual(side);
    const pieces = cadPartsToCut(solved.document, solved.parts).filter(
      entry => entry.names.includes('Left') || entry.names.includes('Right')
    );
    expect(pieces.map(entry => entry.names)).toEqual([['Left'], ['Right']]);
    expect(pieces.map(entry => entry.part.cuts?.length)).toEqual([1, 1]);
    expect(pieces.map(entry => entry.part.cuts![0]!.side)).toEqual(['underside', 'top']);
    expect(pieces[1]!.part.cuts![0]!.opening!.x0).toBeCloseTo(-360.2, 6);
  });

  it('keeps own cuts on unreached copies and groups copies by their cuts', async () => {
    const document = carcass();
    const left = document.parts[0]!;
    left.copies = [
      { id: 'same', placement: { ...left.placement! } },
      { id: 'away', placement: { position: [2000, 0, 0], rotation: kStanding } },
      { id: 'away2', placement: { position: [3000, 0, 0], rotation: kStanding } },
    ];
    const solved = await variables(document, {
      height: '720mm',
      depth: '300mm',
      width: '600mm',
      board: '18mm',
      housing: '8mm',
      fit: '0.2mm',
    });
    const side = solved.parts[0]!;
    expect(side.copyCuts).toEqual({ away: [], away2: [] });
    const pieces = cadPartsToCut(solved.document, [side]);
    expect(pieces.map(entry => entry.names)).toEqual([
      ['Left', 'Left 2'],
      ['Left 3', 'Left 4'],
    ]);
    expect(pieces.map(entry => entry.part.cuts?.length ?? 0)).toEqual([1, 0]);
    const own: EvaluatedCadCut = { ...side.cuts![0]!, id: 'feature', regionId: 'feature' };
    const profile = { ...evaluateCadPart(solved.document.parts[0]!).part!, cuts: [own] };
    const cut = withPartCuts(solved.document, profile);
    expect(cut.copyCuts?.away).toEqual([own]);
    expect(cut.copyCuts?.away2).toEqual([own]);
  });

  it('cuts patterned targets at their placements even when the original is out of reach', async () => {
    let document = carcass();
    const left = document.parts[0]!;
    left.placement!.positionExpressions = ['board - 1000mm', null, '0'];
    document = setPartPattern(document, left.id, { axis: 'x', count: 3, spacing: 1000 });
    const solved = await variables(document, {
      height: '720mm',
      depth: '300mm',
      width: '600mm',
      board: '18mm',
      housing: '8mm',
      fit: '0.2mm',
    });
    const side = solved.parts[0]!;
    const [reached, away] = solved.document.parts[0]!.copies!;
    expect(side.cuts).toBeUndefined();
    expect(side.copyCuts?.[reached!.id]).toHaveLength(1);
    expect(side.copyCuts?.[away!.id]).toBeUndefined();
    expect(side.copyCuts![reached!.id]![0]!.id).toBe(`cut-parts:${document.partCuts![0]!.id}:${document.parts[2]!.id}`);
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
    expect(cadPartsToCut(solved.document, [side]).map(entry => entry.names)).toEqual([['Left', 'Left 3'], ['Left 2']]);
  });

  it('cuts nothing where the shelf doesn’t reach, without a warning when it reaches nowhere', async () => {
    let document = carcass();
    // A shelf narrower than the gap, set 1 mm in from the left side, reaches neither side.
    document.parts[2]!.placement!.positionExpressions = ['board + 1mm', null, 'height/2'];
    document.parts[2]!.sketch.constraints.find((c): c is CadDimension => c.label === 'Width' && 'value' in c)!.expression =
      'width - 2*board - 2mm';
    const solved = await variables(document, {
      height: '720mm',
      depth: '300mm',
      width: '600mm',
      board: '18mm',
      housing: '8mm',
      fit: '0.2mm',
    });
    expect(solved.parts.find(part => part.partId === solved.document.parts[0]!.id)!.cuts).toBeUndefined();
    // A Subtract whose tools miss its targets is still made: they're only used up.
    expect(solved.diagnostics.filter(d => d.code === 'part-cut-unresolved')).toEqual([]);
    document = removePartCut(solved.document, solved.document.partCuts![0]!.id);
    expect(document.partCuts).toBeUndefined();
  });

  it('leaves out a shelf with a hole where it reaches in, rather than cutting it as a block', async () => {
    const values = { height: '720mm', depth: '300mm', width: '600mm', board: '18mm', housing: '8mm', fit: '0.2mm' };
    const holed = (x: number) => {
      const document = carcass();
      const shelf = document.parts[2]!;
      shelf.sketch = addCircle(shelf.sketch, { x, y: 140, radius: 2 });
      return variables(document, values);
    };
    // A hole in the middle of the shelf is nowhere near either side, so both are housed.
    const middle = await holed(290);
    expect(middle.parts.slice(0, 2).map(part => part.cuts?.length)).toEqual([1, 1]);
    // One in the 8 mm that reaches into the left side leaves that side uncut, and says why.
    const end = await holed(4);
    expect(end.parts.slice(0, 2).map(part => part.cuts?.length)).toEqual([undefined, 1]);
    expect(end.diagnostics.map(d => d.message)).toContain(
      "Shelf isn't square-cornered and straight-sided where it reaches into Left, so it can't be cut from it yet."
    );
  });
});

describe('shelves patterned up the carcass', () => {
  it('uses only the named copy, keeps plain part tools, and warns when the copy is gone', async () => {
    let document = carcass();
    const shelf = document.parts[2]!.id;
    document.parts[2]!.placement!.positionExpressions = ['board - housing', null, 'height - 620mm'];
    document = setPartPattern(document, shelf, { axis: 'z', count: 3, spacing: 150 });
    const middle = document.parts[2]!.copies![0]!.id;
    document = renamePartCopy(document, shelf, middle, 'Middle shelf');
    const step = document.partCuts![0]!;
    step.tools = [`${shelf}:${middle}`];
    const solved = await variables(document, {
      height: '720mm',
      depth: '300mm',
      width: '600mm',
      board: '18mm',
      housing: '8mm',
      fit: '0.2mm',
    });
    expect(solved.document.partCuts![0]!.tools).toEqual(step.tools);
    expect(parseCadDocument(JSON.parse(JSON.stringify(solved.document)))).toEqual(solved.document);
    for (const side of solved.parts.slice(0, 2)) {
      expect(side.cuts).toHaveLength(1);
      const cut = side.cuts![0]!;
      expect(cut.id).toBe(`cut-parts:${step.id}:${shelf}:${middle}`);
      expect(cut.opening!.x0).toBeCloseTo(249.8, 6);
      expect(cut.opening!.x1).toBeCloseTo(268.2, 6);
      const source = solved.document.parts.find(part => part.id === side.partId)!;
      expect(withPartCuts(solved.document, evaluateCadPart(source).part!).cuts).toEqual(side.cuts);
    }
    const report = cadStepReport(solved.document, solved.parts).find(entry => entry.kind === 'partCut');
    expect(report?.kind === 'partCut' && report.tools).toEqual(['Middle shelf']);
    expect(report?.kind === 'partCut' && report.cuts.map(cut => cut.tool)).toEqual(['Middle shelf', 'Middle shelf']);
    expect(solved.diagnostics.filter(d => d.code === 'part-cut-unresolved')).toEqual([]);

    const plain = await solveCadDocument({ ...solved.document, partCuts: [{ ...step, tools: [shelf] }] });
    for (const side of plain.parts.slice(0, 2)) expect(side.cuts).toHaveLength(3);

    const removed = await solveCadDocument(setPartPattern(solved.document, shelf, null));
    const removedReport = cadStepReport(removed.document, removed.parts).find(entry => entry.kind === 'partCut');
    expect(removedReport?.kind === 'partCut' && removedReport.tools).toEqual(['a copy of Shelf that is gone']);
    for (const side of removed.parts.slice(0, 2)) expect(side.cuts ?? []).toEqual([]);
    expect(removed.diagnostics).toContainEqual({
      code: 'part-cut-unresolved',
      severity: 'warning',
      message: expect.stringContaining('Shelf'),
    });
  });

  it('lays out as many shelves as the count says, each housed in both sides, and follows the count and spacing', async () => {
    let document = carcass();
    const shelf = document.parts[2]!.id;
    document.parts[2]!.placement!.positionExpressions = ['board - housing', null, 'height - 620mm'];
    document = setPartPattern(document, shelf, { axis: 'z', count: 2, countExpression: 'shelves', spacing: 0, spacingExpression: 'gap' });
    const values = { height: '720mm', depth: '300mm', width: '600mm', board: '18mm', housing: '8mm', fit: '0.2mm' };
    for (const [shelves, gap] of [
      [3, 150],
      [4, 120],
    ] as const) {
      const solved = await variables(document, { ...values, shelves: `${shelves}`, gap: `${gap}mm` });
      document = solved.document;
      const copies = document.parts[2]!.copies!;
      expect(copies).toHaveLength(shelves - 1);
      expect(copies.map(copy => copy.placement!.position[2])).toEqual(Array.from({ length: shelves - 1 }, (_, i) => 100 + (i + 1) * gap));
      for (const side of solved.parts.slice(0, 2)) expect(side.cuts).toHaveLength(shelves);
      expect(solved.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    }
    // A copy can have a name of its own, which CAM cuts it by, and it keeps it as the pattern lays it out again.
    const second = document.parts[2]!.copies![0]!.id;
    document = renamePartCopy(document, shelf, second, 'Middle shelf');
    const solved = await variables(document, { gap: '110mm' });
    const names = cadPartsToCut(solved.document, solved.parts).find(entry => entry.part.partId === shelf)!.names;
    expect(names).toEqual(['Shelf', 'Middle shelf', 'Shelf 3', 'Shelf 4']);
    expect(parseCadDocument(JSON.parse(JSON.stringify(solved.document)))).toEqual(solved.document);
  });
});

/** A flat part with this outline, its underside `z` up. */
function outlined(name: string, outline: [number, number][], z: number): CadPart {
  const part = {
    ...createCadPart(name, 18),
    placement: { position: [0, 0, z] as [number, number, number], rotation: [0, 0, 0, 1] as [number, number, number, number] },
  };
  outline.forEach(([x1, y1], i) => {
    const [x2, y2] = outline[(i + 1) % outline.length]!;
    part.sketch = addLine(part.sketch, { x1, y1, x2, y2 });
  });
  return part;
}
const kEps = 1e-6;
const boxes = (cuts: EvaluatedCadCut[] | undefined) =>
  (cuts ?? []).map(cut => {
    const xs = cut.outline.map(p => p.x),
      ys = cut.outline.map(p => p.y);
    return { x: [Math.min(...xs), Math.max(...xs)], y: [Math.min(...ys), Math.max(...ys)], depth: cut.to - cut.from, side: cut.side };
  });

describe('tools that only fill part of where they reach', () => {
  const leg = () =>
    outlined(
      'Leg',
      [
        [0, 0],
        [100, 0],
        [100, 100],
        [0, 100],
      ],
      0
    );
  const cut = async (tool: CadPart) => {
    const target = leg();
    const document = addPartCut({ ...createCadDocument(), parts: [target, tool] }, [tool.id], [target.id], { value: 0.5 }).document;
    const solved = await solveCadDocument(document);
    const report = cadStepReport(solved.document, solved.parts).find(step => step.kind === 'partCut');
    const named = report?.kind === 'partCut' ? report.cuts.map(c => c.tool) : [];
    return {
      named,
      cuts: boxes(solved.parts.find(part => part.partId === target.id)!.cuts),
      messages: solved.diagnostics.filter(d => d.code === 'part-cut-unresolved').map(d => d.message),
    };
  };

  it('uses the mirrored shape at the selected copy placement', async () => {
    const target = leg();
    const tool = outlined(
      'Rail',
      [
        [10, 20],
        [30, 20],
        [30, 40],
        [10, 40],
      ],
      10
    );
    tool.copies = [{ id: 'mirror', mirrored: true, placement: { position: [80, 0, 10], rotation: [0, 0, 0, 1] } }];
    const document = addPartCut({ ...createCadDocument(), parts: [target, tool] }, [`${tool.id}:mirror`], [target.id], {
      value: 0.5,
    }).document;
    const solved = await solveCadDocument(document);
    expect(boxes(solved.parts[0]!.cuts)).toEqual([{ x: [49.5, 70.5], y: [19.5, 40.5], depth: 8.5, side: 'top' }]);
    expect(withPartCuts(solved.document, evaluateCadPart(target).part!).cuts).toEqual(solved.parts[0]!.cuts);
    expect(solved.diagnostics.filter(d => d.code === 'part-cut-unresolved')).toEqual([]);
  });

  it('cuts only the tenon of a shouldered rail, with the clearance round it', async () => {
    // A rail lying across the leg's edge, 8 mm down into it, with a 30 mm tenon 20 mm wide; its shoulders stay outside.
    const rail = outlined(
      'Rail',
      [
        [100, 20],
        [200, 20],
        [200, 80],
        [100, 80],
        [100, 60],
        [70, 60],
        [70, 40],
        [100, 40],
      ],
      10
    );
    const { cuts, messages } = await cut(rail);
    expect(messages).toEqual([]);
    expect(cuts).toEqual([{ x: [69.5, 100], y: [39.5, 60.5], depth: 8.5, side: 'top' }]);
  });

  it('cuts only the tenon of a relieved shouldered rail and keeps its bones', async () => {
    const rail = outlined(
      'Rail',
      [
        [100, 20],
        [200, 20],
        [200, 80],
        [100, 80],
        [100, 60],
        [70, 60],
        [70, 40],
        [100, 40],
      ],
      10
    );
    const target = leg();
    const document = addPartCut({ ...createCadDocument(), parts: [target, rail] }, [rail.id], [target.id], { value: 0.5 }).document;
    const plain = await solveCadDocument(document);
    rail.cornerRelief = { diameter: 6 };
    const solved = await solveCadDocument(document);
    expect(solved.parts[1]!.outline.length).toBeGreaterThan(plain.parts[1]!.outline.length);
    expect(solved.parts[1]!.outline).not.toEqual(plain.parts[1]!.outline);
    expect(solved.parts[0]!.cuts).toEqual(plain.parts[0]!.cuts);
    expect(boxes(solved.parts[0]!.cuts)).toEqual([{ x: [69.5, 100], y: [39.5, 60.5], depth: 8.5, side: 'top' }]);
    expect(solved.diagnostics.filter(d => d.code === 'part-cut-unresolved')).toEqual([]);
    expect(withPartCuts(solved.document, evaluateCadPart(target).part!).cuts).toEqual(solved.parts[0]!.cuts);
  });

  it('cuts one slot per finger of a comb', async () => {
    const comb = outlined(
      'Comb',
      [
        [100, 0],
        [200, 0],
        [200, 100],
        [100, 100],
        [100, 80],
        [80, 80],
        [80, 60],
        [100, 60],
        [100, 30],
        [80, 30],
        [80, 10],
        [100, 10],
      ],
      10
    );
    const { cuts, messages, named } = await cut(comb);
    expect(messages).toEqual([]);
    expect(named).toEqual(['Comb', 'Comb']);
    expect(cuts).toEqual([
      { x: [79.5, 100], y: [9.5, 30.5], depth: 8.5, side: 'top' },
      { x: [79.5, 100], y: [59.5, 80.5], depth: 8.5, side: 'top' },
    ]);
  });

  it('keeps an L-shaped reach in one piece, not widened where its rectangles meet', async () => {
    // The rail's body reaches 20 mm over the leg too, and its tenon 30 mm.
    const rail = outlined(
      'Rail',
      [
        [80, 20],
        [200, 20],
        [200, 80],
        [80, 80],
        [80, 60],
        [70, 60],
        [70, 40],
        [80, 40],
      ],
      10
    );
    const { cuts } = await cut(rail);
    expect(cuts).toEqual([
      { x: [79.5, 100], y: [19.5, 40], depth: 8.5, side: 'top' },
      { x: [69.5, 100], y: [40, 60], depth: 8.5, side: 'top' },
      { x: [79.5, 100], y: [60, 80.5], depth: 8.5, side: 'top' },
    ]);
  });

  it('cuts a slanted tool’s own outline, as it’s parallel to the face it enters', async () => {
    const slanted = outlined(
      'Brace',
      [
        [10, 10],
        [50, 10],
        [70, 30],
        [30, 30],
      ],
      10
    );
    const { cuts, messages } = await cut(slanted);
    expect(cuts).toHaveLength(1);
    expect(messages).toEqual([]);
  });

  it('cuts a round tool reaching over the edge as a round notch', async () => {
    const round = createCadPart('Dowel', 18);
    round.placement = { position: [0, 0, 10], rotation: [0, 0, 0, 1] };
    round.sketch = addCircle(round.sketch, { x: 100, y: 50, radius: 10 });
    const { cuts, messages } = await cut(round);
    expect(cuts).toHaveLength(1);
    expect(messages).toEqual([]);
  });
});

/** Standing boards sharing world z, either crossing in their middles or meeting at their ends. */
function joint(split: 'half' | { fingers: number }, corner = false): CadDocument {
  const a = outlined(
    'Across',
    [
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
    ],
    0
  );
  const b = outlined(
    'Along',
    [
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
    ],
    0
  );
  a.placement = { position: [0, corner ? 18 : 59, 0], rotation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2] };
  b.placement = { position: [corner ? 82 : 41, 0, 0], rotation: [0.5, 0.5, 0.5, 0.5] };
  const style: CadPartJoint = split === 'half' ? { style: 'half' } : { style: 'fingers', count: split.fingers };
  // Built as saved, so tests can hand it counts the dialog and addPartJoint refuse.
  return {
    ...createCadDocument(),
    parts: [a, b],
    partCuts: [{ id: 'joint', tools: [b.id], targets: [a.id], clearance: 0.2, joint: style }],
  };
}

describe('half-lap and finger joints', () => {
  it('follows a finger count variable, preserves invalid counts, and tracks renamed expressions', async () => {
    let document = joint({ fingers: 5 }, true);
    Object.assign(document.partCuts![0]!.joint!, { countExpression: '#n' });
    document = (await variables(document, { n: '5' })).document;
    expect((await solveCadDocument(document)).parts.map(part => part.cuts?.length)).toEqual([3, 2]);
    document = (await variables(document, { n: '7' })).document;
    expect(document.partCuts![0]!.joint).toEqual({ style: 'fingers', count: 7, countExpression: '#n' });
    expect((await solveCadDocument(document)).parts.map(part => part.cuts?.length)).toEqual([4, 3]);
    for (const expression of ['2.5', '1', '3mm']) {
      document = (await variables(document, { n: expression })).document;
      expect(document.partCuts![0]!.joint).toEqual({ style: 'fingers', count: 7, countExpression: '#n' });
      // Said on both joined parts, so each part's row shows why the joint kept its last good count.
      expect(cadVariableProblems(document)).toEqual(
        [document.parts[1]!.id, document.parts[0]!.id].map(partId =>
          expect.objectContaining({
            code: 'variable-value',
            severity: 'error',
            partId,
            message: expect.stringMatching(/^Finger count #n( = [\d.]+)? in Joint 1: /),
          })
        )
      );
    }
    const id = document.variables![0]!.id;
    const renamed = setCadVariable(document, { id, name: 'count', expression: '5' });
    if ('error' in renamed) throw new Error(renamed.error);
    document = renamed.document;
    expect(document.partCuts![0]!.joint).toEqual({ style: 'fingers', count: 5, countExpression: '#count' });
    expect('document' in removeCadVariable(document, id)).toBe(true);
    expect(parseCadDocument(JSON.parse(JSON.stringify(document)))).toEqual(document);
  });

  it('validates and replaces finger expressions on creation and update', () => {
    const document = joint('half');
    const created = addPartJoint(document, [], [], { style: 'fingers', count: 5, countExpression: 'n' }, { value: 0 });
    expect(created.document.partCuts!.at(-1)!.joint).toEqual({ style: 'fingers', count: 5, countExpression: 'n' });
    const updated = updatePartCut(created.document, created.id, { joint: { style: 'fingers', count: 3 } });
    expect(updated.partCuts!.at(-1)!.joint).toEqual({ style: 'fingers', count: 3 });
    const invalid = JSON.parse(JSON.stringify(created.document));
    invalid.partCuts.at(-1).joint.countExpression = 5;
    expect(() => parseCadDocument(invalid)).toThrow('Invalid joint.');
    expect(() => addPartJoint(document, [], [], invalid.partCuts.at(-1).joint, { value: 0 })).toThrow('Invalid joint.');
    expect(() => updatePartCut(document, document.partCuts![0]!.id, { joint: invalid.partCuts.at(-1).joint })).toThrow('Invalid joint.');
  });

  it.each(['half', { fingers: 2 }] as const)('cuts opposite halves with clearance for %j and follows the overlap height', async split => {
    const document = joint(split);
    for (const height of [100, 140]) {
      document.parts = document.parts.map(part => ({
        ...outlined(
          part.name,
          [
            [0, 0],
            [100, 0],
            [100, height],
            [0, height],
          ],
          0
        ),
        id: part.id,
        placement: part.placement,
      }));
      const solved = await solveCadDocument(document);
      for (const [index, part] of solved.parts.entries()) {
        expect(part.cuts).toHaveLength(1);
        const cut = part.cuts![0]!;
        expect(cut.through).toBe(true);
        expect(cut.to).toBeCloseTo(18);
        expect(cut.opening!.x1 - cut.opening!.x0).toBeCloseTo(18.4);
        expect(cut.opening!.y1 - cut.opening!.y0).toBeCloseTo(height / 2 + 0.2);
        expect(cut.opening!.y0).toBeCloseTo(index === 0 ? height / 2 - 0.2 : 0);
        expect(withPartCuts(solved.document, evaluateCadPart(solved.document.parts[index]!).part!)).toEqual(part);
      }
      expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
      const report = cadStepReport(solved.document, solved.parts).find(step => step.kind === 'partCut');
      expect(report?.kind === 'partCut' && report.cuts.map(cut => [cut.target, cut.tool])).toEqual([
        ['Across', 'Along'],
        ['Along', 'Across'],
      ]);
      expect(solved.parts[1]!.cuts![0]!.id).toBe(`cut-parts:${document.partCuts![0]!.id}:${document.parts[0]!.id}:lap`);
    }
    expect(parseCadDocument(JSON.parse(JSON.stringify(document)))).toEqual(document);
  });

  it('alternates five corner fingers with clearance only at closed ends', async () => {
    const document = joint({ fingers: 5 }, true);
    const solved = await solveCadDocument(document);
    expect(solved.parts.map(part => part.cuts?.length)).toEqual([3, 2]);
    for (const [index, part] of solved.parts.entries()) {
      for (const [piece, cut] of part.cuts!.entries()) {
        const { y0, y1 } = cut.opening!;
        expect(y1 - y0).toBeCloseTo(index === 0 && piece !== 1 ? 20.2 : 20.4);
        expect(cut.through).toBe(true);
        expect(cut.id).toBe(
          `cut-parts:${document.partCuts![0]!.id}:${document.parts[1 - index]!.id}${index ? ':lap' : ''}${piece ? `#${piece}` : ''}`
        );
      }
    }
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
    expect(parseCadDocument(JSON.parse(JSON.stringify(document)))).toEqual(document);
  });

  it.each([false, true])('cuts each placed tool and target copy, including mirrors %s', async mirrored => {
    const document = joint('half');
    const [target, tool] = document.parts;
    target!.copies = [{ id: 'target-copy', placement: target!.placement }];
    tool!.copies = [
      {
        id: 'tool-copy',
        mirrored,
        placement: { ...tool!.placement!, position: [41, mirrored ? 100 : 0, 0] },
      },
    ];
    delete target!.placement;
    delete tool!.placement;
    document.partCuts![0]!.tools = [`${tool!.id}:tool-copy`];
    const solved = await solveCadDocument(document);
    expect(solved.parts.map(part => part.cuts)).toEqual([undefined, undefined]);
    const targetCut = solved.parts[0]!.copyCuts!['target-copy']![0]!;
    const toolCut = solved.parts[1]!.copyCuts!['tool-copy']![0]!;
    expect(targetCut.id).toBe(`cut-parts:${document.partCuts![0]!.id}:${tool!.id}:tool-copy`);
    expect(toolCut.id).toBe(`cut-parts:${document.partCuts![0]!.id}:${target!.id}:lap:target-copy`);
    expect(targetCut.opening!.y0).toBeCloseTo(49.8);
    expect(toolCut.opening!.y1).toBeCloseTo(50.2);
    expect(toolCut.opening!.x1 - toolCut.opening!.x0).toBeCloseTo(18.4);
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
    for (const [index, part] of solved.parts.entries())
      expect(withPartCuts(solved.document, evaluateCadPart(solved.document.parts[index]!).part!)).toEqual(part);
  });

  it('names the target copy that cuts the tool lap', async () => {
    const document = joint('half');
    const target = document.parts[0]!;
    target.copies = [{ id: 'target-copy', name: 'Crossing copy', placement: target.placement }];
    delete target.placement;
    const solved = await solveCadDocument(document);
    const report = cadStepReport(solved.document, solved.parts).find(step => step.kind === 'partCut');
    expect(report?.kind === 'partCut' && report.cuts.map(cut => cut.tool)).toEqual(['Crossing copy']);
  });

  it('uses world positive even when the shared sketch axis is reversed', async () => {
    const document = joint('half');
    document.parts[0]!.placement = { position: [0, 41, 100], rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] };
    const solved = await solveCadDocument(document);
    expect(solved.parts[0]!.cuts![0]!.opening!.y0).toBeCloseTo(0);
    expect(solved.parts[0]!.cuts![0]!.opening!.y1).toBeCloseTo(50.2);
    expect(solved.parts[1]!.cuts![0]!.opening!.y0).toBeCloseTo(0);
    expect(solved.parts[1]!.cuts![0]!.opening!.y1).toBeCloseTo(50.2);
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
  });

  it('divides the shared overlap when the boards have different heights and elevations', async () => {
    const document = joint('half');
    document.parts[1]!.placement!.position[2] = 20;
    const solved = await solveCadDocument(document);
    expect(solved.parts[0]!.cuts![0]!.opening!.y0).toBeCloseTo(59.8);
    expect(solved.parts[0]!.cuts![0]!.opening!.y1).toBeCloseTo(100);
    expect(solved.parts[1]!.cuts![0]!.opening!.y0).toBeCloseTo(0);
    expect(solved.parts[1]!.cuts![0]!.opening!.y1).toBeCloseTo(40.2);
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
  });

  it('keeps the joint when only the fit changes', () => {
    const document = joint('half');
    const id = document.partCuts![0]!.id;
    expect(updatePartCut(document, id, { clearance: 0.5 }).partCuts![0]!.joint).toEqual({ style: 'half' });
    expect(document.partCuts![0]!.joint).toEqual({ style: 'half' });
  });

  it('accepts half laps and finger joints, and refuses the old split field and sizes these joints have not', () => {
    const document = joint('half');
    const created = addPartJoint(document, [], [], { style: 'fingers', count: 5 }, { value: 0.2 });
    expect(created.document.partCuts!.at(-1)!.joint).toEqual({ style: 'fingers', count: 5 });
    expect(updatePartCut(document, document.partCuts![0]!.id, { joint: { style: 'fingers', count: 3 } }).partCuts![0]!.joint).toEqual({
      style: 'fingers',
      count: 3,
    });
    expect(parseCadDocument(JSON.parse(JSON.stringify(document)))).toEqual(document);
    for (const split of ['half', { fingers: 5 }]) {
      const invalid = JSON.parse(JSON.stringify(document));
      invalid.partCuts[0].split = split;
      expect(() => parseCadDocument(invalid)).toThrow('Invalid CAD part cut');
    }
    expect(() => updatePartCut(document, document.partCuts![0]!.id, { joint: { style: 'fingers', count: 1 } })).toThrow(
      'A finger joint needs a whole number of fingers, at least 2.'
    );
    expect(() => updatePartCut(document, document.partCuts![0]!.id, { joint: { style: 'half', count: 3 } })).toThrow(
      'A half lap has no count.'
    );
    expect(() => updatePartCut(document, document.partCuts![0]!.id, { joint: { style: 'half', width: 3 } })).toThrow(
      'A half lap has no width.'
    );
  });

  it.each([false, true])('splits the actual rectangular reach of a stepped board with relief %s', async relief => {
    const document = joint('half');
    const target = document.parts[0]!;
    document.parts[0] = {
      ...outlined(
        target.name,
        [
          [0, 0],
          [100, 0],
          [100, 60],
          [20, 60],
          [20, 100],
          [0, 100],
        ],
        0
      ),
      id: target.id,
      placement: target.placement,
    };
    if (relief) document.parts[0]!.cornerRelief = { diameter: 6 };
    const solved = await solveCadDocument(document);
    expect(solved.diagnostics.filter(d => d.code === 'part-cut-unresolved')).toEqual([]);
    if (relief) expect(solved.parts[0]!.outline.length).toBeGreaterThan(6);
    expect(solved.parts[0]!.cuts![0]!.opening!.y0).toBeCloseTo(29.8);
    expect(solved.parts[1]!.cuts![0]!.opening!.y1).toBeCloseTo(30.2);
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
  });

  it('halves each tenon of a board that reaches through another in two places', async () => {
    const document = joint('half');
    const tool = document.parts[1]!;
    // Two arms along the shared line, z 0–30 and 60–100, joined by a backbone beyond the crossing board.
    document.parts[1] = {
      ...outlined(
        tool.name,
        [
          [0, 0],
          [100, 0],
          [100, 100],
          [0, 100],
          [0, 60],
          [80, 60],
          [80, 30],
          [0, 30],
        ],
        0
      ),
      id: tool.id,
      placement: tool.placement,
    };
    const solved = await solveCadDocument(document);
    expect(solved.diagnostics.filter(d => d.code === 'part-cut-unresolved')).toEqual([]);
    for (const part of solved.parts) {
      const spans = boxes(part.cuts).map(cut => cut.y);
      // One half of each arm in each board: neither arm is cut away whole, nor left unjoined.
      expect(spans).toHaveLength(2);
      expect(spans.some(([y0, y1]) => y0! >= -kEps && y1! <= 30 + 0.2 + kEps && y1! - y0! < 20)).toBe(true);
      expect(spans.some(([y0, y1]) => y0! >= 60 - 0.2 - kEps && y1! <= 100 + kEps && y1! - y0! < 25)).toBe(true);
    }
    // A side that ends where the arm does stays open rather than nicking the backbone beyond it.
    const along = boxes(solved.parts[1]!.cuts).map(cut => cut.y);
    expect(along.flat().every(y => y < 30 + kEps || y > 60 - kEps)).toBe(true);
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
  });

  it('uses the shapes from before all steps for both sides of the joint', async () => {
    const document = joint('half');
    const expected = await solveCadDocument(document);
    const { joint: _joint, ...plain } = document.partCuts![0]!;
    const normal: CadPartCut = { ...plain, id: 'earlier-cut', operation: 'subtract' };
    document.partCuts!.unshift(normal);
    const solved = await solveCadDocument(document);
    for (const [index, part] of solved.parts.entries())
      expect(part.cuts!.filter(cut => !cut.id.startsWith('cut-parts:earlier-cut:'))).toEqual(expected.parts[index]!.cuts);
    expect(solved.diagnostics.filter(diagnostic => diagnostic.code === 'part-cut-unresolved')).toEqual([]);
  });

  it('relieves closed slot corners on both boards', async () => {
    const document = joint('half');
    for (const part of document.parts) part.cornerRelief = { diameter: 6 };
    const solved = await solveCadDocument(document);
    for (const part of solved.parts) {
      expect(part.cuts![0]!.outline.length).toBeGreaterThan(4);
      expect(part.cuts![0]!.opening!.y1 - part.cuts![0]!.opening!.y0).toBeCloseTo(50.2);
    }
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
  });

  it('cuts perpendicular half-lap slots cleanly for pointed trees, pointed stars, and curved bells with holes', async () => {
    const buildCrossHalfLap = (outlinePts: [number, number][], hole?: { x: number; y: number; radius: number }) => {
      const mkPart = (name: string, pos: [number, number, number], rot: [number, number, number, number]): CadPart => {
        const base = outlined(name, outlinePts, 0);
        const withHole = hole ? { ...base, sketch: addCircle(base.sketch, hole) } : base;
        return { ...withHole, thickness: 4, thicknessExpression: '4mm', placement: { position: pos, rotation: rot } };
      };
      const a = mkPart('Half A', [0, 2, 0], [Math.SQRT1_2, 0, 0, Math.SQRT1_2]);
      const b = mkPart('Half B', [-2, 0, 0], [0.5, 0.5, 0.5, 0.5]);
      return {
        ...createCadDocument(),
        parts: [a, b],
        partCuts: [{ id: 'half-joint', tools: [b.id], targets: [a.id], clearance: 0.12, joint: { style: 'half' as const } }],
      };
    };

    const treePts: [number, number][] = [
      [-10, 0],
      [10, 0],
      [10, 12],
      [34, 12],
      [18, 42],
      [26, 42],
      [0, 90],
      [-26, 42],
      [-18, 42],
      [-34, 12],
      [-10, 12],
    ];
    const starPts: [number, number][] = [
      [0, 0],
      [14, 22],
      [38, 22],
      [24, 42],
      [38, 62],
      [14, 62],
      [0, 84],
      [-14, 62],
      [-38, 62],
      [-24, 42],
      [-38, 22],
      [-14, 22],
    ];
    const bellPts: [number, number][] = [
      [-28, 0],
      [28, 0],
      [22, 16],
      [18, 48],
      [12, 66],
      [6, 76],
      [0, 80],
      [-6, 76],
      [-12, 66],
      [-18, 48],
      [-22, 16],
    ];

    for (const [label, doc] of [
      ['tree', buildCrossHalfLap(treePts)],
      ['star', buildCrossHalfLap(starPts)],
      ['bell-with-hole', buildCrossHalfLap(bellPts, { x: 0, y: 70, radius: 3 })],
    ] as const) {
      const solved = await solveCadDocument(doc);
      expect(
        solved.diagnostics.filter(d => d.code === 'part-cut-unresolved'),
        label
      ).toEqual([]);
      expect(solved.parts[0]!.cuts?.length, label).toBe(1);
      expect(solved.parts[1]!.cuts?.length, label).toBe(1);
      expect(assemblyReport(solved.document, solved.parts)!.collisions, label).toEqual([]);
      if (label === 'bell-with-hole') {
        const ys = (partIdx: 0 | 1) => {
          const cut = solved.parts[partIdx]!.cuts![0]!;
          const vals = cut.outline.map(p => p.y);
          return [Math.min(...vals), Math.max(...vals)] as const;
        };
        const [aLo, aHi] = ys(0);
        const [bLo, bHi] = ys(1);
        expect(Math.min(aLo, bLo)).toBeLessThanOrEqual(0);
        expect(Math.max(aHi, bHi)).toBeGreaterThanOrEqual(80);
        // Each cut takes one continuous half around mid (y=40), cleanly overlapping/meeting without splitting at y=70.
        expect(Math.min(aHi, bHi)).toBeGreaterThanOrEqual(39.8);
        expect(Math.max(aLo, bLo)).toBeLessThanOrEqual(40.2);
      }
    }

    // Pointed silhouettes still refuse kNotSquare for finger joints (including count: 2) and plain subtract.
    for (const [label, cutOverride] of [
      ['fingers-2', { joint: { style: 'fingers' as const, count: 2 } }],
      ['fingers-5', { joint: { style: 'fingers' as const, count: 5 } }],
      ['plain-subtract', { operation: 'subtract' as const }],
    ] as const) {
      const base = buildCrossHalfLap(treePts);
      const doc: CadDocument = {
        ...base,
        partCuts: [{ id: 'refused-cut', tools: [base.parts[1]!.id], targets: [base.parts[0]!.id], clearance: 0.12, ...cutOverride }],
      };
      const solved = await solveCadDocument(doc);
      expect(
        solved.parts.every(part => !part.cuts?.length),
        label
      ).toBe(true);
      expect(
        solved.diagnostics.some(d => d.code === 'part-cut-unresolved' && d.message.includes('square-cornered')),
        label
      ).toBe(true);
    }
  });

  it('refuses parts that are not square without cutting either one', async () => {
    const document = joint('half');
    document.parts[1]!.placement!.rotation = [Math.sin(Math.PI / 8), 0, 0, Math.cos(Math.PI / 8)];
    const solved = await solveCadDocument(document);
    expect(solved.parts.every(part => !part.cuts?.length)).toBe(true);
    expect(solved.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'part-cut-unresolved',
        message: expect.stringMatching(/Along.*Across/),
      })
    );
  });

  it('refuses coincident boards without a backbone and names both', async () => {
    const document = joint('half');
    document.parts[1]!.placement = document.parts[0]!.placement;
    const solved = await solveCadDocument(document);
    expect(solved.parts.every(part => !part.cuts?.length)).toBe(true);
    expect(solved.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'part-cut-unresolved',
        message: expect.stringMatching(/Across.*Along|Along.*Across/),
      })
    );
  });

  it.each([1, 0, -2, 2.5])('rejects invalid fingers %s in parsing and creation', fingers => {
    const document = joint({ fingers });
    expect(() => parseCadDocument(JSON.parse(JSON.stringify(document)))).toThrow(/finger|tabs/);
    expect(() => addPartJoint(document, [], [], { style: 'fingers', count: fingers }, { value: 0.2 })).toThrow(/finger|tabs/);
  });
});

describe('a round tool cut from a board', () => {
  it('cuts its round outline into the face it enters, as deep as it reaches', async () => {
    const block = { ...createPlateDocument({ width: 100, height: 100, thickness: 18 }).parts[0]!, name: 'Block' };
    block.drawnOn = { on: { plane: 'top' }, offset: 0 };
    const peg = createCadPart('Peg', 10);
    peg.sketch = addCircle(peg.sketch, { x: 50, y: 50, radius: 8 });
    // Started 2 mm above the block's top and extruded 10 mm down into it: 8 mm in.
    peg.drawnOn = { on: { partId: block.id, face: 'top' }, offset: 2, inward: true };
    let document: CadDocument = { ...createCadDocument(), parts: [block, peg] };
    document = addPartCut(document, [peg.id], [block.id], { value: 0 }).document;
    const solved = await solveCadDocument(document);
    const cut = solved.parts.find(part => part.partId === block.id)!.cuts!.find(c => c.id.startsWith('cut-parts:'))!;
    expect(cut).toMatchObject({ side: 'top', through: false });
    expect(cut.to).toBeCloseTo(8, 6);
    expect(Math.abs(polygonArea(cut.outline))).toBeCloseTo(Math.PI * 64, 0);
    expect(solved.diagnostics.filter(d => d.code === 'part-cut-unresolved')).toEqual([]);
  });
});

describe('tools used up by their cut', () => {
  it.each(['half', { fingers: 5 }] as const)('keeps both boards of a %j joint even with a saved consumeTools flag', async split => {
    const document = joint(split, true);
    document.partCuts![0]!.consumeTools = true;
    const solved = await solveCadDocument(document);
    expect(cadPartsToCut(solved.document, solved.parts).map(entry => entry.part.name)).toEqual(['Across', 'Along']);
    expect(solved.parts.map(part => part.cuts?.length)).toEqual(split === 'half' ? [1, 1] : [3, 2]);
    expect(assemblyReport(solved.document, solved.parts)!.collisions).toEqual([]);
  });

  it('leave only the cut: they are no longer parts to cut', async () => {
    const block = { ...createPlateDocument({ width: 100, height: 100, thickness: 18 }).parts[0]!, name: 'Block' };
    block.drawnOn = { on: { plane: 'top' }, offset: 0 };
    const peg = createCadPart('Peg', 10);
    peg.sketch = addCircle(peg.sketch, { x: 50, y: 50, radius: 8 });
    peg.drawnOn = { on: { partId: block.id, face: 'top' }, offset: 2, inward: true };
    const added = addPartCut({ ...createCadDocument(), parts: [block, peg] }, [peg.id], [block.id], { value: 0 });
    const document = updatePartCut(added.document, added.id, { consumeTools: true });
    const solved = await solveCadDocument(document);
    expect(cadPartsToCut(solved.document, solved.parts).map(entry => entry.part.name)).toEqual(['Block']);
    expect(solved.parts.find(part => part.partId === block.id)!.cuts!.some(cut => cut.id.startsWith('cut-parts:'))).toBe(true);
    expect(parseCadDocument(JSON.parse(JSON.stringify(document))).partCuts![0]!.consumeTools).toBe(true);
    expect(updatePartCut(document, added.id, { consumeTools: undefined }).partCuts![0]).not.toHaveProperty('consumeTools');
  });

  it('widens the round cut by the clearance all round', async () => {
    const block = { ...createPlateDocument({ width: 100, height: 100, thickness: 18 }).parts[0]!, name: 'Block' };
    block.drawnOn = { on: { plane: 'top' }, offset: 0 };
    const peg = createCadPart('Peg', 10);
    peg.sketch = addCircle(peg.sketch, { x: 50, y: 50, radius: 8 });
    peg.drawnOn = { on: { partId: block.id, face: 'top' }, offset: 2, inward: true };
    const document = addPartCut({ ...createCadDocument(), parts: [block, peg] }, [peg.id], [block.id], { value: 0.5 }).document;
    const solved = await solveCadDocument(document);
    const cut = solved.parts.find(part => part.partId === block.id)!.cuts!.find(c => c.id.startsWith('cut-parts:'))!;
    const xs = cut.outline.map(p => p.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(17, 1);
    expect(cut.to).toBeCloseTo(8.5, 6);
  });
});
