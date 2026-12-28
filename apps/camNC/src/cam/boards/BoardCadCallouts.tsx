import { cn } from '@wbcnc/ui/lib/utils';
import { useEffect, useRef, useState } from 'react';
import { placedRect, type BoardNest, type PartInstance } from '../boards';
import { parseDecimal } from '../numberFormat';

const fmt = (v: number) => `${+v.toFixed(1)}`;

type GapSpot = {
  /** Middle of the gap in board coordinates (mm, Y up). */
  x: number;
  y: number;
  /** Facing axis: 'x' means parts sit left/right with a vertical gap seam; 'y' means stacked with a horizontal seam. */
  axis: 'x' | 'y';
  /** Start/end coordinates along the facing axis (board frame mm). */
  a: number;
  b: number;
  gap: number;
};

/** The middle of the narrowest gap between two parts that face each other, board frame. */
function gapSpot(nest: BoardNest, instances: PartInstance[]): GapSpot | null {
  const rects = nest.placements.flatMap(p => {
    const inst = instances.find(i => i.id === p.id);
    return inst ? [placedRect(p, inst)] : [];
  });
  if (rects.length < 2) return null;
  let best: GapSpot | null = null;
  for (const r1 of rects)
    for (const r2 of rects) {
      const [lo, hi] = [Math.max(r1.y, r2.y), Math.min(r1.y + r1.h, r2.y + r2.h)];
      const [l, r] = [Math.max(r1.x, r2.x), Math.min(r1.x + r1.w, r2.x + r2.w)];
      if (r2.x >= r1.x + r1.w && hi > lo && (!best || r2.x - r1.x - r1.w < best.gap)) {
        best = { x: (r1.x + r1.w + r2.x) / 2, y: (lo + hi) / 2, axis: 'x', a: r1.x + r1.w, b: r2.x, gap: r2.x - r1.x - r1.w };
      }
      if (r2.y >= r1.y + r1.h && r > l && (!best || r2.y - r1.y - r1.h < best.gap)) {
        best = { x: (l + r) / 2, y: (r1.y + r1.h + r2.y) / 2, axis: 'y', a: r1.y + r1.h, b: r2.y, gap: r2.y - r1.y - r1.h };
      }
    }
  return best;
}

function CalloutEditor({
  kind,
  value,
  min,
  left,
  top,
  overflow,
  onCommit,
  onCancel,
}: {
  kind: 'margin' | 'gap';
  value: number;
  min: number;
  left: number;
  top: number;
  overflow: boolean;
  onCommit: (v: number) => void;
  onCancel: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);
  const [text, setText] = useState(fmt(value));

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const commit = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    const parsed = parseDecimal(text);
    // Avoid dirtying state or opening the "Apply spacing to all boards" offer when dismissed without changing the value.
    if (Number.isFinite(parsed) && parsed >= min && Math.abs(parsed - value) > 1e-6) onCommit(parsed);
    else onCancel();
  };

  const cancel = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    onCancel();
  };

  return (
    <label
      data-cad-callout-editor={kind}
      onClick={e => e.stopPropagation()}
      onPointerDown={e => e.stopPropagation()}
      style={{ left, top }}
      className={cn(
        'pointer-events-auto absolute z-30 inline-flex h-[22px] items-center gap-1 rounded border bg-background px-1.5 font-mono text-[10.5px] whitespace-nowrap shadow-md',
        overflow && kind === 'margin' ? 'border-destructive text-destructive' : 'border-primary text-foreground'
      )}>
      <span>{kind === 'gap' ? 'gap' : 'edge'}</span>
      <input
        ref={inputRef}
        id={`callout-${kind}-input`}
        aria-label={kind === 'gap' ? 'Edit part gap' : 'Edit edge margin'}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        value={text}
        onChange={e => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={e => {
          e.stopPropagation();
          if (e.key === 'Enter') {
            commit();
          } else if (e.key === 'Escape') {
            cancel();
          }
        }}
        className="h-4 w-10 border-0 border-b border-dashed border-current bg-transparent p-0 text-center font-mono text-[10.5px] focus:border-solid focus:outline-none"
      />
      <span>mm</span>
    </label>
  );
}

/**
 * CAD-style external leader callouts for a board's edge margin (`edge X mm`) and narrowest part gap (`gap X`).
 * Positioned outside the board perimeter so they never cover parts and stay readable and clickable even when the board
 * is zoomed out narrower than 240 px.
 */
export function BoardCadCallouts({
  boardName,
  nest,
  instances,
  pxPerMm,
  padPx,
  bit,
  overflow,
  selected,
  onSelectBoard,
  onMargin,
  onGap,
}: {
  boardName: string;
  nest: BoardNest;
  instances: PartInstance[];
  pxPerMm: number;
  padPx: number;
  bit: number;
  /** True when reducing edge margin fixes this board's overflow. */
  overflow: boolean;
  selected: boolean;
  onSelectBoard: () => void;
  onMargin: (margin: number) => void;
  onGap: (gap: number) => void;
}) {
  const [editing, setEditing] = useState<'margin' | 'gap' | null>(null);
  const { w, h } = nest.board;
  const bw = w * pxPerMm;
  const bh = h * pxPerMm;
  const ox = padPx;
  const oy = padPx;
  const svgW = bw + padPx * 2;
  const svgH = bh + padPx * 2;

  // Visual dot target inside the margin strip, clamped so it never slips off a tiny board or vanishes at 0 mm.
  const mVis = nest.margin <= 0 ? 0 : Math.max(3, Math.min(Math.max(4, bw / 2 - 2), nest.margin * pxPerMm));
  const dotX = ox + mVis / 2;
  const dotY = oy + Math.min(Math.max(0, bh / 2), mVis / 2);
  const elbowX = dotX + 10;
  const elbowY = oy - 13;
  const edgeText = `edge ${fmt(nest.margin)} mm`;
  const edgePillW = Math.max(66, Math.round(edgeText.length * 6.2 + 12));
  const edgePillX = elbowX + 6;
  const edgePillY = elbowY - 8.5;

  const gap = nest.placements.length > 1 ? gapSpot(nest, instances) : null;
  const gapText = `gap ${fmt(nest.gap)}`;
  const gapPillW = Math.max(50, Math.round(gapText.length * 6.2 + 12));

  const marginLineClass = overflow ? 'stroke-destructive' : selected ? 'stroke-primary' : 'stroke-primary/70';
  const marginFillClass = overflow ? 'fill-destructive' : selected ? 'fill-primary' : 'fill-primary/80';
  const marginPillClass = overflow
    ? 'fill-destructive/15 stroke-destructive group-focus-visible/dim:stroke-[2.5]'
    : 'fill-background stroke-primary/65 group-hover/dim:fill-surface-container-high group-hover/dim:stroke-primary group-focus-visible/dim:fill-surface-container-high group-focus-visible/dim:stroke-primary group-focus-visible/dim:stroke-[2.5]';
  const marginTextClass = overflow ? 'fill-destructive' : 'fill-foreground';

  const gapPillClass =
    'fill-background stroke-primary/55 group-hover/dim:fill-surface-container-high group-hover/dim:stroke-primary group-focus-visible/dim:fill-surface-container-high group-focus-visible/dim:stroke-primary group-focus-visible/dim:stroke-[2.5]';

  const openEditor = (kind: 'margin' | 'gap', e: React.MouseEvent | React.KeyboardEvent) => {
    e.stopPropagation();
    onSelectBoard();
    setEditing(kind);
  };

  // Compute gap callout geometry cleanly outside the board edge (clear of resize handles).
  const gapGeo = (() => {
    if (!gap) return null;
    if (gap.axis === 'x') {
      const x1 = ox + gap.a * pxPerMm;
      const x2 = ox + gap.b * pxPerMm;
      const cx = (x1 + x2) / 2;
      const dimY = oy + bh + 16;
      const pillY = oy + bh + 21;
      return {
        mode: 'x' as const,
        x1,
        x2,
        cx,
        dimY,
        pillX: cx - gapPillW / 2,
        pillY,
        editLeft: Math.max(0, cx - 40),
        editTop: pillY - 2,
      };
    }
    // Vertical seam between stacked parts: thin leader dot inside the gap leading cleanly out below/right of the board.
    const gx = ox + gap.x * pxPerMm;
    const gy = oy + (h - gap.y) * pxPerMm;
    const pillX = ox + bw + 20;
    const midY = oy + bh / 2;
    // Shift vertically clear of the centered right-edge width grip (`midY` ± 18 px).
    const pillCy = Math.abs(gy - midY) < 28 ? (gy <= midY ? midY - 34 : midY + 34) : gy;
    const pillY = pillCy - 8.5;
    return {
      mode: 'y' as const,
      gx,
      gy,
      pillX,
      pillCy,
      pillY,
      editLeft: pillX - 2,
      editTop: pillY - 2,
    };
  })();

  return (
    <div data-cad-callouts className="pointer-events-none absolute inset-0">
      <svg
        width={svgW}
        height={svgH}
        viewBox={`0 0 ${svgW} ${svgH}`}
        className="pointer-events-none block overflow-visible"
        style={{ width: svgW, height: svgH }}>
        {/* Edge margin CAD leader callout — sits outside top-left, never hidden in compact mode */}
        <g
          role="button"
          tabIndex={0}
          data-cad-callout="margin"
          aria-label={`Edit Board ${boardName} edge margin (${fmt(nest.margin)} mm)`}
          className="group/dim pointer-events-auto cursor-pointer outline-none"
          onClick={e => openEditor('margin', e)}
          onPointerDown={e => e.stopPropagation()}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openEditor('margin', e);
            }
          }}>
          <circle cx={dotX} cy={dotY} r={2.2} className={marginFillClass} />
          <polyline
            points={`${dotX},${dotY} ${elbowX},${elbowY} ${edgePillX},${elbowY}`}
            fill="none"
            strokeWidth={1.15}
            className={marginLineClass}
          />
          <rect x={edgePillX} y={edgePillY} width={edgePillW} height={17} rx={4} strokeWidth={1} className={marginPillClass} />
          <text
            x={edgePillX + edgePillW / 2}
            y={edgePillY + 11.75}
            textAnchor="middle"
            fontSize={9.5}
            className={cn('font-mono select-none', marginTextClass)}>
            {edgeText}
          </text>
        </g>

        {/* Part gap CAD callout — shown when >= 2 parts are placed */}
        {gapGeo && (
          <g
            role="button"
            tabIndex={0}
            data-cad-callout="gap"
            aria-label={`Edit Board ${boardName} part gap (${fmt(nest.gap)} mm)`}
            className="group/dim pointer-events-auto cursor-pointer outline-none"
            onClick={e => openEditor('gap', e)}
            onPointerDown={e => e.stopPropagation()}
            onKeyDown={e => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openEditor('gap', e);
              }
            }}>
            {gapGeo.mode === 'x' ? (
              <>
                <line
                  x1={gapGeo.x1}
                  y1={oy + bh}
                  x2={gapGeo.x1}
                  y2={gapGeo.dimY + 4}
                  strokeWidth={1}
                  className="stroke-muted-foreground/55"
                />
                <line
                  x1={gapGeo.x2}
                  y1={oy + bh}
                  x2={gapGeo.x2}
                  y2={gapGeo.dimY + 4}
                  strokeWidth={1}
                  className="stroke-muted-foreground/55"
                />
                <line x1={gapGeo.x1} y1={gapGeo.dimY} x2={gapGeo.x2} y2={gapGeo.dimY} strokeWidth={1.1} className="stroke-primary/80" />
              </>
            ) : (
              <>
                <circle cx={gapGeo.gx} cy={gapGeo.gy} r={2.2} className="fill-primary/85" />
                <polyline
                  points={`${gapGeo.gx},${gapGeo.gy} ${gapGeo.pillX - 6},${gapGeo.pillCy} ${gapGeo.pillX},${gapGeo.pillCy}`}
                  fill="none"
                  strokeWidth={1.1}
                  className="stroke-primary/70"
                />
              </>
            )}
            <rect x={gapGeo.pillX} y={gapGeo.pillY} width={gapPillW} height={17} rx={4} strokeWidth={1} className={gapPillClass} />
            <text
              x={gapGeo.pillX + gapPillW / 2}
              y={gapGeo.pillY + 11.75}
              textAnchor="middle"
              fontSize={9.5}
              className="fill-foreground font-mono select-none">
              {gapText}
            </text>
          </g>
        )}
      </svg>

      {editing === 'margin' && (
        <CalloutEditor
          kind="margin"
          value={nest.margin}
          min={0}
          left={edgePillX - 2}
          top={edgePillY - 2}
          overflow={overflow}
          onCommit={v => {
            setEditing(null);
            onMargin(v);
          }}
          onCancel={() => setEditing(null)}
        />
      )}
      {editing === 'gap' && gapGeo && (
        <CalloutEditor
          kind="gap"
          value={nest.gap}
          min={bit}
          left={gapGeo.editLeft}
          top={gapGeo.editTop}
          overflow={false}
          onCommit={v => {
            setEditing(null);
            onGap(v);
          }}
          onCancel={() => setEditing(null)}
        />
      )}
    </div>
  );
}
