import type { CarvingArt } from '../carving';
import { outlineArt } from '../carvingOutline';
import { prepareCarvingInWorker } from './camCheck';
import { kMaxOutlinePoints } from './curveFlatten';
import {
  carvingDetailMm,
  prepareCarvingGeometry,
  regionBounds,
  type PrepareCarvingArtOptions,
  type PrepareCarvingGeometryInput,
  type PreparedCarvingArt,
} from './prepareGeometry';
import { sanitizeCarvingSvg } from './sanitize';

export {
  carvingDetailMm,
  carvingOutlineSvg,
  kCarvedFractionError,
  kCarvedFractionWarn,
  type CarvingDetail,
  type CarvingPreparationReport,
  type CarvingProblemArea,
  type Loop,
  type PrepareCarvingArtOptions,
  type PreparedCarvingArt,
} from './prepareGeometry';

const abort = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new DOMException('Artwork preparation stopped.', 'AbortError');
};

const yieldToStop = async (signal?: AbortSignal) => {
  await new Promise(resolve => setTimeout(resolve, 0));
  abort(signal);
};

/** Prepare a fresh candidate. The caller keeps original source for future size/detail changes. No job is mutated. */
export async function prepareCarvingArt(options: PrepareCarvingArtOptions): Promise<PreparedCarvingArt> {
  const { art, width, height, detail, carving, board, signal } = options;
  abort(signal);
  if (![width, height].every(n => Number.isFinite(n) && n >= 2 && n <= 500)) throw new Error('Artwork width and height must be 2–500 mm.');
  if (!Object.hasOwn(carvingDetailMm, detail)) throw new Error('Unknown carving detail level.');
  if (!Number.isFinite(board.thickness) || board.thickness <= 0) throw new Error('The board needs a positive finite thickness.');
  const source: CarvingArt = art.kind === 'svg' ? { ...art, svg: sanitizeCarvingSvg(art.svg) } : art;
  if (source.kind === 'text' && source.text.length > 1000) throw new Error('Artwork text is too long.');
  await yieldToStop(signal);
  if (
    options.sourceOutline &&
    (options.sourceOutline.length > 500 ||
      options.sourceOutline.reduce((sum, loop) => sum + loop.length, 0) > kMaxOutlinePoints ||
      options.sourceOutline.some(
        loop =>
          loop.length < 3 ||
          loop.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y) || Math.abs(p.x) > 10_000 || Math.abs(p.y) > 10_000)
      ))
  )
    throw new Error('Smooth source outlines are invalid or exceed the geometry budget.');
  const rawRegion =
    options.sourceOutline ?? (await outlineArt(source, height, { maxPixels: 750_000, maxMaskRuns: 20_000, simplifyPixels: 1 })).region;
  abort(signal);
  const box = regionBounds(rawRegion);
  if (!Number.isFinite(box.w) || box.w <= 0 || box.h <= 0) throw new Error('Artwork has no dark filled shapes to carve.');
  if (rawRegion.length > 500 || rawRegion.reduce((sum, loop) => sum + loop.length, 0) > (options.sourceOutline ? kMaxOutlinePoints : 8000))
    throw new Error('Artwork is too complex. Request fewer details or simpler filled shapes.');
  const input: PrepareCarvingGeometryInput = {
    rawRegion,
    hasSourceOutline: Boolean(options.sourceOutline),
    width,
    height,
    detail,
    vBit: carving.vBit,
    maxDepth: carving.maxDepth,
    clearWithFlat: carving.clearWithFlat,
    clearTool: options.clearTool,
    boardSize: board.size,
    boardThickness: board.thickness,
    sourceFileName: source.kind === 'svg' ? source.fileName : undefined,
  };
  const prepared = typeof Worker === 'undefined' ? prepareCarvingGeometry(input) : await prepareCarvingInWorker(input, signal);
  abort(signal);
  return prepared;
}
