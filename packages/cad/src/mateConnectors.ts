import { cadFaceFrame, cadPartEdge } from './drawnOn';
import type { CadDocument, CadMateConnector } from './types';

type Vec3 = [number, number, number];

/** A mate connector where it is in the studio: its origin and its unit X, Y and Z axes. */
export interface CadConnectorFrame {
  origin: Vec3;
  x: Vec3;
  y: Vec3;
  z: Vec3;
}

const tidy = (value: number) => Math.round(value * 1e9) / 1e9 || 0;
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v: Vec3): Vec3 => {
  const length = Math.hypot(...v);
  return v.map(value => value / length) as Vec3;
};
const sum = (...terms: [Vec3, number][]): Vec3 => [0, 1, 2].map(axis => terms.reduce((total, [v, k]) => total + v[axis]! * k, 0)) as Vec3;

/**
 * Where a mate connector is, or why it can't be worked out. It sits at the middle of its edge with Z along the edge and
 * X out of the side face; Realign takes its axes from a plane or face; Move then shifts it along its axes and turns it
 * about one of them, counterclockwise looking against that axis.
 */
export function cadConnectorFrame(document: CadDocument, connector: CadMateConnector): CadConnectorFrame | { error: string } {
  const edge = cadPartEdge(document, connector.at);
  if ('error' in edge) return edge;
  let origin = sum([edge.a, 0.5], [edge.b, 0.5]);
  let z = unit(sum([edge.b, 1], [edge.a, -1])),
    x = edge.outward,
    y = cross(z, x);
  if (connector.realign) {
    const plane = cadFaceFrame(document, connector.realign);
    if ('error' in plane) return plane;
    [x, y, z] = [plane.x, plane.y, plane.normal];
  }
  const by = connector.move?.by;
  if (by) origin = sum([origin, 1], [x, by[0]], [y, by[1]], [z, by[2]]);
  const rotate = connector.move?.rotate;
  if (rotate && rotate.degrees) {
    const angle = (rotate.degrees * Math.PI) / 180,
      c = Math.cos(angle),
      s = Math.sin(angle);
    // Each pair of axes turns in its own plane, the right-hand way about the third.
    if (rotate.axis === 'x') [y, z] = [sum([y, c], [z, s]), sum([z, c], [y, -s])];
    else if (rotate.axis === 'y') [z, x] = [sum([z, c], [x, s]), sum([x, c], [z, -s])];
    else [x, y] = [sum([x, c], [y, s]), sum([y, c], [x, -s])];
  }
  const tidied = (v: Vec3) => v.map(tidy) as Vec3;
  return { origin: tidied(origin), x: tidied(x), y: tidied(y), z: tidied(z) };
}

/** A mate connector's frame by its ID, or null when it or what it's on is gone. */
export function cadConnectorFrameById(document: CadDocument, id: string): CadConnectorFrame | null {
  const connector = document.mateConnectors?.find(candidate => candidate.id === id);
  if (!connector) return null;
  const frame = cadConnectorFrame(document, connector);
  return 'error' in frame ? null : frame;
}

/** A new mate connector's name: Mate connector 1, 2, … after the highest one there is. */
export function nextMateConnectorName(document: CadDocument): string {
  const numbers = (document.mateConnectors ?? []).map(connector => Number(/^Mate connector (\d+)$/.exec(connector.name)?.[1] ?? 0));
  return `Mate connector ${Math.max(0, ...numbers) + 1}`;
}

/** The document with a mate connector added, or changed in place when one with its ID is there. */
export function setMateConnector(document: CadDocument, connector: CadMateConnector): CadDocument {
  const list = document.mateConnectors ?? [];
  const mateConnectors = list.some(candidate => candidate.id === connector.id)
    ? list.map(candidate => (candidate.id === connector.id ? connector : candidate))
    : [...list, connector];
  return { ...document, revision: document.revision + 1, mateConnectors };
}

/** Deletes a mate connector. What went along it keeps its own direction, `along`. */
export function removeMateConnector(document: CadDocument, id: string): CadDocument {
  const mateConnectors = document.mateConnectors?.filter(connector => connector.id !== id);
  const next: CadDocument = { ...document, revision: document.revision + 1, mateConnectors };
  if (!mateConnectors?.length) delete next.mateConnectors;
  return next;
}

/** The mate connectors that sit on a part, by the part's ID. */
export const connectorsOnPart = (document: CadDocument, partId: string) =>
  (document.mateConnectors ?? []).filter(connector => connector.at.partId === partId);

/**
 * The straight edge of a part that runs from `a` to `b` in the studio, either way round, as a click on it in the view
 * gives it: its sketch line and whether it's on the top or the underside. Null when it's no such edge.
 */
export function cadEdgeAt(document: CadDocument, partId: string, a: Vec3, b: Vec3): { edge: string; side: 'top' | 'underside' } | null {
  const part = document.parts.find(candidate => candidate.id === partId);
  if (!part) return null;
  const near = (p: Vec3, q: Vec3) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < 1e-3;
  for (const entity of part.sketch.entities) {
    if (entity.type !== 'line' || entity.construction) continue;
    for (const side of ['top', 'underside'] as const) {
      const found = cadPartEdge(document, { partId, edge: entity.id, side });
      if ('error' in found) break;
      if ((near(found.a, a) && near(found.b, b)) || (near(found.a, b) && near(found.b, a))) return { edge: entity.id, side };
    }
  }
  return null;
}
