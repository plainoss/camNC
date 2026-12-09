import { applyCadVariables, placePoint, resolveDrawnPlacements } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import angledStand from '../examples/angled-stand.cad';
import pitchedDollhouse from '../examples/pitched-dollhouse.cad';
import { editCad } from './edit';
import { fullCadReport } from './fullReport';
import { cadViewBodies } from './views/geometry';
import { renderCadViews } from './views/render';

describe('part.rotate and part.move', () => {
  it('sets CadPart.moved with unit-normalized axes and expressions, updating drawOn, CAM, and views', async () => {
    const result = await editCad(
      null,
      d => {
        d.variable('pitch', '30deg');
        d.variable('lift', '15mm');
        const wall = d.newPart('Wall', { thickness: 10 });
        wall.profile.rect({ at: [0, 0], w: 100, h: 40 });
        wall.drawOn('front', { offset: 0, inward: true });

        const roof = d.newPart('Roof', { thickness: 6 });
        roof.profile.rect({ at: [0, 0], w: 100, h: 50 });
        roof.drawOn(wall.face('+z'), { offset: 0 });
        roof.rotate({ about: [0, 0, '40mm'], axis: 'x', degrees: 'pitch' });

        const stand = d.newPart('Stand', { thickness: 8 });
        stand.profile.rect({ at: [0, 0], w: 40, h: 30 });
        stand.drawOn('top', { offset: 0 });
        stand.move({ by: [20, 60, 'lift'], turn: { about: [0, 0, 0], axis: [0, 3, 4], degrees: 45 } });
      },
      { toolpaths: true }
    );

    expect(result.ok).toBe(true);
    const roof = result.document.parts.find(part => part.name === 'Roof')!;
    expect(roof.moved).toEqual({
      by: [0, 0, 0],
      turn: {
        about: [0, 0, 40],
        axis: [1, 0, 0],
        degrees: 30,
        degreesExpression: 'pitch',
      },
    });
    // Verify drawOn + turnAbout maps local (0, 50, 0) to (0, 50*cos(30), 40 + 50*sin(30)).
    const tipped = placePoint(roof.placement, [0, 50, 0]);
    expect(tipped[0]).toBeCloseTo(0, 6);
    expect(tipped[1]).toBeCloseTo(50 * Math.cos(Math.PI / 6), 5);
    expect(tipped[2]).toBeCloseTo(40 + 50 * Math.sin(Math.PI / 6), 5);

    const stand = result.document.parts.find(part => part.name === 'Stand')!;
    expect(stand.moved).toEqual({
      by: [20, 60, 15],
      byExpressions: [null, null, 'lift'],
      turn: {
        about: [0, 0, 0],
        axis: [0, 0.6, 0.8],
        degrees: 45,
      },
    });

    // Updating the variable re-resolves moved.turn.degrees and placement cleanly.
    const updated = resolveDrawnPlacements(
      applyCadVariables({
        ...result.document,
        variables: result.document.variables?.map(v => (v.name === 'pitch' ? { ...v, expression: '45deg' } : v)),
      }),
      result.parts
    ).document;
    const updatedRoof = updated.parts.find(part => part.name === 'Roof')!;
    expect(updatedRoof.moved && 'turn' in updatedRoof.moved ? updatedRoof.moved.turn?.degrees : undefined).toBe(45);
    expect(placePoint(updatedRoof.placement, [0, 50, 0])[2]).toBeCloseTo(40 + 50 * Math.SQRT1_2, 5);

    // cadViewBodies and fullCadReport reflect the moved/rotated placements and CAM toolpaths.
    const bodies = cadViewBodies(result.document, result.parts, result.evaluation);
    expect(bodies.find(body => body.name === 'Roof')?.placement).toEqual(roof.placement);
    const full = await fullCadReport(result.document, result, { boards: false });
    const moveStep = full.features.find(feature => feature.kind === 'move' && feature.part === 'Roof');
    expect(moveStep?.settings).toMatchObject({ turn: { degrees: 30, degreesExpression: 'pitch' } });
    expect(result.report.parts.every(part => part.toolpaths?.blocked.length === 0)).toBe(true);
  }, 60_000);

  it('also updates placement for hand-placed parts without drawOn', async () => {
    const result = await editCad(
      null,
      d => {
        const panel = d.newPart('Panel', { thickness: 6 });
        panel.profile.rect({ at: [0, 0], w: 40, h: 20 });
        panel.place({ at: [10, 0, 0] });
        panel.rotate({ about: [10, 0, 0], axis: 'y', degrees: -90 });
      },
      { toolpaths: false }
    );
    expect(result.ok).toBe(true);
    const panel = result.document.parts[0]!;
    // Rotating +X (40, 0, 0) by -90 deg about Y at (10, 0, 0) maps (40, 0, 0) -> (10, 0, 40).
    const tip = placePoint(panel.placement, [40, 0, 0]);
    expect(tip[0]).toBeCloseTo(10, 5);
    expect(tip[2]).toBeCloseTo(40, 5);
  }, 60_000);

  it('rejects invalid axis or empty move options', async () => {
    const zeroAxis = await editCad(null, d => {
      const p = d.newPart('P', { thickness: 6 });
      p.profile.rect({ at: [0, 0], w: 20, h: 20 });
      p.rotate({ about: [0, 0, 0], axis: [0, 0, 0], degrees: 30 });
    });
    expect(zeroAxis.scriptError).toMatch(/non-zero/);

    const nanAxis = await editCad(null, d => {
      const p = d.newPart('P', { thickness: 6 });
      p.profile.rect({ at: [0, 0], w: 20, h: 20 });
      p.rotate({ about: [0, 0, 0], axis: [1, Number.NaN, 0], degrees: 30 });
    });
    expect(nanAxis.scriptError).toMatch(/finite/);

    const emptyMove = await editCad(null, d => {
      const p = d.newPart('P', { thickness: 6 });
      p.profile.rect({ at: [0, 0], w: 20, h: 20 });
      p.move({});
    });
    expect(emptyMove.scriptError).toMatch(/by or turn/);
  }, 60_000);
});

describe('pitched-dollhouse worked example', () => {
  it('builds a valid 100 x 80 x 100 mm pitched-roof dollhouse with zero CAM warnings and shaded iso view', async () => {
    const result = await editCad(null, pitchedDollhouse, { toolpaths: true });
    expect(result.ok).toBe(true);
    expect(result.report.errors).toEqual([]);
    expect(result.report.warnings).toEqual([]);
    expect(result.report.assembly?.collisions).toEqual([]);

    const parts = result.report.assembly!.parts;
    expect(parts.map(part => part.name)).toEqual([
      'Base',
      'Left gable',
      'Right gable',
      'Front wall',
      'Loft floor',
      'Ridge beam',
      'Front roof',
      'Back roof',
    ]);

    const min = [0, 1, 2].map(i => Math.min(...parts.map(p => p.at[i]!)) || 0);
    const max = [0, 1, 2].map(i => Math.max(...parts.map(p => p.at[i]! + p.size[i]!)) || 0);
    expect(min).toEqual([0, 0, 0]);
    expect(max).toEqual([100, 80, 100]);

    for (const part of result.report.parts) {
      expect(part.toolpaths?.warnings).toEqual([]);
      expect(part.toolpaths?.blocked).toEqual([]);
      expect(part.toolpaths?.uncut ?? []).toEqual([]);
    }

    const [iso] = renderCadViews(result.document, result.parts, ['iso'], result.evaluation);
    expect(iso?.name).toBe('iso');
    expect(iso?.svg).toContain('ISO · 100 × 80 × 100 mm');
    expect(iso?.svg).not.toMatch(/NaN|Infinity/);
    for (const name of ['Base', 'Left gable', 'Right gable', 'Front wall', 'Loft floor', 'Ridge beam', 'Front roof', 'Back roof']) {
      expect(iso?.svg).toContain(`data-body="${name}"`);
    }
  }, 60_000);
});

describe('angled-stand worked example', () => {
  it('builds a valid 20-degree tilted stand with zero CAM warnings and shaded iso view', async () => {
    const result = await editCad(null, angledStand, { toolpaths: true });
    expect(result.ok).toBe(true);
    expect(result.report.errors).toEqual([]);
    expect(result.report.warnings).toEqual([]);
    expect(result.report.assembly?.collisions).toEqual([]);

    const parts = result.report.assembly!.parts;
    expect(parts.map(part => part.name)).toEqual(['Left side', 'Right side', 'Deck', 'Rear brace', 'Front lip']);

    for (const part of result.report.parts) {
      expect(part.toolpaths?.warnings).toEqual([]);
      expect(part.toolpaths?.blocked).toEqual([]);
      expect(part.toolpaths?.uncut ?? []).toEqual([]);
    }

    const [iso] = renderCadViews(result.document, result.parts, ['iso'], result.evaluation);
    expect(iso?.name).toBe('iso');
    expect(iso?.svg).not.toMatch(/NaN|Infinity/);
    for (const name of ['Left side', 'Right side', 'Deck', 'Rear brace', 'Front lip']) {
      expect(iso?.svg).toContain(`data-body="${name}"`);
    }
  }, 60_000);
});
