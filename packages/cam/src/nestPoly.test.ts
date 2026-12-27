import { areaD, differenceD, FillRule, intersectD, type PathD, type PathsD } from 'clipper2-ts';
import { describe, expect, it } from 'vitest';
import {
  boardToPart,
  camBoard,
  holdCheck,
  holdOptionsOf,
  holdTimeline,
  largestOffcut,
  nestPolygons,
  nestRects,
  normalizeAngleDeg,
  partPolygonToBoard,
  partRotated,
  partToBoard,
  placedSize,
  planBoard,
  rotatedBox,
  settle,
  sideBSpec,
  sideBTransform,
  suggestHoldsGrowing,
  toPlacementFields,
  type BoardPartSource,
  type BoardShapeInput,
  type BoardSpec,
  type NestResult,
  type PartFeatures,
  type Poly2D,
  type PolyNestItem,
  type PolyNestOptions,
  type Rect,
  type SettleBoard,
  type Spots,
} from './index';
import { fitCompact, fitOnMachine, nestOnSize } from './boardModel';
import { pocketOperationClashes } from './boardEntrySafety';
import { distPointSeg, PRECISION, type Vec3 } from './geom';
import { holdState } from './hold';
import { polyNetArea as polyNetAreaFromPoly } from './nestPoly';
import { candidateAngles, polyNetArea as polyNetAreaFromPrepare, prepareItems } from './nestPolyPrepare';
import type { Operation } from './toolpaths';

const ANGLES_8 = [0, 45, 90, 135, 180, 225, 270, 315] as const;

const rectPoly = (x0: number, y0: number, x1: number, y1: number): [number, number][] => [
  [x0, y0],
  [x1, y0],
  [x1, y1],
  [x0, y1],
];

const lShape = (w = 120, h = 120, arm = 30): [number, number][] => [
  [0, 0],
  [w, 0],
  [w, arm],
  [arm, arm],
  [arm, h],
  [0, h],
];

const triangleGusset = (w = 120, h = 90): [number, number][] => [
  [0, 0],
  [w, 0],
  [0, h],
];

const chevronPoly = (w = 140, h = 80, thick = 28): [number, number][] => [
  [0, 0],
  [thick, 0],
  [w / 2, h - thick],
  [w - thick, 0],
  [w, 0],
  [w / 2 + thick * 0.6, h],
  [w / 2 - thick * 0.6, h],
];

const curvedRailPoly = (w = 160, h = 65, band = 22, steps = 20): [number, number][] => {
  const top = Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    return [t * w, h - (h - band) * Math.sin(Math.PI * t) ** 2 * 0.85] as [number, number];
  });
  const bot = Array.from({ length: steps + 1 }, (_, i) => {
    const t = 1 - i / steps;
    return [t * w, Math.max(0, h - band - (h - band) * Math.sin(Math.PI * t) ** 2 * 0.85)] as [number, number];
  });
  return [...top, ...bot];
};

const horseshoePoly = (w = 150, h = 140, wall = 26): [number, number][] => [
  [0, 0],
  [w, 0],
  [w, h],
  [w - wall, h],
  [w - wall, wall],
  [wall, wall],
  [wall, h],
  [0, h],
];

const discPoly = (d: number, n = 24): [number, number][] =>
  Array.from({ length: n }, (_, i) => {
    const a = (i / n) * 2 * Math.PI;
    return [d / 2 + (d / 2) * Math.cos(a), d / 2 + (d / 2) * Math.sin(a)];
  });

const boundsOf = (poly: readonly (readonly [number, number])[]) => {
  const xs = poly.map(p => p[0]);
  const ys = poly.map(p => p[1]);
  return { minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
};

const makePolyItem = (
  id: string,
  outline: Poly2D,
  extra: Partial<Omit<PolyNestItem, 'id' | 'w' | 'h' | 'outlines'>> & { holes?: Poly2D[] } = {}
): PolyNestItem => {
  const b = boundsOf(outline);
  const shifted = outline.map(([x, y]) => [x - b.minX, y - b.minY] as const);
  const holes = extra.holes?.map(h => h.map(([x, y]) => [x - b.minX, y - b.minY] as const));
  return { id, w: b.maxX - b.minX, h: b.maxY - b.minY, outlines: [shifted], ...extra, ...(holes && { holes }) };
};

const toPts = (poly: Poly2D) => poly.map(([x, y]) => ({ x, y }));
const ensureCCWPath = (p: PathD): PathD => (areaD(p) < 0 ? [...p].reverse() : p);
const ensureCWPath = (p: PathD): PathD => (areaD(p) > 0 ? [...p].reverse() : p);

function toPartFeatures(
  outline: Poly2D,
  holes: Poly2D[] = [],
  pockets: { poly: Poly2D; floorZ: number }[] = [],
  thickness = 12
): PartFeatures {
  const out = ensureCCWPath(toPts(outline));
  const holePaths = holes.map(h => ensureCCWPath(toPts(h)));
  return {
    thickness,
    footprint: [out, ...holePaths.map(h => [...h].reverse())],
    outlines: [out],
    throughHoles: holePaths,
    levels: [],
    pockets: pockets.map(pk => {
      const reg = [ensureCCWPath(toPts(pk.poly))];
      return { floorZ: pk.floorZ, region: reg, strictRegion: reg, above: [out], area: Math.abs(areaD(reg[0]!)) };
    }),
    bottomFaces: [],
    slopedArea: 0,
  };
}

function minLoopDistance(a: PathD, b: PathD): number {
  let best = Infinity;
  for (let i = 0; i < a.length; i++) {
    const a0 = a[i]!;
    const a1 = a[(i + 1) % a.length]!;
    for (let j = 0; j < b.length; j++) {
      const b0 = b[j]!;
      const b1 = b[(j + 1) % b.length]!;
      // Segment-segment distance via 4 endpoint-segment checks (non-overlapping loops already checked via Clipper).
      const d = Math.min(
        distPointSeg(a0.x, a0.y, b0.x, b0.y, b1.x, b1.y),
        distPointSeg(a1.x, a1.y, b0.x, b0.y, b1.x, b1.y),
        distPointSeg(b0.x, b0.y, a0.x, a0.y, a1.x, a1.y),
        distPointSeg(b1.x, b1.y, a0.x, a0.y, a1.x, a1.y)
      );
      if (d < best) best = d;
    }
  }
  return best;
}

function pointInLoop(pt: { x: number; y: number }, loop: PathD): boolean {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const a = loop[i]!;
    const b = loop[j]!;
    if (a.y > pt.y !== b.y > pt.y && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function placedSolidPaths(item: PolyNestItem, p: NestResult['placements'][number]): { solid: PathsD; outers: PathsD; holes: PathsD } {
  const part = { x: p.x, y: p.y, rotated: p.rotated, angleDeg: p.angleDeg, size: [item.w, item.h, 0] as Vec3 };
  const outers = item.outlines.map(loop => ensureCCWPath(toPts(partPolygonToBoard(part, loop))));
  const holes = (item.holes ?? []).map(loop => ensureCCWPath(toPts(partPolygonToBoard(part, loop))));
  const solid = [...outers, ...holes.map(ensureCWPath)];
  return { solid, outers, holes };
}

/** Independent geometry & margin oracle for true-shape nesting results. */
function checkPolyNest(items: PolyNestItem[], opts: PolyNestOptions, res: NestResult) {
  expect([...res.placements.map(p => p.id), ...res.unplaced].sort()).toEqual(items.map(i => i.id).sort());
  const byId = new Map(items.map(i => [i.id, i]));
  const placed = res.placements.map(p => ({ p, item: byId.get(p.id)!, ...placedSolidPaths(byId.get(p.id)!, p) }));
  const keepOuts: PathsD = (opts.keepOuts ?? []).map(k => [
    { x: k.x, y: k.y },
    { x: k.x + k.w, y: k.y },
    { x: k.x + k.w, y: k.y + k.h },
    { x: k.x, y: k.y + k.h },
  ]);
  const inHoleGap = Math.max(opts.gap, opts.inHoleGap ?? opts.gap);

  for (const { p, outers, solid } of placed) {
    for (const pt of outers.flat()) {
      expect(pt.x, `${p.id} minX`).toBeGreaterThanOrEqual(opts.margin - 0.05);
      expect(pt.y, `${p.id} minY`).toBeGreaterThanOrEqual(opts.margin - 0.05);
      expect(pt.x, `${p.id} maxX`).toBeLessThanOrEqual(res.board.w - opts.margin + 0.05);
      expect(pt.y, `${p.id} maxY`).toBeLessThanOrEqual(res.board.h - opts.margin + 0.05);
    }
    for (const ko of keepOuts) {
      const ov = intersectD(solid, [ko], FillRule.NonZero, PRECISION);
      expect(
        ov.reduce((s, l) => s + Math.abs(areaD(l)), 0),
        `${p.id} overlaps keepOut`
      ).toBeLessThan(0.05);
      for (const sLoop of solid) {
        expect(minLoopDistance(sLoop, ko), `${p.id} keepOut gap`).toBeGreaterThanOrEqual(opts.gap - 0.1);
      }
    }
  }

  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i]!;
      const b = placed[j]!;
      // Solid regions must never overlap.
      const ov = intersectD(a.solid, b.solid, FillRule.NonZero, PRECISION);
      expect(
        ov.reduce((s, l) => s + Math.abs(areaD(l)), 0),
        `${a.p.id} vs ${b.p.id} solid overlap`
      ).toBeLessThan(0.05);

      if (b.p.inHoleOf === a.p.id || a.p.inHoleOf === b.p.id) {
        const [parent, child] = b.p.inHoleOf === a.p.id ? [a, b] : [b, a];
        // Child outer must lie inside one of parent's holes with at least inHoleGap clearance.
        const enclosingHole = parent.holes.find(h => child.outers.flat().every(pt => pointInLoop(pt, h)));
        expect(enclosingHole, `${child.p.id} inside ${parent.p.id} hole`).toBeDefined();
        for (const cLoop of child.outers) {
          expect(minLoopDistance(cLoop, enclosingHole!), `${child.p.id} hole wall clearance`).toBeGreaterThanOrEqual(inHoleGap - 0.1);
        }
      } else {
        for (const la of a.outers) {
          for (const lb of b.outers) {
            expect(minLoopDistance(la, lb), `${a.p.id} vs ${b.p.id} clearance`).toBeGreaterThanOrEqual(opts.gap - 0.1);
          }
        }
      }
    }
  }
}

describe('true-shape polygon nesting & yield', () => {
  it('packs interlocking L-shapes, triangles, chevrons, curved rails, and horseshoe+disc tighter than bounding boxes', () => {
    const cases: { name: string; items: PolyNestItem[]; opts: PolyNestOptions }[] = [
      {
        name: 'L-shapes',
        items: Array.from({ length: 6 }, (_, i) => makePolyItem(`L${i}`, lShape(120, 120, 30))),
        opts: { gap: 6, margin: 10, rotation: 'grain' },
      },
      {
        name: 'triangles/gussets',
        items: Array.from({ length: 12 }, (_, i) => makePolyItem(`G${i}`, triangleGusset(120, 90))),
        opts: { gap: 6, margin: 10, rotation: 'grain' },
      },
      {
        name: 'chevrons',
        items: Array.from({ length: 8 }, (_, i) => makePolyItem(`C${i}`, chevronPoly(140, 80, 26))),
        opts: { gap: 5, margin: 10, rotation: 'grain' },
      },
      {
        name: 'curved rails',
        items: Array.from({ length: 6 }, (_, i) => makePolyItem(`R${i}`, curvedRailPoly(160, 65, 22))),
        opts: { gap: 5, margin: 10, rotation: 'grain' },
      },
      {
        name: 'horseshoe + disc',
        items: [makePolyItem('H1', horseshoePoly(160, 150, 26)), makePolyItem('D1', discPoly(75)), makePolyItem('D2', discPoly(55))],
        opts: { gap: 6, margin: 10, rotation: 'grain' },
      },
    ];

    for (const c of cases) {
      const polyRes = nestPolygons(c.items, c.opts);
      const bboxRes = nestRects(
        c.items.map(it => ({ id: it.id, w: it.w, h: it.h, canRotate: false })),
        c.opts
      );
      expect(polyRes.unplaced, c.name).toEqual([]);
      checkPolyNest(c.items, c.opts, polyRes);
      const polyAreaBoard = polyRes.board.w * polyRes.board.h;
      const bboxAreaBoard = bboxRes.board.w * bboxRes.board.h;
      expect(polyAreaBoard, `${c.name} (${polyAreaBoard} vs bbox ${bboxAreaBoard})`).toBeLessThan(bboxAreaBoard);
    }
  });

  it('respects keep-outs and fits more concave parts on a fixed board than rect nesting', () => {
    const items = Array.from({ length: 8 }, (_, i) => makePolyItem(`G${i}`, triangleGusset(120, 90)));
    const keepOuts: Rect[] = [
      { x: 0, y: 0, w: 40, h: 40 },
      { x: 320, y: 200, w: 40, h: 40 },
    ];
    const opts: PolyNestOptions = { gap: 6, margin: 10, board: { w: 360, h: 240 }, keepOuts, rotation: 'grain' };
    const polyRes = nestPolygons(items, opts);
    const rectRes = nestRects(
      items.map(i => ({ id: i.id, w: i.w, h: i.h })),
      opts
    );
    checkPolyNest(items, opts, polyRes);
    expect(polyRes.placements.length).toBeGreaterThan(rectRes.placements.length);
  });

  it('delegates pure axis rectangles to nestRects identically', () => {
    const rects: PolyNestItem[] = [
      makePolyItem('a', rectPoly(0, 0, 200, 100), { canRotate: true }),
      makePolyItem('b', rectPoly(0, 0, 150, 80), { canRotate: false }),
      makePolyItem('c', rectPoly(0, 0, 120, 60), { canRotate: true }),
    ];
    const opts: PolyNestOptions = { gap: 7, margin: 15 };
    const poly = nestPolygons(rects, { ...opts, allowInHole: false });
    const pure = nestRects(
      rects.map(r => ({ id: r.id, w: r.w, h: r.h, canRotate: r.canRotate })),
      opts
    );
    expect(poly).toEqual(pure);
    for (const p of poly.placements) {
      expect(p.angleDeg).toBeUndefined();
      expect(p.inHoleOf).toBeUndefined();
    }
  });

  it('strictly honors rotation: "none" and explicit anglesDeg across nestPolygons, fitCompact, nestOnSize, and fitOnMachine', () => {
    const baseShapes: BoardShapeInput[] = [makePolyItem('L1', lShape(120, 80, 25)), makePolyItem('T1', triangleGusset(100, 70))];
    // rotation: 'none' -> strictly 0°
    const nonePoly = nestPolygons(
      baseShapes.map(s => ({ ...s, outlines: s.outlines! })),
      { gap: 6, margin: 10, rotation: 'none' }
    );
    expect(nonePoly.placements.every(p => normalizeAngleDeg(p.angleDeg, p.rotated) === 0 && !p.rotated)).toBe(true);

    // Explicit anglesDeg on all entrypoints
    for (const requested of [[180], [90], [270], [0, 45]] as const) {
      const shaped: BoardShapeInput[] = baseShapes.map(s => ({ ...s, anglesDeg: requested }));
      const polyItems: PolyNestItem[] = shaped.map(s => ({ ...s, outlines: s.outlines! }));
      const rNest = nestPolygons(polyItems, { gap: 6, margin: 10 });
      const rFit = fitCompact(shaped, 6, 10, []);
      const rSize = nestOnSize(shaped, { w: 500, h: 500 }, 6, 10, []);
      const rMach = fitOnMachine(shaped, 6, 10, [], { w: 600, h: 400 });

      for (const [label, res] of [
        ['nestPolygons', rNest],
        ['fitCompact', rFit],
        ['nestOnSize', rSize],
      ] as const) {
        expect(res.unplaced, `${label} ${requested}`).toEqual([]);
        checkPolyNest(polyItems, { gap: 6, margin: 10, board: res.board }, res);
        for (const p of res.placements) {
          expect(requested, `${label} ${p.id}`).toContain(normalizeAngleDeg(p.angleDeg, p.rotated));
        }
      }
      expect(rMach.unplaced, `fitOnMachine ${requested}`).toEqual([]);
      checkPolyNest(polyItems, { gap: 6, margin: 10, board: rMach.board }, rMach);
    }

    // Even pure rectangles with explicit anglesDeg=[180] or [0, 45] must honor requested angles (not strip via fast path).
    const rectForced = nestPolygons(
      [makePolyItem('r1', rectPoly(0, 0, 100, 60), { anglesDeg: [180] }), makePolyItem('r2', rectPoly(0, 0, 80, 50), { anglesDeg: [270] })],
      { gap: 5, margin: 10 }
    );
    expect(normalizeAngleDeg(rectForced.placements.find(p => p.id === 'r1')!.angleDeg, false)).toBe(180);
    expect(normalizeAngleDeg(rectForced.placements.find(p => p.id === 'r2')!.angleDeg, true)).toBe(270);
  });

  it('is strictly deterministic across repeated calls', () => {
    const items = [
      makePolyItem('H', horseshoePoly(160, 150, 26)),
      ...Array.from({ length: 5 }, (_, i) => makePolyItem(`G${i}`, triangleGusset(90, 65))),
      makePolyItem('D', discPoly(60)),
    ];
    const opts: PolyNestOptions = { gap: 6, margin: 10, rotation: 'free', allowInHole: true };
    expect(nestPolygons(items, opts)).toEqual(nestPolygons(items, opts));
    expect(nestPolygons(items, { ...opts, board: { w: 400, h: 300 } })).toEqual(
      nestPolygons(items, { ...opts, board: { w: 400, h: 300 } })
    );
    expect(fitCompact(items, 6, 10, [], { rotation: 'cardinal' })).toEqual(fitCompact(items, 6, 10, [], { rotation: 'cardinal' }));
  });

  it('improves fixed-board concave packing and auto-fit bbox interlocking yield across multi-L and mixed stepped sets', () => {
    const optsCardinal: PolyNestOptions = { gap: 4, margin: 5, rotation: 'cardinal' };
    const ls6 = Array.from({ length: 6 }, (_, i) => makePolyItem(`L${i}`, lShape(120, 100, 35)));

    // Fixed board 280x230: baseline placed 4/6 (yield 0.4022); left-aligned interlocking fallback places 5/6 (yield 0.5027).
    const r280 = nestPolygons(ls6, { ...optsCardinal, board: { w: 280, h: 230 } });
    checkPolyNest(ls6, { ...optsCardinal, board: { w: 280, h: 230 } }, r280);
    expect(r280.placements.length).toBeGreaterThan(4);
    expect(r280.yield).toBeGreaterThan(0.5);

    // Fixed board 260x220: geometry prevents 6/6 at cardinal angles, but valid placements stay clear and within margins.
    const r260 = nestPolygons(ls6, { ...optsCardinal, board: { w: 260, h: 220 } });
    checkPolyNest(ls6, { ...optsCardinal, board: { w: 260, h: 220 } }, r260);
    expect(r260.placements.length).toBeGreaterThanOrEqual(4);

    // Auto-fit multi-L batch (6x 120x100 arm 35): baseline 54,857 mm^2 (yield 0.7082) -> 53,923 mm^2 (yield 0.7205).
    const rAuto6 = nestPolygons(ls6, optsCardinal);
    checkPolyNest(ls6, optsCardinal, rAuto6);
    expect(rAuto6.unplaced).toEqual([]);
    expect(rAuto6.board.w * rAuto6.board.h).toBeLessThan(54500);
    expect(rAuto6.yield).toBeGreaterThan(0.715);

    // Auto-fit mixed concave/stepped set: baseline 51,953 mm^2 (yield 0.5930) -> 51,319 mm^2 (yield 0.6003).
    const mixedSet: PolyNestItem[] = [
      makePolyItem('M0', lShape(140, 110, 35)),
      makePolyItem('M1', lShape(140, 110, 35)),
      makePolyItem('M2', lShape(100, 80, 28)),
      makePolyItem('M3', lShape(100, 80, 28)),
      makePolyItem('M4', chevronPoly(120, 75, 24)),
      makePolyItem('M5', rectPoly(0, 0, 70, 50)),
    ];
    const rMixed = nestPolygons(mixedSet, optsCardinal);
    checkPolyNest(mixedSet, optsCardinal, rMixed);
    expect(rMixed.unplaced).toEqual([]);
    expect(rMixed.board.w * rMixed.board.h).toBeLessThan(51900);
    expect(rMixed.yield).toBeGreaterThan(0.595);
    expect(nestPolygons(mixedSet, optsCardinal)).toEqual(rMixed);
  });

  it('extracts dominant non-45° straight-edge angles under rotation: "free" (including grain: false) and preserves grain: true / cardinal invariants', () => {
    const splitCollinearEdge = (a: [number, number], b: [number, number], parts: number): [number, number][] =>
      Array.from({ length: parts }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / parts, a[1] + ((b[1] - a[1]) * i) / parts]);

    // 1) Open-notch 30° panel + 30°-mitered brace (with < 2 mm collinear chord subdivisions, allowInHole: false):
    //    under rotation: 'free' (default and grain: false), dominant-edge extraction aligns the brace to 30° and
    //    tucks it into the panel's 30° notch so both fit on a 300 x 170 board (with p.x >= margin, p.y >= margin),
    //    whereas 45°-only steps leave the brace unplaced and require a larger auto-fit board.
    const rad30 = (30 * Math.PI) / 180;
    const notchPanel: [number, number][] = [
      [0, 0],
      [280, 0],
      [280, 150],
      [254, 150],
      ...splitCollinearEdge([254, 150], [61.4, 38.8], 120),
      [61.4, 38.8],
      [30.4, 92.5],
      [130, 150],
      [0, 150],
    ];
    // 95 x 34 mm brace with 60° (30° off vertical) mitered ends (two 60° edges of ~78.5 mm total > 10% of ~229 mm perimeter).
    const miterDx = 34 * Math.tan(rad30);
    const miterBrace: [number, number][] = [
      [0, 0],
      [95, 0],
      ...splitCollinearEdge([95, 0], [95 - miterDx, 34], 30),
      [95 - miterDx, 34],
      [miterDx, 34],
    ];

    const freeItems: PolyNestItem[] = [makePolyItem('panel', notchPanel), makePolyItem('brace', miterBrace)];
    const grainFalseItems: PolyNestItem[] = [
      makePolyItem('panel', notchPanel, { grain: false }),
      makePolyItem('brace', miterBrace, { grain: false }),
    ];
    const angles45Only = [0, 45, 90, 135, 180, 225, 270, 315];
    const items45Only = freeItems.map(it => ({ ...it, anglesDeg: angles45Only }));

    const assertWithinRotBoxMargins = (items: PolyNestItem[], res: NestResult, margin: number) => {
      const byId = new Map(items.map(i => [i.id, i]));
      for (const p of res.placements) {
        if (p.inHoleOf) continue;
        const it = byId.get(p.id)!;
        const rb = rotatedBox(it.w, it.h, normalizeAngleDeg(p.angleDeg, p.rotated));
        expect(p.x, `${p.id} p.x >= margin`).toBeGreaterThanOrEqual(margin - 1e-6);
        expect(p.y, `${p.id} p.y >= margin`).toBeGreaterThanOrEqual(margin - 1e-6);
        expect(p.x + rb.w, `${p.id} p.x + rb.w <= board.w - margin`).toBeLessThanOrEqual(res.board.w - margin + 1e-6);
        expect(p.y + rb.h, `${p.id} p.y + rb.h <= board.h - margin`).toBeLessThanOrEqual(res.board.h - margin + 1e-6);
      }
    };

    const fixedBoard = { w: 300, h: 170 };
    const optsFixedFree: PolyNestOptions = { gap: 5, margin: 10, board: fixedBoard, rotation: 'free', allowInHole: false };
    const fixedFree = nestPolygons(freeItems, optsFixedFree);
    const fixedGrainFalse = nestPolygons(grainFalseItems, optsFixedFree);
    const fixed45 = nestPolygons(items45Only, optsFixedFree);

    checkPolyNest(freeItems, optsFixedFree, fixedFree);
    checkPolyNest(grainFalseItems, optsFixedFree, fixedGrainFalse);
    assertWithinRotBoxMargins(freeItems, fixedFree, optsFixedFree.margin);
    assertWithinRotBoxMargins(grainFalseItems, fixedGrainFalse, optsFixedFree.margin);
    expect(fixedFree.unplaced).toEqual([]);
    expect(fixedGrainFalse.unplaced).toEqual([]);
    expect(fixed45.placements.length).toBeLessThan(fixedFree.placements.length);

    const optsAutoFree: PolyNestOptions = { gap: 5, margin: 10, rotation: 'free', allowInHole: false };
    const autoFree = nestPolygons(freeItems, optsAutoFree);
    const autoGrainFalse = nestPolygons(grainFalseItems, optsAutoFree);
    const auto45 = nestPolygons(items45Only, optsAutoFree);
    checkPolyNest(freeItems, optsAutoFree, autoFree);
    checkPolyNest(grainFalseItems, optsAutoFree, autoGrainFalse);
    assertWithinRotBoxMargins(freeItems, autoFree, optsAutoFree.margin);
    assertWithinRotBoxMargins(grainFalseItems, autoGrainFalse, optsAutoFree.margin);
    expect(autoFree.board.w * autoFree.board.h).toBeLessThan(auto45.board.w * auto45.board.h);
    expect(autoGrainFalse.board.w * autoGrainFalse.board.h).toBeLessThan(auto45.board.w * auto45.board.h);

    // 2) grain: true and rotation: 'cardinal' remain strictly locked even when non-45° dominant edges exist.
    const grainedRes = nestPolygons(
      freeItems.map(it => ({ ...it, grain: true })),
      optsAutoFree
    );
    for (const p of grainedRes.placements) {
      expect([0, 180]).toContain(normalizeAngleDeg(p.angleDeg, p.rotated));
    }
    const cardinalRes = nestPolygons(freeItems, { gap: 5, margin: 10, rotation: 'cardinal', allowInHole: false });
    for (const p of cardinalRes.placements) {
      expect([0, 90, 180, 270]).toContain(normalizeAngleDeg(p.angleDeg, p.rotated));
    }
  });
});

describe('grain policy & Side-B multi-angle parity', () => {
  it('restricts grained parts to {0, 180} under grain policy while allowing cardinal for grain: false', () => {
    const grained = makePolyItem('grainPart', lShape(140, 90, 28), { grain: true });
    const grainFree = makePolyItem('mdfPart', lShape(140, 90, 28), { grain: false });
    const defaultGrain = makePolyItem('defaultPart', triangleGusset(120, 80));
    const res = nestPolygons([grained, grainFree, defaultGrain], {
      gap: 6,
      margin: 10,
      board: { w: 230, h: 420 },
      rotation: 'grain',
    });
    expect(res.unplaced).toEqual([]);
    for (const id of ['grainPart', 'defaultPart']) {
      const p = res.placements.find(x => x.id === id)!;
      expect([0, 180]).toContain(normalizeAngleDeg(p.angleDeg, p.rotated));
    }
    const freeP = res.placements.find(x => x.id === 'mdfPart')!;
    expect([0, 90, 180, 270]).toContain(normalizeAngleDeg(freeP.angleDeg, freeP.rotated));
  });

  it('normalizes angles and omits angleDeg for 0 and 90 while preserving rotated/inHoleOf', () => {
    expect(normalizeAngleDeg(undefined, false)).toBe(0);
    expect(normalizeAngleDeg(undefined, true)).toBe(90);
    expect(normalizeAngleDeg(360)).toBe(0);
    expect(normalizeAngleDeg(-90)).toBe(270);
    expect(normalizeAngleDeg(45 + 1e-8)).toBe(45);
    expect(partRotated({ rotated: false, angleDeg: 270 })).toBe(true);
    expect(partRotated({ rotated: true, angleDeg: 180 })).toBe(false);

    expect(toPlacementFields(0)).toEqual({ rotated: false });
    expect('angleDeg' in toPlacementFields(0)).toBe(false);
    expect(toPlacementFields(90)).toEqual({ rotated: true });
    expect('angleDeg' in toPlacementFields(90)).toBe(false);
    expect(toPlacementFields(180)).toEqual({ rotated: false, angleDeg: 180 });
    expect(toPlacementFields(270, 'frame1')).toEqual({ rotated: true, angleDeg: 270, inHoleOf: 'frame1' });
    expect(placedSize({ id: 'p', w: 100, h: 50 }, false, 180)).toEqual({ w: 100, h: 50 });
    expect(placedSize({ id: 'p', w: 100, h: 50 }, true, 270)).toEqual({ w: 50, h: 100 });
  });

  it.each(ANGLES_8)('round-trips partToBoard <-> boardToPart and maps Side-B flip + bottomLayer within 1e-6 mm at %d°', angle => {
    const size: Vec3 = [120, 70, 18];
    const partBase = { x: 42.5, y: 31.25, size, ...toPlacementFields(angle, 'parent-frame') };
    const probes: Vec3[] = [
      [0, 0, 12],
      [120, 0, 6],
      [120, 70, 0],
      [0, 70, 18],
      [28.3, 47.9, 9.5],
    ];
    const box = rotatedBox(size[0], size[1], angle);
    for (const q of probes) {
      const b = partToBoard(partBase, q);
      expect(b[0]).toBeGreaterThanOrEqual(partBase.x - 1e-6);
      expect(b[0]).toBeLessThanOrEqual(partBase.x + box.w + 1e-6);
      expect(b[1]).toBeGreaterThanOrEqual(partBase.y - 1e-6);
      expect(b[1]).toBeLessThanOrEqual(partBase.y + box.h + 1e-6);
      const back3 = boardToPart(partBase, b);
      expect(back3[0]).toBeCloseTo(q[0], 6);
      expect(back3[1]).toBeCloseTo(q[1], 6);
      expect(back3[2]).toBeCloseTo(q[2], 6);
      const back2 = boardToPart(partBase, { x: b[0], y: b[1] });
      expect(back2.x).toBeCloseTo(q[0], 6);
      expect(back2.y).toBeCloseTo(q[1], 6);
    }

    // Side-B transform invariant & bottomLayer alignment
    const H = 320;
    const t = sideBTransform(angle);
    const flipLocal = (q: Vec3): Vec3 => (t.axis === 'y' ? [size[0] - q[0], q[1], q[2]] : [q[0], size[1] - q[1], q[2]]);
    const qSideA: Vec3 = [24, 15, 0];
    const [bx, by, bz] = partToBoard(partBase, qSideA);

    // Small pocket centered at flipLocal(qSideA) in underside coordinates.
    const [fx, fy] = flipLocal(qSideA);
    const undersidePocket = rectPoly(fx - 4, fy - 4, fx + 4, fy + 4);
    const topFeatures = toPartFeatures(rectPoly(0, 0, size[0], size[1]), [], [], size[2]);
    const undersideFeatures = toPartFeatures(rectPoly(0, 0, size[0], size[1]), [], [{ poly: undersidePocket, floorZ: 14 }], size[2]);

    const sideASpec: BoardSpec = {
      id: 'b1',
      name: 'B1',
      w: 320,
      h: H,
      thickness: size[2],
      holdDown: 'tabs',
      parts: [{ id: 'p1', name: 'P1', features: topFeatures, underside: undersideFeatures, ...partBase }],
    };

    const specB = sideBSpec(sideASpec, () => undersideFeatures);
    const turned = specB.parts[0]!;
    expect(turned.inHoleOf).toBe('parent-frame');
    expect(normalizeAngleDeg(turned.angleDeg, turned.rotated)).toBe(t.angleDeg);
    const flippedOnB = partToBoard(turned, flipLocal(qSideA));
    expect(flippedOnB[0]).toBeCloseTo(bx, 6);
    expect(flippedOnB[1]).toBeCloseTo(H - by, 6);
    expect(flippedOnB[2]).toBeCloseTo(bz, 6);

    // bottomLayer (used by holdOptionsOf) must map the underside pocket directly onto [bx, by] on side A.
    const { layer } = holdOptionsOf(sideASpec, {});
    expect(layer).toBeDefined();
    expect(layer!({ x: bx, y: by }).from).toBeCloseTo(18 - 14, 6);
    // Away from the pocket (opposite corner of the part) remains uncut.
    const [otherX, otherY] = partToBoard(partBase, [105, 58, 0]);
    expect(layer!({ x: otherX, y: otherY }).from).toBe(0);

    // planBoard with flip: 'camera' cuts side B pocket centered at [bx, H - by].
    const source: BoardPartSource = {
      part: () => ({ size, features: topFeatures }),
      underside: (_id, rot) => {
        expect(rot).toBe(t.axis === 'y');
        return undersideFeatures;
      },
    };
    const planned = planBoard(
      {
        id: 'b1',
        name: 'B1',
        w: 320,
        h: H,
        thickness: size[2],
        stockTop: size[2],
        holdDown: 'tabs',
        tabs: { width: 5, height: 2, minCount: 3 },
        flip: { registration: 'camera' },
        parts: [{ id: 'p1', partId: 'P1', name: 'P1', ...partBase }],
      },
      { tools: [{ number: 1, diameter: 3.175 }] },
      source
    );
    expect(planned.sideB).toBeDefined();
    const bPts = planned.sideB!.path.flat();
    const avgX = bPts.reduce((s, p) => s + p[0], 0) / bPts.length;
    const avgY = bPts.reduce((s, p) => s + p[1], 0) / bPts.length;
    expect(avgX).toBeCloseTo(bx, 0);
    expect(avgY).toBeCloseTo(H - by, 0);
  });
});

describe('in-hole nesting & safety pipeline', () => {
  const frameHole = rectPoly(30, 30, 210, 210); // 180 x 180 hole
  const frameOuter = rectPoly(0, 0, 240, 240);

  it('places smaller parts inside frame holes when allowInHole: true with inHoleGap, and forbids it when false', () => {
    const items: PolyNestItem[] = [
      makePolyItem('frame', frameOuter, { holes: [frameHole] }),
      makePolyItem('childA', rectPoly(0, 0, 70, 50)),
      makePolyItem('childB', triangleGusset(80, 60)),
    ];
    const enabled = nestPolygons(items, { gap: 6, inHoleGap: 12, margin: 10, allowInHole: true });
    expect(enabled.unplaced).toEqual([]);
    expect(enabled.placements.find(p => p.id === 'childA')!.inHoleOf).toBe('frame');
    expect(enabled.placements.find(p => p.id === 'childB')!.inHoleOf).toBe('frame');
    expect(enabled.board.w).toBeCloseTo(260, 1);
    expect(enabled.board.h).toBeCloseTo(260, 1);
    checkPolyNest(items, { gap: 6, inHoleGap: 12, margin: 10, allowInHole: true }, enabled);

    const disabled = nestPolygons(items, { gap: 6, margin: 10, allowInHole: false });
    expect(disabled.unplaced).toEqual([]);
    expect(disabled.placements.every(p => p.inHoleOf === undefined)).toBe(true);
    expect(disabled.board.w * disabled.board.h).toBeGreaterThan(enabled.board.w * enabled.board.h);
    checkPolyNest(items, { gap: 6, margin: 10, allowInHole: false }, disabled);
  });

  it('orders nested child inner + outline operations before the enclosing parent through-hole in camBoard', () => {
    const parentFeatures = toPartFeatures(frameOuter, [frameHole], [{ poly: rectPoly(5, 5, 25, 235), floorZ: 8 }]);
    const childFeatures = toPartFeatures(
      rectPoly(0, 0, 80, 60),
      [rectPoly(25, 20, 45, 40)],
      [{ poly: rectPoly(10, 10, 30, 30), floorZ: 8 }]
    );
    const board: BoardSpec = {
      id: 'b',
      name: 'B',
      w: 280,
      h: 280,
      thickness: 12,
      holdDown: 'fixture-tape',
      taped: true,
      parts: [
        { id: 'frame', name: 'Frame', features: parentFeatures, size: [240, 240, 12], x: 20, y: 20, rotated: false },
        { id: 'child', name: 'Child', features: childFeatures, size: [80, 60, 12], x: 70, y: 70, rotated: false, inHoleOf: 'frame' },
      ],
    };
    const cam = camBoard(board, { tools: [{ number: 1, diameter: 6 }] });
    const parentHoleIdx = cam.operations.findIndex(op => op.owner?.id === 'frame' && op.feature === 'hole');
    const childIdxs = cam.operations.flatMap((op, idx) => (op.owner?.id === 'child' ? [idx] : []));
    expect(parentHoleIdx).toBeGreaterThan(-1);
    expect(childIdxs.length).toBeGreaterThanOrEqual(2);
    for (const idx of childIdxs) expect(idx).toBeLessThan(parentHoleIdx);
  });

  it('skips occupied holes in holeMiddles and excludes them from withOpenHoles pocket expansion', () => {
    const bigHole1 = rectPoly(30, 30, 170, 170); // occupied by child
    const bigHole2 = rectPoly(200, 30, 300, 170); // empty loose slug
    const frameOut = rectPoly(0, 0, 330, 200);
    // Pocket spans [20..310] x [20..180] minus both holes (open to holes only if unoccupied).
    const pocketStrict = differenceD(
      [toPts(rectPoly(20, 20, 310, 180))],
      [toPts(bigHole1), toPts(bigHole2)],
      FillRule.NonZero,
      PRECISION
    ).map(loop => loop.map(p => [p.x, p.y] as [number, number]));
    const frameFeatures: PartFeatures = {
      thickness: 12,
      footprint: [toPts(frameOut), ...[bigHole1, bigHole2].map(h => ensureCWPath(toPts(h)))],
      outlines: [ensureCCWPath(toPts(frameOut))],
      throughHoles: [ensureCCWPath(toPts(bigHole1)), ensureCCWPath(toPts(bigHole2))],
      levels: [],
      pockets: [
        {
          floorZ: 8,
          region: pocketStrict.map(toPts),
          strictRegion: pocketStrict.map(toPts),
          above: [ensureCCWPath(toPts(frameOut))],
          area: 1000,
        },
      ],
      bottomFaces: [],
      slopedArea: 0,
    };
    const childFeatures = toPartFeatures(rectPoly(0, 0, 70, 70));
    const board: BoardSpec = {
      id: 'hm',
      name: 'HM',
      w: 360,
      h: 240,
      thickness: 12,
      holdDown: 'fixture-tape',
      taped: true,
      clearHoles: true,
      parts: [
        { id: 'frame', name: 'Frame', features: frameFeatures, size: [330, 200, 12], x: 15, y: 20, rotated: false },
        { id: 'child', name: 'Child', features: childFeatures, size: [70, 70, 12], x: 75, y: 80, rotated: false, inHoleOf: 'frame' },
      ],
    };
    const cam = camBoard(board, { tools: [{ number: 1, diameter: 6 }] });
    // Hole 0 is occupied -> skipped by planHoleMiddle; Hole 1 is empty -> reported loose!
    expect(cam.holeMiddles?.map(m => m.hole)).toEqual([1]);
    expect(cam.holeMiddles?.[0]?.state).toBe('loose');
    expect(cam.operations.some(op => op.name === 'Frame: Hole 1 middle')).toBe(false);
    expect(cam.warnings.some(w => w.includes('through hole 1:'))).toBe(false);
    expect(cam.warnings.some(w => w.includes('through hole 2:'))).toBe(true);

    // Frame pocket must NOT sweep over occupied hole 0 (child region [75..145] x [80..150]), while hole 1 is opened.
    const framePocket = cam.operations.find(op => op.owner?.id === 'frame' && op.feature === 'pocket')!;
    const framePocketPts = framePocket.passes.flatMap(p => p.pts);
    expect(framePocketPts.some(pt => pt[0] > 70 && pt[0] < 150 && pt[1] > 75 && pt[1] < 155)).toBe(false);
    expect(framePocketPts.some(pt => pt[0] > 235 && pt[0] < 295 && pt[1] > 75 && pt[1] < 155)).toBe(true);
  });

  it('allows valid in-hole pockets without false parent clashes while catching sibling obstacles', () => {
    const id = (q: Vec3): Vec3 => q;
    const parentOuter = toPts(rectPoly(0, 0, 240, 240));
    const parentHole = toPts(rectPoly(30, 30, 210, 210));
    const siblingOuter = toPts(rectPoly(130, 60, 190, 140));
    const childPocketOp: Operation = {
      name: 'Child Pocket',
      kind: 'pocket',
      feature: 'pocket',
      tool: { number: 1, diameter: 6 },
      passes: [
        {
          pts: [
            [50, 70, 6],
            [100, 70, 6],
            [100, 110, 6],
            [50, 110, 6],
          ],
          feeds: [600, 600, 600, 600],
          link: 'retract',
        },
      ],
    };
    const siblingHitOp: Operation = {
      ...childPocketOp,
      passes: [
        {
          pts: [
            [100, 70, 6],
            [150, 70, 6],
          ],
          feeds: [600, 600],
          link: 'retract',
        },
      ],
    };
    // Valid pocket inside enclosing parent hole -> no clash
    expect(pocketOperationClashes(childPocketOp, [parentOuter, siblingOuter], id, 0.05, [parentHole], [[parentHole], []])).toBe(false);
    // Pocket encroaching onto sibling inside same hole -> caught as solid obstacle!
    expect(pocketOperationClashes(siblingHitOp, [parentOuter, siblingOuter], id, 0.05, [parentHole], [[parentHole], []])).toBe(true);

    // End-to-end camBoard with open pocket on child inside frame hole
    const parentF = toPartFeatures(frameOuter, [frameHole]);
    const child1F = toPartFeatures(rectPoly(0, 0, 70, 70), [], [{ poly: rectPoly(0, 20, 40, 50), floorZ: 8 }]);
    const child2F = toPartFeatures(rectPoly(0, 0, 50, 70));
    const cam = camBoard(
      {
        id: 'inhole-pockets',
        name: 'IH',
        w: 280,
        h: 280,
        thickness: 12,
        holdDown: 'fixture-tape',
        taped: true,
        parts: [
          { id: 'frame', name: 'Frame', features: parentF, size: [240, 240, 12], x: 20, y: 20, rotated: false },
          { id: 'c1', name: 'C1', features: child1F, size: [70, 70, 12], x: 60, y: 60, rotated: false, inHoleOf: 'frame' },
          { id: 'c2', name: 'C2', features: child2F, size: [50, 70, 12], x: 145, y: 60, rotated: false, inHoleOf: 'frame' },
        ],
      },
      { tools: [{ number: 1, diameter: 6 }] }
    );
    expect(cam.operations.some(op => op.owner?.id === 'c1' && op.feature === 'pocket')).toBe(true);
  });

  it('flags untaped in-hole placement & single-screw occupied hole slugs in holdState / holdTimeline / planBoard', () => {
    const parentF = toPartFeatures(frameOuter, [frameHole]);
    const childF = toPartFeatures(rectPoly(0, 0, 70, 70));
    const screws = [
      { kind: 'screw' as const, x: 8, y: 8, d: 10 },
      { kind: 'screw' as const, x: 272, y: 8, d: 10 },
      { kind: 'screw' as const, x: 272, y: 272, d: 10 },
      { kind: 'screw' as const, x: 8, y: 272, d: 10 },
    ];
    const untapedBoard: BoardSpec = {
      id: 'uh',
      name: 'UH',
      w: 280,
      h: 280,
      thickness: 12,
      holdDown: 'tabs',
      holdPoints: screws,
      parts: [
        { id: 'frame', name: 'Frame', features: parentF, size: [240, 240, 12], x: 20, y: 20, rotated: false },
        { id: 'child', name: 'Child', features: childF, size: [70, 70, 12], x: 105, y: 105, rotated: false, inHoleOf: 'frame' },
      ],
    };
    const settings = { tools: [{ number: 1, diameter: 6 }] };
    const camUntaped = camBoard(untapedBoard, settings);
    const tlUntaped = holdTimeline(camUntaped, untapedBoard, holdOptionsOf(untapedBoard, settings));
    expect(tlUntaped.some(e => e.kind === 'loose' && e.id === 'child')).toBe(true);
    expect(holdCheck(camUntaped, untapedBoard, holdOptionsOf(untapedBoard, settings)).find(h => h.id === 'child')?.ok).toBe(false);

    // planBoard timeline blocks untaped manual in-hole placement (planBlock condition: timeline.some(e => e.block) || hold.some(h => !h.ok))
    const source: BoardPartSource = {
      part: id => (id === 'frame' ? { size: [240, 240, 12], features: parentF } : { size: [70, 70, 12], features: childF }),
      underside: id => (id === 'frame' ? parentF : childF),
    };
    const planUntaped = planBoard(
      {
        id: 'uh',
        name: 'UH',
        w: 280,
        h: 280,
        thickness: 12,
        stockTop: 12,
        holdDown: 'tabs',
        holdPoints: screws,
        tabs: { width: 5, height: 2, minCount: 3 },
        parts: [
          { id: 'frame', partId: 'frame', name: 'Frame', x: 20, y: 20, rotated: false },
          { id: 'child', partId: 'child', name: 'Child', x: 105, y: 105, rotated: false, inHoleOf: 'frame' },
        ],
      },
      settings,
      source
    );
    expect(planUntaped.timeline?.some(e => e.block)).toBe(true);
    expect(planUntaped.hold?.some(h => !h.ok)).toBe(true);

    // Single screw on hole slug: empty hole passes, occupied hole triggers pivot hazard!
    const slugScrew = { kind: 'screw' as const, x: 75, y: 75, d: 10 };
    const singleScrewEmpty: BoardSpec = {
      id: 'sse',
      name: 'SSE',
      w: 280,
      h: 280,
      thickness: 12,
      holdDown: 'none',
      holdPoints: [...screws, slugScrew],
      parts: [{ id: 'frame', name: 'Frame', features: parentF, size: [240, 240, 12], x: 20, y: 20, rotated: false }],
    };
    const camEmpty = camBoard(singleScrewEmpty, settings);
    expect(holdTimeline(camEmpty, singleScrewEmpty, holdOptionsOf(singleScrewEmpty, settings)).filter(e => e.kind === 'pivot')).toEqual([]);

    const singleScrewOccupied: BoardSpec = {
      ...singleScrewEmpty,
      parts: [
        { id: 'frame', name: 'Frame', features: parentF, size: [240, 240, 12], x: 20, y: 20, rotated: false },
        { id: 'child', name: 'Child', features: childF, size: [70, 70, 12], x: 120, y: 120, rotated: false, inHoleOf: 'frame' },
      ],
    };
    const camOccupied = camBoard(singleScrewOccupied, settings);
    const tlOccupied = holdTimeline(camOccupied, singleScrewOccupied, holdOptionsOf(singleScrewOccupied, settings));
    expect(tlOccupied.some(e => e.kind === 'pivot')).toBe(true);
    const stateOccupied = holdState(camOccupied, singleScrewOccupied, holdOptionsOf(singleScrewOccupied, settings));
    expect(stateOccupied.stock.some(s => !s.held && s.holds === 1)).toBe(true);

    // Taped board passes cleanly
    const tapedBoard: BoardSpec = { ...untapedBoard, holdDown: 'fixture-tape', taped: true };
    const camTaped = camBoard(tapedBoard, settings);
    expect(holdTimeline(camTaped, tapedBoard, holdOptionsOf(tapedBoard, settings))).toEqual([]);
  });

  it('flags untaped skin manual in-hole placement and single-screw skin-cut occupied hole slugs', () => {
    const parentF = toPartFeatures(frameOuter, [frameHole]);
    const childF = toPartFeatures(rectPoly(0, 0, 70, 70));
    const settings = { tools: [{ number: 1, diameter: 6 }] };
    const source: BoardPartSource = {
      part: id => (id === 'frame' ? { size: [240, 240, 12], features: parentF } : { size: [70, 70, 12], features: childF }),
      underside: id => (id === 'frame' ? parentF : childF),
    };

    // 1) Untaped bottom-skin board with child manually placed inside frame's through-hole:
    // Frame's through-hole severs the entire slug + nested child from the board with no tape or screws.
    const planUntapedSkin = planBoard(
      {
        id: 'uh-skin',
        name: 'UHS',
        w: 280,
        h: 280,
        thickness: 12,
        stockTop: 12,
        holdDown: 'skin',
        clearHoles: true,
        tabs: { width: 5, height: 2, minCount: 3 },
        parts: [
          { id: 'frame', partId: 'frame', name: 'Frame', x: 20, y: 20, rotated: false },
          { id: 'child', partId: 'child', name: 'Child', x: 105, y: 105, rotated: false, inHoleOf: 'frame' },
        ],
      },
      settings,
      source
    );
    expect(planUntapedSkin.safety.length > 0 || (planUntapedSkin.timeline ?? []).some(e => e.block)).toBe(true);

    // 2) Bottom-skin board with a single screw inside an occupied hole slug:
    // holdState/holdTimeline must NOT treat a single screw as holding an occupied hole slug.
    const screws = [
      { kind: 'screw' as const, x: 8, y: 8, d: 10 },
      { kind: 'screw' as const, x: 272, y: 8, d: 10 },
      { kind: 'screw' as const, x: 272, y: 272, d: 10 },
      { kind: 'screw' as const, x: 8, y: 272, d: 10 },
      { kind: 'screw' as const, x: 75, y: 75, d: 10 },
    ];
    const skinSingleScrew: BoardSpec = {
      id: 'skin-sse',
      name: 'SSSE',
      w: 280,
      h: 280,
      thickness: 12,
      holdDown: 'skin',
      holdPoints: screws,
      parts: [
        { id: 'frame', name: 'Frame', features: parentF, size: [240, 240, 12], x: 20, y: 20, rotated: false },
        { id: 'child', name: 'Child', features: childF, size: [70, 70, 12], x: 120, y: 120, rotated: false, inHoleOf: 'frame' },
      ],
    };
    const camSkinScrew = camBoard(skinSingleScrew, settings);
    const tlSkinScrew = holdTimeline(camSkinScrew, skinSingleScrew, holdOptionsOf(skinSingleScrew, settings));
    expect(tlSkinScrew.some(e => e.kind === 'pivot' || e.kind === 'loose')).toBe(true);
  });

  it('keeps parent-child pairs exempt in settleCore/settleHolds, moves children rigidly, and excludes inHoleOf from offcut/growing', () => {
    const sb: SettleBoard = {
      w: 500,
      h: 400,
      gap: 6,
      margin: 10,
      parts: [
        { id: 'parent', w: 200, h: 200, outer: [frameOuter], holes: [frameHole] },
        { id: 'child', w: 60, h: 60, outer: [rectPoly(0, 0, 60, 60)], holes: [], inHoleOf: 'parent' },
      ],
      sizes: { clampReach: 12, clampWidth: 24, screwD: 10 },
      keep: { clamp: 8, screw: 8 },
    };
    const base: Spots = { parent: { x: 10, y: 10 }, child: { x: 80, y: 80 } };
    // Clamp on left edge at y=110 interferes with parent (x=10 < 12 + 8 = 20) -> parent must move right, carrying child rigidly!
    const settled = settle(sb, base, [{ kind: 'clamp', side: 'left', at: 110 }], false)!;
    expect(settled).not.toBeNull();
    const dx = settled.spots['parent']!.x - base['parent']!.x;
    const dy = settled.spots['parent']!.y - base['parent']!.y;
    expect(dx).toBeGreaterThan(0);
    expect(settled.spots['child']!.x - base['child']!.x).toBeCloseTo(dx, 6);
    expect(settled.spots['child']!.y - base['child']!.y).toBeCloseTo(dy, 6);

    // largestOffcut ignores inHoleOf child (same as board without child)
    const sbNoChild: SettleBoard = { ...sb, parts: [sb.parts[0]!] };
    expect(largestOffcut(sb, base, [])).toEqual(largestOffcut(sbNoChild, { parent: base['parent']! }, []));

    // suggestHoldsGrowing ignores inHoleOf child when calculating edge margin growth
    const tightBoard: SettleBoard = { ...sb, w: 204, h: 204, margin: 2 };
    const tightSpots: Spots = { parent: { x: 2, y: 2 }, child: { x: 72, y: 72 } };
    const gWith = suggestHoldsGrowing(tightBoard, tightSpots, []);
    const gWithout = suggestHoldsGrowing({ ...tightBoard, parts: [sb.parts[0]!] }, { parent: tightSpots['parent']! }, []);
    expect(gWith.grew).toBe(gWithout.grew);
    expect(gWith.w).toBe(gWithout.w);
    expect(gWith.h).toBe(gWithout.h);
  });
});

/** Fixed arithmetic, allocation and sorting work, independent of the nesting implementation. */
function referenceWork() {
  let sum = 0;
  for (let k = 0; k < 400; k++) {
    const rects = Array.from({ length: 400 }, (_, i) => ({ x: (i * 7919 + k) % 1009, w: (i * 104729) % 613 }));
    rects.sort((a, b) => a.x - b.x || a.w - b.w);
    for (const r of rects) sum += Math.min(r.x + r.w, 1000);
  }
  return sum;
}

function measureMedianRatio<T>(label: string, work: () => T): { out: T; ratio: number } {
  const timed = <R>(run: () => R) => {
    const t0 = performance.now();
    const out = run();
    return { out, ms: performance.now() - t0 };
  };
  // Interleaved warmups
  work();
  referenceWork();
  // Alternating order across 5 interleaved pairs so runner load fluctuations do not bias either side.
  const runs = Array.from({ length: 5 }, (_, i) => {
    const pair = i % 2 ? { reference: timed(referenceWork), work: timed(work) } : { work: timed(work), reference: timed(referenceWork) };
    return { ...pair, ratio: pair.work.ms / pair.reference.ms };
  });
  const sorted = [...runs].sort((a, b) => a.ratio - b.ratio);
  const ratio = sorted[2]!.ratio;
  const samples = runs.map(
    (r, i) => `${i % 2 ? 'R first' : 'W first'}: W ${r.work.ms.toFixed(1)}/R ${r.reference.ms.toFixed(1)} ms=${r.ratio.toFixed(2)}`
  );
  console.info(`${label}: median ratio ${ratio.toFixed(2)}, samples ${samples.join(', ')}`);
  return { out: runs[0]!.work.out, ratio };
}

describe('performance gates', () => {
  it('[performance] nests typical 12 concave/L parts well under 100 ms (nestPolygons) and 200 ms (fitCompact)', () => {
    const shapes: PolyNestItem[] = Array.from({ length: 12 }, (_, i) =>
      makePolyItem(`p${i}`, i % 2 === 0 ? lShape(110, 90, 26) : chevronPoly(120, 75, 24))
    );
    const boardShapes: BoardShapeInput[] = shapes;

    const { out: resPoly, ratio: ratioPoly } = measureMedianRatio('nestPolygons 12 concave/L', () =>
      nestPolygons(shapes, { gap: 6, margin: 10, rotation: 'grain' })
    );
    const { out: resFit, ratio: ratioFit } = measureMedianRatio('fitCompact 12 concave/L', () =>
      fitCompact(boardShapes, 6, 10, [], { rotation: 'grain' })
    );

    expect(resPoly.unplaced).toEqual([]);
    expect(resFit.unplaced).toEqual([]);
    expect(ratioPoly).toBeLessThan(4.0);
    expect(ratioFit).toBeLessThan(4.0);
  });

  it('[performance] nests 50 concave gusset-style parts under 500 ms', () => {
    const shapes: PolyNestItem[] = Array.from({ length: 50 }, (_, i) =>
      makePolyItem(`g${i}`, triangleGusset(90 + (i % 5) * 10, 70 + (i % 4) * 10))
    );

    const { out: res, ratio } = measureMedianRatio('nestPolygons 50 gussets', () =>
      nestPolygons(shapes, { gap: 6, margin: 10, rotation: 'grain' })
    );

    expect(res.unplaced).toEqual([]);
    checkPolyNest(shapes, { gap: 6, margin: 10, rotation: 'grain' }, res);
    // ~5.6x reference work locally (~116 ms vs ~21 ms); 12.0 gives ~2x CI contention headroom.
    expect(ratio).toBeLessThan(12.0);
  });
});

describe('spatial index, template cache, and prepare split edges', () => {
  it('handles >8 obstacles with negative dilated keepOuts at y=0, dMaxY > bin.h, and margin < halfGap deterministically', () => {
    const items = Array.from({ length: 12 }, (_, i) => makePolyItem(`G${i}`, triangleGusset(75, 55)));
    const keepOuts: Rect[] = [
      { x: 0, y: 0, w: 35, h: 35 },
      { x: 340, y: 310, w: 40, h: 40 },
    ];
    const opts: PolyNestOptions = { gap: 8, margin: 2, board: { w: 370, h: 330 }, keepOuts, rotation: 'grain' };
    const r1 = nestPolygons(items, opts);
    const r2 = nestPolygons(items, opts);
    expect(r1).toEqual(r2);
    expect(r1.unplaced).toEqual([]);
    checkPolyNest(items, opts, r1);
  });

  it('handles large bin.h (1e6) with >8 obstacles without dense bucket allocation', () => {
    const items = Array.from({ length: 12 }, (_, i) => makePolyItem(`L${i}`, lShape(90, 75, 24)));
    const opts: PolyNestOptions = { gap: 6, margin: 10, board: { w: 360, h: 1e6 }, quick: true, rotation: 'grain' };
    const res = nestPolygons(items, opts);
    expect(res.unplaced).toEqual([]);
    checkPolyNest(items, opts, res);
  });

  it('preserves 1e-6 bucket-boundary touch clearance with >8 obstacles and auto-board cell=2.0 template cache sharing', () => {
    // maxItemH = 32 -> bucketH = 16; keepOut y=0..29 dilated by halfGap=3 puts dMaxY right on bucket boundary y=32.
    const keepOuts: Rect[] = [
      { x: 0, y: 0, w: 45, h: 29 },
      { x: 60, y: 0, w: 20, h: 10 },
      { x: 90, y: 0, w: 20, h: 10 },
      { x: 120, y: 0, w: 20, h: 10 },
    ];
    const items = Array.from({ length: 10 }, (_, i) => makePolyItem(`S${i}`, lShape(42, 32, 12)));
    const fixedOpts: PolyNestOptions = { gap: 6, margin: 10, board: { w: 220, h: 200 }, keepOuts, rotation: 'grain', simplifyEps: 0 };
    const fixedRes = nestPolygons(items, fixedOpts);
    expect(fixedRes.unplaced).toEqual([]);
    checkPolyNest(items, fixedOpts, fixedRes);

    // Auto-board with small parts so multiple candidate widths share cell=2.0 template cache.
    const autoOpts: PolyNestOptions = { gap: 6, margin: 10, rotation: 'grain' };
    const a1 = nestPolygons(items, autoOpts);
    const a2 = nestPolygons(items, autoOpts);
    expect(a1).toEqual(a2);
    expect(a1.unplaced).toEqual([]);
    checkPolyNest(items, autoOpts, a1);
  });

  it('re-exports polyNetArea and prepare helpers cleanly from nestPoly / nestPolyPrepare', () => {
    const tri = triangleGusset(100, 60);
    const hole = rectPoly(10, 10, 30, 20);
    expect(polyNetAreaFromPoly([tri], [hole])).toBeCloseTo(2800, 6);
    expect(polyNetAreaFromPrepare([tri], [hole])).toBeCloseTo(2800, 6);
    const item = makePolyItem('t', tri, { holes: [hole] });
    expect(candidateAngles(item, { gap: 6, margin: 10, rotation: 'grain' })).toEqual([0, 180]);
    const prep = prepareItems([item], { gap: 6, margin: 10, rotation: 'grain' });
    expect(prep).toHaveLength(1);
    expect(prep[0]!.netArea).toBeCloseTo(2800, 6);
    expect(prep[0]!.hasHoles).toBe(true);
  });
});
