import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Browser } from 'playwright';
import { afterAll, describe, expect, it } from 'vitest';
import { hasProbeOrZeroCommand, parseGCode, parseToolInfo } from './gcode/index';
import {
  DepthMap,
  finalPassPoints,
  metrics,
  pointsToPathDistances,
  readGcode,
  register,
  stats,
  toSvg,
  transformMoves,
  type Move,
  type Xf,
} from './analyze';
import { extractFeatures } from './features';
import { goldenGcodePath, OUT_DIR, readStep } from './fixtures';
import { checkGcodeSafety } from './safety';
import { toGcode } from './gcode';
import { detectFlat, flipPart, loadStep, type FlatPart } from './import';
import { camPart, DEFAULT_SETTINGS, DEFAULT_TABS, type CamSettings } from './toolpaths';

// STEP body -> golden setup (Part 3 is identical to Part 1). The "left" setup machines the STEP body named
// "right" and vice versa: matching them by name needs a mirror, swapped they match by a plain rotation.
const PARTS: Record<string, string> = {
  left: 'right',
  right: 'left',
  'Part 1': 'shelf top bottom',
  'Part 2': 'shelf middle',
  back: 'back',
};

const rows: string[] = [];
/** Rendering PNGs and writing comparison artifacts is opt-in (set CAM_OUT_DIR) so CI tests need no Chromium. */
const writeArtifacts = Boolean(process.env.CAM_OUT_DIR);

// One browser for every render of the file: launching Chromium for each PNG took longer than drawing it.
let browser: Promise<Browser> | undefined;
afterAll(async () => {
  await (await browser)?.close();
});

async function renderPng(svg: string, file: string) {
  if (!writeArtifacts) return;
  // Mock keychain: otherwise macOS asks for "Chromium Safe Storage" access.
  browser ??= import('playwright').then(({ chromium }) => chromium.launch({ args: ['--use-mock-keychain', '--password-store=basic'] }));
  const page = await (await browser).newPage();
  try {
    await page.setContent(`<html><body style="margin:0">${svg}</body></html>`);
    await page.locator('svg').screenshot({ path: file });
  } finally {
    await page.close();
  }
}

/** IoU of cells cut below the stock top, 1mm grid (cheap; picks among registrations of symmetric outlines). */
function cutIou(a: Move[], b: Move[], top: number) {
  const pts = a.flatMap(m => [m.from, m.to]);
  const xs = pts.map(p => p[0]),
    ys = pts.map(p => p[1]);
  const mk = () => new DepthMap(Math.min(...xs) - 5, Math.min(...ys) - 5, Math.max(...xs) + 5, Math.max(...ys) + 5, 1);
  const A = mk(),
    B = mk();
  A.sweep(a, 0.5, top - 0.01);
  B.sweep(b, 0.5, top - 0.01);
  let inter = 0,
    uni = 0;
  for (let k = 0; k < A.data.length; k++) {
    const ca = (A.data[k] ?? Infinity) < top - 0.01,
      cb = (B.data[k] ?? Infinity) < top - 0.01;
    if (ca && cb) inter++;
    if (ca || cb) uni++;
  }
  return uni ? inter / uni : 0;
}

function pocketCoverage(golden: Move[], ours: Move[], part: FlatPart, r: number) {
  const pts = golden.flatMap(m => [m.from, m.to]).filter(p => p[2] < part.thickness);
  const xs = pts.map(p => p[0]),
    ys = pts.map(p => p[1]);
  const res = 0.25;
  const mk = () => new DepthMap(Math.min(...xs) - 3, Math.min(...ys) - 3, Math.max(...xs) + 3, Math.max(...ys) + 3, res);
  const G = mk(),
    O = mk();
  G.sweep(golden, r, part.thickness - 0.01);
  O.sweep(ours, r, part.thickness - 0.01);
  const lo = DEFAULT_SETTINGS.profileRoughBottom + 0.5,
    hi = part.thickness - 0.05;
  const isPocket = (z: number) => z >= lo && z <= hi;
  let g = 0,
    both = 0,
    sameDepth = 0,
    extra = 0;
  for (let k = 0; k < G.data.length; k++) {
    const gz = G.data[k] ?? Infinity,
      oz = O.data[k] ?? Infinity;
    if (isPocket(gz)) {
      g++;
      if (oz <= hi) both++;
      if (Math.abs(oz - gz) < 0.05) sameDepth++;
    } else if (isPocket(oz) && !(gz <= hi)) extra++;
  }
  const cell = res * res;
  return { goldenArea: g * cell, coverage: g ? both / g : NaN, sameDepth: g ? sameDepth / g : NaN, extraArea: extra * cell };
}

interface CompareCase {
  /** Output file stem in OUT_DIR. */
  label: string;
  part: FlatPart;
  settings?: Partial<CamSettings>;
  /** Golden G-code file to verify parity against (omit to only generate + render ours). */
  goldenFile?: string;
}

/** Generate our G-code for a part, verify safety/parser output and golden parity, and optionally render PNGs. */
async function checkGoldenParity({ label, part, settings = {}, goldenFile }: CompareCase) {
  const t0 = performance.now();
  const features = extractFeatures(part.mesh, part.thickness);
  const t1 = performance.now();
  const cam = camPart(features, settings);
  const t2 = performance.now();
  const ours = toGcode(cam, { partName: part.name, stockSize: part.size });
  const t3 = performance.now();
  if (writeArtifacts) writeFileSync(`${OUT_DIR}/${label}.camnc.gcode`, ours);
  const limits = {
    stockTop: cam.stockTop,
    size: [part.size[0], part.size[1]] as [number, number],
    minZ: settings.cutThrough === false ? 0 : (settings.finalZ ?? DEFAULT_SETTINGS.finalZ),
    toolRadius: Math.max(...cam.operations.map(o => o.tool.diameter / 2)),
  };
  const safety = checkGcodeSafety(ours, limits);
  if (settings.cutThrough !== false) {
    const tabs = toGcode(camPart(features, { ...settings, tabs: DEFAULT_TABS }), { partName: part.name, stockSize: part.size });
    safety.push(...checkGcodeSafety(tabs, limits));
    if (writeArtifacts) {
      writeFileSync(`${OUT_DIR}/${label}.camnc-tabs.gcode`, tabs);
      await renderPng(
        toSvg([{ title: `camNC with tabs: ${part.name}`, moves: readGcode(tabs) }], [-0.3, part.thickness]),
        `${OUT_DIR}/${label}.tabs.png`
      );
    }
  }
  // Same paths with full-depth pockets, 4 mm outline roughing, and full-feed final pass for raw path-efficiency checks.
  const fullDepthLike = writeArtifacts
    ? toGcode(
        camPart(features, {
          ...settings,
          finalFeedFactor: 1,
          material: { name: 'full-depth-like', stepdownFactor: 100 },
          maxStepdown: undefined,
          profileStepdown: 4,
          openWallAllowance: 0,
        })
      )
    : undefined;

  const oursRaw = goldenFile || writeArtifacts ? readGcode(ours) : [];
  const goldenSrc = goldenFile ? readFileSync(goldenFile, 'utf8') : undefined;
  const golden = goldenSrc ? readGcode(goldenSrc) : undefined;
  const top = part.thickness;

  let oursMoves = oursRaw;
  let dev = '-',
    devBack = '-',
    p95 = 0,
    maxDev = 0;
  if (golden) {
    let candidates: { xf: Xf; mean: number }[];
    if (settings.cutThrough !== false) {
      // Register on the final outline pass; symmetric outlines are disambiguated by overall cut overlap.
      const ref = finalPassPoints(golden);
      const registered = register(finalPassPoints(oursRaw), ref);
      const bestMean = registered[0]?.mean ?? Infinity;
      candidates = registered.filter(c => c.mean < bestMean + 0.05);
    } else {
      // Pockets only: align the bboxes of the cuts per rotation, pick by overlap.
      const box = (ms: Move[]) => {
        const p = ms.filter(m => !m.rapid && m.to[2] < top - 0.01).map(m => m.to);
        return [Math.min(...p.map(q => q[0])), Math.min(...p.map(q => q[1]))] as const;
      };
      const [fx, fy] = box(golden);
      candidates = ([0, 1, 2, 3] as const).map(rot => {
        const [ox, oy] = box(transformMoves(oursRaw, { rot, mirror: false, dx: 0, dy: 0 }));
        return { xf: { rot, mirror: false, dx: fx - ox, dy: fy - oy }, mean: 0 };
      });
    }
    const { xf } =
      candidates.length === 1
        ? candidates[0]!
        : candidates.map(c => ({ ...c, iou: cutIou(golden, transformMoves(oursRaw, c.xf), top) })).sort((a, b) => b.iou - a.iou)[0]!;
    oursMoves = transformMoves(oursRaw, xf);
    if (settings.cutThrough !== false) {
      const ref = finalPassPoints(golden);
      const ourFinal = finalPassPoints(oursMoves);
      const d = stats(pointsToPathDistances(ourFinal, ref));
      p95 = d.p95;
      maxDev = d.max;
      dev = `${d.mean.toFixed(3)} / ${d.p95.toFixed(3)} / ${d.max.toFixed(3)}`;
      devBack = stats(pointsToPathDistances(ref, ourFinal)).p95.toFixed(3);
    }
  }

  const tool = cam.operations[0]!.tool;
  const cov = golden ? pocketCoverage(golden, oursMoves, part, tool.diameter / 2) : undefined;
  const mf = golden && writeArtifacts ? metrics(golden, top) : undefined;
  const mo = writeArtifacts ? metrics(oursMoves, top) : undefined;
  const ml = fullDepthLike ? metrics(readGcode(fullDepthLike), top) : undefined;

  if (writeArtifacts) {
    const svg = toSvg(
      [
        ...(golden ? [{ title: `Golden: ${goldenFile!.split('/').pop()}`, moves: golden }] : []),
        { title: `camNC: ${part.name}`, moves: oursMoves },
      ],
      [Math.min(settings.finalZ ?? DEFAULT_SETTINGS.finalZ, 0), top],
      2
    );
    await renderPng(svg, `${OUT_DIR}/${label}.png`);
  }

  // Headless G-code parser / checks on our output (needed for golden-checked setups or artifact reports).
  const parsed = goldenFile || writeArtifacts ? parseGCode(ours) : undefined;
  const bounds = parsed?.getBounds();
  const toolsGuess = goldenFile || writeArtifacts ? parseToolInfo(ours) : undefined;

  if (writeArtifacts && parsed && bounds && mo && ml) {
    console.log(
      `${label}: features ${(t1 - t0).toFixed(0)}ms, toolpaths ${(t2 - t1).toFixed(0)}ms, gcode ${(t3 - t2).toFixed(0)}ms; ` +
        `warnings: ${cam.warnings.join('; ') || '-'}\n` +
        `  camNC parse: ${parsed.pathPoints.length} pts, bounds z ${bounds.min.z.toFixed(2)}..${bounds.max.z.toFixed(2)}, ` +
        `tools ${JSON.stringify(toolsGuess)}, probe/zero ${hasProbeOrZeroCommand(ours)}`
    );
    const pct = (v?: number) => (v === undefined || Number.isNaN(v) ? '-' : `${(v * 100).toFixed(1)}%`);
    rows.push(
      `| ${label} | ${cam.operations.map(o => o.name).join(', ')} | ${dev} | ${devBack} | ` +
        `${cov ? cov.goldenArea.toFixed(0) : '-'} | ${pct(cov?.coverage)} | ${pct(cov?.sameDepth)} | ${cov ? cov.extraArea.toFixed(0) : '-'} | ` +
        `${mf ? mf.plunges : '-'}/${mo.plunges} | ${mf ? mf.zLevels.join(',') : '-'} / ${mo.zLevels.join(',')} | ` +
        `${mf ? mf.timeMin.toFixed(1) : '-'}/${mo.timeMin.toFixed(1)}/${ml.timeMin.toFixed(1)} | ` +
        `${goldenSrc ? (goldenSrc.length / 1024).toFixed(1) : '-'}/${(ours.length / 1024).toFixed(1)} |`
    );
  }
  return { toolsGuess, bounds, p95, maxDev, cov, cam, safety, timeGolden: mf?.timeMin, timeFullDepthLike: ml?.timeMin };
}

describe('G-code golden parity', async () => {
  if (writeArtifacts) mkdirSync(OUT_DIR, { recursive: true });
  const load = async (name: string) => (await loadStep(readStep(name))).bodies.map(detectFlat);
  const kinder = await load('kinderregal eiche');
  const besteck = await load('besteckkasten');

  afterAll(() => {
    if (!writeArtifacts || !rows.length) return;
    const table = [
      '| setup | ops | final pass dev ours→ref mean/p95/max mm | ref→ours p95 | ref pocket mm² | coverage | same depth | extra mm² | plunges ref/O | cut z levels ref / O | time min ref/O/O-full-depth | size KB ref/O |',
      '|---|---|---|---|---|---|---|---|---|---|---|---|',
      ...rows,
    ].join('\n');
    writeFileSync(`${OUT_DIR}/summary.md`, table + '\n');
    console.log(table);
  });

  it.each(Object.entries(PARTS))('kinderregal %s matches golden "%s"', async (bodyName, setup) => {
    const r = await checkGoldenParity({
      label: setup,
      part: kinder.find(p => p.name === bodyName)!,
      goldenFile: goldenGcodePath(`kinderregal eiche ${setup}`),
    });
    expect(r.toolsGuess).toEqual([{ tool: 1, diameter: 3.175, name: 'flat end mill', isFlat: true }]);
    expect(r.bounds!.min.z).toBeCloseTo(-0.3);
    // Golden: the finished outline lies within 0.05mm of the golden reference everywhere.
    expect(r.maxDev).toBeLessThan(0.05);
    expect(r.safety).toEqual([]);
    if (r.cov && r.cov.goldenArea > 0) expect(r.cov.coverage).toBeGreaterThan(0.99);
  });

  it('besteckkasten vert1: top side matches golden b1, flipped setup matches b1 flipped', async () => {
    const vert1 = besteck.find(p => p.name === 'vert1')!;
    // Golden fixture cut this board 0.5 below the stock bottom.
    const top = await checkGoldenParity({
      label: 'besteck vert1',
      part: vert1,
      settings: { finalZ: -0.5 },
      goldenFile: goldenGcodePath('besteck b1'),
    });
    expect(top.cam.warnings.some(w => w.includes('flipped'))).toBe(true);
    const flipped = await checkGoldenParity({
      label: 'besteck vert1 flipped',
      part: flipPart(vert1),
      settings: { cutThrough: false },
      goldenFile: goldenGcodePath('besteck b1 flipped'),
    });
    expect(flipped.cam.operations.map(o => o.kind)).toEqual(['pocket']);
    expect(flipped.cov!.coverage).toBeGreaterThan(0.95);
    expect([...top.safety, ...flipped.safety]).toEqual([]);
  });

  it('besteckkasten other boards (generated only)', async () => {
    for (const part of besteck.filter(p => p.name !== 'vert1' && p.name !== 'connector top')) {
      const r = await checkGoldenParity({ label: `besteck ${part.name}`, part });
      expect(r.safety).toEqual([]);
    }
  });
});
