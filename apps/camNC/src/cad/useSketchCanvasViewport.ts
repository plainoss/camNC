import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { View } from './cadEditorShared';

export interface SketchCanvasBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface TouchPoint {
  x: number;
  y: number;
}

interface TouchGestureState {
  touches: Map<number, TouchPoint>;
  pinch: { dist: number; mid: TouchPoint } | null;
  multiTouchActive: boolean;
}

const touchGestures = new WeakMap<SVGSVGElement, TouchGestureState>();

/** True while a two-finger touch pan/pinch is active (until all fingers lift). */
export function isSketchMultiTouchActive(canvas: SVGSVGElement | null): boolean {
  return !!canvas && (touchGestures.get(canvas)?.multiTouchActive ?? false);
}

/** Where the drawing sits in its pane, for the parts shown behind a sketch to line up with it. */
export function useSketchCanvasBox(svg: RefObject<SVGSVGElement | null>, showWorkspace: boolean, show3D: boolean) {
  const [canvasBox, setCanvasBox] = useState<SketchCanvasBox | null>(null);
  useEffect(() => {
    const element = svg.current;
    if (!element) return;
    const measure = () =>
      setCanvasBox(previous => {
        // A turned drawing's box isn't its size, but it turns about its middle.
        const box = element.getBoundingClientRect(),
          pane = (element.parentElement as HTMLElement).getBoundingClientRect(),
          width = element.clientWidth,
          height = element.clientHeight;
        const next = {
          left: box.left + box.width / 2 - width / 2 - pane.left,
          top: box.top + box.height / 2 - height / 2 - pane.top,
          width,
          height,
        };
        return previous && JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
      });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [svg, showWorkspace, show3D]);
  return canvasBox;
}

/** Zooms the sketch canvas about the pointer with the mouse wheel. */
export function useSketchWheelZoom(
  svg: RefObject<SVGSVGElement | null>,
  drawingGroup: RefObject<SVGGElement | null>,
  setView: Dispatch<SetStateAction<View>>
) {
  useEffect(() => {
    const canvas = svg.current;
    if (!canvas) return;
    const zoom = (event: WheelEvent) => {
      if (!event.deltaY) return;
      event.preventDefault();
      const matrix = (drawingGroup.current ?? canvas).getScreenCTM();
      if (!matrix) return;
      const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
      const factor = event.deltaY > 0 ? 1.12 : 1 / 1.12;
      setView(v => ({
        x: point.x + (v.x - point.x) * factor,
        y: point.y + (v.y - point.y) * factor,
        w: Math.max(10, Math.min(10000, v.w * factor)),
        h: Math.max(10, Math.min(10000, v.h * factor)),
      }));
    };
    // React's delegated wheel listener is passive; zoom must cancel page scrolling at this surface.
    canvas.addEventListener('wheel', zoom, { passive: false });
    return () => canvas.removeEventListener('wheel', zoom);
  }, [svg, drawingGroup, setView]);
}

/** Supports two-finger touch pan and pinch zoom on the 2D sketch canvas without disrupting single-finger draw/drag. */
export function useSketchTouchGestures(
  svg: RefObject<SVGSVGElement | null>,
  setView: Dispatch<SetStateAction<View>>,
  drawingGroup?: RefObject<SVGGElement | null>
) {
  useEffect(() => {
    const canvas = svg.current;
    if (!canvas) return;
    const state: TouchGestureState = {
      touches: new Map(),
      pinch: null,
      multiTouchActive: false,
    };
    touchGestures.set(canvas, state);

    const twoTouchSnapshot = () => {
      const [a, b] = [...state.touches.values()];
      if (!a || !b) return null;
      return {
        dist: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
        mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      };
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') return;
      state.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (state.touches.size >= 2) {
        state.multiTouchActive = true;
        state.pinch = twoTouchSnapshot();
        event.preventDefault();
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType !== 'touch' || !state.touches.has(event.pointerId)) return;
      state.touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (state.touches.size < 2 || !state.pinch) return;
      event.preventDefault();
      const next = twoTouchSnapshot();
      if (!next) return;
      const prev = state.pinch;
      state.pinch = next;
      const zoomFactor = prev.dist / next.dist;

      // When a backdrop sketch is turned in 3D, un-rotate screen deltas into the drawing's own axes.
      let turnMatrix: { a: number; b: number; c: number; d: number; det: number } | null = null;
      if (canvas.hasAttribute('data-sketch-turned') && drawingGroup?.current) {
        const svgCtm = canvas.getScreenCTM?.();
        const drawCtm = drawingGroup.current.getScreenCTM?.();
        if (svgCtm && drawCtm) {
          const m = svgCtm.inverse().multiply(drawCtm);
          const det = m.a * m.d - m.b * m.c;
          if (Math.abs(det) < 0.05) return;
          turnMatrix = { a: m.a, b: m.b, c: m.c, d: m.d, det };
        }
      }

      setView(v => {
        const rect = canvas.getBoundingClientRect();
        const width = rect.width || canvas.clientWidth;
        const height = rect.height || canvas.clientHeight;
        if (!width || !height || v.w <= 0 || v.h <= 0) return v;
        const scale = Math.min(width / v.w, height / v.h);
        if (!Number.isFinite(scale) || scale <= 0) return v;

        const centerX = rect.left + width / 2;
        const centerY = rect.top + height / 2;
        const unrotate = (sx: number, sy: number) =>
          turnMatrix
            ? [(turnMatrix.d * sx - turnMatrix.c * sy) / turnMatrix.det, (turnMatrix.a * sy - turnMatrix.b * sx) / turnMatrix.det]
            : [sx, sy];

        const [prevUx, prevUy] = unrotate(prev.mid.x - centerX, prev.mid.y - centerY);
        const [currUx, currUy] = unrotate(next.mid.x - centerX, next.mid.y - centerY);
        const midX = v.x + v.w / 2;
        const midY = v.y + v.h / 2;
        const anchorX = midX + prevUx! / scale;
        const anchorY = midY + prevUy! / scale;
        const currX = midX + currUx! / scale;
        const currY = midY + currUy! / scale;
        const nextW = Math.max(10, Math.min(10000, v.w * zoomFactor));
        const nextH = Math.max(10, Math.min(10000, v.h * zoomFactor));
        return {
          x: anchorX - (currX - v.x) * (nextW / v.w),
          y: anchorY - (currY - v.y) * (nextH / v.h),
          w: nextW,
          h: nextH,
        };
      });
    };

    const onPointerEnd = (event: PointerEvent) => {
      if (event.pointerType !== 'touch') return;
      state.touches.delete(event.pointerId);
      if (state.touches.size < 2) state.pinch = null;
      if (state.touches.size === 0) state.multiTouchActive = false;
    };

    const doc = canvas.ownerDocument;
    canvas.addEventListener('pointerdown', onPointerDown);
    doc.addEventListener('pointermove', onPointerMove);
    doc.addEventListener('pointerup', onPointerEnd);
    doc.addEventListener('pointercancel', onPointerEnd);
    return () => {
      canvas.removeEventListener('pointerdown', onPointerDown);
      doc.removeEventListener('pointermove', onPointerMove);
      doc.removeEventListener('pointerup', onPointerEnd);
      doc.removeEventListener('pointercancel', onPointerEnd);
      touchGestures.delete(canvas);
    };
  }, [svg, setView, drawingGroup]);
}
