import { CarvingArtFields } from '@/cam/CarvingArtFields';
import { CarvingCutoutBar, CarvingCutoutLine, kCutoutSelection } from '@/cam/CarvingCutout';
import { CarvingInlineText as InlineText } from '@/cam/CarvingInlineText';
import { SelectionBar } from '@/cam/boards/SelectionBar';
import type { BoardV1 } from '@/cam/boards';
import { flipOutlineLocal, itemName, placeItem, withItems, type CarvingArt, type CarvingItemV1, type CarvingV1 } from '@/cam/carving';
import { CarvingAssistantBoardLayer } from '@/cam/carvingAssistant/BoardLayer';
import type { useCarvingAssistant } from '@/cam/carvingAssistant/useCarvingAssistant';
import {
  carvingBounds as bounds,
  carvingPath as pathOf,
  centred,
  centreX,
  centreY,
  clampCarvePosition,
  duplicateCarvingItem,
  itemOverhangsBoard,
  nudgeCarvingItem,
  snapCarveMoveWithGuides,
} from '@/cam/carvingView';
import {
  AlertTriangle,
  AlignCenterHorizontal,
  AlignCenterVertical,
  Copy,
  Crosshair,
  FlipHorizontal2,
  FlipVertical2,
  Minus,
  Plus,
} from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { kBoardLeast, kBoardMost } from './CarveSettingsPanel';
import { carveDepthAt, carveFlatBottoms, type CarveDepthReading } from './carveDepthPreview';
import { kCarveZoomMax, useCarveViewport } from './carveViewport';

type BoardGrip = 'w' | 'h' | 'wh';
type DragState = {
  mode: 'move' | 'size' | 'rotate';
  from: { x: number; y: number };
  item: CarvingItemV1;
  preview: CarvingItemV1;
  pointerId: number;
};
type ResizeState = { grip: BoardGrip; x: number; y: number; pxPerMm: number; from: { w: number; h: number } };
const kBoardSnap = 10;
const kZoomBtn =
  'flex size-7 items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-on-surface/8 hover:text-on-surface disabled:pointer-events-none disabled:opacity-38';
const rotationOf = (degrees: number) => ((degrees % 360) + 360) % 360;

export interface CarveBoardCanvasProps {
  carving: CarvingV1;
  board?: BoardV1;
  size: { w: number; h: number };
  resized: { w: number; h: number; from: { w: number; h: number } } | null;
  onResizedChange: (next: { w: number; h: number; from: { w: number; h: number } } | null) => void;
  selectedId: string | null;
  inlineId: string | null;
  onInlineIdChange: (id: string | null) => void;
  dragged: CarvingItemV1 | null;
  onDraggedChange: (next: CarvingItemV1 | null) => void;
  editing: CarvingItemV1 | undefined;
  artResets: Record<string, number>;
  svgRef: RefObject<SVGSVGElement | null>;
  pressedRef: RefObject<string | null>;
  flushDraft: RefObject<(() => void) | null>;
  cancelRef: RefObject<(() => void) | null>;
  assistant: ReturnType<typeof useCarvingAssistant>;
  onSelect: (id: string | null) => void;
  onChooseSvg: (replace: string | null) => void;
  onRedraw: (item: CarvingItemV1, change: Partial<Pick<CarvingItemV1, 'art' | 'height'>>) => Promise<void>;
  onUpdateItem: (id: string, change: Partial<CarvingItemV1>) => void;
  onDeleteItem: (id: string) => void;
  onSaveCarving: (next: CarvingV1) => void;
  onSetBoard: (change: Partial<{ w: number; h: number; thickness: number }>) => void;
  children?: ReactNode;
}

export function CarveBoardCanvas(p: CarveBoardCanvasProps) {
  const { carving, board, size, resized, selectedId, inlineId, dragged, editing, svgRef, assistant } = p;
  const view = useRef<HTMLDivElement>(null);
  const [, setViewSize] = useState(0);
  const [hover, setHover] = useState<CarveDepthReading | null>(null);
  const [snap, setSnap] = useState<{ guideX: number | null; guideY: number | null }>({ guideX: null, guideY: null });
  const clearSnap = () => setSnap(prev => (prev.guideX !== null || prev.guideY !== null ? { guideX: null, guideY: null } : prev));
  useLayoutEffect(() => {
    const el = view.current;
    if (!el) return;
    setViewSize(n => n + 1);
    const observer = new ResizeObserver(() => setViewSize(n => n + 1));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const toView = (pt: { x: number; y: number }) => {
    const m = svgRef.current?.getScreenCTM(),
      r = view.current?.getBoundingClientRect();
    if (!m || !r) return null;
    const q = new DOMPoint(pt.x, size.h - pt.y).matrixTransform(m);
    return { x: q.x - r.left, y: q.y - r.top };
  };
  const toMm = (e: { clientX: number; clientY: number }) => {
    const m = svgRef.current?.getScreenCTM();
    if (!m) return { x: 0, y: 0 };
    const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse());
    return { x: pt.x, y: size.h - pt.y };
  };

  const drag = useRef<DragState | null>(null);
  const resize = useRef<ResizeState | null>(null);
  const saved = resized?.from ?? size;
  const vp = useCarveViewport(svgRef, saved, () => setHover(null));
  const stepZoomRef = useRef(vp.stepZoom);
  stepZoomRef.current = vp.stepZoom;
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      const m = svg.getScreenCTM();
      const pt = m ? new DOMPoint(e.clientX, e.clientY).matrixTransform(m.inverse()) : undefined;
      stepZoomRef.current(e.deltaY < 0 ? 1 / 1.15 : 1.15, pt ? { x: pt.x, y: pt.y } : undefined);
    };
    svg.addEventListener('wheel', onWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onWheel);
  }, [svgRef]);
  // Re-measure SelectionBar / CutoutBar after <svg viewBox> commits so screen CTM stays synchronized.
  useLayoutEffect(() => {
    setViewSize(n => n + 1);
  }, [vp.viewBoxStr]);

  const shown = dragged ?? carving.items.find(item => item.id === selectedId);
  const box = shown && bounds(flipOutlineLocal(shown.outline, shown.flipX, shown.flipY));

  const start = (mode: DragState['mode'], item: CarvingItemV1) => (e: ReactPointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setHover(null);
    clearSnap();
    svgRef.current?.focus();
    svgRef.current?.setPointerCapture(e.pointerId);
    p.flushDraft.current?.();
    p.onSelect(item.id);
    p.pressedRef.current = item.id;
    drag.current = { mode, from: toMm(e), item, preview: item, pointerId: e.pointerId };
    p.onDraggedChange(item);
  };

  const startResize = (grip: BoardGrip) => (e: ReactPointerEvent) => {
    if (e.button !== 0 || !board) return;
    e.preventDefault();
    e.stopPropagation();
    setHover(null);
    (e.target as Element).setPointerCapture(e.pointerId);
    p.flushDraft.current?.();
    resize.current = { grip, x: e.clientX, y: e.clientY, pxPerMm: svgRef.current?.getScreenCTM()?.a || 1, from: saved };
    p.onResizedChange({ ...saved, from: saved });
  };

  const move = (e: ReactPointerEvent) => {
    if (vp.movePan(e)) return;
    const r = resize.current;
    if (r) {
      const step = e.shiftKey ? 1 : kBoardSnap;
      const to = (from: number, by: number) =>
        Math.max(kBoardLeast, Math.min(kBoardMost, Math.round((from + by / r.pxPerMm) / step) * step));
      return p.onResizedChange({
        from: r.from,
        w: r.grip === 'h' ? r.from.w : to(r.from.w, e.clientX - r.x),
        h: r.grip === 'w' ? r.from.h : to(r.from.h, e.clientY - r.y),
      });
    }
    const d = drag.current;
    if (d && e.pointerId === d.pointerId) {
      const at = toMm(e),
        { item } = d;
      let preview: CarvingItemV1;
      if (d.mode === 'move') {
        const next = snapCarveMoveWithGuides(item, item.x + at.x - d.from.x, item.y + at.y - d.from.y, size, {
          disableSnap: e.shiftKey,
          siblings: carving.items,
        });
        setSnap(prev => (prev.guideX === next.guideX && prev.guideY === next.guideY ? prev : { guideX: next.guideX, guideY: next.guideY }));
        preview = { ...item, x: next.x, y: next.y };
      } else if (d.mode === 'size') {
        clearSnap();
        const height = Math.max(
          5,
          Math.min(
            size.h,
            Math.round(
              (item.height * Math.hypot(at.x - item.x, at.y - item.y)) / Math.max(Math.hypot(d.from.x - item.x, d.from.y - item.y), 1)
            )
          )
        );
        preview = {
          ...item,
          height,
          outline: item.outline.map(loop => loop.map(pt => ({ x: (pt.x * height) / item.height, y: (pt.y * height) / item.height }))),
        };
      } else {
        clearSnap();
        const angle =
          item.rotation + ((Math.atan2(at.y - item.y, at.x - item.x) - Math.atan2(d.from.y - item.y, d.from.x - item.x)) * 180) / Math.PI;
        preview = { ...item, rotation: rotationOf(e.shiftKey ? angle : Math.round(angle / 15) * 15) };
      }
      d.preview = preview;
      return p.onDraggedChange(preview);
    }
    if (dragged || resized || inlineId || !carving.region.length) return setHover(prev => (prev ? null : prev));
    const reading = carveDepthAt(carving.region, carving.vBit, carving.maxDepth, toMm(e));
    setHover(prev => (!reading && !prev ? prev : reading));
  };

  const end = () => {
    if (vp.endPan()) return;
    const r = resize.current;
    if (r) {
      resize.current = null;
      if (resized && (resized.w !== r.from.w || resized.h !== r.from.h)) p.onSetBoard({ w: resized.w, h: resized.h });
      return p.onResizedChange(null);
    }
    const d = drag.current;
    drag.current = null;
    p.onDraggedChange(null);
    clearSnap();
    if (!d) return;
    if (d.mode === 'size') {
      if (d.preview.height !== d.item.height) void p.onRedraw(d.item, { height: d.preview.height });
    } else if (d.preview !== d.item) p.onUpdateItem(d.item.id, { x: d.preview.x, y: d.preview.y, rotation: d.preview.rotation });
  };

  const cancel = () => {
    vp.cancelPan();
    resize.current = null;
    p.onResizedChange(null);
    drag.current = null;
    p.onDraggedChange(null);
    clearSnap();
    setHover(null);
  };
  p.cancelRef.current = cancel;

  const flatBottoms = useMemo(
    () => (carving.region.length ? carveFlatBottoms(carving.region, carving.vBit, carving.maxDepth) : []),
    [carving.region, carving.vBit, carving.maxDepth]
  );
  const overhangingIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of carving.items) {
      const active = dragged?.id === item.id ? dragged : item;
      if (itemOverhangsBoard(active, size)) ids.add(item.id);
    }
    return ids;
  }, [carving.items, dragged, size]);
  const centerOverhangTarget = useMemo(() => {
    if (overhangingIds.size === 0) return null;
    if (editing && overhangingIds.has(editing.id)) return dragged?.id === editing.id ? dragged : editing;
    if (overhangingIds.size === 1) {
      const [onlyId] = overhangingIds;
      const item = carving.items.find(i => i.id === onlyId) ?? null;
      return item && dragged?.id === item.id ? dragged : item;
    }
    return null;
  }, [carving.items, dragged, editing, overhangingIds]);

  const duplicateSelected = () => {
    if (!editing) return;
    p.flushDraft.current?.();
    const copy = duplicateCarvingItem(editing, size, crypto.randomUUID());
    p.onSaveCarving(withItems(carving, [...carving.items, copy]));
    p.onSelect(copy.id);
  };

  const flipSelected = (axis: 'x' | 'y') => {
    if (!editing) return;
    p.flushDraft.current?.();
    p.onUpdateItem(editing.id, axis === 'x' ? { flipX: !editing.flipX ? true : undefined } : { flipY: !editing.flipY ? true : undefined });
  };

  const handleKeyDown = (e: ReactKeyboardEvent<SVGSVGElement>) => {
    if (p.inlineId || p.dragged || p.resized || (assistant.open && assistant.replace.on)) {
      return;
    }
    if (
      e.target instanceof Element &&
      e.target.closest(
        'input, textarea, select, [contenteditable], [role="textbox"], [role="combobox"], [role="menu"], [role="menuitem"], [role="dialog"], [data-radix-popper-content-wrapper]'
      )
    ) {
      return;
    }
    if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.altKey && selectedId) {
      e.preventDefault();
      e.stopPropagation();
      p.onSelect(null);
      return;
    }
    if (!editing || selectedId === kCutoutSelection) {
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      e.stopPropagation();
      duplicateSelected();
      return;
    }
    if (!e.metaKey && !e.ctrlKey && !e.altKey) {
      const step = e.shiftKey ? 0.1 : 1;
      let dx = 0;
      let dy = 0;
      if (e.key === 'ArrowLeft') dx = -step;
      else if (e.key === 'ArrowRight') dx = step;
      else if (e.key === 'ArrowUp') dy = step;
      else if (e.key === 'ArrowDown') dy = -step;
      if (dx !== 0 || dy !== 0) {
        e.preventDefault();
        e.stopPropagation();
        p.flushDraft.current?.();
        p.onUpdateItem(editing.id, nudgeCarvingItem(editing, dx, dy, size));
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        e.stopPropagation();
        p.onDeleteItem(editing.id);
      }
    }
  };

  const grip = Math.max(saved.w, saved.h) * 0.025;
  const wG = Math.min(grip, size.w / 4),
    hG = Math.min(grip, size.h / 4);
  const [g35, g5, g6, g15, g3, gRx] = [0.35, 0.5, 0.6, 1.5, 3, 0.25].map(k => grip * k);
  const barAt = (() => {
    if (!editing || dragged || editing.id === inlineId || resized || (assistant.open && assistant.replace.on)) return null;
    const local = flipOutlineLocal(editing.outline, editing.flipX, editing.flipY);
    const localBox = bounds(local);
    const pts = placeItem({
      ...editing,
      flipX: undefined,
      flipY: undefined,
      outline: [[...local.flat(), { x: 0, y: (localBox?.y1 ?? 0) + 11 }]],
    }).flat();
    const at = pts.length
      ? toView({ x: (Math.min(...pts.map(pt => pt.x)) + Math.max(...pts.map(pt => pt.x))) / 2, y: Math.max(...pts.map(pt => pt.y)) })
      : null;
    if (!at) return null;
    const t = assistant.target,
      [a, b] = [toView({ x: t.x - t.w / 2, y: t.y + t.h / 2 }), toView({ x: t.x + t.w / 2, y: t.y - t.h / 2 })];
    return { item: editing, at, avoid: assistant.open && a && b ? { left: a.x, top: a.y, right: b.x, bottom: b.y } : null };
  })();
  const cutoutBox = selectedId === kCutoutSelection && carving.cutout && !resized ? bounds(carving.region) : null;
  const cutoutBarAt =
    cutoutBox && carving.cutout ? toView({ x: (cutoutBox.x0 + cutoutBox.x1) / 2, y: cutoutBox.y1 + carving.cutout.margin + 4 }) : null;
  const edgeGrips = [
    { k: 'w' as const, x: size.w - wG, y: 0, width: grip + wG, height: size.h, className: 'cursor-ew-resize' },
    { k: 'h' as const, x: 0, y: size.h - hG, width: size.w, height: grip + hG, className: 'cursor-ns-resize' },
  ];

  return (
    <div
      ref={view}
      className={`relative min-h-[320px] flex-1 bg-surface-container/50 ${vp.isZoomed ? 'overflow-hidden' : 'overflow-visible'}`}>
      <svg
        ref={svgRef}
        role="img"
        tabIndex={0}
        aria-label={`Board ${size.w} × ${size.h} mm with the carving`}
        className={`absolute inset-y-0 right-0 left-14 h-full w-[calc(100%-3.5rem)] touch-none select-none ${vp.isZoomed ? 'overflow-hidden' : 'overflow-visible'}${vp.panning ? ' cursor-grabbing' : vp.spaceDown ? ' cursor-grab' : ''}`}
        viewBox={vp.viewBoxStr}
        onPointerDownCapture={vp.startPan}
        onPointerDown={() => {
          p.pressedRef.current = null;
          p.onSelect(null);
        }}
        onDoubleClick={() => {
          const item = editing?.id === p.pressedRef.current ? editing : undefined;
          if (item?.art.kind === 'text') p.onInlineIdChange(item.id);
          else if (item) p.onChooseSvg(item.id);
          else if (!p.pressedRef.current) vp.resetZoom();
        }}
        onPointerMove={move}
        onPointerLeave={() => setHover(prev => (prev ? null : prev))}
        onPointerUp={end}
        onPointerCancel={cancel}
        onLostPointerCapture={cancel}
        onKeyDown={handleKeyDown}>
        <rect
          x={0}
          y={0}
          width={size.w}
          height={size.h}
          rx={1}
          className="fill-amber-200 stroke-amber-700 dark:fill-amber-900/60"
          strokeWidth={0.6}
        />
        {board && (
          <g className="fill-transparent">
            {edgeGrips.map(({ k, ...rect }) => (
              <rect key={k} role="presentation" data-resize={k} {...rect} onPointerDown={startResize(k)} />
            ))}
          </g>
        )}
        {/* While the board's bottom edge is dragged, the items stay with its top edge (`setBoard`). */}
        <g transform={`translate(0 ${saved.h - size.h})`}>
          <CarvingCutoutLine
            carving={carving}
            size={size}
            selected={selectedId === kCutoutSelection}
            onSelect={() => p.onSelect(kCutoutSelection)}
            onChange={cutout => p.onSaveCarving({ ...carving, cutout })}
            toMm={toMm}
          />
          {carving.items.map(item => {
            const s = dragged?.id === item.id ? dragged : item,
              b = bounds(flipOutlineLocal(s.outline, s.flipX, s.flipY));
            return b ? (
              <rect
                key={item.id}
                data-testid="carving-item-box"
                transform={`translate(${s.x} ${size.h - s.y}) rotate(${-s.rotation})`}
                x={b.x0}
                y={-b.y1}
                width={b.x1 - b.x0}
                height={b.y1 - b.y0}
                className="cursor-move fill-transparent"
                onPointerDown={start('move', item)}
              />
            ) : null;
          })}
          {carving.items.map(item =>
            item.id === inlineId ? null : (
              <path
                key={item.id}
                d={pathOf(placeItem(dragged?.id === item.id ? dragged : item), size.h)}
                data-testid="carving-item"
                aria-label={itemName(item)}
                className="cursor-move fill-amber-800 stroke-amber-950 dark:fill-amber-500"
                strokeWidth={0.15}
                fillRule="nonzero"
                onPointerDown={start('move', item)}
              />
            )
          )}
          {!dragged && !inlineId && flatBottoms.length > 0 && (
            <path
              data-testid="carving-flat-bottom"
              d={pathOf(flatBottoms, size.h)}
              fillRule="nonzero"
              className="pointer-events-none fill-amber-950/65 dark:fill-amber-300/35"
            />
          )}
          {snap.guideX !== null && (
            <line
              data-testid="carve-guide-x"
              x1={snap.guideX}
              y1={0}
              x2={snap.guideX}
              y2={size.h}
              className="pointer-events-none stroke-primary"
              strokeWidth={0.4}
              strokeDasharray="2 1.5"
            />
          )}
          {snap.guideY !== null && (
            <line
              data-testid="carve-guide-y"
              x1={0}
              y1={size.h - snap.guideY}
              x2={size.w}
              y2={size.h - snap.guideY}
              className="pointer-events-none stroke-primary"
              strokeWidth={0.4}
              strokeDasharray="2 1.5"
            />
          )}
          {box && shown && shown.id !== inlineId && !(assistant.open && assistant.replace.on) && (
            <g transform={`translate(${shown.x} ${size.h - shown.y}) rotate(${-shown.rotation})`}>
              <rect
                x={box.x0}
                y={-box.y1}
                width={box.x1 - box.x0}
                height={box.y1 - box.y0}
                data-overhang={overhangingIds.has(shown.id) ? 'true' : undefined}
                className={
                  overhangingIds.has(shown.id)
                    ? 'cursor-move fill-transparent stroke-red-600 dark:stroke-red-400'
                    : 'cursor-move fill-transparent stroke-primary'
                }
                strokeWidth={0.4}
                strokeDasharray="2 1.5"
                onPointerDown={start('move', shown)}
              />
              <rect
                aria-label="Drag to resize"
                x={box.x1 - 2.5}
                y={-box.y0 - 2.5}
                width={5}
                height={5}
                className="cursor-nwse-resize fill-background stroke-primary"
                strokeWidth={0.5}
                onPointerDown={start('size', shown)}
              />
              <line x1={0} y1={-box.y1} x2={0} y2={-box.y1 - 8} className="pointer-events-none stroke-primary" strokeWidth={0.5} />
              <circle
                aria-label="Drag to rotate"
                cx={0}
                cy={-box.y1 - 8}
                r={2.5}
                className="cursor-grab fill-background stroke-primary"
                strokeWidth={0.5}
                onPointerDown={start('rotate', shown)}
              />
              <text x={box.x0} y={-box.y1 - 2} className="pointer-events-none fill-primary text-[4px]">
                {+(box.x1 - box.x0).toFixed(1)} × {+(box.y1 - box.y0).toFixed(1)} mm
              </text>
            </g>
          )}
          {assistant.open && <CarvingAssistantBoardLayer session={assistant} height={size.h} />}
        </g>
        {editing && editing.id === inlineId && editing.art.kind === 'text' && !dragged && (
          <InlineText
            key={editing.id}
            item={editing}
            text={editing.art}
            at={`translate(${editing.x} ${saved.h - editing.y}) rotate(${-editing.rotation})`}
            flush={p.flushDraft}
            onText={text => void p.onRedraw(editing, { art: { ...editing.art, text } as CarvingArt })}
            onDone={() => {
              p.onInlineIdChange(null);
              svgRef.current?.focus();
            }}
          />
        )}
        {board && (
          <g data-testid="board-resize" className="fill-primary stroke-background">
            <rect className="pointer-events-none" x={size.w + g35} y={size.h / 2 - g15} width={g5} height={g3} rx={gRx} strokeWidth={0.3} />
            <rect className="pointer-events-none" x={size.w / 2 - g15} y={size.h + g35} width={g3} height={g5} rx={gRx} strokeWidth={0.3} />
            <circle
              role="presentation"
              data-resize="wh"
              cx={size.w + g6}
              cy={size.h + g6}
              r={g5}
              className="cursor-nwse-resize"
              strokeWidth={0.3}
              onPointerDown={startResize('wh')}
            />
            {resized && (
              <text
                x={size.w}
                y={size.h + grip * 1.6 + 4}
                textAnchor="end"
                className="fill-amber-800 stroke-none text-[4px] dark:fill-amber-300">
                {size.w} × {size.h} mm
              </text>
            )}
          </g>
        )}
        <circle cx={0} cy={size.h} r={1.5} className="fill-emerald-500" />
        <text x={0} y={size.h + 6} className="fill-emerald-600 text-[4px]">
          XY zero · lower left
        </text>
      </svg>
      {barAt && (
        <SelectionBar<'x' | 'y' | 'height' | 'rotation'>
          key={barAt.item.id}
          id="carve"
          title={barAt.item.art.kind === 'text' ? 'Lettering' : barAt.item.art.fileName}
          at={barAt.at}
          avoid={barAt.avoid}
          fields={[
            // Keep the bar compact (<=2 rows) on narrow viewports so SelectionBar's `avoid` placement clears the AI artwork box.
            ...(assistant.open
              ? []
              : [
                  { key: 'x' as const, label: 'X', name: 'X position (mm)', value: barAt.item.x, min: 0, max: size.w },
                  { key: 'y' as const, label: 'Y', name: 'Y position (mm)', value: barAt.item.y, min: 0, max: size.h },
                ]),
            { key: 'height', label: 'Height', name: 'Height (mm)', value: barAt.item.height, min: 5, max: size.h },
            { key: 'rotation', label: 'Angle', name: 'Rotation (°)', value: barAt.item.rotation, unit: '°', min: -360, max: 720 },
          ]}
          onField={(key, value) => {
            if (key === 'x') p.onUpdateItem(barAt.item.id, { x: clampCarvePosition(value, barAt.item.y, size).x });
            else if (key === 'y') p.onUpdateItem(barAt.item.id, { y: clampCarvePosition(barAt.item.x, value, size).y });
            else if (key === 'height') void p.onRedraw(barAt.item, { height: value });
            else p.onUpdateItem(barAt.item.id, { rotation: rotationOf(value) });
          }}
          scopes={[]}
          onApply={() => {}}
          onDelete={() => p.onDeleteItem(barAt.item.id)}
          deleteLabel={`Delete ${itemName(barAt.item)}`}
          menu={[
            {
              label: 'Duplicate',
              icon: <Copy className="size-4" />,
              onSelect: duplicateSelected,
            },
            {
              label: 'Flip horizontally',
              icon: <FlipHorizontal2 className="size-4" />,
              onSelect: () => flipSelected('x'),
            },
            {
              label: 'Flip vertically',
              icon: <FlipVertical2 className="size-4" />,
              onSelect: () => flipSelected('y'),
            },
            {
              label: 'Centre on the board',
              icon: <Crosshair className="size-4" />,
              onSelect: () => p.onUpdateItem(barAt.item.id, centred(barAt.item, size)),
            },
            {
              label: 'Centre horizontally',
              icon: <AlignCenterVertical className="size-4" />,
              onSelect: () => p.onUpdateItem(barAt.item.id, centreX(barAt.item, size)),
            },
            {
              label: 'Centre vertically',
              icon: <AlignCenterHorizontal className="size-4" />,
              onSelect: () => p.onUpdateItem(barAt.item.id, centreY(barAt.item, size)),
            },
          ]}>
          <CarvingArtFields
            key={p.artResets[barAt.item.id] ?? 0}
            art={barAt.item.art}
            onArt={art => void p.onRedraw(barAt.item, { art })}
            onReplace={() => p.onChooseSvg(barAt.item.id)}
            flush={p.flushDraft}
          />
        </SelectionBar>
      )}
      {cutoutBarAt && carving.cutout && (
        <CarvingCutoutBar
          carving={{ ...carving, cutout: carving.cutout }}
          at={cutoutBarAt}
          onChange={cutout => {
            p.onSaveCarving({ ...carving, cutout });
            if (!cutout) p.onSelect(null);
          }}
        />
      )}
      {!resized && !hover && (
        <div
          data-testid="carve-board-size"
          className="pointer-events-none absolute right-3 bottom-3 z-10 rounded-full border border-outline-variant/60 bg-surface-container-low/95 px-2.5 py-1 font-mono text-[11px] text-on-surface-variant tabular-nums">
          {size.w} × {size.h} mm
        </div>
      )}
      {hover && !dragged && !resized && !inlineId && carving.region.length > 0 && (
        <div
          data-testid="carve-hover-depth"
          className="pointer-events-none absolute right-3 bottom-3 z-10 rounded-full border border-outline-variant/60 bg-surface-container-low/95 px-3 py-1 text-xs font-medium text-on-surface shadow-elevation-1 tabular-nums">
          Depth {hover.depthMm.toFixed(1)} mm · Width {hover.widthMm.toFixed(1)} mm{hover.flatBottom ? ' · Flat bottom' : ''}
        </div>
      )}
      {overhangingIds.size > 0 && (
        <div
          data-testid="carve-overhang-warning"
          className="pointer-events-none absolute bottom-3 left-16 z-10 flex items-center gap-1.5 rounded-full border border-red-500/40 bg-red-50/95 px-3 py-1 text-xs font-medium text-red-700 shadow-elevation-1 dark:border-red-400/40 dark:bg-red-950/90 dark:text-red-200">
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
          <span>Artwork extends outside board</span>
          {centerOverhangTarget && (
            <button
              type="button"
              onPointerDown={e => e.stopPropagation()}
              onClick={() => {
                p.flushDraft.current?.();
                p.onUpdateItem(centerOverhangTarget.id, centred(centerOverhangTarget, size));
              }}
              className="pointer-events-auto ml-1 rounded-full bg-red-600/15 px-2 py-0.5 text-[11px] font-semibold text-red-800 transition-colors hover:bg-red-600/25 dark:bg-red-400/20 dark:text-red-100 dark:hover:bg-red-400/30">
              Center
            </button>
          )}
        </div>
      )}
      <div
        role="group"
        aria-label="Canvas zoom"
        className="absolute top-14 right-3 z-10 flex items-center gap-0.5 rounded-full border border-outline-variant/60 bg-surface-container-low/95 p-0.5 shadow-elevation-1">
        <button
          type="button"
          aria-label="Zoom out"
          title="Zoom out"
          disabled={!vp.isZoomed}
          onClick={() => vp.stepZoom(1.25)}
          className={kZoomBtn}>
          <Minus className="size-4" />
        </button>
        <button
          type="button"
          aria-label="Reset zoom"
          title="Reset zoom (double-click background)"
          disabled={!vp.isZoomed}
          onClick={vp.resetZoom}
          className="min-w-10 rounded-full px-2 py-1 text-xs font-medium text-on-surface-variant tabular-nums transition-colors hover:bg-on-surface/8 hover:text-on-surface disabled:pointer-events-none disabled:opacity-38">
          {vp.isZoomed ? `${Math.round(vp.zoom * 100)}%` : 'Fit'}
        </button>
        <button
          type="button"
          aria-label="Zoom in"
          title="Zoom in"
          disabled={vp.zoom >= kCarveZoomMax - 1e-4}
          onClick={() => vp.stepZoom(1 / 1.25)}
          className={kZoomBtn}>
          <Plus className="size-4" />
        </button>
      </div>
      {p.children}
    </div>
  );
}
