import { describe, expect, it } from 'vitest';
import { metrics, readGcode, type Move } from './analyze';
import type { PartFeatures } from './features';
import { extractFeatures } from './features';
import { readStep } from './fixtures';
import { toGcode } from './gcode';
import { camBoard, type BoardSpec } from './board';
import { difference, distPointSeg, polyArea, union, type PathD, type PathsD, type Vec3 } from './geom';
import { detectFlat, flipPart, loadStep, type FlatPart } from './import';
import { extendPassAlongLoopTo, rotateLoopBack } from './passPlanning';
import { pocketRingSpacing } from './pocketSpacing';
import { checkGcodeSafety } from './safety';
import { camPart, DEFAULT_SETTINGS, type CamSettings, type Pass } from './toolpaths';

const rect = (x0: number, y0: number, x1: number, y1: number): PathD => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

function pocketPart(outline: PathD, region: PathsD, floorZ: number, thickness = 8): PartFeatures {
  const upper = difference([outline], region);
  return {
    thickness,
    outlines: [outline],
    footprint: [outline],
    throughHoles: [],
    levels: [{ z: thickness, region: upper, area: polyArea(upper) }],
    pockets: [{ floorZ, region, strictRegion: region, above: upper, area: polyArea(region) }],
    bottomFaces: [],
    slopedArea: 0,
  };
}

function runFixture(part: FlatPart, settings: Partial<CamSettings> = {}) {
  const features = extractFeatures(part.mesh, part.thickness);
  const cam = camPart(features, settings);
  const gcode = toGcode(cam, { partName: part.name, stockSize: part.size });
  const moves = readGcode(gcode);
  const jobMetrics = metrics(moves, cam.stockTop);
  const safety = checkGcodeSafety(gcode, {
    stockTop: cam.stockTop,
    size: [part.size[0], part.size[1]],
    minZ: settings.cutThrough === false ? 0 : (settings.finalZ ?? DEFAULT_SETTINGS.finalZ),
    toolRadius: Math.max(...cam.operations.map(o => o.tool.diameter / 2)),
  });
  const pocket1 = cam.operations.find(op => op.name.startsWith('Pocket 1'))!;
  const pocket1Retracts = pocket1.passes.filter(pass => pass.link === 'retract').length;
  return { cam, gcode, jobMetrics, safety, pocket1Retracts };
}

describe('pocket retract and plunge gates on STEP fixtures', async () => {
  const load = async (name: string) => (await loadStep(readStep(name))).bodies.map(detectFlat);
  const kinder = await load('kinderregal eiche');
  const besteck = await load('besteckkasten');

  it.each(['left', 'right'])('kinderregal %s cuts Pocket 1 retracts and total plunges well below baseline', bodyName => {
    const part = kinder.find(p => p.name === bodyName)!;
    const { cam, gcode, jobMetrics, safety, pocket1Retracts } = runFixture(part);
    const pocket2 = cam.operations.find(op => op.name.startsWith('Pocket 2'))!;
    expect(pocket2).toBeDefined();
    expect(pocket1Retracts).toBeLessThanOrEqual(16);
    expect(jobMetrics.plunges).toBeLessThanOrEqual(25);
    expect(jobMetrics.timeMin).toBeLessThan(13.5);
    expect(Buffer.byteLength(gcode, 'utf8')).toBeLessThanOrEqual(49500);
    expect(safety).toEqual([]);
    expect(cam.stockSummary!.retractedLinks).toBe(0);
  });

  it('besteck vert1 flipped cuts Pocket 1 retracts to 9 and total plunges <= 12', () => {
    const vert1 = besteck.find(p => p.name === 'vert1')!;
    const { cam, jobMetrics, safety, pocket1Retracts } = runFixture(flipPart(vert1), { cutThrough: false });
    expect(pocket1Retracts).toBeLessThanOrEqual(10);
    expect(pocket1Retracts).toBe(9);
    expect(jobMetrics.plunges).toBeLessThanOrEqual(12);
    expect(jobMetrics.timeMin).toBeLessThan(2.8);
    expect(safety).toEqual([]);
    expect(cam.stockSummary!.retractedLinks).toBe(0);
  });

  it('besteck vert1 top keeps Pocket 1 retracts <= 16 and zero failed transitions', () => {
    const vert1 = besteck.find(p => p.name === 'vert1')!;
    const { cam, jobMetrics, safety, pocket1Retracts } = runFixture(vert1, { finalZ: -0.5 });
    expect(pocket1Retracts).toBeLessThanOrEqual(16);
    expect(jobMetrics.plunges).toBeLessThanOrEqual(24);
    expect(jobMetrics.timeMin).toBeLessThan(11.7);
    expect(safety).toEqual([]);
    expect(cam.stockSummary!.retractedLinks).toBe(0);
  });
});

describe('rotateLoopBack and extendPassAlongLoopTo invariants', () => {
  const square = rect(0, 0, 10, 10);

  it('rotateLoopBack handles zero, negative, degenerate, full-perimeter, and wrap-around rotations', () => {
    expect(rotateLoopBack(square, 0)).toBe(square);
    expect(rotateLoopBack(square, -3)).toBe(square);
    expect(rotateLoopBack(square, 40)).toBe(square);
    expect(rotateLoopBack(square, 80)).toBe(square);
    const tiny = [
      { x: 1, y: 2 },
      { x: 1 + 1e-11, y: 2 },
    ];
    expect(rotateLoopBack(tiny, 1)).toBe(tiny);

    // 3 backward from (0,0) on CCW 10x10 square lands at (0, 3) without duplicate endpoints.
    const r3 = rotateLoopBack(square, 3);
    expect(r3[0]!.x).toBeCloseTo(0, 9);
    expect(r3[0]!.y).toBeCloseTo(3, 9);
    expect(r3).toHaveLength(5);
    expect(Math.hypot(r3.at(-1)!.x - r3[0]!.x, r3.at(-1)!.y - r3[0]!.y)).toBeGreaterThan(1e-6);

    // Vertex-aligned rotation (10 backward = (0, 10)) omits duplicate start vertex.
    const r10 = rotateLoopBack(square, 10);
    expect(r10).toEqual([
      { x: 0, y: 10 },
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 10, y: 10 },
    ]);

    // Multi-segment backward wrap-around (15 backward -> forward 25 -> (5, 10)).
    const r15 = rotateLoopBack(square, 15);
    expect(r15[0]!.x).toBeCloseTo(5, 9);
    expect(r15[0]!.y).toBeCloseTo(10, 9);
  });

  it('rotateLoopBack rejects non-finite arguments and degenerate loops', () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(() => rotateLoopBack(square, bad)).toThrow(/finite backLen/);
    }
    expect(() => rotateLoopBack([], 1)).toThrow(/at least 2 vertices/);
    expect(() => rotateLoopBack([{ x: 0, y: 0 }], 1)).toThrow(/at least 2 vertices/);
    expect(() =>
      rotateLoopBack(
        [
          { x: NaN, y: 0 },
          { x: 1, y: 0 },
        ],
        1
      )
    ).toThrow(/finite loop vertices/);
    expect(() =>
      rotateLoopBack(
        [
          { x: 0, y: 0 },
          { x: 1, y: Infinity },
        ],
        1
      )
    ).toThrow(/finite loop vertices/);
  });

  it('extendPassAlongLoopTo handles zero-distance, same-segment, wrap-around, and roles sync', () => {
    const basePass = (end: Vec3, extra: Partial<Pass> = {}): Pass => ({
      pts: [[0, 0, 5], end],
      feeds: [480, 1800],
      roles: ['approach', 'cut'],
      link: 'retract',
      ...extra,
    });

    // Zero distance returns original pass reference.
    const zeroPass = basePass([5, 0, 5]);
    expect(extendPassAlongLoopTo(zeroPass, square, 5, { x: 5, y: 0 }, 1800)).toBe(zeroPass);

    // Same-segment forward and backward.
    const fwdSame = extendPassAlongLoopTo(basePass([2, 0, 5]), square, 5, { x: 8, y: 0 }, 1500);
    expect(fwdSame.pts).toEqual([
      [0, 0, 5],
      [2, 0, 5],
      [8, 0, 5],
    ]);
    expect(fwdSame.feeds).toEqual([480, 1800, 1500]);
    expect(fwdSame.roles).toEqual(['approach', 'cut', 'cut']);

    const bwdSame = extendPassAlongLoopTo(basePass([8, 0, 5]), square, 5, { x: 2, y: 0 }, 1500);
    expect(bwdSame.pts).toEqual([
      [0, 0, 5],
      [8, 0, 5],
      [2, 0, 5],
    ]);
    expect(bwdSame.roles).toEqual(['approach', 'cut', 'cut']);

    // Wrap-around across seam chooses shorter arc (backward 3 vs forward 37, and forward 3 vs backward 37).
    const wrapBwd = extendPassAlongLoopTo(basePass([1, 0, 5]), square, 5, { x: 0, y: 2 }, 1200);
    expect(wrapBwd.pts.slice(1)).toEqual([
      [1, 0, 5],
      [0, 0, 5],
      [0, 2, 5],
    ]);
    expect(wrapBwd.roles).toEqual(['approach', 'cut', 'cut', 'cut']);

    const wrapFwd = extendPassAlongLoopTo(basePass([0, 2, 5]), square, 5, { x: 1, y: 0 }, 1200);
    expect(wrapFwd.pts.slice(1)).toEqual([
      [0, 2, 5],
      [0, 0, 5],
      [1, 0, 5],
    ]);

    // Finish phase appends 'finish' role; undefined roles stays undefined; near-duplicate vertex skipped.
    const finishPass = extendPassAlongLoopTo(
      basePass([1e-10, 0, 5], { phase: 'finish', roles: ['link', 'finish'] }),
      square,
      5,
      { x: 0, y: 2 },
      900
    );
    expect(finishPass.pts).toEqual([
      [0, 0, 5],
      [1e-10, 0, 5],
      [0, 2, 5],
    ]);
    expect(finishPass.roles).toEqual(['link', 'finish', 'finish']);
    expect(finishPass.roles).toHaveLength(finishPass.pts.length);

    const noRoles = extendPassAlongLoopTo({ pts: [[1, 0, 5]], feeds: [1800], link: 'retract' }, square, 5, { x: 3, y: 0 }, 1800);
    expect(noRoles.roles).toBeUndefined();
    expect(noRoles.pts).toHaveLength(2);
    expect(noRoles.feeds).toHaveLength(2);
  });

  it('extendPassAlongLoopTo takes direct 1-ULP seam step instead of walking the full perimeter', () => {
    const loop = [
      { x: 0.3, y: 0 },
      { x: 200, y: 0 },
      { x: 200, y: 50 },
      { x: 100, y: 50 },
    ];
    const pass: Pass = {
      pts: [
        [0, 0, 5],
        [0.3, -0.0001, 5],
      ],
      feeds: [1000, 1000],
      roles: ['approach', 'cut'],
      link: 'retract',
    };
    const ext = extendPassAlongLoopTo(pass, loop, 5, { x: 100 + (0.3 - 100), y: 0 }, 1000);
    expect(ext.pts).toHaveLength(3);
    expect(ext.pts[2]![0]).toBeCloseTo(0.3, 12);
    expect(ext.pts[2]![1]).toBeCloseTo(0, 12);
    expect(ext.pts[2]![2]).toBe(5);
    expect(Math.hypot(ext.pts[2]![0] - 0.3, ext.pts[2]![1] - 0)).toBeLessThan(1e-12);
    expect(ext.feeds).toHaveLength(3);
    expect(ext.roles).toHaveLength(3);
  });

  it('extendPassAlongLoopTo rejects invalid inputs with explicit errors', () => {
    const valid: Pass = { pts: [[0, 0, 5]], feeds: [1800], roles: ['cut'], link: 'retract' };
    expect(() => extendPassAlongLoopTo(valid, square, NaN, { x: 1, y: 0 }, 1800)).toThrow(/finite z/);
    expect(() => extendPassAlongLoopTo(valid, square, 5, { x: 1, y: 0 }, 0)).toThrow(/positive finite feed/);
    expect(() => extendPassAlongLoopTo(valid, square, 5, { x: 1, y: 0 }, -10)).toThrow(/positive finite feed/);
    expect(() => extendPassAlongLoopTo(valid, square, 5, { x: 1, y: 0 }, Infinity)).toThrow(/positive finite feed/);
    expect(() => extendPassAlongLoopTo(valid, square, 5, { x: NaN, y: 0 }, 1800)).toThrow(/finite target/);
    expect(() => extendPassAlongLoopTo(valid, [{ x: 0, y: 0 }], 5, { x: 1, y: 0 }, 1800)).toThrow(/at least 2 vertices/);
    expect(() =>
      extendPassAlongLoopTo(
        valid,
        [
          { x: 0, y: 0 },
          { x: Infinity, y: 0 },
        ],
        5,
        { x: 1, y: 0 },
        1800
      )
    ).toThrow(/finite loop vertices/);
    expect(() => extendPassAlongLoopTo({ pts: [], feeds: [], link: 'retract' }, square, 5, { x: 1, y: 0 }, 1800)).toThrow(/nonempty pass/);
    expect(() => extendPassAlongLoopTo({ ...valid, feeds: [] }, square, 5, { x: 1, y: 0 }, 1800)).toThrow(/feeds to match pts/);
    expect(() => extendPassAlongLoopTo({ ...valid, roles: [] }, square, 5, { x: 1, y: 0 }, 1800)).toThrow(/roles to match pts/);
    expect(() => extendPassAlongLoopTo({ pts: [[0, NaN, 5]], feeds: [1800], link: 'retract' }, square, 5, { x: 1, y: 0 }, 1800)).toThrow(
      /finite pass points/
    );
  });
});

describe('closed and open pocket transition invariants', () => {
  const outline = rect(0, 0, 200, 100);
  // Two-ring closed mortise (21 x 7.5 mm) matching typical furniture mortise dimensions.
  const mortise = rect(100, 40, 121, 47.5);

  it('multi-depth closed mortise preserves wall leads and certifies ri=1->ri=0 and cross-Z links', () => {
    const features = pocketPart(outline, [mortise], 3.8, 8);
    for (const extra of [{}, { maxPlanarRemovalRate: 600 }] as Partial<CamSettings>[]) {
      const cam = camPart(features, { cutThrough: false, ...extra });
      const op = cam.operations[0]!;
      const wallPasses = op.passes.filter(p => p.roles?.includes('lead-in') && p.roles?.includes('lead-out'));
      expect(wallPasses).toHaveLength(3);
      for (const pass of wallPasses) {
        const entryIdx = pass.roles!.lastIndexOf('lead-in');
        expect(Math.abs(pass.pts[entryIdx]![0] - 110.5)).toBeLessThan(0.01);
      }
      expect(op.passes[0]!.link).toBe('retract');
      for (const pass of op.passes.slice(1)) {
        expect(pass.link).toBe('direct');
        expect(pass.clearLink).toBe(true);
      }
      expect(cam.stockSummary!.cuttingTransitions).toBe(5);
      expect(cam.stockSummary!.retractedLinks).toBe(0);
      if (extra.maxPlanarRemovalRate) {
        expect(cam.stockSummary!.maximumPlanarRemovalRate).toBeLessThanOrEqual(600 * (1 + Number.EPSILON));
      }
      expect(checkGcodeSafety(toGcode(cam), { stockTop: 8, size: [200, 100], minZ: 0, toolRadius: 3.175 / 2 })).toEqual([]);
    }
  });

  it('pocketEntry: plunge promotes cross-Z stepdowns while preserving axial plunge roles at plungeFeed', () => {
    const features = pocketPart(outline, [mortise], 3.8, 8);
    const cam = camPart(features, { cutThrough: false, pocketEntry: 'plunge' });
    const op = cam.operations[0]!;
    expect(op.passes[0]!.link).toBe('retract');
    for (const pass of op.passes.slice(1)) {
      expect(pass.link).toBe('direct');
      expect(pass.clearLink).toBe(true);
    }
    const plungePasses = op.passes.filter(p => p.entry === 'plunge');
    expect(plungePasses).toHaveLength(3);
    for (const pass of plungePasses) {
      const plungeIdx = pass.roles?.indexOf('plunge') ?? -1;
      expect(plungeIdx).toBeGreaterThan(0);
      const prev = pass.pts[plungeIdx - 1]!;
      const cur = pass.pts[plungeIdx]!;
      expect(cur[0]).toBeCloseTo(prev[0], 9);
      expect(cur[1]).toBeCloseTo(prev[1], 9);
      expect(cur[2]).toBeLessThan(prev[2]);
      expect(pass.feeds[plungeIdx]).toBe(DEFAULT_SETTINGS.plungeFeed);
    }
    expect(cam.stockSummary!.cuttingTransitions).toBe(5);
    expect(cam.stockSummary!.retractedLinks).toBe(0);
    expect(checkGcodeSafety(toGcode(cam), { stockTop: 8, size: [200, 100], minZ: 0, toolRadius: 3.175 / 2 })).toEqual([]);
  });

  it('long corner-clipped mitered open rabbet does not insert redundant roughing passes', () => {
    const longOutline = rect(0, 0, 1000, 100);
    // 1000 mm wide open groove with 45-degree mitered corners extending 0.5 mm into waste, clipping corner arcs at y = 98.92.
    const miteredRabbet: PathD = [
      { x: 8, y: 92 },
      { x: 992, y: 92 },
      { x: 1000.5, y: 100.5 },
      { x: -0.5, y: 100.5 },
    ];
    const features = pocketPart(longOutline, [miteredRabbet], 6.8, 8);
    const cam = camPart(features, { cutThrough: false });
    const op = cam.operations[0]!;
    const roughPasses = op.passes.filter(p => p.phase === 'rough' && p.roles?.some(role => role !== 'link'));
    const ds = pocketRingSpacing(DEFAULT_SETTINGS, op.tool.diameter);
    // Maximum interior reach is <= 8 mm - r - allowance; direct ds spacing needs ceil((8 - r - 0.2) / ds) + 1 rows (no bisection bloat).
    const maxDirectPasses = Math.ceil((8 - op.tool.diameter / 2 - 0.2) / ds) + 1;
    expect(roughPasses).toHaveLength(maxDirectPasses);
    expect(op.passes.filter(p => p.phase === 'rough' && p.link === 'retract')).toHaveLength(1);
    expect(cam.stockSummary!.retractedLinks).toBe(0);
    expect(checkGcodeSafety(toGcode(cam), { stockTop: 8, size: [1000, 100], minZ: 0, toolRadius: op.tool.diameter / 2 })).toEqual([]);
  });

  it('multi-arm open pocket resets nextStart cleanly and preserves arm-by-arm regionLinks order', () => {
    // Two 18 mm arms at y = 0..18 and y = 182..200 connected by a 12 mm rabbet along x = 188..200 (along(d).length > 1 in the arms).
    const uGroove = union([rect(-2, 182, 202, 202), rect(-2, -2, 202, 18)], [rect(188, -2, 202, 202)]);
    const features = pocketPart(rect(0, 0, 200, 200), uGroove, 2, 8);
    const cam = camPart(features, { cutThrough: false });
    const op = cam.operations[0]!;
    // Roughing arm passes (confined to y < 50 or y > 150) finish one full arm across all depths before moving to the other arm.
    const armRoughPasses = op.passes.filter(
      p => p.phase === 'rough' && p.roles?.some(role => role !== 'link') && (p.pts.every(q => q[1] < 50) || p.pts.every(q => q[1] > 150))
    );
    const sides = armRoughPasses.map(p => (p.pts[0]![1] < 100 ? 'bottom' : 'top'));
    const switches = sides.filter((s, i) => i > 0 && s !== sides[i - 1]).length;
    expect(armRoughPasses.length).toBeGreaterThan(4);
    expect(switches).toBe(1);

    const gcode = toGcode(cam);
    const moves: Move[] = readGcode(gcode);
    const crossings = moves.filter(
      m => m.rapid && Math.hypot(m.to[0] - m.from[0], m.to[1] - m.from[1]) > 1e-6 && m.from[1] > 100 !== m.to[1] > 100
    ).length;
    expect(crossings).toBeLessThanOrEqual(8);
    expect(cam.stockSummary!.retractedLinks).toBe(0);
    expect(checkGcodeSafety(gcode, { stockTop: 8, size: [200, 200], minZ: 0, toolRadius: 3.175 / 2 })).toEqual([]);
  });

  it('zero-distance directLinkable promotes single-ring cross-Z pocket entries without bogus retracts', () => {
    const smallHole = rect(20, 20, 24.5, 24.5);
    const cam = camPart(pocketPart(outline, [smallHole], 2, 8), { cutThrough: false });
    const op = cam.operations[0]!;
    expect(op.passes).toHaveLength(4);
    expect(op.passes[0]!.link).toBe('retract');
    for (let i = 1; i < op.passes.length; i++) {
      expect(op.passes[i]!.link).toBe('direct');
      expect(op.passes[i]!.clearLink).toBe(true);
      expect(op.passes[i]!.pts[0]).toEqual(op.passes[i - 1]!.pts.at(-1));
    }
    const gcode = toGcode(cam);
    expect(op.passes.filter(p => p.link === 'retract')).toHaveLength(1);
    expect(readGcode(gcode).filter(m => m.rapid && m.to[2] > m.from[2] + 1e-6 && m.to[2] < cam.stockTop + 4)).toHaveLength(0);
    expect(cam.stockSummary!.retractedLinks).toBe(0);
    expect(checkGcodeSafety(gcode, { stockTop: 8, size: [200, 100], minZ: 0, toolRadius: 3.175 / 2 })).toEqual([]);
  });

  it('bridges multi-step oblique open-pocket hops within 10 mm and preserves neighbor clearance', () => {
    const bevel: PathD = [
      { x: 20, y: 82 },
      { x: 180, y: 82 },
      { x: 195, y: 102 },
      { x: 5, y: 102 },
    ];
    const cam = camPart(pocketPart(outline, [bevel], 4, 8), { cutThrough: false });
    const op = cam.operations[0]!;
    const bridgePasses = op.passes.filter(p => p.roles?.every(role => role === 'link'));
    expect(bridgePasses.length).toBeGreaterThan(0);
    for (const bridge of bridgePasses) {
      expect(bridge.link).toBe('direct');
      expect(bridge.clearLink).toBe(true);
    }
    expect(op.passes.filter(p => p.phase === 'rough' && p.link === 'retract')).toHaveLength(3);
    expect(cam.stockSummary!.cuttingTransitions).toBeGreaterThan(bridgePasses.length);
    expect(cam.stockSummary!.retractedLinks).toBe(0);
    expect(checkGcodeSafety(toGcode(cam), { stockTop: 8, size: [200, 100], minZ: 0, toolRadius: 3.175 / 2 })).toEqual([]);

    const board: BoardSpec = {
      id: 'neighbor-open',
      name: 'Neighbor Open',
      w: 140,
      h: 120,
      thickness: 12,
      holdDown: 'none',
      parts: [
        {
          id: 'main',
          name: 'Main',
          features: pocketPart(rect(0, 0, 100, 70), [rect(15, 0, 85, 12)], 6, 12),
          size: [100, 70, 12],
          x: 20,
          y: 30,
          rotated: false,
        },
        {
          id: 'neighbor',
          name: 'Neighbor',
          features: {
            thickness: 12,
            outlines: [rect(0, 0, 110, 18)],
            footprint: [rect(0, 0, 110, 18)],
            throughHoles: [],
            levels: [],
            pockets: [],
            bottomFaces: [],
            slopedArea: 0,
          },
          size: [110, 18, 12],
          x: 15,
          y: 10,
          rotated: false,
        },
      ],
    };
    const boardCam = camBoard(board, { tools: [{ number: 1, diameter: 6 }], cutThrough: false });
    const boardGcode = toGcode(boardCam);
    const boardMoves = readGcode(boardGcode);
    expect(boardCam.stockSummary!.retractedLinks).toBe(0);
    expect(boardMoves.filter(m => m.rapid && m.to[2] > m.from[2] + 1e-6).length).toBeLessThanOrEqual(2);
    const cuttingMoves = boardMoves.filter(m => !m.rapid && Math.min(m.from[2], m.to[2]) < 8);
    const minDist = Math.min(
      ...cuttingMoves.flatMap(m => [
        distPointSeg(m.from[0], m.from[1], 15, 28, 125, 28),
        distPointSeg(m.to[0], m.to[1], 15, 28, 125, 28),
        distPointSeg(15, 28, m.from[0], m.from[1], m.to[0], m.to[1]),
        distPointSeg(125, 28, m.from[0], m.from[1], m.to[0], m.to[1]),
      ])
    );
    expect(minDist).toBeGreaterThanOrEqual(3 - 0.06);
  });
});

describe('curved and dense-polygon pocket wall leads', () => {
  const outline = rect(0, 0, 120, 100);
  const circle = (cx: number, cy: number, radius: number, segments: number): PathD =>
    Array.from({ length: segments }, (_, i) => {
      const a = (2 * Math.PI * i) / segments;
      return { x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a) };
    });

  const minPolygonClearance = (gcode: string, poly: PathD, stockTop: number) => {
    const cuts = readGcode(gcode).filter(m => !m.rapid && Math.min(m.from[2], m.to[2]) < stockTop - 1e-6);
    let minClearance = Infinity;
    for (const move of cuts) {
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]!;
        const b = poly[(i + 1) % poly.length]!;
        minClearance = Math.min(
          minClearance,
          distPointSeg(move.from[0], move.from[1], a.x, a.y, b.x, b.y),
          distPointSeg(move.to[0], move.to[1], a.x, a.y, b.x, b.y),
          distPointSeg(a.x, a.y, move.from[0], move.from[1], move.to[0], move.to[1])
        );
      }
    }
    return minClearance;
  };

  it.each([128, 512])('d60 dense circular pocket (n=%i) emits tangent wall leads with zero extra retracts', segments => {
    const pocket = circle(60, 50, 30, segments);
    const cam = camPart(pocketPart(outline, [pocket], 2, 8), { tools: [{ number: 1, diameter: 6 }], cutThrough: false });
    const op = cam.operations[0]!;
    const wallPasses = op.passes.filter(p => p.roles?.includes('lead-in') && p.roles?.includes('lead-out'));
    expect(wallPasses).toHaveLength(2);
    // One entry retract per Z depth (no wall-ring retracts).
    expect(op.passes.filter(p => p.link === 'retract')).toHaveLength(2);
    expect(cam.stockSummary!.retractedLinks).toBe(0);
    const gcode = toGcode(cam);
    expect(readGcode(gcode).filter(m => m.rapid && m.to[2] > m.from[2] + 1e-6)).toHaveLength(3);
    expect(checkGcodeSafety(gcode, { stockTop: 8, size: [120, 100], minZ: 0, toolRadius: 3 })).toEqual([]);
    expect(minPolygonClearance(gcode, pocket, cam.stockTop)).toBeGreaterThanOrEqual(3 - 0.05);
  });

  it('ultra-dense small circular pocket (d20, n=256, seg.len < 0.2 mm) emits tangent wall leads', () => {
    const pocket = circle(60, 50, 10, 256);
    const cam = camPart(pocketPart(outline, [pocket], 2, 8), { tools: [{ number: 1, diameter: 6 }], cutThrough: false });
    const op = cam.operations[0]!;
    const wallPasses = op.passes.filter(p => p.roles?.includes('lead-in') && p.roles?.includes('lead-out'));
    expect(wallPasses).toHaveLength(2);
    expect(op.passes.filter(p => p.link === 'retract')).toHaveLength(2);
    expect(cam.stockSummary!.retractedLinks).toBe(0);
    const gcode = toGcode(cam);
    expect(checkGcodeSafety(gcode, { stockTop: 8, size: [120, 100], minZ: 0, toolRadius: 3 })).toEqual([]);
    expect(minPolygonClearance(gcode, pocket, cam.stockTop)).toBeGreaterThanOrEqual(3 - 0.05);
  });

  it.each([
    { diameter: 60, climb: true },
    { diameter: 13, climb: false },
  ])(
    'small stepoverFactor (0.1) keeps tangent wall leads within maxHop and retractedLinks=0 (d=$diameter, climb=$climb)',
    ({ diameter, climb }) => {
      const pocket = circle(60, 50, diameter / 2, 128);
      const cam = camPart(pocketPart(outline, [pocket], 5, 8), {
        tools: [{ number: 1, diameter: 6 }],
        stepoverFactor: 0.1,
        climb,
        cutThrough: false,
      });
      const op = cam.operations[0]!;
      const wallPasses = op.passes.filter(p => p.roles?.includes('lead-in') && p.roles?.includes('lead-out'));
      expect(wallPasses.length).toBeGreaterThan(0);
      for (const pass of wallPasses) {
        expect(pass.materialSide).toBe(climb ? 'right' : 'left');
        if (pass.cuttingTransition) {
          const hop = Math.hypot(
            pass.cuttingTransition.to[0] - pass.cuttingTransition.from[0],
            pass.cuttingTransition.to[1] - pass.cuttingTransition.from[1]
          );
          expect(hop).toBeLessThanOrEqual(0.6);
        }
      }
      expect(cam.stockSummary!.retractedLinks).toBe(0);
      const gcode = toGcode(cam);
      expect(checkGcodeSafety(gcode, { stockTop: 8, size: [120, 100], minZ: 0, toolRadius: 3 })).toEqual([]);
      expect(minPolygonClearance(gcode, pocket, cam.stockTop)).toBeGreaterThanOrEqual(3 - 0.05);
    }
  );

  it.each([true, false])(
    'dense 256-gon pocket with wall allowance and small stepoverFactor (0.1) keeps tangent finish leads and zero retractedLinks (climb=%s)',
    climb => {
      const pocket = circle(60, 50, 22, 256);
      const cam = camPart(pocketPart(outline, [pocket], 5, 8), {
        tools: [{ number: 1, diameter: 6 }],
        stepoverFactor: 0.1,
        pocketWallAllowance: 0.2,
        climb,
        cutThrough: false,
      });
      const op = cam.operations[0]!;
      const finishPasses = op.passes.filter(p => p.phase === 'finish');
      expect(finishPasses.length).toBeGreaterThan(0);
      for (const fp of finishPasses) {
        expect(fp.roles?.includes('lead-in')).toBe(true);
        expect(fp.roles?.includes('lead-out')).toBe(true);
        expect(fp.materialSide).toBe(climb ? 'right' : 'left');
      }
      expect(cam.stockSummary!.retractedLinks).toBe(0);
      const gcode = toGcode(cam);
      expect(checkGcodeSafety(gcode, { stockTop: 8, size: [120, 100], minZ: 0, toolRadius: 3 })).toEqual([]);
      expect(minPolygonClearance(gcode, pocket, cam.stockTop)).toBeGreaterThanOrEqual(3 - 0.05);
    }
  );

  it('concave peanut pocket validates lead arc chords and preserves wall clearance', () => {
    const segments = 160;
    const peanut: PathD = Array.from({ length: segments }, (_, i) => {
      const a = (2 * Math.PI * i) / segments;
      const rad = 11 + 5 * Math.cos(2 * a);
      return { x: 60 + rad * Math.cos(a), y: 50 + rad * Math.sin(a) };
    });
    const cam = camPart(pocketPart(outline, [peanut], 5, 8), { tools: [{ number: 1, diameter: 6 }], cutThrough: false });
    const op = cam.operations[0]!;
    const wallPasses = op.passes.filter(p => p.roles?.includes('lead-in') && p.roles?.includes('lead-out'));
    expect(wallPasses.length).toBeGreaterThan(0);
    expect(cam.stockSummary!.retractedLinks).toBe(0);
    const gcode = toGcode(cam);
    expect(checkGcodeSafety(gcode, { stockTop: 8, size: [120, 100], minZ: 0, toolRadius: 3 })).toEqual([]);
    expect(minPolygonClearance(gcode, peanut, cam.stockTop)).toBeGreaterThanOrEqual(3 - 0.05);
  });
});

describe('closed pocket wall allowance and island retract/plunge invariants', () => {
  const hasUnrampedPlunge = (passes: Pass[]) =>
    passes.some(p => {
      if (p.link !== 'retract') return false;
      const roles = p.roles ?? [];
      // A retracted pass in roughing/wall-0 that starts directly at cut depth without ramp/lead-in is an un-ramped plunge.
      return p.phase !== 'finish' && !roles.includes('ramp') && !roles.includes('lead-in') && p.entry !== 'plunge';
    });

  const closedCases = [
    {
      name: 'rect',
      size: [120, 100] as [number, number],
      region: [rect(44, 34, 76, 66)],
      floorZ: 4,
      thickness: 10,
    },
    {
      name: 'island',
      size: [120, 100] as [number, number],
      region: [rect(10, 10, 110, 90), [...rect(40, 35, 80, 65)].reverse()],
      floorZ: 4,
      thickness: 10,
    },
    {
      name: '2islands',
      size: [160, 100] as [number, number],
      region: [rect(10, 10, 150, 90), [...rect(30, 35, 65, 65)].reverse(), [...rect(95, 35, 130, 65)].reverse()],
      floorZ: 4,
      thickness: 10,
    },
  ];

  for (const tc of closedCases) {
    it.each([0, 0.2, 0.5])(
      `${tc.name} (pocketWallAllowance=%s) has zero retractedLinks, zero un-ramped plunges, and passes safety`,
      allow => {
        const outline = rect(0, 0, tc.size[0], tc.size[1]);
        const features = pocketPart(outline, tc.region, tc.floorZ, tc.thickness);
        const cam = camPart(features, { cutThrough: false, pocketWallAllowance: allow });
        const op = cam.operations[0]!;
        const retracts = op.passes.filter(p => p.link === 'retract').length;
        const gcode = toGcode(cam, { stockSize: [tc.size[0], tc.size[1], tc.thickness] });
        const safety = checkGcodeSafety(gcode, {
          stockTop: cam.stockTop,
          size: tc.size,
          minZ: 0,
          toolRadius: op.tool.diameter / 2,
        });
        expect(cam.stockSummary!.retractedLinks).toBe(0);
        expect(safety).toEqual([]);
        expect(hasUnrampedPlunge(op.passes)).toBe(false);
        // Every finish pass with wall leads keeps lead-in/lead-out and zero un-ramped wall plunges when leads fit.
        if (allow > 0) {
          const finishPasses = op.passes.filter(p => p.phase === 'finish');
          expect(finishPasses.length).toBeGreaterThan(0);
          for (const fp of finishPasses) {
            expect(fp.roles?.includes('lead-in')).toBe(true);
            expect(fp.roles?.includes('lead-out')).toBe(true);
          }
        }
        if (tc.name === 'rect' && allow === 0) {
          expect(retracts).toBeLessThanOrEqual(4);
        }
        if (tc.name === 'rect' && allow > 0) {
          // Roughing contributes <= 4 retracts (1 per Z level); finish adds only top-level up-retract and floorZ retract (stock.certifyLink depthPlane = floorZ - verticalTolerance).
          expect(retracts).toBeLessThanOrEqual(6);
        }
        if (tc.name === 'island') {
          expect(retracts).toBeLessThanOrEqual(allow === 0 ? 50 : 50);
        }
        if (tc.name === '2islands') {
          expect(retracts).toBeLessThanOrEqual(allow === 0 ? 75 : 65);
        }
        const m = metrics(readGcode(gcode), cam.stockTop);
        expect(m.plunges).toBe(retracts);
        expect(m.plunges).toBeGreaterThan(0);
      }
    );
  }
});
