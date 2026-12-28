import type React from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fitScale, kMaxScale, kMinScale, type TableBoard, type TableLayout, type TableRect } from './table';
import { kDragStart, kTableMargin } from './usePartDrag';

/**
 * Pan, zoom, pinch, and fit-to-view state for the boards table viewport.
 */
export function useBoardViewport({
  scroller,
  viewSize,
  table,
  tableBoards,
  cols,
  selectedId,
  startOnBoard,
  onClearSelection,
}: {
  scroller: { current: HTMLDivElement | null };
  viewSize: { w: number; h: number };
  table: TableLayout;
  tableBoards: TableBoard[];
  cols: number;
  selectedId: string;
  startOnBoard?: boolean;
  onClearSelection: () => void;
}) {
  const area = { w: viewSize.w || 600, h: viewSize.h || 800 };
  const fitAll = fitScale(area, table.bounds);

  // How much is in view: scale, and scroll position. Left at "fitted", it stays so when the area changes; zoomed or panned, as it is.
  const fitted = useRef<'all' | 'board' | null>(startOnBoard ? 'board' : 'all');
  const [scale, setScale] = useState(0);
  const pxPerMm = scale || fitAll;
  /** A table point (mm) -> content px. The content has half a view around it, so any point can come to the middle. */
  const toPx = (p: { x: number; y: number }, s = pxPerMm) => ({
    x: (p.x + kTableMargin) * s + area.w / 2,
    y: (p.y + kTableMargin) * s + area.h / 2,
  });
  /** A view point (px) -> table point (mm). */
  const fromView = (vx: number, vy: number) => {
    const el = scroller.current;
    return {
      x: ((el?.scrollLeft ?? 0) + vx - area.w / 2) / pxPerMm - kTableMargin,
      y: ((el?.scrollTop ?? 0) + vy - area.h / 2) / pxPerMm - kTableMargin,
    };
  };
  // The table point to bring under a view point, once the new scale is laid out.
  const aim = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);
  const [, redraw] = useState(0);
  const show = (r: TableRect, what: 'all' | 'board') => {
    fitted.current = what;
    aim.current = { x: r.x + r.w / 2, y: r.y + r.h / 2, vx: area.w / 2, vy: area.h / 2 };
    setScale(fitScale(area, r));
    redraw(n => n + 1);
  };
  const boardRect = (id: string): TableRect | null => {
    const at = table.boards.get(id);
    const b = tableBoards.find(x => x.id === id);
    return at && b ? { ...at, w: b.w, h: b.h } : null;
  };
  const showAll = () => show(table.bounds, 'all');
  const showBoard = (id: string) => {
    const r = boardRect(id);
    if (r) show(r, 'board');
  };
  const zoomTo = (next: number, at?: { x: number; y: number }) => {
    const el = scroller.current;
    const s = Math.min(kMaxScale, Math.max(Math.max(kMinScale, fitAll * 0.5), next));
    if (!el || s === pxPerMm) return;
    const box = el.getBoundingClientRect();
    const vx = at ? at.x - box.left : el.clientWidth / 2,
      vy = at ? at.y - box.top : el.clientHeight / 2;
    aim.current = { ...fromView(vx, vy), vx, vy };
    fitted.current = null;
    setScale(s);
  };
  useLayoutEffect(() => {
    const a = aim.current,
      el = scroller.current;
    if (!a || !el) return;
    aim.current = null;
    const p = toPx(a);
    el.scrollLeft = p.x - a.vx;
    el.scrollTop = p.y - a.vy;
  });
  const boundsKey = `${table.bounds.x},${table.bounds.y},${table.bounds.w},${table.bounds.h}`;
  // Fitted and the area changed: still fitted. With all in view and something on the table now out of view, it comes into view; else
  // the scale stays. Not while something is being dragged.
  const busy = useRef(false);
  const fittedArea = useRef('');
  useEffect(() => {
    if (!viewSize.w || busy.current || !fitted.current) return;
    const areaKey = `${viewSize.w},${viewSize.h},${cols}`;
    const same = fittedArea.current === areaKey;
    fittedArea.current = areaKey;
    if (fitted.current === 'board') {
      if (!same) showBoard(selectedId);
      return;
    }
    const b = table.bounds;
    const [lo, hi] = [fromView(0, 0), fromView(viewSize.w, viewSize.h)];
    if (same && b.x >= lo.x && b.y >= lo.y && b.x + b.w <= hi.x && b.y + b.h <= hi.y) return;
    showAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewSize.w, viewSize.h, cols, boundsKey]);
  const zoomRef = useRef({ zoom: pxPerMm, zoomTo });
  zoomRef.current = { zoom: pxPerMm, zoomTo };
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    // Not passive: Ctrl + wheel (and a trackpad pinch, which the browser sends as one) zooms the drawing, not the page.
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const { zoom, zoomTo } = zoomRef.current;
      zoomTo(zoom * Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.002)), { x: e.clientX, y: e.clientY });
    };
    // Safari (and the Mac app's web view) sends a trackpad pinch as gesture events, not as Ctrl + wheel.
    type Gesture = UIEvent & { scale: number; clientX: number; clientY: number };
    let start = 1;
    const gestureStart = (e: Event) => {
      e.preventDefault();
      start = zoomRef.current.zoom;
    };
    const gestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as Gesture;
      zoomRef.current.zoomTo(start * g.scale, { x: g.clientX, y: g.clientY });
    };
    el.addEventListener('wheel', wheel, { passive: false });
    el.addEventListener('gesturestart', gestureStart, { passive: false });
    el.addEventListener('gesturechange', gestureChange, { passive: false });
    return () => {
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('gesturestart', gestureStart);
      el.removeEventListener('gesturechange', gestureChange);
    };
  }, [scroller]);
  // Panning: one pointer dragged on the background; pinching: two touches.
  const pan = useRef<{ id: number; x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; zoom: number } | null>(null);
  const panned = useRef(false);
  const onBackgroundDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const t = e.target as Element;
    // A menu of what's on the drawing is elsewhere in the page: its events only pass through here.
    if (!e.currentTarget.contains(t)) return;
    if (t.closest('[data-item],[data-hold],[data-tab],[data-resize],[data-selection-bar],[data-armed-bar],button,input,[role="button"]'))
      return;
    onClearSelection();
    if (e.pointerType === 'touch') {
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.current.size === 2) {
        const [a, b] = [...touches.current.values()];
        pinch.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: pxPerMm };
        pan.current = null;
        return;
      }
    }
    if (e.button !== 0 && e.button !== 1) return;
    const el = scroller.current!;
    pan.current = { id: e.pointerId, x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop, moved: false };
    panned.current = false;
  };
  const onBackgroundMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' && touches.current.has(e.pointerId)) {
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pinch.current && touches.current.size === 2) {
        const [a, b] = [...touches.current.values()];
        zoomTo(pinch.current.zoom * (Math.hypot(a.x - b.x, a.y - b.y) / Math.max(1, pinch.current.dist)), {
          x: (a.x + b.x) / 2,
          y: (a.y + b.y) / 2,
        });
        return;
      }
    }
    const p = pan.current;
    if (!p || p.id !== e.pointerId) return;
    const dx = e.clientX - p.x,
      dy = e.clientY - p.y;
    if (!p.moved && Math.hypot(dx, dy) < kDragStart) return;
    if (!p.moved) (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    p.moved = true;
    panned.current = true;
    fitted.current = null;
    scroller.current!.scrollLeft = p.left - dx;
    scroller.current!.scrollTop = p.top - dy;
  };
  const onBackgroundUp = (e: React.PointerEvent<HTMLDivElement>) => {
    touches.current.delete(e.pointerId);
    if (touches.current.size < 2) pinch.current = null;
    if (pan.current?.id === e.pointerId) pan.current = null;
  };

  return {
    area,
    fitAll,
    pxPerMm,
    toPx,
    fromView,
    showAll,
    showBoard,
    zoomTo,
    fitted,
    busy,
    panned,
    onBackgroundDown,
    onBackgroundMove,
    onBackgroundUp,
  };
}
