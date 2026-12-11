import { addConstraint, addLine, addSpline, createCadDocument, createCadPart, type CadDocument } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { compactCadReport } from './compactReport';
import { editCad } from './edit';

const edit = (...[start, script]: [Parameters<typeof editCad>[0], Parameters<typeof editCad>[1]]) =>
  editCad(start, script, { toolpaths: false });

describe('sketch entity editing (remove, replaceWithLine, point-ref line, d.sketch)', () => {
  it('replaces an open spline with a straight line in a named sketch, fillets its corners, and preserves downstream cuts', async () => {
    const start = await edit(null, d => {
      const part = d.newPart('Part 1', { thickness: 18 });
      const s = part.profile;
      const top = s.line([0, 100], [100, 100]);
      const bottom = s.line([100, 0], [0, 0]);
      const left = s.line([0, 0], [0, 100]);
      s.place(left.end, [0, 100]);
      s.place(top.end, [100, 100]);
      s.place(bottom.start, [100, 0]);
      s.spline({
        points: [
          [100, 100],
          [125, 50],
          [100, 0],
        ],
      });
      const face = part.sketchOn('top');
      face.circle({ at: [40, 50], d: 20 });
      part.cut(face.regionAt(40, 50), { depth: 6 });
    });
    expect(start.ok).toBe(true);
    // Rename the sketch step in the feature list to 'foo' while keeping part.name = 'Part 1'.
    const docWithNamedSketch: CadDocument = {
      ...start.document,
      parts: start.document.parts.map((p, i) => (i === 0 ? { ...p, sketchName: 'foo' } : p)),
    };
    const cutIdBefore = docWithNamedSketch.parts[0]!.features!.find(f => f.type === 'cut')!.id;

    const compact = compactCadReport(docWithNamedSketch, start.report);
    const profileSketch = compact.parts[0]!.sketches[0]!;
    expect(profileSketch.name).toBe('foo');
    const splineEntity = profileSketch.entities.find(e => e.type === 'spline') as
      | { ref: string; a?: number[]; b?: number[]; ends?: string[] }
      | undefined;
    expect(splineEntity).toBeDefined();
    expect(splineEntity!.a).toEqual([100, 100]);
    expect(splineEntity!.b).toEqual([100, 0]);
    expect(splineEntity!.ends).toHaveLength(2);

    const edited = await edit(docWithNamedSketch, d => {
      const s = d.sketch('foo');
      const line = s.replaceWithLine(splineEntity!.ref);
      s.fillet([line.start, line.end], 10);
      d.part('foo').expect({ size: [100, 100], pockets: 1, depths: [6], freedom: 0 });
    });

    expect(edited.scriptError).toBeUndefined();
    expect(edited.ok).toBe(true);
    expect(edited.document.parts[0]!.sketch.entities.some(e => e.type === 'spline')).toBe(false);
    expect(edited.document.parts[0]!.sketch.entities.filter(e => e.type === 'arc')).toHaveLength(2);
    // Downstream face sketch and pocket cut keep their exact IDs.
    expect(edited.document.parts[0]!.features!.find(f => f.type === 'cut')!.id).toBe(cutIdBefore);
  });

  it('preserves coincident-joined endpoints when replacing a spline with a line and allows filleting', async () => {
    const doc = createCadDocument('Coincident spline');
    const part = createCadPart('Panel', 18);
    part.sketchName = 'foo';
    // Build three straight lines, then add a spline with separate point IDs joined only by coincident constraints.
    let s = part.sketch;
    s = addLine(s, { x1: 0, y1: 0, x2: 0, y2: 100 });
    s = addLine(s, { x1: 0, y1: 100, x2: 100, y2: 100 });
    s = addLine(s, { x1: 100, y1: 0, x2: 0, y2: 0 });
    const topRight = s.entities.find(e => e.type === 'point' && Math.hypot(e.x - 100, e.y - 100) < 1e-6)!;
    const bottomRight = s.entities.find(e => e.type === 'point' && Math.hypot(e.x - 100, e.y) < 1e-6)!;
    // Offset slightly so addSpline allocates distinct endpoints, then tie them with coincident constraints.
    s = addSpline(s, {
      points: [
        { x: 100.1, y: 100 },
        { x: 120, y: 50 },
        { x: 100.1, y: 0 },
      ],
    });
    const spline = s.entities.find(e => e.type === 'spline')!;
    s = addConstraint(s, { type: 'coincident', pointAId: topRight.id, pointBId: spline.startId });
    s = addConstraint(s, { type: 'coincident', pointAId: bottomRight.id, pointBId: spline.endId });
    for (const [x, y] of [
      [0, 100],
      [100, 100],
      [100, 0],
    ] as const) {
      const pt = s.entities.find(e => e.type === 'point' && Math.hypot(e.x - x, e.y - y) < 1e-6)!;
      s = addConstraint(s, { type: 'positionX', pointId: pt.id, value: x, label: 'X' });
      s = addConstraint(s, { type: 'positionY', pointId: pt.id, value: y, label: 'Y' });
    }
    part.sketch = s;
    doc.parts.push(part);

    const edited = await edit(doc, d => {
      const sk = d.sketch('foo');
      const line = sk.replaceWithLine(spline.id.slice(0, 8));
      sk.fillet([line.start, line.end], 8);
      d.part('Panel').expect({ size: [100, 100], freedom: 0 });
    });

    expect(edited.scriptError).toBeUndefined();
    expect(edited.ok).toBe(true);
    expect(edited.document.parts[0]!.sketch.entities.some(e => e.type === 'spline')).toBe(false);
    expect(edited.document.parts[0]!.sketch.entities.filter(e => e.type === 'arc')).toHaveLength(2);
  });

  it('removes a single hole or curve group without breaking other geometry or cuts', async () => {
    const start = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 12 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 100 });
      plate.profile.circle({ at: [40, 50], d: 16 });
      plate.profile.circle({ at: [160, 50], d: 16 });
      const top = plate.sketchOn('top');
      top.rect({ at: [80, 30], w: 40, h: 40 });
      plate.cut(top.regionAt(100, 50), { depth: 4 });
    });
    expect(start.ok).toBe(true);
    const compact = compactCadReport(start.document, start.report);
    const circles = compact.parts[0]!.sketches[0]!.entities.filter(e => e.type === 'circle') as Array<{
      ref: string;
      at: number[];
      center?: string;
    }>;
    expect(circles).toHaveLength(2);
    expect(circles[0]!.center).toBeTruthy();

    const edited = await edit(start.document, d => {
      const s = d.sketch('Plate');
      s.remove(circles[0]!.ref);
      const temp = s.rect({ at: [10, 10], w: 10, h: 10 });
      s.remove(temp);
      d.part('Plate').expect({ size: [200, 100], holes: 1, pockets: 1, depths: [4], freedom: 0 });
    });

    expect(edited.scriptError).toBeUndefined();
    expect(edited.ok).toBe(true);
  });

  it('joins existing irrational-coordinate vertices cleanly with sketch.line(startRef, endRef)', async () => {
    const x1 = 100 / 3;
    const y1 = 200 / 3;
    const start = await edit(null, d => {
      const p = d.newPart('Plate', { thickness: 10 });
      const s = p.profile;
      const bottom = s.line([0, 0], [x1, 0]);
      const top = s.line([0, y1], [x1, y1]);
      const left = s.line([0, 0], [0, y1]);
      s.place(left.end, [0, y1]);
      s.place(bottom.end, [x1, 0]);
      s.place(top.end, [x1, y1]);
      s.bezier({
        points: [
          [x1, y1],
          [x1 + 20, y1 / 2],
          [x1, 0],
        ],
      });
    });
    expect(start.ok).toBe(true);
    const compact = compactCadReport(start.document, start.report);
    const bez = compact.parts[0]!.sketches[0]!.entities.find(e => e.type === 'bezier') as unknown as {
      ref: string;
      ends: [string, string];
    };

    const edited = await edit(start.document, d => {
      const s = d.sketch('Plate');
      const a = s.find(bez.ends[0]);
      const b = s.find(bez.ends[1]);
      s.remove(bez.ref);
      s.line(a, b);
      d.part('Plate').expect({ size: [x1, y1], freedom: 0 });
    });

    expect(edited.scriptError).toBeUndefined();
    expect(edited.ok).toBe(true);
  });

  it('replaces an arc with a line and treats replaceWithLine on an existing line as idempotent', async () => {
    const start = await edit(null, d => {
      const p = d.newPart('Plate', { thickness: 10 });
      p.profile.path([0, 0]).lineTo([100, 0]).arcTo([100, 60], { r: 40 }).lineTo([0, 60]).close({ straight: true });
    });
    expect(start.ok).toBe(true);
    const compact = compactCadReport(start.document, start.report);
    const arc = compact.parts[0]!.sketches[0]!.entities.find(e => e.type === 'arc')!;
    const existingLine = compact.parts[0]!.sketches[0]!.entities.find(e => e.type === 'line')!;

    const edited = await edit(start.document, d => {
      const s = d.sketch('Plate');
      const kept = s.replaceWithLine(existingLine.ref);
      expect(kept.id).toBe(s.find(existingLine.ref).id);
      s.replaceWithLine(arc.ref);
      d.part('Plate').expect({ size: [100, 60] });
    });

    expect(edited.scriptError).toBeUndefined();
    expect(edited.ok).toBe(true);
    expect(edited.document.parts[0]!.sketch.entities.some(e => e.type === 'arc')).toBe(false);
  });

  it('exposes regions with inside points in compactCadReport and supports face sketch lookup via d.sketch(handle)', async () => {
    const start = await edit(null, d => {
      const p = d.newPart('Board', { thickness: 18 });
      p.profile.rect({ at: [0, 0], w: 120, h: 80 });
      const top = p.sketchOn('top');
      top.circle({ at: [60, 40], d: 30 });
    });
    expect(start.ok).toBe(true);
    const compact = compactCadReport(start.document, start.report);
    const faceSketch = compact.parts[0]!.sketches[1]! as {
      ref: string;
      regions?: Array<{ at: number[]; size: number[]; inside?: [number, number] }>;
    };
    expect(faceSketch.regions?.length).toBeGreaterThanOrEqual(1);
    const circleRegion = faceSketch.regions!.find(r => Math.abs(r.size[0]! - 30) < 0.5)!;
    expect(circleRegion.inside).toBeDefined();

    const edited = await edit(start.document, d => {
      const top = d.sketch(faceSketch.ref);
      const region = top.regionAt(circleRegion.inside![0], circleRegion.inside![1]);
      d.part('Board').cut(region, { depth: 5 });
      d.part('Board').expect({ pockets: 1, depths: [5] });
    });
    expect(edited.scriptError).toBeUndefined();
    expect(edited.ok).toBe(true);
  });

  it('refuses invalid remove, replaceWithLine, and line inputs cleanly', async () => {
    const start = await edit(null, d => {
      const p = d.newPart('Plate', { thickness: 10 });
      p.profile.rect({ at: [0, 0], w: 100, h: 60 });
      p.profile.circle({ at: [50, 30], d: 10 });
      p.profile.spline({
        points: [
          [20, 20],
          [30, 35],
          [20, 45],
          [10, 35],
        ],
        closed: true,
      });
    });
    const originHandle = `${start.document.parts[0]!.sketch.id}:origin`;
    const circle = start.document.parts[0]!.sketch.entities.find(e => e.type === 'circle')!;
    const closedSpline = start.document.parts[0]!.sketch.entities.find(e => e.type === 'spline')!;

    expect((await edit(start.document, d => d.sketch('Plate').remove(originHandle))).scriptError).toMatch(/origin/i);
    expect((await edit(start.document, d => d.sketch('Plate').remove('zzzz'))).scriptError).toMatch(/no entity/i);
    expect((await edit(start.document, d => d.sketch('Plate').replaceWithLine(circle.id))).scriptError).toMatch(/open curve/i);
    expect((await edit(start.document, d => d.sketch('Plate').replaceWithLine(closedSpline.id))).scriptError).toMatch(/closed spline/i);
    expect((await edit(start.document, d => d.sketch('Plate').line({ id: circle.id }, [10, 10]))).scriptError).toMatch(/must be a point/i);
    expect((await edit(start.document, d => d.sketch('Plate').line([10, 10], [10, 10]))).scriptError).toMatch(/distinct endpoints/i);
    expect((await edit(start.document, d => d.sketch('Missing'))).scriptError).toMatch(/no sketch/i);
    expect(
      (
        await edit(start.document, d => {
          (d.sketch('Plate').remove as unknown as () => void)();
        })
      ).scriptError
    ).toMatch(/remove needs/i);
  });

  it('reports valid inside points on concentric frame/ring regions, resolves exact sketchName over ID prefix, and keeps fillet handles untouched in folders', async () => {
    // 1. Concentric square frame: regionInteriorPoint(outer) lands inside the inner hole, so scanline fallback finds the frame wall.
    const frame = await edit(null, d => {
      const p = d.newPart('Frame', { thickness: 18 });
      p.profile.rect({ at: [0, 0], w: 100, h: 100 });
      p.profile.rect({ at: [20, 20], w: 60, h: 60 });
    });
    expect(frame.ok).toBe(true);
    const frameCompact = compactCadReport(frame.document, frame.report);
    const frameRegion = frameCompact.parts[0]!.sketches[0]!.regions!.find(r => r.size[0] === 100)!;
    expect(frameRegion.inside).toBeDefined();
    const extrudedRing = await edit(frame.document, d => {
      const reg = d.sketch('Frame').regionAt(frameRegion.inside![0], frameRegion.inside![1]);
      d.part('Frame').extrude({ regions: [reg] });
      d.part('Frame').expect({ size: [100, 100], holes: 1 });
    });
    expect(extrudedRing.scriptError).toBeUndefined();
    expect(extrudedRing.ok).toBe(true);

    // 2. Exact sketchName takes precedence over a part UUID prefix that happens to start with the same letters.
    const collisionDoc = createCadDocument('Prefix collision');
    const partA = createCadPart('Part A', 18);
    partA.id = 'face0000-0000-0000-0000-000000000001';
    const partB = createCadPart('Part B', 18);
    partB.sketchName = 'face';
    collisionDoc.parts.push(partA, partB);
    const resolved = await edit(collisionDoc, d => {
      expect(d.part('face').id).toBe(partB.id);
    });
    expect(resolved.scriptError).toBeUndefined();

    // 3. Inside a folder whose local variable is suffixed (e.g. `c1 -> c1_2`), sketch.fillet(['c1'], 'r') does not rewrite corner handles.
    const folderFilletDoc = await edit(null, d => {
      d.folder('First', f => {
        f.variable('c1', '5mm');
        f.variable('r', '4mm');
      });
    });
    const docForFolder = structuredClone(folderFilletDoc.document);
    const rectPart = createCadPart('Rect', 18);
    rectPart.sketch = addLine(rectPart.sketch, { x1: 0, y1: 0, x2: 100, y2: 0 });
    rectPart.sketch = addLine(rectPart.sketch, { x1: 100, y1: 0, x2: 100, y2: 80 });
    rectPart.sketch = addLine(rectPart.sketch, { x1: 100, y1: 80, x2: 0, y2: 80 });
    rectPart.sketch = addLine(rectPart.sketch, { x1: 0, y1: 80, x2: 0, y2: 0 });
    // Give the corner at (100, 0) an explicit ID that matches the folder variable alias `c1`.
    const cornerAt100_0 = rectPart.sketch.entities.find(e => e.type === 'point' && Math.hypot(e.x - 100, e.y) < 1e-6)!;
    const oldCornerId = cornerAt100_0.id;
    const renamedEntities = rectPart.sketch.entities.map(e => {
      if (e.id === oldCornerId) return { ...e, id: 'c1-corner' };
      if (e.type === 'line')
        return {
          ...e,
          startId: e.startId === oldCornerId ? 'c1-corner' : e.startId,
          endId: e.endId === oldCornerId ? 'c1-corner' : e.endId,
        };
      return e;
    });
    rectPart.sketch = { ...rectPart.sketch, entities: renamedEntities };
    docForFolder.parts.push(rectPart);
    docForFolder.folders = [...(docForFolder.folders ?? []), { id: 'folder-2', name: 'Second', partIds: [rectPart.id] }];

    const folderFilleted = await edit(docForFolder, d => {
      d.existingFolder('Second', f => {
        f.variable('c1', '12mm'); // suffixed to c1_2 in document because 'First' already owns 'c1'
        f.variable('r', '10mm'); // suffixed to r_2
        f.sketch('Rect').fillet(['c1-corner'], 'r');
      });
    });
    expect(folderFilleted.scriptError).toBeUndefined();
    expect(folderFilleted.ok).toBe(true);
    const arcs = folderFilleted.document.parts.find(p => p.id === rectPart.id)!.sketch.entities.filter(e => e.type === 'arc');
    expect(arcs).toHaveLength(1);
    expect(arcs[0]!.radius).toBeCloseTo(10, 3);
  });

  it('solves pending variable changes before sketch.line snaps endpoints or rejects zero-length lines', async () => {
    const start = await edit(null, d => {
      d.variable('w', '100mm');
      const p = d.newPart('Plate', { thickness: 18 });
      p.profile.rect({ at: [0, 0], w: 'w', h: 60 });
    });
    expect(start.ok).toBe(true);

    // Changing w from 100 -> 150 moves the right edge to x = 150; sketch.line([0, 0], [150, 60]) must snap to existing moved corners.
    const beforePoints = start.document.parts[0]!.sketch.entities.filter(e => e.type === 'point').length;
    const snapped = await edit(start.document, d => {
      d.variable('w', '150mm');
      const p = d.part('Plate');
      const s = p.profile;
      const diag = s.line([0, 0], [150, 60]);
      expect(diag.end.id).toBeTruthy();
      p.extrude({ regions: [s.regionAt(30, 50)] });
    });
    expect(snapped.scriptError).toBeUndefined();
    expect(snapped.ok).toBe(true);
    expect(snapped.document.parts[0]!.sketch.entities.filter(e => e.type === 'point')).toHaveLength(beforePoints);

    // Zero-length check against the post-solve corner position must trigger cleanly.
    const topRightPoint = start.document.parts[0]!.sketch.entities.find(e => e.type === 'point' && Math.hypot(e.x - 100, e.y - 60) < 1e-6)!;
    const zeroLen = await edit(start.document, d => {
      const s = d.part('Plate').profile;
      const topRight = s.find(topRightPoint.id);
      d.variable('w', '150mm');
      s.line(topRight, [150, 60]);
    });
    expect(zeroLen.scriptError).toMatch(/two distinct endpoints/i);
  });
});
