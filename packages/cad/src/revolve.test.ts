import { describe, expect, it } from 'vitest';
import { addLine, addRectangle, createCadPart, createPlateDocument } from './document';
import { resolveDrawnPlacements } from './drawnOn';
import { cadEdgeAt } from './mateConnectors';
import { designSteps } from './designSteps';
import { evaluateCadPart } from './geometry';
import { sketchRegions } from './sketchRegions';
import { createCadDocument } from './document';
import type { CadPart, CadRevolve } from './types';

/** A sketch on the Front plane: a short axis line up x = `axisX` below a rectangle, revolved as `revolve` says. */
function revolved(revolve: Partial<CadRevolve>, axisX = 0) {
  const part: CadPart = { ...createCadPart('Part 1', 18), drawnOn: { on: { plane: 'front' }, offset: 0 } };
  const rectangle = { x: 20, y: 10, width: 20, height: 60 };
  part.sketch = addRectangle(addLine(part.sketch, { x1: axisX, y1: -20, x2: axisX, y2: -5 }), rectangle);
  const axis = part.sketch.entities.find(entity => entity.type === 'line')!.id;
  const region = sketchRegions(part.sketch).find(candidate => candidate.points.length >= 4)!;
  return { ...part, regions: [region.id], revolve: { type: 'full' as const, degrees: 360, axis, ...revolve } };
}

describe('a Revolve', () => {
  it('turns its profile about its axis line, all the way round by default', () => {
    const part = revolved({});
    const { part: shape, diagnostics } = evaluateCadPart(part);
    expect(diagnostics).toEqual([]);
    expect(shape!.revolve).toEqual({
      axis: { origin: { x: 0, y: -20 }, direction: { x: 0, y: 15 } },
      degrees: 360,
      startDegrees: 0,
      opposite: true,
    });
    expect(designSteps({ ...createCadDocument(), parts: [part] }).map(step => [step.label, step.detail])).toEqual([
      ['Sketch 1', undefined],
      ['Revolve 1', 'full'],
    ]);
  });

  it('turns by an angle one way, or half each way', () => {
    expect(evaluateCadPart(revolved({ type: 'one', degrees: 90 })).part!.revolve).toMatchObject({ degrees: 90, startDegrees: 0 });
    expect(evaluateCadPart(revolved({ type: 'symmetric', degrees: 90 })).part!.revolve).toMatchObject({ degrees: 90, startDegrees: -45 });
  });

  it('fails with no axis or a profile across its axis, and says so on its row', () => {
    const fails = (part: CadPart) => evaluateCadPart(part).diagnostics.find(d => d.code === 'revolve')?.message;
    expect(fails(revolved({ axis: undefined }))).toMatch(/Select a revolve axis/);
    expect(fails({ ...revolved({}), regions: [] })).toMatch(/Select faces or sketch regions to revolve/);
    // Angles go round modulo a full turn, none being all the way round, and aren't refused.
    expect(evaluateCadPart(revolved({ type: 'one', degrees: 0 })).part!.revolve!.degrees).toBe(360);
    expect(evaluateCadPart(revolved({ type: 'symmetric', degrees: 400 })).part!.revolve).toMatchObject({ degrees: 40, startDegrees: -20 });
    // An axis line below the rectangle whose line runs up through it.
    const across = revolved({}, 30);
    expect(fails(across)).toBe('Part 1: Revolve would create self-intersecting part.');
    const step = designSteps({ ...createCadDocument(), parts: [across] }).find(candidate => candidate.kind === 'extrude')!;
    expect(step.broken).toBe('Revolve would create self-intersecting part.');
  });
});

describe('a Revolve about a part’s edge', () => {
  it('turns about the edge where it lies in the sketch’s plane, and fails off it', () => {
    const plate = createPlateDocument({ width: 100, height: 50, thickness: 20 });
    const board = { ...plate.parts[0]!, id: 'board', drawnOn: { on: { plane: 'top' as const }, offset: 0 } };
    const at = (x: number, y: number, z: number): [number, number, number] => [x, y, z];
    const plain = { ...createCadDocument(), parts: [board] };
    const placed = resolveDrawnPlacements(plain).document;
    // The board's underside edge along y = 0 lies in the Front plane, where the sketch is.
    const front = cadEdgeAt(placed, 'board', at(0, 0, 0), at(100, 0, 0))!;
    const back = cadEdgeAt(placed, 'board', at(0, 50, 0), at(100, 50, 0))!;
    const sketch = revolved({ axis: undefined, axisEdge: { partId: 'board', ...front } });
    const resolve = (part: CadPart) => resolveDrawnPlacements({ ...plain, parts: [board, part] });
    const onFront = resolve(sketch);
    expect(onFront.diagnostics).toEqual([]);
    const shape = evaluateCadPart(onFront.document.parts[1]!).part!;
    expect(Math.abs(shape.revolve!.axis.direction.y)).toBeLessThan(1e-9);
    expect(shape.revolve!.axis.origin.y).toBeCloseTo(0, 9);
    const off = resolve(revolved({ axis: undefined, axisEdge: { partId: 'board', ...back } }));
    expect(off.diagnostics.map(d => d.message)).toEqual(['Part 1: Its revolve axis must lie in the sketch’s plane.']);
    expect(evaluateCadPart(off.document.parts[1]!).part).toBeUndefined();
  });
});
