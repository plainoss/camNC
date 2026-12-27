import { describe, expect, it } from 'vitest';
import {
  carveZoomLevel,
  clampCarveViewBox,
  fitCarveViewBox,
  formatCarveViewBox,
  kCarveZoomMax,
  kCarveZoomMin,
  panCarveViewBox,
  refitCarveViewBox,
  zoomCarveViewBox,
} from './carveViewport';

describe('carveViewport', () => {
  const board = { w: 300, h: 140 };
  const fit = fitCarveViewBox(board);

  it('computes baseline fit viewBox with 6% padding matching zoom 1x', () => {
    const pad = 300 * 0.06;
    expect(fit).toEqual({ x: -pad, y: -pad, w: 300 + 2 * pad, h: 140 + 2 * pad });
    expect(carveZoomLevel(fit, fit)).toBe(kCarveZoomMin);
    expect(formatCarveViewBox(fit)).toBe(`${-pad} ${-pad} ${300 + 2 * pad} ${140 + 2 * pad}`);
  });

  it('zooms around an SVG anchor point while keeping anchor normalized position invariant', () => {
    const anchor = { x: 210, y: 45 };
    const zoomed = zoomCarveViewBox(fit, fit, 1 / 2, anchor);
    expect(carveZoomLevel(zoomed, fit)).toBeCloseTo(2, 6);
    expect(zoomed.w).toBeCloseTo(fit.w / 2, 6);
    expect(zoomed.h).toBeCloseTo(fit.h / 2, 6);
    const rxBefore = (anchor.x - fit.x) / fit.w;
    const ryBefore = (anchor.y - fit.y) / fit.h;
    const rxAfter = (anchor.x - zoomed.x) / zoomed.w;
    const ryAfter = (anchor.y - zoomed.y) / zoomed.h;
    expect(rxAfter).toBeCloseTo(rxBefore, 6);
    expect(ryAfter).toBeCloseTo(ryBefore, 6);
  });

  it('clamps zoom to [1x, 10x] and snaps cleanly back to fit at 1x', () => {
    const maxZoomed = zoomCarveViewBox(fit, fit, 0.01, { x: 150, y: 70 });
    expect(carveZoomLevel(maxZoomed, fit)).toBeCloseTo(kCarveZoomMax, 6);
    expect(maxZoomed.w).toBeCloseTo(fit.w / 10, 6);

    const backToFit = zoomCarveViewBox(maxZoomed, fit, 50, { x: 150, y: 70 });
    expect(backToFit).toEqual(fit);
    expect(carveZoomLevel(backToFit, fit)).toBe(1);

    // Invalid factors are ignored without altering current viewBox.
    expect(zoomCarveViewBox(maxZoomed, fit, 0)).toBe(maxZoomed);
    expect(zoomCarveViewBox(maxZoomed, fit, Number.NaN)).toBe(maxZoomed);
  });

  it('clamps zoomed viewBox inside fit bounds when anchoring near a corner', () => {
    const nearTopLeft = zoomCarveViewBox(fit, fit, 0.25, { x: fit.x, y: fit.y });
    expect(nearTopLeft.x).toBe(fit.x);
    expect(nearTopLeft.y).toBe(fit.y);

    const nearBottomRight = zoomCarveViewBox(fit, fit, 0.25, { x: fit.x + fit.w, y: fit.y + fit.h });
    expect(nearBottomRight.x + nearBottomRight.w).toBeCloseTo(fit.x + fit.w, 6);
    expect(nearBottomRight.y + nearBottomRight.h).toBeCloseTo(fit.y + fit.h, 6);
  });

  it('pans within clamped fit bounds and ignores non-finite deltas', () => {
    expect(panCarveViewBox(fit, fit, 50, -30)).toEqual(fit);

    const zoomed = zoomCarveViewBox(fit, fit, 0.5);
    const panned = panCarveViewBox(zoomed, fit, 15, -10);
    expect(panned.x).toBeCloseTo(zoomed.x + 15, 6);
    expect(panned.y).toBeCloseTo(zoomed.y - 10, 6);

    const clampedMax = panCarveViewBox(zoomed, fit, 5000, 5000);
    expect(clampedMax.x + clampedMax.w).toBeCloseTo(fit.x + fit.w, 6);
    expect(clampedMax.y + clampedMax.h).toBeCloseTo(fit.y + fit.h, 6);

    const clampedMin = panCarveViewBox(zoomed, fit, -5000, -5000);
    expect(clampedMin.x).toBe(fit.x);
    expect(clampedMin.y).toBe(fit.y);

    expect(panCarveViewBox(zoomed, fit, Number.NaN, 10)).toBe(zoomed);
    expect(clampCarveViewBox({ x: -999, y: -999, w: 1, h: 1 }, fit).w).toBeCloseTo(fit.w / 10, 6);
  });

  it('refits viewBox when board size changes while preserving zoom ratio and relative center', () => {
    const nextFit = fitCarveViewBox({ w: 600, h: 280 });
    expect(refitCarveViewBox(fit, fit, nextFit)).toEqual(nextFit);

    const zoomed = zoomCarveViewBox(fit, fit, 0.25, { x: 150, y: 70 });
    const refit = refitCarveViewBox(zoomed, fit, nextFit);
    expect(carveZoomLevel(refit, nextFit)).toBeCloseTo(4, 6);
    const oldCxRatio = (zoomed.x + zoomed.w / 2 - fit.x) / fit.w;
    const newCxRatio = (refit.x + refit.w / 2 - nextFit.x) / nextFit.w;
    expect(newCxRatio).toBeCloseTo(oldCxRatio, 6);
  });
});
