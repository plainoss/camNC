import type { HoleChoice, HoleMiddle } from '@wbcnc/cam';
import { normalizeAngleDeg, toPlacementFields } from '@wbcnc/cam/nest';
import { largestOffcut } from '@wbcnc/cam/settle';
import { cn } from '@wbcnc/ui/lib/utils';
import { Plus } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  isCut,
  placedRect,
  settleInputOf,
  type BoardNest,
  type BoardV1,
  type NestOptions,
  type PartDrop,
  type PartInstance,
  type PartPosition,
} from '../boards';
import type { CamPartInfo, PlanResult } from '../camTypes';
import { kDefaultHardware } from '../holdHardware';
import type { JobBoard } from '../useJobBoards';
import { BoardCard } from './BoardCard';
import { Ghost } from './DragFeedback';
import { ArmedToolBar, BoardRail, DrawingControls, SelectedBoardHead } from './DrawingChrome';
import { OffBoardPart } from './OffBoardPart';
import type { PartMenuProps } from './PartMenu';
import { onBoardOnly } from './placement';
import { bestColumns, layoutTable, type TableBoard } from './table';
import { useBoardViewport } from './useBoardViewport';
import type { HoldEditing } from './useHoldEditing';
import { kTableMargin, round, toBoard, usePartDrag } from './usePartDrag';

export type { DrawingTarget } from './usePartDrag';

/**
 * The table: every board at one scale, with what edits a board on the selected one. Zoom and pan decide how much of it is in view,
 * and the list above it goes to a board or back to all of them.
 *
 * Drag a part's outline anywhere: onto a board of its thickness (or "New board"), on its drawing or in the list, or onto the table,
 * where it stays, off every board, and isn't cut. While dragging, the outline follows the pointer and the target board shows where
 * the part lands: exactly at the drop point when there is room, else where the board's nest puts it, in red when it doesn't fit. R
 * turns it. A focused part moves with the arrow keys (Shift: 10 mm).
 */
export function BoardDrawings({
  boards,
  instances,
  parts,
  plans,
  fetching,
  bit,
  selectedId,
  onSelect,
  onDrop,
  partMenu,
  onNewBoard,
  onNudge,
  onBoardEdit,
  onNote,
  nestOptions,
  machine,
  onTabsMove,
  onHoleChoice,
  holds,
  onOpen,
  onBoardChange,
  resizedTo,
  onResize,
  onHoldSizes,
  status,
  allShown,
  onAll,
  tools,
  onTabSize,
  onSetAside,
  startOnBoard,
  onApplyAll,
  marginFixBar,
  marginFixIds,
  spacingOfferBoardId,
  onDismissSpacingOffer,
  onBoardSpacing,
}: {
  boards: JobBoard[];
  instances: PartInstance[];
  parts: CamPartInfo[];
  plans: (PlanResult | undefined)[];
  fetching: boolean[];
  bit: number;
  /** A choice for the piece in a through hole's middle, for every copy of the part; none: its size and time decide again. */
  onHoleChoice?: (partId: string, hole: number, choice: HoleChoice | undefined) => void;
  selectedId: string;
  onSelect: (id: string) => void;
  /** Dropped on a board: `drop` is null when it doesn't fit there or has another thickness. `fromRail`: in the list, the board selected stays. */
  onDrop: (item: string, board: string, drop: PartDrop | null, fromRail?: boolean) => void;
  /** A body's menu (move it, unpin it, what holds it): opened from the ⋯ on the part, right-click, or Enter. */
  partMenu: (board: JobBoard, item: string) => PartMenuProps;
  onNewBoard: (item: string) => void;
  /** Arrow keys: move a part on its board to this spot. */
  onNudge: (item: string, board: string, at: PartPosition) => void;
  /** Fixtures placed, moved or removed, and the parts moved aside for them: the board as it is now. */
  onBoardEdit: (board: BoardV1, note: string) => void;
  /** What's happening to a fixture being placed, or why it can't be. */
  onNote: (note: string) => void;
  /** The bit's stick-out and the clamps' and screws' sizes. */
  nestOptions: NestOptions;
  /** The machine's work area, when it is set up: no board is dragged bigger. */
  machine?: { w: number; h: number };
  /** A tab dragged: all tabs of that body (instance id), part frame (mm). */
  onTabsMove?: (board: string, item: string, tabs: { x: number; y: number }[]) => void;
  holds: HoldEditing;
  /** Edit this board. */
  onOpen: (id: string) => void;
  /** Its material, thickness, size, margin or gap changed on the drawing. */
  onBoardChange: (board: BoardV1) => void;
  /** The selected board as it would be at this size: laid out for it. */
  resizedTo: (w: number, h: number) => BoardV1;
  /** Its size dragged, in the selected board's handles. */
  onResize: (w: number, h: number) => void;
  /** The clamps' and screws' sizes, from a fixture's menu. */
  onHoldSizes: () => void;
  /** What needs attention, in a strip of fixed height under the drawing: it covers none of it and never rescales it. */
  status?: React.ReactNode;
  /** "All boards" is what the sidebar is about. */
  allShown: boolean;
  /** Show every board. */
  onAll: () => void;
  /** The tools, in the row over the table. */
  tools?: React.ReactNode;
  /** A size of the tabs on the selected board. */
  onTabSize: (key: 'width' | 'height', value: number) => void;
  /** Dropped on the table, off every board: its upper left corner there. */
  onSetAside: (item: string, at: PartPosition) => void;
  /** In view at first: the selected board, not all of them. */
  startOnBoard?: boolean;
  /** Apply selected board's spacing and holds across all uncut boards. */
  onApplyAll?: (relayout: boolean) => void;
  /** Optional live overflow fix bar shown under the context heading in both overview and focused views. */
  marginFixBar?: React.ReactNode;
  /** Board ids whose overflow can be fixed by reducing edge margin. */
  marginFixIds?: ReadonlySet<string>;
  /** Board id whose "Apply spacing to all boards" offer toolbar is open, if any. */
  spacingOfferBoardId?: string | null;
  onDismissSpacingOffer?: () => void;
  /** Update a specific board's margin or gap (works from any board's CAD callout in overview or focused view). */
  onBoardSpacing?: (boardId: string, patch: { margin?: number; gap?: number }) => void;
}) {
  const byId = new Map(instances.map(i => [i.id, i]));
  const byPart = new Map(parts.map(p => [p.id, p]));
  const scroller = useRef<HTMLDivElement>(null);

  // The selected board at a size being dragged to, as it would be laid out, with what it stays until the drop.
  const [sizing, setSizing] = useState<{ board: BoardV1; nest: BoardNest } | null>(null);
  const nestOf = (b: JobBoard) => onBoardOnly(sizing?.board.id === b.board.id ? sizing.nest : b.nest);
  const tableBoards: TableBoard[] = boards.map(b => {
    const nest = nestOf(b);
    return {
      id: b.board.id,
      w: nest.board.w,
      h: nest.board.h,
      off: nest.unplaced.flatMap(id => {
        const inst = byId.get(id);
        if (!inst) return [];
        const at = b.board.setAside?.[id];
        const r = placedRect({ x: 0, y: 0, rotated: !!at?.rotated, angleDeg: at?.angleDeg }, inst);
        return [{ id, at, w: r.w, h: r.h }];
      }),
    };
  });
  const [viewSize, setViewSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setViewSize({ w: el.clientWidth, h: el.clientHeight });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);
  const viewArea = { w: viewSize.w || 600, h: viewSize.h || 800 };
  // Decided when boards come or go, or the area changes: a board resized doesn't send the others to another row.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const cols = useMemo(() => bestColumns(tableBoards, viewArea), [boards.length, viewArea.w, viewArea.h]);
  const table = layoutTable(tableBoards, cols);

  // The part last clicked or focused: its ⋯ menu button shows on it. `menu`: that menu is open.
  const [active, setActive] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);

  const { tool, edit, setSelectedHold } = holds;
  const {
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
  } = useBoardViewport({
    scroller,
    viewSize,
    table,
    tableBoards,
    cols,
    selectedId,
    startOnBoard,
    onClearSelection: () => {
      setActive(null);
      setSelectedHold(null);
    },
  });

  const { drag, update } = usePartDrag(
    { boards, instances, bit, pxPerMm, onDrop, onNewBoard, onSelect, onSetAside, nestOptions, fromView },
    { scroller, fitted, panned }
  );

  // The selected thing's Delete, for the key when the focus is elsewhere.
  const deleteSelected = useRef<(() => void) | undefined>(undefined);
  deleteSelected.current = undefined;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.key !== 'Delete' && e.key !== 'Backspace') || e.defaultPrevented) return;
      if ((e.target as HTMLElement | null)?.closest?.('input,textarea,select,[contenteditable="true"],[role="menu"],[role="dialog"]'))
        return;
      if (!deleteSelected.current) return;
      e.preventDefault();
      deleteSelected.current();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  // The menu of a through hole's middle, from a click on it.
  const [holeMenu, setHoleMenu] = useState<{ middle: HoleMiddle; at: { x: number; y: number }; plan: PlanResult | undefined } | null>(null);
  // A fixture's menu, from a right-click on it.
  const [holdMenu, setHoldMenu] = useState<number | null>(null);

  const startDrag = (board: JobBoard, item: string, e: React.PointerEvent) => {
    if (e.button !== 0 || tool) return;
    e.preventDefault();
    (e.currentTarget as SVGGElement).focus({ preventScroll: true });
    onSelect(board.board.id);
    setActive(item);
    setSelectedHold(null);
    const placed = board.nest.placements.find(p => p.id === item);
    const inst = byId.get(item);
    const frame = (e.currentTarget as SVGGElement).closest('svg')?.querySelector<SVGGraphicsElement>('[data-board-frame]');
    const p = frame && toBoard(frame, e.clientX, e.clientY);
    const aside = board.board.setAside?.[item];
    const orient = toPlacementFields(normalizeAngleDeg(placed?.angleDeg ?? aside?.angleDeg, placed?.rotated ?? aside?.rotated));
    // A part off the board has no spot on it: it's held at its middle, as it lies.
    const asideBox = inst && placedRect({ x: 0, y: 0, ...orient }, inst);
    const grab = placed && p ? { x: p.x - placed.x, y: p.y - placed.y } : asideBox ? { x: asideBox.w / 2, y: asideBox.h / 2 } : null;
    if (!grab) return;
    const pointer = { x: e.clientX, y: e.clientY };
    update({
      item,
      from: board.board.id,
      ...orient,
      grab,
      start: pointer,
      pointer,
      moved: false,
      target: null,
    });
  };

  const nudge = (board: JobBoard, item: string, e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      e.preventDefault();
      setActive(item);
      setMenu(true);
      return;
    }
    const step = e.shiftKey ? 10 : 1;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    const placed = board.nest.placements.find(p => p.id === item);
    if (!d || !placed) return;
    e.preventDefault();
    onNudge(item, board.board.id, {
      x: round(placed.x + d[0]),
      y: round(placed.y + d[1]),
      ...toPlacementFields(normalizeAngleDeg(placed.angleDeg, placed.rotated), placed.inHoleOf),
    });
  };

  const dragging = drag?.moved ? drag : null;
  busy.current = !!dragging || !!sizing;
  const dragInst = dragging && byId.get(dragging.item);
  const overRail =
    dragging?.target?.kind === 'rail'
      ? { board: dragging.target.board, ok: !!dragging.target.drop?.at }
      : dragging?.target?.kind === 'new'
        ? ('new' as const)
        : null;
  const anyHolds = boards.some(b => b.nest.holds.length > 0);
  const hardware = nestOptions.hardware ?? kDefaultHardware;

  // What's measured on the selected board, for its heading and its drawing.
  const selJob = boards.find(b => b.board.id === selectedId);
  const selEditing = edit?.board === selectedId ? edit : null;
  const selNest = selJob && (selEditing ? onBoardOnly(selEditing.nest) : nestOf(selJob));
  const selHere = !!selJob && !isCut(selJob.board);
  const selInput = selJob && selNest ? settleInputOf(sizing?.board ?? selJob.board, selNest, instances, bit, nestOptions) : null;
  const selFixtures = selEditing?.fixtures ?? sizing?.board.fixtures ?? selJob?.board.fixtures ?? [];
  const selOffcut = selInput && largestOffcut(selInput.input, selInput.spots, selFixtures);
  const contentW = toPx({ x: table.bounds.x + table.bounds.w + kTableMargin, y: 0 }).x + area.w / 2;
  const contentH = toPx({ x: 0, y: table.bounds.y + table.bounds.h + kTableMargin }).y + area.h / 2;
  return (
    <div className="relative flex min-h-0 flex-1">
      <div className="relative flex min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b bg-background px-2 py-1">
          {tools}
          <BoardRail
            boards={boards}
            instances={instances}
            hardware={hardware}
            selectedId={selectedId}
            allShown={allShown}
            dragging={!!dragging}
            overRail={overRail}
            onAll={onAll}
            onOpen={onOpen}
            showAll={showAll}
            showBoard={showBoard}
          />
        </div>
        {selJob && selNest && (
          <SelectedBoardHead
            boards={boards}
            allShown={allShown}
            selJob={selJob}
            selNest={selNest}
            selHere={selHere}
            selOffcut={selOffcut}
            onAll={onAll}
            showAll={showAll}
            onBoardChange={onBoardChange}
          />
        )}
        {marginFixBar}
        {tool && <ArmedToolBar tool={tool} nestOptions={nestOptions} holds={holds} onHoldSizes={onHoldSizes} />}
        <div
          ref={scroller}
          data-board-scroller
          className="relative min-h-0 flex-1 overflow-auto"
          onPointerDown={onBackgroundDown}
          onPointerMove={onBackgroundMove}
          onPointerUp={onBackgroundUp}
          onPointerCancel={onBackgroundUp}
          onClickCapture={e => {
            // The end of a pan is not a click on the board under the pointer.
            if (panned.current) {
              panned.current = false;
              e.stopPropagation();
            }
          }}>
          <div className="relative" style={{ width: contentW, height: contentH }}>
            {boards.map((b, i) => (
              <BoardCard
                key={b.board.id}
                boardJob={b}
                boards={boards}
                instances={instances}
                parts={parts}
                byId={byId}
                plan={plans[i]}
                fetching={!!fetching[i]}
                bit={bit}
                selected={b.board.id === selectedId}
                spot={toPx(table.boards.get(b.board.id)!)}
                pxPerMm={pxPerMm}
                sizing={sizing}
                setSizing={setSizing}
                selInput={selInput}
                selFixtures={selFixtures}
                selOffcut={selOffcut}
                dragging={dragging}
                dragInst={dragInst}
                active={active}
                setActive={setActive}
                menu={menu}
                setMenu={setMenu}
                holds={holds}
                nestOptions={nestOptions}
                machine={machine}
                holeMenu={holeMenu}
                setHoleMenu={setHoleMenu}
                holdMenu={holdMenu}
                setHoldMenu={setHoldMenu}
                deleteSelected={deleteSelected}
                onOpen={onOpen}
                showBoard={showBoard}
                onSelect={onSelect}
                onBoardEdit={onBoardEdit}
                onBoardChange={onBoardChange}
                onBoardSpacing={onBoardSpacing}
                onNote={onNote}
                resizedTo={resizedTo}
                onResize={onResize}
                onHoldSizes={onHoldSizes}
                onTabSize={onTabSize}
                onTabsMove={onTabsMove}
                onHoleChoice={onHoleChoice}
                onApplyAll={onApplyAll}
                showOffer={spacingOfferBoardId === b.board.id}
                onDismissOffer={onDismissSpacingOffer}
                marginFix={!!marginFixIds?.has(b.board.id)}
                partMenu={partMenu}
                startDrag={startDrag}
                nudge={nudge}
                nestOf={nestOf}
              />
            ))}
            {boards.flatMap(b =>
              nestOf(b).unplaced.map(id => {
                const inst = byId.get(id);
                const part = inst && byPart.get(inst.partId);
                const at = table.off.get(id);
                if (!inst || !part || !at) return null;
                const spot = toPx(at);
                const aside = b.board.setAside?.[id];
                return (
                  <OffBoardPart
                    key={id}
                    inst={inst}
                    part={part}
                    rotated={!!aside?.rotated}
                    angleDeg={aside?.angleDeg}
                    left={spot.x}
                    top={spot.y}
                    pxPerMm={pxPerMm}
                    faint={dragging?.item === id}
                    menuOpen={active === id && menu}
                    onMenuOpen={open => {
                      setActive(id);
                      setMenu(open);
                    }}
                    menuProps={partMenu(b, id)}
                    pinned={!!b.board.pinned?.includes(id)}
                    onPointerDown={e => startDrag(b, id, e)}
                  />
                );
              })
            )}
            {dragging && (
              <div
                data-new-board-drop
                aria-label="New board"
                style={{
                  left: toPx(table.newBoard).x,
                  top: toPx(table.newBoard).y,
                  width: table.newBoard.w * pxPerMm,
                  height: table.newBoard.h * pxPerMm,
                }}
                className={cn(
                  'absolute flex items-center justify-center gap-2 rounded-lg border-2 border-dashed bg-background/60 text-center text-sm text-muted-foreground',
                  dragging.target?.kind === 'new' && 'border-primary bg-primary/5 text-foreground'
                )}>
                <Plus className="size-4 shrink-0" /> New board
              </div>
            )}
          </div>
          {dragging && dragInst && (
            <Ghost
              inst={dragInst}
              part={byPart.get(dragInst.partId)}
              drag={dragging}
              pxPerMm={pxPerMm}
              bad={(dragging.target?.kind === 'drawing' || dragging.target?.kind === 'rail') && !dragging.target.drop?.at}
              offBoard={dragging.target?.kind === 'table'}
            />
          )}
        </div>
        {status}
        <DrawingControls boards={boards} anyHolds={anyHolds} pxPerMm={pxPerMm} fitAll={fitAll} zoomTo={zoomTo} showAll={showAll} />
      </div>
    </div>
  );
}
