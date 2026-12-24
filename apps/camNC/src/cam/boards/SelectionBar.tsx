import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { MoreHorizontal, Trash2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { NumberInput } from '../NumberInput';

export interface SelectionField<K extends string> {
  key: K;
  label: string;
  value: number;
  /** Shown after the field; millimetres unless said. */
  unit?: string;
  min?: number;
  max?: number;
  /** The field's accessible name, when the label beside it is too short to stand alone. */
  name?: string;
}

export interface AvoidRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * What can be done to the one thing selected on the drawing, floating beside it: its sizes, any controls of its own
 * (`children`), delete, and a menu with the rest.
 * After a size is changed, a row offers the same for the others (`scopes`), so an edit never reaches further than asked.
 */
export function SelectionBar<K extends string>({
  id,
  title,
  note,
  fields,
  at,
  onField,
  scopes,
  onApply,
  onDelete,
  deleteLabel,
  menu,
  children,
  avoid,
}: {
  /** Tells the fields of one selected thing from another's. */
  id: string;
  title: string;
  /** Beside the title, what its fields reach. */
  note?: string;
  fields: SelectionField<K>[];
  /** Where it is in the drawing, px. */
  at: { x: number; y: number };
  /** False: the value wasn't taken. */
  onField: (key: K, value: number) => boolean | void;
  scopes: { id: string; label: string }[];
  onApply: (scope: string, key: K, value: number) => void;
  onDelete?: () => void;
  deleteLabel: string;
  menu: { label: string; icon?: ReactNode; onSelect: () => void }[];
  /** Controls of its own, after the fields. */
  children?: ReactNode;
  /** Other boxes on the drawing to keep clear of, px: the bar moves beside or above/below them rather than covering them. */
  avoid?: AvoidRect | (AvoidRect | null | undefined)[] | null;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const [offer, setOffer] = useState<{ key: K; label: string; value: number } | null>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  // A size being typed counts when the pointer goes elsewhere: that may take this bar away before the field is left.
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && bar.current?.contains(active) && !bar.current.contains(e.target as Node)) active.blur();
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, []);
  const avoids = (Array.isArray(avoid) ? avoid : [avoid]).filter((r): r is AvoidRect => !!r);
  const avoidKey = avoids.map(r => `${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)},${Math.round(r.bottom)}`).join('|');
  // Above it, or below when there's no room there, and always within the drawing.
  useLayoutEffect(() => {
    const el = bar.current,
      parent = el?.parentElement;
    if (!el || !parent) return;
    const [w, h] = [el.offsetWidth, el.offsetHeight];
    const gap = 16;
    const pad = 8;
    const clampLeft = (left: number) => Math.max(pad, Math.min(Math.max(pad, parent.clientWidth - w - pad), left));
    const clampTop = (top: number) => Math.max(pad, Math.min(Math.max(pad, parent.clientHeight - h - pad), top));
    const usual = { left: clampLeft(at.x - w / 2), top: clampTop(at.y - h - gap >= pad ? at.y - h - gap : at.y + gap) };
    if (!avoids.length) return setPlace(usual);
    const fitsParent = (p: { left: number; top: number }) =>
      p.top >= pad && p.top + h <= parent.clientHeight - pad && p.left >= pad && p.left + w <= parent.clientWidth - pad;
    const overlaps = (p: { left: number; top: number }, r: AvoidRect) => {
      const ox = Math.max(0, Math.min(p.left + w, r.right) - Math.max(p.left, r.left));
      const oy = Math.max(0, Math.min(p.top + h, r.bottom) - Math.max(p.top, r.top));
      return ox * oy;
    };
    const clear = (p: { left: number; top: number }) => fitsParent(p) && avoids.every(r => overlaps(p, r) === 0);
    const candidates: { left: number; top: number }[] = [usual];
    for (const r of avoids) {
      candidates.push(
        { left: clampLeft(r.right + 8), top: usual.top },
        { left: clampLeft(r.left - 8 - w), top: usual.top },
        { left: usual.left, top: clampTop(r.top - h - 8) },
        { left: usual.left, top: clampTop(Math.max(at.y + gap, r.bottom + 8)) },
        { left: usual.left, top: clampTop(r.bottom + 8) }
      );
    }
    const found = candidates.find(clear);
    if (found) return setPlace(found);
    // Fallback: pick the in-bounds candidate with the least overlap against avoided boxes.
    let best = usual;
    let bestScore = Infinity;
    for (const c of candidates) {
      const clamped = { left: clampLeft(c.left), top: clampTop(c.top) };
      const score = avoids.reduce((s, r) => s + overlaps(clamped, r), 0);
      if (score < bestScore) {
        best = clamped;
        bestScore = score;
      }
    }
    setPlace(best);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at.x, at.y, offer, title, avoidKey]);
  return (
    <div
      ref={bar}
      role="toolbar"
      aria-label={title}
      data-selection-bar
      style={{ left: place?.left ?? at.x, top: place?.top ?? at.y, visibility: place ? 'visible' : 'hidden' }}
      className="absolute z-20 flex w-max max-w-[calc(100%-1rem)] flex-col gap-1.5 rounded-[16px] border border-outline-variant/60 bg-surface-container-high px-2.5 py-1.5 shadow-elevation-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs font-semibold whitespace-nowrap">{title}</span>
        {note && <span className="text-[11px] whitespace-nowrap text-muted-foreground">{note}</span>}
        {fields.map(f => (
          <label key={f.key} className="flex items-center gap-1 text-xs whitespace-nowrap text-muted-foreground">
            {f.label}
            <NumberInput
              id={`${id}-${f.key}`}
              value={f.value}
              digits={1}
              min={f.min ?? 0.1}
              max={f.max}
              unit={f.unit ?? 'mm'}
              aria-label={f.name}
              className="h-6 w-14 px-1 text-right font-mono text-xs"
              onCommit={value => {
                if (onField(f.key, value) !== false) setOffer({ key: f.key, label: f.label, value });
              }}
            />
            {f.unit ?? 'mm'}
          </label>
        ))}
        {children}
        {onDelete && (
          <button
            type="button"
            aria-label={deleteLabel}
            title={`${deleteLabel} (⌫)`}
            onClick={onDelete}
            className="flex size-7 items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-error-container hover:text-on-error-container">
            <Trash2 className="size-4" />
          </button>
        )}
        {menu.length > 0 && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="More"
                className="flex size-7 items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-on-surface/8 hover:text-on-surface">
                <MoreHorizontal className="size-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {menu.map(m => (
                <DropdownMenuItem key={m.label} onSelect={m.onSelect}>
                  {m.icon} {m.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {offer && scopes.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 border-t pt-1.5 text-xs text-muted-foreground">
          <span className="whitespace-nowrap">
            {offer.label} {offer.value} mm for
          </span>
          {scopes.map(s => (
            <button
              key={s.id}
              type="button"
              onClick={() => {
                onApply(s.id, offer.key, offer.value);
                setOffer(null);
              }}
              className="rounded-full bg-secondary-container/75 px-2.5 py-0.5 whitespace-nowrap text-on-secondary-container transition-colors hover:bg-secondary-container">
              {s.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
