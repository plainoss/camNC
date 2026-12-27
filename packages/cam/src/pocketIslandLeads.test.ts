import { describe, expect, it } from 'vitest';
import { generateMachiningCase, readMachiningCases } from '../test/machining-cases/build';
import { metrics, readGcode } from './analyze';
import type { PartFeatures } from './features';
import { toGcode } from './gcode';
import { difference, distPointSeg, polyArea, type PathD, type PathsD } from './geom';
import { programStatistics } from './programStatistics';
import { checkGcodeSafety } from './safety';
import { certifyStockLinks } from './stockPlan';
import { estimateProgramTime, LOWRIDER_V4_REFERENCE_PROFILE } from './timing';
import { camPart, DEFAULT_SETTINGS } from './toolpaths';

const rect = (x0: number, y0: number, x1: number, y1: number): PathD => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

function pocketPart(outline: PathD, region: PathsD, floorZ: number, thickness = 10): PartFeatures {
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

describe('closed and island pocket stay-down wall leads', () => {
  it('pocket-island pairs inner and wall loops into direct tangent leads with fewer retracts and blocks', () => {
    const source = readMachiningCases().find(entry => entry.input.id === 'pocket-island')!;
    const { cam, programs } = generateMachiningCase(source.input);
    const program = programs[0]!;
    const op = program.cam.operations[0]!;
    const wallPasses = op.passes.filter(pass => pass.roles?.includes('lead-in') && pass.roles?.includes('lead-out'));
    expect(wallPasses).toHaveLength(4);
    for (const pass of wallPasses) {
      expect(pass.link).toBe('direct');
      expect(pass.clearLink).toBe(true);
    }

    const perPassRetracts = op.passes.filter(pass => pass.link === 'retract').length;
    expect(perPassRetracts).toBeLessThanOrEqual(6);
    expect(perPassRetracts).toBeLessThan(10);

    const stats = programStatistics(program.gcode);
    const timing = estimateProgramTime(program.gcode, LOWRIDER_V4_REFERENCE_PROFILE);
    expect(stats.executableBlocks).toBeLessThan(380);
    expect(stats.bytes).toBeLessThan(8683);
    expect(timing.estimatedAutomaticSeconds).toBeLessThan(95);

    expect(cam.stockSummary!.retractedLinks).toBe(0);
    expect(
      certifyStockLinks(program.cam, { plungeFeed: source.input.settings.plungeFeed ?? DEFAULT_SETTINGS.plungeFeed }).retractedLinks
    ).toBe(0);
    expect(
      checkGcodeSafety(program.gcode, {
        stockTop: program.cam.stockTop,
        size: [source.input.stockSize[0], source.input.stockSize[1]],
        minZ: source.input.expected.minimumZ,
        toolRadius: op.tool.diameter / 2,
      })
    ).toEqual([]);
  });

  it.each([
    {
      name: 'island',
      size: [120, 100] as [number, number],
      region: [rect(10, 10, 110, 90), [...rect(40, 35, 80, 65)].reverse()],
      islands: [rect(40, 35, 80, 65)],
      maxRetractsNoAllow: 34,
      maxRetractsAllow: 38,
    },
    {
      name: '2islands',
      size: [160, 100] as [number, number],
      region: [rect(10, 10, 150, 90), [...rect(30, 35, 65, 65)].reverse(), [...rect(95, 35, 130, 65)].reverse()],
      islands: [rect(30, 35, 65, 65), rect(95, 35, 130, 65)],
      maxRetractsNoAllow: 48,
      maxRetractsAllow: 50,
    },
  ])('$name stays down across concentric island/outer rings and fires wall leads', tc => {
    const outline = rect(0, 0, tc.size[0], tc.size[1]);
    const features = pocketPart(outline, tc.region, 4, 10);
    for (const allow of [0, 0.2]) {
      const cam = camPart(features, { cutThrough: false, pocketWallAllowance: allow });
      const op = cam.operations[0]!;
      const retracts = op.passes.filter(pass => pass.link === 'retract').length;
      const wallLeads = op.passes.filter(pass => pass.roles?.includes('lead-in') && pass.roles?.includes('lead-out'));
      expect(wallLeads.length).toBeGreaterThanOrEqual(4);
      expect(retracts).toBeLessThanOrEqual(allow === 0 ? tc.maxRetractsNoAllow : tc.maxRetractsAllow);
      expect(cam.stockSummary!.retractedLinks).toBe(0);
      expect(certifyStockLinks(cam, { plungeFeed: DEFAULT_SETTINGS.plungeFeed }).retractedLinks).toBe(0);

      const gcode = toGcode(cam, { stockSize: [tc.size[0], tc.size[1], 10] });
      expect(
        checkGcodeSafety(gcode, {
          stockTop: cam.stockTop,
          size: tc.size,
          minZ: 0,
          toolRadius: op.tool.diameter / 2,
        })
      ).toEqual([]);
      const jobMetrics = metrics(readGcode(gcode), cam.stockTop);
      expect(jobMetrics.plunges).toBe(retracts);

      const cuts = readGcode(gcode).filter(move => !move.rapid && Math.min(move.from[2], move.to[2]) < cam.stockTop - 1e-6);
      const radius = op.tool.diameter / 2;
      for (const island of tc.islands) {
        for (const move of cuts) {
          for (let i = 0; i < island.length; i++) {
            const a = island[i]!;
            const b = island[(i + 1) % island.length]!;
            expect(distPointSeg(move.from[0], move.from[1], a.x, a.y, b.x, b.y)).toBeGreaterThanOrEqual(radius - 0.05);
            expect(distPointSeg(move.to[0], move.to[1], a.x, a.y, b.x, b.y)).toBeGreaterThanOrEqual(radius - 0.05);
          }
        }
      }
    }
  });
});
