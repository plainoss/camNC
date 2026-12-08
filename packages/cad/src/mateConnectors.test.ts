import { describe, expect, it } from 'vitest';
import { cadDirectionVector } from './directions';
import { createPlateDocument, parseCadDocument } from './document';
import { resolveDrawnPlacements } from './drawnOn';
import { evaluateCadPart } from './geometry';
import { solveCadDocument } from './solver';
import { cadConnectorFrame, cadEdgeAt, nextMateConnectorName, removeMateConnector, setMateConnector } from './mateConnectors';
import type { CadDocument, CadMateConnector, CadPoint } from './types';

/** A seat 400 wide and 300 deep, 22 thick, on the top plane, and the line of its left edge. */
function seat() {
  const plate = createPlateDocument({ width: 400, height: 300, thickness: 22 });
  const part = { ...plate.parts[0]!, drawnOn: { on: { plane: 'top' as const }, offset: 0 } };
  const document: CadDocument = resolveDrawnPlacements({ ...plate, parts: [part] }).document;
  const at = (id: string) => part.sketch.entities.find(entity => entity.id === id) as CadPoint;
  const left = part.sketch.entities.find(entity => entity.type === 'line' && at(entity.startId).x === 0 && at(entity.endId).x === 0)!;
  return { document, partId: part.id, edge: left.id };
}

const connector = (partId: string, edge: string, more: Partial<CadMateConnector> = {}): CadMateConnector => ({
  id: 'mc1',
  name: 'Mate connector 1',
  at: { partId, edge, side: 'top' },
  ...more,
});

const close = (actual: number[], expected: number[], digits = 9) =>
  actual.forEach((value, i) => expect(value).toBeCloseTo(expected[i]!, digits));

describe('mate connectors', () => {
  it('sit at the middle of an edge, Z along it and X out of the side', () => {
    const { document, partId, edge } = seat();
    const frame = cadConnectorFrame(document, connector(partId, edge));
    if ('error' in frame) throw new Error(frame.error);
    close(frame.origin, [0, 150, 22]);
    // Counterclockwise round the seat, its left edge runs from the back to the front.
    close(frame.z, [0, -1, 0]);
    close(frame.x, [-1, 0, 0]);
    close(frame.y, [0, 0, -1]);
  });

  it('take their axes from a plane when realigned, and turn about their own Y', () => {
    const { document, partId, edge } = seat();
    const frame = cadConnectorFrame(
      document,
      connector(partId, edge, { realign: { plane: 'top' }, move: { rotate: { axis: 'y', degrees: -9 } } })
    );
    if ('error' in frame) throw new Error(frame.error);
    close(frame.origin, [0, 150, 22]);
    const s = Math.sin((9 * Math.PI) / 180),
      c = Math.cos((9 * Math.PI) / 180);
    // Tilted 9° off upright, away from the seat on its left.
    close(frame.z, [-s, 0, c]);
    close(frame.x, [c, 0, s]);
    close(frame.y, [0, 1, 0]);
  });

  it('move along their own axes before turning', () => {
    const { document, partId, edge } = seat();
    const frame = cadConnectorFrame(document, connector(partId, edge, { realign: { plane: 'top' }, move: { by: [10, 0, 5] } }));
    if ('error' in frame) throw new Error(frame.error);
    close(frame.origin, [10, 150, 27]);
  });

  it('give a direction along their Z, and say when what they sit on is gone', () => {
    const { document, partId, edge } = seat();
    const withConnector = setMateConnector(document, connector(partId, edge, { realign: { plane: 'front' } }));
    expect(cadDirectionVector(withConnector, { along: { plane: 'top' }, connector: 'mc1' })).toEqual(
      cadDirectionVector(withConnector, { along: { plane: 'front' } })
    );
    // Gone, the direction falls back to what it was picked along.
    expect(cadDirectionVector(removeMateConnector(withConnector, 'mc1'), { along: { plane: 'top' }, connector: 'mc1' })).toEqual([0, 0, 1]);
    expect(cadConnectorFrame(document, connector(partId, 'nothing'))).toHaveProperty('error');
  });

  it('are numbered, and load back from a saved design', () => {
    const { document, partId, edge } = seat();
    expect(nextMateConnectorName(document)).toBe('Mate connector 1');
    const saved = setMateConnector(document, connector(partId, edge, { move: { rotate: { axis: 'y', degrees: -9 } } }));
    expect(nextMateConnectorName(saved)).toBe('Mate connector 2');
    expect(parseCadDocument(JSON.parse(JSON.stringify(saved))).mateConnectors).toEqual(saved.mateConnectors);
    expect(() => parseCadDocument({ ...saved, mateConnectors: [{ ...saved.mateConnectors![0], at: { partId } }] })).toThrow();
  });

  it('turn by an angle that follows a variable', async () => {
    const { document, partId, edge } = seat();
    const withConnector = setMateConnector(
      { ...document, variables: [{ id: 'v', name: 'rake', expression: '-12 deg' }] },
      connector(partId, edge, { move: { rotate: { axis: 'y', degrees: -9, degreesExpression: 'rake' } } })
    );
    const solved = (await solveCadDocument(withConnector)).document;
    expect(solved.mateConnectors![0]!.move!.rotate!.degrees).toBe(-12);
  });
});

describe('an edge picked in the view', () => {
  it('is found as the part’s sketch line, on its top or underside, either way round', () => {
    const { document, partId, edge } = seat();
    expect(cadEdgeAt(document, partId, [0, 0, 22], [0, 300, 22])).toEqual({ edge, side: 'top' });
    expect(cadEdgeAt(document, partId, [0, 300, 0], [0, 0, 0])).toEqual({ edge, side: 'underside' });
    expect(cadEdgeAt(document, partId, [0, 0, 0], [0, 0, 22])).toBeNull();
  });
});

describe('an extrude along a mate connector', () => {
  const withLeg = (rotate: number, realign = true) => {
    const { document, partId, edge } = seat();
    const leg = {
      ...document.parts[0]!,
      id: 'leg',
      name: 'Leg',
      thickness: 488,
      direction: { along: { plane: 'top' as const }, connector: 'mc1' },
    };
    return setMateConnector(
      { ...document, parts: [...document.parts, leg] },
      connector(partId, edge, { ...(realign && { realign: { plane: 'top' } }), move: { rotate: { axis: 'y', degrees: rotate } } })
    );
  };

  it('slants the part along the connector’s Z, as long as its thickness, and it follows the connector', () => {
    const { document, diagnostics } = resolveDrawnPlacements(withLeg(-9));
    expect(diagnostics).toEqual([]);
    const leg = document.parts.find(part => part.id === 'leg')!;
    const s = Math.sin((9 * Math.PI) / 180),
      c = Math.cos((9 * Math.PI) / 180);
    close(leg.slant!, [-488 * s, 0, 488 * c], 6);
    const evaluated = evaluateCadPart(leg).part!;
    expect(evaluated.slant).toEqual(leg.slant);
    expect(evaluated.thickness).toBeCloseTo(488 * c, 6);
    close(
      resolveDrawnPlacements(withLeg(-15)).document.parts[1]!.slant!,
      [-488 * Math.sin(Math.PI / 12), 0, 488 * Math.cos(Math.PI / 12)],
      6
    );
  });

  it('fails along a connector whose Z lies in the sketch’s plane, as one left along its edge does', () => {
    const { document, diagnostics } = resolveDrawnPlacements(withLeg(0, false));
    expect(document.parts[1]!.slant).toBeUndefined();
    expect(diagnostics).toEqual([expect.objectContaining({ code: 'extrude-direction', partId: 'leg' })]);
    expect(diagnostics[0]!.message).toMatch(/parallel to the profile/);
  });
});
