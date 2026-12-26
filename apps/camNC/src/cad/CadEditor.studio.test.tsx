import { addCircle, addPartCopy, cadSketchRegions, createPlateDocument, setCutDepth, type CadDocument } from '@wbcnc/cad';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { beforeEach, expect, it, vi } from 'vitest';
import { ModelViewport } from '@/viewport/ModelViewport';
import { settled } from '@/test/settled';
import { CadEditor } from './CadEditor';
import {
  blankSketchMenu,
  drawStudioLine,
  newStudioSketch,
  registerStudioTestHarness,
  studio,
  trackStudioSession,
} from './studioTestHarness';
import { studioCommand } from './studioToolbarTesting';

vi.mock('@/viewport/ModelViewport', () => import('./mockModelViewport'));
registerStudioTestHarness();
beforeEach(() => {
  vi.mocked(ModelViewport).mockClear();
});
const sessions = { push: trackStudioSession };

it.each(['Cancel', 'Escape'])('restores a cancelled studio sketch and its drawn line after %s', async cancel => {
  const { latest, dialog, canvas } = await newStudioSketch();
  await drawStudioLine(canvas);
  const kept = structuredClone(latest().parts.at(-1)!);
  const line = kept.sketch.entities.find(entity => entity.type === 'line')!;
  expect(line).toBeDefined();
  if (cancel === 'Escape') fireEvent.keyDown(dialog, { key: 'Escape' });
  else await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  const restore = await screen.findByRole('button', { name: 'Restore' });
  expect(restore.closest('[role="status"]')?.textContent).toContain('Sketch cancelled.');
  expect(latest().parts.some(part => part.id === kept.id)).toBe(false);
  await userEvent.click(restore);
  await screen.findByRole('dialog', { name: /^Sketch( · | \d)/ });
  await settled();
  expect(latest().parts.find(part => part.id === kept.id)?.sketch).toEqual(kept.sketch);
  expect(screen.getByTestId('cad-canvas').querySelector(`[data-entity-id="${line.id}"]`)).not.toBeNull();
  expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  // Restoring is a normal edit in the document's undo history.
  fireEvent.keyDown(screen.getByTestId('cad-canvas'), { key: 'z', ctrlKey: true });
  await waitFor(() => expect(latest().parts.some(part => part.id === kept.id)).toBe(false));
});

it('confirms a studio sketch from the empty-canvas context menu and keeps its line', async () => {
  const { latest, canvas } = await newStudioSketch();
  await drawStudioLine(canvas);
  const kept = structuredClone(latest().parts.at(-1)!);
  const menu = await blankSketchMenu(canvas);
  expect(within(menu).getByRole('menuitem', { name: 'Zoom to fit' })).toBeDefined();
  const confirm = within(menu).getByRole('menuitem', { name: 'Confirm sketch' });
  expect(confirm.getAttribute('aria-disabled')).not.toBe('true');
  await userEvent.click(confirm);
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  expect(screen.queryByRole('dialog', { name: /^Sketch( · | \d)/ })).toBeNull();
  expect(latest().parts.find(part => part.id === kept.id)?.sketch).toEqual(kept.sketch);
});

it('confirms an empty sketch, from its dialog and its menu alike, and lists it', async () => {
  const { dialog, canvas } = await newStudioSketch();
  const finish = within(dialog).getByRole('button', { name: '✓ Finish sketch' });
  expect(finish).toHaveProperty('disabled', false);
  const menu = await blankSketchMenu(canvas);
  const confirm = within(menu).getByRole('menuitem', { name: 'Confirm sketch' });
  expect(confirm.getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Sketch( · | \d)/ })).toBeNull());
  expect(within(screen.getByRole('region', { name: 'Features' })).getByRole('button', { name: /Sketch 2/ })).toBeTruthy();
});

it.each(['sketch', 'extrude', 'undo'])('dismisses Restore when another step starts: %s', async step => {
  await studio();
  await userEvent.dblClick(within(screen.getByRole('region', { name: 'Features' })).getByRole('button', { name: /Sketch · Plate/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Sketch · Plate' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await screen.findByRole('button', { name: 'Restore' });
  const toolbar = screen.getByRole('toolbar', { name: 'Part Studio toolbar' });
  if (step === 'undo') fireEvent.keyDown(toolbar, { key: 'z', ctrlKey: true });
  else if (step === 'sketch') {
    await userEvent.dblClick(within(screen.getByRole('region', { name: 'Features' })).getByRole('button', { name: /Sketch · Plate/ }));
    await screen.findByRole('dialog', { name: 'Sketch · Plate' });
  } else {
    await userEvent.click(within(toolbar).getByRole('button', { name: /Extrude/ }));
    await screen.findByRole('dialog', { name: /^Extrude( · | \d)/ });
  }
  await settled();
  expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
});

it('dismisses Restore while the design is being accepted', async () => {
  const { finish } = await studio();
  let accept = () => {};
  finish.mockImplementation(() => new Promise<void>(resolve => (accept = resolve)));
  await userEvent.dblClick(within(screen.getByRole('region', { name: 'Features' })).getByRole('button', { name: /Sketch · Plate/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Sketch · Plate' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await screen.findByRole('button', { name: 'Restore' });
  await userEvent.click(within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' })).getByRole('button', { name: /Done/ }));
  await waitFor(() => expect(finish).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull());
  accept();
});

it('expires Restore after twelve seconds', async () => {
  const { dialog } = await newStudioSketch();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDefined();
    act(() => vi.advanceTimersByTime(11_999));
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDefined();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('toggles base planes and requests named views and fit from workspace shortcuts', async () => {
  await studio();
  // The 3D workspace loads lazily, which can take longer than the default wait on a busy runner.
  const workspace = await screen.findByTestId('workspace-3d', undefined, { timeout: 10_000 });
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  await waitFor(() => expect(props().planes).toHaveLength(3));
  // P hides the planes as their eyes do: their Feature list rows show them hidden, and the origin stays.
  const shownEyes = () => within(screen.getByRole('list', { name: 'Default geometry' })).queryAllByRole('button', { name: 'Show' });
  fireEvent.keyDown(workspace, { key: 'p', code: 'KeyP' });
  await waitFor(() => expect(props().planes ?? []).toHaveLength(0));
  expect(shownEyes()).toHaveLength(3);
  expect(props().showOrigin).toBe(true);
  fireEvent.keyDown(workspace, { key: 'p', code: 'KeyP' });
  await waitFor(() => expect(props().planes).toHaveLength(3));
  expect(shownEyes()).toHaveLength(0);
  // The physical digit works even on a layout whose shifted key isn't "5".
  fireEvent.keyDown(workspace, { key: '%', code: 'Digit5', shiftKey: true });
  await waitFor(() => expect(props().viewRequest).toEqual({ name: 'top', seq: 1 }));
  fireEvent.keyDown(workspace, { key: 'f', code: 'KeyF' });
  await waitFor(() => expect(props().viewRequest).toEqual({ name: 'fit', seq: 2 }));
  fireEvent.keyDown(workspace, { key: 'f', code: 'KeyF' });
  await waitFor(() => expect(props().viewRequest).toEqual({ name: 'fit', seq: 3 }));
  await userEvent.click(within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' })).getByRole('button', { name: /Sketch/ }));
  await screen.findByRole('dialog', { name: /^Sketch \d/ });
  fireEvent.keyDown(workspace, { key: 'Escape', code: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: /^Sketch \d/ })).toBeNull());
});

it('looks straight at the selected part’s sketch plane with N, and from behind with N again, and colours parts as the reference does', async () => {
  await studio();
  const workspace = await screen.findByTestId('workspace-3d');
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  await waitFor(() => expect(props().palette).toBe('studio'));
  // Overlaps aren't coloured in the studio.
  expect(props().warnIds).toBeUndefined();
  fireEvent.keyDown(workspace, { key: 'n', code: 'KeyN' });
  await waitFor(() => expect(props().viewRequest).toMatchObject({ name: 'normal', direction: [0, 0, 1], up: [0, 1, 0] }));
  fireEvent.keyDown(workspace, { key: 'n', code: 'KeyN' });
  await waitFor(() => expect(props().viewRequest).toMatchObject({ name: 'normal', direction: [-0, -0, -1] }));
  // Hovering a feature row highlights its part.
  const features = screen.getByRole('region', { name: 'Features' });
  fireEvent.pointerEnter(within(features).getByRole('button', { name: /Extrude · Plate/ }));
  await waitFor(() => expect(props().highlightIds).toHaveLength(1));
  fireEvent.pointerLeave(within(features).getByRole('button', { name: /Extrude · Plate/ }));
  await waitFor(() => expect(props().highlightIds).toBeUndefined());
});

it('flags the features drawn on a part once that part is suppressed', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  const base = source.parts[0]!;
  source.parts.push({
    ...createPlateDocument({ width: 40, height: 40 }).parts[0]!,
    id: 'boss',
    name: 'Boss',
    drawnOn: { on: { partId: base.id, face: 'top' }, offset: 0 },
  });
  await studio(source);
  const features = await screen.findByRole('region', { name: 'Features' });
  expect(within(features).queryByRole('status', { name: /with errors/ })).toBeNull();
  fireEvent.contextMenu(within(features).getByRole('button', { name: new RegExp(`Extrude · ${base.name}`) }));
  await userEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Suppress' }));
  const boss = within(features).getByRole('button', { name: /Extrude · Boss/ });
  await waitFor(() =>
    expect(within(boss).getByRole('img', { name: 'Error' }).getAttribute('title')).toBe(
      'Extrude · Boss did not regenerate properly: Select face or sketch region to extrude. 1 missing selection'
    )
  );
  expect(within(features).getByRole('status', { name: '2 with errors' })).toBeDefined();
});

it('deletes only the focused feature with the Delete key, and undo brings it back', async () => {
  const { latest } = await studio();
  const features = await screen.findByRole('region', { name: 'Features' });
  const row = within(features).getByRole('button', { name: /Extrude · Plate/ });
  row.focus();
  await userEvent.keyboard('{Delete}');
  // Only the extrude goes: its sketch stays.
  await waitFor(() => expect(latest().parts[0]?.extrude).toBe(false));
  expect(within(features).queryByRole('button', { name: /Extrude · Plate/ })).toBeNull();
  expect(within(features).getByRole('button', { name: /Sketch · Plate/ })).toBeDefined();
  await userEvent.keyboard('{Control>}z{/Control}');
  await waitFor(() => expect(latest().parts[0]?.extrude).toBeUndefined());
  // Deleting the sketch leaves its Extrude, with nothing to extrude until regions are picked.
  within(features)
    .getByRole('button', { name: /Sketch · Plate/ })
    .focus();
  await userEvent.keyboard('{Delete}');
  await waitFor(() => expect(latest().parts[0]).toMatchObject({ sketchPlace: 'deleted', regions: [] }));
  expect(within(features).queryByRole('button', { name: /Sketch · Plate/ })).toBeNull();
});

it('routes cube requests through the studio sequence', async () => {
  await studio();
  const workspace = await screen.findByTestId('workspace-3d', undefined, { timeout: 10_000 });
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  await waitFor(() => expect(props().onViewRequest).toBeDefined());
  props().onViewRequest!({ name: 'top' });
  await waitFor(() => expect(props().viewRequest).toEqual({ name: 'top', seq: 1 }));
  props().onViewRequest!({ name: 'iso', direction: [1, -1, 0] });
  await waitFor(() => expect(props().viewRequest).toEqual({ name: 'iso', direction: [1, -1, 0], seq: 2 }));
  fireEvent.keyDown(workspace, { key: 'f', code: 'KeyF' });
  await waitFor(() => expect(props().viewRequest).toEqual({ name: 'fit', seq: 3 }));
});

it('leaves viewport shortcuts alone while typing in fields or using modifiers', async () => {
  await studio();
  const workspace = await screen.findByTestId('workspace-3d', undefined, { timeout: 10_000 });
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  await waitFor(() => expect(props().planes).toHaveLength(3));
  for (const field of [document.createElement('input'), document.createElement('textarea'), document.createElement('div')]) {
    if (field instanceof HTMLDivElement) field.contentEditable = 'true';
    workspace.append(field);
    fireEvent.keyDown(field, { key: 'p', code: 'KeyP' });
    fireEvent.keyDown(field, { key: 'f', code: 'KeyF' });
    fireEvent.keyDown(field, { key: '%', code: 'Digit5', shiftKey: true });
    field.remove();
  }
  fireEvent.keyDown(workspace, { key: 'p', code: 'KeyP', ctrlKey: true });
  fireEvent.keyDown(workspace, { key: '%', code: 'Digit5', shiftKey: true, altKey: true });
  expect(props().planes).toHaveLength(3);
  expect(props().viewRequest).toBeUndefined();
});

async function visibilityStudio() {
  let source = createPlateDocument({ width: 200, height: 100 });
  source.parts.push({ ...createPlateDocument({ width: 50, height: 50 }).parts[0]!, id: 'shelf', name: 'Shelf' });
  source = addPartCopy(source, source.parts[0]!.id).document;
  await studio(source);
  const workspace = await screen.findByTestId('workspace-3d', undefined, { timeout: 10_000 });
  const panel = screen.getByRole('region', { name: 'Parts panel' });
  fireEvent.click(within(within(panel).getByRole('button', { name: 'Hide Plate' }).closest('li')!).getAllByRole('button')[0]!);
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  await waitFor(() => expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate', 'Plate 2', 'Shelf']));
  return { workspace, panel, props };
}

it('toggles transparency for the selection or hovered instance and clears it with show all', async () => {
  const { workspace, props } = await visibilityStudio();
  const selected = props().instanceIds![0]!;
  const copy = props().instanceIds![1]!;
  const toggle = (repeat = false) => fireEvent.keyDown(workspace, { key: 'T', code: 'KeyT', shiftKey: true, repeat });
  toggle();
  await waitFor(() => expect(props().transparentIds).toEqual(new Set([selected])));
  toggle(true);
  expect(props().transparentIds).toEqual(new Set([selected]));
  toggle();
  await waitFor(() => expect(props().transparentIds?.size).toBe(0));
  props().onHover?.(props().meshes[1]!.partId, 1);
  toggle();
  await waitFor(() => expect(props().transparentIds).toEqual(new Set([copy])));
  props().onHover?.(null);
  toggle();
  await waitFor(() => expect(props().transparentIds).toEqual(new Set([copy, selected])));
  fireEvent.keyDown(workspace, { key: 'Y', code: 'KeyY', shiftKey: true });
  await waitFor(() => expect(props().transparentIds?.size).toBe(0));
});

it('hides the selected part with Y and shows all parts with Shift+Y', async () => {
  const { workspace, panel, props } = await visibilityStudio();
  // Use the physical key even when the keyboard layout gives it another character.
  fireEvent.keyDown(workspace, { key: 'z', code: 'KeyY' });
  await waitFor(() => expect(within(panel).getByRole('button', { name: 'Show Plate' }).getAttribute('aria-pressed')).toBe('false'));
  expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate 2', 'Shelf']);
  fireEvent.click(within(panel).getByRole('button', { name: 'Hide Shelf' }));
  fireEvent.keyDown(workspace, { key: 'Z', code: 'KeyY', shiftKey: true });
  await waitFor(() => expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate', 'Plate 2', 'Shelf']));
  expect(within(panel).getByRole('button', { name: 'Hide Plate' })).toBeDefined();
  expect(within(panel).getByRole('button', { name: 'Hide Shelf' })).toBeDefined();
});

it('hides the hovered part or copy before the selection, and falls back after hover leaves', async () => {
  const { workspace, panel, props } = await visibilityStudio();
  props().onHover?.('shelf');
  fireEvent.keyDown(workspace, { key: 'y', code: 'KeyY' });
  await waitFor(() => expect(within(panel).getByRole('button', { name: 'Show Shelf' })).toBeDefined());
  expect(within(panel).getByRole('button', { name: 'Hide Plate' })).toBeDefined();
  expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate', 'Plate 2']);
  props().onHover?.(props().meshes[1]!.partId, 1);
  fireEvent.keyDown(workspace, { key: 'y', code: 'KeyY' });
  await waitFor(() => expect(within(panel).getByRole('button', { name: 'Show Plate 2' })).toBeDefined());
  expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate']);
  props().onHover?.(props().meshes[0]!.partId, 0);
  props().onHover?.(null);
  fireEvent.keyDown(workspace, { key: 'y', code: 'KeyY' });
  await waitFor(() => expect(within(panel).getByRole('button', { name: 'Show Plate' })).toBeDefined());
  expect(props().meshes).toHaveLength(0);
});

it('starts a new sketch from a base plane’s right-click menu', async () => {
  const { latest } = await studio();
  const planes = within(await screen.findByRole('region', { name: 'Features' })).getByRole('list', { name: 'Default geometry' });
  fireEvent.contextMenu(within(planes).getByRole('button', { name: /Front/ }));
  const menu = screen.getByRole('menu', { name: 'Front actions' });
  expect([...menu.querySelectorAll('[role=menuitem]')].map(item => item.textContent)).toEqual(['New sketch', 'Hide']);
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'New sketch' }));
  await screen.findByRole('dialog', { name: /^Sketch( · | \d)/ });
  await waitFor(() => expect(latest().parts.at(-1)!.drawnOn?.on).toEqual({ plane: 'front' }));
});

it('keeps the default planes listed while a sketch is open', async () => {
  await newStudioSketch();
  const planes = within(screen.getByRole('region', { name: 'Features' })).getByRole('list', { name: 'Default geometry' });
  expect(
    within(planes)
      .getAllByRole('listitem')
      .map(item => item.textContent?.replace(/\s+/g, ' ').trim())
  ).toEqual([
    expect.stringContaining('Origin'),
    expect.stringContaining('Top'),
    expect.stringContaining('Front'),
    expect.stringContaining('Right'),
  ]);
});

it('keeps a part hidden with its eye when the design is opened again', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  const name = source.parts[0]!.name;
  await studio(source);
  fireEvent.click(within(screen.getByRole('region', { name: 'Parts panel' })).getByRole('button', { name: `Hide ${name}` }));
  await waitFor(() => expect(screen.getByRole('button', { name: `Show ${name}` })).toBeDefined());
  cleanup();
  await studio(source);
  expect(within(screen.getByRole('region', { name: 'Parts panel' })).getByRole('button', { name: `Show ${name}` })).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: `Show ${name}` }));
  await waitFor(() => expect(localStorage.getItem(`camnc:cad-shown:${source.id}`)).toBeNull());
});

it('isolates the selected part including hiding copies, then restores the previous hidden set', async () => {
  const { workspace, panel, props } = await visibilityStudio();
  fireEvent.click(within(panel).getByRole('button', { name: 'Hide Shelf' }));
  fireEvent.click(within(panel).getByRole('button', { name: 'Hide Plate' }));
  fireEvent.keyDown(workspace, { key: 'I', code: 'KeyI', shiftKey: true });
  await waitFor(() => expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate']));
  expect(within(panel).getByRole('button', { name: 'Hide Plate' })).toBeDefined();
  expect(within(panel).getByRole('button', { name: 'Show Plate 2' })).toBeDefined();
  expect(within(panel).getByRole('button', { name: 'Show Shelf' })).toBeDefined();
  fireEvent.keyDown(workspace, { key: 'I', code: 'KeyI', shiftKey: true, repeat: true });
  expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate']);
  fireEvent.keyDown(workspace, { key: 'I', code: 'KeyI', shiftKey: true });
  await waitFor(() => expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate 2']));
  expect(within(panel).getByRole('button', { name: 'Show Plate' })).toBeDefined();
  expect(within(panel).getByRole('button', { name: 'Show Shelf' })).toBeDefined();
});

it('starts a new isolation after the eyes change visibility', async () => {
  const { workspace, panel, props } = await visibilityStudio();
  fireEvent.keyDown(workspace, { key: 'I', code: 'KeyI', shiftKey: true });
  await waitFor(() => expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate']));
  fireEvent.click(within(panel).getByRole('button', { name: 'Show Shelf' }));
  fireEvent.keyDown(workspace, { key: 'I', code: 'KeyI', shiftKey: true });
  await waitFor(() => expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate']));
  fireEvent.keyDown(workspace, { key: 'I', code: 'KeyI', shiftKey: true });
  await waitFor(() => expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate', 'Shelf']));
});

it('ignores visibility shortcuts while typing, using modifiers, or repeating Y', async () => {
  const { workspace, props } = await visibilityStudio();
  for (const field of [document.createElement('input'), document.createElement('textarea'), document.createElement('div')]) {
    if (field instanceof HTMLDivElement) field.contentEditable = 'true';
    workspace.append(field);
    fireEvent.keyDown(field, { key: 'y', code: 'KeyY' });
    fireEvent.keyDown(field, { key: 'Y', code: 'KeyY', shiftKey: true });
    fireEvent.keyDown(field, { key: 'I', code: 'KeyI', shiftKey: true });
    field.remove();
  }
  for (const modifier of ['ctrlKey', 'metaKey', 'altKey']) {
    fireEvent.keyDown(workspace, { key: 'y', code: 'KeyY', [modifier]: true });
    fireEvent.keyDown(workspace, { key: 'Y', code: 'KeyY', shiftKey: true, [modifier]: true });
    fireEvent.keyDown(workspace, { key: 'I', code: 'KeyI', shiftKey: true, [modifier]: true });
  }
  fireEvent.keyDown(workspace, { key: 'y', code: 'KeyY', repeat: true });
  expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate', 'Plate 2', 'Shelf']);
  fireEvent.keyDown(workspace, { key: 'y', code: 'KeyY' });
  await waitFor(() => expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate 2', 'Shelf']));
  fireEvent.keyDown(workspace, { key: 'Y', code: 'KeyY', shiftKey: true, repeat: true });
  expect(props().meshes.map(mesh => mesh.name)).toEqual(['Plate 2', 'Shelf']);
});

it('opens a sketch from its step and closes it back to the studio, cancelling what changed in it', async () => {
  const { latest, finish } = await studio();
  // Double-clicking a feature edits it; for a sketch, that opens it.
  await userEvent.dblClick(within(screen.getByRole('region', { name: 'Features' })).getByRole('button', { name: /Sketch · Plate/ }));
  const sketch = await screen.findByRole('dialog', { name: 'Sketch · Plate' });
  expect(screen.getByRole('toolbar', { name: 'Sketch toolbar' })).toBeDefined();
  // The toolbar has no way out of the design while sketching: the sketch's own dialog closes it.
  expect(screen.queryByRole('button', { name: '✓ Finish sketch' })).toBe(within(sketch).getByRole('button', { name: '✓ Finish sketch' }));
  const before = latest().parts[0]!.sketch;
  await userEvent.keyboard('{Control>}a{/Control}{Delete}');
  await settled();
  expect(latest().parts[0]!.sketch.entities.length).toBeLessThan(before.entities.length);
  await userEvent.click(within(sketch).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(latest().parts[0]!.sketch.entities).toHaveLength(before.entities.length));
  expect(await screen.findByRole('toolbar', { name: 'Part Studio toolbar' })).toBeDefined();
  expect(finish).not.toHaveBeenCalled();
  // Done is what leaves the design.
  await userEvent.click(screen.getByRole('button', { name: /Done/ }));
  await waitFor(() => expect(finish).toHaveBeenCalled());
});

it('renames a part from its row in the Parts list, leaving its features named as they were', async () => {
  const { latest } = await studio();
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  const before = latest().parts[0]!.name;
  const parts = screen.getByRole('region', { name: 'Parts panel' });
  fireEvent.contextMenu(within(parts).getByRole('button', { name: new RegExp(`^${before}$`) }));
  const menu = screen.getByRole('menu', { name: `${before} actions` });
  expect([...menu.querySelectorAll('[role=menuitem]')].map(item => item.textContent)).toEqual([
    'Rename',
    'Properties…',
    'Assign material…',
    'Hide',
    'Make transparent…',
    'Export…',
  ]);
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Rename' }));
  const name = within(parts).getByRole('textbox', { name: `New name for ${before}` });
  await userEvent.clear(name);
  await userEvent.type(name, 'Side{Enter}');
  await waitFor(() => expect(latest().parts[0]!.name).toBe('Side'));
  const features = screen.getByRole('region', { name: 'Features' });
  expect(within(features).getByRole('button', { name: new RegExp(`Sketch · ${before}`) })).toBeDefined();
  expect(within(parts).getByRole('button', { name: /^Side$/ })).toBeDefined();
});

it('lists variables with the steps, edits them in a dialog, and offers a menu on each feature', async () => {
  const { latest } = await studio();
  const toolbar = await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Variable/));
  let dialog = screen.getByRole('dialog', { name: /^#\? = / });
  await userEvent.type(within(dialog).getByRole('textbox', { name: /Name/ }), 'board');
  await userEvent.clear(within(dialog).getByRole('textbox', { name: /Value/ }));
  await userEvent.type(within(dialog).getByRole('textbox', { name: /Value/ }), '19 mm');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  const features = screen.getByRole('region', { name: 'Features' });
  // Made by the Variable tool, it's listed after the last step.
  await waitFor(() =>
    expect([...features.querySelectorAll('ol button')].map(button => button.textContent).at(-1)).toMatch(/#board = 19 mm/)
  );
  expect(latest().variables?.map(variable => variable.name)).toEqual(['board']);

  // Double-clicking it opens it again.
  await userEvent.dblClick(within(features).getByRole('button', { name: /#board/ }));
  dialog = screen.getByRole('dialog', { name: /^#board = / });
  await userEvent.clear(within(dialog).getByRole('textbox', { name: /Value/ }));
  await userEvent.type(within(dialog).getByRole('textbox', { name: /Value/ }), '12 mm');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(within(features).getByRole('button', { name: /#board = 12 mm/ })).toBeDefined());

  // A step's menu renames its part in place, and edits it.
  fireEvent.contextMenu(within(features).getByRole('button', { name: /Extrude · Plate/ }));
  const menu = screen.getByRole('menu');
  expect(
    within(menu)
      .getAllByRole('menuitem')
      .map(item => item.textContent)
  ).toEqual([
    'Rename',
    'Edit…',
    'Edit Sketch · Plate…',
    'Show dimensions',
    'Add selection to folder…',
    'Suppress',
    'Dynamic suppression',
    'Add comment',
    'Zoom to selection',
    'Show dependencies…',
    // The variable is listed after it, so it can be rolled back to.
    'Roll to here',
    'Add appearance to feature…',
    'Delete',
  ]);
  // What camNC has no feature for yet is listed but greyed, with the reason.
  expect(within(menu).getByRole('menuitem', { name: 'Add comment' }).getAttribute('aria-disabled')).toBe('true');
  expect(within(menu).getByRole('menuitem', { name: 'Add comment' }).getAttribute('title')).toBe('Not available yet');
  // An extrude can be suppressed, as any step but a sketch.
  expect(within(menu).getByRole('menuitem', { name: 'Suppress' }).getAttribute('aria-disabled')).toBeNull();
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Rename' }));
  const name = within(features).getByRole('textbox', { name: 'New name' });
  await userEvent.clear(name);
  await userEvent.type(name, 'Shelf{Enter}');
  // The feature is renamed on its own: its sketch and the part it makes keep their names.
  await waitFor(() => expect(latest().parts[0]!.extrudeName).toBe('Shelf'));
  const partName = latest().parts[0]!.name;
  expect(within(features).getByRole('button', { name: new RegExp(`Sketch · ${partName}`) })).toBeDefined();
  fireEvent.contextMenu(within(features).getByRole('button', { name: /Shelf/ }));
  await userEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Edit…' }));
  expect(await screen.findByRole('dialog', { name: 'Shelf' })).toBeDefined();

  // Deleting the extrude leaves its sketch, and undo brings the extrude back.
  await userEvent.click(screen.getByRole('dialog', { name: 'Shelf' }).querySelector('.cad-feature-cancel')!);
  fireEvent.contextMenu(within(features).getByRole('button', { name: /Shelf/ }));
  await userEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Delete' }));
  await waitFor(() => expect(latest().parts[0]?.extrude).toBe(false));
  expect(latest().parts).toHaveLength(1);
  expect(within(features).queryByRole('button', { name: /Shelf/ })).toBeNull();
  expect(within(features).getByRole('button', { name: new RegExp(`Sketch · ${partName}`) })).toBeDefined();
  await userEvent.click(within(toolbar).getByRole('button', { name: /^Undo/ }));
  await waitFor(() => expect(latest().parts[0]?.extrudeName).toBe('Shelf'));
  expect(within(features).getByRole('button', { name: /Shelf/ })).toBeDefined();
});

it('cancels a new design’s first sketch back to how the design opened', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  const change = vi.fn<(document: CadDocument) => void>();
  sessions.push(source.id);
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D="part" onDraftChange={change} onFinish={async () => {}} onCancel={() => {}} />
    </div>
  );
  await settled();
  const sketch = await screen.findByRole('dialog', { name: 'Sketch · Plate' });
  await userEvent.click(screen.getByRole('button', { name: 'Drawing' }));
  await userEvent.keyboard('{Control>}a{/Control}{Delete}');
  await settled();
  await waitFor(() =>
    expect(change.mock.calls.at(-1)?.[0].parts[0]!.sketch.entities.length).toBeLessThan(source.parts[0]!.sketch.entities.length)
  );
  await userEvent.click(within(sketch).getByRole('button', { name: 'Cancel' }));
  await waitFor(() =>
    expect(change.mock.calls.at(-1)?.[0].parts[0]!.sketch.entities).toHaveLength(source.parts[0]!.sketch.entities.length)
  );
});

it('greys out the features after the one being edited, and shows them again once it closes', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  source.parts.push({ ...createPlateDocument({ width: 50, height: 50 }).parts[0]!, id: 'top', name: 'Top' });
  sessions.push(source.id);
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={() => {}} onFinish={async () => {}} onCancel={() => {}} />
    </div>
  );
  await settled();
  const features = await screen.findByRole('region', { name: 'Features' });
  const rolledBack = () => [...features.querySelectorAll('.cad-feature-rolled-back')].map(row => row.textContent);
  await userEvent.dblClick(within(features).getByRole('button', { name: /Extrude · Plate/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Extrude · Plate' });
  expect(rolledBack()).toEqual([expect.stringMatching(/Sketch · Top/), expect.stringMatching(/Extrude · Top/)]);
  expect(within(features).getByRole('separator', { name: 'Shown up to here' })).toBeDefined();
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  expect(rolledBack()).toEqual([]);
});

it('deletes a variable in use, brought back by one Undo, and edits a variable from an open sketch in the studio', async () => {
  const source: CadDocument = {
    ...createPlateDocument({ width: 200, height: 100 }),
    variables: [
      { id: 'a', name: 'a', expression: '10 mm' },
      { id: 'b', name: 'b', expression: 'a * 2' },
    ],
  };
  sessions.push(source.id);
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={() => {}} onFinish={async () => {}} onCancel={() => {}} />
    </div>
  );
  await settled();
  const features = await screen.findByRole('region', { name: 'Features' });
  fireEvent.contextMenu(within(features).getByRole('button', { name: /#a = 10 mm/ }));
  await userEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Delete' }));
  // Gone without asking, as in the reference: what names it fails instead, and Undo brings it back.
  await waitFor(() => expect(within(features).queryByRole('button', { name: /#a = 10 mm/ })).toBeNull());
  await userEvent.click(screen.getByRole('button', { name: /^Undo/ }));
  await waitFor(() => expect(within(features).getByRole('button', { name: /#a = 10 mm/ })).toBeDefined());

  await userEvent.dblClick(within(features).getByRole('button', { name: /Sketch · Plate/ }));
  await screen.findByRole('dialog', { name: 'Sketch · Plate' });
  await userEvent.dblClick(within(features).getByRole('button', { name: /#a = 10 mm/ }));
  expect(await screen.findByRole('dialog', { name: /^#a = / })).toBeDefined();
  expect(screen.queryByRole('dialog', { name: 'Sketch · Plate' })).toBeNull();
});

it('closes an open variable dialog when another step is started', async () => {
  await studio();
  const toolbar = await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Variable/));
  expect(screen.getByRole('dialog', { name: /^#\? = / })).toBeDefined();
  await userEvent.click(within(toolbar).getByRole('button', { name: /Extrude/ }));
  expect(await screen.findByRole('dialog', { name: /^Extrude \d/ })).toBeDefined();
  expect(screen.queryByRole('dialog', { name: /^#\? = / })).toBeNull();
});

it('keeps steps already set when a cut’s sketch view is cancelled', async () => {
  let source = createPlateDocument({ width: 200, height: 100 });
  const plate = source.parts[0]!;
  plate.sketch = addCircle(plate.sketch, { x: 100, y: 50, radius: 10 });
  const hole = cadSketchRegions(plate, plate.sketch.id).find(region => region.curveIds.length === 1)!;
  source = setCutDepth(source, plate.id, plate.sketch.id, hole.id, 6);
  sessions.push(source.id);
  const change = vi.fn<(document: CadDocument) => void>();
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={change} onFinish={async () => {}} onCancel={() => {}} />
    </div>
  );
  await settled();
  const latest = () => change.mock.calls.at(-1)?.[0] ?? source;
  const features = await screen.findByRole('region', { name: 'Features' });
  await userEvent.dblClick(within(features).getByRole('button', { name: /Extrude · Plate/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Extrude · Plate' });
  await userEvent.clear(within(dialog).getByRole('textbox', { name: /Thickness/ }));
  await userEvent.type(within(dialog).getByRole('textbox', { name: /Thickness/ }), '24');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[0]!.thickness).toBe(24));
  await userEvent.dblClick(within(features).getByRole('button', { name: /Cut 1 · Plate/ }));
  await userEvent.click(within(await screen.findByRole('dialog', { name: 'Sketch · Plate' })).getByRole('button', { name: 'Cancel' }));
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  expect(latest().parts[0]!.thickness).toBe(24);
});
