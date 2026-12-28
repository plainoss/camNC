import { describe, expect, it } from 'vitest';
import detailedOwlUrl from './fixtures/owl-imagegen-detailed.png?url';
import readingMouseUrl from './fixtures/mouse-imagegen-reading.png?url';
import { carvingBoard, kDefaultVBit } from '../carving';
import { prepareCarvingArt } from './prepare';
import { traceCarvingPngFile } from './rasterSource';
import { sanitizeCarvingSvg } from './sanitize';

// Two generated 1024 px line drawings (converted to grayscale) that failed to trace: a detailed owl reading a book, at
// about 150 contours, and a simple mouse with thin strokes. The owl took about 6600 curve segments and the mouse lost
// overlap at Simple although its edges were within half a pixel.
const fixtures = [
  ['detailed owl', detailedOwlUrl],
  ['simple mouse', readingMouseUrl],
] as const;
const settings = [
  [60, 'simple', 1],
  [100, 'simple', 1],
  [100, 'balanced', 0.6],
  [150, 'detailed', 0.3],
] as const;

const fileCache = new Map<string, Promise<File>>();
const file = (url: string) => {
  let cached = fileCache.get(url);
  if (!cached) {
    cached = fetch(url)
      .then(response => response.blob())
      .then(blob => new File([blob], 'art.png', { type: 'image/png' }));
    fileCache.set(url, cached);
  }
  return cached;
};
const traceCache = new Map<string, ReturnType<typeof traceCarvingPngFile>>();
const traceCached = (url: string, size: number, detail: 'simple' | 'balanced' | 'detailed', minFeatureMm: number) => {
  const key = `${url}:${size}:${detail}:${minFeatureMm}`;
  let cached = traceCache.get(key);
  if (!cached) {
    cached = file(url).then(art => traceCarvingPngFile(art, { widthMm: size, heightMm: size, detail, minFeatureMm }));
    traceCache.set(key, cached);
  }
  return cached;
};
const prepare = (
  size: number,
  detail: 'simple' | 'balanced' | 'detailed',
  traced: { svg: string; sourceOutline?: { x: number; y: number }[][] }
) =>
  prepareCarvingArt({
    width: size,
    height: size,
    detail,
    carving: { items: [], region: [], vBit: kDefaultVBit, maxDepth: 3, clearWithFlat: false },
    board: carvingBoard({ w: size + 50, h: size + 50, thickness: 18 }),
    sourceOutline: traced.sourceOutline,
    art: { kind: 'svg', svg: traced.svg, fileName: 'art.svg' },
  });

describe('generated line art', () => {
  it.each(fixtures)(
    'traces the %s at every detail level and common sizes',
    async (_, url) => {
      for (const [size, detail, minFeatureMm] of settings) {
        const traced = await traceCached(url, size, detail, minFeatureMm);
        expect(sanitizeCarvingSvg(traced.svg)).toContain('<path');
        expect(traced.traceReport!.components).toBeGreaterThanOrEqual(8);
        expect(traced.traceReport!.holes).toBeGreaterThanOrEqual(15);
        expect(traced.traceReport!.boundaryErrorMm).toBeLessThan(0.5);
        expect(traced.traceReport!.intersectionOverUnion).toBeGreaterThan(0.9);
      }
    },
    60_000
  );

  it('prepares the detailed owl for carving at 100 mm and Simple detail', async () => {
    const traced = await traceCached(detailedOwlUrl, 100, 'simple', 1);
    const result = await prepare(100, 'simple', traced);
    expect(result.report.ok).toBe(true);
    expect(result.report.errors).toEqual([]);
    expect(result.report.camPasses).toBeGreaterThan(0);
    expect(result.report.points).toBeGreaterThan(0);
    expect(result.outline.length).toBeGreaterThan(10);
    for (const op of result.operations) {
      for (const pass of op.passes) {
        for (const [x, y, z] of pass.pts) {
          expect(Math.abs(x)).toBeLessThanOrEqual(50.5);
          expect(Math.abs(y)).toBeLessThanOrEqual(50.5);
          expect(z).toBeGreaterThanOrEqual(18 - 3 - 1e-6);
          expect(z).toBeLessThan(18);
        }
      }
    }
  }, 60_000);

  it('prepares the simple mouse for carving at 100 mm and Balanced detail', async () => {
    const traced = await traceCached(readingMouseUrl, 100, 'balanced', 0.6);
    const result = await prepare(100, 'balanced', traced);
    expect(result.report.ok).toBe(true);
    expect(result.report.errors).toEqual([]);
    expect(result.report.camPasses).toBeGreaterThan(0);
    expect(result.report.points).toBeGreaterThan(0);
    expect(result.outline.length).toBeGreaterThan(5);
  }, 60_000);
});
