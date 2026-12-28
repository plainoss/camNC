import { areaD } from 'clipper2-ts';
import { describe, expect, it } from 'vitest';
import { extractFeatures } from './features';
import { readStep } from './fixtures';
import { bounds2, type Mesh, type PathD } from './geom';
import { detectFlat, loadStep } from './import';

const rect = (x0: number, y0: number, x1: number, y1: number): PathD => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

function horizontalMesh(patches: { shape: PathD; z: number }[]): Mesh {
  const positions: number[] = [];
  const indices: number[] = [];
  for (const { shape, z } of patches) {
    const base = positions.length / 3;
    positions.push(...shape.flatMap(p => [p.x, p.y, z]));
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { positions: new Float64Array(positions), indices: new Uint32Array(indices), faceRanges: [] };
}

const fmtB = (b: ReturnType<typeof bounds2>) => `[${b.minX.toFixed(2)},${b.minY.toFixed(2)}]-[${b.maxX.toFixed(2)},${b.maxY.toFixed(2)}]`;

async function analyze(file: string) {
  const { bodies } = await loadStep(readStep(file));
  return bodies.map(b => {
    const part = detectFlat(b);
    const t0 = performance.now();
    const f = extractFeatures(part.mesh, part.thickness);
    const ms = performance.now() - t0;
    console.log(
      `${file} / ${part.name}: ${ms.toFixed(0)}ms levels ${f.levels.map(l => `${l.z}(${l.area.toFixed(0)})`).join(' ')} ` +
        `outlines ${f.outlines.length} (${f.outlines.map(o => o.length).join(',')} pts) holes ${f.throughHoles.length} sloped ${f.slopedArea.toFixed(0)}mm²` +
        (f.bottomFaces.length ? ` BOTTOM ${f.bottomFaces.map(b => `${b.z}(${b.area.toFixed(0)})`).join(' ')}` : '')
    );
    for (const p of f.pockets)
      console.log(
        `   pocket z=${p.floorZ} area ${p.area.toFixed(0)}mm² in ${p.strictRegion.length} loops, strict ${p.strictRegion.map(r => fmtB(bounds2([r]))).join(' ')}`
      );
    return { part, f };
  });
}

describe('spike 2: 2.5D features', () => {
  it('kinderregal: mortises at 3.8 + rabbet at 3.5 on the sides, rabbet on top/bottom shelves, plain back', async () => {
    const res = await analyze('kinderregal eiche');
    const byName = Object.fromEntries(res.map(r => [r.part.name, r.f]));
    expect(byName.left!.pockets.map(p => p.floorZ)).toEqual([3.8, 3.5]);
    expect(byName.right!.pockets.map(p => p.floorZ)).toEqual([3.8, 3.5]);
    expect(byName.left!.pockets[0]!.strictRegion).toHaveLength(10);
    expect(byName['Part 1']!.pockets.map(p => p.floorZ)).toEqual([3.5]);
    expect(byName['Part 2']!.pockets).toHaveLength(0);
    expect(byName.back!.pockets).toHaveLength(0);
    for (const r of res) {
      expect(r.f.outlines).toHaveLength(1);
      expect(r.f.bottomFaces).toHaveLength(0);
    }
  });

  it('besteckkasten: reports bottom-side features', async () => {
    const res = await analyze('besteckkasten');
    expect(res.some(r => r.f.bottomFaces.length > 0)).toBe(true);
  });

  it('messerblock klein: curved knife slots are not 2.5D and get flagged before feature extraction', async () => {
    // 350k triangles; extracting features from it takes ~30s, which is why the app should stop at this check.
    const { bodies } = await loadStep(readStep('messerblock klein'));
    const part = detectFlat(bodies[0]!);
    expect(part.prismaticRatio).toBeLessThan(0.9);
    expect(part.slopedShare).toBeGreaterThan(0.05);
  });

  it('drops standalone < 0.5 mm² boundary slivers from strictRegion while preserving < 0.5 mm² boss holes inside larger pockets', () => {
    // Main pocket at z=8: [10..30, 10..30] minus a 0.5x0.5 (0.25 mm²) boss island at [19.75..20.25, 19.75..20.25] (z=12).
    // Adjacent 0.4 mm² pocket patch at [30.015..30.415, 10..11] separated by a 0.015 mm wide isolated top strip [30..30.015, 10..11] (z=12),
    // framed by z=10 shoulders at y=9.9..10 and y=11..11.1 so the z=12 strip stays isolated from the top frame while `higher` still includes all surrounding levels:
    // cleanRegion(..., 0.01, 0.5) bridges the 0.015 mm gap and merges the 0.4 mm² patch with the main pocket,
    // then subtracting `higher` splits the 0.4 mm² sliver back off; post-difference component filtering must drop it.
    const topFrame = [
      rect(0, 0, 50, 9.9),
      rect(0, 30, 50, 40),
      rect(0, 9.9, 10, 30),
      rect(30.415, 9.9, 50, 30),
      rect(10, 9.9, 30, 10),
      rect(30, 11.1, 30.415, 30),
    ];
    const stepShoulders = [rect(30, 9.9, 30.415, 10), rect(30, 11, 30.415, 11.1)];
    const boss = rect(19.75, 19.75, 20.25, 20.25);
    const bridge = rect(30, 10, 30.015, 11);
    const mainPocket = [rect(10, 10, 30, 19.75), rect(10, 20.25, 30, 30), rect(10, 19.75, 19.75, 20.25), rect(20.25, 19.75, 30, 20.25)];
    const sliverPatch = rect(30.015, 10, 30.415, 11);
    const mesh = horizontalMesh([
      ...[...topFrame, boss, bridge].map(shape => ({ shape, z: 12 })),
      ...stepShoulders.map(shape => ({ shape, z: 10 })),
      ...[...mainPocket, sliverPatch].map(shape => ({ shape, z: 8 })),
    ]);

    const f = extractFeatures(mesh, 12);
    const pocketAt8 = f.pockets.find(p => Math.abs(p.floorZ - 8) < 1e-4)!;
    expect(pocketAt8).toBeDefined();
    const strict = pocketAt8.strictRegion;
    const outers = strict.filter(p => areaD(p) > 0);
    const holes = strict.filter(p => areaD(p) < 0);
    // Standalone 0.4 mm² sliver outer is dropped, leaving only the main pocket outer and its 0.25 mm² boss hole.
    expect(outers).toHaveLength(1);
    expect(areaD(outers[0]!)).toBeCloseTo(400, 1);
    expect(holes).toHaveLength(1);
    expect(Math.abs(areaD(holes[0]!))).toBeCloseTo(0.25, 3);
  });
});
