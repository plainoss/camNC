import { addRectangle, createCadDocument, createCadPart, parseCadDocument, type CadDocument } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { compactCadReport } from './compactReport';
import { editCad } from './edit';

const edit = (...[start, script]: [Parameters<typeof editCad>[0], Parameters<typeof editCad>[1]]) =>
  editCad(start, script, { toolpaths: false });

function unextrudedSketchDoc(sketchName?: string): CadDocument {
  const doc = createCadDocument('Sketch only');
  const part = createCadPart('Part 1', 18);
  part.extrude = false;
  if (sketchName) part.sketchName = sketchName;
  part.sketch = addRectangle(part.sketch, { x: 0, y: 0, width: 120, height: 80, dimensioned: true, positioned: true });
  doc.parts.push(part);
  return doc;
}

describe('extrude capabilities in cad-script', () => {
  it('extrudes an existing unextruded sketch by sketch name ("foo") with cm expression', async () => {
    const start = unextrudedSketchDoc('foo');
    const before = await edit(start, () => {});
    const beforeCompact = compactCadReport(before.document, before.report);
    expect(beforeCompact.parts[0]).toMatchObject({ extruded: false });
    expect(beforeCompact.parts[0]!.sketches[0]!.name).toBe('foo');

    const result = await edit(start, d => {
      const s = d.part('foo');
      s.extrude({ thickness: '2cm' });
      s.expect({ size: [120, 80], thickness: 20, freedom: 0 });
    });

    expect(result.scriptError).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.document.parts[0]!.extrude).toBeUndefined();
    expect(result.document.parts[0]!.thickness).toBe(20);
    expect(result.document.parts[0]!.thicknessExpression).toBe('2cm');
    expect(result.report.parts[0]!.outline?.size).toEqual([120, 80]);
  });

  it('extrudes an unextruded sketch looked up by default step label ("Sketch 1")', async () => {
    const start = unextrudedSketchDoc();
    const result = await edit(start, d => {
      d.part('Sketch 1').extrude({ thickness: 15 });
    });
    expect(result.scriptError).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.document.parts[0]!.extrude).toBeUndefined();
    expect(result.document.parts[0]!.thickness).toBe(15);
  });

  it('extrudes an unextruded sketch drawn on a face as a joined boss (addTo)', async () => {
    const base = await edit(null, d => {
      d.variable('board', '18mm');
      const plate = d.newPart('Base', { thickness: 'board' });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      const boss = d.newPart('Boss', { thickness: 10 });
      boss.profile.circle({ at: [100, 60], d: 40 });
      boss.drawOn(plate.face('top'), { offset: 0 });
    });
    // Mark Boss as unextruded (as if the user only sketched it on Base's top face).
    const start: CadDocument = {
      ...base.document,
      parts: base.document.parts.map(p => (p.name === 'Boss' ? { ...p, extrude: false as const, sketchName: 'BossSketch' } : p)),
    };

    const result = await edit(start, d => {
      d.part('BossSketch').extrude({ thickness: '2cm', addTo: d.part('Base') });
    });

    expect(result.scriptError).toBeUndefined();
    expect(result.ok).toBe(true);
    const boss = result.document.parts.find(p => p.name === 'Boss')!;
    expect(boss.extrude).toBeUndefined();
    expect(boss.thickness).toBe(20);
    expect(boss.addTo).toBe(result.document.parts[0]!.id);
    expect(result.report.assembly?.collisions).toEqual([]);
    // Single coplanar Add on top fuses directly into Base as a single 38 mm stepped solid.
    const baseAssembly = result.report.assembly!.parts.find(p => p.name === 'Base')!;
    expect(baseAssembly.at).toEqual([0, 0, 0]);
    expect(baseAssembly.size).toEqual([200, 120, 38]);
    const compact = compactCadReport(result.document, result.report);
    expect(compact.parts.find(p => p.name === 'Boss')).toMatchObject({ addTo: 'Base' });
  });

  it('extrudes a solid face outward as a joined boss (addTo) or as a separate new part', async () => {
    const start = await edit(null, d => {
      const block = d.newPart('Block', { thickness: 18 });
      block.profile.rect({ at: [0, 0], w: 100, h: 80 });
    });
    expect(start.ok).toBe(true);

    const added = await edit(start.document, d => {
      const block = d.part('Block');
      const boss = d.extrude(block.face('top'), { thickness: '2cm', addTo: block, name: 'Top extension' });
      boss.expect({ size: [100, 80], thickness: 20 });
    });
    expect(added.scriptError).toBeUndefined();
    expect(added.ok).toBe(true);
    expect(added.document.parts[1]!.faceProfile).toBe(true);
    expect(added.document.parts[1]!.addTo).toBe(added.document.parts[0]!.id);
    expect(added.report.assembly?.collisions).toEqual([]);
    // Fused into Block as one 38 mm solid.
    const fusedBlock = added.report.assembly!.parts.find(p => p.name === 'Block')!;
    expect(fusedBlock.at).toEqual([0, 0, 0]);
    expect(fusedBlock.size).toEqual([100, 80, 38]);

    const separate = await edit(start.document, d => {
      const block = d.part('Block');
      d.extrude(block.face('+x'), { thickness: 25, name: 'Side wing' });
    });
    expect(separate.scriptError).toBeUndefined();
    expect(separate.ok).toBe(true);
    expect(separate.document.parts[1]!.addTo).toBeUndefined();
    expect(separate.report.assembly?.collisions).toEqual([]);
    const wing = separate.report.assembly!.parts.find(p => p.name === 'Side wing')!;
    expect(wing.at).toEqual([100, 0, 0]);
    expect(wing.size).toEqual([25, 80, 18]);
  });

  it('extrudes a face sketch region outward as a parametric boss on top, shifted part, underside, and pocket floor', async () => {
    // 1. Top face at identity placement -> preserves exact circle & freedom: 0, fused onto Plate (18 + 20 = 38 mm)
    const topBoss = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      const top = plate.sketchOn('top');
      top.circle({ at: [100, 60], d: 40 });
      const boss = d.extrude(top.regionAt(100, 60), { thickness: 20, addTo: plate, name: 'Pin' });
      boss.expect({ size: [40, 40], thickness: 20, freedom: 0 });
    });
    expect(topBoss.scriptError).toBeUndefined();
    expect(topBoss.ok).toBe(true);
    expect(topBoss.report.assembly?.collisions).toEqual([]);
    expect(topBoss.report.assembly?.parts.find(p => p.name === 'Plate')).toMatchObject({
      at: [0, 0, 0],
      size: [200, 120, 38],
    });
    expect(topBoss.document.parts[1]!.sketch.entities.some(e => e.type === 'circle')).toBe(true);

    // 2. Shifted part -> boss reframes accurately into studio-aligned coordinates (verify as separate part for exact world box)
    const shifted = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      plate.place({ at: [50, 30, 0] });
      const top = plate.sketchOn('top');
      top.circle({ at: [100, 60], d: 40 });
      d.extrude(top.regionAt(100, 60), { thickness: 15, name: 'ShiftedBoss' });
    });
    expect(shifted.scriptError).toBeUndefined();
    expect(shifted.ok).toBe(true);
    expect(shifted.report.assembly?.collisions).toEqual([]);
    expect(shifted.report.assembly?.parts.find(p => p.name === 'ShiftedBoss')).toMatchObject({
      at: [130, 70, 18],
      size: [40, 40, 15],
    });

    // 3. Underside face sketch -> 180-degree reframe protrudes cleanly along -Z
    const underside = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      const under = plate.sketchOn('underside');
      // Underside sketch has u = -x, so u = -100 corresponds to world x = +100.
      under.circle({ at: [-100, 60], d: 30 });
      d.extrude(under.regionAt(-100, 60), { thickness: 12, name: 'Foot' });
    });
    expect(underside.scriptError).toBeUndefined();
    expect(underside.ok).toBe(true);
    expect(underside.report.assembly?.collisions).toEqual([]);
    expect(underside.report.assembly?.parts.find(p => p.name === 'Foot')).toMatchObject({
      at: [85, 45, -12],
      size: [30, 30, 12],
    });

    // 4. Pocket floor face sketch -> boss rises from the pocket floor with zero collision
    const floor = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      const top = plate.sketchOn('top');
      top.rect({ at: [40, 20], w: 120, h: 80 });
      const pocket = plate.cut(top.regionAt(100, 60), { depth: 10 });
      const onFloor = plate.sketchOn({ floorOf: pocket });
      onFloor.circle({ at: [100, 60], d: 24 });
      d.extrude(onFloor.regionAt(100, 60), { thickness: 15, addTo: plate, name: 'StandOff' });
    });
    expect(floor.scriptError).toBeUndefined();
    expect(floor.ok).toBe(true);
    expect(floor.report.assembly?.collisions).toEqual([]);
    expect(floor.report.assembly?.parts.find(p => p.name === 'StandOff')).toMatchObject({
      at: [88, 48, 8],
      size: [24, 24, 15],
    });
  });

  it('extrudes a ring region (preserving its hole) and a board-outline-bounded region on a face sketch', async () => {
    const ring = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      const top = plate.sketchOn('top');
      top.circle({ at: [100, 60], d: 60 });
      top.circle({ at: [100, 60], d: 20 });
      const boss = d.extrude(top.regionAt(120, 60), { thickness: 12, addTo: plate, name: 'Collar' });
      boss.expect({ size: [60, 60], holes: 1, thickness: 12 });
    });
    expect(ring.scriptError).toBeUndefined();
    expect(ring.ok).toBe(true);

    const outlineBounded = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 100, h: 80 });
      const top = plate.sketchOn('top');
      const divider = top.line([40, 0], [40, 80]);
      top.place(divider.start, [40, 0]);
      top.place(divider.end, [40, 80]);
      const step = d.extrude(top.regionAt(20, 40), { thickness: 10, addTo: plate, name: 'Step' });
      step.expect({ size: [40, 80], thickness: 10, freedom: 0 });
    });
    expect(outlineBounded.scriptError).toBeUndefined();
    expect(outlineBounded.ok).toBe(true);
    expect(outlineBounded.report.assembly?.collisions).toEqual([]);
  });

  it('extrudes separate regions of a split profile sketch to different thicknesses and works inside folders', async () => {
    const result = await edit(null, d => {
      d.folder('Stepped block', f => {
        f.variable('h1', '12mm');
        f.variable('h2', '24mm');
        const left = f.newPart('Left', { thickness: 'h1' });
        left.profile.rect({ at: [0, 0], w: 100, h: 60 });
        const split = left.profile.line([40, 0], [40, 60]);
        left.profile.place(split.start, [40, 0]);
        left.profile.place(split.end, [40, 60]);
        left.extrude({ thickness: 'h1', regions: [left.profile.regionAt(20, 30)] });
        const right = f.extrude(f.sketch('Left').regionAt(70, 30), { thickness: 'h2', name: 'Right' });
        right.expect({ size: [60, 60], thickness: 24 });
        left.expect({ size: [40, 60], thickness: 12 });
      });
    });
    expect(result.scriptError).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.document.folders?.[0]?.partIds).toHaveLength(2);
    expect(result.report.parts.map(p => [p.name, p.outline?.size, p.thickness])).toEqual([
      ['Left', [40, 60], 12],
      ['Right', [60, 60], 24],
    ]);
  });

  it('refuses invalid extrude calls cleanly', async () => {
    const empty = createCadDocument('Empty');
    const p = createCadPart('Blank');
    p.extrude = false;
    empty.parts.push(p);

    expect((await edit(empty, d => d.part('Blank').extrude({ thickness: 20 }))).scriptError).toMatch(/Draw Blank’s sketch/i);

    const start = unextrudedSketchDoc('foo');
    expect((await edit(start, d => d.part('foo').extrude({ thickness: 0 }))).scriptError).toMatch(/positive thickness/i);
    expect((await edit(start, d => d.part('foo').extrude({ thickness: 20, addTo: d.part('foo') }))).scriptError).toMatch(
      /added to itself/i
    );
    expect(
      (
        await edit(start, d => {
          (d.part('foo') as unknown as { extrude(o: unknown): void }).extrude({ bogus: 1 });
        })
      ).scriptError
    ).toMatch(/no option bogus/i);

    // Face extrusion on a part with a cut is refused with faceExtrudeProblem's message.
    const cutPart = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 100, h: 80 });
      const top = plate.sketchOn('top');
      top.circle({ at: [50, 40], d: 20 });
      plate.cut(top.regionAt(50, 40), { depth: 5 });
    });
    expect((await edit(cutPart.document, d => d.extrude(d.part('Plate').face('top'), { thickness: 10 }))).scriptError).toMatch(
      /modified by cuts/i
    );
    expect(
      (
        await edit(cutPart.document, d => {
          (d.extrude as unknown as () => void)();
        })
      ).scriptError
    ).toMatch(/extrude/i);
    expect(
      (
        await edit(cutPart.document, d => {
          (d.extrude as unknown as (t: unknown) => void)(d.part('Plate').face('top'));
        })
      ).scriptError
    ).toMatch(/options/i);
    expect(
      (
        await edit(cutPart.document, d => {
          (d.extrude as unknown as (t: unknown, o: unknown) => void)({ partId: 'x', face: null }, { thickness: 10 });
        })
      ).scriptError
    ).toMatch(/region reference/i);
    expect(
      (
        await edit(start, d => {
          const p = d.part('foo');
          p.extrude({ regions: [{ sketchId: p.profile.id, regionId: 'missing-region' }] });
        })
      ).scriptError
    ).toMatch(/no longer exists/i);
  });

  it('preserves signed distanceX/Y, native arcs, splines, split regions, and rotations when extruding face sketches', async () => {
    // 1. Underside rectangle & filleted rectangle: signed distanceX/Y + arc startAngle/endAngle survive 180-deg reframe.
    const undersideShapes = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      const under = plate.sketchOn('underside');
      under.rect({ at: [-120, 40], w: 40, h: 30 });
      const foot = d.extrude(under.regionAt(-100, 55), { thickness: 12, name: 'RectFoot' });
      foot.expect({ size: [40, 30], thickness: 12, freedom: 0 });

      const under2 = plate.sketchOn('underside');
      const r = under2.rect({ at: [-60, 40], w: 40, h: 30 });
      under2.fillet(r.corners, 5);
      const rounded = d.extrude(under2.regionAt(-40, 55), { thickness: 12, name: 'RoundedFoot' });
      rounded.expect({ size: [40, 30], thickness: 12, freedom: 0 });
    });
    expect(undersideShapes.scriptError).toBeUndefined();
    expect(undersideShapes.ok).toBe(true);
    expect(undersideShapes.report.assembly?.parts.find(p => p.name === 'RectFoot')).toMatchObject({
      at: [80, 40, -12],
      size: [40, 30, 12],
    });
    expect(undersideShapes.report.assembly?.parts.find(p => p.name === 'RoundedFoot')).toMatchObject({
      at: [20, 40, -12],
      size: [40, 30, 12],
    });
    const roundedPart = undersideShapes.document.parts.find(p => p.name === 'RoundedFoot')!;
    expect(roundedPart.sketch.entities.filter(e => e.type === 'arc')).toHaveLength(4);
    expect(() => parseCadDocument(JSON.parse(JSON.stringify(undersideShapes.document)))).not.toThrow();

    // 2. Face sketch containing an open spline keeps canonical `${splineId}:handle:${end}` IDs and round-trips parseCadDocument.
    const splineBoss = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      const top = plate.sketchOn('top');
      top.line([40, 40], [80, 40]);
      top.line([40, 40], [40, 80]);
      top.line([40, 80], [80, 80]);
      top.spline({
        points: [
          [80, 80],
          [95, 60],
          [80, 40],
        ],
      });
      d.extrude(top.regionAt(60, 60), { thickness: 10, name: 'SplineBoss' });
    });
    expect(splineBoss.scriptError).toBeUndefined();
    expect(splineBoss.ok).toBe(true);
    expect(() => parseCadDocument(JSON.parse(JSON.stringify(splineBoss.document)))).not.toThrow();

    // 3. Split circle on face sketch: both halves share identical curveIds, yet each extrudes the selected half.
    const splitCircle = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 120 });
      const top = plate.sketchOn('top');
      top.circle({ at: [100, 60], d: 60 });
      const divider = top.line([100, 30], [100, 90]);
      top.place(divider.start, [100, 30]);
      top.place(divider.end, [100, 90]);
      d.extrude(top.regionAt(85, 60), { thickness: 10, name: 'LeftHalf' });
      d.extrude(top.regionAt(115, 60), { thickness: 10, name: 'RightHalf' });
    });
    expect(splitCircle.scriptError).toBeUndefined();
    expect(splitCircle.ok).toBe(true);
    expect(splitCircle.report.assembly?.collisions).toEqual([]);
    expect(splitCircle.report.assembly?.parts.find(p => p.name === 'LeftHalf')!.at[0]).toBeCloseTo(70, 1);
    expect(splitCircle.report.assembly?.parts.find(p => p.name === 'RightHalf')!.at[0]).toBeCloseTo(100, 1);

    // 4. 90-deg and 45-deg rotated parts preserve freedom: 0 and exact placement on cloned face-sketch rectangles.
    const rotated90 = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 100 });
      plate.rotate({ about: [0, 0, 0], axis: 'z', degrees: 90 });
      const top = plate.sketchOn('top');
      top.rect({ at: [20, 10], w: 40, h: 30 });
      const boss = d.extrude(top.regionAt(40, 25), { thickness: 15, name: 'Rot90Boss' });
      boss.expect({ size: [30, 40], thickness: 15, freedom: 0 });
    });
    expect(rotated90.scriptError).toBeUndefined();
    expect(rotated90.ok).toBe(true);
    expect(rotated90.report.assembly?.parts.find(p => p.name === 'Rot90Boss')).toMatchObject({
      at: [-40, 20, 18],
      size: [30, 40, 15],
    });

    const rotated45 = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 200, h: 100 });
      plate.rotate({ about: [0, 0, 0], axis: 'z', degrees: 45 });
      const top = plate.sketchOn('top');
      top.rect({ at: [20, 10], w: 40, h: 30 });
      const boss = d.extrude(top.regionAt(40, 25), { thickness: 15, name: 'Rot45Boss' });
      boss.expect({ thickness: 15, freedom: 0 });
    });
    expect(rotated45.scriptError).toBeUndefined();
    expect(rotated45.ok).toBe(true);
    expect(() => parseCadDocument(JSON.parse(JSON.stringify(rotated45.document)))).not.toThrow();
  });

  it('keeps part.extrude({ addTo }) and f.extrude({ name }) scoped within folders even with duplicate names', async () => {
    const res = await edit(null, d => {
      d.folder('Folder A', f => {
        const base = f.newPart('Base', { thickness: 18 });
        base.profile.rect({ at: [0, 0], w: 100, h: 80 });
        const top = base.sketchOn('top');
        top.circle({ at: [50, 40], d: 24 });
        f.extrude(top.regionAt(50, 40), { thickness: 10, addTo: 'Base', name: 'Pin' });
      });
      d.folder('Folder B', f => {
        const base = f.newPart('Base', { thickness: 18 });
        base.profile.rect({ at: [0, 0], w: 100, h: 80 });
        base.place({ at: [200, 0, 0] });
        const boss = f.newPart('Boss', { thickness: 10 });
        boss.profile.circle({ at: [250, 40], d: 30 });
        boss.drawOn(base.face('top'), { offset: 0 });
        boss.extrude({ thickness: 12, addTo: 'Base' });
        const top = base.sketchOn('top');
        top.circle({ at: [20, 20], d: 14 });
        f.extrude(top.regionAt(20, 20), { thickness: 8, name: 'Pin' });
      });
    });
    expect(res.scriptError).toBeUndefined();
    expect(res.ok).toBe(true);
    const folderBBase = res.document.parts.find(p => p.name === 'Base' && p.placement?.position[0] === 200)!;
    const folderBBoss = res.document.parts.find(p => p.name === 'Boss')!;
    expect(folderBBoss.addTo).toBe(folderBBase.id);
  });

  it('refuses inward: true on hand-placed parts instead of teleporting them, and preserves inward on sketchOf parts', async () => {
    // Hand-placed part via place(...)
    const placedErr = await edit(null, d => {
      const p = d.newPart('Placed', { thickness: 18 });
      p.profile.rect({ at: [0, 0], w: 100, h: 60 });
      p.place({ at: [100, 50, 0] });
      p.extrude({ inward: true });
    });
    expect(placedErr.scriptError).toMatch(/placed by hand/i);

    // Hand-placed part via rotate(...)
    const rotatedErr = await edit(null, d => {
      const p = d.newPart('Rotated', { thickness: 18 });
      p.profile.rect({ at: [0, 0], w: 100, h: 60 });
      p.rotate({ about: [0, 0, 0], axis: 'z', degrees: 45 });
      p.extrude({ inward: true });
    });
    expect(rotatedErr.scriptError).toMatch(/placed by hand/i);

    // d.extrude(profileRegion, { inward: true }) on a hand-placed owner
    const regionOnPlacedErr = await edit(null, d => {
      const p = d.newPart('Owner', { thickness: 18 });
      p.profile.rect({ at: [0, 0], w: 100, h: 60 });
      const split = p.profile.line([40, 0], [40, 60]);
      p.profile.place(split.start, [40, 0]);
      p.profile.place(split.end, [40, 60]);
      p.place({ at: [50, 20, 0] });
      p.extrude({ regions: [p.profile.regionAt(20, 30)] });
      d.extrude(p.profile.regionAt(70, 30), { thickness: 12, inward: true, name: 'Right' });
    });
    expect(regionOnPlacedErr.scriptError).toMatch(/placed by hand/i);

    // sketchOf part on implicit Top plane: both d.extrude(..., { inward: true }) and part.extrude({ inward: true }) extrude into -Z
    const sketchOfInward = await edit(null, d => {
      const owner = d.newPart('Left', { thickness: 18 });
      owner.profile.rect({ at: [0, 0], w: 100, h: 60 });
      const split = owner.profile.line([40, 0], [40, 60]);
      owner.profile.place(split.start, [40, 0]);
      owner.profile.place(split.end, [40, 60]);
      owner.extrude({ regions: [owner.profile.regionAt(20, 30)] });
      const right = d.extrude(owner.profile.regionAt(70, 30), { thickness: 12, inward: true, name: 'Right' });
      right.expect({ size: [60, 60], thickness: 12 });
    });
    expect(sketchOfInward.scriptError).toBeUndefined();
    expect(sketchOfInward.ok).toBe(true);
    expect(sketchOfInward.report.assembly?.parts.find(p => p.name === 'Right')).toMatchObject({
      at: [40, 0, -12],
      size: [60, 60, 12],
    });

    // Toggling inward via part.extrude({ inward: false }) -> clears drawnOn/placement (back on Top plane z = 0), then inward: true -> back to z = -12
    const toggledOut = await edit(sketchOfInward.document, d => {
      d.part('Right').extrude({ inward: false });
    });
    expect(toggledOut.scriptError).toBeUndefined();
    expect(toggledOut.ok).toBe(true);
    const rightOut = toggledOut.document.parts.find(p => p.name === 'Right')!;
    expect(rightOut.drawnOn).toBeUndefined();
    expect(rightOut.placement).toBeUndefined();

    const toggledBackIn = await edit(toggledOut.document, d => {
      d.part('Right').extrude({ inward: true });
    });
    expect(toggledBackIn.scriptError).toBeUndefined();
    expect(toggledBackIn.report.assembly?.parts.find(p => p.name === 'Right')).toMatchObject({
      at: [40, 0, -12],
      size: [60, 60, 12],
    });

    // Moving an inward sketchOf part and then turning inward off returns it to z = 0 while preserving the move offset.
    const movedInward = await edit(toggledBackIn.document, d => {
      d.part('Right').move({ by: [50, 0, 0] });
    });
    expect(movedInward.report.assembly?.parts.find(p => p.name === 'Right')).toMatchObject({
      at: [90, 0, -12],
      size: [60, 60, 12],
    });
    const movedOutward = await edit(movedInward.document, d => {
      d.part('Right').extrude({ inward: false });
    });
    expect(movedOutward.scriptError).toBeUndefined();
    expect(movedOutward.ok).toBe(true);
    expect(movedOutward.report.assembly?.parts.find(p => p.name === 'Right')).toMatchObject({
      at: [90, 0, 0],
      size: [60, 60, 12],
    });
  });

  it('solves pending variable changes before extrudeExistingPart reads regions and writes back the document', async () => {
    const start = await edit(null, d => {
      d.variable('w', '160mm');
      const p = d.newPart('Panel', { thickness: 18 });
      p.profile.rect({ at: [0, 0], w: 'w', h: 80 });
      const split = p.profile.line([80, 0], [80, 80]);
      p.profile.place(split.start, [80, 0]);
      p.profile.place(split.end, [80, 80]);
      p.extrude({ regions: [p.profile.regionAt(40, 40)] });
    });
    expect(start.ok).toBe(true);

    const updated = await edit(start.document, d => {
      d.variable('w', '200mm');
      const p = d.part('Panel');
      const rightRegion = p.profile.regionAt(180, 40);
      p.extrude({ regions: [rightRegion] });
      p.expect({ size: [120, 80], thickness: 18, freedom: 0 });
    });
    expect(updated.scriptError).toBeUndefined();
    expect(updated.ok).toBe(true);
    expect(updated.report.parts[0]!.outline?.size).toEqual([120, 80]);

    // Also test changing a variable immediately before p.extrude({ regions }) when region ref was captured earlier (variablesDirty is true inside extrudeExistingPart).
    const updated2 = await edit(start.document, d => {
      const p = d.part('Panel');
      const rightRegion = p.profile.regionAt(120, 40);
      d.variable('w', '200mm');
      p.extrude({ regions: [rightRegion] });
      p.expect({ size: [120, 80], thickness: 18, freedom: 0 });
    });
    expect(updated2.scriptError).toBeUndefined();
    expect(updated2.ok).toBe(true);
    expect(updated2.report.parts[0]!.outline?.size).toEqual([120, 80]);
  });

  it('rejects invalid addTo chains, remove steps, copy-drawn addTo, same-sketch whole-profile addTo, and copied sketchOf collapse', async () => {
    // 1. Chained addTo on an already-joined body
    const chained = await edit(null, d => {
      const base = d.newPart('Base', { thickness: 18 });
      base.profile.rect({ at: [0, 0], w: 200, h: 120 });
      const top = base.sketchOn('top');
      top.circle({ at: [100, 60], d: 40 });
      const boss1 = d.extrude(top.regionAt(100, 60), { thickness: 10, addTo: base, name: 'Boss 1' });
      const top2 = base.sketchOn('top');
      top2.circle({ at: [40, 60], d: 20 });
      d.extrude(top2.regionAt(40, 60), { thickness: 10, addTo: boss1, name: 'Boss 2' });
    });
    expect(chained.scriptError).toMatch(/already added to another part/i);

    // 2. addTo targeting a remove step, and setting addTo ON a remove step
    const baseWithRemove = await edit(null, d => {
      const base = d.newPart('Base', { thickness: 18 });
      base.profile.rect({ at: [0, 0], w: 200, h: 120 });
      const cutter = d.newPart('Cutter', { thickness: 10 });
      cutter.profile.circle({ at: [100, 60], d: 30 });
      cutter.drawOn(base.face('top'), { offset: 0 });
    });
    const docWithRemove: CadDocument = {
      ...baseWithRemove.document,
      parts: baseWithRemove.document.parts.map(p => (p.name === 'Cutter' ? { ...p, remove: { depth: 6 } } : p)),
    };
    expect(
      (
        await edit(docWithRemove, d => {
          const other = d.newPart('Other', { thickness: 10 });
          other.profile.circle({ at: [40, 40], d: 20 });
          other.extrude({ addTo: d.part('Cutter') });
        })
      ).scriptError
    ).toMatch(/remove step/i);
    expect(
      (
        await edit(docWithRemove, d => {
          d.part('Cutter').extrude({ addTo: d.part('Base') });
        })
      ).scriptError
    ).toMatch(/remove step/i);

    // 3. Copy-drawn part cannot use part.extrude({ addTo })
    const copyDrawn = await edit(null, d => {
      const base = d.newPart('Base', { thickness: 18 });
      base.profile.rect({ at: [0, 0], w: 100, h: 80 });
      const copy = base.copy({ at: [150, 0, 0], name: 'Base 2' });
      const top = copy.sketchOn('top');
      top.circle({ at: [50, 40], d: 20 });
      const boss = d.extrude(top.regionAt(50, 40), { thickness: 10, name: 'CopyBoss' });
      boss.extrude({ addTo: base });
    });
    expect(copyDrawn.scriptError).toMatch(/copy/i);

    // 4. Simultaneous thickness + addTo on a copied sketchOf part must check post-edit thickness (next, not stale current)
    const copiedSketchOf = await edit(null, d => {
      const left = d.newPart('Left', { thickness: 18 });
      left.profile.rect({ at: [0, 0], w: 100, h: 60 });
      const split = left.profile.line([40, 0], [40, 60]);
      left.profile.place(split.start, [40, 0]);
      left.profile.place(split.end, [40, 60]);
      left.extrude({ regions: [left.profile.regionAt(20, 30)] });
      const right = d.extrude(left.profile.regionAt(70, 30), { thickness: 25, name: 'Right' });
      right.copy({ at: [0, 100, 0], name: 'Right 2' });
      right.extrude({ thickness: 18, addTo: left });
    });
    expect(copiedSketchOf.scriptError).toMatch(/copied or cut/i);

    // 5. Same-sketch addTo with thickness <= owner.thickness when owner has !owner.regions (whole sketch) fails cleanly
    const wholeSketchAddTo = await edit(null, d => {
      const owner = d.newPart('Owner', { thickness: 18 });
      owner.profile.rect({ at: [0, 0], w: 100, h: 60 });
      const split = owner.profile.line([40, 0], [40, 60]);
      owner.profile.place(split.start, [40, 0]);
      owner.profile.place(split.end, [40, 60]);
      d.extrude(owner.profile.regionAt(70, 30), { thickness: 12, addTo: owner, name: 'Ghost' });
    });
    expect(wholeSketchAddTo.scriptError).toMatch(/whole sketch already/i);

    // 6. d.extrude(profileRegion, { addTo }) on a copy-drawn owner must fail instead of creating a vanishing ghost part
    const copyOwnerProfileAddTo = await edit(null, d => {
      const base = d.newPart('Base', { thickness: 18 });
      base.profile.rect({ at: [0, 0], w: 100, h: 80 });
      const copy = base.copy({ at: [150, 0, 0], name: 'Base 2' });
      const top = copy.sketchOn('top');
      top.rect({ at: [10, 10], w: 80, h: 60 });
      const boss = d.extrude(top.regionAt(50, 40), { thickness: 12, name: 'CopyOwner' });
      const split = boss.profile.line([200, 10], [200, 70]);
      boss.profile.place(split.start, [200, 10]);
      boss.profile.place(split.end, [200, 70]);
      boss.extrude({ regions: [boss.profile.regionAt(180, 40)] });
      d.extrude(boss.profile.regionAt(220, 40), { thickness: 15, addTo: base, name: 'GhostBoss' });
    });
    expect(copyOwnerProfileAddTo.scriptError).toMatch(/copy/i);

    // 7. Extruding a face of a remove step or a face sketch on a suppressed copy fails cleanly
    expect(
      (
        await edit(docWithRemove, d => {
          d.extrude(d.part('Cutter').face('top'), { thickness: 10, name: 'BadFaceBoss' });
        })
      ).scriptError
    ).toMatch(/remove step/i);

    const copyFaceBase = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 100, h: 80 });
      const copy = plate.copy({ at: [150, 0, 0], name: 'Plate 2' });
      const top = copy.sketchOn('top');
      top.circle({ at: [50, 40], d: 20 });
    });
    const suppCopyDoc: CadDocument = structuredClone(copyFaceBase.document);
    suppCopyDoc.parts[0]!.copies![0]!.suppressed = true;
    const suppFace = suppCopyDoc.parts[0]!.features!.find(f => f.type === 'sketch')!;
    if (suppFace.type !== 'sketch') throw new Error('missing face sketch');
    expect(
      (
        await edit(suppCopyDoc, d => {
          d.extrude(d.part('Plate').sketch(suppFace.sketch.id).regionAt(50, 40), { thickness: 10, name: 'SuppCopyBoss' });
        })
      ).scriptError
    ).toMatch(/suppressed copy/i);
  });

  it('extrudes face sketches on a mirrored copy at the exact mirrored world X on top, underside, pocket floors, and rotated copies', async () => {
    const res = await edit(null, d => {
      const plate = d.newPart('Plate', { thickness: 18 });
      plate.profile.rect({ at: [0, 0], w: 100, h: 80 });
      plate.place({ at: [0, 0, 0] });
      // Mirrored copy at [200, 0, 0] occupies world x in [100, 200], y in [0, 80], z in [0, 18].
      const mirror = plate.copy({ at: [200, 0, 0], mirrored: true, name: 'Plate M' });

      // Top face sketch: source local [20, 40] -> mirrored local [-20, 40] -> world [180, 40, 18].
      const top = mirror.sketchOn('top');
      top.circle({ at: [20, 40], d: 20 });
      d.extrude(top.regionAt(20, 40), { thickness: 10, name: 'MirrorTopBoss' });

      // Underside face sketch: source underside u = -20 (source x = +20) -> mirrored local x = -20 -> world [180, 40, 0], extruded along -Z.
      const under = mirror.sketchOn('underside');
      under.circle({ at: [-20, 40], d: 20 });
      d.extrude(under.regionAt(-20, 40), { thickness: 12, name: 'MirrorUnderBoss' });

      // Top pocket floor on mirrored copy: source [50..90, 20..60] -> world x in [110, 150], floor at z = 8.
      const topPocketSketch = mirror.sketchOn('top');
      topPocketSketch.rect({ at: [50, 20], w: 40, h: 40 });
      const topPocket = mirror.cut(topPocketSketch.regionAt(70, 40), { depth: 10 });
      const onTopFloor = mirror.sketchOn({ floorOf: topPocket });
      onTopFloor.circle({ at: [70, 40], d: 16 });
      d.extrude(onTopFloor.regionAt(70, 40), { thickness: 15, name: 'MirrorTopFloorBoss' });

      // Underside pocket floor on mirrored copy: source underside u in [-90..-60] -> world x in [110, 140], floor at z = 6.
      const underPocketSketch = mirror.sketchOn('underside');
      underPocketSketch.rect({ at: [-90, 20], w: 30, h: 40 });
      const underPocket = mirror.cut(underPocketSketch.regionAt(-75, 40), { depth: 6 });
      const onUnderFloor = mirror.sketchOn({ floorOf: underPocket });
      onUnderFloor.circle({ at: [-75, 40], d: 14 });
      d.extrude(onUnderFloor.regionAt(-75, 40), { thickness: 12, name: 'MirrorUnderFloorBoss' });

      // Rotated (+90 deg CCW around Z) mirrored copy at [400, 0, 0]: local (lx, ly) -> world (400 - ly, lx).
      const rotMirror = plate.copy({ at: [400, 0, 0], x: '+y', y: '-x', mirrored: true, name: 'Plate MR' });
      const rotTop = rotMirror.sketchOn('top');
      rotTop.circle({ at: [20, 30], d: 20 });
      d.extrude(rotTop.regionAt(20, 30), { thickness: 10, name: 'RotMirrorTopBoss' });
    });
    expect(res.scriptError).toBeUndefined();
    expect(res.ok).toBe(true);
    expect(res.report.assembly?.collisions).toEqual([]);
    const topBoss = res.report.assembly!.parts.find(p => p.name === 'MirrorTopBoss')!;
    expect(topBoss.at[0]).toBeCloseTo(170, 1);
    expect(topBoss.at[1]).toBeCloseTo(30, 1);
    expect(topBoss.at[2]).toBeCloseTo(18, 1);
    expect(topBoss.size[0]).toBeCloseTo(20, 1);
    expect(topBoss.size[1]).toBeCloseTo(20, 1);
    expect(topBoss.size[2]).toBeCloseTo(10, 1);

    const underBoss = res.report.assembly!.parts.find(p => p.name === 'MirrorUnderBoss')!;
    expect(underBoss.at[0]).toBeCloseTo(170, 1);
    expect(underBoss.at[1]).toBeCloseTo(30, 1);
    expect(underBoss.at[2]).toBeCloseTo(-12, 1);
    expect(underBoss.size[0]).toBeCloseTo(20, 1);
    expect(underBoss.size[1]).toBeCloseTo(20, 1);
    expect(underBoss.size[2]).toBeCloseTo(12, 1);

    const topFloorBoss = res.report.assembly!.parts.find(p => p.name === 'MirrorTopFloorBoss')!;
    expect(topFloorBoss.at[0]).toBeCloseTo(122, 1);
    expect(topFloorBoss.at[1]).toBeCloseTo(32, 1);
    expect(topFloorBoss.at[2]).toBeCloseTo(8, 1);
    expect(topFloorBoss.size[2]).toBeCloseTo(15, 1);

    const underFloorBoss = res.report.assembly!.parts.find(p => p.name === 'MirrorUnderFloorBoss')!;
    expect(underFloorBoss.at[0]).toBeCloseTo(118, 1);
    expect(underFloorBoss.at[1]).toBeCloseTo(33, 1);
    expect(underFloorBoss.at[2]).toBeCloseTo(-6, 1);
    expect(underFloorBoss.size[2]).toBeCloseTo(12, 1);

    const rotTopBoss = res.report.assembly!.parts.find(p => p.name === 'RotMirrorTopBoss')!;
    expect(rotTopBoss.at[0]).toBeCloseTo(360, 1);
    expect(rotTopBoss.at[1]).toBeCloseTo(-30, 1);
    expect(rotTopBoss.at[2]).toBeCloseTo(18, 1);
  });

  it('keeps detachCopy inside a folder scoped so detached.extrude({ addTo }) resolves within the folder', async () => {
    const res = await edit(null, d => {
      d.folder('Folder A', f => {
        const base = f.newPart('Base', { thickness: 18 });
        base.profile.rect({ at: [0, 0], w: 100, h: 80 });
        base.place({ at: [0, 0, 0] });
      });
      d.folder('Folder B', f => {
        const base = f.newPart('Base', { thickness: 18 });
        base.profile.rect({ at: [0, 0], w: 100, h: 80 });
        base.place({ at: [200, 0, 0] });
        const pin = f.newPart('Pin', { thickness: 10 });
        pin.profile.circle({ at: [230, 40], d: 20 });
        pin.drawOn(base.face('top'), { offset: 0 });
        const copy = pin.copy({ at: [270, 40, 18], name: 'Pin 2' });
        const detached = f.detachCopy(copy, 'Pin Detached');
        detached.extrude({ addTo: 'Base' });
      });
    });
    expect(res.scriptError).toBeUndefined();
    expect(res.ok).toBe(true);
    const folderBBase = res.document.parts.find(p => p.name === 'Base' && p.placement?.position[0] === 200)!;
    const detached = res.document.parts.find(p => p.name === 'Pin Detached')!;
    expect(detached.addTo).toBe(folderBBase.id);
  });
});
