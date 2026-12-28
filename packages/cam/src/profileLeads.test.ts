import { describe, expect, it } from 'vitest';
import { readGcode } from './analyze';
import { geometryTolerances, planAccuracy } from './accuracy';
import { camBoard, splitByBit, type BoardSpec } from './board';
import type { PartFeatures } from './features';
import { postProgram, toGcode, validateFluidNCOutput } from './gcode';
import { distPointSeg, offset } from './geom';
import { offsetToleranceFor } from './passPlanning';
import { buildProfileLeads } from './profileLeads';
import { checkGcodeSafety } from './safety';
import { certifyStockLinks } from './stockPlan';
import { camPart, DEFAULT_SETTINGS, DEFAULT_TABS, profileOperation, type PartCam, type Tool } from './toolpaths';

const rect = (x0: number, y0: number, x1: number, y1: number) => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

const circle = (cx: number, cy: number, d: number, segments = 96) =>
  Array.from({ length: segments }, (_, i) => ({
    x: cx + (d / 2) * Math.cos((i / segments) * 2 * Math.PI),
    y: cy + (d / 2) * Math.sin((i / segments) * 2 * Math.PI),
  }));

const partWithHole = (hole: { x: number; y: number }[], thickness = 12): PartFeatures => ({
  thickness,
  footprint: [rect(0, 0, 200, 140), [...hole].reverse()],
  outlines: [rect(0, 0, 200, 140)],
  throughHoles: [hole],
  levels: [{ z: thickness, region: [rect(0, 0, 200, 140)], area: 28000 }],
  pockets: [],
  bottomFaces: [],
  slopedArea: 0,
});

const boardWithHole = (hole: { x: number; y: number }[], thickness = 12): BoardSpec => ({
  id: 'b1',
  name: 'Board',
  w: 220,
  h: 160,
  thickness,
  holdDown: 'none',
  clearHoles: true,
  parts: [
    {
      id: 'p1',
      name: 'P',
      features: partWithHole(hole, thickness),
      size: [200, 140, thickness],
      x: 10,
      y: 10,
      rotated: false,
      holes: { 0: 'clear' },
    },
  ],
});

const bit: Tool = { ...DEFAULT_SETTINGS.tools[0]!, diameter: 3.175 };

describe('profile tangent arc lead-in / lead-out and cleared-air plunges', () => {
  it('emits tangent G2/G3 lead-in/out arcs and cleared-air plunges for a cleared 50 mm circular hole', () => {
    const hole = circle(100, 70, 50);
    const cam = camBoard(boardWithHole(hole), { tools: [bit] });
    const holeOp = cam.operations.find(o => o.name === 'P: Hole 1')!;
    expect(holeOp).toBeDefined();
    expect(holeOp.passes.length).toBeGreaterThanOrEqual(8);

    // Every pass plunges in cleared air (never ramps onto the finished wall).
    expect(holeOp.passes.every(p => p.entry !== 'ramp')).toBe(true);
    expect(holeOp.passes.some(p => p.roles?.includes('lead-in'))).toBe(true);
    expect(holeOp.passes.some(p => p.roles?.includes('lead-out'))).toBe(true);

    // Consecutive rough depth drops use direct link + vertical plunge; rough -> finish retracts when leadStart shifts.
    const roughPasses = holeOp.passes.filter(p => p.phase === 'rough');
    const finishPasses = holeOp.passes.filter(p => p.phase === 'finish');
    expect(roughPasses.length).toBeGreaterThan(1);
    expect(roughPasses[0]!.link).toBe('retract');
    expect(roughPasses[0]!.entry).toBe('plunge');
    expect(roughPasses[0]!.roles?.[0]).toBe('plunge');
    for (let i = 1; i < roughPasses.length; i++) {
      expect(roughPasses[i]!.link).toBe('direct');
      expect(roughPasses[i]!.entry).toBeUndefined();
      expect(roughPasses[i]!.roles?.[0]).toBe('link');
      expect(roughPasses[i]!.roles?.[1]).toBe('plunge');
      expect(roughPasses[i]!.pts[0]!.slice(0, 2)).toEqual(roughPasses[0]!.pts[0]!.slice(0, 2));
    }
    expect(finishPasses).toHaveLength(1);
    expect(finishPasses[0]!.link).toBe('retract');
    expect(finishPasses[0]!.entry).toBe('plunge');

    // Plunge point stays strictly inside clearedCenters (radius 25 - 2*r - 2*pathTol - offTol).
    const r = bit.diameter / 2;
    const { budget } = planAccuracy(DEFAULT_SETTINGS.geometryTolerance, DEFAULT_SETTINGS.sourceTolerance);
    const pathTolerance = budget.fitting + budget.outputRounding + budget.controllerRounding;
    const plungePt = finishPasses[0]!.pts[0]!;
    expect(Math.hypot(plungePt[0] - 110, plungePt[1] - 80)).toBeLessThanOrEqual(25 - 2 * r - 2 * pathTolerance);

    // Stock certification (already run by camBoard/finalizePlan) and G-code arcs, FluidNC validation, and safety checks all pass.
    expect(cam.stockSummary?.retractedLinks).toBe(0);
    const certified = certifyStockLinks(cam, {
      plungeFeed: DEFAULT_SETTINGS.plungeFeed,
      footprint: cam.stockFootprint,
      tolerance: cam.accuracy?.budget.offset,
      pathTolerance,
      endpointTolerance: (cam.accuracy?.budget.outputRounding ?? 0) + (cam.accuracy?.budget.controllerRounding ?? 0),
    });
    expect(certified.retractedLinks).toBe(0);

    for (const prog of splitByBit(cam)) {
      const { gcode } = postProgram(prog);
      validateFluidNCOutput(gcode);
      expect(checkGcodeSafety(gcode, { stockTop: cam.stockTop, size: [220, 160], minZ: -0.3, toolRadius: r })).toEqual([]);
      const holeSection = gcode.split('(OP ')[2]!;
      expect(holeSection).toMatch(/^G[23] X/m);
      // Both lead-in and lead-out emit tangent G2/G3 arcs (radius <= r = 1.5875; lead-out may omit modal G2/G3 after a matching arc contour).
      const smallArcs = [...holeSection.matchAll(/^(?:G[23] )?X.*?I(-?\d+(?:\.\d+)?) J(-?\d+(?:\.\d+)?)/gm)].filter(
        m => Math.hypot(Number(m[1]), Number(m[2])) <= r + 0.05
      );
      expect(smallArcs.length).toBeGreaterThanOrEqual(holeOp.passes.length * 2);
    }
  });

  it('emits tangent G2/G3 lead-in/out arcs and cleared-air plunges for a cleared rectangular pocket-hole', () => {
    const hole = rect(60, 40, 130, 90);
    const cam = camBoard(boardWithHole(hole), { tools: [bit] });
    const holeOp = cam.operations.find(o => o.name === 'P: Hole 1')!;
    expect(holeOp.passes.every(p => p.entry !== 'ramp')).toBe(true);
    expect(holeOp.passes.some(p => p.roles?.includes('lead-in'))).toBe(true);
    expect(holeOp.passes.some(p => p.roles?.includes('lead-out'))).toBe(true);

    const r = bit.diameter / 2;
    const { budget } = planAccuracy(DEFAULT_SETTINGS.geometryTolerance, DEFAULT_SETTINGS.sourceTolerance);
    const pathTolerance = budget.fitting + budget.outputRounding + budget.controllerRounding;
    const offsetTolerance = offsetToleranceFor(DEFAULT_SETTINGS);
    const finishPass = holeOp.passes.find(p => p.phase === 'finish')!;
    const plungePt = finishPass.pts[0]!;
    // In board coords: hole spans x=[70, 140], y=[50, 100]. Plunge disk must stay >= 2*r + 2*pathTol + offTol inside.
    const clearance = 2 * r + 2 * pathTolerance + offsetTolerance;
    expect(plungePt[0]).toBeGreaterThanOrEqual(70 + clearance - 1e-6);
    expect(plungePt[0]).toBeLessThanOrEqual(140 - clearance + 1e-6);
    expect(plungePt[1]).toBeGreaterThanOrEqual(50 + clearance - 1e-6);
    expect(plungePt[1]).toBeLessThanOrEqual(100 - clearance + 1e-6);

    expect(cam.stockSummary?.retractedLinks).toBe(0);
    const certified = certifyStockLinks(cam, {
      plungeFeed: DEFAULT_SETTINGS.plungeFeed,
      footprint: cam.stockFootprint,
      tolerance: cam.accuracy?.budget.offset,
      pathTolerance,
      endpointTolerance: (cam.accuracy?.budget.outputRounding ?? 0) + (cam.accuracy?.budget.controllerRounding ?? 0),
    });
    expect(certified.retractedLinks).toBe(0);

    const { gcode } = postProgram(cam);
    validateFluidNCOutput(gcode);
    expect(checkGcodeSafety(gcode, { stockTop: cam.stockTop, size: [220, 160], minZ: -0.3, toolRadius: r })).toEqual([]);
    const holeSection = gcode.split('(OP ')[2]!;
    const arcLines = holeSection.match(/^G[23] X/gm) ?? [];
    expect(arcLines.length).toBeGreaterThanOrEqual(holeOp.passes.length * 2);
  });

  it('falls back cleanly to ramp/plunge on a narrow cleared hole without throwing or gouging', () => {
    const narrowSlot = rect(80, 50, 120, 56); // 6 mm wide slot with 3.175 mm bit -> clearedCenters empty
    const r = bit.diameter / 2;
    const tol = offsetToleranceFor(DEFAULT_SETTINGS);
    const clearedInterior = offset(offset([narrowSlot], -r, tol), 0, tol);
    const op = profileOperation('Narrow Hole', narrowSlot, 12, bit, DEFAULT_SETTINGS, true, { clearedInterior });
    expect(op.passes.length).toBeGreaterThan(1);
    expect(op.passes.some(p => p.roles?.includes('lead-in'))).toBe(false);
    expect(op.passes.some(p => p.entry === 'ramp')).toBe(true);

    const cam: PartCam = { stockTop: 12, warnings: [], operations: [op] };
    const gcode = toGcode(cam);
    validateFluidNCOutput(gcode);
    expect(checkGcodeSafety(gcode, { stockTop: 12, size: [200, 140], minZ: -0.3, toolRadius: r })).toEqual([]);
  });

  it('emits kerf-safe tangent lead-in/out on untabbed wide-leaveStock finish pass (Case B)', () => {
    const outline = rect(20, 20, 120, 80);
    const settings = {
      ...DEFAULT_SETTINGS,
      tools: [bit],
      leaveStock: 0.6,
      profileRoughBottom: -0.3,
      tabs: false as const,
    };
    const op = profileOperation('Wide Kerf Outline', outline, 12, bit, settings, false);
    const finishPasses = op.passes.filter(p => p.phase === 'finish');
    expect(finishPasses).toHaveLength(1);
    const fin = finishPasses[0]!;
    expect(fin.link).toBe('retract');
    expect(fin.entry).toBe('plunge');
    expect(fin.roles).toContain('lead-in');
    expect(fin.roles).toContain('lead-out');

    // LeadStart plunges on the rough-cleared kerf centerline (offset by r + leaveStock = 2.1875 outside rect).
    const r = bit.diameter / 2;
    const plunge = fin.pts[0]!;
    const distToPartWall = Math.min(
      Math.abs(plunge[0] - 20),
      Math.abs(plunge[0] - 120),
      Math.abs(plunge[1] - 20),
      Math.abs(plunge[1] - 80)
    );
    expect(distToPartWall).toBeCloseTo(r + 0.6, 2);

    // No motion inside the finished part rectangle [20, 20]..[120, 80].
    for (const q of fin.pts) {
      const dx = Math.max(20 - q[0], 0, q[0] - 120);
      const dy = Math.max(20 - q[1], 0, q[1] - 80);
      expect(Math.hypot(dx, dy)).toBeGreaterThanOrEqual(r - 0.02);
    }

    const cam: PartCam = { stockTop: 12, warnings: [], operations: [op] };
    const certified = certifyStockLinks(cam, { plungeFeed: settings.plungeFeed });
    expect(certified.retractedLinks).toBe(0);

    const gcode = toGcode(cam);
    validateFluidNCOutput(gcode);
    expect(checkGcodeSafety(gcode, { stockTop: 12, size: [150, 110], minZ: -0.3, toolRadius: r })).toEqual([]);
    expect(gcode).toMatch(/^G[23] X/m);
    const moves = readGcode(gcode);
    expect(moves.length).toBeGreaterThan(0);
  });

  it('skips Case B tangent leads when tabs are active, finishTop > floorZ, leaveStock < 0.4, or leaveStock > r', () => {
    const outline = rect(20, 20, 120, 80);
    const cases = [
      { ...DEFAULT_SETTINGS, leaveStock: 0.6, profileRoughBottom: -0.3, tabs: DEFAULT_TABS },
      { ...DEFAULT_SETTINGS, leaveStock: 0.6, profileRoughBottom: 1, tabs: false as const },
      { ...DEFAULT_SETTINGS, leaveStock: 0.39, profileRoughBottom: -0.3, tabs: false as const },
      { ...DEFAULT_SETTINGS, leaveStock: 2.0, profileRoughBottom: -0.3, tabs: false as const },
    ];
    for (const s of cases) {
      const op = profileOperation('Fallback Outline', outline, 12, bit, s, false);
      expect(op.passes.some(p => p.roles?.includes('lead-in'))).toBe(false);
      expect(op.passes.some(p => p.roles?.includes('lead-out'))).toBe(false);
    }
  });

  it('respects tab keep-out intervals when selecting a lead-in/out segment', () => {
    const loop = rect(0, 0, 100, 40);
    const r = bit.diameter / 2;
    const clearedInterior = [rect(-10, -10, 110, 50)];
    const tol = offsetToleranceFor(DEFAULT_SETTINGS);
    const { budget } = planAccuracy(DEFAULT_SETTINGS.geometryTolerance, DEFAULT_SETTINGS.sourceTolerance);
    const pathTolerance = budget.fitting + budget.outputRounding + budget.controllerRounding;
    const leadTolerance = geometryTolerances(DEFAULT_SETTINGS.geometryTolerance, DEFAULT_SETTINGS.sourceTolerance).lead;

    // Place tabs on both long horizontal edges (y=0 and y=40), forcing selection onto a vertical edge (x=0 or x=100).
    const geom = buildProfileLeads({
      loop,
      toolRadius: r,
      offsetTolerance: tol,
      pathTolerance,
      leadTolerance,
      clearedInterior,
      inside: false,
      tabs: {
        centers: [
          { x: 50, y: 0 },
          { x: 50, y: 40 },
        ],
        tabWidth: 10,
      },
    });
    expect(geom).toBeDefined();
    expect(distPointSeg(geom!.entryPoint.x, geom!.entryPoint.y, 0, 0, 100, 0)).toBeGreaterThan(r + 5);
    expect(distPointSeg(geom!.entryPoint.x, geom!.entryPoint.y, 0, 40, 100, 40)).toBeGreaterThan(r + 5);
  });

  it('preserves 6-arg profileOperation and camPart behavior when holes are not cleared', () => {
    const hole = circle(100, 70, 50);
    const cam = camPart(partWithHole(hole), { tools: [bit] });
    const holeOp = cam.operations.find(o => o.name === 'Hole 1')!;
    expect(holeOp.passes.some(p => p.roles?.includes('lead-in'))).toBe(false);
    expect(holeOp.passes.some(p => p.entry === 'ramp')).toBe(true);
  });

  it('emits cleared-air tangent lead-in/out on both rough and finish passes under conventional milling (climb: false)', () => {
    for (const diameter of [16, 30]) {
      const hole = circle(100, 70, diameter);
      const camClimb = camBoard(boardWithHole(hole, 18), { tools: [bit], climb: true });
      const camConv = camBoard(boardWithHole(hole, 18), { tools: [bit], climb: false });
      const climbHole = camClimb.operations.find(o => o.name === 'P: Hole 1')!;
      const convHole = camConv.operations.find(o => o.name === 'P: Hole 1')!;

      expect(convHole.passes.length).toBe(climbHole.passes.length);
      expect(convHole.passes.every(p => p.entry !== 'ramp')).toBe(true);
      const roughPasses = convHole.passes.filter(p => p.phase === 'rough');
      const finishPasses = convHole.passes.filter(p => p.phase === 'finish');
      expect(roughPasses.length).toBeGreaterThan(1);
      expect(roughPasses.every(p => p.roles?.includes('lead-in') && p.roles?.includes('lead-out'))).toBe(true);
      expect(finishPasses).toHaveLength(1);
      expect(finishPasses[0]!.roles).toContain('lead-in');
      expect(finishPasses[0]!.roles).toContain('lead-out');

      const r = bit.diameter / 2;
      const { budget } = planAccuracy(DEFAULT_SETTINGS.geometryTolerance, DEFAULT_SETTINGS.sourceTolerance);
      const pathTolerance = budget.fitting + budget.outputRounding + budget.controllerRounding;
      const certified = certifyStockLinks(camConv, {
        plungeFeed: DEFAULT_SETTINGS.plungeFeed,
        footprint: camConv.stockFootprint,
        tolerance: camConv.accuracy?.budget.offset,
        pathTolerance,
        endpointTolerance: (camConv.accuracy?.budget.outputRounding ?? 0) + (camConv.accuracy?.budget.controllerRounding ?? 0),
      });
      expect(certified.retractedLinks).toBe(0);

      for (const prog of splitByBit(camConv)) {
        const { gcode } = postProgram(prog);
        validateFluidNCOutput(gcode);
        expect(checkGcodeSafety(gcode, { stockTop: camConv.stockTop, size: [220, 160], minZ: -0.3, toolRadius: r })).toEqual([]);
      }
    }
  });

  it('produces symmetric inward leads for CW and CCW rough loops in buildProfileLeads (inside: true)', () => {
    const r = bit.diameter / 2;
    const tol = offsetToleranceFor(DEFAULT_SETTINGS);
    const { budget } = planAccuracy(DEFAULT_SETTINGS.geometryTolerance, DEFAULT_SETTINGS.sourceTolerance);
    const pathTolerance = budget.fitting + budget.outputRounding + budget.controllerRounding;
    const leadTolerance = geometryTolerances(DEFAULT_SETTINGS.geometryTolerance, DEFAULT_SETTINGS.sourceTolerance).lead;

    const clearedInterior = [rect(r, r, 60 - r, 40 - r)];
    // Rough loop sits leaveStock (0.1 mm) inside clearedInterior — both CW and CCW must still lead inward.
    const roughCCW = rect(r + 0.1, r + 0.1, 60 - r - 0.1, 40 - r - 0.1);
    const roughCW = [...roughCCW].reverse();

    const ccw = buildProfileLeads({
      loop: roughCCW,
      toolRadius: r,
      offsetTolerance: tol,
      pathTolerance,
      leadTolerance,
      clearedInterior,
      inside: true,
    });
    const cw = buildProfileLeads({
      loop: roughCW,
      toolRadius: r,
      offsetTolerance: tol,
      pathTolerance,
      leadTolerance,
      clearedInterior,
      inside: true,
    });

    expect(ccw).toBeDefined();
    expect(cw).toBeDefined();
    expect(cw!.radius).toBe(ccw!.radius);
    // Both leadStart points must lie strictly inside clearedInterior (away from the wall toward center (30, 20)).
    expect(cw!.leadStart.x).toBeGreaterThan(r + 0.1);
    expect(cw!.leadStart.x).toBeLessThan(60 - r - 0.1);
    expect(cw!.leadStart.y).toBeGreaterThan(r + 0.1);
    expect(cw!.leadStart.y).toBeLessThan(40 - r - 0.1);
  });
});
