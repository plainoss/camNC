import type { RefObject } from 'react';
import { LoadingSpinner } from '@wbcnc/ui/components/loading-spinner';
import { AlertTriangle, Crosshair, Redo2, Undo2 } from 'lucide-react';
import { CarvingArtFields } from '@/cam/CarvingArtFields';
import { CarvingCutoutBar, kCutoutSelection } from '@/cam/CarvingCutout';
import { itemName, kEmptyCarving, placeItem, type CarvingArt, type CarvingItemV1, type CarvingV1 } from '@/cam/carving';
import { carvingBounds as bounds, centred } from '@/cam/carvingView';
import { SelectionBar, type AvoidRect } from '@/cam/boards/SelectionBar';

const kToolButton =
  'flex size-8 items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-on-surface/8 hover:text-on-surface disabled:pointer-events-none disabled:opacity-38';

const rotationOf = (degrees: number) => ((degrees % 360) + 360) % 360;

/** Floating selection bars, Undo/Redo, outlining indicator, and status alerts over the Carve canvas. */
export function CarveCanvasOverlays({
  viewRef,
  toolbarRef,
  carving,
  size,
  editing,
  dragged,
  inlineId,
  resized,
  selectedId,
  allBox,
  artResets,
  assistantOpen,
  assistantReplaceOn,
  assistantBox,
  outlining,
  undo,
  redo,
  problem,
  off,
  cutOff,
  addError,
  flushDraft,
  toView,
  onRedraw,
  onUpdateItem,
  onDeleteItem,
  onSaveCarving,
  onSelect,
  onChooseSvg,
  onLastFont,
}: {
  viewRef: RefObject<HTMLDivElement | null>;
  toolbarRef: RefObject<HTMLDivElement | null>;
  carving: CarvingV1;
  size: { w: number; h: number };
  editing: CarvingItemV1 | undefined;
  dragged: CarvingItemV1 | null;
  inlineId: string | null;
  resized: boolean;
  selectedId: string | null;
  allBox: ReturnType<typeof bounds>;
  artResets: Record<string, number>;
  assistantOpen: boolean;
  assistantReplaceOn: boolean;
  assistantBox: AvoidRect | null;
  outlining: boolean;
  undo: (() => void) | undefined;
  redo: (() => void) | undefined;
  problem: string | null | undefined;
  off: boolean | null | undefined;
  cutOff: boolean;
  addError: string | undefined;
  flushDraft: RefObject<(() => void) | null>;
  toView: (p: { x: number; y: number }) => { x: number; y: number } | null;
  onRedraw: (next: CarvingItemV1) => void;
  onUpdateItem: (id: string, change: Partial<CarvingItemV1>) => void;
  onDeleteItem: (id: string) => void;
  onSaveCarving: (next: CarvingV1) => void;
  onSelect: (id: string | null) => void;
  onChooseSvg: (id: string) => void;
  onLastFont: (art: CarvingArt) => void;
}) {
  const vr = viewRef.current?.getBoundingClientRect();
  const tb = toolbarRef.current?.getBoundingClientRect();
  const toolbarBox: AvoidRect | null =
    vr && tb ? { left: tb.left - vr.left, top: tb.top - vr.top, right: tb.right - vr.left, bottom: tb.bottom - vr.top } : null;

  return (
    <>
      {editing &&
        !dragged &&
        editing.id !== inlineId &&
        !resized &&
        !(assistantOpen && assistantReplaceOn) &&
        (() => {
          // Above the item and its rotate handle.
          const top = placeItem({
            ...editing,
            outline: [[...editing.outline.flat(), { x: 0, y: (bounds(editing.outline)?.y1 ?? 0) + 11 }]],
          });
          const pts = top.flat();
          const at = pts.length
            ? toView({ x: (Math.min(...pts.map(p => p.x)) + Math.max(...pts.map(p => p.x))) / 2, y: Math.max(...pts.map(p => p.y)) })
            : null;
          if (!at) return null;
          return (
            <SelectionBar<'height' | 'rotation'>
              key={editing.id}
              id="carve"
              title={editing.art.kind === 'text' ? 'Lettering' : editing.art.fileName}
              at={at}
              avoid={[toolbarBox, assistantBox]}
              fields={[
                { key: 'height', label: 'Height', name: 'Height (mm)', value: editing.height, min: 5, max: size.h },
                { key: 'rotation', label: 'Angle', name: 'Rotation (°)', value: editing.rotation, unit: '°', min: -360, max: 720 },
              ]}
              onField={(key, value) => {
                if (key === 'height') onRedraw({ ...editing, height: value });
                else onUpdateItem(editing.id, { rotation: rotationOf(value) });
              }}
              scopes={[]}
              onApply={() => {}}
              onDelete={() => onDeleteItem(editing.id)}
              deleteLabel={`Delete ${itemName(editing)}`}
              menu={[
                {
                  label: 'Centre on the board',
                  icon: <Crosshair className="size-4" />,
                  onSelect: () => onUpdateItem(editing.id, centred(editing, size)),
                },
              ]}>
              <CarvingArtFields
                key={artResets[editing.id] ?? 0}
                art={editing.art}
                onArt={art => {
                  if (art.kind === 'text') onLastFont(art);
                  onRedraw({ ...editing, art });
                }}
                onReplace={() => onChooseSvg(editing.id)}
                flush={flushDraft}
              />
            </SelectionBar>
          );
        })()}
      {selectedId === kCutoutSelection &&
        carving.cutout &&
        !resized &&
        (() => {
          // Above the cut line.
          const at = allBox && toView({ x: (allBox.x0 + allBox.x1) / 2, y: allBox.y1 + carving.cutout.margin + 4 });
          return (
            at && (
              <CarvingCutoutBar
                carving={{ ...carving, cutout: carving.cutout }}
                at={at}
                onChange={cutout => {
                  onSaveCarving({ ...carving, cutout });
                  if (!cutout) onSelect(null);
                }}
              />
            )
          );
        })()}
      <div className="absolute top-3 right-3 flex gap-1 rounded-full border border-outline-variant/60 bg-surface-container-low/95 p-0.5 shadow-elevation-1">
        <button type="button" aria-label="Undo" title="Undo (⌘Z)" disabled={!undo} onClick={undo} className={kToolButton}>
          <Undo2 className="size-[18px]" />
        </button>
        <button type="button" aria-label="Redo" title="Redo (⇧⌘Z)" disabled={!redo} onClick={redo} className={kToolButton}>
          <Redo2 className="size-[18px]" />
        </button>
      </div>
      {outlining && (
        <div className="absolute top-16 left-3 flex items-center gap-2 rounded-full border border-outline-variant/50 bg-surface-container-low/90 px-3 py-1 text-xs text-on-surface-variant shadow-elevation-1 md:top-3 md:left-3">
          <LoadingSpinner className="size-3" /> Outlining…
        </div>
      )}
      {((problem && problem !== kEmptyCarving) || off || cutOff || addError) && (
        <p
          role="alert"
          className="absolute right-3 bottom-16 left-3 z-10 flex max-w-md gap-2 rounded-[14px] border border-tertiary/35 bg-tertiary-container px-3.5 py-2 text-sm text-on-tertiary-container shadow-elevation-2 md:right-auto md:bottom-3 md:left-16">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          {(problem !== kEmptyCarving && problem) ||
            addError ||
            (off
              ? 'The artwork reaches past the board: move it or make it smaller.'
              : 'The cut line runs past the board: move the artwork further onto it, or make the cutout margin smaller.')}
        </p>
      )}
    </>
  );
}
