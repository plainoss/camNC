import {
  addCircle,
  addLine,
  addRectangle,
  cadEdgeAt,
  cadSideFaces,
  createCadDocument,
  evaluateCadPart,
  createCadPart,
  evaluateCadDocument,
  parseCadDocument,
  sketchRegions,
  solveCadDocument,
  type CadDocument,
  type CadPart,
} from '@wbcnc/cad';
import { loadSolidKernel, loadStep } from '@wbcnc/cam';
import { describe, expect, it } from 'vitest';
import { assemblyModel, instanceKey } from '../assemblyModel';
import { studioStep } from './studioStep';

// Every saved fixture design, so a new one is exported as soon as it's added.
const files = import.meta.glob<unknown>(['../../../../../packages/cad-script/fixtures/designs/*.json', '!**/*.report.json'], {
  eager: true,
  import: 'default',
});
const designs = new Map(
  Object.entries(files).map(([file, json]) => [
    file
      .split('/')
      .at(-1)!
      .replace(/\.json$/, ''),
    json,
  ])
);
// Redundant cupboard/bookshelf task/folder variants of `cupboard` and `task-start-bookshelf`:
// excluded here because solving + B-rep sewing 8 clones takes >40s without adding distinct B-rep feature coverage.
const duplicateCupboardVariants = new Set([
  'cabinet-consumed-cable-chase',
  'cabinet-copy-target-start',
  'folder-settings-cupboard',
  'suppressed-cupboard',
  'task-start-bookshelf-with-pins',
  'task-start-cupboard',
  'task-start-cupboard-three-shelves',
  'two-cupboards',
]);
const names = [...designs.keys()].filter(name => !duplicateCupboardVariants.has(name));
async function load(name: string): Promise<CadDocument> {
  const solved = await solveCadDocument(parseCadDocument(structuredClone(designs.get(name))));
  return solved.document;
}

/** Back to the event loop between OCCT reads, so Vitest's worker can answer its runner. */
const yieldToVitest = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function volume(positions: ArrayLike<number>, indices: ArrayLike<number>) {
  let sum = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t]!, indices[t + 1]!, indices[t + 2]!].map(i => [
      positions[3 * i]!,
      positions[3 * i + 1]!,
      positions[3 * i + 2]!,
    ]) as [number[], number[], number[]];
    sum += a[0]! * (b[1]! * c[2]! - b[2]! * c[1]!) - a[1]! * (b[0]! * c[2]! - b[2]! * c[0]!) + a[2]! * (b[0]! * c[1]! - b[1]! * c[0]!);
  }
  return Math.abs(sum / 6);
}

describe('studio STEP export', () => {
  it.each(names)('writes every part of %s as a closed solid where the 3D view has it', async name => {
    const document = await load(name);
    const model = assemblyModel(document);
    const result = studioStep(document, { fileName: `${name}.step` });
    expect(result.problems.filter(problem => /close/.test(problem.message))).toEqual([]);
    // A design whose only part can't be built yet has nothing to write, and says why.
    if (!model.meshes.length) return void expect(result.problems.length).toBeGreaterThan(0);
    const { bodies } = await loadStep(new TextEncoder().encode(result.text));
    await yieldToVitest();
    // One body per piece in the view, joined bodies included, and the same material.
    expect(bodies).toHaveLength(model.meshes.length);
    const expected = model.meshes.reduce((sum, mesh) => sum + volume(mesh.positions, mesh.indices), 0),
      read = bodies.reduce((sum, body) => sum + volume(body.mesh.positions, body.mesh.indices), 0);
    expect(read / expected).toBeCloseTo(1, 3);
    // A loop rather than Math.min(...): a large design has more coordinates than a call can take as arguments.
    const bounds = (values: ArrayLike<number>[]) => {
      const box = [0, 1, 2].map(() => [Infinity, -Infinity]);
      for (const positions of values)
        for (let i = 0; i < positions.length; i++) {
          const range = box[i % 3]!;
          range[0] = Math.min(range[0]!, positions[i]!);
          range[1] = Math.max(range[1]!, positions[i]!);
        }
      return box;
    };
    const view = bounds(model.meshes.map(mesh => mesh.positions)),
      file = bounds(bodies.map(body => body.mesh.positions));
    view.forEach(([lo, hi], axis) => {
      expect(file[axis]![0]).toBeCloseTo(lo!, 1);
      expect(file[axis]![1]).toBeCloseTo(hi!, 1);
    });
  });

  it('writes a part milled lying flat where the 3D view has it, not as it lies for milling', async () => {
    // 120 × 18 on the Front plane, extruded 80 toward −Y: milled as an 18 mm board, shown standing as drawn.
    const part = { ...createCadPart('Part 1', 80), id: 'profile', drawnOn: { on: { plane: 'front' as const }, offset: 0 } };
    part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 120, height: 18 });
    const document: CadDocument = { ...createCadDocument(), parts: [part] };
    const result = studioStep(document);
    expect(result.problems).toEqual([]);
    const { bodies } = await loadStep(new TextEncoder().encode(result.text));
    const positions = bodies[0]!.mesh.positions;
    const range = (axis: number) => {
      let lo = Infinity,
        hi = -Infinity;
      for (let i = axis; i < positions.length; i += 3) [lo, hi] = [Math.min(lo, positions[i]!), Math.max(hi, positions[i]!)];
      return [Number(lo.toFixed(3)) + 0, Number(hi.toFixed(3)) + 0];
    };
    expect([0, 1, 2].map(range)).toEqual([
      [0, 120],
      [-80, 0],
      [0, 18],
    ]);
  });

  it('writes a leg added under a table top as one solid with it', async () => {
    const top: CadPart = { ...createCadPart('Part 1', 18), id: 'top', drawnOn: { on: { plane: 'top' }, offset: 432 } };
    top.sketch = addRectangle(top.sketch, { x: -337.5, y: -225, width: 675, height: 450 });
    const leg: CadPart = { ...createCadPart('Part 2', 432), id: 'leg', drawnOn: { on: { plane: 'top' }, offset: 0 }, addTo: 'top' };
    leg.sketch = addRectangle(leg.sketch, { x: -317.5, y: -205, width: 40, height: 40 });
    const result = studioStep({ ...createCadDocument(), parts: [top, leg] });
    expect(result.problems).toEqual([]);
    expect(result.text.match(/MANIFOLD_SOLID_BREP/g)).toHaveLength(1);
    const { bodies } = await loadStep(new TextEncoder().encode(result.text));
    expect(bodies).toHaveLength(1);
    expect(volume(bodies[0]!.mesh.positions, bodies[0]!.mesh.indices)).toBeCloseTo(675 * 450 * 18 + 40 * 40 * 432, 0);
  });

  it('writes a leg extruded along a tilted mate connector as the slanted solid the 3D view shows', async () => {
    await loadSolidKernel();
    const seat: CadPart = { ...createCadPart('Part 1', 22), id: 'seat', drawnOn: { on: { plane: 'top' }, offset: 0 } };
    seat.sketch = addRectangle(seat.sketch, { x: -211, y: -200, width: 422, height: 400 });
    const leg: CadPart = {
      ...createCadPart('Part 2', 488),
      id: 'leg',
      drawnOn: { on: { plane: 'top' }, offset: 0 },
      direction: { along: { plane: 'top' }, connector: 'mc' },
    };
    leg.sketch = addRectangle(leg.sketch, { x: -200, y: -22, width: 44, height: 44 });
    const plain = { ...createCadDocument(), parts: [seat, leg] };
    const at = cadEdgeAt(plain, 'seat', [-211, -200, 22], [-211, 200, 22])!;
    const document: CadDocument = {
      ...plain,
      mateConnectors: [
        {
          id: 'mc',
          name: 'Mate connector 1',
          at: { partId: 'seat', ...at },
          realign: { plane: 'top' },
          move: { rotate: { axis: 'y', degrees: -9 } },
        },
      ],
    };
    const model = assemblyModel(document);
    const legMesh = model.meshes.find(mesh => mesh.partId === 'leg')!;
    const height = 488 * Math.cos((9 * Math.PI) / 180);
    expect(volume(legMesh.positions, legMesh.indices) / (44 * 44 * height)).toBeCloseTo(1, 4);
    const result = studioStep(document, { only: { partId: 'leg' } });
    expect(result.problems).toEqual([]);
    const { bodies } = await loadStep(new TextEncoder().encode(result.text));
    expect(bodies).toHaveLength(1);
    const { positions, indices } = bodies[0]!.mesh;
    expect(volume(positions, indices) / (44 * 44 * height)).toBeCloseTo(1, 4);
    // Its top is 76 mm further out to the left than its foot: tilted 9° away from the seat.
    const xs = Array.from(positions).filter((_, i) => i % 3 === 0);
    expect(Math.min(...xs)).toBeCloseTo(-200 - 488 * Math.sin((9 * Math.PI) / 180), 2);
    expect(Math.max(...xs)).toBeCloseTo(-156, 2);
  });

  it('writes a drafted leg, and a seat it was subtracted from with Keep tools, as the solids the 3D view shows', async () => {
    await loadSolidKernel();
    const seat: CadPart = { ...createCadPart('Part 1', 22), id: 'seat', drawnOn: { on: { plane: 'top' }, offset: 0 } };
    seat.sketch = addRectangle(seat.sketch, { x: -211, y: -200, width: 422, height: 400 });
    const leg: CadPart = { ...createCadPart('Part 2', 488), id: 'leg', drawnOn: { on: { plane: 'top' }, offset: 0 } };
    leg.sketch = addRectangle(leg.sketch, { x: -200, y: -22, width: 44, height: 44 });
    const plain = { ...createCadDocument(), parts: [seat, leg] };
    const at = cadEdgeAt(plain, 'seat', [-211, -200, 22], [-211, 200, 22])!;
    const sides = cadSideFaces(leg, evaluateCadPart(leg).part!).filter(face => face.normal[0] > 0.9 || face.normal[1] < -0.9);
    const drafted: CadPart = {
      ...leg,
      direction: { along: { plane: 'top' }, connector: 'mc' },
      drafts: [{ id: 'd1', neutral: { connector: 'mc' }, faces: sides.map(face => face.edge!), degrees: 3 }],
    };
    const document: CadDocument = {
      ...plain,
      parts: [seat, drafted],
      mateConnectors: [
        {
          id: 'mc',
          name: 'Mate connector 1',
          at: { partId: 'seat', ...at },
          realign: { plane: 'top' },
          move: { rotate: { axis: 'y', degrees: -9 } },
        },
      ],
      partCuts: [{ id: 'b1', tools: ['leg'], targets: ['seat'], clearance: 0, operation: 'subtract' }],
    };
    const model = assemblyModel(document);
    expect(model.problems).toEqual([]);
    const meshVolume = (id: string) => {
      const mesh = model.meshes.find(candidate => candidate.partId === id)!;
      return volume(mesh.positions, mesh.indices);
    };
    const height = 488 * Math.cos((9 * Math.PI) / 180);
    // Two faces lean in by 3°, so it's well under the straight leg, and the seat loses where the leg passes through it.
    expect(meshVolume('leg') / (44 * 44 * height)).toBeLessThan(0.62);
    expect(422 * 400 * 22 - meshVolume('seat')).toBeGreaterThan(44 * 44 * 22 * 0.95);
    const result = studioStep(document);
    expect(result.problems).toEqual([]);
    const { bodies } = await loadStep(new TextEncoder().encode(result.text));
    const read = bodies.map(body => volume(body.mesh.positions, body.mesh.indices)).sort((a, b) => a - b);
    expect(read[0]! / meshVolume('leg')).toBeCloseTo(1, 4);
    expect(read[1]! / meshVolume('seat')).toBeCloseTo(1, 4);
  });

  it('writes a revolved tube as the closed solid the 3D view shows', async () => {
    await loadSolidKernel();
    const part: CadPart = { ...createCadPart('Part 1', 18), id: 'tube', drawnOn: { on: { plane: 'front' }, offset: 0 } };
    part.sketch = addRectangle(addLine(part.sketch, { x1: 0, y1: 0, x2: 0, y2: 80 }), { x: 20, y: 10, width: 20, height: 60 });
    const axis = part.sketch.entities.find(entity => entity.type === 'line')!.id;
    const region = sketchRegions(part.sketch).find(candidate => candidate.points.length >= 4)!;
    const document: CadDocument = {
      ...createCadDocument(),
      parts: [{ ...part, regions: [region.id], revolve: { type: 'full', degrees: 360, axis } }],
    };
    const model = assemblyModel(document);
    expect(model.problems).toEqual([]);
    const mesh = model.meshes[0]!;
    const tube = Math.PI * (40 * 40 - 20 * 20) * 60;
    expect(volume(mesh.positions, mesh.indices) / tube).toBeCloseTo(1, 1);
    const result = studioStep(document);
    expect(result.problems).toEqual([]);
    const { bodies } = await loadStep(new TextEncoder().encode(result.text));
    expect(volume(bodies[0]!.mesh.positions, bodies[0]!.mesh.indices) / volume(mesh.positions, mesh.indices)).toBeCloseTo(1, 4);
  });

  it('writes a block a revolved tube was removed from, the tube used up, as the solid the 3D view shows', async () => {
    await loadSolidKernel();
    const block: CadPart = {
      ...createCadPart('Part 1', 80),
      id: 'block',
      drawnOn: { on: { plane: 'front' }, offset: 0 },
      symmetric: true,
    };
    block.sketch = addRectangle(block.sketch, { x: -50, y: 0, width: 100, height: 100 });
    const tube: CadPart = { ...createCadPart('Part 2', 18), id: 'tube', drawnOn: { on: { plane: 'front' }, offset: 0 } };
    tube.sketch = addRectangle(addLine(tube.sketch, { x1: 0, y1: 0, x2: 0, y2: 80 }), { x: 20, y: 10, width: 20, height: 60 });
    const axis = tube.sketch.entities.find(entity => entity.type === 'line')!.id;
    const region = sketchRegions(tube.sketch).find(candidate => candidate.points.length >= 4)!;
    const document: CadDocument = {
      ...createCadDocument(),
      parts: [block, { ...tube, regions: [region.id], revolve: { type: 'full', degrees: 30, axis, operation: 'remove' } }],
    };
    const model = assemblyModel(document);
    expect(model.problems).toEqual([]);
    expect(model.meshes.map(mesh => mesh.partId)).toEqual(['block']);
    const mesh = model.meshes[0]!;
    const left = 100 * 100 * 80 - Math.PI * (40 * 40 - 20 * 20) * 60;
    expect(volume(mesh.positions, mesh.indices) / left).toBeCloseTo(1, 3);
    const result = studioStep(document);
    expect(result.problems).toEqual([]);
    const { bodies } = await loadStep(new TextEncoder().encode(result.text));
    // One solid, its sealed hollow a void of it, read back as one body facing out of the hollow too.
    expect(result.text.match(/BREP_WITH_VOIDS/g)).toHaveLength(1);
    expect(bodies).toHaveLength(1);
    expect(volume(bodies[0]!.mesh.positions, bodies[0]!.mesh.indices) / left).toBeCloseTo(1, 3);
  });

  it('writes a block with one top edge chamfered as the flat 45° face the chamfer cuts', async () => {
    const part: CadPart = { ...createCadPart('Part 1', 10), id: 'block' };
    part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 100, height: 40 });
    const points = new Map(part.sketch.entities.flatMap(e => (e.type === 'point' ? [[e.id, e] as const] : [])));
    const front = part.sketch.entities.find(e => e.type === 'line' && points.get(e.startId)!.y === 0 && points.get(e.endId)!.y === 0)!;
    part.fillets = [{ id: 'c', corners: [], rims: [{ side: 'top', loops: ['outline'], lines: [front.id] }], radius: 3, chamfer: true }];
    const result = studioStep({ ...createCadDocument(), parts: [part] });
    expect(result.problems).toEqual([]);
    const { bodies } = await loadStep(new TextEncoder().encode(result.text));
    expect(bodies).toHaveLength(1);
    expect(volume(bodies[0]!.mesh.positions, bodies[0]!.mesh.indices)).toBeCloseTo(39550, 3);
  });

  it('writes a cup with both edges of its rim rounded over, taking away what the rounds do', async () => {
    const body: CadPart = { ...createCadPart('Part 1', 20), id: 'body' };
    body.sketch = addCircle(body.sketch, { x: 0, y: 0, radius: 38.9 });
    const pocket: CadPart = { ...createCadPart('Pocket', 20), id: 'pocket', drawnOn: { on: { partId: 'body', face: 'top' }, offset: 0 } };
    pocket.sketch = addCircle(pocket.sketch, { x: 0, y: 0, radius: 33.6 });
    const cup: CadDocument = { ...createCadDocument(), parts: [body, { ...pocket, remove: { depth: 16 } }] };
    const rim = evaluateCadDocument(cup).parts[0]!.cuts![0]!.id;
    const document = {
      ...cup,
      parts: [
        {
          ...body,
          fillets: [{ id: 'f', corners: [], rims: [{ side: 'top' as const, loops: ['outline', rim], face: true as const }], radius: 1 }],
        },
        cup.parts[1]!,
      ],
    };
    const solved = (await solveCadDocument(document)).document;
    const result = studioStep(solved);
    expect(result.problems).toEqual([]);
    const { bodies } = await loadStep(new TextEncoder().encode(result.text));
    expect(bodies).toHaveLength(1);
    // π(38.9² · 20 − 33.6² · 16) less the two 1 mm rounds' 98 mm³, within 0.1 %.
    expect(volume(bodies[0]!.mesh.positions, bodies[0]!.mesh.indices) / 38233).toBeCloseTo(1, 3);
  });

  it('leaves out hidden parts, and exports one part or copy on its own', async () => {
    const document = await load('patterned-panel-face-selection');
    const model = assemblyModel(document);
    const [first, second] = model.instances;
    expect(second).toBeDefined();
    const one = studioStep(document, { only: first! });
    expect(one.parts).toEqual([first!.name]);
    const hidden = studioStep(document, { hidden: new Set([instanceKey(first!)]) });
    expect(hidden.parts).not.toContain(first!.name);
    expect(hidden.parts).toHaveLength(new Set(model.instances.map(instanceKey)).size - 1);
    expect(hidden.text).toContain(`PRODUCT('${second!.name}'`);
  });

  it('reports only the exported part’s own trouble', async () => {
    const document = await load('extrude-sketch-apart');
    const all = studioStep(document);
    expect(all.problems.length).toBeGreaterThan(0);
    const broken = document.parts.find(part => all.problems.some(problem => problem.name === part.name))!;
    const other = document.parts.find(part => part.id !== broken.id)!;
    expect(studioStep(document, { only: { partId: other.id } }).problems).toEqual([]);
    expect(studioStep(document, { only: { partId: broken.id } }).problems).toHaveLength(all.problems.length);
  });

  it('counts a joined body that can’t be built as trouble of the part it joins', async () => {
    const source = await load('face-extrusion-bracket');
    const joined = source.parts.find(part => part.addTo)!;
    // Its sketch emptied, so the body can't be built.
    const document = {
      ...source,
      parts: source.parts.map(part =>
        part.id === joined.id ? { ...part, sketch: { ...part.sketch, entities: [], constraints: [] } } : part
      ),
    };
    const only = studioStep(document, { only: { partId: joined.addTo! } });
    expect(only.problems.map(problem => problem.name)).toContain(joined.name);
  });

  it('doesn’t report trouble with a hidden part', async () => {
    const document = await load('extrude-sketch-apart');
    const broken = studioStep(document).problems;
    const part = document.parts.find(candidate => broken.some(problem => problem.name === candidate.name))!;
    expect(studioStep(document, { hidden: new Set([part.id]) }).problems).toEqual([]);
  });

  it('writes the chosen unit', async () => {
    const document = await load('plate');
    expect(studioStep(document, { unit: 'in' }).text).toContain("CONVERSION_BASED_UNIT('INCH'");
    expect(studioStep(document).text).toContain('SI_UNIT(.MILLI.,.METRE.)');
  });
});
