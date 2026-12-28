import type { HoleChoice, HoleMiddle } from '@wbcnc/cam';
import type { Fixture } from '@wbcnc/cam/settle';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { Ruler, Trash2, WandSparkles } from 'lucide-react';
import type { BoardNest, BoardV1, PartInstance } from '../boards';
import type { PlanResult } from '../camTypes';
import type { JobBoard } from '../useJobBoards';
import { HoleMenu } from './HoleMenu';
import { tabSpots, toPartFrame } from './outline';
import type { PartMenuProps } from './PartMenu';
import { SelectionBar } from './SelectionBar';
import type { HoldEditing, HoldSizeKey } from './useHoldEditing';

/** Hold/tab selection bars, through-hole context menu, and fixture context menu for an active board card. */
export function BoardSelectionOverlays({
  boardJob,
  boards,
  nest,
  plan,
  fetching,
  byId,
  instances,
  pxPerMm,
  padPx,
  shownFixtures,
  held,
  holds,
  onBoardEdit,
  onHoldSizes,
  onTabSize,
  onTabsMove,
  onHoleChoice,
  partMenu,
  holeMenu,
  setHoleMenu,
  holdMenu,
  setHoldMenu,
  deleteSelected,
}: {
  boardJob: JobBoard;
  boards: JobBoard[];
  nest: BoardNest;
  plan: PlanResult | undefined;
  fetching: boolean;
  byId: Map<string, PartInstance>;
  instances: PartInstance[];
  pxPerMm: number;
  padPx: number;
  shownFixtures: Fixture[];
  held: number | null;
  holds: HoldEditing;
  onBoardEdit: (board: BoardV1, note: string) => void;
  onHoldSizes: () => void;
  onTabSize: (key: 'width' | 'height', value: number) => void;
  onTabsMove?: (board: string, item: string, tabs: { x: number; y: number }[]) => void;
  onHoleChoice?: (partId: string, hole: number, choice: HoleChoice | undefined) => void;
  partMenu: (board: JobBoard, item: string) => PartMenuProps;
  holeMenu: { middle: HoleMiddle; at: { x: number; y: number }; plan: PlanResult | undefined } | null;
  setHoleMenu: (next: { middle: HoleMiddle; at: { x: number; y: number }; plan: PlanResult | undefined } | null) => void;
  holdMenu: number | null;
  setHoldMenu: (next: number | null) => void;
  deleteSelected: { current: (() => void) | undefined };
}) {
  const { board } = boardJob;
  const { selectedTab, setSelectedHold, setSelectedTab } = holds;
  const isCutBoard = (b: BoardV1) => !!(b.cut?.keys.length || b.cut?.startedKeys?.length);
  return (
    <>
      {held !== null &&
        nest.holds[held] &&
        (() => {
          const hp = nest.holds[held];
          const kind = hp.kind;
          const name = kind === 'clamp' ? 'clamp' : 'screw';
          const onBoard = holds.countOf(kind, false);
          const onAllBoards = holds.countOf(kind, true);
          const remove = () => {
            setSelectedHold(null);
            onBoardEdit(
              { ...board, fixtures: (board.fixtures ?? []).filter((_, j) => j !== held) },
              'Removed. Parts stay where they are; Tighten layout closes the gaps.'
            );
          };
          deleteSelected.current = remove;
          return (
            <SelectionBar<HoldSizeKey>
              key={`hold-${held}`}
              id={`hold-${held}`}
              title={
                kind === 'clamp'
                  ? `Clamp · ${shownFixtures[held]?.kind === 'clamp' ? (shownFixtures[held] as { side: string }).side : ''} edge`
                  : 'Screw'
              }
              at={{ x: hp.x * pxPerMm + padPx, y: (nest.board.h - hp.y) * pxPerMm + padPx }}
              fields={
                kind === 'clamp'
                  ? [
                      { key: 'w', label: 'Width', value: hp.w ?? 0 },
                      { key: 'd', label: 'Reach', value: hp.d },
                      { key: 'height', label: 'Height', value: hp.height ?? 0 },
                    ]
                  : [
                      { key: 'd', label: 'Head ⌀', value: hp.d },
                      { key: 'height', label: 'Height', value: hp.height ?? 0 },
                    ]
              }
              onField={(key, value) => holds.setHoldSize(held, key, value)}
              scopes={[
                ...(onBoard > 1 ? [{ id: 'board', label: `all ${onBoard} on this board` }] : []),
                ...(onAllBoards > onBoard ? [{ id: 'all', label: `all ${onAllBoards} on all boards` }] : []),
              ]}
              onApply={(scope, key, value) => holds.applyHoldSize(kind, key, value, scope === 'all')}
              onDelete={remove}
              deleteLabel={`Delete this ${name}`}
              menu={[
                {
                  label: `Delete all ${name}s on this board`,
                  icon: <Trash2 className="size-4" />,
                  onSelect: () => holds.removeAllHolds(kind),
                },
                { label: 'Clamp and screw sizes…', icon: <Ruler className="size-4" />, onSelect: onHoldSizes },
              ]}
            />
          );
        })()}
      {selectedTab?.board === board.id &&
        (() => {
          const hold = plan?.hold?.find(h => h.id === selectedTab.part);
          const tab = hold?.tabs[selectedTab.i];
          const p = nest.placements.find(q => q.id === selectedTab.part);
          const inst = p && byId.get(p.id);
          if (!hold || !tab || !p || !inst) return null;
          const spots = tabSpots(hold.tabs);
          const remove =
            spots.length > 1 && onTabsMove
              ? () => {
                  const rest = spots.filter(q => Math.hypot(q.x - tab.at.x, q.y - tab.at.y) >= 1);
                  setSelectedTab(null);
                  onTabsMove(
                    board.id,
                    p.id,
                    rest.map(q => toPartFrame(p, inst.size, q))
                  );
                }
              : undefined;
          deleteSelected.current = remove;
          const reset = partMenu(boardJob, p.id).onTabsReset;
          const others = boards.filter(x => x.board.retention === 'tabs' && !isCutBoard(x.board)).length;
          return (
            <SelectionBar<'width' | 'height'>
              key={`tab-${selectedTab.part}-${selectedTab.i}`}
              id="tab"
              title={`Tab · ${inst.name}`}
              note="Size: all tabs on this board"
              at={{ x: tab.at.x * pxPerMm + padPx, y: (nest.board.h - tab.at.y) * pxPerMm + padPx }}
              fields={[
                { key: 'width', label: 'Length', value: board.tabs.width },
                { key: 'height', label: 'Height', value: board.tabs.height },
              ]}
              onField={onTabSize}
              scopes={others > 1 ? [{ id: 'all', label: `tabs on all ${others} boards` }] : []}
              onApply={(_, key, value) => holds.setTabSize(key, value, true)}
              onDelete={remove}
              deleteLabel="Delete this tab"
              menu={
                reset
                  ? [
                      {
                        label: 'Place this part’s tabs automatically',
                        icon: <WandSparkles className="size-4" />,
                        onSelect: () => {
                          setSelectedTab(null);
                          reset();
                        },
                      },
                    ]
                  : []
              }
            />
          );
        })()}
      {holeMenu && onHoleChoice && !fetching && holeMenu.plan === plan && (
        <HoleMenu
          {...holeMenu}
          left={holeMenu.at.x * pxPerMm + padPx}
          top={(nest.board.h - holeMenu.at.y) * pxPerMm + padPx}
          onClose={() => setHoleMenu(null)}
          onChoose={choice => {
            if (fetching || holeMenu.plan !== plan) return;
            const partId = instances.find(i => i.id === holeMenu.middle.part)?.partId;
            if (partId) onHoleChoice(partId, holeMenu.middle.hole, choice);
          }}
        />
      )}
      {holdMenu !== null && nest.holds[holdMenu] && (
        <DropdownMenu modal={false} open onOpenChange={open => !open && setHoldMenu(null)}>
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              className="absolute"
              style={{
                left: nest.holds[holdMenu].x * pxPerMm + padPx,
                top: (nest.board.h - nest.holds[holdMenu].y) * pxPerMm + padPx,
              }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onSelect={onHoldSizes}>Clamp and screw sizes…</DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                const fixtures = (board.fixtures ?? []).filter((_, j) => j !== holdMenu);
                setSelectedHold(null);
                onBoardEdit({ ...board, fixtures }, 'Removed. Parts stay where they are; Tighten layout closes the gaps.');
              }}>
              Remove this {nest.holds[holdMenu].kind}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
}
