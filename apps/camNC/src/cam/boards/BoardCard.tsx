import type { HoleChoice, HoleMiddle } from '@wbcnc/cam';
import { clampPlay, largestOffcut, reserved, screwPlay } from '@wbcnc/cam/settle';
import { DropdownMenu, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { cn } from '@wbcnc/ui/lib/utils';
import { MoreHorizontal } from 'lucide-react';
import type React from 'react';
import {
  boardLabel,
  boardSizeLabel,
  fixtureAt,
  isCut,
  layoutChange,
  nestBoard,
  placedRect,
  settleBoard,
  settleInputOf,
  tightestSide,
  type BoardNest,
  type BoardV1,
  type NestOptions,
  type PartInstance,
} from '../boards';
import type { CamPartInfo, PlanResult } from '../camTypes';
import type { JobBoard } from '../useJobBoards';
import { BoardCadCallouts } from './BoardCadCallouts';
import { BoardLabel } from './BoardLabel';
import { BoardOverlay } from './BoardOverlay';
import { BoardSelectionOverlays } from './BoardSelectionOverlays';
import { DropStatus } from './DragFeedback';
import { NestView } from './NestView';
import { PartBadges, PartMenuContent, type PartMenuProps } from './PartMenu';
import { onBoardOnly } from './placement';
import { kBoardPad, kTableGap } from './table';
import type { HoldEditing } from './useHoldEditing';
import { sameThickness, type ShapeDrag } from './usePartDrag';

const fmt = (v: number) => `${+v.toFixed(1)}`;
/** Lines and labels stay this size on screen at any zoom: the `unit` of a drawing is this many px. */
const kUnitPx = 600;

/** One board card on the table: its label, SVG drawing, resize/margin handles, hold/tab overlays, and per-part badges/menus. */
export function BoardCard({
  boardJob,
  boards,
  instances,
  parts,
  byId,
  plan,
  fetching,
  bit,
  selected,
  spot,
  pxPerMm,
  sizing,
  setSizing,
  selInput,
  selFixtures,
  selOffcut,
  dragging,
  dragInst,
  active,
  setActive,
  menu,
  setMenu,
  holds,
  nestOptions,
  machine,
  holeMenu,
  setHoleMenu,
  holdMenu,
  setHoldMenu,
  deleteSelected,
  onOpen,
  showBoard,
  onSelect,
  onBoardEdit,
  onBoardChange,
  onBoardSpacing,
  onNote,
  resizedTo,
  onResize,
  onHoldSizes,
  onTabSize,
  onTabsMove,
  onHoleChoice,
  onApplyAll,
  showOffer,
  onDismissOffer,
  marginFix,
  partMenu,
  startDrag,
  nudge,
  nestOf,
}: {
  boardJob: JobBoard;
  boards: JobBoard[];
  instances: PartInstance[];
  parts: CamPartInfo[];
  byId: Map<string, PartInstance>;
  plan: PlanResult | undefined;
  fetching: boolean;
  bit: number;
  selected: boolean;
  spot: { x: number; y: number };
  pxPerMm: number;
  sizing: { board: BoardV1; nest: BoardNest } | null;
  setSizing: (s: { board: BoardV1; nest: BoardNest } | null) => void;
  selInput: ReturnType<typeof settleInputOf> | null;
  selFixtures: NonNullable<BoardV1['fixtures']>;
  selOffcut: ReturnType<typeof largestOffcut> | null;
  dragging: ShapeDrag | null;
  dragInst: PartInstance | null | undefined;
  active: string | null;
  setActive: (id: string | null) => void;
  menu: boolean;
  setMenu: (open: boolean) => void;
  holds: HoldEditing;
  nestOptions: NestOptions;
  machine?: { w: number; h: number };
  holeMenu: { middle: HoleMiddle; at: { x: number; y: number }; plan: PlanResult | undefined } | null;
  setHoleMenu: (next: { middle: HoleMiddle; at: { x: number; y: number }; plan: PlanResult | undefined } | null) => void;
  holdMenu: number | null;
  setHoldMenu: (next: number | null) => void;
  deleteSelected: { current: (() => void) | undefined };
  onOpen: (id: string) => void;
  showBoard: (id: string) => void;
  onSelect: (id: string) => void;
  onBoardEdit: (board: BoardV1, note: string) => void;
  onBoardChange: (board: BoardV1) => void;
  onBoardSpacing?: (boardId: string, patch: { margin?: number; gap?: number }) => void;
  onNote: (note: string) => void;
  resizedTo: (w: number, h: number) => BoardV1;
  onResize: (w: number, h: number) => void;
  onHoldSizes: () => void;
  onTabSize: (key: 'width' | 'height', value: number) => void;
  onTabsMove?: (board: string, item: string, tabs: { x: number; y: number }[]) => void;
  onHoleChoice?: (partId: string, hole: number, choice: HoleChoice | undefined) => void;
  onApplyAll?: (relayout: boolean) => void;
  showOffer?: boolean;
  onDismissOffer?: () => void;
  /** True when reducing edge margin fixes this board's overflow. */
  marginFix?: boolean;
  partMenu: (board: JobBoard, item: string) => PartMenuProps;
  startDrag: (board: JobBoard, item: string, e: React.PointerEvent) => void;
  nudge: (board: JobBoard, item: string, e: React.KeyboardEvent) => void;
  nestOf: (b: JobBoard) => BoardNest;
}) {
  const { board } = boardJob;
  const { tool, edit, setEdit, selectedHold, setSelectedHold, selectedTab, setSelectedTab, bands, preview, commit } = holds;
  const holdTool = tool === 'tab' ? null : tool;
  const editing = edit?.board === board.id ? edit : null;
  const nest = editing ? onBoardOnly(editing.nest) : nestOf(boardJob);
  const here = selected && !isCut(board);
  const held = selectedHold?.board === board.id ? selectedHold.i : null;
  const shownFixtures = (selected && selFixtures) || (editing?.fixtures ?? board.fixtures ?? []);
  const pointed = editing ? (editing.i ?? shownFixtures.length - 1) : held;
  // Measured on what's shown, on the selected board only: these are a little work per pointer move.
  const input = selected ? selInput : null;
  const pointedAt = pointed === null ? undefined : shownFixtures[pointed];
  const offcut = selected ? selOffcut : null;
  const play =
    !input || !pointedAt || editing?.settled === null
      ? null
      : pointedAt.kind === 'clamp'
        ? { kind: 'clamp' as const, side: pointedAt.side, ...clampPlay(input.input, input.spots, pointedAt) }
        : { kind: 'screw' as const, x: pointedAt.x, y: pointedAt.y, r: screwPlay(input.input, input.spots, pointedAt) };
  const target = dragging?.target?.kind === 'drawing' && dragging.target.board === board.id ? dragging.target : null;
  const fits = dragInst && sameThickness(dragInst.thickness, board.thickness);
  const tabHeight = board.retention === 'tabs' ? board.tabs.height : undefined;
  // Only on tab boards: the badges are about parts whose tabs can't hold.
  const holdingOf = (id: string) => (board.retention === 'tabs' ? plan?.holding?.find(h => h.id === id)?.how : undefined);
  const unheld = new Set(nest.placements.filter(p => holdingOf(p.id) === 'unheld').map(p => p.id));
  const nutHits = nest.nutAbove < 0;
  const overflow = !!marginFix;
  const padPx = kBoardPad * pxPerMm;

  return (
    <section
      aria-label={`${boardLabel(board)} drawing`}
      data-board-drop={board.id}
      data-board-drawing
      title={selected ? undefined : `Edit ${boardLabel(board)}`}
      style={{ left: spot.x - padPx, top: spot.y - padPx }}
      onClick={e => {
        // Not what's on it, nor a menu or CAD callout of it (React brings a portal's clicks here too).
        const on = e.target as Element;
        if (
          !e.currentTarget.contains(on) ||
          on.closest('button,input,[data-part-marks],[data-unplaced],[data-cad-callout],[data-cad-callout-editor],[data-spacing-offer]')
        )
          return;
        onOpen(board.id);
      }}
      onDoubleClick={e => {
        if (
          !(e.target as Element).closest(
            '[data-item],[data-hold],[data-cad-callout],[data-cad-callout-editor],[data-spacing-offer],button,input'
          )
        )
          showBoard(board.id);
      }}
      className={cn(
        'absolute rounded-lg border border-transparent transition-colors',
        !selected && 'cursor-pointer hover:border-primary/40',
        selected && 'z-10 border-primary/60',
        dragging && fits && 'border-dashed border-primary/60',
        dragging && !fits && 'opacity-50',
        target && fits && 'border-solid border-primary bg-primary/5 ring-2 ring-primary',
        target && !target.drop?.at && 'border-red-500 ring-red-500'
      )}>
      <BoardLabel
        board={board}
        sized={sizing?.board.id === board.id ? sizing.board : board}
        nest={nest}
        unheld={unheld.size}
        nutHits={nutHits}
        fetching={fetching}
        left={padPx}
        // Leave vertical clearance above the board edge so the CAD `edge X mm` leader pill never overlaps the label.
        bottom={`calc(100% - ${padPx}px + 28px)`}
        maxWidth={(nest.board.w + 0.7 * kTableGap) * pxPerMm}>
        <DropStatus dragging={!!dragging} fits={!!fits} target={target} from={dragging?.from === board.id} />
      </BoardLabel>
      <div className="relative shrink-0">
        <NestView
          nest={nest}
          instances={instances}
          parts={parts}
          // Its tabs are for the layout it had: not over the one being dragged to.
          plan={sizing?.board.id === board.id ? undefined : plan}
          tabHeight={tabHeight}
          unit={kUnitPx / pxPerMm}
          pxPerMm={pxPerMm}
          padMm={kBoardPad}
          quiet={!here}
          label={
            boardSizeLabel(board, nest) === '–'
              ? `${boardLabel(board)}, empty`
              : `${boardLabel(board)}, ${fmt(nest.board.w)} by ${fmt(nest.board.h)} mm, with ${nest.placements.length} parts`
          }
          className={cn('block shrink-0 touch-none overflow-visible transition-opacity', fetching && plan && 'opacity-70')}
          dragging={dragging?.from === board.id ? dragging.item : null}
          preview={
            target && dragging
              ? target.drop?.at
                ? { item: dragging.item, at: target.drop.at, fits: true }
                : { item: dragging.item, at: target.at, fits: false }
              : null
          }
          onPartPointerDown={(item, e) => startDrag(boardJob, item, e)}
          onPartKeyDown={(item, e) => nudge(boardJob, item, e)}
          onPartFocus={item => {
            onSelect(board.id);
            setActive(item);
          }}
          onPartContextMenu={(item, e) => {
            e.preventDefault();
            onSelect(board.id);
            setActive(item);
            setMenu(true);
          }}
          unheld={unheld}
          fixtures={
            here
              ? {
                  tool: holdTool,
                  preview: editing && editing.i === null ? pointed : null,
                  moving: editing?.i ?? null,
                  refused: editing?.settled === null,
                  selected: held,
                  bands,
                  offcut,
                  play,
                  onHover: p => {
                    if (p && holdTool) preview(boardJob, holdTool, p, null);
                    else if (edit?.i === null) setEdit(null);
                  },
                  onPlace: p => {
                    if (!holdTool) return;
                    onSelect(board.id);
                    // A click without hovering first (a finger): where it landed.
                    const f = {
                      ...fixtureAt(holdTool, p, board, boardJob.nest, instances, bit, {
                        ...nestOptions,
                        clampWidth: holds.newSizes.clamp.w,
                      }),
                      ...holds.newSizes[holdTool],
                    };
                    const fixtures = [...(board.fixtures ?? []), f];
                    const settled = settleBoard(board, instances, bit, fixtures, nestOptions);
                    setEdit(null);
                    if (!settled) {
                      onNote(
                        reserved(f, settleInputOf(board, boardJob.nest, instances, bit, nestOptions).input)
                          ? 'That spot is kept clear: the XY zero corner is where you probe.'
                          : `No room here on a ${boardJob.nest.board.w} × ${boardJob.nest.board.h} board. Slide along the edge, or use a bigger board.`
                      );
                      return;
                    }
                    setSelectedHold({ board: board.id, i: fixtures.length - 1 });
                    onBoardEdit(settled, layoutChange(boardJob.nest, nestBoard(settled, instances, bit, nestOptions), instances));
                  },
                  onSelect: k => {
                    onSelect(board.id);
                    setSelectedHold(k === null ? null : { board: board.id, i: k });
                  },
                  onDrag: (k, p) => {
                    const f = board.fixtures?.[k];
                    if (f) preview(boardJob, f.kind, p, k);
                  },
                  onDrop: () => commit(boardJob),
                  onMenu: setHoldMenu,
                  onRemove: k => {
                    setSelectedHold(null);
                    onBoardEdit(
                      { ...board, fixtures: (board.fixtures ?? []).filter((_, j) => j !== k) },
                      'Removed. Parts stay where they are; Tighten layout closes the gaps.'
                    );
                  },
                }
              : undefined
          }
          tabTool={here && tool === 'tab'}
          selectedTab={selectedTab?.board === board.id ? selectedTab : null}
          onTabSelect={(part, k) => setSelectedTab({ board: board.id, part, i: k })}
          onTabsChange={
            onTabsMove && selected && board.retention === 'tabs' && !holdTool ? (item, tabs) => onTabsMove(board.id, item, tabs) : undefined
          }
          onHole={here && onHoleChoice && !fetching ? (middle, at) => setHoleMenu({ middle, at, plan }) : undefined}
        />
        {!isCut(board) && !tool && !dragging && !editing && sizing?.board.id !== board.id && (
          <BoardCadCallouts
            boardName={board.name}
            nest={nest}
            instances={instances}
            pxPerMm={pxPerMm}
            padPx={padPx}
            bit={bit}
            overflow={overflow}
            selected={selected}
            onSelectBoard={() => onSelect(board.id)}
            onMargin={margin => (onBoardSpacing ? onBoardSpacing(board.id, { margin }) : onBoardChange({ ...board, margin }))}
            onGap={gap => (onBoardSpacing ? onBoardSpacing(board.id, { gap }) : onBoardChange({ ...board, gap }))}
          />
        )}
        {here && !tool && !dragging && !editing && (
          <BoardOverlay
            nest={nest}
            pxPerMm={pxPerMm}
            padPx={padPx}
            machine={machine}
            overflow={overflow}
            showOffer={showOffer}
            onDismissOffer={onDismissOffer}
            tight={grip => {
              const most = (other: number) => {
                if (!machine) return 3000;
                return Math.max(machine.w, machine.h) === other ? Math.min(machine.w, machine.h) : Math.max(machine.w, machine.h);
              };
              const of = (side: 'w' | 'h') =>
                tightestSide(board, boardJob.nest, side, most(boardJob.nest.board[side === 'w' ? 'h' : 'w']), instances, bit, nestOptions);
              return { w: grip !== 'h' ? of('w') : undefined, h: grip !== 'w' ? of('h') : undefined };
            }}
            onDraft={size => {
              if (!size) return setSizing(null);
              const next = resizedTo(size.w, size.h);
              const nested = nestBoard(next, instances, bit, nestOptions);
              setSizing({ board: next, nest: nested });
              const off = nested.unplaced.filter(id => !next.setAside?.[id]).map(id => byId.get(id)?.name ?? id);
              onNote(
                `${nested.board.w} × ${nested.board.h} mm · ${((nested.board.w * nested.board.h) / 1e6).toFixed(2)} m² · ${Math.round(nested.yield * 100)} % yield` +
                  (off.length
                    ? ` · ${off.join(', ')} ${off.length === 1 ? 'goes' : 'go'} off the board. Drag back to keep ${off.length === 1 ? 'it' : 'them'}.`
                    : '')
              );
            }}
            onResize={onResize}
            onApplyAll={onApplyAll}
          />
        )}
        {here && !tool && !dragging && !editing && (
          <BoardSelectionOverlays
            boardJob={boardJob}
            boards={boards}
            nest={nest}
            plan={plan}
            fetching={fetching}
            byId={byId}
            instances={instances}
            pxPerMm={pxPerMm}
            padPx={padPx}
            shownFixtures={shownFixtures}
            held={held}
            holds={holds}
            onBoardEdit={onBoardEdit}
            onHoldSizes={onHoldSizes}
            onTabSize={onTabSize}
            onTabsMove={onTabsMove}
            onHoleChoice={onHoleChoice}
            partMenu={partMenu}
            holeMenu={holeMenu}
            setHoleMenu={setHoleMenu}
            holdMenu={holdMenu}
            setHoldMenu={setHoldMenu}
            deleteSelected={deleteSelected}
          />
        )}
        {/* On each part's upper right corner: its pin and holding badges, and the ⋯ menu of the part last touched. */}
        {!dragging &&
          !tool &&
          nest.placements.map(p => {
            const inst = byId.get(p.id);
            if (!inst) return null;
            const r = placedRect(p, inst);
            const pinned = !!board.pinned?.includes(p.id);
            const holding = holdingOf(p.id);
            const mine = active === p.id;
            if (!pinned && (!holding || holding === 'placed') && !mine) return null;
            return (
              <div
                key={p.id}
                data-part-marks={inst.name}
                className="pointer-events-none absolute flex -translate-x-full items-center gap-0.5 p-0.5 *:pointer-events-auto"
                style={{ left: (r.x + r.w) * pxPerMm + padPx, top: (nest.board.h - r.y - r.h) * pxPerMm + padPx }}>
                <PartBadges pinned={pinned} holding={holding} />
                {mine && (
                  <DropdownMenu modal={false} open={menu} onOpenChange={setMenu}>
                    <DropdownMenuTrigger asChild>
                      <button
                        aria-label={`${inst.name} menu`}
                        title="Move it to another board, or unpin it"
                        className="rounded-full border bg-background px-1 text-muted-foreground shadow-sm hover:text-foreground">
                        <MoreHorizontal className="size-3.5" />
                      </button>
                    </DropdownMenuTrigger>
                    <PartMenuContent {...partMenu(boardJob, p.id)} />
                  </DropdownMenu>
                )}
              </div>
            );
          })}
      </div>
    </section>
  );
}
