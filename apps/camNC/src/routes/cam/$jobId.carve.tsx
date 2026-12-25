import { PageHeader } from '@/components/page-header';
import { CamPage } from '@/cam/CamPage';
import { CamJobBar } from '@/cam/CamJobBar';
import { kCutoutSelection } from '@/cam/CarvingCutout';
import {
  carvingProblem,
  cutoutOutline,
  kEmptyCarving,
  placeItem,
  withItems,
  type CarvingArt,
  type CarvingItemV1,
  type CarvingV1,
} from '@/cam/carving';
import { carvingBounds as bounds, freeSpot } from '@/cam/carvingView';
import { outlineArt } from '@/cam/carvingOutline';
import { CarvingAssistant } from '@/cam/carvingAssistant/CarvingAssistant';
import { useCarvingAssistant } from '@/cam/carvingAssistant/useCarvingAssistant';
import { applyCarvingProposal, generatedCarvingProblem, type CarvingProposal } from '@/cam/carvingAssistant/proposal';
import { CarveBoardCanvas } from '@/cam/carve/CarveBoardCanvas';
import { CarveEmptyStart, CarveToolbar, type CarvePanel } from '@/cam/carve/CarveTools';
import { CarveItemsPanel } from '@/cam/carve/CarveItemsPanel';
import { CarveSettingsPanel } from '@/cam/carve/CarveSettingsPanel';
import { camKeys, useCamJob, useSaveCamJob } from '@/cam/camQueries';
import { useQueryClient } from '@tanstack/react-query';
import type { BoardV1 } from '@/cam/boards';
import type { CamJobV1 } from '@/cam/jobDb';
import { kDefaultPlan } from '@/cam/planSettings';
import { cutoutPastBoard } from '@wbcnc/cam';
import { createFileRoute, Link, useParams } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { toast } from '@wbcnc/ui/components/sonner';
import { LoadingSpinner } from '@wbcnc/ui/components/loading-spinner';
import { AlertTriangle, ListOrdered, Redo2, Undo2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

export const Route = createFileRoute('/cam/$jobId/carve')({ component: CarveStep });

/** What Undo brings back: the carving and its board. */
type Snapshot = Pick<CamJobV1, 'carving' | 'boards'>;
const kUndoSteps = 50;
/** Text being typed, whose ⌘Z is the browser's: not a checkbox, a select, or a number field showing its saved value. */
const typingIn = (target: EventTarget | null) =>
  target instanceof Element &&
  !!target.closest(
    'textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], input:not([type="checkbox"], [type="radio"], [type="range"], [type="file"], [type="button"], [data-saved])'
  );

/**
 * The Carve step of a carving job: the artwork on its board, placed by eye. The artwork is outlined here and saved with
 * the job; Plan cuts those outlines. Board size and holding are set here too, since a carving has no Boards step.
 */
function CarveStep() {
  const { jobId } = useParams({ from: '/cam/$jobId/carve' });
  const { data: job, isPending } = useCamJob(jobId);
  if (isPending) return <Shell loading="Opening the carving…" />;
  if (!job) return <Shell message="This job doesn't exist (any more)." />;
  if (!job.carving) return <Shell message="This job is not a carving." />;
  return <CarveEditor key={job.id} job={job} carving={job.carving} board={job.boards?.[0]} />;
}

function CarveEditor({ job, carving, board }: { job: CamJobV1; carving: CarvingV1; board?: BoardV1 }) {
  const save = useSaveCamJob(job);
  const saved = board?.size.fit === false ? board.size : { w: 300, h: 140 };
  // While an edge of the board is dragged, its new size is shown (and in the fields) before it's saved.
  const [resized, setResized] = useState<{ w: number; h: number; from: { w: number; h: number } } | null>(null);
  const size = resized ? { w: resized.w, h: resized.h } : saved;
  const thickness = board?.thickness ?? 18;
  const [selectedId, setSelectedId] = useState<string | null>(carving.items[0]?.id ?? null);
  // The text item being typed into on the board itself.
  const [inlineId, setInlineId] = useState<string | null>(null);
  // The item last pressed on the board, so a double-click edits it.
  const pressed = useRef<string | null>(null);
  // While dragging, the item is shown before it's saved.
  const [dragged, setDragged] = useState<CarvingItemV1 | null>(null);
  const [pending, setPending] = useState<Record<string, Pick<CarvingItemV1, 'art' | 'height'>>>({});
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const [adding, setAdding] = useState(0);
  const [artResets, setArtResets] = useState<Record<string, number>>({});
  const [panel, setPanel] = useState<CarvePanel | null>(null);
  const selected = carving.items.find(item => item.id === selectedId);
  const editing = selected && { ...selected, ...pending[selected.id] };
  const outlining = Object.keys(pending).length > 0 || adding > 0;
  const lastFont = useRef(carving.items.findLast(item => item.art.kind === 'text')?.art);
  const svgInput = useRef<HTMLInputElement>(null);
  const replaceId = useRef<string | null>(null);
  // The browser's file chooser can take a moment to appear, so the SVG button shows it is opening until the chooser closes.
  const [choosing, setChoosing] = useState(false);
  useEffect(() => {
    if (!choosing) return;
    const input = svgInput.current;
    const done = () => setChoosing(false);
    // Cancelling fires `cancel`; browsers without it return focus to the window when the chooser closes.
    input?.addEventListener('cancel', done);
    window.addEventListener('focus', done);
    return () => {
      input?.removeEventListener('cancel', done);
      window.removeEventListener('focus', done);
    };
  }, [choosing]);
  const chooseSvg = (replace: string | null) => {
    replaceId.current = replace;
    setChoosing(true);
    svgInput.current?.click();
  };
  const outlineRuns = useRef(new Map<string, number>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Its Undo belongs to this editor's history, which leaving the step discards.
      dismissAdded();
    };
    // dismissAdded only reads a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Undo and Redo step through the carving and its board as they were before each edit, as on the Boards step.
  const queryClient = useQueryClient();
  const latest = () => queryClient.getQueryData<CamJobV1>(camKeys.job(job.id)) ?? job;
  const history = useRef<Snapshot[]>([]);
  const future = useRef<Snapshot[]>([]);
  const [, setHistorySize] = useState(0);
  // The "Artwork added" toast offers Undo for that one edit, so any later edit or undo takes the toast away.
  const addedToast = useRef<string | number | null>(null);
  const dismissAdded = () => {
    if (addedToast.current !== null) toast.dismiss(addedToast.current);
    addedToast.current = null;
  };
  /** Called right before an edit is saved: the job as it is then is what Undo brings back. */
  const record = () => {
    dismissAdded();
    const { carving, boards } = latest();
    history.current = [...history.current.slice(-(kUndoSteps - 1)), { carving, boards }];
    future.current = [];
    setHistorySize(n => n + 1);
  };
  const travel = (from: { current: Snapshot[] }, to: { current: Snapshot[] }) => {
    const back = from.current.at(-1);
    if (!back) return;
    dismissAdded();
    from.current = from.current.slice(0, -1);
    const { carving: was, boards } = latest();
    to.current = [...to.current, { carving: was, boards }];
    // Outlines still being drawn, and text still being typed, belong to the edit being left.
    for (const [id, run] of outlineRuns.current) outlineRuns.current.set(id, run + 1);
    setPending({});
    setErrors({});
    setArtResets(resets =>
      Object.fromEntries([...(was?.items ?? []), ...(back.carving?.items ?? [])].map(i => [i.id, (resets[i.id] ?? 0) + 1]))
    );
    // So do drags under way, of an item or of the board's edges: their release would save over what's restored.
    cancelInteraction.current?.();
    setHistorySize(n => n + 1);
    save.mutateCurrent(current => ({ ...current, carving: back.carving, boards: back.boards }));
  };
  const undo = history.current.length ? () => travel(history, future) : undefined;
  const redo = future.current.length ? () => travel(future, history) : undefined;
  // A toast's Undo runs after later renders, so it reaches the current Undo rather than the one it was made with.
  const undoLatest = useRef(undo);
  undoLatest.current = undo;

  const saveCarving = (next: CarvingV1, boards = job.boards) => {
    record();
    save.mutate({ ...job, carving: next, boards });
  };
  const applyAssistant = (proposal: CarvingProposal) => {
    // Check the latest cache inside the mutation: a same-tick edit must not be overwritten or enter Undo history.
    save.mutateCurrent(current => {
      const next = applyCarvingProposal(current, proposal);
      record();
      return next;
    });
    setSelectedId(proposal.item.id);
    // Done: the board gets its room back, with the new artwork selected and one step to take it back.
    assistant.setOpen(false);
    const entry = history.current.at(-1);
    addedToast.current = toast(proposal.mode === 'replace' ? 'Artwork replaced' : 'Artwork added', {
      action: {
        label: 'Undo',
        // Only while this edit is still the latest: never another edit's, nor after leaving the step.
        onClick: () => {
          if (mounted.current && history.current.at(-1) === entry) undoLatest.current?.();
        },
      },
    });
  };
  const assistant = useCarvingAssistant({
    job,
    selectedId,
    disabled: outlining || !!dragged || !!resized || !!inlineId,
    onApply: applyAssistant,
  });
  const updateItem = (id: string, change: Partial<CarvingItemV1>) => {
    record();
    commitItem(id, change);
  };
  const commitItem = (id: string, change: Partial<CarvingItemV1>) =>
    save.mutateCurrent(current => {
      if (!current.carving) return null;
      return {
        ...current,
        carving: withItems(
          current.carving,
          current.carving.items.map(item => (item.id === id ? { ...item, ...change } : item))
        ),
      };
    });
  // Only artwork and height need new outlines. Each item's latest request wins, keeping later moves and other items.
  const redraw = async (next: CarvingItemV1) => {
    const run = (outlineRuns.current.get(next.id) ?? 0) + 1;
    outlineRuns.current.set(next.id, run);
    setPending(pending => ({ ...pending, [next.id]: { art: next.art, height: next.height } }));
    try {
      const { region } = await outlineArt(next.art, next.height);
      if (!mounted.current || run !== outlineRuns.current.get(next.id)) return;
      setErrors(errors => ({ ...errors, [next.id]: undefined }));
      const original = latest().carving?.items.find(item => item.id === next.id);
      // Replacing artwork by hand ends its generated-source link; size-only edits keep it for a local recheck.
      const generated = JSON.stringify(original?.art) === JSON.stringify(next.art) ? original?.generated : undefined;
      updateItem(next.id, { art: next.art, height: next.height, outline: region, generated });
      if (next.art.kind === 'text') lastFont.current = next.art;
    } catch (e) {
      if (!mounted.current || run !== outlineRuns.current.get(next.id)) return;
      setErrors(errors => ({ ...errors, [next.id]: e instanceof Error ? e.message : String(e) }));
      // Discard draft text too, without replaying its debounce against the saved font.
      setArtResets(resets => ({ ...resets, [next.id]: (resets[next.id] ?? 0) + 1 }));
    } finally {
      if (mounted.current && run === outlineRuns.current.get(next.id))
        setPending(pending => {
          const rest = { ...pending };
          delete rest[next.id];
          return rest;
        });
    }
  };
  // Text typed within the debounce is committed before its editor unmounts: another selection, or a drag that hides the bar.
  const flushDraft = useRef<(() => void) | null>(null);
  const select = (id: string | null) => {
    if (id !== selectedId) flushDraft.current?.();
    if (id !== inlineId) setInlineId(null);
    setSelectedId(id);
  };
  // New items are outlined before they're added, so a file that can't be read adds nothing.
  const addItem = async (art: CarvingArt) => {
    const height = art.kind === 'text' ? 20 : Math.min(40, size.h);
    setAdding(n => n + 1);
    try {
      const { region } = await outlineArt(art, height);
      if (!mounted.current) return;
      setErrors(errors => ({ ...errors, adding: undefined }));
      const id = crypto.randomUUID();
      record();
      save.mutateCurrent(current => {
        if (!current.carving) return null;
        const item: CarvingItemV1 = { id, art, height, ...freeSpot(current.carving.items, region, size), rotation: 0, outline: region };
        return { ...current, carving: withItems(current.carving, [...current.carving.items, item]) };
      });
      select(id);
      if (art.kind === 'text') lastFont.current = art;
    } catch (e) {
      if (mounted.current) setErrors(errors => ({ ...errors, adding: e instanceof Error ? e.message : String(e) }));
    } finally {
      if (mounted.current) setAdding(n => n - 1);
    }
  };
  const deleteItem = (id: string) => {
    outlineRuns.current.set(id, (outlineRuns.current.get(id) ?? 0) + 1);
    setPending(pending => {
      const rest = { ...pending };
      delete rest[id];
      return rest;
    });
    setErrors(errors => {
      const rest = { ...errors };
      delete rest[id];
      return rest;
    });
    if (selectedId === id) setSelectedId(null);
    cancelInteraction.current?.();
    record();
    save.mutateCurrent(current =>
      !current.carving
        ? null
        : {
            ...current,
            carving: withItems(
              current.carving,
              current.carving.items.filter(item => item.id !== id)
            ),
          }
    );
  };
  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {
      // Keys in the font picker's popup are its own: Escape there closes it, not the selection.
      if (e.target instanceof Element && e.target.closest('[role="dialog"], [data-radix-popper-content-wrapper]')) return;
      if (e.key === 'Escape') {
        select(null);
        cancelInteraction.current?.();
      }
      const target = e.target;
      // ⌘Z / Ctrl+Z, and ⇧⌘Z or Ctrl+Y; while text is typed they stay the field's own. A checkbox, a select or a number
      // field showing its saved value has no undo of its own, so there they undo the carving.
      if ((e.metaKey || e.ctrlKey) && !e.altKey) {
        const k = e.key.toLowerCase();
        if ((k === 'z' || k === 'y') && !typingIn(target)) {
          e.preventDefault();
          (k === 'y' || e.shiftKey ? redo : undo)?.();
        }
        return;
      }
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable], [role="textbox"], [role="combobox"]'))
        return;
      if (e.key === 'Enter' && (target === svg.current || target === document.body) && editing?.art.kind === 'text') {
        e.preventDefault();
        setInlineId(editing.id);
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
        e.preventDefault();
        if (selectedId === kCutoutSelection) {
          saveCarving({ ...carving, cutout: undefined });
          select(null);
        } else deleteItem(selectedId);
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  });
  const setBoard = (change: Partial<{ w: number; h: number; thickness: number }>) => {
    if (!board) return;
    const w = change.w ?? size.w,
      h = change.h ?? size.h;
    const next: BoardV1 = {
      ...board,
      size: { fit: false, w, h },
      thickness: change.thickness ?? board.thickness,
    };
    // The board's top edge stays where it is, as on the Boards step: a taller board grows downwards, so the items keep
    // their place below the top while XY zero, the lower left corner, moves with the bottom edge.
    const dy = h - saved.h;
    saveCarving(
      withItems(
        carving,
        carving.items.map(item => ({ ...item, x: Math.min(item.x, w), y: Math.max(0, Math.min(item.y + dy, h)) }))
      ),
      [next, ...(job.boards ?? []).slice(1)]
    );
  };

  const redrawItem = (item: CarvingItemV1, change: Partial<Pick<CarvingItemV1, 'art' | 'height'>>) => {
    if (change.art?.kind === 'text') lastFont.current = change.art;
    const now = carving.items.find(i => i.id === item.id) ?? item;
    return redraw({ ...now, ...pending[item.id], ...change });
  };
  const svg = useRef<SVGSVGElement>(null);
  const cancelInteraction = useRef<(() => void) | null>(null);
  const region = carving.items.flatMap(item => placeItem(dragged?.id === item.id ? dragged : item));
  const allBox = bounds(region);
  // A file that couldn't be added is reported, but doesn't stop the items already there from being planned.
  const { adding: addError, ...itemErrors } = errors;
  const error = Object.values(itemErrors).find(Boolean);
  const problem = error ?? generatedCarvingProblem(job) ?? (board ? carvingProblem(carving, board) : 'This carving has no board.');
  const flatBit = (job.plan ?? kDefaultPlan).bit;
  const flatBitName = flatBit.name ?? `⌀${flatBit.diameter} flat bit`;
  // One side panel at a time, opened from the board's toolbar; the assistant keeps its own open state for its session.
  const shownPanel: CarvePanel | null = assistant.open ? 'assistant' : panel;
  const panelRef = useRef<HTMLElement>(null);
  // On a phone the panel opens below the board, out of sight: bring it into view when it appears.
  useEffect(() => {
    if (shownPanel && window.matchMedia('(max-width: 767px)').matches) panelRef.current?.scrollIntoView({ block: 'start' });
  }, [shownPanel]);
  const togglePanel = (next: CarvePanel) => {
    const closing = next === shownPanel;
    if (next === 'assistant' && !closing) {
      // The lettering's bar would cover the box; generated artwork stays selected to be reworked.
      if (!selected?.generated) select(null);
      setPanel(null);
    } else setPanel(closing ? null : next);
    assistant.setOpen(next === 'assistant' && !closing);
  };
  const addText = () =>
    void addItem({ kind: 'text', text: 'Text', font: lastFont.current?.kind === 'text' ? lastFont.current.font : 'serif' });
  const off = allBox && (allBox.x0 < 0 || allBox.y0 < 0 || allBox.x1 > size.w || allBox.y1 > size.h);
  // The cut line as drawn (it follows the artwork once dropped): Plan can't cut the piece out whole while it runs off the board.
  const cutOff = useMemo(() => cutoutPastBoard(cutoutOutline(carving), { w: size.w, h: size.h }), [carving, size.w, size.h]);

  return (
    <CamPage className="min-h-dvh md:h-dvh">
      <CamJobBar
        job={job}
        actions={
          <Button asChild size="sm" disabled={!!problem || outlining}>
            <Link to="/cam/$jobId/plan" params={{ jobId: job.id }}>
              <ListOrdered /> Next: Plan
            </Link>
          </Button>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <CarveBoardCanvas
          carving={carving}
          board={board}
          size={size}
          resized={resized}
          onResizedChange={setResized}
          selectedId={selectedId}
          inlineId={inlineId}
          onInlineIdChange={setInlineId}
          dragged={dragged}
          onDraggedChange={setDragged}
          editing={editing}
          artResets={artResets}
          svgRef={svg}
          pressedRef={pressed}
          flushDraft={flushDraft}
          cancelRef={cancelInteraction}
          assistant={assistant}
          onSelect={select}
          onChooseSvg={chooseSvg}
          onRedraw={redrawItem}
          onUpdateItem={updateItem}
          onDeleteItem={deleteItem}
          onSaveCarving={next => saveCarving(next)}
          onSetBoard={setBoard}>
          <div className="absolute top-3 right-3 flex gap-1 rounded-full border border-outline-variant/60 bg-surface-container-low/95 p-0.5 shadow-elevation-1">
            <button type="button" aria-label="Undo" title="Undo (⌘Z)" disabled={!undo} onClick={undo} className={kToolButton}>
              <Undo2 className="size-[18px]" />
            </button>
            <button type="button" aria-label="Redo" title="Redo (⇧⌘Z)" disabled={!redo} onClick={redo} className={kToolButton}>
              <Redo2 className="size-[18px]" />
            </button>
          </div>
          {outlining && (
            <div className="absolute top-3 left-3 flex items-center gap-2 rounded-full border border-outline-variant/50 bg-surface-container-low/90 px-3 py-1 text-xs text-on-surface-variant shadow-elevation-1">
              <LoadingSpinner className="size-3" /> Outlining…
            </div>
          )}
          <CarveToolbar panel={shownPanel} choosing={choosing} onText={addText} onFile={() => chooseSvg(null)} onPanel={togglePanel} />
          {!carving.items.length && !assistant.open && (
            <CarveEmptyStart onText={addText} onFile={() => chooseSvg(null)} onAssistant={() => togglePanel('assistant')} />
          )}
          {((problem && problem !== kEmptyCarving) || off || cutOff || addError) && (
            <p
              role="alert"
              className="absolute bottom-3 left-16 z-10 flex max-w-md gap-2 rounded-[14px] border border-tertiary/35 bg-tertiary-container px-3.5 py-2 text-sm text-on-tertiary-container shadow-elevation-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              {(problem !== kEmptyCarving && problem) ||
                addError ||
                (off
                  ? 'The artwork reaches past the board: move it or make it smaller.'
                  : 'The cut line runs past the board: move the artwork further onto it, or make the cutout margin smaller.')}
            </p>
          )}
          <div className="sr-only">
            <label htmlFor="carve-svg">SVG file</label>
            <input
              id="carve-svg"
              ref={svgInput}
              tabIndex={-1}
              type="file"
              accept=".svg,image/svg+xml"
              onChange={e => {
                const file = e.target.files?.[0],
                  id = replaceId.current;
                const replacing = carving.items.find(item => item.id === id);
                if (!file) setChoosing(false);
                else
                  void file
                    .text()
                    .then(svg => {
                      const art: CarvingArt = { kind: 'svg', svg, fileName: file.name };
                      if (replacing) void redraw({ ...replacing, ...pending[replacing.id], art });
                      else void addItem(art);
                    })
                    .finally(() => setChoosing(false));
                // Choosing the same file again still counts.
                e.target.value = '';
              }}
            />
          </div>
        </CarveBoardCanvas>
        {shownPanel && (
          <aside
            ref={panelRef}
            aria-label={kPanelNames[shownPanel]}
            className="flex w-full shrink-0 flex-col gap-4 overflow-auto border-t border-outline-variant/60 bg-surface-container-low p-4 text-sm md:w-80 md:border-t-0 md:border-l">
            {shownPanel === 'assistant' && <CarvingAssistant job={job} session={assistant} onClose={() => togglePanel('assistant')} />}
            {shownPanel === 'items' && (
              <CarveItemsPanel
                items={carving.items}
                selectedId={selectedId}
                onSelect={select}
                onDelete={deleteItem}
                onClose={() => setPanel(null)}
              />
            )}
            {shownPanel === 'settings' && (
              <CarveSettingsPanel
                carving={carving}
                size={size}
                thickness={thickness}
                flatBitName={flatBitName}
                taped={board?.taped !== false}
                onCarving={saveCarving}
                onBoard={setBoard}
                onSelect={select}
                onClose={() => setPanel(null)}
              />
            )}
          </aside>
        )}
      </div>
    </CamPage>
  );
}

/** As the Boards step's tool buttons (`HoldTools`). */
const kToolButton =
  'flex size-8 items-center justify-center rounded-full text-on-surface-variant transition-colors hover:bg-on-surface/8 hover:text-on-surface disabled:pointer-events-none disabled:opacity-38';

const kPanelNames: Record<CarvePanel, string> = { items: 'Items', settings: 'Board and bit', assistant: 'AI artwork' };

function Shell({ message, loading }: { message?: string; loading?: string }) {
  return (
    <CamPage className="min-h-dvh md:h-dvh">
      <PageHeader title="Projects" />
      {message && <p className="m-8 text-muted-foreground">{message}</p>}
      {loading && (
        <div className="flex flex-1 items-center justify-center gap-2 text-muted-foreground">
          <LoadingSpinner className="size-4" /> {loading}
        </div>
      )}
    </CamPage>
  );
}
