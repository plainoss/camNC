import { describe, expect, it } from 'vitest';
import { offsetNativePrimitives, offsetNativeSeed, refreshRationalOffsets } from './offsetConstraint';
import {
  addArc,
  addBezier,
  addCircle,
  addConic,
  addConstraint,
  addEllipse,
  addLine,
  addRectangle,
  addSpline,
  createCadDocument,
  createCadPart,
  createPlateDocument,
  dimensionValueError,
  offsetSketch,
  dimensionWitnessPoints,
  measureDimension,
  parseCadDocument,
  removeConstraint,
  removeEntity,
  solveCadDocument,
  updateDimension,
  type CadConstraint,
  type CadPointEntity,
  type CadSketch,
  type CadSplineEntity,
} from './index';

const documentOf = (sketch: CadSketch) => ({ ...createCadDocument(), parts: [{ ...createCadPart(), sketch }] });
const freeze = (sketch: CadSketch): CadSketch => ({
  ...sketch,
  entities: sketch.entities.map(e => (e.type === 'point' ? { ...e, fixed: true } : e)),
});
const points = (sketch: CadSketch) => new Map(sketch.entities.filter((e): e is CadPointEntity => e.type === 'point').map(p => [p.id, p]));
async function solve(sketch: CadSketch, id: string, value: number) {
  const result = await solveCadDocument(updateDimension(documentOf(sketch), id, value));
  expect(result.sketches[0]!.status, JSON.stringify(result.diagnostics)).toBe('solved');
  return result;
}

describe('one native signed Offset driver', () => {
  it.each([8, -2])('edits a free 50×30 rectangle Offset2→%s without moving any source vertex', async value => {
    const sketch = addRectangle(createCadPart().sketch, { x: 10, y: 20, width: 50, height: 30 });
    const sourceIds = new Set(sketch.entities.map(e => e.id));
    const command = offsetSketch(sketch, { entityIds: sketch.entities.filter(e => e.type === 'line').map(e => e.id), value: 2 });
    if (!command.ok) throw Error(command.message);
    const initial = await solveCadDocument(documentOf(command.sketch));
    expect(initial.sketches[0]!.status).toBe('solved');
    expect(initial.sketches[0]!.dof).toBe(4);
    const before = initial.document.parts[0]!.sketch;
    const edited = await solveCadDocument(updateDimension(initial.document, command.dimensionId, value));
    expect(edited.sketches[0]!.status, JSON.stringify(edited.diagnostics)).toBe('solved');
    const output = edited.document.parts[0]!.sketch;
    for (const point of before.entities.filter((e): e is CadPointEntity => e.type === 'point' && sourceIds.has(e.id))) {
      expect(points(output).get(point.id)!.x).toBeCloseTo(point.x, 8);
      expect(points(output).get(point.id)!.y).toBeCloseTo(point.y, 8);
    }
    expect(edited.sketches[0]!.dof).toBe(4);
    expect(output.constraints).toEqual(updateDimension(initial.document, command.dimensionId, value).parts[0]!.sketch.constraints);
  });

  it('warms a tilted isolated finite line copy while retaining its four source freedoms', async () => {
    const sketch = addLine(createCadPart().sketch, { x1: 10, y1: 20, x2: 60, y2: 50 });
    const sourceId = sketch.entities.at(-1)!.id;
    const command = offsetSketch(sketch, { entityIds: [sourceId], value: 2 });
    if (!command.ok) throw Error(command.message);
    const initial = await solveCadDocument(documentOf(command.sketch));
    let document = initial.document;
    const original = new Map(points(document.parts[0]!.sketch));
    const source = sketch.entities.find(e => e.id === sourceId)!;
    if (source.type !== 'line') throw Error();
    for (const value of [8, -2, 5]) {
      const result = await solveCadDocument(updateDimension(document, command.dimensionId, value));
      expect(result.sketches[0]!.status, JSON.stringify(result.diagnostics)).toBe('solved');
      expect(result.sketches[0]!.dof).toBe(4);
      for (const id of [source.startId, source.endId]) {
        const actual = points(result.document.parts[0]!.sketch).get(id)!,
          expected = original.get(id)!;
        expect(actual.x).toBeCloseTo(expected.x, 8);
        expect(actual.y).toBeCloseTo(expected.y, 8);
      }
      document = result.document;
    }
  });

  it('rejects an oversized free-loop edit instead of growing its free source to accommodate the gap', async () => {
    const sketch = addRectangle(createCadPart().sketch, { x: 10, y: 20, width: 50, height: 30 });
    const command = offsetSketch(sketch, { entityIds: sketch.entities.filter(e => e.type === 'line').map(e => e.id), value: 2 });
    if (!command.ok) throw Error(command.message);
    const initial = await solveCadDocument(documentOf(command.sketch));
    const input = updateDimension(initial.document, command.dimensionId, 20),
      result = await solveCadDocument(input);
    expect(result.sketches[0]!.status).toBe('invalid');
    expect(result.document).toEqual(input);
    expect(result.diagnostics.some(d => d.code === 'invalid-offset' && d.constraintIds?.includes(command.dimensionId))).toBe(true);
  });
  it('rejects a later oversized loop edit rather than publishing a reversed inner contour', async () => {
    const document = createPlateDocument({ width: 120, height: 80 });
    const source = document.parts[0]!.sketch;
    const offset = offsetSketch(source, { entityIds: source.entities.filter(e => e.type === 'line').map(e => e.id), value: 12 });
    if (!offset.ok) throw Error(offset.message);
    document.parts[0]!.sketch = offset.sketch;
    const initial = await solveCadDocument(document);
    expect(initial.sketches[0]!.status).toBe('solved');
    const input = updateDimension(initial.document, offset.dimensionId, 50);
    const invalid = await solveCadDocument(input);
    expect(invalid.sketches[0]!.status).toBe('invalid');
    expect(invalid.document).toEqual(input);
    expect(invalid.diagnostics.some(d => d.constraintIds?.includes(offset.dimensionId) && d.severity === 'error')).toBe(true);
  });
  it('switches finite line side and retains both longitudinal endpoint positions', async () => {
    let sketch = freeze(addLine(createCadPart().sketch, { x1: 10, y1: 20, x2: 40, y2: 30 }));
    const source = sketch.entities.at(-1)!;
    const nx = -10 / Math.sqrt(1000),
      ny = 30 / Math.sqrt(1000);
    sketch = addLine(sketch, { x1: 10 + nx * 5, y1: 20 + ny * 5, x2: 40 + nx * 5, y2: 30 + ny * 5 });
    const target = sketch.entities.at(-1)!;
    sketch = addConstraint(sketch, {
      type: 'offset',
      value: 5,
      members: [{ kind: 'line', sourceId: source.id, targetId: target.id, side: 1, endpoints: true }],
    });
    const id = sketch.constraints.at(-1)!.id;
    const result = await solve(sketch, id, -8),
      output = result.document.parts[0]!.sketch;
    expect(result.sketches[0]!.dof).toBe(0);
    if (target.type !== 'line') throw Error();
    expect(points(output).get(target.startId)!.x).toBeCloseTo(10 - nx * 8, 6);
    expect(points(output).get(target.endId)!.y).toBeCloseTo(30 - ny * 8, 6);
    const dimension = output.constraints.find(c => c.id === id)! as Extract<CadConstraint, { type: 'offset' }>;
    expect(measureDimension(output, dimension)).toBeCloseTo(-8, 6);
    expect(dimensionWitnessPoints(output, dimension)).toHaveLength(2);
    expect(parseCadDocument(JSON.parse(JSON.stringify(result.document)))).toEqual(result.document);
    const released = await solveCadDocument(documentOf(removeConstraint(output, id)));
    expect(released.sketches[0]!.dof).toBe(4);
    expect(removeEntity(output, source.id).constraints.some(c => c.id === id)).toBe(false);
  });

  it.each(['circle', 'arc'] as const)('links %s radius difference across both value signs and later source edits', async kind => {
    let sketch =
      kind === 'circle'
        ? addCircle(createCadPart().sketch, { x: 30, y: 40, radius: 10 })
        : addArc(createCadPart().sketch, { cx: 30, cy: 40, radius: 10, startAngle: 0.4, endAngle: 3.1 });
    const source = sketch.entities.at(-1)!;
    if (source.type !== 'arc' && source.type !== 'circle') throw Error();
    sketch = {
      ...sketch,
      entities: sketch.entities.map(e => (e.id === source.centerId && e.type === 'point' ? { ...e, fixed: true } : e)),
    };
    sketch = addConstraint(sketch, { type: 'radius', entityId: source.id, value: 10 });
    const radiusId = sketch.constraints.at(-1)!.id;
    if (source.type === 'arc') {
      const start = points(sketch).get(source.startId)!;
      sketch = addConstraint(sketch, { type: 'positionY', pointId: start.id, value: start.y });
      const end = points(sketch).get(source.endId)!;
      sketch = addConstraint(sketch, { type: 'positionY', pointId: end.id, value: end.y });
    }
    // Separate center IDs are intentional: concentricity belongs to the offset group.
    const centerId = crypto.randomUUID();
    const target =
      source.type === 'circle'
        ? { ...source, id: crypto.randomUUID(), centerId, radius: 15 }
        : { ...source, id: crypto.randomUUID(), centerId, startId: crypto.randomUUID(), endId: crypto.randomUUID(), radius: 15 };
    sketch.entities.push({ id: centerId, type: 'point', x: 30, y: 40 });
    if (target.type === 'arc')
      for (const [id, angle] of [
        [target.startId, target.startAngle],
        [target.endId, target.endAngle],
      ] as const)
        sketch.entities.push({ id, type: 'point', x: 30 + 15 * Math.cos(angle), y: 40 + 15 * Math.sin(angle) });
    sketch.entities.push(target);
    sketch = addConstraint(sketch, {
      type: 'offset',
      value: 5,
      members: [
        { kind, sourceId: source.id, targetId: target.id, side: 1, ...(kind === 'arc' ? { endpoints: true } : {}) } as Extract<
          CadConstraint,
          { type: 'offset' }
        >['members'][number],
      ],
    });
    const id = sketch.constraints.at(-1)!.id;
    const first = await solve(sketch, id, -3),
      changed = updateDimension(first.document, radiusId, 12);
    const result = await solveCadDocument(changed);
    expect(result.sketches[0]!.status, JSON.stringify(result.diagnostics)).toBe('solved');
    const copy = result.document.parts[0]!.sketch.entities.find(e => e.id === target.id)!;
    if (copy.type !== 'circle' && copy.type !== 'arc') throw Error();
    expect(copy.radius).toBeCloseTo(9, 6);
    if (copy.type === 'arc') {
      const original = result.document.parts[0]!.sketch.entities.find(e => e.id === source.id)!;
      if (original.type !== 'arc') throw Error();
      expect(copy.startAngle).toBeCloseTo(original.startAngle, 6);
      expect(copy.endAngle).toBeCloseTo(original.endAngle, 6);
    }
  });

  it('rejects zero offset and malformed serialized ownership instead of throwing in the compiler', () => {
    expect(dimensionValueError({ type: 'offset' }, 0)).toMatch(/zero/);
    expect(dimensionValueError({ type: 'offset' }, -5)).toBeNull();
    expect(dimensionValueError({ type: 'offset', driven: true }, 0)).toBeNull();
    const doc = documentOf(createCadPart().sketch);
    doc.parts[0]!.sketch.constraints.push({ id: 'bad', type: 'offset', value: 5, members: null } as unknown as CadConstraint);
    expect(() => parseCadDocument(doc)).toThrow();
  });

  it('does not turn a merely tangent free source into a permanent tangent driver', () => {
    let sketch = addLine(createCadPart().sketch, { x1: 20, y1: 0, x2: 100, y2: 0 });
    const sourceLine = sketch.entities.at(-1)!;
    sketch = addArc(sketch, { cx: 100, cy: 20, radius: 20, startAngle: -Math.PI / 2, endAngle: Math.PI / 2 });
    const sourceArc = sketch.entities.at(-1)!;
    sketch = addLine(sketch, { x1: 20, y1: 5, x2: 100, y2: 5 });
    const targetLine = sketch.entities.at(-1)!;
    sketch = addArc(sketch, { cx: 100, cy: 20, radius: 15, startAngle: -Math.PI / 2, endAngle: Math.PI / 2 });
    const targetArc = sketch.entities.at(-1)!;
    const constraint: Extract<CadConstraint, { type: 'offset' }> = {
      id: 'group',
      type: 'offset',
      value: 5,
      members: [
        { kind: 'line', sourceId: sourceLine.id, targetId: targetLine.id, side: 1, endpoints: false },
        { kind: 'arc', sourceId: sourceArc.id, targetId: targetArc.id, side: -1, endpoints: false },
      ],
    };
    const entities = new Map(sketch.entities.map(e => [e.id, e]));
    expect(offsetNativePrimitives(constraint, entities, []).some(p => p.type === 'angle_via_point')).toBe(false);
    sketch = addConstraint(sketch, { type: 'tangent', entityAId: sourceLine.id, entityBId: sourceArc.id });
    expect(offsetNativePrimitives(constraint, entities, sketch.constraints).filter(p => p.type === 'angle_via_point')).toHaveLength(1);
  });

  it('checks fully fixed line copies but leaves a fixed-center circle radius free', async () => {
    let sketch = freeze(addLine(createCadPart().sketch, { x1: 10, y1: 20, x2: 40, y2: 20 }));
    const source = sketch.entities.at(-1)!;
    sketch = freeze(addLine(sketch, { x1: 10, y1: 25, x2: 40, y2: 25 }));
    const target = sketch.entities.at(-1)!;
    sketch = addConstraint(sketch, {
      type: 'offset',
      value: 5,
      members: [{ kind: 'line', sourceId: source.id, targetId: target.id, side: 1, endpoints: true }],
    });
    const id = sketch.constraints.at(-1)!.id;
    expect((await solveCadDocument(documentOf(sketch))).sketches[0]!.status).toBe('solved');
    const failed = await solveCadDocument(updateDimension(documentOf(sketch), id, 8));
    expect(failed.sketches[0]!.status).toBe('conflict');
    expect(failed.diagnostics.some(d => d.constraintIds?.includes(id))).toBe(true);
    let circles = addCircle(createCadPart().sketch, { x: 20, y: 20, radius: 10 });
    const a = circles.entities.at(-1)!;
    // Do not deduplicate centers in this controlled compilation fixture.
    const centerId = crypto.randomUUID(),
      b = { id: crypto.randomUUID(), type: 'circle' as const, centerId, radius: 15 };
    circles.entities.push({ id: centerId, type: 'point', fixed: true, x: 20, y: 20 }, b);
    circles = addConstraint(freeze(circles), { type: 'radius', entityId: a.id, value: 10 });
    circles = addConstraint(circles, { type: 'offset', value: 5, members: [{ kind: 'circle', sourceId: a.id, targetId: b.id, side: 1 }] });
    const solved = await solve(circles, circles.constraints.at(-1)!.id, 8);
    expect(solved.document.parts[0]!.sketch.entities.find(e => e.id === b.id)).toMatchObject({ radius: 18 });
  });

  it('compiles open-end line and arc members without foot/redundant angle equations and validates openEnd serialization', async () => {
    // Non-tangent line + arc open chain verifies exact zero-redundancy compilation without tangentJoins.
    const startAngle = -Math.PI / 3;
    const joinX = 60 + 20 * Math.cos(startAngle),
      joinY = 20 + 20 * Math.sin(startAngle);
    let sketch = freeze(addLine(createCadPart().sketch, { x1: 0, y1: joinY, x2: joinX, y2: joinY }));
    const sourceLine = sketch.entities.at(-1)!;
    sketch = freeze(addArc(sketch, { cx: 60, cy: 20, radius: 20, startAngle, endAngle: Math.PI / 2 }));
    const sourceArc = sketch.entities.at(-1)!;
    const offset = offsetSketch(sketch, { entityIds: [sourceLine.id, sourceArc.id], value: 5 });
    if (!offset.ok) throw new Error(offset.message);
    const group = offset.sketch.constraints.find(c => c.id === offset.dimensionId)!;
    if (group.type !== 'offset') throw new Error('Missing offset');
    const entities = new Map(offset.sketch.entities.map(e => [e.id, e]));
    const primitives = offsetNativePrimitives(group, entities, offset.sketch.constraints);
    expect(primitives.some(p => p.type === 'point_on_line_pl')).toBe(false);
    expect(primitives.filter(p => p.type === 'parallel')).toHaveLength(1);
    expect(primitives.filter(p => p.type === 'l2l_angle_ll')).toHaveLength(1);
    expect(primitives.filter(p => p.type === 'p2p_distance')).toHaveLength(1);
    expect(primitives.filter(p => p.type === 'equal')).toEqual([
      expect.objectContaining({ param1: { o_id: sourceArc.id, prop: 'end_angle' } }),
    ]);

    const doc = documentOf(offset.sketch);
    const initial = await solveCadDocument(doc);
    expect(initial.sketches[0]!.status, JSON.stringify(initial.diagnostics)).toBe('solved');
    expect(initial.sketches[0]!.dof).toBe(0);
    expect(initial.diagnostics.filter(d => d.code === 'redundant-constraint')).toEqual([]);
    expect(measureDimension(initial.document.parts[0]!.sketch, group)).toBeCloseTo(5, 6);
    expect(dimensionWitnessPoints(initial.document.parts[0]!.sketch, group)).toHaveLength(2);

    const flipped = await solveCadDocument(updateDimension(initial.document, offset.dimensionId, -5));
    expect(flipped.sketches[0]!.status, JSON.stringify(flipped.diagnostics)).toBe('solved');
    expect(flipped.sketches[0]!.dof).toBe(0);
    expect(measureDimension(flipped.document.parts[0]!.sketch, group)).toBeCloseTo(-5, 6);

    const collapsed = updateDimension(initial.document, offset.dimensionId, 25);
    const invalid = await solveCadDocument(collapsed);
    expect(invalid.sketches[0]!.status).toBe('invalid');
    expect(invalid.document).toEqual(collapsed);

    let uSketch = freeze(addLine(createCadPart().sketch, { x1: 0, y1: 50, x2: 0, y2: 0 }));
    uSketch = freeze(addLine(uSketch, { x1: 0, y1: 0, x2: 40, y2: 0 }));
    uSketch = freeze(addLine(uSketch, { x1: 40, y1: 0, x2: 40, y2: 50 }));
    const uOffset = offsetSketch(uSketch, {
      entityIds: uSketch.entities.filter(e => e.type === 'line').map(e => e.id),
      value: 5,
    });
    if (!uOffset.ok) throw new Error(uOffset.message);
    const uInitial = await solveCadDocument(documentOf(uOffset.sketch));
    expect(uInitial.sketches[0]!.status).toBe('solved');
    expect(uInitial.sketches[0]!.dof).toBe(0);
    expect(uInitial.diagnostics.filter(d => d.code === 'redundant-constraint')).toEqual([]);
    const uReversed = updateDimension(uInitial.document, uOffset.dimensionId, 25);
    const uInvalid = await solveCadDocument(uReversed);
    expect(uInvalid.sketches[0]!.status).toBe('invalid');
    expect(uInvalid.document).toEqual(uReversed);
    expect(uInvalid.diagnostics.some(d => d.code === 'invalid-offset' && d.constraintIds?.includes(uOffset.dimensionId))).toBe(true);

    const badEnd = structuredClone(doc);
    const badOffset = badEnd.parts[0]!.sketch.constraints.find(c => c.id === offset.dimensionId)!;
    if (badOffset.type !== 'offset') throw new Error('Missing offset');
    (badOffset.members[0] as { openEnd?: string }).openEnd = 'middle';
    expect(() => parseCadDocument(badEnd)).toThrow();

    let circleDoc = documentOf(addCircle(createCadPart().sketch, { x: 0, y: 0, radius: 20 }));
    const circle = circleDoc.parts[0]!.sketch.entities.find(e => e.type === 'circle')!;
    const circleOffset = offsetSketch(circleDoc.parts[0]!.sketch, { entityIds: [circle.id], value: 5 });
    if (!circleOffset.ok) throw new Error(circleOffset.message);
    circleDoc = documentOf(circleOffset.sketch);
    const circleGroup = circleDoc.parts[0]!.sketch.constraints.find(c => c.id === circleOffset.dimensionId)!;
    if (circleGroup.type !== 'offset') throw new Error('Missing circle offset');
    (circleGroup.members[0] as { openEnd?: string }).openEnd = 'start';
    expect(() => parseCadDocument(circleDoc)).toThrow();
  });

  it('computes witnesses, signed measureOffset, zero-DOF pins, topological seed/refresh, and invalid-offset rejection on rational curves', async () => {
    // 1. Fully constrained ellipse offset -> zero DOF, exact witness & signed measureOffset, and invalid-offset on cusp edit
    let eSketch = addEllipse(createCadPart().sketch, {
      center: { x: 50, y: 40 },
      axis: { x: 90, y: 40 },
      through: { x: 50, y: 60 },
    });
    const ellipse = eSketch.entities.find(e => e.type === 'ellipse')!;
    if (ellipse.type !== 'ellipse') throw new Error('Expected ellipse');
    eSketch = {
      ...eSketch,
      entities: eSketch.entities.map(e => (e.type === 'point' && e.id === ellipse.centerId ? { ...e, fixed: true } : e)),
    };
    eSketch = addConstraint(eSketch, { type: 'horizontalPoints', pointAId: ellipse.majorStartId, pointBId: ellipse.majorEndId });
    eSketch = addConstraint(eSketch, { type: 'distance', pointAId: ellipse.majorStartId, pointBId: ellipse.majorEndId, value: 80 });
    eSketch = addConstraint(eSketch, { type: 'distance', pointAId: ellipse.minorStartId, pointBId: ellipse.minorEndId, value: 40 });
    const eOffset = offsetSketch(eSketch, { entityIds: [ellipse.id], value: 5 });
    if (!eOffset.ok) throw new Error(eOffset.message);

    const solvedEllipse = await solveCadDocument(documentOf(eOffset.sketch));
    expect(solvedEllipse.sketches[0]!.status, JSON.stringify(solvedEllipse.diagnostics)).toBe('solved');
    expect(solvedEllipse.sketches[0]!.dof).toBe(0);
    expect(solvedEllipse.diagnostics.filter(d => d.code === 'redundant-constraint')).toEqual([]);
    const eConstraint = solvedEllipse.document.parts[0]!.sketch.constraints.find(c => c.id === eOffset.dimensionId)!;
    expect(
      measureDimension(solvedEllipse.document.parts[0]!.sketch, eConstraint as Extract<CadConstraint, { type: 'offset' }>)
    ).toBeCloseTo(5, 4);
    expect(
      dimensionWitnessPoints(solvedEllipse.document.parts[0]!.sketch, eConstraint as Extract<CadConstraint, { type: 'offset' }>)
    ).toHaveLength(2);

    // Chained offset-of-offset verifies topological ordering in offsetNativeSeed and refreshRationalOffsets
    const secondOffset = offsetSketch(solvedEllipse.document.parts[0]!.sketch, { entityIds: [eOffset.entityIds[0]!], value: -4 });
    if (!secondOffset.ok) throw new Error(secondOffset.message);
    const editedChain = updateDimension(documentOf(secondOffset.sketch), eOffset.dimensionId, -6);
    const seeded = offsetNativeSeed(editedChain.parts[0]!.sketch);
    const outerTarget = seeded.get(secondOffset.entityIds[0]!) as CadSplineEntity;
    expect(outerTarget.type).toBe('spline');
    const chainSolved = await solveCadDocument(editedChain);
    expect(chainSolved.sketches[0]!.status, JSON.stringify(chainSolved.diagnostics)).toBe('solved');
    expect(chainSolved.sketches[0]!.dof).toBe(0);

    // Oversized edit triggering cusp (b^2 / a = 10 -> 12) returns invalid-offset without mutating document
    const cuspInput = updateDimension(solvedEllipse.document, eOffset.dimensionId, 12);
    const cuspResult = await solveCadDocument(cuspInput);
    expect(cuspResult.sketches[0]!.status).toBe('invalid');
    expect(cuspResult.document).toEqual(cuspInput);
    expect(cuspResult.diagnostics.some(d => d.code === 'invalid-offset' && d.constraintIds?.includes(eOffset.dimensionId))).toBe(true);

    // 2. Open conic + bezier + spline witness, signed measureOffset, and direct refreshRationalOffsets
    const cSketch = freeze(
      addConic(createCadPart().sketch, { start: { x: 0, y: 0 }, end: { x: 60, y: 0 }, control: { x: 30, y: 30 }, rho: 0.5 })
    );
    const conic = cSketch.entities.find(e => e.type === 'conic')!;
    const cOffset = offsetSketch(cSketch, { entityIds: [conic.id], value: -7 });
    if (!cOffset.ok) throw new Error(cOffset.message);
    const cGroup = cOffset.sketch.constraints.find(c => c.id === cOffset.dimensionId)!;
    expect(measureDimension(cOffset.sketch, cGroup as Extract<CadConstraint, { type: 'offset' }>)).toBeCloseTo(-7, 4);
    expect(dimensionWitnessPoints(cOffset.sketch, cGroup as Extract<CadConstraint, { type: 'offset' }>)).toHaveLength(2);

    const refreshedSketch = structuredClone(cOffset.sketch);
    (refreshedSketch.constraints.find(c => c.id === cOffset.dimensionId) as { value: number }).value = 4;
    expect(refreshRationalOffsets(refreshedSketch)).toEqual([]);
    expect(
      measureDimension(
        refreshedSketch,
        refreshedSketch.constraints.find(c => c.id === cOffset.dimensionId) as Extract<CadConstraint, { type: 'offset' }>
      )
    ).toBeCloseTo(4, 4);

    // 3. Mixed line + bezier chain openEnd witness & zero-DOF solve
    let mSketch = freeze(addLine(createCadPart().sketch, { x1: 0, y1: 0, x2: 40, y2: 0 }));
    mSketch = freeze(
      addBezier(mSketch, {
        points: [
          { x: 40, y: 0 },
          { x: 60, y: 0 },
          { x: 80, y: 20 },
        ],
      })
    );
    const [mLine, mBez] = mSketch.entities.filter(e => e.type !== 'point' && !e.construction);
    const mOffset = offsetSketch(mSketch, { entityIds: [mLine!.id, mBez!.id], value: 5 });
    if (!mOffset.ok) throw new Error(mOffset.message);
    const mSolved = await solveCadDocument(documentOf(mOffset.sketch));
    expect(mSolved.sketches[0]!.status, JSON.stringify(mSolved.diagnostics)).toBe('solved');
    expect(mSolved.sketches[0]!.dof).toBe(0);
    expect(mSolved.diagnostics.filter(d => d.code === 'redundant-constraint')).toEqual([]);

    // 4. Malformed rational offset member validation in parseCadDocument
    const badClosedWithEndpoints = structuredClone(documentOf(eOffset.sketch));
    const badClosedConstraint = badClosedWithEndpoints.parts[0]!.sketch.constraints.find(c => c.id === eOffset.dimensionId)!;
    if (badClosedConstraint.type !== 'offset') throw new Error('Missing ellipse offset');
    (badClosedConstraint.members[0] as { endpoints?: boolean }).endpoints = true;
    expect(() => parseCadDocument(badClosedWithEndpoints)).toThrow();

    const badOpenWithoutEndpoints = structuredClone(documentOf(cOffset.sketch));
    const badOpenConstraint = badOpenWithoutEndpoints.parts[0]!.sketch.constraints.find(c => c.id === cOffset.dimensionId)!;
    if (badOpenConstraint.type !== 'offset') throw new Error('Missing conic offset');
    delete (badOpenConstraint.members[0] as { endpoints?: boolean }).endpoints;
    expect(() => parseCadDocument(badOpenWithoutEndpoints)).toThrow();

    const closedSp = addSpline(createCadPart().sketch, {
      closed: true,
      points: [
        { x: 0, y: 0 },
        { x: 40, y: 0 },
        { x: 40, y: 40 },
        { x: 0, y: 40 },
      ],
    });
    const closedSpRes = offsetSketch(closedSp, { entityIds: [closedSp.entities.find(e => e.type === 'spline')!.id], value: 3 });
    if (!closedSpRes.ok) throw new Error(closedSpRes.message);
    const badClosedOpenEnd = structuredClone(documentOf(closedSpRes.sketch));
    const badSpConstraint = badClosedOpenEnd.parts[0]!.sketch.constraints.find(c => c.id === closedSpRes.dimensionId)!;
    if (badSpConstraint.type !== 'offset') throw new Error('Missing spline offset');
    (badSpConstraint.members[0] as { openEnd?: string }).openEnd = 'start';
    expect(() => parseCadDocument(badClosedOpenEnd)).toThrow();
  });

  it('re-solves mixed arc+bezier+line closed loops when a source dimension moves an arc endpoint past the offset arc radius', async () => {
    const aEnd = 0.2;
    let sk = createCadPart().sketch;
    sk = addLine(sk, { x1: 0, y1: 0, x2: 40, y2: 0 });
    sk = addArc(sk, { cx: 0, cy: 0, radius: 40, startAngle: 0, endAngle: aEnd });
    sk = addBezier(sk, {
      points: [
        { x: 40 * Math.cos(aEnd), y: 40 * Math.sin(aEnd) },
        { x: 15, y: 70 },
        { x: 0, y: 75 },
      ],
    });
    sk = addLine(sk, { x1: 0, y1: 75, x2: 0, y2: 0 });

    const [bot, arc, bez, lft] = sk.entities.filter(e => e.type !== 'point') as [
      Extract<CadSketch['entities'][number], { type: 'line' }>,
      Extract<CadSketch['entities'][number], { type: 'arc' }>,
      Extract<CadSketch['entities'][number], { type: 'bezier' }>,
      Extract<CadSketch['entities'][number], { type: 'line' }>,
    ];
    sk = addConstraint(sk, { type: 'coincident', pointAId: bot.startId, pointBId: `${sk.id}:origin` });
    sk = addConstraint(sk, { type: 'coincident', pointAId: arc.centerId, pointBId: `${sk.id}:origin` });
    sk = addConstraint(sk, { type: 'coincident', pointAId: bot.endId, pointBId: arc.startId });
    sk = addConstraint(sk, { type: 'coincident', pointAId: arc.endId, pointBId: bez.startId });
    sk = addConstraint(sk, { type: 'coincident', pointAId: bez.endId, pointBId: lft.startId });
    sk = addConstraint(sk, { type: 'coincident', pointAId: lft.endId, pointBId: bot.startId });
    sk = addConstraint(sk, { type: 'horizontal', entityId: bot.id });
    sk = addConstraint(sk, { type: 'vertical', entityId: lft.id });
    sk = addConstraint(sk, { type: 'distanceX', pointAId: bot.startId, pointBId: bot.endId, value: 40, label: 'R' });
    sk = addConstraint(sk, { type: 'distanceY', pointAId: lft.endId, pointBId: lft.startId, value: 75, label: 'H' });
    sk = addConstraint(sk, {
      type: 'distanceY',
      pointAId: arc.centerId,
      pointBId: arc.endId,
      value: 40 * Math.sin(aEnd),
      label: 'ArcEndY',
    });
    const ctrl = points(sk).get(bez.controlPointIds[1]!)!;
    sk = addConstraint(sk, { type: 'distanceX', pointAId: `${sk.id}:origin`, pointBId: ctrl.id, value: ctrl.x });
    sk = addConstraint(sk, { type: 'distanceY', pointAId: `${sk.id}:origin`, pointBId: ctrl.id, value: ctrl.y });

    const base = await solveCadDocument(documentOf(sk));
    expect(base.status).toBe('solved');
    expect(base.sketches[0]!.dof).toBe(0);

    const off = offsetSketch(base.document.parts[0]!.sketch, { entityIds: [bot.id], value: 5, wholeLoop: true });
    if (!off.ok) throw new Error(off.message);
    const s0 = await solveCadDocument(documentOf(off.sketch));
    expect(s0.status).toBe('solved');
    expect(s0.sketches[0]!.dof).toBe(0);

    const arcEndYId = s0.document.parts[0]!.sketch.constraints.find(c => c.label === 'ArcEndY')!.id;
    const moved = await solveCadDocument(updateDimension(s0.document, arcEndYId, 38));
    expect(moved.status, JSON.stringify(moved.diagnostics)).toBe('solved');
    expect(moved.sketches[0]!.dof).toBe(0);
    expect(moved.parts[0]!.holes).toHaveLength(1);
  });
});
