import { describe, expect, it } from 'vitest';
import type { PartFeatures } from './features';
import { difference, distPointSeg, polyArea, union, type PathD, type PathsD, type Vec3 } from './geom';
import { readGcode } from './analyze';
import { validateFluidNCOutput, toGcode } from './gcode';
import { applyFeedPolicy, type MotionPath } from './motion';
import { openPocketPasses } from './openPocket';
import { checkGcodeSafety } from './safety';
import { StockModel, type PocketTransitionPolicy } from './stock';
import { certifyStockLinks } from './stockPlan';
import { camPart, DEFAULT_SETTINGS } from './toolpaths';

const rect = (x0: number, y0: number, x1: number, y1: number): PathD => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];
function openPart(region: PathsD, depth: number): PartFeatures {
  const outline = rect(0, 0, 500, 100);
  const upper = difference([outline], region);
  return {
    thickness: 18,
    outlines: [outline],
    footprint: [outline],
    throughHoles: [],
    levels: [{ z: 18, region: upper, area: polyArea(upper) }],
    pockets: [{ floorZ: 18 - depth, region, strictRegion: region, above: upper, area: polyArea(region) }],
    bottomFaces: [],
    slopedArea: 0,
  };
}
const rabbet = (width: number, depth: number) => openPart([rect(50, 0, 450, width)], depth);

describe('open-edge pocket cutting transitions', () => {
  it.each([
    { width: 12, depth: 9, maximumRetracts: 7 },
    { width: 40, depth: 3, maximumRetracts: 4 },
  ])('keeps default $width mm rows connected with bounded cutting and preserves floor coverage', ({ width, depth, maximumRetracts }) => {
    const job = camPart(rabbet(width, depth), { tools: [{ number: 1, diameter: 6 }], cutThrough: false });
    const code = toGcode(job),
      moves = readGcode(code);
    const retracts = moves.filter(move => move.rapid && move.to[2] > move.from[2] + 1e-6).length;
    expect(retracts).toBeLessThanOrEqual(maximumRetracts);
    expect(job.stockSummary!.cuttingTransitions).toBeGreaterThan(5);
    const budget = job.accuracy!.budget;
    const deviation = budget.fitting + budget.outputRounding + budget.controllerRounding;
    const endpointDeviation = budget.outputRounding + budget.controllerRounding;
    for (const pass of job.operations[0]!.passes) {
      const transition = pass.cuttingTransition;
      if (!transition || pass.link !== 'direct') continue;
      expect(
        Math.hypot(transition.to[0] - transition.from[0], transition.to[1] - transition.from[1]) + 2 * endpointDeviation
      ).toBeLessThanOrEqual(2.4);
      expect(transition.to[2]).toBe(transition.from[2]);
      expect(pass.feeds[1]! * (6 + 2 * deviation)).toBeLessThanOrEqual(DEFAULT_SETTINGS.feed * 2.4);
    }
    const floor = moves.filter(
      move => !move.rapid && Math.abs(move.from[2] - (18 - depth)) < 0.001 && Math.abs(move.to[2] - (18 - depth)) < 0.001
    );
    for (const x of [75, 250, 425])
      for (const y of [0.1, 3, width / 2, width - 0.1]) {
        expect(Math.min(...floor.map(move => distPointSeg(x, y, move.from[0], move.from[1], move.to[0], move.to[1])))).toBeLessThanOrEqual(
          3.01
        );
      }
  });

  it.each([
    {
      region: [rect(50, 0, 450, 2.5)],
      targets: [
        [75, 0.1],
        [250, 1],
        [425, 2.4],
      ],
    },
    {
      region: union([rect(245, 0, 255, 22)], [rect(200, 20, 300, 80)]),
      targets: [
        [250, 1],
        [250, 50],
        [210, 70],
        [290, 30],
      ],
    },
  ])('keeps coverage for exterior-center-only cuts and an interior chamber beyond its narrow opening: %j', ({ region, targets }) => {
    const job = camPart(openPart(region, 3), { tools: [{ number: 1, diameter: 6 }], cutThrough: false });
    const floor = readGcode(toGcode(job)).filter(move => !move.rapid && move.from[2] === 15 && move.to[2] === 15);
    for (const [x, y] of targets)
      expect(Math.min(...floor.map(move => distPointSeg(x!, y!, move.from[0], move.from[1], move.to[0], move.to[1])))).toBeLessThanOrEqual(
        3.01
      );
  });

  it('rechecks the retained-material evidence at post instead of trusting an embedded waste-side bridge', () => {
    const job = camPart(rabbet(12, 9), { tools: [{ number: 1, diameter: 6 }], cutThrough: false });
    const count = (code: string) => readGcode(code).filter(move => move.rapid && move.to[2] > move.from[2] + 1e-6).length;
    const original = count(toGcode(job));
    job.operations[0]!.pocketTransition!.retainedSolid = undefined;
    expect(count(toGcode(job))).toBeGreaterThan(original);
  });

  const from: Vec3 = [53, -4, 9],
    to: Vec3 = [53, -2, 9];
  const policy: PocketTransitionPolicy = {
    region: [rect(50, -8, 450, 12)],
    retainedSolid: [rect(0, 0, 500, 100)],
    maximumStepover: 2.4,
    cutFeed: 1800,
    transitionFeed: 1800,
    wallAllowance: 0.2,
  };
  const occupied = (point = from) => {
    const stock = new StockModel({ stockTop: 18, pathTolerance: 0.01 });
    stock.recordPath([point], 3);
    return stock;
  };

  it('allows the full cutter to extend into waste while preserving strict travel proof', () => {
    const stock = occupied();
    expect(stock.certifyCuttingTransition(from, to, 3, { ...policy, retainedSolid: undefined }).allowed).toBe(false);
    expect(stock.certifyCuttingTransition(from, to, 3, policy).allowed).toBe(true);
    expect(stock.certifyLink(from, to, 3).clear).toBe(false);
  });

  it('rejects real end-wall and far-wall collisions instead of treating every opening boundary as waste', () => {
    for (const point of [
      [51, 1, 9],
      [53, 9.1, 9],
    ] as Vec3[]) {
      const end: Vec3 = [point[0] + 0.1, point[1], point[2]];
      expect(occupied(point).certifyCuttingTransition(point, end, 3, policy).reason).toBe('outside-pocket');
    }
  });

  it('retains islands smaller than the clipping grid in the open-envelope proof', () => {
    for (const width of [0.4, 0.00002]) {
      const region = [...policy.region, rect(53.2, 0.8, 53.2 + width, 1).reverse()];
      expect(occupied().certifyCuttingTransition(from, to, 3, { ...policy, region }).reason).toBe('outside-pocket');
    }
  });

  it('does not bridge disconnected edge pockets just because their surrounding waste is removable', () => {
    const start: Vec3 = [99.9, -4, 9],
      end: Vec3 = [100.2, -4, 9];
    const region = [rect(50, -8, 100, 12), rect(100.1, -8, 150, 12)];
    expect(occupied(start).certifyCuttingTransition(start, end, 3, { ...policy, region }).reason).toBe('outside-pocket');
  });

  it.each([
    { width: 12, depth: 9, expectAllowance: true },
    { width: 40, depth: 3, expectAllowance: true },
    { width: 12, depth: 0.8, expectAllowance: false },
  ])(
    'propagates materialSide on wall-adjacent open-pocket passes and slows 90-degree internal corners ($width x $depth)',
    ({ width, depth, expectAllowance }) => {
      const job = camPart(rabbet(width, depth), { tools: [{ number: 1, diameter: 6 }], cutThrough: false });
      const op = job.operations[0]!;
      if (expectAllowance) {
        expect(op.passes.filter(p => p.phase === 'rough').every(p => p.materialSide === undefined)).toBe(true);
        const finishSides = new Set(op.passes.filter(p => p.phase === 'finish').map(p => p.materialSide));
        expect([...finishSides]).toEqual(['right']);
      } else {
        // Shallow open pockets (allowance === 0) have no separate finish pass; the final wall row receives materialSide.
        expect(op.passes.filter(p => p.phase === 'finish')).toHaveLength(0);
        expect(op.passes.at(-1)!.materialSide).toBe('right');
        expect(op.passes.slice(0, -1).every(p => p.materialSide === undefined)).toBe(true);
      }

      const cornerMoves = op.passes.flatMap(p => p.pts.flatMap((pt, i) => (p.roles?.[i] === 'corner' ? [{ pt, feed: p.feeds[i]! }] : [])));
      expect(cornerMoves.length).toBeGreaterThan(0);
      for (const move of cornerMoves) {
        expect(move.feed).toBe(900);
      }

      const code = toGcode(job, { stockSize: [500, 100, 18] });
      expect(() => validateFluidNCOutput(code)).not.toThrow();
      expect(checkGcodeSafety(code, { stockTop: 18, size: [500, 100], minZ: 18 - depth, toolRadius: 3 })).toEqual([]);
      const moves = readGcode(code).filter(m => !m.rapid && Math.abs(m.from[2] - m.to[2]) < 1e-6);
      expect(moves.some(m => m.feed === 900)).toBe(true);
      expect(moves.some(m => m.feed === 1800 && Math.hypot(m.to[0] - m.from[0], m.to[1] - m.from[1]) > 50)).toBe(true);

      // Wall-cutting pass (finish pass when allowance > 0, or last row when allowance === 0) slows down around internal 90-degree corners.
      const wallPass = expectAllowance
        ? op.passes.find(p => p.phase === 'finish' && p.pts.some((pt, i) => p.roles?.[i] === 'finish' && pt[2] === 18 - depth))!
        : op.passes.at(-1)!;
      expect(wallPass.roles).toContain('corner');

      // Roughing entry rampAlong pass leaves materialSide undefined and emits no 'corner' splits.
      const rampPass = op.passes.find(p => p.roles?.includes('ramp'))!;
      expect(rampPass.roles).not.toContain('corner');

      // 180-degree backtrack reversals (like rampAlong's return to line[0]) never emit spurious 'corner' slowdowns for either materialSide.
      const cornerPolicy = {
        plungeFeed: 480,
        rampFeed: 480,
        leadFeed: 1800,
        cornerFeed: { factor: 0.5, minAngleDeg: 30, maxRadius: 3, distance: 1.5 },
      };
      const backtrackPass: MotionPath = {
        pts: [
          [10, 0, 17],
          [0, 0, 17],
          [10, 0, 17],
        ],
        feeds: [1800, 1800, 1800],
        link: 'retract',
      };
      expect(applyFeedPolicy(backtrackPass, { ...cornerPolicy, materialSide: 'right' }).roles).not.toContain('corner');
      expect(applyFeedPolicy(backtrackPass, { ...cornerPolicy, materialSide: 'left' }).roles).not.toContain('corner');

      // Reversing a U-shaped open-pocket wall pass with flipped materialSide produces identical physical corner slowdown segments.
      const rawPts = wallPass.pts.slice(wallPass.roles?.[0] === 'link' ? 1 : 0);
      const baseRow: MotionPath = { pts: rawPts, feeds: rawPts.map(() => 1800), link: 'retract' };
      const rightRes = applyFeedPolicy(baseRow, { ...cornerPolicy, materialSide: 'right' });
      const leftRes = applyFeedPolicy({ ...baseRow, pts: [...rawPts].reverse() }, { ...cornerPolicy, materialSide: 'left' });
      const cornerEdges = (p: MotionPath) =>
        p.pts
          .slice(1)
          .flatMap((pt, i) =>
            p.feeds[i + 1] === 900
              ? [[p.pts[i]!.map(v => +v.toFixed(4)).join(','), pt.map(v => +v.toFixed(4)).join(',')].sort().join('|')]
              : []
          )
          .sort();
      expect(cornerEdges(rightRes).length).toBeGreaterThan(0);
      expect(cornerEdges(leftRes)).toEqual(cornerEdges(rightRes));
    }
  );
});

describe('open-pocket closed island finish leads and reduced finish retracts', () => {
  const customOpenPart = (outline: PathD, region: PathsD, floorZ: number, thickness = 18): PartFeatures => {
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
  };

  const distToRect = (x: number, y: number, [x0, y0, x1, y1]: [number, number, number, number]) => {
    const edges: [number, number, number, number][] = [
      [x0, y0, x1, y0],
      [x1, y0, x1, y1],
      [x1, y1, x0, y1],
      [x0, y1, x0, y0],
    ];
    return Math.min(...edges.map(([ax, ay, bx, by]) => distPointSeg(x, y, ax, ay, bx, by)));
  };

  const hasDiagonalFinishDescent = (passes: { phase?: string; pts: Vec3[] }[]) =>
    passes
      .filter(p => p.phase === 'finish')
      .some(p =>
        p.pts.slice(1).some((pt, i) => {
          const prev = p.pts[i]!;
          return pt[2] < prev[2] - 1e-6 && Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-6;
        })
      );

  it.each([true, false])(
    'emits tangent leads on closed island finish loops, keeps materialSide=right, and slashes retracts (climb=%s)',
    climb => {
      const outline = rect(0, 0, 100, 100);
      const islandBox: [number, number, number, number] = [40, 40, 60, 60];
      const region = [rect(-1, 10, 101, 90), rect(...islandBox).reverse()];
      const job = camPart(customOpenPart(outline, region, 12, 18), {
        cutThrough: false,
        pocketWallAllowance: 0.3,
        climb,
      });
      const op = job.operations[0]!;
      const toolRadius = op.tool.diameter / 2;
      const finishPasses = op.passes.filter(p => p.phase === 'finish');
      expect(finishPasses).toHaveLength(12);
      expect(finishPasses.every(p => p.materialSide === 'right')).toBe(true);

      // Closed island finish passes emit tangent lead-in/lead-out in the cleared cavity and zero per-depth island retracts.
      const islandFinishPasses = finishPasses.filter(
        p => p.roles?.includes('lead-in') && p.roles?.includes('lead-out') && p.pts.length > 60
      );
      expect(islandFinishPasses).toHaveLength(4);
      expect(islandFinishPasses[0]!.link).toBe('retract');
      for (const pass of islandFinishPasses.slice(1)) {
        expect(pass.link).toBe('direct');
      }
      for (const pass of islandFinishPasses) {
        const entry = pass.pts[0]!;
        const exit = pass.pts[pass.pts.length - 1]!;
        expect(distToRect(entry[0], entry[1], islandBox)).toBeGreaterThan(toolRadius);
        expect(distToRect(exit[0], exit[1], islandBox)).toBeGreaterThan(toolRadius);
      }

      // Total finish retracts drop sharply from the 12-retract baseline.
      const finishRetracts = finishPasses.filter(p => p.link === 'retract').length;
      expect(finishRetracts).toBeLessThanOrEqual(3);
      expect(hasDiagonalFinishDescent(op.passes)).toBe(false);
      expect(job.stockSummary!.retractedLinks).toBe(0);

      const code = toGcode(job, { stockSize: [100, 100, 18] });
      expect(() => validateFluidNCOutput(code)).not.toThrow();
      expect(checkGcodeSafety(code, { stockTop: 18, size: [100, 100], minZ: 12, toolRadius })).toEqual([]);
    }
  );

  it('reduces multi-depth finish retracts on a C-shaped open pocket while certifying every direct link', () => {
    const outline = rect(0, 0, 100, 100);
    const region = [rect(-1, 20, 80, 80)];
    const job = camPart(customOpenPart(outline, region, 12, 18), {
      cutThrough: false,
      pocketWallAllowance: 0.3,
    });
    const op = job.operations[0]!;
    const toolRadius = op.tool.diameter / 2;
    const finishPasses = op.passes.filter(p => p.phase === 'finish');
    expect(finishPasses).toHaveLength(4);
    expect(finishPasses.every(p => p.materialSide === 'right')).toBe(true);
    expect(finishPasses.filter(p => p.link === 'retract').length).toBeLessThan(4);
    expect(hasDiagonalFinishDescent(op.passes)).toBe(false);
    expect(job.stockSummary!.retractedLinks).toBe(0);

    const code = toGcode(job, { stockSize: [100, 100, 18] });
    expect(() => validateFluidNCOutput(code)).not.toThrow();
    expect(checkGcodeSafety(code, { stockTop: 18, size: [100, 100], minZ: 12, toolRadius })).toEqual([]);
  });

  it('falls back gracefully when a narrow channel prevents closed-loop profile leads', () => {
    const outline = rect(0, 0, 100, 100);
    // 3.3 mm channels above and below the island allow a 3.175 mm bit to pass, leaving too little width for profile leads.
    const region = [rect(-1, 31.7, 101, 68.3), rect(20, 35, 80, 65).reverse()];
    const job = camPart(customOpenPart(outline, region, 14, 18), {
      cutThrough: false,
      pocketWallAllowance: 0.2,
    });
    const op = job.operations[0]!;
    const toolRadius = op.tool.diameter / 2;
    const finishPasses = op.passes.filter(p => p.phase === 'finish');
    expect(finishPasses.length).toBeGreaterThan(0);
    expect(finishPasses.every(p => p.materialSide === 'right')).toBe(true);
    expect(hasDiagonalFinishDescent(op.passes)).toBe(false);
    expect(job.stockSummary!.retractedLinks).toBe(0);

    const code = toGcode(job, { stockSize: [100, 100, 18] });
    expect(() => validateFluidNCOutput(code)).not.toThrow();
    expect(checkGcodeSafety(code, { stockTop: 18, size: [100, 100], minZ: 14, toolRadius })).toEqual([]);
  });

  it('handles pocketWallAllowance > toolRadius on closed island open pockets with zero retractedLinks', () => {
    const outline = rect(0, 0, 100, 100);
    const region = [rect(-1, 10, 101, 90), rect(40, 40, 60, 60).reverse()];
    const job = camPart(customOpenPart(outline, region, 14, 18), {
      cutThrough: false,
      pocketWallAllowance: 2.0,
    });
    const op = job.operations[0]!;
    const toolRadius = op.tool.diameter / 2;
    const finishPasses = op.passes.filter(p => p.phase === 'finish');
    expect(finishPasses.length).toBeGreaterThan(0);
    expect(finishPasses.every(p => p.materialSide === 'right')).toBe(true);
    expect(hasDiagonalFinishDescent(op.passes)).toBe(false);
    expect(job.stockSummary!.retractedLinks).toBe(0);

    const code = toGcode(job, { stockSize: [100, 100, 18] });
    expect(() => validateFluidNCOutput(code)).not.toThrow();
    expect(checkGcodeSafety(code, { stockTop: 18, size: [100, 100], minZ: 14, toolRadius })).toEqual([]);
  });

  it('keeps diverging open-groove arms continuous with bounded passes, retracts, zero retractedLinks, and safe G-code', () => {
    // 120x80x16 mm dual-groove block: two 30 mm wide double-ended open grooves (floorZ=6), each splitting from center out.
    const outline = rect(0, 0, 120, 80);
    const dualGrooves = [rect(21, -2, 51, 82), rect(70, -2, 100, 82)];
    const part = customOpenPart(outline, dualGrooves, 6, 16);
    const job = camPart(part, { tools: [{ number: 1, diameter: 6 }], cutThrough: false });
    const op = job.operations[0]!;
    const roughPasses = op.passes.filter(p => p.phase === 'rough');
    const roughRetracts = roughPasses.filter(p => p.link === 'retract').length;
    expect(roughPasses.length).toBeLessThanOrEqual(120);
    expect(roughRetracts).toBeLessThanOrEqual(32);
    expect(job.stockSummary!.retractedLinks).toBe(0);

    // Each groove cuts left and right wall arms cleanly per Z level without alternating across the center cavity.
    const leftArmRough = roughPasses.filter(p => p.pts.every(q => q[0] < 35 && q[0] > 21));
    const rightArmRough = roughPasses.filter(p => p.pts.every(q => q[0] > 37 && q[0] < 51));
    expect(leftArmRough.length).toBeGreaterThan(4);
    expect(rightArmRough.length).toBeGreaterThan(4);
    const firstRightIdx = roughPasses.indexOf(rightArmRough[0]!);
    const lastLeftIdx = roughPasses.indexOf(leftArmRough.at(-1)!);
    const firstLeftIdx = roughPasses.indexOf(leftArmRough[0]!);
    const lastRightIdx = roughPasses.indexOf(rightArmRough.at(-1)!);
    expect(lastLeftIdx < firstRightIdx || lastRightIdx < firstLeftIdx).toBe(true);

    const code = toGcode(job, { stockSize: [120, 80, 16] });
    expect(() => validateFluidNCOutput(code)).not.toThrow();
    expect(checkGcodeSafety(code, { stockTop: 16, size: [120, 80], minZ: 6, toolRadius: 3 })).toEqual([]);
  });

  it('refines floor spacing iteratively on diagonal open pockets and chains multi-segment open finish walls safely', () => {
    // Angled open notch forces diagonal stepover refinement retries (coverageAttempt > 0) alongside open-wall finish chaining.
    const outline = rect(0, 0, 160, 100);
    const angledPocket: PathD = [
      { x: 30, y: -2 },
      { x: 110, y: -2 },
      { x: 135, y: 45 },
      { x: 95, y: 65 },
      { x: 45, y: 45 },
    ];
    // Add two small closed islands inside the open pocket to exercise both closed-island leads and multi-segment open wall chaining.
    const region: PathsD = [angledPocket, rect(62, 18, 72, 28).reverse(), rect(86, 22, 96, 32).reverse()];
    const job = camPart(customOpenPart(outline, region, 10, 18), {
      tools: [{ number: 1, diameter: 6 }],
      stepoverFactor: 0.7,
      cutThrough: false,
      pocketWallAllowance: 0.3,
    });
    const op = job.operations[0]!;
    const finishPasses = op.passes.filter(p => p.phase === 'finish');
    expect(finishPasses.length).toBeGreaterThan(0);
    expect(finishPasses.every(p => p.materialSide === 'right')).toBe(true);
    expect(hasDiagonalFinishDescent(op.passes)).toBe(false);
    expect(job.stockSummary!.retractedLinks).toBe(0);

    const floorMoves = readGcode(toGcode(job, { stockSize: [160, 100, 18] })).filter(
      m => !m.rapid && Math.abs(m.from[2] - 10) < 0.001 && Math.abs(m.to[2] - 10) < 0.001
    );
    for (const [tx, ty] of [
      [55, 25],
      [80, 42],
      [110, 35],
    ]) {
      expect(Math.min(...floorMoves.map(m => distPointSeg(tx!, ty!, m.from[0], m.from[1], m.to[0], m.to[1])))).toBeLessThanOrEqual(3.01);
    }

    const code = toGcode(job, { stockSize: [160, 100, 18] });
    expect(() => validateFluidNCOutput(code)).not.toThrow();
    expect(checkGcodeSafety(code, { stockTop: 18, size: [160, 100], minZ: 10, toolRadius: 3 })).toEqual([]);
  });

  it('rampAlong returns directly along multi-segment and single-segment legs without backtracking to leg end', () => {
    // 1) Multi-segment leg stopping mid-segment on reverse traversal (400x12x9 rabbet): never backtracks out to leg[leg.length - 1].
    const multiSegJob = camPart(rabbet(12, 9), { tools: [{ number: 1, diameter: 6 }], cutThrough: false });
    const multiRampPasses = multiSegJob.operations[0]!.passes.filter(p => p.roles?.includes('ramp'));
    expect(multiRampPasses).toHaveLength(3);
    for (const pass of multiRampPasses) {
      const rampEndIdx = pass.roles!.lastIndexOf('ramp');
      const at = pass.pts[rampEndIdx]!;
      // Return from `at` toward line[0] (around X=438.023) moves monotonically toward line[0] without backtracking to X=408.972.
      let returnLen = 0;
      let prev = at;
      let reachedStart = false;
      for (let i = rampEndIdx + 1; i < pass.pts.length; i++) {
        const cur = pass.pts[i]!;
        returnLen += Math.hypot(cur[0] - prev[0], cur[1] - prev[1]);
        expect(cur[0]).toBeGreaterThanOrEqual(at[0] - 1e-6);
        prev = cur;
        if (Math.hypot(cur[0] - pass.pts[0]![0], cur[1] - pass.pts[0]![1]) < 0.05) {
          reachedStart = true;
          break;
        }
      }
      expect(reachedStart).toBe(true);
      expect(returnLen).toBeLessThan(5);
    }
    const multiCode = toGcode(multiSegJob, { stockSize: [500, 100, 18] });
    expect(() => validateFluidNCOutput(multiCode)).not.toThrow();
    expect(checkGcodeSafety(multiCode, { stockTop: 18, size: [500, 100], minZ: 9, toolRadius: 3 })).toEqual([]);
    expect(multiSegJob.stockSummary!.retractedLinks).toBe(0);

    // 2) Single-segment (2-point) straight leg stopping mid-segment on a 2-point horizontal row (no backtrack to leg[1]).
    const straightOutline = rect(0, 0, 100, 60);
    const straightComp = [rect(-4, -4, 104, 8)];
    const straightWalls = [rect(-20, 8, 120, 60)];
    const straightPasses = openPocketPasses(
      straightComp,
      straightWalls,
      [straightOutline],
      18,
      15,
      { number: 1, diameter: 6 },
      { ...DEFAULT_SETTINGS, maxStepdown: 1.5 },
      { x: 0, y: 0 }
    );
    const straightRampPass = straightPasses.find(p => p.pts.some((pt, i) => i > 0 && pt[2] < p.pts[i - 1]![2] - 1e-6))!;
    expect(straightRampPass).toBeDefined();
    // On a 2-point leg, once z reaches targetZ mid-segment, the next vertex returns directly to line[0] (matching pts[0] XY).
    const targetZ = straightRampPass.pts.at(-1)![2];
    const firstAtFloorIdx = straightRampPass.pts.findIndex(pt => Math.abs(pt[2] - targetZ) < 1e-6);
    expect(firstAtFloorIdx).toBeGreaterThan(0);
    const sAt = straightRampPass.pts[firstAtFloorIdx]!;
    const sStart = straightRampPass.pts[0]!;
    const nextAfterRamp = straightRampPass.pts[firstAtFloorIdx + 1]!;
    expect(Math.hypot(sAt[0] - sStart[0], sAt[1] - sStart[1])).toBeGreaterThan(1);
    expect(Math.hypot(nextAfterRamp[0] - sStart[0], nextAfterRamp[1] - sStart[1])).toBeLessThan(1e-6);
  });

  it('uses <= 10 mm 1-waypoint local corner-detour stay-down around stepped corners while retracting > 10 mm links', () => {
    // Stepped open pocket with a narrow 7 mm mouth (x=39..46, y=0..7.5) leading into an 8 mm upper bay (x=46..60, y=0.5..8.5):
    // straight bridges from row 0 in the upper bay to row 1 in the mouth clip the (46, 0.5) wall corner,
    // while <= 10 mm 1-waypoint corner detours stay certified with retractedLinks === 0, and > 10 mm links retract.
    const outline = rect(0, 0, 100, 60);
    const steppedPocket: PathsD = union([rect(37, 0, 42.5, 6)], [rect(42.5, 0.2, 58, 7.2)]);
    const part = customOpenPart(outline, steppedPocket, 12, 18);
    const job = camPart(part, {
      cutThrough: false,
      pocketWallAllowance: 0.2,
    });
    const op = job.operations[0]!;
    const certified = certifyStockLinks(job, { plungeFeed: DEFAULT_SETTINGS.plungeFeed });
    expect(certified.retractedLinks).toBe(0);
    expect(job.stockSummary!.retractedLinks).toBe(0);
    const linkOnlyPasses = op.passes.filter(p => p.roles?.every(role => role === 'link'));
    expect(linkOnlyPasses.length).toBeGreaterThan(0);
    for (const lp of linkOnlyPasses) {
      expect(lp.link).toBe('direct');
      expect(lp.clearLink).toBe(true);
    }
    // Verify a non-collinear 1-waypoint corner detour (bending around the (42.5, 0.2) corner) was taken.
    const roughBridgeVectors = op.passes
      .filter(p => p.phase === 'rough' && p.cuttingTransition && p.clearLink)
      .map(p => ({
        from: p.cuttingTransition!.from,
        to: p.cuttingTransition!.to,
      }));
    const hasCornerDetourTurn = roughBridgeVectors.some((a, i) => {
      const b = roughBridgeVectors[i + 1];
      if (!b || Math.hypot(a.to[0] - b.from[0], a.to[1] - b.from[1]) > 1e-6) return false;
      const ux = a.to[0] - a.from[0],
        uy = a.to[1] - a.from[1];
      const vx = b.to[0] - b.from[0],
        vy = b.to[1] - b.from[1];
      const cross = Math.abs(ux * vy - uy * vx);
      const norm = Math.hypot(ux, uy) * Math.hypot(vx, vy);
      return norm > 1e-6 && cross / norm > 0.3;
    });
    expect(hasCornerDetourTurn).toBe(true);
    // Roughing keeps only 1 retract per Z level (4 total), zero inter-row retracts.
    expect(op.passes.filter(p => p.phase === 'rough' && p.link === 'retract')).toHaveLength(4);

    // Every direct cuttingTransition respects the immersion and feed cap.
    const budget = job.accuracy!.budget;
    const deviation = budget.fitting + budget.outputRounding + budget.controllerRounding;
    const endpointDeviation = budget.outputRounding + budget.controllerRounding;
    for (const pass of op.passes) {
      const tr = pass.cuttingTransition;
      if (!tr || pass.link !== 'direct') continue;
      expect(Math.hypot(tr.to[0] - tr.from[0], tr.to[1] - tr.from[1]) + 2 * endpointDeviation).toBeLessThanOrEqual(2.4);
      expect(tr.to[2]).toBe(tr.from[2]);
      expect(pass.feeds[1]! * (6 + 2 * deviation)).toBeLessThanOrEqual(DEFAULT_SETTINGS.feed * 2.4);
    }

    const code = toGcode(job, { stockSize: [100, 60, 18] });
    expect(() => validateFluidNCOutput(code)).not.toThrow();
    expect(checkGcodeSafety(code, { stockTop: 18, size: [100, 60], minZ: 12, toolRadius: 3 })).toEqual([]);

    // Wide open rabbet (> 10 mm return across waste) still retracts between Z levels.
    const wideJob = camPart(rabbet(12, 9), { tools: [{ number: 1, diameter: 6 }], cutThrough: false });
    const wideRoughRetracts = wideJob.operations[0]!.passes.filter(p => p.phase === 'rough' && p.link === 'retract');
    expect(wideRoughRetracts.length).toBe(3);
  });
});
