import { camBoard, loadStep, planBoard, type BoardPart, type BoardSpec, type PartFeatures, type StepBody } from '@wbcnc/cam';
import { boardGap, defaultMargin, fitCompact, partPolygonToBoard, type BoardShapeInput } from '@wbcnc/cam/board';
import { normalizeAngleDeg, type Poly2D } from '@wbcnc/cam/nest';
import occtWasmUrl from 'occt-import-js/dist/occt-import-js.wasm?url';
import { Box2, Vector2 } from 'three';
import { describe, expect, it } from 'vitest';
import boardsData from '../../../../packages/cam/test/fixtures/varied-boards/boards.json';
import frame01Url from '../../../../packages/cam/test/fixtures/varied-boards/frame-01.step?url';
import frame02Url from '../../../../packages/cam/test/fixtures/varied-boards/frame-02.step?url';
import round02Url from '../../../../packages/cam/test/fixtures/varied-boards/round-02.step?url';
import { planBlock } from './boardBlock';
import { boardRequest, instancesOf, nestBoard, reconcileBoards, withLayout, type BoardV1, type PartInstance } from './boards';
import { modelOfBodies, partSource } from './importedModel';
import { kDefaultPlan, toCamSettings } from './planSettings';
import { designTexture } from './plan3d/compareMap';

type Loop2D = [number, number][];
interface FixtureBoard {
  id: string;
  title: string;
  family: string;
  thickness: number;
  w: number;
  h: number;
  parts: { name: string; outer: Loop2D; holes: Loop2D[] }[];
}

const fixtures = boardsData as FixtureBoard[];
const kBit = 3.175;
const kGap = boardGap(kBit, 'tabs');
const kMargin = defaultMargin(kBit, 'tabs');

function toShapeInputs(fixture: FixtureBoard): BoardShapeInput[] {
  return fixture.parts.map((part, idx) => {
    const xs = part.outer.map(p => p[0]);
    const ys = part.outer.map(p => p[1]);
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const maxX = Math.max(...xs);
    const maxY = Math.max(...ys);
    const shift = (loop: Loop2D): Poly2D => loop.map(([x, y]) => [+(x - minX).toFixed(3), +(y - minY).toFixed(3)] as const);
    return {
      id: `${fixture.id}#${idx}`,
      w: +(maxX - minX).toFixed(3),
      h: +(maxY - minY).toFixed(3),
      outlines: [shift(part.outer)],
      ...(part.holes.length > 0 && { holes: part.holes.map(shift) }),
    };
  });
}

function areaReductionPct(
  fixture: FixtureBoard,
  opts: { allowInHole?: boolean; gap?: number; margin?: number; rotation?: 'grain' | 'cardinal' | 'free' } = {}
) {
  const gap = opts.gap ?? kGap;
  const margin = opts.margin ?? kMargin;
  const shapes = toShapeInputs(fixture);
  const poly = fitCompact(shapes, gap, margin, [], {
    rotation: opts.rotation ?? 'grain',
    allowInHole: opts.allowInHole ?? false,
  });
  const bbox = fitCompact(
    shapes.map(s => ({ id: s.id, w: s.w, h: s.h, canRotate: false })),
    gap,
    margin,
    []
  );
  expect(poly.unplaced, `${fixture.id} poly unplaced`).toEqual([]);
  expect(bbox.unplaced, `${fixture.id} bbox unplaced`).toEqual([]);
  const polyArea = poly.board.w * poly.board.h;
  const bboxArea = bbox.board.w * bbox.board.h;
  return {
    poly,
    bbox,
    polyArea,
    bboxArea,
    reduction: (bboxArea - polyArea) / bboxArea,
  };
}

const STEP_URLS: Record<string, string> = {
  'frame-01': frame01Url,
  'frame-02': frame02Url,
  'round-02': round02Url,
};

const importedCache = new Map<string, Promise<ReturnType<typeof modelOfBodies>>>();

async function importFixtureModel(id: string) {
  let cached = importedCache.get(id);
  if (!cached) {
    cached = (async () => {
      const url = STEP_URLS[id];
      if (!url) throw new Error(`Missing STEP URL for ${id}`);
      const bytes = await (await fetch(url)).arrayBuffer();
      const { bodies, readMs } = await loadStep(new Uint8Array(bytes), { locateFile: () => occtWasmUrl });
      return modelOfBodies(bodies as StepBody[], readMs);
    })();
    importedCache.set(id, cached);
  }
  return cached;
}

function pointInLoop(pt: [number, number], loop: readonly (readonly [number, number])[]) {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const a = loop[i]!;
    const b = loop[j]!;
    if (a[1] > pt[1] !== b[1] > pt[1] && pt[0] < ((b[0] - a[0]) * (pt[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

function solidPointIn(
  outer: readonly (readonly [number, number])[],
  holes: readonly (readonly (readonly [number, number])[])[]
): [number, number] {
  const xs = outer.map(p => p[0]);
  const ys = outer.map(p => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const segDist = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => {
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
  };
  const edgeClearance = (px: number, py: number) => {
    let best = Infinity;
    for (const loop of [outer, ...holes]) {
      for (let i = 0; i < loop.length; i++) {
        const a = loop[i]!;
        const b = loop[(i + 1) % loop.length]!;
        best = Math.min(best, segDist(px, py, a[0], a[1], b[0], b[1]));
      }
    }
    return best;
  };
  let bestPt: [number, number] = [(minX + maxX) / 2, (minY + maxY) / 2];
  let bestDist = -1;
  for (let iy = 1; iy < 24; iy++) {
    const y = minY + ((maxY - minY) * iy) / 24;
    for (let ix = 1; ix < 24; ix++) {
      const x = minX + ((maxX - minX) * ix) / 24;
      if (pointInLoop([x, y], outer) && holes.every(h => !pointInLoop([x, y], h))) {
        const d = edgeClearance(x, y);
        if (d > bestDist) {
          bestDist = d;
          bestPt = [x, y];
        }
      }
    }
  }
  return bestPt;
}

function syntheticPocketFor(features: PartFeatures): PartFeatures {
  const [outer] = features.outlines;
  if (!outer || outer.length < 3) return features;
  const xs = outer.map(p => p.x);
  const ys = outer.map(p => p.y);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const hw = Math.min(8, (Math.max(...xs) - Math.min(...xs)) * 0.25);
  const hh = Math.min(8, (Math.max(...ys) - Math.min(...ys)) * 0.25);
  if (hw < 4 || hh < 4) return features;
  const region = [
    { x: cx - hw, y: cy - hh },
    { x: cx + hw, y: cy - hh },
    { x: cx + hw, y: cy + hh },
    { x: cx - hw, y: cy + hh },
  ];
  return {
    ...features,
    pockets: [
      ...features.pockets,
      {
        floorZ: Math.max(1, features.thickness - 3),
        region: [region],
        strictRegion: [region],
        above: [outer],
        area: 4 * hw * hh,
      },
    ],
  };
}

describe('varied-boards true-shape yield vs bbox baseline', () => {
  it('hits SPEC §6 area-reduction targets on key concave/curved/in-hole families', () => {
    const standardTargets: [string, number][] = [
      ['gusset-01', 0.3],
      ['diag-01', 0.25],
      ['curved-01', 0.2],
      // Mathematical ceiling for nest-01 (630x630 horseshoe + 184x184 disc & 176x70 pad side-by-side): ~23.2%
      ['nest-01', 0.22],
      ['paddle-01', 0.15],
      ['stair-01', 0.15],
      ['stair-02', 0.15],
    ];
    for (const [id, minGain] of standardTargets) {
      const fixture = fixtures.find(f => f.id === id)!;
      const res = areaReductionPct(fixture, { allowInHole: false });
      expect(res.reduction, `${id}: ${(res.reduction * 100).toFixed(1)}% (${res.polyArea} vs ${res.bboxArea})`).toBeGreaterThanOrEqual(
        minGain
      );
    }

    // Small-tile tray (48 mixed tiles ~40mm) with skin spacing (gap=8, margin=5.2)
    const tray = fixtures.find(f => f.id === 'tray-01')!;
    const trayRes = areaReductionPct(tray, {
      allowInHole: false,
      gap: boardGap(kBit, 'skin'),
      margin: defaultMargin(kBit, 'skin'),
    });
    expect(trayRes.reduction, `tray-01: ${(trayRes.reduction * 100).toFixed(1)}%`).toBeGreaterThanOrEqual(0.05);

    for (const [id, minGain, requireInHole, spacing] of [
      ['frame-01', 0.29, true, { gap: kGap, margin: kMargin }], // Places all 10 inner parts inside Frame's hole (~29.75%)
      ['frame-02', 0.3, true, { gap: kGap, margin: kMargin }],
      ['curved-02', 0.27, false, { gap: boardGap(kBit, 'skin'), margin: defaultMargin(kBit, 'skin') }], // Seat + rungs pack inside rocker lens (~28.0%)
    ] as const) {
      const fixture = fixtures.find(f => f.id === id)!;
      const res = areaReductionPct(fixture, { allowInHole: true, ...spacing });
      expect(res.reduction, `${id} in-hole: ${(res.reduction * 100).toFixed(1)}%`).toBeGreaterThanOrEqual(minGain);
      if (requireInHole) {
        expect(
          res.poly.placements.some(p => p.inHoleOf),
          `${id} should place parts inside holes`
        ).toBe(true);
      }
    }
  }, 30_000);

  it('has zero yield regressions across all 40 varied-boards fixtures', () => {
    expect(fixtures).toHaveLength(40);
    for (const fixture of fixtures) {
      const hasHoles = fixture.parts.some(p => p.holes.length > 0);
      const res = areaReductionPct(fixture, { allowInHole: hasHoles });
      expect(res.polyArea, `${fixture.id} true-shape area vs bbox`).toBeLessThanOrEqual(res.bboxArea);
      // Verify margin invariant on all placements
      for (const p of res.poly.placements) {
        const shape = toShapeInputs(fixture).find(s => s.id === p.id)!;
        const pts = partPolygonToBoard(
          { x: p.x, y: p.y, rotated: p.rotated, angleDeg: p.angleDeg, size: [shape.w, shape.h, 0] },
          shape.outlines![0]!
        );
        for (const [bx, by] of pts) {
          expect(bx, `${fixture.id}:${p.id} minX`).toBeGreaterThanOrEqual(kMargin - 0.1);
          expect(by, `${fixture.id}:${p.id} minY`).toBeGreaterThanOrEqual(kMargin - 0.1);
          expect(bx, `${fixture.id}:${p.id} maxX`).toBeLessThanOrEqual(res.poly.board.w - kMargin + 0.1);
          expect(by, `${fixture.id}:${p.id} maxY`).toBeLessThanOrEqual(res.poly.board.h - kMargin + 0.1);
        }
      }
    }
  }, 120_000);
});

describe('varied-boards STEP in-hole gating, op ordering, holeMiddles, clashes, and designTexture', () => {
  it.each(['frame-01', 'round-02'] as const)(
    '%s untaped tabs and skin keep allowInHole disabled and plan clean',
    async id => {
      const { model, entries } = await importFixtureModel(id);
      const instances = instancesOf(model.parts, () => true);
      const [base] = reconcileBoards(undefined, instances, 'oak');

      for (const retention of ['tabs', 'skin'] as const) {
        const board: BoardV1 = { ...base!, retention };
        const nest = nestBoard(board, instances, kBit);
        expect(nest.unplaced).toEqual([]);
        expect(
          nest.placements.every(p => p.inHoleOf === undefined),
          `${id} untaped ${retention} must not nest in-hole`
        ).toBe(true);

        const laid = withLayout(board, nest);
        const req = boardRequest(laid, nest, instances, {
          skin: kDefaultPlan.skin,
          holes: kDefaultPlan.holes,
          leaveOut: kDefaultPlan.leaveOut,
        });
        const result = planBoard(req, toCamSettings({ ...kDefaultPlan, skin: retention === 'skin' ? 0.4 : 0 }, 'oak'), partSource(entries));
        const loose = (result.timeline ?? []).filter(e => /would come loose when its outline is cut through/.test(e.message));
        expect(planBlock(result), `${id} untaped ${retention} planBlock`).toBeNull();
        expect(loose, `${id} untaped ${retention} loose`).toEqual([]);
      }
    },
    120_000
  );

  it.each(['frame-01', 'frame-02', 'round-02'] as const)(
    '%s taped in-hole nesting orders child ops before parent holes, skips occupied holeMiddles, passes pocket clashes, and renders child height in designTexture',
    async id => {
      const { model, entries } = await importFixtureModel(id);
      const instances = instancesOf(model.parts, () => true);
      const [base] = reconcileBoards(undefined, instances, 'oak');
      const tapedBoard: BoardV1 = { ...base!, retention: 'skin', taped: true };
      const nest = nestBoard(tapedBoard, instances, kBit);
      expect(nest.unplaced).toEqual([]);

      const inHolePlacements = nest.placements.filter(p => p.inHoleOf);
      expect(inHolePlacements.length, `${id} taped should nest children inside holes`).toBeGreaterThan(0);

      const laid = withLayout(tapedBoard, nest);
      const req = boardRequest(laid, nest, instances, {
        skin: kDefaultPlan.skin,
        holes: kDefaultPlan.holes,
        leaveOut: kDefaultPlan.leaveOut,
      });

      const settings = toCamSettings(kDefaultPlan, 'oak');
      const source = partSource(entries);

      // Build camBoard spec directly (adding a shallow pocket on the first in-hole child to verify pocketOperationClashes too)
      const firstChild = inHolePlacements[0]!;
      const byInst = new Map<string, PartInstance>(instances.map(i => [i.id, i]));
      const specParts: BoardPart[] = req.parts.map(p => {
        const src = source.part(p.partId);
        return {
          id: p.id,
          name: p.name,
          size: src.size,
          features: p.id === firstChild.id ? syntheticPocketFor(src.features) : src.features,
          x: p.x,
          y: p.y,
          rotated: p.rotated,
          ...(p.angleDeg !== undefined && { angleDeg: p.angleDeg }),
          ...(p.inHoleOf !== undefined && { inHoleOf: p.inHoleOf }),
          ...(p.holes && { holes: p.holes }),
        };
      });
      const spec: BoardSpec = {
        id: req.id,
        name: req.name,
        w: req.w,
        h: req.h,
        thickness: req.thickness,
        stockTop: req.stockTop,
        holdDown: 'fixture-tape',
        taped: true,
        clearHoles: true,
        parts: specParts,
      };
      const cam = camBoard(spec, settings);
      expect(cam.operations.some(op => op.owner?.id === firstChild.id && op.feature === 'pocket')).toBe(true);

      // 1) Child-before-parent-hole op ordering + 2) holeMiddles skips occupied holes
      const specById = new Map(specParts.map(p => [p.id, p]));
      for (const childPos of inHolePlacements) {
        const parent = specById.get(childPos.inHoleOf!)!;
        const child = specById.get(childPos.id)!;
        const childBoardPts = child.features.outlines.flatMap(l =>
          partPolygonToBoard(child, l).map(pt => [pt.x, pt.y] as [number, number])
        );
        const parentHolesBoard = parent.features.throughHoles.map(l =>
          partPolygonToBoard(parent, l).map(pt => [pt.x, pt.y] as [number, number])
        );
        const occupiedIndices = parentHolesBoard
          .map((loop, idx) => (childBoardPts.every(pt => pointInLoop(pt, loop)) ? idx : -1))
          .filter(idx => idx >= 0);
        expect(occupiedIndices.length).toBeGreaterThan(0);

        for (const holeIdx of occupiedIndices) {
          // Occupied hole must NOT appear in holeMiddles
          expect((cam.holeMiddles ?? []).some(m => m.part === parent.id && m.hole === holeIdx)).toBe(false);
          // Every op owned by child must precede the parent's enclosing through-hole op
          const holeName = `${parent.name}: Hole ${holeIdx + 1}`;
          const parentHoleOpIdx = cam.operations.findIndex(
            op => op.owner?.id === parent.id && op.feature === 'hole' && op.name === holeName
          );
          if (parentHoleOpIdx >= 0) {
            const childOpIdxs = cam.operations.flatMap((op, i) => (op.owner?.id === child.id ? [i] : []));
            expect(childOpIdxs.length).toBeGreaterThan(0);
            for (const cIdx of childOpIdxs) expect(cIdx).toBeLessThan(parentHoleOpIdx);
          }
        }
      }

      // 3) planBoard runs cleanly without blocking
      const planRes = planBoard(req, settings, source);
      expect(planBlock(planRes)).toBeNull();

      // 4) designTexture renders child top height (not parent hole [0, 255, 255]) over parent hole
      const scale = 2;
      const wPx = Math.ceil(req.w * scale);
      const hPx = Math.ceil(req.h * scale);
      const domain = {
        footprint: new Box2(new Vector2(0, 0), new Vector2(req.w, req.h)),
        width: wPx,
        height: hPx,
        zLow: -1,
        zTop: req.thickness,
      };
      const canvas = designTexture(req, model.parts, domain).image as HTMLCanvasElement;
      const ctx = canvas.getContext('2d')!;
      const level = (z: number) => Math.round(255 * Math.min(1, Math.max(0, (z - domain.zLow) / (domain.zTop - domain.zLow))));
      const childInst = byInst.get(firstChild.id)!;
      const childPart = model.parts.find(p => p.id === childInst.partId)!;
      const localSolid = solidPointIn(childPart.shape.outlines[0]!, childPart.shape.holes);
      const [bx, by] = partPolygonToBoard(
        {
          x: firstChild.x,
          y: firstChild.y,
          rotated: firstChild.rotated,
          angleDeg: firstChild.angleDeg,
          size: childInst.size,
        },
        [localSolid]
      )[0]!;
      const px = Math.min(wPx - 1, Math.max(0, Math.floor(bx * scale)));
      const py = Math.min(hPx - 1, Math.max(0, hPx - 1 - Math.floor(by * scale)));
      const rgb = [...ctx.getImageData(px, py, 1, 1).data.slice(0, 3)];
      expect(rgb[1]).toBe(255);
      // Must be child top level (B=0), NOT parent through-hole [0, 255, 255]
      expect(rgb[2]).toBe(0);
      expect(Math.abs(rgb[0]! - level(req.thickness))).toBeLessThanOrEqual(2);
      expect(normalizeAngleDeg(firstChild.angleDeg, firstChild.rotated)).toBeGreaterThanOrEqual(0);
    },
    90_000
  );
});
