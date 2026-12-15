import { beforeAll, describe, expect, it } from 'vitest';
import { editCad, type CadEditResult } from '../edit';
import { fullCadReport } from '../fullReport';
import { cadViewBodies, cadViewLines } from './geometry';
import { renderCadViews } from './render';
import { renderCadSection } from './section';
import { normalizeCadViewSelection } from './selection';

let result: CadEditResult;
beforeAll(async () => {
  result = await editCad(
    null,
    d => {
      const part = d.newPart('Panel <&>', { thickness: 18 });
      part.profile.polygon([
        [0, 0],
        [100, 0],
        [100, 60],
        [60, 60],
        [60, 100],
        [0, 100],
      ]);
      part.place({ at: [50, 20, 30] });
      const top = part.sketchOn('top');
      top.rect({ at: [10, 10], w: 30, h: 20 });
      part.cut(top.regionAt(20, 20), { depth: 12 });
      const bottom = part.sketchOn('underside');
      bottom.rect({ at: [-90, 10], w: 20, h: 20 });
      part.cut(bottom.regionAt(-80, 20), { depth: 4 });
      part.copy({ at: [250, 20, 30], mirrored: true, name: 'Mirror' });
    },
    { toolpaths: false }
  );
  expect(result.ok).toBe(true);
}, 60_000);

describe('evaluated assembly drawings', () => {
  it('draws the actual nonrectangular outline, top and underside cuts, and mirrored copies', () => {
    const bodies = cadViewBodies(result.document, result.parts);
    expect(bodies.map(body => body.name)).toEqual(['Panel <&>', 'Mirror']);
    const lines = cadViewLines(bodies[0]!);
    expect(lines.find(line => line.kind === 'outline')?.points).toHaveLength(6);
    expect(
      lines
        .filter(line => line.kind === 'cut' && line.closed)
        .map(line => line.points[0]![2])
        .sort((a, b) => a - b)
    ).toEqual([30, 34, 36, 48]);
    const views = renderCadViews(result.document, result.parts);
    expect(views.map(view => view.name)).toEqual(['top', 'front', 'right']);
    expect(views[0]!.bounds).toEqual({ at: [50, 20], size: [200, 100] });
    for (const view of views) {
      expect(view.svg).toContain('class="cut"');
      expect(view.svg).toContain('data-body="Mirror"');
      expect(view.svg).toContain('Panel &lt;&amp;&gt;');
      expect(view.svg).not.toMatch(/NaN|Infinity/);
    }
  });

  it('projects only explicitly selected views while preserving their evaluated bounds and cuts', () => {
    const all = renderCadViews(result.document, result.parts);
    expect(renderCadViews(result.document, result.parts, ['right', 'top'])).toEqual([all[2], all[0]]);
    expect(renderCadViews(result.document, result.parts, false)).toEqual([]);
    expect(renderCadViews(result.document, result.parts, [])).toEqual([]);
    expect(normalizeCadViewSelection(true)).toEqual(['top', 'front', 'right']);
    expect(normalizeCadViewSelection(['iso', 'top', 'front', 'right'])).toEqual(['iso', 'top', 'front', 'right']);
    expect(() => normalizeCadViewSelection(['iso', 'iso'])).toThrow(/Duplicate/);
  });

  it('renders a shaded 3D isometric view with holes and escaped body titles', async () => {
    const [iso] = renderCadViews(result.document, result.parts, ['iso']);
    expect(iso?.name).toBe('iso');
    expect(iso?.svg).toContain('ISO · 200 × 100 × 18 mm');
    expect(iso?.svg).toContain('class="iso-face');
    expect(iso?.svg).toContain('fill-rule="evenodd"');
    expect(iso?.svg).toContain('data-body="Mirror"');
    expect(iso?.svg).toContain('Panel &lt;&amp;&gt;');
    expect(iso?.svg).not.toMatch(/NaN|Infinity/);

    const holed = await editCad(
      null,
      d => {
        const plate = d.newPart('Plate', { thickness: 12 });
        plate.profile.rect({ at: [0, 0], w: 80, h: 60 });
        plate.profile.circle({ at: [40, 30], d: 20 });
      },
      { toolpaths: false }
    );
    expect(holed.ok).toBe(true);
    const [holedIso] = renderCadViews(holed.document, holed.parts, ['iso'], holed.evaluation);
    expect(holedIso?.svg).toContain('ISO · 80 × 60 × 12 mm');
    // Top and bottom caps carrying holes contain outer M...Z plus hole M...Z subpaths with evenodd fill rule.
    expect(holedIso?.svg).toMatch(/class="iso-face iso-cap" d="M[^"]+Z M[^"]+Z" fill="[^"]+" fill-rule="evenodd"/);
  }, 60_000);

  it('punches through-cuts and blind pockets with islands into iso caps and renders recessed floors and cavity walls', async () => {
    const pocketed = await editCad(
      null,
      d => {
        const board = d.newPart('Pocketed', { thickness: 18 });
        board.profile.rect({ at: [0, 0], w: 160, h: 100 });
        const top = board.sketchOn('top');
        // Through mortise on the left
        top.rect({ at: [20, 30], w: 25, h: 40 });
        board.cut(top.regionAt(30, 50), { depth: 'through' });
        // Blind pocket with an island on the right, plus a deeper recess on its floor
        top.rect({ at: [70, 20], w: 70, h: 60 });
        top.circle({ at: [105, 50], d: 18 });
        const pocket = board.cut(top.regionAt(80, 30), { depth: 8 });
        const floor = board.sketchOn({ floorOf: pocket });
        floor.rect({ at: [75, 25], w: 18, h: 18 });
        board.cut(floor.regionAt(84, 34), { depth: 5 });
      },
      { toolpaths: false }
    );
    expect(pocketed.ok).toBe(true);
    const [iso] = renderCadViews(pocketed.document, pocketed.parts, ['iso'], pocketed.evaluation);
    const svg = iso!.svg;
    expect(svg).not.toMatch(/NaN|Infinity/);
    // Top cap has outer loop + through cut + blind pocket + island (4 M...Z subpaths)
    const caps = [...svg.matchAll(/class="iso-face iso-cap" d="([^"]+)" fill="rgb\((\d+),(\d+),(\d+)\)"/g)];
    expect(caps.length).toBeGreaterThanOrEqual(3);
    const topCap = caps.find(m => (m[1]!.match(/Z/g) ?? []).length >= 4);
    expect(topCap).toBeDefined();
    // Blind pocket recessed floors are darkened compared to the top cap
    const topR = Number(topCap![2]);
    const darkenedFloors = caps.filter(m => Number(m[2]) < topR);
    expect(darkenedFloors.length).toBeGreaterThanOrEqual(2);
    // Cavity & island side walls are rendered (more than just the 2 visible outer rectangle walls)
    const sides = [...svg.matchAll(/class="iso-face iso-side"/g)];
    expect(sides.length).toBeGreaterThan(4);
  }, 60_000);

  it('splits straddling tenon/mortise and crossed-divider faces so seated tenons never overdraw inner receiving walls', async () => {
    const joined = await editCad(
      null,
      d => {
        const wall = d.newPart('Right wall', { thickness: 18 });
        wall.profile.rect({ at: [0, 0], w: 120, h: 90 });
        wall.drawOn('right', { offset: 82 });

        const shelf = d.newPart('Shelf', { thickness: 18 });
        shelf.profile.rect({ at: [0, 20], w: 100, h: 80 });
        shelf.drawOn('top', { offset: 36 });
        d.joint(shelf, wall, { style: 'tabs', count: 1, shoulder: 15, fit: 0.1 });

        const divX = d.newPart('Div X', { thickness: 10 });
        divX.profile.rect({ at: [0, 0], w: 80, h: 30 });
        divX.drawOn('front', { offset: -35, inward: true });

        const divY = d.newPart('Div Y', { thickness: 10 });
        divY.profile.rect({ at: [0, 0], w: 80, h: 30 });
        divY.drawOn('right', { offset: 35 });
        d.joint(divX, divY, { style: 'half', fit: 0.1 });
      },
      { toolpaths: false }
    );
    expect(joined.ok).toBe(true);
    const [iso] = renderCadViews(joined.document, joined.parts, ['iso'], joined.evaluation);
    const svg = iso!.svg;
    expect(svg).not.toMatch(/NaN|Infinity/);

    // Extract rendered faces in painter draw order: [bodyName, faceClass]
    const order = [...svg.matchAll(/data-body="([^"]+)"[^>]*><title>[^<]+<\/title><path class="([^"]+)"/g)].map(m => ({
      body: m[1]!,
      cls: m[2]!,
    }));
    const wallInnerCapIdx = order.findIndex(f => f.body === 'Right wall' && f.cls === 'iso-face iso-cap');
    expect(wallInnerCapIdx).toBeGreaterThan(-1);
    // Seated tenon part of Shelf (behind X=82) must draw BEFORE Right wall's inner cap;
    // the visible front span of Shelf (in front of X=82) must draw AFTER Right wall's inner cap.
    const shelfCapIndices = order.map((f, i) => (f.body === 'Shelf' && f.cls === 'iso-face iso-cap' ? i : -1)).filter(i => i >= 0);
    expect(shelfCapIndices.some(i => i < wallInnerCapIdx)).toBe(true);
    expect(shelfCapIndices.some(i => i > wallInnerCapIdx)).toBe(true);
  }, 60_000);

  it('preserves CCW pocket islands across straddling splits and avoids half-plane edge extrapolation', async () => {
    const scenario = await editCad(
      null,
      d => {
        const base = d.newPart('Base', { thickness: 18 });
        base.profile.rect({ at: [0, 0], w: 120, h: 100 });
        const top = base.sketchOn('top');
        top.rect({ at: [10, 10], w: 100, h: 80 });
        top.rect({ at: [25, 20], w: 70, h: 60 });
        base.cut(top.regionAt(15, 15), { depth: 8 });

        // Vertical wall with 3 profile holes joined into Base's island so Base's top cap (2 holes) splits across X=60.
        const wall = d.newPart('Wall', { thickness: 10 });
        wall.profile.rect({ at: [45, 0], w: 45, h: 58 });
        wall.profile.circle({ at: [55, 42], d: 6 });
        wall.profile.circle({ at: [68, 42], d: 6 });
        wall.profile.circle({ at: [80, 42], d: 6 });
        wall.drawOn('right', { offset: 60 });
        d.joint(wall, base, { style: 'tabs', count: 1, shoulder: 10, fit: 0.1 });
      },
      { toolpaths: false }
    );
    expect(scenario.ok).toBe(true);
    const [iso] = renderCadViews(scenario.document, scenario.parts, ['iso'], scenario.evaluation);
    const svg = iso!.svg;
    expect(svg).not.toMatch(/NaN|Infinity/);
    // Base top cap split across Wall's X=60 plane keeps both sides plus pocket floor and island faces intact.
    const baseCaps = [...svg.matchAll(/data-body="Base"><title>Base<\/title><path class="iso-face iso-cap" d="([^"]+)"/g)];
    expect(baseCaps.length).toBeGreaterThanOrEqual(4);
    // Every projected iso-face/iso-edge path coordinate stays within the design's tight projected envelope (no t>1 spikes).
    const pathData = [...svg.matchAll(/d="([^"]+)"/g)].map(m => m[1]!).join(' ');
    const maxCoord = Math.max(...[...pathData.matchAll(/-?\d+(?:\.\d+)?/g)].map(m => Math.abs(Number(m[0]))));
    expect(maxCoord).toBeLessThan(200);
  }, 60_000);

  it('suppresses smooth curve facet barcodes in ortho lines while keeping sharp corners', async () => {
    const curved = await editCad(
      null,
      d => {
        const disc = d.newPart('Disc', { thickness: 12 });
        disc.profile.rect({ at: [0, 0], w: 80, h: 60 });
        disc.profile.circle({ at: [40, 30], d: 24 });
        const top = disc.sketchOn('top');
        top.circle({ at: [20, 20], d: 12 });
        disc.cut(top.regionAt(20, 20), { depth: 4 });
      },
      { toolpaths: false }
    );
    expect(curved.ok).toBe(true);
    const [body] = cadViewBodies(curved.document, curved.parts, curved.evaluation);
    const lines = cadViewLines(body!);
    // Only the 4 sharp corners of the outer rectangle emit vertical lines; circle hole and pocket emit none.
    expect(lines.filter(l => !l.closed && l.kind === 'outline')).toHaveLength(4);
    expect(lines.filter(l => !l.closed && l.kind === 'hole')).toHaveLength(0);
    expect(lines.filter(l => !l.closed && l.kind === 'cut')).toHaveLength(0);
  }, 60_000);

  it('does not emit suppressed folders or their physical copies', () => {
    const source = result.document.parts[0]!;
    const document = { ...result.document, parts: [{ ...source, suppressed: true as const }] };
    expect(cadViewBodies(document, result.parts)).toEqual([]);
    for (const view of renderCadViews(document, result.parts, ['iso', 'top', 'front', 'right'])) {
      expect(view.svg).not.toMatch(/class="(?:outline|iso-face)"|NaN|Infinity/);
    }
  });

  it('adds optional drawings to the report without changing the default report shape', async () => {
    const plain = await fullCadReport(result.document, result, { boards: false });
    expect(plain.views).toBeUndefined();
    const drawn = await fullCadReport(result.document, result, { views: true, boards: false });
    expect(drawn.views).toHaveLength(3);
    expect(drawn.views?.[0]!.svg).toContain('class="cut"');
  });
});

describe('sections through named cuts', () => {
  const cut = () => result.parts[0]!.cuts!.find(cut => cut.side === 'top')!;
  it('shows the true 6 mm pocket floor and 14 mm material over an underside cut', () => {
    const section = renderCadSection(result.document, result.parts, { part: 'Panel <&>', cut: cut().id });
    expect(section.at).toBe(20);
    expect(section.material).toContainEqual({ from: 10, to: 40, low: 0, high: 6 });
    expect(section.material).toContainEqual({ from: 70, to: 90, low: 4, high: 18 });
    expect(section.svg).toContain('6 mm floor');
    expect(section.svg).toContain('class="material"');
    expect(section.svg).not.toMatch(/NaN|Infinity/);
  });

  it('can section along the other sketch axis and rejects a line that misses the cut', () => {
    const section = renderCadSection(result.document, result.parts, {
      part: result.document.parts[0]!.id,
      cut: cut().id.slice(0, 4),
      axis: 'y',
      at: 20,
    });
    expect(section.material).toContainEqual({ from: 10, to: 30, low: 0, high: 6 });
    expect(() => renderCadSection(result.document, result.parts, { part: 'Panel <&>', cut: cut().id, at: 80 })).toThrow('does not cross');
    expect(() => renderCadSection(result.document, result.parts, { part: 'missing', cut: cut().id })).toThrow('No physical part');
    expect(() => renderCadSection(result.document, result.parts, { part: 'Panel <&>', cut: 'missing' })).toThrow('No cut');
  });

  it('unites overlapping top and underside removals instead of drawing material in the void', async () => {
    const overlapping = await editCad(
      null,
      d => {
        const panel = d.newPart('Overlap', { thickness: 18 });
        panel.profile.rect({ at: [0, 0], w: 100, h: 80 });
        const top = panel.sketchOn('top');
        top.rect({ at: [20, 10], w: 30, h: 30 });
        panel.cut(top.regionAt(30, 20), { depth: 8 });
        const underside = panel.sketchOn('underside');
        underside.rect({ at: [-60, 10], w: 30, h: 30 });
        panel.cut(underside.regionAt(-40, 20), { depth: 4 });
      },
      { toolpaths: false }
    );
    expect(overlapping.ok).toBe(true);
    const section = renderCadSection(overlapping.document, overlapping.parts, {
      part: 'Overlap',
      cut: overlapping.parts[0]!.cuts![0]!.id,
      at: 20,
    });
    expect(section.material).toContainEqual({ from: 30, to: 50, low: 4, high: 10 });
  }, 60_000);
});
