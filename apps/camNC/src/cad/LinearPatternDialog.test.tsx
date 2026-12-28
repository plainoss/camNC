import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  addCircle,
  cadVariableScope,
  createCadDocument,
  createCadPart,
  createPlateDocument,
  setPartPattern,
  type CadDocument,
  type CadDrawnOn,
} from '@wbcnc/cad';
import { afterEach, expect, it, vi } from 'vitest';
import { LinearPatternDialog } from './LinearPatternDialog';
import type { CadConnectorPick } from './PartFeatureDialogs';
import { StudioDialogHost } from './StudioDialogHost';

afterEach(cleanup);

function design(): CadDocument {
  const document = createPlateDocument({ width: 100, height: 40, thickness: 10 });
  const board = document.parts[0]!;
  const pocket = {
    ...createCadPart('Part 2', 10),
    id: 'pocket',
    remove: { depth: 5 },
    drawnOn: { on: { partId: board.id, face: 'top' as const }, offset: 0 },
  };
  pocket.sketch = addCircle(pocket.sketch, { x: 20, y: 20, radius: 5 });
  return { ...document, parts: [board, pocket] };
}

it('patterns a picked Remove along a picked edge, positive along it, Distance apart, Instance count times', async () => {
  const document = design();
  const onChange = vi.fn(),
    onOk = vi.fn();
  let picker: ((pick: CadConnectorPick) => void) | null = null;
  const view = (pick: { partId: string; seq: number } | null) => (
    <LinearPatternDialog
      document={document}
      part={document.parts[0]!}
      variables={cadVariableScope(document)}
      onChange={onChange}
      onOk={onOk}
      onCancel={() => {}}
      pickPoint={picked => (picker = picked)}
      partPicks={{ pick, select: () => {} }}
    />
  );
  const { rerender } = render(view(null));
  expect(screen.getByRole('combobox', { name: 'Pattern type' })).toHaveValue('part');
  expect((screen.getByRole('textbox', { name: 'Distance' }) as HTMLInputElement).value).toBe('25');
  expect((screen.getByRole('textbox', { name: 'Instance count' }) as HTMLInputElement).value).toBe('2');
  fireEvent.change(screen.getByRole('combobox', { name: 'Pattern type' }), { target: { value: 'feature' } });
  rerender(view({ partId: 'pocket', seq: 1 }));
  await waitFor(() => expect(screen.getByRole('group', { name: 'Features to pattern' }).textContent).toMatch(/Extrude 2/));
  fireEvent.click(screen.getByRole('group', { name: 'Direction' }));
  // The edge found from its far end still points along +x.
  picker!({ partId: document.parts[0]!.id, point: [50, 0, 10], normal: [0, 0, 1], edge: { a: [100, 0, 10], b: [0, 0, 10] } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Distance' }), { target: { value: '30' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Instance count' }), { target: { value: '3' } });
  fireEvent.click(screen.getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(onOk).toHaveBeenCalled());
  const saved = onChange.mock.calls[0]![0](document) as CadDocument;
  expect(saved.parts[1]!.pattern).toMatchObject({ vector: [1, 0, 0], spacing: 30, count: 3 });
});

it('builds a 2D part pattern with second direction, flip, skip instances, and keeps centered disabled', async () => {
  const document = createPlateDocument({ width: 40, height: 20, thickness: 10 });
  document.parts[0]!.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  const onChange = vi.fn(),
    onOk = vi.fn();
  let pointCallback: ((pick: CadConnectorPick) => void) | null = null;
  let planeCallback: ((on: CadDrawnOn['on']) => void) | null = null;
  const pickPoint = vi.fn((cb: ((pick: CadConnectorPick) => void) | null) => {
    pointCallback = cb;
  });
  const pickPlane = vi.fn((cb: ((on: CadDrawnOn['on']) => void) | null) => {
    planeCallback = cb;
  });
  const view = (pick: { partId: string; seq: number } | null) => (
    <LinearPatternDialog
      document={document}
      part={document.parts[0]!}
      variables={cadVariableScope(document)}
      onChange={onChange}
      onOk={onOk}
      onCancel={() => {}}
      pickPoint={pickPoint}
      pickPlane={pickPlane}
      partPicks={{ pick, select: () => {} }}
    />
  );
  const { rerender } = render(view(null));
  expect(screen.getByRole('checkbox', { name: 'Centered' })).toBeEnabled();
  expect(screen.getByRole('checkbox', { name: 'Second direction' })).toBeEnabled();
  expect(screen.getByRole('checkbox', { name: 'Skip instances' })).toBeEnabled();
  expect(screen.getByRole('tab', { name: 'Add' })).toBeDisabled();

  rerender(view({ partId: document.parts[0]!.id, seq: 1 }));
  await waitFor(() => expect(screen.getByRole('group', { name: 'Entities to pattern' }).textContent).toMatch(/Plate/));

  fireEvent.click(screen.getByRole('group', { name: 'Direction' }));
  act(() => pointCallback!({ partId: document.parts[0]!.id, point: [20, 0, 0], normal: [0, 0, 1], edge: { a: [0, 0, 0], b: [40, 0, 0] } }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Distance' }), { target: { value: '60' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Instance count' }), { target: { value: '3' } });

  fireEvent.click(screen.getByRole('checkbox', { name: 'Second direction' }));
  expect(screen.getByRole('checkbox', { name: 'Centered' })).toBeDisabled();
  expect(screen.getByRole('checkbox', { name: 'Centered second direction' })).toBeDisabled();
  // Pick a plane for the second direction, verify its name renders, then flip it.
  act(() => planeCallback!({ plane: 'front' }));
  expect(screen.getByRole('group', { name: 'Second direction edge' }).textContent).toContain('the front plane');
  const secondGroup = screen.getByRole('group', { name: 'Second direction' });
  fireEvent.click(within(secondGroup).getByRole('button', { name: 'Flip direction' }));
  expect(screen.getByRole('group', { name: 'Second direction edge' }).textContent).toContain('Along an edge (0, 1, 0)');
  fireEvent.change(screen.getByRole('textbox', { name: 'Second distance' }), { target: { value: '40' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Second instance count' }), { target: { value: '2' } });

  // Skip instance (1, 1) via 3D hit-test and verify pickPlane is cleared.
  pickPlane.mockClear();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Skip instances' }));
  expect(pickPlane).toHaveBeenCalledWith(null);
  // Seed center is [20, 10, 5]; (1, 1) center is [80, 50, 5].
  act(() => pointCallback!({ partId: document.parts[0]!.id, point: [82, 51, 5], surfacePoint: [82, 51, 5], normal: [0, 0, 1] }));
  expect(screen.getByRole('group', { name: 'Instances to skip' }).textContent).toContain('(1, 1)');

  fireEvent.click(screen.getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(onOk).toHaveBeenCalled());
  const saved = onChange.mock.calls[0]![0](document) as CadDocument;
  expect(saved.parts[0]!.pattern).toMatchObject({
    vector: [1, 0, 0],
    count: 3,
    spacing: 60,
    second: { vector: [0, 1, 0], count: 2, spacing: 40 },
    skipped: [[1, 1]],
  });
  expect(saved.parts[0]!.pattern!.centered).toBeUndefined();
  expect(saved.parts[0]!.copies).toHaveLength(4);
});

it('initializes from existing.direction, clears pickers on mode switches, and hit-tests base-plane, face-mounted, and unplaced parts', async () => {
  // Base-plane part (drawn on front plane) with existing direction.
  const basePlate = createPlateDocument({ width: 40, height: 20, thickness: 10 }).parts[0]!;
  basePlate.drawnOn = { on: { plane: 'front' }, offset: 10 };
  const docWithDir = setPartPattern({ ...createCadDocument(), parts: [basePlate] }, basePlate.id, {
    axis: 'x',
    direction: { along: { plane: 'right' } },
    count: 2,
    spacing: 50,
    second: { vector: [0, 0, 1], count: 2, spacing: 30 },
  });
  let pointCallback: ((pick: CadConnectorPick) => void) | null = null;
  const pickPoint = vi.fn((cb: ((pick: CadConnectorPick) => void) | null) => {
    pointCallback = cb;
  });
  const pickPlane = vi.fn();
  const onChange = vi.fn(),
    onOk = vi.fn();

  // Route through StudioDialogHost to verify 2D part patterns open LinearPatternDialog.
  render(
    <StudioDialogHost
      dialog={{
        kind: 'pattern',
        partId: basePlate.id,
        before: { document: docWithDir, past: [], future: [] },
      }}
      document={docWithDir}
      variables={cadVariableScope(docWithDir)}
      change={onChange}
      close={() => {}}
      onOk={onOk}
      onCancel={() => {}}
      onPreview={() => {}}
      setDirectionPicker={pickPlane}
      pointPicker={{ start: pickPoint, startLine: vi.fn() }}
    />
  );
  expect(screen.getByRole('group', { name: 'Direction' }).textContent).toContain('the right plane');
  // Turning Skip instances on and off clears both pickers.
  fireEvent.click(screen.getByRole('checkbox', { name: 'Skip instances' }));
  // Front plane placement at offset 10: position [0, -10, 0], local (20, 10, 5) maps to world (20, -15, 10); (1, 1) is +[50, 0, 30] -> [70, -15, 40].
  act(() => pointCallback!({ partId: basePlate.id, point: [70, -15, 40], normal: [0, -1, 0] }));
  expect(screen.getByRole('group', { name: 'Instances to skip' }).textContent).toContain('(1, 1)');
  pickPoint.mockClear();
  pickPlane.mockClear();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Skip instances' }));
  expect(pickPoint).toHaveBeenCalledWith(null);
  expect(pickPlane).toHaveBeenCalledWith(null);

  // Flip direction clears directionName.direction.
  fireEvent.click(
    within(screen.getByRole('group', { name: 'Second direction' }).parentElement!).getAllByRole('button', { name: 'Flip direction' })[0]!
  );
  expect(screen.getByRole('group', { name: 'Direction' }).textContent).toContain('Along an edge (-1, 0, 0)');
  cleanup();

  // Face-mounted part and unplaced part hit-testing.
  const host = createPlateDocument({ width: 100, height: 100, thickness: 10 }).parts[0]!;
  host.placement = { position: [100, 0, 0], rotation: [0, 0, 0, 1] };
  const mounted = { ...createPlateDocument({ width: 20, height: 20, thickness: 6 }).parts[0]!, id: 'mounted' };
  mounted.drawnOn = { on: { partId: host.id, face: 'top' }, offset: 0 };
  const mountedDoc = setPartPattern({ ...createCadDocument(), parts: [host, mounted] }, mounted.id, {
    axis: 'x',
    vector: [1, 0, 0],
    count: 2,
    spacing: 30,
  });
  render(
    <LinearPatternDialog
      document={mountedDoc}
      part={mountedDoc.parts[1]!}
      variables={cadVariableScope(mountedDoc)}
      onChange={vi.fn()}
      onOk={vi.fn()}
      onCancel={() => {}}
      pickPoint={cb => {
        pointCallback = cb;
      }}
    />
  );
  fireEvent.click(screen.getByRole('checkbox', { name: 'Skip instances' }));
  // Seed mounted on host top: origin [0, 0, 10], local center [10, 10, 3] -> world [10, 10, 13]; copy (1, 0) at [40, 10, 13].
  act(() => pointCallback!({ partId: mounted.id, point: [40, 10, 13], normal: [0, 0, 1] }));
  expect(screen.getByRole('group', { name: 'Instances to skip' }).textContent).toContain('(1, 0)');
  cleanup();

  // Unplaced part (no placement, no drawnOn) falls back to CAD_IDENTITY_PLACEMENT.
  const unplaced = createPlateDocument({ width: 20, height: 20, thickness: 8 }).parts[0]!;
  delete unplaced.placement;
  const unplacedDoc = setPartPattern({ ...createCadDocument(), parts: [unplaced] }, unplaced.id, {
    axis: 'x',
    vector: [0, 1, 0],
    count: 2,
    spacing: 40,
  });
  render(
    <LinearPatternDialog
      document={unplacedDoc}
      part={unplacedDoc.parts[0]!}
      variables={cadVariableScope(unplacedDoc)}
      onChange={vi.fn()}
      onOk={vi.fn()}
      onCancel={() => {}}
      pickPoint={cb => {
        pointCallback = cb;
      }}
    />
  );
  fireEvent.click(screen.getByRole('checkbox', { name: 'Skip instances' }));
  // Seed center [10, 10, 4], copy (1, 0) along [0, 1, 0] at [10, 50, 4].
  act(() => pointCallback!({ partId: unplaced.id, point: [10, 50, 4], normal: [0, 0, 1] }));
  expect(screen.getByRole('group', { name: 'Instances to skip' }).textContent).toContain('(1, 0)');
});

it('keeps Centered enabled for 1D part patterns, emits centered: true, and clears/disables it when Second direction or Skip instances turns on', async () => {
  const document = createPlateDocument({ width: 40, height: 20, thickness: 10 });
  document.parts[0]!.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  const onChange = vi.fn(),
    onOk = vi.fn();
  let pointCallback: ((pick: CadConnectorPick) => void) | null = null;
  const view = (pick: { partId: string; seq: number } | null) => (
    <LinearPatternDialog
      document={document}
      part={document.parts[0]!}
      variables={cadVariableScope(document)}
      onChange={onChange}
      onOk={onOk}
      onCancel={() => {}}
      pickPoint={cb => {
        pointCallback = cb;
      }}
      partPicks={{ pick, select: () => {} }}
    />
  );
  const { rerender } = render(view(null));
  const centeredBox = screen.getByRole('checkbox', { name: 'Centered' }) as HTMLInputElement;
  expect(centeredBox).toBeEnabled();
  expect(centeredBox).not.toBeChecked();

  rerender(view({ partId: document.parts[0]!.id, seq: 1 }));
  await waitFor(() => expect(screen.getByRole('group', { name: 'Entities to pattern' }).textContent).toMatch(/Plate/));
  fireEvent.click(screen.getByRole('group', { name: 'Direction' }));
  act(() => pointCallback!({ partId: document.parts[0]!.id, point: [20, 0, 0], normal: [0, 0, 1], edge: { a: [0, 0, 0], b: [40, 0, 0] } }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Distance' }), { target: { value: '25' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Instance count' }), { target: { value: '3' } });
  fireEvent.click(centeredBox);
  expect(centeredBox).toBeChecked();

  fireEvent.click(screen.getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(onOk).toHaveBeenCalledTimes(1));
  const saved = onChange.mock.calls[0]![0](document) as CadDocument;
  expect(saved.parts[0]!.pattern).toMatchObject({ vector: [1, 0, 0], spacing: 25, count: 3, centered: true });
  // Seed part plus 2 positive and 2 negative copies = 5 parts total.
  expect(saved.parts[0]!.copies).toHaveLength(4);
  expect(saved.parts[0]!.copies!.map(copy => copy.placement!.position[0])).toEqual([25, 50, -25, -50]);
  cleanup();

  // Reopening an existing 1D centered part pattern keeps Centered checked & enabled; Second direction or Skip instances clears & disables it.
  const onReopenChange = vi.fn(),
    onReopenOk = vi.fn();
  render(
    <LinearPatternDialog
      document={saved}
      part={saved.parts[0]!}
      variables={cadVariableScope(saved)}
      onChange={onReopenChange}
      onOk={onReopenOk}
      onCancel={() => {}}
      pickPoint={cb => {
        pointCallback = cb;
      }}
    />
  );
  const reopenedCentered = screen.getByRole('checkbox', { name: 'Centered' }) as HTMLInputElement;
  expect(reopenedCentered).toBeEnabled();
  expect(reopenedCentered).toBeChecked();

  fireEvent.click(screen.getByRole('checkbox', { name: 'Second direction' }));
  expect(reopenedCentered).toBeDisabled();
  expect(reopenedCentered).not.toBeChecked();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Second direction' }));
  expect(reopenedCentered).toBeEnabled();
  expect(reopenedCentered).not.toBeChecked();

  fireEvent.click(reopenedCentered);
  expect(reopenedCentered).toBeChecked();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Skip instances' }));
  expect(reopenedCentered).toBeDisabled();
  expect(reopenedCentered).not.toBeChecked();
  act(() => pointCallback!({ partId: saved.parts[0]!.id, point: [45, 10, 5], normal: [0, 0, 1] }));
  fireEvent.click(screen.getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(onReopenOk).toHaveBeenCalledTimes(1));
  const updated = onReopenChange.mock.calls[0]![0](saved) as CadDocument;
  expect(updated.parts[0]!.pattern!.centered).toBeUndefined();
  expect(updated.parts[0]!.pattern!.skipped).toEqual([[1, 0]]);
});
