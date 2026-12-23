import { DropdownMenu, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { MoreHorizontal } from 'lucide-react';
import { placedRect, type BoardNest, type PartInstance } from '../boards';
import type { JobBoard } from '../useJobBoards';
import { PartBadges, PartMenuContent, type PartHolding, type PartMenuProps } from './PartMenu';

/** On each part's upper right corner: its pin and holding badges, and the ⋯ menu of the part last touched. */
export function PartMarksOverlay({
  jobBoard,
  nest,
  byId,
  pxPerMm,
  padPx,
  active,
  menu,
  onMenuChange,
  holdingOf,
  partMenu,
}: {
  jobBoard: JobBoard;
  nest: BoardNest;
  byId: Map<string, PartInstance>;
  pxPerMm: number;
  padPx: number;
  active: string | null;
  menu: boolean;
  onMenuChange: (open: boolean) => void;
  holdingOf: (id: string) => PartHolding | undefined;
  partMenu: (board: JobBoard, item: string) => PartMenuProps;
}) {
  const { board } = jobBoard;
  return (
    <>
      {nest.placements.map(p => {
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
              <DropdownMenu modal={false} open={menu} onOpenChange={onMenuChange}>
                <DropdownMenuTrigger asChild>
                  <button
                    aria-label={`${inst.name} menu`}
                    title="Move it to another board, or unpin it"
                    className="rounded-full border bg-background px-1 text-muted-foreground shadow-sm hover:text-foreground">
                    <MoreHorizontal className="size-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <PartMenuContent {...partMenu(jobBoard, p.id)} />
              </DropdownMenu>
            )}
          </div>
        );
      })}
    </>
  );
}
