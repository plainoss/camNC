import { getCncApi } from '@/lib/fluidnc/machine';
import { useStore } from '@/store/store';
import { TooltipProvider } from '@wbcnc/ui/components/tooltip';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanResult, ReleaseProgram } from '../camTypes';
import type { JobBoard } from '../useJobBoards';
import { currentEntry, machineQueue, useCamMachine, type QueueContext, type QueueEntry } from './camMachine';
import { loadedToolKey } from '../showOnMachine';
import { CamQueueCard } from './CamQueueCard';

const hook = vi.hoisted(() => ({ value: {} as Record<string, unknown>, use: (): unknown => undefined }));
vi.mock('./useMachineQueue', () => ({ useMachineQueue: () => hook.use() }));
/** What the real hook does with the store. */
function useFromStore() {
  const { active, done } = useCamMachine();
  return { ...hook.value, done, current: currentEntry(hook.value.queue as QueueEntry[], active, done) };
}
hook.use = useFromStore;

const gcodeOf = (name: string) => `(${name})\nG21 G90\nG0 Z10\nG0 X1 Y1\nG1 Z1 F100\nG1 X5 F500\nG0 Z10`;

const plan = (bits: number[], name = 'a', more: Partial<PlanResult> = {}): PlanResult =>
  ({
    gcode: gcodeOf(`${name} all`),
    timeMin: 1,
    warnings: [],
    safety: [],
    ops: [{}],
    bits,
    programs: bits.map((d, i) => ({ tool: i + 1, diameter: d, gcode: gcodeOf(`${name} T${i + 1}`), timeMin: 1 })),
    size: [100, 80, 8.3],
    path: [],
    ...more,
  }) as PlanResult;

const release = (kind: ReleaseProgram['kind'], diameter: number, more: Partial<ReleaseProgram> = {}) =>
  ({ kind, gcode: gcodeOf(kind), timeMin: 1, diameter, turned: false, safety: [], ...more }) as ReleaseProgram;

const board = (name: string, more: object = {}): JobBoard =>
  ({
    board: { id: name, name, thickness: 8, ...more },
    nest: { gap: 10, margin: 5, unplaced: [] },
    request: { parts: [{ id: 'p' }], holdDown: 'tabs' },
  }) as unknown as JobBoard;

const context: QueueContext = { bit: 3.175, missing: [] };

/** The hook's result for these boards, with what it computes from the store. */
function setQueue(boards: JobBoard[], plans: (PlanResult | undefined)[], more: Partial<QueueContext> = {}, stale: string[] = []) {
  const queue = machineQueue(boards, plans, { ...context, ...more });
  hook.value = {
    job: { name: 'job' },
    queue,
    stale: new Set(stale),
    loading: false,
    setStockThickness: vi.fn(),
  };
  return queue;
}

const view = () => (
  <TooltipProvider>
    <CamQueueCard />
  </TooltipProvider>
);
const card = () => within(screen.getByRole('region', { name: 'CAM job' }));
const queueEntry = (name: RegExp) => {
  fireEvent.click(card().getByRole('button', { name: /^Board queue/ }));
  return within(screen.getByRole('list', { name: 'Board queue' })).getByRole('button', { name });
};
const loadedGcode = () => useStore.getState().toolpath?.gcode;
const entryByKey = (key: string) => (hook.value.queue as QueueEntry[]).find(e => e.key === key)!;

beforeEach(() => {
  useCamMachine.setState({ ...useCamMachine.getInitialState(), jobId: 'j1' }, true);
  useStore.setState(s => {
    s.toolpath = null;
    s.toolpathName = null;
  });
});

afterEach(() => {
  cleanup();
  const api = getCncApi();
  api.zZeroedAt.value = null;
  api.zInvalidatedReason.value = null;
  api.currentZero.value = null;
  api.status.value = null;
  useCamMachine.setState(useCamMachine.getInitialState(), true);
  useStore.setState(s => {
    s.toolpath = null;
    s.toolpathName = null;
  });
});

describe('the machine queue card', () => {
  it('shows why a board is blocked and refuses to load it', () => {
    const blocked = plan([3.175], 'a', { holdClash: [{ x: 1, y: 1 }] });
    setQueue([board('A')], [blocked]);
    render(view());
    expect(card().getByRole('alert').textContent).toMatch(/screw or clamp is in the bit’s way/);
    expect(card().queryByRole('button', { name: /^Load / })).toBeNull();
    expect(card().getByRole('button', { name: 'Done, next' })).toHaveProperty('disabled', true);
    expect(loadedGcode()).toBeUndefined();
    // Picking it from the list doesn't load it either.
    fireEvent.click(queueEntry(/Board A · ⌀3.175/));
    expect(loadedGcode()).toBeUndefined();
  });

  it('while a program runs or is paused, nothing in the queue replaces what’s loaded', () => {
    const fine = plan([3.175, 6]);
    setQueue([board('A')], [fine]);
    const { rerender } = render(view());
    expect(loadedGcode()).toBe(fine.programs[0].gcode);

    getCncApi().jobStartedAt.value = Date.now();
    try {
      rerender(view());
      fireEvent.click(queueEntry(/Board A .*⌀6/));
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      expect(card().getByRole('button', { name: 'Next board' })).toHaveProperty('disabled', true);
      expect(card().getByRole('button', { name: 'Done, next' })).toHaveProperty('disabled', true);
      expect(useCamMachine.getState().active).toBe('A:bit:0');
      expect(useCamMachine.getState().done).toEqual([]);
      expect(loadedGcode()).toBe(fine.programs[0].gcode);
    } finally {
      getCncApi().jobStartedAt.value = null;
    }
    rerender(view());
    fireEvent.click(queueEntry(/Board A .*⌀6/));
    expect(loadedGcode()).toBe(fine.programs[1].gcode);
  });

  it('the loaded program goes away when its board becomes blocked (a screw dragged into a cut path)', () => {
    const fine = plan([3.175]);
    setQueue([board('A')], [fine]);
    const { rerender } = render(view());
    expect(loadedGcode()).toBe(fine.programs[0].gcode);

    setQueue([board('A')], [plan([3.175], 'a', { holdClash: [{ x: 1, y: 1 }] })]);
    rerender(view());
    expect(loadedGcode()).toBeUndefined();
    expect(useStore.getState().toolpathName).toBeNull();
  });

  it('a failed plan is an entry that says so, and nothing stays loaded', () => {
    const fine = plan([3.175]);
    setQueue([board('A')], [fine]);
    const { rerender } = render(view());

    setQueue([board('A')], [undefined], { errors: ['Open the model again'] });
    rerender(view());
    expect(card().getByRole('alert').textContent).toMatch(/Couldn’t be planned: Open the model again/);
    expect(card().getByRole('button', { name: 'Done, next' })).toHaveProperty('disabled', true);
    expect(loadedGcode()).toBeUndefined();
  });

  it('turning the board over: side A’s program is gone from the machine; side B’s comes with the next step', () => {
    const a = plan([3.175], 'a', { sideB: plan([3.175], 'b'), flip: { registration: 'dowels', dowelDiameter: 6 } });
    setQueue([board('A')], [a]);
    const { rerender } = render(view());
    expect(loadedGcode()).toBe(a.programs[0].gcode);

    fireEvent.click(card().getByRole('button', { name: 'Done, next' }));
    setQueue([board('A')], [a]);
    rerender(view());
    expect(useCamMachine.getState().active).toBe('A:flip');
    expect(loadedGcode()).toBeUndefined();
    // The outline stays, to see where the board goes.
    expect(useCamMachine.getState().overlay).toMatchObject({ w: 100, h: 80 });
    expect(useCamMachine.getState().overlay?.tabs).toBeUndefined();

    fireEvent.click(card().getByRole('button', { name: 'Turned over, next' }));
    setQueue([board('A')], [a]);
    rerender(view());
    expect(loadedGcode()).toBe(a.sideB!.programs[0].gcode);
  });

  it('while a board is planned again it stays the current one, with nothing loaded, then its new program loads', () => {
    const old = plan([3.175], 'old');
    setQueue([board('A'), board('B')], [old, plan([3.175], 'other')]);
    const { rerender } = render(view());
    expect(useCamMachine.getState().active).toBe('A:bit:0');

    setQueue([board('A'), board('B')], [old, plan([3.175], 'other')], {}, ['A']);
    rerender(view());
    expect(useCamMachine.getState().active).toBe('A:bit:0');
    expect(loadedGcode()).toBeUndefined();
    expect(card().getByRole('status').textContent).toMatch(/Updating program/);
    expect(card().getByRole('button', { name: 'Done, next' })).toHaveProperty('disabled', true);

    const fresh = plan([3.175], 'new');
    setQueue([board('A'), board('B')], [fresh, plan([3.175], 'other')]);
    rerender(view());
    expect(loadedGcode()).toBe(fresh.programs[0].gcode);
    expect(card().queryByRole('status')).toBeNull();
  });

  it('a board not planned yet doesn’t take the active entry with it, and doesn’t load another board', () => {
    useCamMachine.setState({ active: 'A:bit:1' });
    setQueue([board('A'), board('B')], [undefined, plan([3.175], 'other')]);
    const { rerender } = render(view());
    expect(useCamMachine.getState().active).toBe('A:bit:1');
    expect(loadedGcode()).toBeUndefined();
    expect(card().getByRole('status').textContent).toMatch(/Making its programs/);

    const a = plan([3.175, 6]);
    setQueue([board('A'), board('B')], [a, plan([3.175], 'other')]);
    rerender(view());
    expect(loadedGcode()).toBe(a.programs[1].gcode);
  });

  it('loads the first ready entry automatically after taking the job, without a Load button', () => {
    const a = plan([3.175]);
    setQueue([board('A')], [a]);
    render(view());
    expect(useCamMachine.getState().active).toBe('A:bit:0');
    expect(loadedGcode()).toBe(a.programs[0].gcode);
    expect(useCamMachine.getState().overlay).toMatchObject({ w: 100, h: 80 });
    expect(card().queryByRole('button', { name: /^Load / })).toBeNull();
  });

  it('first arrival on a pending board clears any older program, waits, then auto-loads once planned', () => {
    useStore.getState().updateToolpath(gcodeOf('unrelated'), 'old.gcode');
    setQueue([board('A')], [undefined]);
    const { rerender } = render(view());
    expect(useCamMachine.getState().active).toBeNull();
    expect(loadedGcode()).toBeUndefined();
    expect(card().getByRole('status').textContent).toMatch(/Making its programs/);
    expect(card().queryByText(/Updating program/)).toBeNull();

    const a = plan([3.175]);
    setQueue([board('A')], [a]);
    rerender(view());
    expect(useCamMachine.getState().active).toBe('A:bit:0');
    expect(loadedGcode()).toBe(a.programs[0].gcode);
  });

  it('does not show Updating program for a protected snapshot while its board replans in the background', () => {
    const a = plan([3.175], 'frozen');
    const queue = setQueue([board('A')], [a], {}, ['A']);
    useCamMachine.setState({ active: queue[0].key });
    hook.value = {
      ...hook.value,
      snapshot: { active: queue[0].key, doneId: queue[0].doneId, gcode: a.programs[0].gcode, designRevision: 1 },
    };
    render(view());
    expect(card().getByRole('status').textContent).toMatch(/Protected setup/);
    expect(card().queryByText(/Updating program/)).toBeNull();
  });

  it('the last one done: nothing stays loaded to run again', () => {
    setQueue([board('A')], [plan([3.175])]);
    const { rerender } = render(view());
    fireEvent.click(card().getByRole('button', { name: 'Done, next' }));
    setQueue([board('A')], [plan([3.175])]);
    rerender(view());
    expect(loadedGcode()).toBeUndefined();
    expect(card().getByText('All boards are cut.')).toBeTruthy();
  });

  it('asks to swap the bit whenever it differs from the entry before: between boards, and before freeing parts or tabs', () => {
    const a = plan([2, 6], 'a');
    const b = plan([3.175], 'b', { release: [release('free', 3.175), release('tabs', 3.175)] });
    // A ends on ⌀6, B starts on ⌀3.175.
    setQueue([board('A'), board('B')], [a, b]);
    const { rerender } = render(view());
    const open = (key: string) => {
      useCamMachine.setState({ active: key });
      rerender(view());
    };
    // The first board: nothing to compare with, it says which bit goes in, one zero step.
    // Folded with what matters for the zero in its title, as the first thing on a board.
    expect(card().getByRole('region', { name: 'Bit' }).textContent).toMatch(/^Put in the ⌀2 mm bit.*Z0: board bottom/);
    fireEvent.click(card().getByRole('button', { name: /Put in the ⌀2 mm bit/ }));
    expect(card().getByRole('region', { name: 'Bit' }).textContent).toMatch(/Then zero Z on the spoilboard/);
    open('A:bit:1');
    expect(card().getByText(/Swap the bit to ⌀6 mm/)).toBeTruthy();
    open('B:bit:0');
    fireEvent.click(card().getByRole('button', { name: /Swap the bit to ⌀3\.175 mm/ }));
    expect(card().getByRole('region', { name: 'Bit' }).textContent).toMatch(/^Swap the bit to ⌀3\.175 mm.*Then zero Z on the spoilboard/);
    open('B:free');
    expect(card().queryByText(/Swap the bit/)).toBeNull();

    // Side B ends on the small bit; freeing and tabs are planned for the main one.
    const c = plan([6], 'c', {
      sideB: plan([3.175], 'cb'),
      flip: { registration: 'camera' },
      release: [release('free', 6, { turned: true }), release('tabs', 6, { turned: true })],
    });
    useCamMachine.setState({ active: 'C:free' });
    setQueue([board('C')], [c]);
    rerender(view());
    expect(card().getByText(/Swap the bit to ⌀6 mm/)).toBeTruthy();
    useCamMachine.setState({ active: 'C:tabs' });
    setQueue([board('C')], [c]);
    rerender(view());
    expect(card().queryByText(/Swap the bit/)).toBeNull();
  });

  it('tells the machine view the guided program’s own bit, not the board’s first program’s', () => {
    const a = plan([3.175, 6], 'a', { release: [release('free', 6)] });
    useCamMachine.setState({ active: 'A:free' });
    setQueue([board('A')], [a]);
    render(view());
    expect(useStore.getState().toolDiameter).toBe(6);
  });

  it('clears Z when a different bit is automatically loaded, and retains it when the same entry redraws', () => {
    const api = getCncApi();
    useStore.getState().setToolDiameter(3.175);
    api.zZeroedAt.value = 123;
    api.zInvalidatedReason.value = null;
    useCamMachine.setState({ active: 'A:bit:1' });
    setQueue([board('A')], [plan([3.175, 6])]);
    const { rerender } = render(view());
    expect(useStore.getState().toolDiameter).toBe(6);
    expect(api.zZeroedAt.value).toBeNull();
    expect(api.zInvalidatedReason.value).toBe('bit-swap');
    api.zZeroedAt.value = 456;
    api.zInvalidatedReason.value = null;
    rerender(view());
    expect(api.zZeroedAt.value).toBe(456);
    expect(api.zInvalidatedReason.value).toBeNull();
  });

  it('auto-loading the first entry with the same bit preserves verified Z0 and does not claim a bit swap', () => {
    const api = getCncApi();
    useStore.getState().setToolDiameter(6);
    api.zZeroedAt.value = 123;
    api.zInvalidatedReason.value = null;
    setQueue([board('A')], [plan([6])]);
    render(view());
    expect(useCamMachine.getState().active).toBe('A:bit:0');
    expect(api.zZeroedAt.value).toBe(123);
    expect(api.zInvalidatedReason.value).toBeNull();
    api.zZeroedAt.value = null;
  });

  it('auto-loading on a fresh unzeroed controller does not report a bit swap', () => {
    const api = getCncApi();
    useStore.getState().setToolDiameter(3);
    api.zZeroedAt.value = null;
    api.zInvalidatedReason.value = null;
    api.currentZero.value = { x: 0, y: 0, z: 0 };
    api.status.value = null;
    setQueue([board('A')], [plan([6])]);
    render(view());
    expect(useStore.getState().toolDiameter).toBe(6);
    expect(api.zInvalidatedReason.value).toBeNull();
    api.currentZero.value = null;
  });

  it('marks the program done, not just its place in the queue', () => {
    const a = plan([3.175], 'a');
    const queue = setQueue([board('A')], [a]);
    render(view());
    fireEvent.click(card().getByRole('button', { name: 'Done, next' }));
    expect(useCamMachine.getState().done).toEqual([queue[0].doneId]);
  });

  it('side B turns on its own (camera): from the flip step, with side A’s rotation untouched and the holds mentioned', () => {
    const a = plan([3.175], 'a', { sideB: plan([3.175], 'b'), flip: { registration: 'camera' } });
    const sideA = { x: 0, y: 0, deg: 1 };
    const turned = board('A', { bed: { a: sideA, b: { x: 0, y: 0, deg: 1.1 } } });
    useCamMachine.setState({ active: 'A:flip' });
    setQueue([board('A', { bed: { a: sideA } })], [a]);
    const { rerender } = render(view());
    expect(card().getByText(/Refit the screws, clamps or tape/).parentElement!.textContent).toMatch(/clear of side B’s cuts/);
    // Until corrected it lies like side A; turned (the knob in the top view), on its own.
    expect(useCamMachine.getState().overlay?.rotationDeg).toBe(1);
    setQueue([turned], [a]);
    rerender(view());
    expect(useCamMachine.getState().overlay?.rotationDeg).toBe(1.1);

    // Where the outline can be dragged too: on side B's first step, its program loaded.
    useCamMachine.setState({ active: 'A:b:bit:0' });
    setQueue([turned], [a]);
    rerender(view());
    expect(useCamMachine.getState().overlay?.rotationDeg).toBe(1.1);
    expect(entryByKey('A:b:bit:0').sideB).toBe(true);
  });

  it('with pins or a fence side B lies where they put it: still the line about the holds', () => {
    const a = plan([3.175], 'a', { sideB: plan([3.175], 'b'), flip: { registration: 'dowels', dowelDiameter: 6 } });
    useCamMachine.setState({ active: 'A:flip' });
    setQueue([board('A')], [a]);
    render(view());
    expect(card().getByText(/Refit the screws, clamps or tape/)).toBeTruthy();
  });

  it('first step of a board: measure the stock, showing what’s assumed, and pass on what was measured', () => {
    setQueue([board('A')], [plan([3.175])]);
    const { rerender } = render(view());
    expect(card().getByText(/1\. Measure its thickness/).parentElement!.textContent).toMatch(/assumed as thick as the parts/);
    const field = card().getByRole('textbox', { name: /Stock thickness of board A/ });
    fireEvent.change(field, { target: { value: '8,6' } });
    fireEvent.blur(field);
    expect(hook.value.setStockThickness).toHaveBeenCalledWith('A', 8.6);

    setQueue([board('A', { measuredThickness: 8.6 })], [plan([3.175])]);
    rerender(view());
    // Measured: it folds out of the way of zero and jog, and opens on request.
    expect(card().queryByText(/1\. Measure its thickness/)).toBeNull();
    fireEvent.click(card().getByRole('button', { name: /Board A on the bed/ }));
    expect(card().getByText(/1\. Measure its thickness/)).toBeTruthy();
    expect(card().getByRole<HTMLInputElement>('textbox', { name: /Stock thickness of board A/ }).value).toBe('8.6');
    // Not again for the next bit of the same board.
    useCamMachine.setState({ active: 'A:bit:1' });
    setQueue([board('A')], [plan([3.175, 6])]);
    rerender(view());
    expect(card().queryByText(/Measure its/)).toBeNull();
  });

  it('invalidates Z zero and shows Swap the bit for equal-diameter swaps (flat <-> V-bit, T1 <-> T2, custom-named V-bit)', () => {
    const api = getCncApi();
    const flatKey = '[null,1,6,null,null,null]';
    const vbitKey = '[null,3,6,null,null,null,"v",90,0]';
    const altFlatKey = '[null,2,6,null,null,null]';
    const p = {
      ...plan([6, 6, 6]),
      programs: [
        { tool: 1, diameter: 6, toolKey: flatKey, gcode: gcodeOf('flat 6 T1'), timeMin: 1 },
        { tool: 3, diameter: 6, shape: 'v' as const, name: 'Chamfer 90', toolKey: vbitKey, gcode: gcodeOf('vbit 6 T3'), timeMin: 1 },
        { tool: 2, diameter: 6, toolKey: altFlatKey, gcode: gcodeOf('flat 6 T2'), timeMin: 1 },
      ],
    };
    setQueue([board('A')], [p]);
    const { rerender } = render(view());
    expect(loadedToolKey()).toBe(flatKey);

    // 1. 6 mm flat -> 6 mm custom-named V-bit: invalidates Z0 and shows V-bit swap label.
    api.zZeroedAt.value = 111;
    api.zInvalidatedReason.value = null;
    fireEvent.click(card().getByRole('button', { name: 'Done, next' }));
    setQueue([board('A')], [p]);
    rerender(view());
    expect(useCamMachine.getState().active).toBe('A:bit:1');
    expect(api.zZeroedAt.value).toBeNull();
    expect(api.zInvalidatedReason.value).toBe('bit-swap');
    expect(loadedToolKey()).toBe(vbitKey);
    expect(card().getByText(/Swap the bit to the Chamfer 90/)).toBeTruthy();

    // 2. 6 mm V-bit -> 6 mm flat (T2): invalidates Z0 and shows Swap the bit to ⌀6 mm.
    api.zZeroedAt.value = 222;
    api.zInvalidatedReason.value = null;
    fireEvent.click(card().getByRole('button', { name: 'Done, next' }));
    setQueue([board('A')], [p]);
    rerender(view());
    expect(useCamMachine.getState().active).toBe('A:bit:2');
    expect(api.zZeroedAt.value).toBeNull();
    expect(api.zInvalidatedReason.value).toBe('bit-swap');
    expect(loadedToolKey()).toBe(altFlatKey);
    expect(card().getByText(/Swap the bit to ⌀6 mm/)).toBeTruthy();

    // 3. T2 6 mm -> T1 6 mm via Prev button (load()): invalidates Z0 even when jumping back to flat.
    // First test unnamed shape:'v' fallback label when switching back to A:bit:1.
    const unnamedV = {
      ...p,
      programs: [
        p.programs[0],
        { tool: 3, diameter: 6, shape: 'v' as const, toolKey: vbitKey, gcode: gcodeOf('vbit 6 T3'), timeMin: 1 },
        p.programs[2],
      ],
    };
    setQueue([board('A')], [unnamedV]);
    rerender(view());
    api.zZeroedAt.value = 333;
    api.zInvalidatedReason.value = null;
    fireEvent.click(card().getByRole('button', { name: 'Previous board' }));
    setQueue([board('A')], [unnamedV]);
    rerender(view());
    expect(useCamMachine.getState().active).toBe('A:bit:1');
    expect(api.zZeroedAt.value).toBeNull();
    expect(api.zInvalidatedReason.value).toBe('bit-swap');
    expect(card().getByText(/Swap the bit to the ⌀6 mm V-bit/)).toBeTruthy();

    // External toolpath mutation clears loadedToolKey() cleanly.
    useStore.getState().updateToolpath(gcodeOf('external'), 'external.gcode');
    expect(loadedToolKey()).toBeNull();
  });

  it('does not show Swap the bit or clear Z0 when two programs share the same tool identity', () => {
    const api = getCncApi();
    const sharedKey = '[null,1,3.175,null,null,null]';
    const p = {
      ...plan([3.175, 3.175]),
      programs: [
        { tool: 1, diameter: 3.175, toolKey: sharedKey, gcode: gcodeOf('p1'), timeMin: 1 },
        { tool: 1, diameter: 3.175, toolKey: sharedKey, gcode: gcodeOf('p2'), timeMin: 1 },
      ],
    };
    setQueue([board('A')], [p]);
    const { rerender } = render(view());
    api.zZeroedAt.value = 444;
    api.zInvalidatedReason.value = null;
    fireEvent.click(card().getByRole('button', { name: 'Done, next' }));
    setQueue([board('A')], [p]);
    rerender(view());
    expect(useCamMachine.getState().active).toBe('A:bit:1');
    expect(api.zZeroedAt.value).toBe(444);
    expect(api.zInvalidatedReason.value).toBeNull();
    expect(card().queryByText(/Swap the bit/)).toBeNull();
  });

  it('allows reviewing the last board after all boards are cut via Previous board or Review last board without falsely invalidating Z0', () => {
    const api = getCncApi();
    const p = plan([3.175, 6], 'a');
    setQueue([board('A')], [p]);
    const { rerender } = render(view());

    // Complete 1/2 -> 2/2 -> done.
    fireEvent.click(card().getByRole('button', { name: 'Done, next' }));
    setQueue([board('A')], [p]);
    rerender(view());
    expect(useCamMachine.getState().active).toBe('A:bit:1');
    expect(useStore.getState().toolDiameter).toBe(6);

    fireEvent.click(card().getByRole('button', { name: 'Done, next' }));
    setQueue([board('A')], [p]);
    rerender(view());
    expect(useCamMachine.getState().active).toBeNull();
    expect(loadedGcode()).toBeUndefined();
    expect(card().getByText('All boards are cut.')).toBeTruthy();
    expect(card().getByText('2 programs complete.')).toBeTruthy();

    const prevBtn = card().getByRole<HTMLButtonElement>('button', { name: 'Previous board' });
    const reviewBtn = card().getByRole<HTMLButtonElement>('button', { name: 'Review last board' });
    expect(prevBtn.disabled).toBe(false);
    expect(reviewBtn.disabled).toBe(false);

    // Setup lock disables both review controls.
    useCamMachine.setState({ preparingRun: true });
    rerender(view());
    expect(prevBtn.disabled).toBe(true);
    expect(reviewBtn.disabled).toBe(true);
    useCamMachine.setState({ preparingRun: false });
    rerender(view());

    // Reviewing last board from completed state preserves Z0 (does not falsely compare against e.bitBefore = 3.175).
    api.zZeroedAt.value = 789;
    api.zInvalidatedReason.value = null;
    fireEvent.click(reviewBtn);
    setQueue([board('A')], [p]);
    rerender(view());
    expect(useCamMachine.getState().active).toBe('A:bit:1');
    expect(loadedGcode()).toBe(p.programs[1].gcode);
    expect(api.zZeroedAt.value).toBe(789);
    expect(api.zInvalidatedReason.value).toBeNull();

    // Navigating backward from A:bit:1 (6 mm) to A:bit:0 (3.175 mm) DOES invalidate Z0.
    fireEvent.click(card().getByRole('button', { name: 'Previous board' }));
    setQueue([board('A')], [p]);
    rerender(view());
    expect(useCamMachine.getState().active).toBe('A:bit:0');
    expect(loadedGcode()).toBe(p.programs[0].gcode);
    expect(api.zZeroedAt.value).toBeNull();
    expect(api.zInvalidatedReason.value).toBe('bit-swap');
  });

  it('Previous board from completed single-program queue loads the last program, and incompatible machine toolDiameter still invalidates Z0', () => {
    const api = getCncApi();
    const p = plan([6], 'single');
    setQueue([board('A')], [p]);
    const { rerender } = render(view());
    fireEvent.click(card().getByRole('button', { name: 'Done, next' }));
    setQueue([board('A')], [p]);
    rerender(view());

    expect(card().getByText('All boards are cut.')).toBeTruthy();
    expect(card().getByText('1 program complete.')).toBeTruthy();

    // Simulate a different bit loaded in the machine before clicking Previous board.
    useStore.getState().setToolDiameter(3.175);
    api.zZeroedAt.value = 654;
    api.zInvalidatedReason.value = null;
    fireEvent.click(card().getByRole('button', { name: 'Previous board' }));
    setQueue([board('A')], [p]);
    rerender(view());
    expect(useCamMachine.getState().active).toBe('A:bit:0');
    expect(loadedGcode()).toBe(p.programs[0].gcode);
    expect(api.zZeroedAt.value).toBeNull();
    expect(api.zInvalidatedReason.value).toBe('bit-swap');
  });

  it('shows done/remaining summary, release tool diameters, and Swap bit badges in the queue popover', () => {
    const a = {
      ...plan([3.175, 6], 'a'),
      programs: [
        { tool: 1, diameter: 3.175, gcode: gcodeOf('a T1'), timeMin: 2.2 },
        { tool: 2, diameter: 6, gcode: gcodeOf('a T2'), timeMin: Number.NaN },
      ],
      release: [
        release('free', 3.175, { parts: [{ name: 'P1', at: { x: 1, y: 1 } }], timeMin: 1.4 }),
        release('tabs', 3.175, { tabs: [{ x: 2, y: 2 }] as never, timeMin: 0.6 }),
      ],
    } as PlanResult;
    const queue = setQueue([board('A')], [a]);
    // Include one stale doneId alongside one matching doneId.
    useCamMachine.setState({ done: ['stale:old#0', queue[0].doneId] });
    render(view());

    fireEvent.click(card().getByRole('button', { name: /^Board queue/ }));
    const dialog = screen.getByRole('dialog');
    // Done: queue[0] (2.2 min), remaining: 0 (NaN ignored) + 1.4 + 0.6 = 2.0 -> Remaining ≈2 min; 1/4 done.
    expect(within(dialog).getByText(/1\/4 done · Remaining ≈2 min/)).toBeTruthy();

    const list = within(dialog).getByRole('list', { name: 'Board queue' });
    const firstRow = within(list).getByRole('button', { name: /Board A · T1 ⌀3\.175/ });
    const secondRow = within(list).getByRole('button', { name: /Board A · T2 ⌀6/ });
    const freeRow = within(list).getByRole('button', { name: /Board A · free parts/ });
    const tabsRow = within(list).getByRole('button', { name: /Board A · remove tabs/ });

    expect(within(firstRow).queryByText('Swap bit')).toBeNull();
    expect(within(secondRow).getByText('Swap bit')).toBeTruthy();
    expect(within(freeRow).getByText('Swap bit')).toBeTruthy();
    expect(within(freeRow).getByText('⌀3.175 mm')).toBeTruthy();
    expect(within(freeRow).getByText(/1 parts · ≈2 min auto/)).toBeTruthy();
    expect(within(tabsRow).queryByText('Swap bit')).toBeNull();
    expect(within(tabsRow).getByText('⌀3.175 mm')).toBeTruthy();
    expect(within(tabsRow).getByText(/1 tabs · ≈1 min auto/)).toBeTruthy();
  });
});
