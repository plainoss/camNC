import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';

export interface CarveViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const kCarveZoomMin = 1;
export const kCarveZoomMax = 10;
const kFitEps = 1e-6;
const kPanIgnoreSelector =
  'input, textarea, select, button, a, [contenteditable], [role="textbox"], [role="combobox"], [role="button"], [role="menuitem"], [role="dialog"]';

/** Baseline SVG viewBox (Y-down mm) with 6% board padding, matching zoom = 1×. */
export function fitCarveViewBox(board: { w: number; h: number }): CarveViewBox {
  const [w, h] = [board.w > 0 ? board.w : 1, board.h > 0 ? board.h : 1];
  const pad = Math.max(w, h) * 0.06;
  return { x: -pad, y: -pad, w: w + 2 * pad, h: h + 2 * pad };
}

export function carveZoomLevel(current: CarveViewBox, fit: CarveViewBox): number {
  if (!Number.isFinite(current.w) || current.w <= 0 || !Number.isFinite(fit.w) || fit.w <= 0) return kCarveZoomMin;
  return Math.max(kCarveZoomMin, Math.min(kCarveZoomMax, fit.w / current.w));
}

/** Clamps a viewBox to `1×..10×` of `fit` and keeps it inside `fit` bounds. */
export function clampCarveViewBox(box: CarveViewBox, fit: CarveViewBox): CarveViewBox {
  const w = Math.max(fit.w / kCarveZoomMax, Math.min(fit.w, Number.isFinite(box.w) && box.w > 0 ? box.w : fit.w));
  if (w >= fit.w - kFitEps) return fit;
  const h = w * (fit.h / fit.w);
  const x = Math.max(fit.x, Math.min(fit.x + fit.w - w, Number.isFinite(box.x) ? box.x : fit.x));
  const y = Math.max(fit.y, Math.min(fit.y + fit.h - h, Number.isFinite(box.y) ? box.y : fit.y));
  return { x, y, w, h };
}

/** Scales `current` by `factor` (`< 1` zooms in), keeping `anchor` (SVG viewBox coords) stationary within `1×..10×`. */
export function zoomCarveViewBox(
  current: CarveViewBox,
  fit: CarveViewBox,
  factor: number,
  anchor?: { x: number; y: number }
): CarveViewBox {
  if (!Number.isFinite(factor) || factor <= 0) return current;
  const nextW = Math.max(fit.w / kCarveZoomMax, Math.min(fit.w, current.w * factor));
  if (nextW >= fit.w - kFitEps) return fit;
  const ax = anchor && Number.isFinite(anchor.x) ? anchor.x : current.x + current.w / 2;
  const ay = anchor && Number.isFinite(anchor.y) ? anchor.y : current.y + current.h / 2;
  const scale = nextW / current.w;
  return clampCarveViewBox(
    { x: ax - (ax - current.x) * scale, y: ay - (ay - current.y) * scale, w: nextW, h: nextW * (fit.h / fit.w) },
    fit
  );
}

/** Shifts `current` by `(dxMm, dyMm)` in SVG viewBox coords, clamped inside `fit`. */
export function panCarveViewBox(current: CarveViewBox, fit: CarveViewBox, dxMm: number, dyMm: number): CarveViewBox {
  if (!Number.isFinite(dxMm) || !Number.isFinite(dyMm)) return current;
  return clampCarveViewBox({ ...current, x: current.x + dxMm, y: current.y + dyMm }, fit);
}

/** Refits an existing viewport when the board's baseline `fit` changes, preserving zoom ratio and relative center. */
export function refitCarveViewBox(current: CarveViewBox, prevFit: CarveViewBox, nextFit: CarveViewBox): CarveViewBox {
  if (prevFit.w === nextFit.w && prevFit.h === nextFit.h && prevFit.x === nextFit.x && prevFit.y === nextFit.y) return current;
  const zoom = carveZoomLevel(current, prevFit);
  if (zoom <= kCarveZoomMin + kFitEps) return nextFit;
  const [nextW, nextH] = [nextFit.w / zoom, nextFit.h / zoom];
  const cx = nextFit.x + ((current.x + current.w / 2 - prevFit.x) / prevFit.w) * nextFit.w - nextW / 2;
  const cy = nextFit.y + ((current.y + current.h / 2 - prevFit.y) / prevFit.h) * nextFit.h - nextH / 2;
  return clampCarveViewBox({ x: cx, y: cy, w: nextW, h: nextH }, nextFit);
}

export const formatCarveViewBox = (box: CarveViewBox): string => `${box.x} ${box.y} ${box.w} ${box.h}`;

type PanSnapshot = { clientX: number; clientY: number; viewBox: CarveViewBox; pxPerMm: number; pointerId: number };

export function useCarveViewport(svgRef: RefObject<SVGSVGElement | null>, saved: { w: number; h: number }, onPanStart?: () => void) {
  const fitBox = useMemo(() => fitCarveViewBox({ w: saved.w, h: saved.h }), [saved.w, saved.h]);
  const fitRef = useRef(fitBox);
  fitRef.current = fitBox;
  const onPanStartRef = useRef(onPanStart);
  onPanStartRef.current = onPanStart;
  const [viewport, setViewport] = useState<{ box: CarveViewBox; fit: CarveViewBox } | null>(null);
  const [spaceDown, setSpaceDown] = useState(false);
  const spaceRef = useRef(false);
  const [panning, setPanning] = useState(false);
  const panRef = useRef<PanSnapshot | null>(null);
  const viewBox = viewport ? refitCarveViewBox(viewport.box, viewport.fit, fitBox) : fitBox;
  const zoom = carveZoomLevel(viewBox, fitBox);

  const applyZoom = (factor: number, anchor?: { x: number; y: number }) =>
    setViewport(prev => {
      const fit = fitRef.current;
      const next = zoomCarveViewBox(prev ? refitCarveViewBox(prev.box, prev.fit, fit) : fit, fit, factor, anchor);
      return next === fit ? null : { box: next, fit };
    });

  useEffect(() => {
    const setSpace = (down: boolean) => {
      if (spaceRef.current === down) return;
      spaceRef.current = down;
      setSpaceDown(down);
    };
    const isSpace = (e: KeyboardEvent) => e.code === 'Space' || e.key === ' ';
    const ignored = (e: KeyboardEvent) => e.target instanceof Element && !!e.target.closest(kPanIgnoreSelector);
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isSpace(e) || e.metaKey || e.ctrlKey || e.altKey || ignored(e)) return;
      e.preventDefault();
      setSpace(true);
    };
    const ac = new AbortController();
    window.addEventListener('keydown', onKeyDown, { signal: ac.signal });
    window.addEventListener('keyup', e => isSpace(e) && !ignored(e) && setSpace(false), { signal: ac.signal });
    window.addEventListener('blur', () => setSpace(false), { signal: ac.signal });
    return () => ac.abort();
  }, []);

  const cancelPan = () => {
    panRef.current = null;
    setPanning(false);
  };
  const startPan = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.button !== 1 && !(e.button === 0 && spaceRef.current)) return;
    e.preventDefault();
    e.stopPropagation();
    onPanStartRef.current?.();
    const svg = svgRef.current;
    try {
      svg?.setPointerCapture(e.pointerId);
    } catch {
      /* Synthetic test pointers may lack OS capture. */
    }
    panRef.current = { clientX: e.clientX, clientY: e.clientY, viewBox, pxPerMm: svg?.getScreenCTM()?.a || 1, pointerId: e.pointerId };
    setPanning(true);
  };
  const movePan = (e: ReactPointerEvent) => {
    const snap = panRef.current;
    if (!snap || e.pointerId !== snap.pointerId) return false;
    const fit = fitRef.current;
    const [dxMm, dyMm] = [-(e.clientX - snap.clientX) / snap.pxPerMm, -(e.clientY - snap.clientY) / snap.pxPerMm];
    setViewport({ box: panCarveViewBox(snap.viewBox, fit, dxMm, dyMm), fit });
    return true;
  };
  return {
    viewBoxStr: formatCarveViewBox(viewBox),
    zoom,
    isZoomed: zoom > kCarveZoomMin + 1e-4,
    spaceDown,
    panning,
    stepZoom: applyZoom,
    resetZoom: () => setViewport(null),
    startPan,
    movePan,
    endPan: () => (panRef.current ? (cancelPan(), true) : false),
    cancelPan,
  };
}
