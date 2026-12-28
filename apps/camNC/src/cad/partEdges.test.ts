import { addCircle, createCadDocument, createPlateDocument } from '@wbcnc/cad';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { BodyMesh } from '@/viewport/modelTypes';
import { assemblyModel } from './assemblyModel';
import { partCornerInference } from './partCornerInference';
import { attachPiercingEdges, getPiercingEdges, partEdgesOnPlane, piercingEdgesOnPlane } from './partEdges';
import { partVertices } from './partVertices';

/** A 100 × 50 × 20 board with its lower corner at the origin. */
function board(partId: string): BodyMesh {
  const box = new THREE.BoxGeometry(100, 50, 20).translate(50, 25, 10);
  const positions = box.getAttribute('position').array as Float32Array;
  return { name: partId, partId, positions, indices: new Uint32Array(box.getIndex()!.array), flat: [] };
}

const top = {
  origin: [0, 0, 0] as [number, number, number],
  x: [1, 0, 0] as [number, number, number],
  y: [0, 1, 0] as [number, number, number],
  normal: [0, 0, 1] as [number, number, number],
};

describe('the edges of the parts behind a sketch', () => {
  it('lays each edge onto the plane once, and says which lie in it', () => {
    const edges = partEdgesOnPlane([board('a')], top);
    // The board's outline from above: its four sides, the upright edges seen end-on left out.
    expect(edges).toHaveLength(4);
    expect(edges.every(edge => edge.onPlane)).toBe(true);
    expect(edges.map(edge => Math.hypot(edge.x2 - edge.x1, edge.y2 - edge.y1)).sort((a, b) => a - b)).toEqual([50, 50, 100, 100]);
  });

  it('marks edges seen through the plane as not in it', () => {
    const edges = partEdgesOnPlane([board('a')], { ...top, origin: [0, 0, -5] });
    expect(edges).toHaveLength(4);
    expect(edges.some(edge => edge.onPlane)).toBe(false);
  });

  it('retains exact copy identity through projection without confusing a seed and its moved copy', () => {
    const copy = board('family');
    for (let at = 0; at < copy.positions.length; at += 3) copy.positions[at]! += 200;
    const edges = partEdgesOnPlane([board('family'), copy], top, [{ partId: 'family' }, { partId: 'family', copyId: 'copy' }]);
    expect(edges).toHaveLength(8);
    expect(edges.filter(edge => edge.copyId === 'copy')).toHaveLength(4);
    expect(edges.filter(edge => edge.copyId === 'copy').every(edge => Math.min(edge.x1, edge.x2) >= 200)).toBe(true);
    expect(edges.every(edge => !edge.ambiguous)).toBe(true);
  });

  it('refuses to assign coincident projected segments to an arbitrary physical owner', () => {
    const edges = partEdgesOnPlane([board('a'), board('b')], top);
    expect(edges).toHaveLength(4);
    expect(edges.every(edge => edge.ambiguous)).toBe(true);
    expect(partVertices(edges).every(vertex => vertex.ambiguous)).toBe(true);
    // The top and underside of one ordinary board are one owner's projection, not an ambiguity.
    expect(partEdgesOnPlane([board('a')], top).every(edge => !edge.ambiguous)).toBe(true);
  });

  it.each([false, true])('keeps a unique in-plane owner ahead of off-plane projections (reverse: %s)', reverse => {
    const outside = board('outside');
    for (let at = 2; at < outside.positions.length; at += 3) outside.positions[at]! += 50;
    const meshes = [outside, board('inside')];
    const edges = partEdgesOnPlane(reverse ? meshes.reverse() : meshes, top);
    expect(edges).toHaveLength(4);
    expect(edges.every(edge => edge.partId === 'inside' && edge.onPlane && !edge.ambiguous)).toBe(true);
  });

  it('marks a shared vertex ambiguous while keeping the incident nonoverlapping edges owned', () => {
    const edges = [
      { key: 'a', partId: 'a', x1: 0, y1: 0, x2: 10, y2: 0, onPlane: true },
      { key: 'b', partId: 'b', copyId: 'copy', x1: 10, y1: 0, x2: 10, y2: 20, onPlane: true },
    ];
    const vertices = partVertices(edges);
    expect(vertices.find(vertex => vertex.x === 10 && vertex.y === 0)?.ambiguous).toBe(true);
    expect(vertices.find(vertex => vertex.x === 10 && vertex.y === 20)).toMatchObject({ partId: 'b', copyId: 'copy' });
  });

  it.each([false, true])('keeps the unique in-plane source of a shared vertex (reverse: %s)', reverse => {
    const edges = [
      { key: 'a', partId: 'a', x1: 0, y1: 0, x2: 10, y2: 0, onPlane: true },
      { key: 'b', partId: 'b', x1: 0, y1: 0, x2: 0, y2: 20, onPlane: false },
    ];
    const vertex = partVertices(reverse ? edges.reverse() : edges).find(vertex => vertex.x === 0 && vertex.y === 0)!;
    expect(vertex.partId).toBe('a');
    expect(vertex.ambiguous).toBeFalsy();
  });

  it('replaces faceted hole and fillet chords with single analytic circle and arc edges and skips circle seam snaps', () => {
    const plate = createPlateDocument({ width: 100, height: 60, thickness: 18 }).parts[0]!;
    plate.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
    plate.sketch = addCircle(plate.sketch, { x: 40, y: 30, radius: 12 });
    const corner = plate.sketch.entities.find(e => e.type === 'point' && e.x === 100 && e.y === 60)!;
    plate.fillets = [{ id: 'f1', corners: [corner.id], radius: 10 }];
    const target = {
      ...createPlateDocument({ width: 10, height: 10, thickness: 10 }).parts[0]!,
      drawnOn: { on: { plane: 'top' as const }, offset: 18 },
    };
    const doc = { ...createCadDocument(), parts: [plate] };
    const model = assemblyModel(doc);
    const frame = { ...top, origin: [0, 0, 18] as [number, number, number] };
    const edges = partEdgesOnPlane(model.meshes, frame, model.instances, doc, model.placements);

    const circles = edges.filter(e => e.curve?.kind === 'circle');
    const arcs = edges.filter(e => e.curve?.kind === 'arc');
    const straight = edges.filter(e => !e.curve);
    expect(circles).toHaveLength(1);
    expect(circles[0]!.curve).toEqual({ kind: 'circle', cx: 40, cy: 30, r: 12 });
    expect(arcs).toHaveLength(1);
    expect(arcs[0]!.curve).toMatchObject({ kind: 'arc', cx: 90, cy: 50, r: 10 });
    // Only the 4 straight sides of the filleted rectangle remain (no 24+ faceted circle chords or fillet chords).
    expect(straight).toHaveLength(4);

    // partVertices omits the artificial chord-seam endpoint for the closed circle while keeping the 2 fillet arc endpoints + 3 sharp corners = 5 vertices.
    const verts = partVertices(edges);
    expect(verts.some(v => v.x === 52 && v.y === 30)).toBe(false);
    expect(verts).toHaveLength(5);

    // partCornerInference ignores the artificial circle seam point (52, 30) and snaps cleanly to the fillet arc endpoint (100, 50).
    const inferred = { point: { x: 52, y: 30 }, snap: null, alignments: [], guides: [] };
    expect(partCornerInference({ ...doc, parts: [plate, target] }, target, edges, { x: 52, y: 30 }, inferred, p => p)).toBe(inferred);
    const arcEnd = partCornerInference({ ...doc, parts: [plate, target] }, target, edges, { x: 100.1, y: 50.1 }, inferred, p => p);
    expect(arcEnd.point).toEqual({ x: 100, y: 50 });

    // Hiding the plate removes its analytic curves too.
    const hiddenModel = assemblyModel(doc, new Set([plate.id]));
    expect(partEdgesOnPlane(hiddenModel.meshes, frame, hiddenModel.instances, doc, hiddenModel.placements)).toEqual([]);
  });

  it('does not suppress another part’s straight edges inscribed inside an analytic circle', () => {
    const disc = createPlateDocument({ width: 100, height: 100, thickness: 18 }).parts[0]!;
    disc.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
    disc.sketch = addCircle(disc.sketch, { x: 0, y: 0, radius: 50 });
    // Second part is a 50*sqrt(2) square inscribed inside radius 50 centered at (0,0)
    const s = 50 / Math.SQRT2;
    const square = createPlateDocument({ width: 2 * s, height: 2 * s, thickness: 18 }).parts[0]!;
    square.placement = { position: [-s, -s, 0], rotation: [0, 0, 0, 1] };
    const doc = { ...createCadDocument(), parts: [disc, square] };
    const model = assemblyModel(doc);
    const edges = partEdgesOnPlane(model.meshes, { ...top, origin: [0, 0, 18] }, model.instances, doc, model.placements);
    expect(edges.filter(e => e.partId === square.id && !e.curve)).toHaveLength(4);
  });

  it('detects upright and diagonal plane-piercing edges, marks overlapping sources ambiguous, and attaches via WeakMap', () => {
    const mesh = board('a');
    const midPlane = { ...top, origin: [0, 0, 10] as [number, number, number] };
    // partEdgesOnPlane still leaves upright edges out and sees 4 off-plane edges
    const planar = partEdgesOnPlane([mesh], midPlane);
    expect(planar).toHaveLength(4);

    // piercingEdgesOnPlane finds the 4 upright corner edges crossing z = 10
    const piercing = piercingEdgesOnPlane([mesh], midPlane);
    expect(piercing).toHaveLength(4);
    expect(piercing.map(p => [p.x, p.y]).sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]!)).toEqual([
      [0, 0],
      [0, 50],
      [100, 0],
      [100, 50],
    ]);
    expect(piercing.every(p => p.a[2] !== p.b[2] && !p.ambiguous)).toBe(true);

    // Non-crossing board (z = 25..45) yields 0 piercing edges
    const above = board('above');
    for (let i = 2; i < above.positions.length; i += 3) above.positions[i]! += 25;
    expect(piercingEdgesOnPlane([above], midPlane)).toEqual([]);

    // Overlapping parts mark shared piercing points ambiguous
    const dup = piercingEdgesOnPlane([board('a'), board('b')], midPlane);
    expect(dup).toHaveLength(4);
    expect(dup.every(p => p.ambiguous)).toBe(true);

    // WeakMap attachment preserves the exact array without mutating elements
    attachPiercingEdges(planar, piercing);
    expect(getPiercingEdges(planar)).toBe(piercing);
    expect(getPiercingEdges([])).toEqual([]);
  });
});
