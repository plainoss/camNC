import { cn } from '@wbcnc/ui/lib/utils';
import { PageHeader } from '@/components/page-header';
import { CamPage } from '@/cam/CamPage';
import { NoPartsToMill } from '@/cam/NoPartsToMill';
import {
  autoFillFromStock,
  boardLabel,
  boardNameProblem,
  changesCutBoard,
  cutLabel,
  dropPart,
  flipOf,
  freezeSpacing,
  holdVerdict,
  cutBoardWith,
  isCut,
  layoutSummary,
  nestBoard,
  newBoard,
  relayoutBoard,
  resizedBoard,
  respaceBoard,
  restoreBoards,
  rotatePart,
  setAsidePart,
  stockTopOf,
  physicalSheetIdOf,
  startOverBoard,
  type BoardV1,
  type PartDrop,
  type PartInstance,
  type PartPosition,
  type RotationPolicy,
} from '@/cam/boards';
import { onlyFor } from '@/cam/boards/keys';
import { BoardDrawings } from '@/cam/boards/BoardDrawings';
import { HoldSizesDialog } from '@/cam/boards/HoldSizesDialog';
import { HoldTools } from '@/cam/boards/HoldTools';
import { MarginFixBar } from '@/cam/boards/MarginFixBar';
import { UnifiedBoardsSidebar } from '@/cam/boards/UnifiedBoardsSidebar';
import { findBoardMarginFixes } from '@/cam/boards/marginFix';
import {
  placeOffBoard as placeOffBoardsOf,
  placeOffBoardNote,
  tooBigForMachine,
  tooBigReason,
  unpinned,
  withoutPart as without,
  freshBoardFor,
  moveOnto,
  moveRefusedNote,
} from '@/cam/boards/placeOffBoard';
import { applySetupToAll, prepareGlobalRelayout, restorePhysicalBoardSetup } from '@/cam/boards/globalSetup';
import { tabRoomFix } from '@/cam/boards/spacing';
import { useHoldEditing } from '@/cam/boards/useHoldEditing';
import type { PartMenuProps } from '@/cam/boards/PartMenu';
import type { JobBoard } from '@/cam/useJobBoards';
import type { ModelImport, PlanResult } from '@/cam/camTypes';
import { useHoldHardware } from '@/cam/holdHardware';
import { BitChip } from '@/cam/plan/BitPicker';
import { isManufacturingLocked } from '@/cam/machine/camMachine';
import { camKeys, useBoardPlans, useCamJob, useCamModel, useSaveCamJob } from '@/cam/camQueries';
import type { CamJobV1 } from '@/cam/jobDb';
import { CamJobBar } from '@/cam/CamJobBar';
import { clearDesignIssue } from '@/cam/designTabAnchors';
import { forgetCut } from '@/cam/machine/camMachine';
import { Hint } from '@/cam/Hint';
import { bitKey } from '@/cam/cuttingData';
import { kDefaultPlan, withHoleChoice } from '@/cam/planSettings';
import { useAutoBitPlan } from '@/cam/plan/autoBit';
import { holeChoiceKey } from '@/cam/holeChoices';
import { useToolLibrary } from '@/cam/toolLibrary';
import { useJobBoards, useMachineArea } from '@/cam/useJobBoards';
import { useQueryClient } from '@tanstack/react-query';
import { createFileRoute, Link, useParams, useSearch } from '@tanstack/react-router';
import { zodValidator } from '@tanstack/zod-adapter';
import { z } from 'zod';
import { Button } from '@wbcnc/ui/components/button';
import { LoadingSpinner } from '@wbcnc/ui/components/loading-spinner';
import { X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

export const Route = createFileRoute('/cam/$jobId/boards')({
  component: BoardsStep,
  // The board to show first (from the machine's top view: "Layout in CAM").
  validateSearch: zodValidator(z.object({ board: z.string().optional() })),
});

/** Step 2: which parts go on which board, how they are nested and held down: the job, as far as it's there. */
function BoardsStep() {
  const { jobId } = useParams({ from: '/cam/$jobId/boards' });
  const { data: job, isPending } = useCamJob(jobId);
  const model = useCamModel(job);
  const save = useSaveCamJob(job);
  const { instances, boards, changed } = useJobBoards(job, model.data);
  // While a board is planned again (a part moved, Min # changed), its tabs stay drawn as they were, dimmed.
  const plans = useBoardPlans(
    job,
    boards.map(b => ({ request: b.request, material: b.board.material })),
    !!model.data,
    { keepShown: true }
  );
  const { board: boardParam } = useSearch({ from: '/cam/$jobId/boards' });

  // A new job, or one on camNC's earlier pick, gets a bit that reaches through its thickest board.
  const autoPlan = useAutoBitPlan(job, boards);
  const autoKey = autoPlan && `${bitKey(autoPlan.bit)}@${autoPlan.autoBit?.depth}`;
  // Persist the derived boards once (first visit, or parts changed in the Model step). A new bit goes first: the boards
  // are nested again for it, and saved after.
  useEffect(() => {
    if (job && autoPlan) save.mutate({ ...job, plan: autoPlan });
    else if (job && changed) save.mutate({ ...job, boards: boards.map(b => b.board) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.id, changed, autoKey]);

  if (isPending) return <Shell />;
  if (!job) return <Shell message="This job doesn't exist (any more)." />;
  const bar = (
    <CamJobBar
      job={job}
      actions={
        <>
          {instances.length > 0 && boards.length > 0 && (
            <p role="status" aria-label="Layout result" className="text-xs text-muted-foreground">
              {layoutSummary(boards)}
            </p>
          )}
          {/* The bit sets the margin and gap between parts: choose it before nesting. */}
          <BitChip
            value={job.plan ?? kDefaultPlan}
            onChange={plan => {
              // A cut board keeps its spacing: its parts are where they were cut.
              const was = (job.plan ?? kDefaultPlan).bit.diameter;
              const frozen = job.boards?.map(b => (isCut(b) ? freezeSpacing([b], was)[0] : b));
              save.mutate({ ...job, plan, ...(frozen && plan.bit.diameter !== was && { boards: frozen }) });
            }}
          />
          {model.data && !instances.length ? (
            <Hint text="No part is milled: tick parts in the Model step to plan their toolpaths." wrap>
              <Button size="sm" disabled>
                Next: Plan
              </Button>
            </Hint>
          ) : (
            <Button size="sm" asChild>
              <Link to="/cam/$jobId/plan" params={{ jobId: job.id }}>
                Next: Plan
              </Link>
            </Button>
          )}
        </>
      }
    />
  );
  if (model.isError) return <Shell bar={bar} message={model.error.message} />;
  if (!model.data) return <Shell bar={bar} loading={`Reading ${job.fileName}…`} />;
  // Every part unticked in the Model step: boards may be left over, but nothing goes on them.
  if (!boards.length || !instances.length)
    return (
      <Shell bar={bar}>
        <NoPartsToMill jobId={job.id} />
      </Shell>
    );

  return (
    <Shell bar={bar}>
      <BoardsEditor
        job={job}
        parts={model.data.parts}
        instances={instances}
        boards={boards}
        plans={plans}
        firstBoard={boardParam}
        save={save.mutate}
      />
    </Shell>
  );
}

/** The boards of a job with parts to mill, on one table: the sidebar is about the board selected, or about all of them. */
function BoardsEditor({
  job,
  parts,
  instances,
  boards,
  plans,
  firstBoard,
  save,
}: {
  job: CamJobV1;
  parts: ModelImport['parts'];
  instances: PartInstance[];
  boards: JobBoard[];
  plans: { data?: PlanResult; isFetching: boolean; isPlaceholderData?: boolean }[];
  /** The board to show first, if any. */
  firstBoard?: string;
  save: (job: CamJobV1) => void;
}) {
  const queryClient = useQueryClient();
  const [selectedId, setSelectedId] = useState<string | null>(firstBoard ?? null);
  // Which view the rail zooms to (`All boards` overview vs focused board); the unified sidebar always shows both sections.
  const [panel, setPanel] = useState<'board' | 'all'>('board');
  const [spacingOfferBoardId, setSpacingOfferBoardId] = useState<string | null>(null);
  const [holdSizes, setHoldSizes] = useState(false);
  const hardware = useHoldHardware(s => s.hardware);
  // The machine's work area, when it is set up: no board comes out bigger (stock cut down, fitted boards and borders).
  const machine = useMachineArea();
  // What just happened on the drawing, and the boards before each change, to go back to.
  // Everything this step has to say goes in its one status box, each message replacing the last.
  const [notice, setNotice] = useState<{ text: string; undo?: () => boolean | void }>({ text: '' });
  const note = notice.text;
  const setNote = (text: string, undo?: () => boolean | void) => setNotice({ text, undo });
  const history = useRef<BoardV1[][]>([]);
  const future = useRef<BoardV1[][]>([]);
  const plan = job.plan ?? kDefaultPlan;
  const selected = boards.find(b => b.board.id === selectedId) ?? boards[0];
  // A cut board stays as it was cut: a change to its layout or holds is refused, until "Start over".
  const saveBoards = (next: BoardV1[]) => {
    const byNewId = new Map(next.map(b => [b.id, b]));
    const cut = boards.find(b => changesCutBoard(b.board, byNewId.get(b.board.id)));
    if (cut) {
      setNote(
        `Board ${cut.board.name} is ${cutLabel(cut.board).toLowerCase()}: its parts and holds stay as they are. Start over to change them.`
      );
      return false;
    }
    history.current = [...history.current.slice(-49), boards.map(b => b.board)];
    future.current = [];
    save({ ...job, boards: next });
    return true;
  };
  const nestOptions = { stickout: plan.bit.stickout, hardware, machine, preserveLayout: !!job.design };
  const startOver = (board: BoardV1) => {
    if (isManufacturingLocked()) {
      setNote('Review or dismiss the machine job before starting over.');
      return;
    }
    const { cut } = board;
    const rest = startOverBoard(board);
    history.current = [];
    future.current = [];
    save({ ...job, boards: boards.map(b => (b.board.id === board.id ? rest : b.board)) });
    forgetCut(job.id, board.id);
    setNote(
      `Board ${board.name} can be changed again. What was cut on it is forgotten: at the machine, all its programs are to cut again.`,
      () => {
        const latest = queryClient.getQueryData<CamJobV1>(camKeys.job(job.id)) ?? job;
        const current = latest.boards?.find(b => b.id === board.id);
        if (!current || physicalSheetIdOf(current) !== physicalSheetIdOf(rest) || isCut(current)) {
          setNote('This replacement sheet has changed or been used. Its physical history cannot be undone.');
          return false;
        }
        save({
          ...latest,
          boards: latest.boards!.map(b => (b.id === board.id ? { ...b, cut, physicalSheetId: physicalSheetIdOf(board) } : b)),
        });
        return true;
      }
    );
  };
  const updateBoard = (b: BoardV1) => saveBoards(boards.map(x => (x.board.id === b.id ? b : x.board)));
  const open = (id: string) => {
    setSelectedId(id);
    setPanel('board');
  };
  /** The selected board at this size, laid out for it. A fitted board with nothing on it is only its margins: one side set sets both. */
  const resizedTo = (w: number, h: number) => {
    const { board, nest } = selected;
    const empty = board.size.fit && !nest.placements.length;
    const size = empty && h === nest.board.h ? { w, h: w } : empty && w === nest.board.w ? { w: h, h } : { w, h };
    return resizedBoard(board, nest, size, instances, plan.bit.diameter, nestOptions);
  };
  /** A new size, however it's given: the board is laid out for it, and says what no longer fits. */
  const resize = (w: number, h: number) => {
    const before = boards.map(b => b.board);
    const next = resizedTo(w, h);
    if (!updateBoard(next)) return;
    const nested = nestBoard(next, instances, plan.bit.diameter, nestOptions);
    const off = nested.unplaced.filter(id => !next.setAside?.[id]).map(id => byId.get(id)?.name ?? id);
    setNote(
      `${boardLabel(next)} is fixed at ${nested.board.w} × ${nested.board.h} mm.${
        off.length ? ` ${off.join(', ')} ${off.length === 1 ? 'doesn’t' : 'don’t'} fit and moved off it.` : ''
      }`,
      undoTo(before)
    );
  };
  /** Changed where it's drawn or in its settings: the parts make room for what that takes. */
  const respaced = (next: BoardV1) => {
    const clean =
      !next.taped && next.retention !== 'none' && next.allowInHole !== undefined
        ? (() => {
            const { allowInHole: _ignored, ...rest } = next;
            return rest;
          })()
        : next;
    const now = selected.nest.board;
    if (!clean.size.fit && (clean.size.w !== now.w || clean.size.h !== now.h)) return resize(clean.size.w, clean.size.h);
    return updateBoard(respaceBoard(selected.board, clean, instances, plan.bit.diameter, nestOptions));
  };
  /** Update margin or gap on any board (from its CAD callout or the sidebar) and open the "Apply to all boards" offer. */
  const updateBoardSpacing = (boardId: string, patch: { margin?: number; gap?: number }) => {
    const target = boards.find(b => b.board.id === boardId);
    if (!target || isCut(target.board)) return false;
    const next = respaceBoard(target.board, { ...target.board, ...patch }, instances, plan.bit.diameter, nestOptions);
    if (!updateBoard(next)) return false;
    setSelectedId(boardId);
    setSpacingOfferBoardId(boardId);
    return true;
  };
  /** One-click overflow rescue from the live amber bar: lower margin (and optionally switch Tabs -> Bottom skin). */
  const applyMarginFix = (boardId: string, margin: number, useSkin = false) => {
    const target = boards.find(b => b.board.id === boardId);
    if (!target || isCut(target.board)) return;
    const before = boards.map(b => b.board);
    const patched: BoardV1 = {
      ...target.board,
      margin,
      ...(useSkin ? { retention: 'skin' as const } : {}),
    };
    const respacedNext = respaceBoard(target.board, patched, instances, plan.bit.diameter, nestOptions);
    // If respace kept a partial layout that still drops parts, re-nest cleanly at the new margin so every part returns.
    const stillUnplaced = nestBoard(respacedNext, instances, plan.bit.diameter, nestOptions).unplaced.some(id => !patched.setAside?.[id]);
    const finalBoard = stillUnplaced ? { ...patched, layout: undefined } : respacedNext;
    if (!updateBoard(finalBoard)) return;
    setSelectedId(boardId);
    setSpacingOfferBoardId(boardId);
    setNote(
      useSkin
        ? `Board ${target.board.name} switched to bottom skin at ${+margin.toFixed(1)} mm edge margin.`
        : `Board ${target.board.name} edge margin set to ${+margin.toFixed(1)} mm.`,
      undoTo(before)
    );
  };
  const applyNestPolicy = (updated: BoardV1) => {
    if (isCut(updated)) return;
    if (updated.pinned?.length) {
      const nextLayout = updated.layout ? { ...updated.layout, at: onlyFor(updated.layout.at, updated.pinned) } : undefined;
      updateBoard({ ...updated, ...(nextLayout ? { layout: nextLayout } : {}) });
    } else {
      updateBoard(relayoutBoard(updated, instances, plan.bit.diameter, nestOptions));
    }
  };
  const setBoardRotation = (rotation: RotationPolicy) => {
    const { rotation: _prev, ...rest } = selected.board;
    applyNestPolicy(rotation === 'grain' ? rest : { ...rest, rotation });
  };
  const setBoardAllowInHole = (allow: boolean) => {
    const defaultAllow = !!selected.board.taped || selected.board.retention === 'none';
    const { allowInHole: _prev, ...rest } = selected.board;
    applyNestPolicy(allow === defaultAllow ? rest : { ...rest, allowInHole: allow });
  };
  const rename = (name: string) => {
    const problem = boardNameProblem(
      name,
      boards.map(b => b.board),
      selected.board.id
    );
    if (problem) setNote(problem);
    else updateBoard({ ...selected.board, name });
    return !problem;
  };
  const holds = useHoldEditing({
    boards,
    selectedId: selected.board.id,
    instances,
    bit: plan.bit.diameter,
    nestOptions,
    machine,
    onNote: setNote,
    active: true,
    onBoardEdit: (b, text) => {
      setNote(text);
      updateBoard(b);
    },
    onBoardsEdit: (next, text) => {
      setNote(text);
      saveBoards(next);
    },
  });
  const undo = history.current.length
    ? () => {
        const before = history.current.at(-1)!;
        history.current = history.current.slice(0, -1);
        future.current = [...future.current, boards.map(b => b.board)];
        setNote('Undone.');
        const latest = queryClient.getQueryData<CamJobV1>(camKeys.job(job.id)) ?? job;
        save({ ...latest, boards: restoreBoards(before, latest.boards ?? []) });
      }
    : undefined;
  const redo = future.current.length
    ? () => {
        const after = future.current.at(-1)!;
        future.current = future.current.slice(0, -1);
        history.current = [...history.current, boards.map(b => b.board)];
        setNote('Redone.');
        const latest = queryClient.getQueryData<CamJobV1>(camKeys.job(job.id)) ?? job;
        save({ ...latest, boards: restoreBoards(after, latest.boards ?? []) });
      }
    : undefined;
  const undoKeys = useRef({ undo, redo });
  undoKeys.current = { undo, redo };
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if ((e.target as HTMLElement | null)?.closest?.('input,textarea,select,[contenteditable="true"]')) return;
      const k = e.key.toLowerCase();
      if (k !== 'z' && k !== 'y') return;
      e.preventDefault();
      (k === 'y' || e.shiftKey ? undoKeys.current.redo : undoKeys.current.undo)?.();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  // A message goes once it's had time to be read; with a tool in hand it says what's under the pointer, so it stays.
  useEffect(() => {
    if (!note || holds.tool) return;
    const t = setTimeout(() => setNote(''), 6000 + 50 * note.length);
    return () => clearTimeout(t);
  }, [note, holds.tool]);
  const byId = new Map(instances.map(i => [i.id, i]));

  const move = (itemId: string, boardId: string) => {
    const target = boards.find(b => b.board.id === boardId)?.board;
    const inst = byId.get(itemId);
    if (!target || !inst) return false;
    if (+inst.thickness.toFixed(1) !== target.thickness) {
      setNote(`${inst.name} is ${+inst.thickness.toFixed(1)} mm thick, board ${target.name} is ${target.thickness} mm.`);
      return false;
    }
    // Moved by hand: pinned to the target board, so auto-fill leaves it there. Onto a full board it stays put.
    const moved = moveOnto(target, itemId, instances, plan.bit.diameter, nestOptions);
    if ('full' in moved) {
      setNote(moveRefusedNote(inst.name, target, moved.full));
      return false;
    }
    saveBoards(boards.map(({ board }) => (board.id === boardId ? moved.board : without(board, itemId))));
    setSelectedId(boardId);
    return true;
  };

  // Dropped on the table: it stays on its board's list, off the board.
  const setAside = (itemId: string, at: PartPosition) => {
    const from = boards.find(b => b.board.items.includes(itemId))?.board;
    if (from && updateBoard(setAsidePart(from, itemId, at)))
      setNote(`${byId.get(itemId)?.name ?? itemId} is off the board and won’t be cut.`);
  };

  /** Every part off a board that isn't cut, onto a board or a new one; a part too big for the machine stays. */
  const placeOffBoard = () => {
    const before = boards.map(b => b.board);
    const res = placeOffBoardsOf(boards, instances, plan.bit.diameter, nestOptions, hasRepair);
    const text = placeOffBoardNote(res, instances, machine);
    if (!res.placed.length) return setNote(text);
    if (saveBoards(res.boards)) setNote(text, undoTo(before));
  };

  // One board per thickness to start with: a new board, with the body on it.
  const toNewBoard = (itemId: string) => {
    const inst = byId.get(itemId);
    const from = boards.find(b => b.board.items.includes(itemId))?.board;
    if (!inst || !from) return;
    // A new board wouldn't hold it either: no empty board, the reason instead.
    const big = tooBigForMachine(from, itemId, instances, plan.bit.diameter, nestOptions, inst.thickness);
    if (big && machine) return setNote(`${tooBigReason(inst, machine, big.margin)} It stays where it is.`);
    const b = freshBoardFor(
      boards.map(x => x.board),
      from,
      itemId,
      inst.thickness
    );
    saveBoards([...boards.map(({ board }) => without(board, itemId)), b]);
    setSelectedId(b.id);
  };

  const unpin = (itemId: string) =>
    saveBoards(boards.map(({ board }) => (board.pinned?.includes(itemId) ? { ...board, pinned: unpinned(board, itemId) } : board)));

  // The body on the target board as `dropPart` laid it out (positioned there, or in the nest), off every other board.
  const place = (itemId: string, target: BoardV1) =>
    saveBoards(boards.map(({ board }) => (board.id === target.id ? target : without(board, itemId))));

  // Dragged onto a board's drawing, or onto it in the rail (the board being edited stays open).
  const dropOn = (itemId: string, boardId: string, drop: PartDrop | null, fromRail?: boolean) => {
    const target = boards.find(b => b.board.id === boardId)?.board;
    const inst = byId.get(itemId);
    if (!target || !inst) return;
    if (+inst.thickness.toFixed(1) !== target.thickness) {
      setNote(`${inst.name} is ${+inst.thickness.toFixed(1)} mm thick, board ${target.name} is ${target.thickness} mm.`);
      return;
    }
    if (!drop) {
      setNote(`${inst.name} doesn’t fit on board ${target.name}.`);
      return;
    }
    place(itemId, drop.board);
    if (!fromRail) setSelectedId(boardId);
  };

  // Arrow keys: only to a free spot.
  const nudge = (itemId: string, boardId: string, at: PartPosition) => {
    const target = boards.find(b => b.board.id === boardId)?.board;
    if (!target) return;
    const drop = dropPart(target, instances, plan.bit.diameter, itemId, at, 0, nestOptions);
    if (drop.exact) place(itemId, drop.board);
  };

  // Auto-fill and re-layout replace the user's grouping: offer the way back. Undo restores the boards on the latest
  // job (the stock list may have changed since).
  const undoTo = (before: BoardV1[]) => () => {
    const latest = queryClient.getQueryData<CamJobV1>(camKeys.job(job.id)) ?? job;
    save({ ...latest, boards: restoreBoards(before, latest.boards ?? []) });
  };
  /** One board's parts nested afresh, around its fixtures: they stay on it, unpinned. */
  const relayout = (board: BoardV1) => {
    const before = boards.map(b => b.board);
    if (!saveBoards(before.map(b => (b.id === board.id ? relayoutBoard(b, instances, plan.bit.diameter, nestOptions) : b)))) return;
    setNote(`Board ${board.name} laid out again.`, undoTo(before));
  };
  /** Everything unpinned, then nested from scratch: from the stock list when there is one. */
  const relayoutAll = () => {
    const before = boards.map(b => b.board);
    const free = before.map(b => (isCut(b) ? b : relayoutBoard(b, instances, plan.bit.diameter, nestOptions)));
    if (!(job.stock ?? []).length) {
      saveBoards(free);
      return setNote('All boards laid out again.', undoTo(before));
    }
    autoFill(free, before);
  };
  const autoFill = (start = boards.map(b => b.board), before = start, stock = job.stock ?? []) => {
    if (!stock.length) return setNote('Add the boards you have to the stock list first.');
    // Cut boards stay as they are, with their parts: the rest is filled around them.
    const kept = start.filter(isCut);
    const onKept = new Set(kept.flatMap(b => b.items));
    const res = autoFillFromStock(
      start.filter(b => !isCut(b)),
      instances.filter(i => !onKept.has(i.id)),
      stock,
      plan.bit.diameter,
      plan.material,
      job.nestObjective ?? 'boards',
      machine,
      kept.map(b => b.name)
    );
    res.boards = restorePhysicalBoardSetup([...kept, ...res.boards], before);
    saveBoards(res.boards);
    const names = (ids: string[]) => ids.map(id => byId.get(id)?.name ?? id).join(', ');
    const returned = before
      .flatMap(b => Object.keys(b.setAside ?? {}))
      .filter(id =>
        res.boards.some(
          b =>
            b.items.includes(id) &&
            !b.setAside?.[id] &&
            nestBoard(b, instances, plan.bit.diameter, nestOptions).placements.some(p => p.id === id)
        )
      );
    const returnedNote = returned.length ? ` Set-aside parts brought back onto boards: ${names(returned)}.` : '';
    const problems = [
      res.tooBig.length && `${names(res.tooBig)}: too big for every stock board${machine ? ' and the machine' : ''}, even turned.`,
      res.short.length && `${names(res.short)}: not enough stock left, put on more boards of the stock's sizes.`,
    ].filter(Boolean);
    const stockBoards = res.boards.filter(b => !b.size.fit && stock.some(s => +s.thickness.toFixed(1) === b.thickness)).length;
    setNote(
      (problems.length ? problems.join(' ') : `Parts placed on ${stockBoards} ${stockBoards === 1 ? 'board' : 'boards'} from stock.`) +
        returnedNote,
      undoTo(before)
    );
  };

  /** Apply selected board's spacing and holds to all uncut boards, with Undo. */
  const applySetup = (relayout: boolean) => {
    const before = boards.map(b => b.board);
    if (!relayout) {
      const next = applySetupToAll(boards, selected.board, instances, plan.bit.diameter, nestOptions);
      if (saveBoards(next)) {
        setNote(`Applied ${boardLabel(selected.board)}’s setup to all boards.`, undoTo(before));
      }
      return;
    }
    const { free, effectiveStock } = prepareGlobalRelayout(
      boards,
      selected.board,
      instances,
      job.stock ?? [],
      plan.bit.diameter,
      nestOptions
    );
    if (!effectiveStock.length) {
      saveBoards(free);
      return setNote(`Applied ${boardLabel(selected.board)}’s setup and laid out all boards again.`, undoTo(before));
    }
    autoFill(free, before, effectiveStock);
  };

  const addBoard = () => {
    const b = newBoard(
      boards.map(x => x.board),
      selected.board.thickness,
      selected.board.material
    );
    saveBoards([...boards.map(x => x.board), b]);
    setSelectedId(b.id);
  };

  const planOf = (board: BoardV1) => plans[boards.findIndex(b => b.board.id === board.id)]?.data;
  /** A body's menu on the drawings: move it, rotate/flip it, unpin it. */
  const partMenu = ({ board, nest }: JobBoard, id: string): PartMenuProps => {
    const name = byId.get(id)?.name ?? id;
    const inst = byId.get(id);
    const placed = nest.placements.find(p => p.id === id);
    const aside = board.setAside?.[id];
    return {
      name,
      // Set aside: back onto its own board is a move too.
      targets: boards
        .filter(b => (b.board.id !== board.id || board.setAside?.[id]) && b.board.thickness === board.thickness)
        .map(b => b.board),
      onMoveTo: target => (target === 'new' ? toNewBoard(id) : void move(id, target)),
      noRoom: target => {
        const moved = moveOnto(target, id, instances, plan.bit.diameter, nestOptions);
        return 'full' in moved ? moved.full : undefined;
      },
      pinned: !!board.pinned?.includes(id),
      onUnpin: () => unpin(id),
      ...(!isCut(board) &&
        inst &&
        (placed || aside) && {
          allow45: board.rotation === 'free',
          onRotate: (deltaDeg: number) => {
            const res = rotatePart(board, instances, plan.bit.diameter, id, deltaDeg, nestOptions);
            if (res.rotated) updateBoard(res.board);
            else setNote(`${inst.name} doesn’t fit turned ${res.angleDeg}° on board ${board.name}.`);
          },
        }),
      onTabsReset: board.tabsAt?.[id]
        ? () => {
            const rest = { ...board.tabsAt };
            delete rest[id];
            updateBoard({ ...board, ...clearDesignIssue(board, id), tabsAt: Object.keys(rest).length ? rest : undefined });
          }
        : undefined,
    };
  };
  // What needs attention: on any board for what's off them, else on the selected board.
  const sel = selected.board,
    selNest = selected.nest;
  const missingReferences = job.design ? sel.items.filter(id => !byId.has(id)) : [];
  const tabRepairs = Object.entries(sel.designIssues ?? {});
  const changedThickness = job.design
    ? sel.items.filter(id => {
        const part = byId.get(id);
        return part && +part.thickness.toFixed(1) !== sel.thickness;
      })
    : [];
  // Removed parts, wrong thicknesses and broken tabs have their own repair messages.
  const hasRepair = (board: BoardV1, id: string) =>
    !!board.designIssues?.[id] || (!!job.design && (!byId.has(id) || +byId.get(id)!.thickness.toFixed(1) !== board.thickness));
  // Off the boards: a part that fits no board the machine holds says why, and "Place on boards" is for the others.
  // Each is nested alone on a new board: only again when the boards, parts, bit or machine change.
  const offBoard = useMemo(
    () =>
      boards.flatMap(({ board, nest }) =>
        nest.unplaced
          .filter(id => !hasRepair(board, id))
          .map(id => ({ id, big: isCut(board) ? null : tooBigForMachine(board, id, instances, plan.bit.diameter, nestOptions) }))
      ),
    // hasRepair and nestOptions are made each render from job.design, the instances, the bit, hardware and machine.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [boards, instances, job.design, plan.bit.diameter, plan.bit.stickout, hardware, machine]
  );
  // One line per reason: copies of a part (same name, same size) say it once.
  const tooBigNotes = [
    ...new Map(
      offBoard.flatMap(({ id, big }) => {
        const inst = byId.get(id);
        if (!big || !machine || !inst) return [];
        const text = tooBigReason(inst, machine, big.margin);
        return [[text, { id, text }] as const];
      })
    ).values(),
  ];
  const unplacedNames = offBoard.filter(o => !o.big).map(({ id }) => byId.get(id)?.name ?? id);
  const cantHold = sel.retention === 'tabs' ? (planOf(sel)?.holding ?? []).filter(h => h.how === 'unheld').map(h => h.name) : [];
  const marginFixes = useMemo(
    () => findBoardMarginFixes(boards, instances, plan.bit.diameter, nestOptions),
    // nestOptions is recreated each render from stickout, hardware, machine, and job.design.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [boards, instances, job.design, plan.bit.diameter, plan.bit.stickout, hardware, machine]
  );
  const verdict = holdVerdict(sel, selNest, hardware, instances);
  const alerts = (
    <>
      {missingReferences.map(id => (
        <p key={id} role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
          {job.parts.find(p => p.id === id.split('#')[0])?.name ?? 'A part'} was removed from Design. Its board settings are kept until
          repaired.
          <Button
            size="sm"
            variant="outline"
            className="h-6 px-2 text-xs"
            disabled={isCut(sel)}
            onClick={() => updateBoard(without(sel, id))}>
            Remove reference
          </Button>
        </p>
      ))}
      {changedThickness.map(id => (
        <p key={id} role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
          {byId.get(id)!.name} is now {byId.get(id)!.thickness} mm thick. This board is {sel.thickness} mm.
          <Button size="sm" variant="outline" className="h-6 px-2 text-xs" disabled={isCut(sel)} onClick={() => toNewBoard(id)}>
            Move to new board
          </Button>
        </p>
      ))}
      {tabRepairs.map(([id, issue]) => (
        <p key={id} role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
          {byId.get(id)?.name ?? 'Part'}: {issue}
          <Button
            size="sm"
            variant="outline"
            className="h-6 px-2 text-xs"
            disabled={isCut(sel)}
            onClick={() => partMenu(selected, id).onTabsReset?.()}>
            Reset tabs
          </Button>
        </p>
      ))}
      {tooBigNotes.map(({ id, text }) => (
        <p key={id} role="alert" className="text-xs text-amber-700 dark:text-amber-400">
          {`${text} It won’t be cut.`}
        </p>
      ))}
      {unplacedNames.length > 0 && (
        <p role="alert" className="flex flex-wrap items-center gap-2 text-xs text-amber-700 dark:text-amber-400">
          {`${unplacedNames.join(', ')} ${unplacedNames.length === 1 ? 'is' : 'are'} off the boards and won’t be cut.`}
          <Button size="sm" variant="outline" className="h-6 px-2 text-xs" onClick={placeOffBoard}>
            Place on boards
          </Button>
        </p>
      )}
      {selNest.nutAbove < 0 && (
        <p role="alert" className="text-xs text-destructive">
          {`The bit's stick-out (${selNest.stickout} mm) is shorter than the deepest cut (${+(stockTopOf(sel) + 0.3).toFixed(1)} mm): the collet nut would hit the board. Check it with the bit, or here:`}{' '}
          <button type="button" className="pointer-events-auto underline" onClick={() => setHoldSizes(true)}>
            Clamp and screw sizes…
          </button>
        </p>
      )}
      {cantHold.length > 0 && (
        <p role="alert" className="flex flex-wrap items-center gap-2 text-xs text-destructive">
          {`${cantHold.join(', ')}: no edge where tabs would hold, so the job waits. ${tabRoomFix(selNest, plan.bit.diameter, cantHold.length)}, or`}
          <Button
            size="sm"
            variant="outline"
            className="h-6 px-2 text-xs"
            onClick={() => updateBoard(respaceBoard(sel, { ...sel, retention: 'skin' }, instances, plan.bit.diameter, nestOptions))}>
            Use a bottom skin
          </Button>
        </p>
      )}
    </>
  );

  const issue =
    verdict.tone === 'warn' ||
    missingReferences.length > 0 ||
    changedThickness.length > 0 ||
    tabRepairs.length > 0 ||
    unplacedNames.length > 0 ||
    tooBigNotes.length > 0 ||
    selNest.nutAbove < 0 ||
    cantHold.length > 0;

  const status = (
    <div
      aria-label={`${boardLabel(sel)} status`}
      className={cn(
        // Always this tall, empty or not: a message coming or going never rescales the drawing, and it covers none of it.
        'flex h-20 shrink-0 items-start gap-2 overflow-y-auto border-t border-outline-variant/60 bg-surface-container-low px-4 py-1.5 pr-44 text-[13px]',
        issue && 'border-t-tertiary'
      )}>
      <div className="flex min-w-0 flex-col gap-1">
        {alerts}
        {note && (
          <p className="flex flex-wrap items-center gap-2 text-muted-foreground">
            {note}
            {notice.undo && (
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-xs"
                onClick={() => {
                  if (notice.undo!() !== false) setNote('Undone.');
                }}>
                Undo that
              </Button>
            )}
          </p>
        )}
        {verdict.tone === 'warn' && (
          <p role="status" className="flex gap-2">
            <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-amber-500" />
            {verdict.text}
          </p>
        )}
      </div>
      {note && (
        <button
          type="button"
          aria-label="Dismiss this message"
          className="mt-0.5 text-muted-foreground hover:text-foreground"
          onClick={() => setNote('')}>
          <X className="size-3.5" />
        </button>
      )}
    </div>
  );

  return (
    <div className="grid flex-1 grid-cols-1 md:min-h-0 md:grid-cols-[1fr_300px]">
      {/* A height of its own when stacked: the drawing scales to it, so it can't follow the drawing's content. */}
      <main className="flex h-[70dvh] min-h-[320px] min-w-0 flex-col bg-surface-container/50 md:h-auto">
        {isCut(sel) && (
          <div
            role="note"
            aria-label={`${boardLabel(sel)} is cut`}
            className="mx-4 mt-3 flex flex-wrap items-center gap-2 rounded-[14px] border border-tertiary/30 bg-tertiary-container/60 px-3.5 py-2 text-sm text-on-tertiary-container">
            <span className="font-medium">
              {boardLabel(sel)}: {cutLabel(sel).toLowerCase()}
            </span>
            <span className="text-muted-foreground">
              {sel.cut!.keys.length} {sel.cut!.keys.length === 1 ? 'program' : 'programs'} ran at the machine, since{' '}
              {new Date(sel.cut!.at).toLocaleString()}. Its parts and holds stay as they were cut.
            </span>
            <span className="grow" />
            <Hint text="Unlocks the board's layout and holds, and forgets what was cut: for a new sheet of the same parts.">
              <Button size="sm" variant="outline" onClick={() => startOver(sel)}>
                Start over
              </Button>
            </Hint>
          </div>
        )}
        <BoardDrawings
          holds={holds}
          status={status}
          onOpen={open}
          allShown={panel === 'all'}
          onAll={() => setPanel('all')}
          tools={<HoldTools holds={holds} onUndo={undo} onRedo={redo} />}
          onTabSize={(key, value) => holds.setTabSize(key, value, false)}
          onBoardChange={respaced}
          resizedTo={resizedTo}
          onResize={resize}
          onSetAside={setAside}
          startOnBoard={!!firstBoard}
          onHoldSizes={() => setHoldSizes(true)}
          nestOptions={nestOptions}
          machine={machine}
          onNote={setNote}
          onBoardEdit={(b, text) => {
            setNote(text);
            updateBoard(b);
          }}
          boards={boards}
          instances={instances}
          parts={parts}
          plans={plans.map(p => p.data)}
          fetching={plans.map(p => p.isFetching || !!p.isPlaceholderData)}
          bit={plan.bit.diameter}
          onHoleChoice={(partId, hole, choice) => {
            const pending = boards.some(
              (b, index) =>
                b.request.parts.some(part => part.partId === partId) && (plans[index].isFetching || plans[index].isPlaceholderData)
            );
            if (pending) return setNote('Wait for the current hole toolpaths before changing this setting.');
            const cut = cutBoardWith(
              boards.map(b => b.board),
              instances,
              partId
            );
            if (cut) setNote(`Not changed: a copy of this part is on ${boardLabel(cut)}, already cut. Start it over to change this hole.`);
            else {
              const part = parts.find(part => part.id === partId);
              const key = part && holeChoiceKey(part, hole);
              if (key === undefined) return setNote('This hole changed. Wait for its current toolpaths before choosing a setting.');
              save({ ...job, plan: withHoleChoice(plan, partId, key, choice) });
            }
          }}
          selectedId={selected.board.id}
          onSelect={setSelectedId}
          onDrop={dropOn}
          partMenu={partMenu}
          onNewBoard={toNewBoard}
          onNudge={nudge}
          onTabsMove={(id, item, tabs) => {
            const b = boards.find(x => x.board.id === id);
            if (b) updateBoard({ ...b.board, ...clearDesignIssue(b.board, item), tabsAt: { ...b.board.tabsAt, [item]: tabs } });
          }}
          onApplyAll={applySetup}
          spacingOfferBoardId={spacingOfferBoardId}
          onDismissSpacingOffer={() => setSpacingOfferBoardId(null)}
          onBoardSpacing={updateBoardSpacing}
          marginFixBar={
            <MarginFixBar
              fixes={marginFixes}
              onSetMargin={(boardId, margin) => applyMarginFix(boardId, margin, false)}
              onUseSkin={(boardId, margin) => applyMarginFix(boardId, margin, true)}
            />
          }
        />
      </main>
      <aside className="flex min-h-0 flex-col border-l border-outline-variant/60 bg-surface-container-low">
        <div className="flex min-h-0 flex-1 flex-col">
          <UnifiedBoardsSidebar
            selected={selected}
            boards={boards}
            stock={job.stock ?? []}
            objective={job.nestObjective ?? 'boards'}
            skin={plan.skin}
            minGap={plan.bit.diameter}
            overflow={!isCut(sel) && selNest.unplaced.some(id => !sel.setAside?.[id])}
            flip={sel.flip || instances.some(i => sel.items.includes(i.id) && i.needsFlip) ? flipOf(sel, instances) : undefined}
            verdict={verdict}
            holeMiddles={planOf(sel)?.holeMiddles}
            onBoardChange={respaced}
            onSpacingCommit={patch => updateBoardSpacing(sel.id, patch)}
            onRelayout={() => relayout(sel)}
            // Its name is in its programs: renamed, they'd count as not cut yet at the machine.
            onRename={isCut(sel) ? undefined : rename}
            onRotation={setBoardRotation}
            onAllowInHole={setBoardAllowInHole}
            onDelete={
              !sel.items.length && boards.some(b => b !== selected && b.board.thickness === sel.thickness)
                ? () => saveBoards(boards.filter(b => b !== selected).map(b => b.board))
                : undefined
            }
            onSkin={skin => save({ ...job, plan: { ...plan, skin } })}
            onStock={stock => save({ ...job, stock })}
            onObjective={nestObjective => save({ ...job, nestObjective })}
            onAutoFill={() => autoFill()}
            onRelayoutAll={relayoutAll}
            onApplySetup={applySetup}
            onNewBoard={addBoard}
          />
        </div>
      </aside>
      <HoldSizesDialog
        open={holdSizes}
        onOpenChange={setHoldSizes}
        bit={plan.bit.diameter}
        stockTop={stockTopOf(sel)}
        nutAbove={selNest.nutAbove}
        stickout={selNest.stickout}
        onStickout={stickout => {
          // Kept with the bit: this job's copy and the library's, so the next job with it starts from it.
          const lib = useToolLibrary.getState();
          const own = lib.bits.find(b => bitKey(b) === bitKey(plan.bit));
          if (own) lib.updateBit(own.id, { stickout });
          save({ ...job, plan: { ...plan, bit: { ...plan.bit, stickout } } });
        }}
      />
    </div>
  );
}

function Shell({
  bar,
  message,
  loading,
  children,
}: {
  bar?: React.ReactNode;
  message?: string;
  loading?: string;
  children?: React.ReactNode;
}) {
  return (
    <CamPage className="min-h-dvh md:h-dvh">
      {bar ?? <PageHeader title="Projects" />}
      {message && <p className="m-8 text-muted-foreground">{message}</p>}
      {loading && (
        <div className="flex flex-1 items-center justify-center gap-2 text-muted-foreground">
          <LoadingSpinner className="size-4" /> {loading}
        </div>
      )}
      {children}
    </CamPage>
  );
}
