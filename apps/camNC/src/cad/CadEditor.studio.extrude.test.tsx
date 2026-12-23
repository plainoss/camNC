import {
  CAD_CHORD_TOLERANCE,
  addConstraint,
  addLine,
  addRectangle,
  cadCornerSources,
  cadSketchFrame,
  cornerKey,
  createCadDocument,
  createCadPart,
  createPlateDocument,
  sketchRegions,
  type CadDocument,
} from '@wbcnc/cad';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { createRef } from 'react';
import { expect, it, vi } from 'vitest';
import { ModelViewport } from '@/viewport/ModelViewport';
import { settled } from '@/test/settled';
import { CadEditor, type CadEditorController } from './CadEditor';
import { solveCadDocument } from './solveCad';
import { editExtrude, registerStudioTestHarness, studio, trackStudioSession } from './studioTestHarness';
import { closeStudioMenu, studioCommand } from './studioToolbarTesting';

vi.mock('@/viewport/ModelViewport', { spy: true });
registerStudioTestHarness();
const sessions = { push: trackStudioSession };

it('opens a new design in the studio with no parts, and asks for the first sketch’s plane once Sketch is chosen', async () => {
  const source: CadDocument = { ...createCadDocument(), parts: [createCadPart('Part 1')] };
  sessions.push(source.id);
  const change = vi.fn<(document: CadDocument) => void>();
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={change} onFinish={async () => {}} onCancel={() => {}} />
    </div>
  );
  await settled();
  const toolbar = await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  // The blank part isn't a feature or a part until it's sketched; the base planes are listed before the features.
  const features = screen.getByRole('region', { name: 'Features' });
  expect(features.querySelectorAll('ol button')).toHaveLength(0);
  expect(screen.getByRole('heading', { name: 'Parts (0)' })).toBeDefined();
  expect(screen.queryByRole('dialog', { name: 'Sketch' })).toBeNull();
  expect(screen.queryByText(/Not shown/)).toBeNull();
  // Sketch waits for its plane, picked in the view or the list.
  await userEvent.click(within(toolbar).getByRole('button', { name: /Sketch/ }));
  // Its row is listed straight away, and its plane field waits empty.
  const waiting = await screen.findByRole('dialog', { name: 'Sketch 1' });
  expect(waiting.textContent).toMatch(/Select a sketch plane/);
  expect([...features.querySelectorAll('ol button')].map(row => row.textContent)).toEqual(['✎Sketch 1']);
  await userEvent.click(within(within(features).getByRole('list', { name: 'Default geometry' })).getByRole('button', { name: /Right/ }));
  await waitFor(() => expect(screen.getByRole('dialog', { name: 'Sketch 1' }).textContent).toMatch(/Right plane/));
  await waitFor(() => expect(change.mock.calls.at(-1)?.[0].parts).toHaveLength(1));
  expect(change.mock.calls.at(-1)![0].parts[0]!.drawnOn).toEqual({ on: { plane: 'right' }, offset: 0 });
});

it('cuts a sketch on a board’s top into it with Extrude → Remove, and makes it a part again with New', async () => {
  const board = { ...createPlateDocument({ width: 200, height: 100, thickness: 18 }).parts[0]!, id: 'board', name: 'Board' };
  board.drawnOn = { on: { plane: 'top' as const }, offset: 0 };
  const pocket = { ...createCadPart('Pocket', 18), drawnOn: { on: { partId: board.id, face: 'top' as const }, offset: 0 } };
  pocket.sketch = addRectangle(pocket.sketch, { x: 50, y: 30, width: 40, height: 20 });
  const source: CadDocument = { ...createCadDocument(), parts: [board, pocket] };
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
  await userEvent.dblClick(within(features).getByRole('button', { name: /Extrude · Pocket/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Extrude · Pocket' });
  const operation = within(dialog).getByRole('tablist', { name: 'Extrude operation' });
  await userEvent.click(within(operation).getByRole('tab', { name: 'Remove' }));
  // The pocket is cut into the board, 6 mm deep to start with. It stays a step with its own sketch, and isn't a part.
  const cuts = () => (latest().parts[0]!.features ?? []).filter(feature => feature.type === 'cut');
  await waitFor(() => expect(cuts().map(cut => cut.type === 'cut' && cut.depth)).toEqual([6]));
  expect(latest().parts[1]!.remove).toEqual({ depth: 6 });
  expect(within(dialog).getByText('Board')).toBeDefined();
  const depth = within(dialog).getByRole('textbox', { name: 'Cut depth' });
  await userEvent.clear(depth);
  await userEvent.type(depth, '8');
  await userEvent.tab();
  await waitFor(() => expect(cuts().map(cut => cut.type === 'cut' && cut.depth)).toEqual([8]));
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'End type' }), 'through');
  await waitFor(() => expect(cuts().map(cut => cut.type === 'cut' && cut.depth)).toEqual(['through']));
  // New makes it a part again, as it was.
  await userEvent.click(within(operation).getByRole('tab', { name: 'New' }));
  await waitFor(() => expect(cuts()).toEqual([]));
  expect(latest().parts[1]!.remove).toBeUndefined();
  // Removed again, at the depth last typed, and kept: the board is cut, and the step is listed as an extrude, not as
  // the board's own cut.
  await userEvent.click(within(operation).getByRole('tab', { name: 'Remove' }));
  await waitFor(() => expect(cuts()).toHaveLength(1));
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Extrude · Pocket' })).toBeNull());
  expect(within(features).getByRole('button', { name: /Extrude · Pocket/ }).textContent).toMatch(/remove 8 mm/);
  expect(
    within(features)
      .getAllByRole('button')
      .some(button => /Cut 1/.test(button.textContent ?? ''))
  ).toBe(false);
});

/** A 100 × 50 shelf split at x = 30, extruded from its wider region, beside a side board. */
async function splitShelf() {
  const shelf = { ...createCadPart('Shelf', 18), drawnOn: { on: { plane: 'top' as const }, offset: 0 } };
  shelf.sketch = addRectangle(shelf.sketch, { x: 0, y: 0, width: 100, height: 50 });
  shelf.sketch = addLine(shelf.sketch, { x1: 30, y1: 0, x2: 30, y2: 50 });
  const regions = sketchRegions(shelf.sketch, CAD_CHORD_TOLERANCE);
  const wide = regions.find(region => region.points.some(point => point.x > 99))!.id;
  const narrow = regions.find(region => region.id !== wide)!.id;
  const source: CadDocument = { ...createCadDocument(), parts: [{ ...shelf, regions: [wide] }] };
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
  return { latest, features, wide, narrow };
}

it('extrudes a sketch already used again, as a new part of a region picked from it, sharing the sketch', async () => {
  const { latest, features, narrow } = await splitShelf();
  await userEvent.click(within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' })).getByRole('button', { name: /Extrude/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Extrude 2' });
  expect(within(operation(dialog)).getByRole('tab', { name: 'New' }).getAttribute('aria-selected')).toBe('true');
  await waitFor(() => expect(latest().parts).toHaveLength(2));
  // Nothing selected first, it starts with no region picked, at the default thickness rather than the shelf's.
  expect(latest().parts[1]).toMatchObject({ sketchOf: latest().parts[0]!.id, regions: [], thickness: 18 });
  expect(within(dialog).getByText('No region picked yet')).toBeDefined();
  const shelf = latest().parts[0]!.id;
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  await userEvent.click(within(features).getByTitle('Show Sketch · Shelf in the view'));
  await settled();
  act(() => props().onPickRegion!(JSON.stringify([shelf, narrow])));
  await waitFor(() => expect(latest().parts[1]!.regions).toEqual([narrow]));
  expect(within(dialog).getByText('Face of Sketch · Shelf')).toBeDefined();
  // The regions show in the view, the one picked marked.
  await waitFor(() =>
    expect(
      props()
        .regions?.filter(region => region.picked)
        .map(region => region.id)
    ).toEqual([narrow])
  );
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  // The second part is listed by its extrude alone: its sketch is the shelf's.
  await waitFor(() => expect(within(features).getByRole('button', { name: /Extrude 2/ })).toBeDefined());
  expect(within(features).queryByRole('button', { name: /Sketch 2/ })).toBeNull();
  // Editing it from the second part opens the shelf's sketch.
  await userEvent.dblClick(within(features).getByRole('button', { name: /Extrude 2/ }));
  await userEvent.click(within(await screen.findByRole('dialog', { name: 'Extrude 2' })).getByRole('button', { name: 'Edit sketch' }));
  expect(await screen.findByRole('dialog', { name: 'Sketch · Shelf' })).toBeDefined();
});

it('picks a further region of the shared sketch in the view into the same extrude, and takes it out when picked again', async () => {
  const { latest, features, wide, narrow } = await splitShelf();
  await userEvent.click(within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' })).getByRole('button', { name: /Extrude/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Extrude 2' });
  await waitFor(() => expect(latest().parts[1]?.regions).toEqual([]));
  const shelf = latest().parts[0]!.id;
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  // With the shelf's sketch shown in the view, its regions can be clicked there.
  await userEvent.click(within(features).getByTitle('Show Sketch · Shelf in the view'));
  await settled();
  // The shelf's sketch region picked in the view joins the regions the extrude takes, rather than replacing them.
  const pickSketchRegion = (region: string) => {
    const id = JSON.stringify([shelf, region]);
    expect(props().regions?.some(view => view.id === id)).toBe(true);
    act(() => props().onPickRegion!(id));
  };
  pickSketchRegion(narrow);
  await waitFor(() => expect(latest().parts[1]!.regions).toEqual([narrow]));
  pickSketchRegion(wide);
  await waitFor(() => expect(latest().parts[1]!.regions).toEqual([narrow, wide]));
  expect(within(dialog).getAllByText('Face of Sketch · Shelf')).toHaveLength(2);
  expect(latest().parts).toHaveLength(2);
  pickSketchRegion(wide);
  await waitFor(() => expect(latest().parts[1]!.regions).toEqual([narrow]));
  expect(within(dialog).getByText('Face of Sketch · Shelf')).toBeDefined();
});

const operation = (dialog: HTMLElement) => within(dialog).getByRole('tablist', { name: 'Extrude operation' });

it('adds regions to a part made from the same sketch with Extrude → Add', async () => {
  const { latest, features, wide, narrow } = await splitShelf();
  await userEvent.click(within(features).getByRole('button', { name: /Sketch · Shelf/ }));
  await userEvent.click(within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' })).getByRole('button', { name: /Extrude/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Extrude 2' });
  await userEvent.click(within(operation(dialog)).getByRole('tab', { name: 'Add' }));
  await waitFor(() => expect(latest().parts[1]!.addTo).toBe(latest().parts[0]!.id));
  expect(
    within(within(dialog).getByRole('group', { name: 'Merge scope' })).getByRole('button', {
      name: `Take ${latest().parts[0]!.name} out of merge scope`,
    })
  ).toBeTruthy();
  await waitFor(() => expect(latest().parts[0]!.addedRegions).toEqual([narrow]));
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Extrude 2' })).toBeNull());
  expect(latest().parts[0]!.regions).toEqual([wide]);
  expect(within(features).getByRole('button', { name: /Extrude 2/ }).textContent).toMatch(/add to Shelf/);
});

it('refuses Add and Remove when no earlier part exists', async () => {
  const { features } = await splitShelf();
  await userEvent.dblClick(within(features).getByRole('button', { name: /Extrude · Shelf/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Extrude · Shelf' });
  await userEvent.click(within(operation(dialog)).getByRole('tab', { name: 'Add' }));
  expect(within(dialog).getByRole('alert').textContent).toMatch(/Make one with New first/);
  await userEvent.click(within(operation(dialog)).getByRole('tab', { name: 'Remove' }));
  expect(within(dialog).getByRole('alert').textContent).toMatch(/no part yet to cut/);
  expect(within(operation(dialog)).getByRole('tab', { name: 'New' }).getAttribute('aria-selected')).toBe('true');
});

it('picks every region of a sketch that isn’t one outline when it’s extruded from its row', async () => {
  const shelf = { ...createCadPart('Shelf', 18), drawnOn: { on: { plane: 'top' as const }, offset: 0 }, extrude: false as const };
  shelf.sketch = addRectangle(shelf.sketch, { x: 0, y: 0, width: 100, height: 50 });
  shelf.sketch = addLine(shelf.sketch, { x1: 30, y1: 0, x2: 30, y2: 50 });
  const side = { ...createPlateDocument({ width: 130, height: 500, thickness: 20 }).parts[0]!, name: 'Side' };
  const source: CadDocument = { ...createCadDocument(), parts: [side, shelf] };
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
  await userEvent.click(within(features).getByRole('button', { name: /Sketch · Shelf/ }));
  await userEvent.click(within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' })).getByRole('button', { name: /Extrude/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Extrude · Shelf' });
  // Split in two, the sketch isn't one outline. Picked from its row, it starts with both regions.
  const regions = sketchRegions(latest().parts[1]!.sketch, CAD_CHORD_TOLERANCE);
  expect(regions).toHaveLength(2);
  await waitFor(() => expect(latest().parts[1]!.regions).toHaveLength(2));
  expect(within(dialog).queryByRole('alert')).toBeNull();
  expect(within(dialog).getByRole('button', { name: 'OK' })).toHaveProperty('disabled', false);
});

it('sketches on a base plane picked before Sketch or Shift+S, as on one picked after it', async () => {
  const { latest } = await studio();
  const features = await screen.findByRole('region', { name: 'Features' });
  const planes = within(features).getByRole('list', { name: 'Default geometry' });
  // Picking a plane with nothing started only selects it; picking it again lets it go.
  await userEvent.click(within(planes).getByRole('button', { name: /Front/ }));
  expect(within(planes).getByRole('button', { name: /Front/ }).getAttribute('aria-pressed')).toBe('true');
  // The pick is said, so it isn't hidden from whoever presses Sketch next.
  expect(within(screen.getByTestId('workspace-3d')).getByRole('status').textContent).toMatch(/Picked the front plane/i);
  expect(screen.queryByRole('dialog', { name: /Sketch/ })).toBeNull();
  const toolbar = screen.getByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(within(toolbar).getByRole('button', { name: /Sketch/ }));
  const sketch = await screen.findByRole('dialog', { name: /^Sketch( · | \d)/ });
  expect(sketch.textContent).toMatch(/front plane/i);
  await settled();
  expect(latest().parts.at(-1)!.drawnOn).toEqual({ on: { plane: 'front' }, offset: 0 });
  // Cancelled, the waiting sketch's cross leaves nothing started.
  await userEvent.click(within(sketch).getByRole('button', { name: 'Cancel' }));
  // Shift+S starts a sketch too: on the plane picked, or waiting for one.
  await settled();
  expect(screen.queryByRole('dialog', { name: /^Sketch( · | \d)/ })).toBeNull();
  await userEvent.click(
    within(within(screen.getByRole('region', { name: 'Features' })).getByRole('list', { name: 'Default geometry' })).getByRole('button', {
      name: /Right/,
    })
  );
  await userEvent.keyboard('{Shift>}S{/Shift}');
  const onRight = await screen.findByRole('dialog', { name: /^Sketch( · | \d)/ });
  expect(onRight.textContent).toMatch(/right plane/i);
  await userEvent.click(within(onRight).getByRole('button', { name: 'Cancel' }));
  await settled();
  expect(screen.queryByRole('dialog', { name: /^Sketch( · | \d)/ })).toBeNull();
  screen.getByTestId('workspace-3d').focus();
  await userEvent.keyboard('{Shift>}S{/Shift}');
  await userEvent.click(within(await screen.findByRole('dialog', { name: /^Sketch \d/ })).getByRole('button', { name: 'Cancel' }));
  await settled();
  expect(screen.queryByRole('dialog', { name: 'Sketch' })).toBeNull();
});

it('extrudes up to a picked plane, its thickness following the distance, or symmetrically about its own plane', async () => {
  const post = { ...createPlateDocument({ width: 100, height: 50 }).parts[0]!, name: 'Post' };
  // Drawn 300 mm in front of the Front plane, facing away from it.
  post.drawnOn = { on: { plane: 'front' }, offset: -300 };
  const source: CadDocument = { ...createCadDocument(), parts: [post] };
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
  await userEvent.dblClick(within(features).getByRole('button', { name: /Extrude · Post/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Extrude · Post' });
  await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Symmetric' }));
  await waitFor(() => expect(latest().parts[0]!.symmetric).toBe(true));
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'End type' }), 'upTo');
  await userEvent.click(within(within(features).getByRole('list', { name: 'Default geometry' })).getByRole('button', { name: /Front/ }));
  await waitFor(() => expect(latest().parts[0]!.upTo).toEqual({ plane: 'front' }));
  expect(latest().parts[0]!.symmetric).toBeUndefined();
  await waitFor(() => expect(latest().parts[0]!.thickness).toBe(300));
  // Thin has a depth of its own, so it leaves Up to face, and its thickness can be typed again.
  await userEvent.click(within(dialog).getByRole('tab', { name: 'Thin' }));
  await waitFor(() => expect(latest().parts[0]!.upTo).toBeUndefined());
  await userEvent.click(within(dialog).getByRole('tab', { name: 'Solid' }));
  // Choosing Blind while a face is still to be picked stops waiting for it: a plane clicked next is only selected.
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'End type' }), 'upTo');
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'End type' }), 'blind');
  expect((within(dialog).getByRole('combobox', { name: 'End type' }) as HTMLSelectElement).value).toBe('blind');
  await userEvent.click(within(within(features).getByRole('list', { name: 'Default geometry' })).getByRole('button', { name: /Right/ }));
  expect(latest().parts[0]!.upTo).toBeUndefined();
});

it('makes a variable from `#name = value` in a field and uses it there, and lists variables after `#`', async () => {
  const { latest } = await studio();
  await editExtrude('Plate');
  let dialog = await screen.findByRole('dialog', { name: 'Extrude · Plate' });
  let thickness = within(dialog).getByRole('textbox', { name: /Thickness/ });
  await userEvent.clear(thickness);
  await userEvent.type(thickness, '#board = 19 mm{Enter}');
  await waitFor(() => expect(latest().variables?.map(variable => [variable.name, variable.expression])).toEqual([['board', '19 mm']]));
  await waitFor(() => expect(latest().parts[0]!.thickness).toBe(19));
  expect(latest().parts[0]!.thicknessExpression).toMatch(/board/);

  // Typing # offers the design's variables, and picking one puts it in the field.
  dialog = await screen.findByRole('dialog', { name: 'Extrude · Plate' }).catch(async () => {
    await editExtrude('Plate');
    return screen.findByRole('dialog', { name: 'Extrude · Plate' });
  });
  thickness = within(dialog).getByRole('textbox', { name: /Thickness/ });
  await userEvent.clear(thickness);
  await userEvent.type(thickness, '#bo');
  const options = within(screen.getByRole('listbox', { name: 'Variables' })).getAllByRole('option');
  expect(options.map(option => option.textContent)).toEqual(['#board19 mm', 'New variable']);
  await userEvent.keyboard('{Enter}');
  expect(thickness).toHaveProperty('value', '#board');
});

it('keeps a value typed as `#name = value` when the tick is clicked straight after', async () => {
  const { latest } = await studio();
  await editExtrude('Plate');
  const dialog = await screen.findByRole('dialog', { name: 'Extrude · Plate' });
  const thickness = within(dialog).getByRole('textbox', { name: /Thickness/ });
  await userEvent.clear(thickness);
  await userEvent.type(thickness, '#board = 19 mm');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await settled();
  expect(screen.queryByRole('dialog', { name: 'Extrude · Plate' })).toBeNull();
  expect(latest().variables?.map(variable => variable.name)).toEqual(['board']);
  // The design takes the thickness once the variable is in it, which can be a solve after the dialog closed.
  expect(latest().parts[0]!.thickness).toBe(19);
  expect(latest().parts[0]!.thicknessExpression).toMatch(/board/);
});

it('finishes a sketch as a sketch, and extrudes a one-line sketch as a thin board in the Extrude dialog’s Thin tab', async () => {
  const side = { ...createPlateDocument({ width: 130, height: 500, thickness: 20 }).parts[0]!, name: 'Side' };
  side.drawnOn = { on: { plane: 'right' as const }, offset: 0 };
  const back = { ...createCadPart('Back', 4), drawnOn: { on: { partId: side.id, face: 'top' as const }, offset: -10 } };
  back.sketch = addLine(back.sketch, { x1: 10, y1: 0, x2: 10, y2: 500 });
  // A sketch finished but not yet extruded.
  const source: CadDocument = { ...createCadDocument(), parts: [side, { ...back, extrude: false }] };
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
  // It's a feature, not a part.
  expect(within(features).queryByRole('button', { name: /Extrude · Back/ })).toBeNull();
  // Nor can a Boolean use it while it's a sketch: one part is all there is to subtract from.
  const boolean = await studioCommand(/^Boolean/);
  expect(boolean.hasAttribute('disabled') || boolean.getAttribute('aria-disabled') === 'true').toBe(true);
  await closeStudioMenu();
  expect(within(screen.getByRole('region', { name: 'Parts panel' })).queryByText('Back')).toBeNull();
  await userEvent.dblClick(within(features).getByRole('button', { name: /Sketch · Back/ }));
  const sketch = await screen.findByRole('dialog', { name: 'Sketch · Back' });
  await waitFor(() => expect(within(sketch).getByRole('button', { name: '✓ Finish sketch' })).toHaveProperty('disabled', false));
  await userEvent.click(within(sketch).getByRole('button', { name: '✓ Finish sketch' }));
  // Finishing opens nothing, as in the reference: Extrude is started with Shift+E or from the toolbar.
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sketch · Back' })).toBeNull());
  expect(screen.queryByRole('dialog', { name: /^Extrude/ })).toBeNull();
  expect(latest().parts[1]!.extrude).toBe(false);
  // Cancelled, Extrude leaves the sketch a sketch.
  await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('workspace-3d')));
  await userEvent.keyboard('{Shift>}E{/Shift}');
  await userEvent.click(within(await screen.findByRole('dialog', { name: 'Extrude · Back' })).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(latest().parts[1]!.extrude).toBe(false));
  await userEvent.click(within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' })).getByRole('button', { name: /Extrude/ }));
  const extrude = await screen.findByRole('dialog', { name: 'Extrude · Back' });
  expect(latest().parts[1]!.extrude).toBeUndefined();
  expect(within(extrude).getByRole('tab', { name: 'Thin' }).getAttribute('aria-selected')).toBe('true');
  const depth = within(extrude).getByRole('textbox', { name: 'Depth' });
  // A depth that can't be taken keeps the dialog open to fix it.
  await userEvent.clear(depth);
  await userEvent.type(depth, '0{Enter}');
  expect(await within(extrude).findByRole('alert')).toBeDefined();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  expect(screen.getByRole('dialog', { name: 'Extrude · Back' })).toBe(extrude);
  await userEvent.clear(depth);
  await userEvent.type(depth, '380{Enter}');
  await waitFor(() => expect(latest().parts[1]!.thin).toEqual({ depth: 380, midPlane: true }));
  // Enter applies the field and keeps the dialog open, as in the reference; Enter again keeps the step, as the tick does.
  expect(screen.getByRole('dialog', { name: 'Extrude · Back' })).toBeDefined();
  await userEvent.keyboard('{Enter}');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Extrude · Back' })).toBeNull());
  // Solid takes it back to a face pushed out by its thickness.
  await userEvent.dblClick(within(features).getByRole('button', { name: /Extrude · Back/ }));
  await userEvent.click(within(await screen.findByRole('dialog', { name: 'Extrude · Back' })).getByRole('tab', { name: 'Solid' }));
  await waitFor(() => expect(latest().parts[1]!.thin).toBeUndefined());
});

it('lists the parts at the bottom of the sidebar, each with an eye to hide it in the view', async () => {
  await studio();
  const panel = await screen.findByRole('region', { name: 'Parts panel' });
  const sidebar = panel.closest('aside')!;
  // Below the features, as the sidebar's last section.
  expect(sidebar.lastElementChild).toBe(panel);
  const eye = within(panel).getByRole('button', { name: 'Hide Plate' });
  await userEvent.click(eye);
  expect(within(panel).getByRole('button', { name: 'Show Plate' }).getAttribute('aria-pressed')).toBe('false');
  await userEvent.click(within(panel).getByRole('button', { name: 'Show Plate' }));
  expect(within(panel).getByRole('button', { name: 'Hide Plate' })).toBeDefined();
});

it('doesn’t apply a field after its dialog is cancelled, and applies a dimension through its form after #name = value', async () => {
  const { latest } = await studio();
  await editExtrude('Plate');
  const dialog = await screen.findByRole('dialog', { name: 'Extrude · Plate' });
  const thickness = within(dialog).getByRole('textbox', { name: /Thickness/ });
  await userEvent.clear(thickness);
  await userEvent.type(thickness, '#board = 19 mm');
  // Leaving the field for the cross: the variable is made, but the cancelled step stays as it was.
  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(latest().parts[0]!.thickness).toBe(18);

  await userEvent.dblClick(within(screen.getByRole('region', { name: 'Features' })).getByRole('button', { name: /Sketch · Plate/ }));
  await screen.findByRole('dialog', { name: 'Sketch · Plate' });
  await userEvent.dblClick(await screen.findByRole('button', { name: /^Edit Width: 200 mm/ }));
  const width = await screen.findByRole('textbox', { name: /Width/ });
  await userEvent.clear(width);
  await userEvent.type(width, '#span = 150 mm{Enter}');
  await waitFor(() => expect(latest().variables?.find(variable => variable.name === 'span')?.expression).toBe('150 mm'));
  await waitFor(() =>
    expect(latest().parts[0]!.sketch.constraints.find(constraint => constraint.label === 'Width')).toMatchObject({ value: 150 })
  );
});

it('keeps a part drawn on where its sketch is, behind that sketch, when nothing else is drawn on it', async () => {
  const other = { ...createPlateDocument({ width: 50, height: 50, thickness: 20 }).parts[0]!, name: 'Other' };
  other.placement = { position: [1000, 0, 0], rotation: [0, 0, 0, 1] };
  const base = { ...createPlateDocument({ width: 130, height: 500, thickness: 20 }).parts[0]!, id: 'base', name: 'Base' };
  base.drawnOn = { on: { plane: 'top' as const }, offset: 0 };
  const lid = { ...createCadPart('Lid', 4), drawnOn: { on: { partId: base.id, face: 'top' as const }, offset: 0 } };
  lid.sketch = addLine(lid.sketch, { x1: 10, y1: 10, x2: 100, y2: 10 });
  const source: CadDocument = { ...createCadDocument(), parts: [other, base, { ...lid, thin: { depth: 50, midPlane: false } }] };
  sessions.push(source.id);
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={() => {}} onFinish={async () => {}} onCancel={() => {}} />
    </div>
  );
  await settled();
  const features = await screen.findByRole('region', { name: 'Features' });
  await userEvent.dblClick(within(features).getByRole('button', { name: /Sketch · Lid/ }));
  await screen.findByRole('dialog', { name: 'Sketch · Lid' });
  await waitFor(() => expect(document.querySelectorAll('.cad-part-edge').length).toBeGreaterThanOrEqual(4), { timeout: 10_000 });
  // The base's long sides, under the face outline at x 0 and 130, not off in a row beside the other part.
  const xs = [...document.querySelectorAll('.cad-part-edge')]
    .filter(edge => Math.abs(Number(edge.getAttribute('y1')) - Number(edge.getAttribute('y2'))) === 500)
    .map(edge => Number(edge.getAttribute('x1')));
  expect(xs.sort((a, b) => a - b)).toEqual([0, 130]);
});

it('uses an edge of a part behind a sketch in it, fixed where it is, picked then U, or U then clicked', async () => {
  const side = { ...createPlateDocument({ width: 130, height: 500, thickness: 20 }).parts[0]!, name: 'Side' };
  side.drawnOn = { on: { plane: 'right' as const }, offset: 0 };
  const shelf = { ...createCadPart('Shelf', 20), drawnOn: { on: { plane: 'front' as const }, offset: 0 } };
  shelf.sketch = addLine(shelf.sketch, { x1: 20, y1: 200, x2: 380, y2: 200 });
  const source: CadDocument = { ...createCadDocument(), parts: [side, { ...shelf, thin: { depth: 130, midPlane: false } }] };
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
  await userEvent.dblClick(within(features).getByRole('button', { name: /Sketch · Shelf/ }));
  await screen.findByRole('dialog', { name: 'Sketch · Shelf' });
  // The side board, seen from the front, is a 20 mm wide strip 500 mm high.
  await waitFor(() => expect(document.querySelectorAll('.cad-part-edge').length).toBeGreaterThanOrEqual(4), { timeout: 10_000 });
  const edges = [...document.querySelectorAll<SVGLineElement>('.cad-part-edge')];
  const tall = edges.find(edge => Math.abs(Number(edge.getAttribute('y1')) - Number(edge.getAttribute('y2'))) === 500)!;
  expect(tall).toBeDefined();
  const lines = () => latest().parts[1]!.sketch.entities.filter(entity => entity.type === 'line').length;
  const before = lines();
  fireEvent.pointerDown(tall, { button: 0, buttons: 1, pointerId: 1, clientX: 0, clientY: 0 });
  fireEvent.pointerUp(tall, { button: 0, pointerId: 1 });
  await waitFor(() => expect(tall.classList.contains('is-picked')).toBe(true));
  await userEvent.keyboard('u');
  await waitFor(() => expect(lines()).toBe(before + 1));
  const sketch = latest().parts[1]!.sketch;
  const used = sketch.entities.at(-1)!;
  expect(used.type).toBe('line');
  const ends = sketch.entities.filter(entity => used.type === 'line' && (entity.id === used.startId || entity.id === used.endId));
  expect(ends.map(end => end.type === 'point' && [Math.abs(end.y), !!end.fixed])).toEqual(
    expect.arrayContaining([
      [0, true],
      [500, true],
    ])
  );
  // Each end is tied to the side board's corner it was used from, so it follows that board.
  expect(ends.every(end => end.type === 'point' && end.used?.partId === side.id)).toBe(true);
  // Tool first, as the reference teaches: U with nothing picked, then each edge clicked goes in, until Escape.
  await userEvent.keyboard('u');
  await waitFor(() => expect(screen.getByTestId('cad-canvas').classList.contains('cad-using-edges')).toBe(true));
  const other = [...document.querySelectorAll<SVGLineElement>('.cad-part-edge')].find(
    edge => edge !== tall && Math.abs(Number(edge.getAttribute('y1')) - Number(edge.getAttribute('y2'))) === 500
  )!;
  fireEvent.pointerDown(other, { button: 0, buttons: 1, pointerId: 1, clientX: 0, clientY: 0 });
  fireEvent.pointerUp(other, { button: 0, pointerId: 1 });
  await waitFor(() => expect(lines()).toBe(before + 2));
  expect(screen.getByTestId('cad-canvas').classList.contains('cad-using-edges')).toBe(true);
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(screen.getByTestId('cad-canvas').classList.contains('cad-using-edges')).toBe(false));
  // Choosing Select, already the tool, ends it too.
  await userEvent.keyboard('u');
  await waitFor(() => expect(screen.getByTestId('cad-canvas').classList.contains('cad-using-edges')).toBe(true));
  await userEvent.click(screen.getByRole('button', { name: /^Select/ }));
  await waitFor(() => expect(screen.getByTestId('cad-canvas').classList.contains('cad-using-edges')).toBe(false));
  screen.getByTestId('cad-canvas').focus();
  // U again ends it too.
  await userEvent.keyboard('u');
  await waitFor(() => expect(screen.getByTestId('cad-canvas').classList.contains('cad-using-edges')).toBe(true));
  await userEvent.keyboard('u');
  await waitFor(() => expect(screen.getByTestId('cad-canvas').classList.contains('cad-using-edges')).toBe(false));
});

it('resizes a part drawn against an edge used from another, when that other’s sketch changes', async () => {
  // An L: the side board stands on the Front plane, and the back board on the Right plane runs along its 500 mm edge.
  const side = { ...createPlateDocument({ width: 130, height: 500, thickness: 20 }).parts[0]!, name: 'Side' };
  side.drawnOn = { on: { plane: 'front' as const }, offset: 0 };
  const back = { ...createCadPart('Back', 20), drawnOn: { on: { plane: 'right' as const }, offset: 0 } };
  const placed = (await solveCadDocument({ ...createCadDocument(), parts: [side] })).document;
  const corners = cadCornerSources(placed, cadSketchFrame(placed, back)!);
  const tall = [...corners.keys()].map(key => key.split(',').map(Number) as [number, number]).filter(([x]) => x !== 0);
  expect(tall.map(([, y]) => y).sort((a, b) => a - b)).toEqual([0, 500]);
  const x = tall[0]![0];
  let sketch = addLine(back.sketch, { x1: x, y1: 0, x2: x, y2: 500 });
  sketch = {
    ...sketch,
    entities: sketch.entities.map(entity =>
      entity.type === 'point' && !entity.fixed ? { ...entity, fixed: true, used: corners.get(cornerKey(entity.x, entity.y)) } : entity
    ),
  };
  const [bottom, top] = sketch.entities
    .filter(entity => entity.type === 'point' && entity.used)
    .sort((a, b) => (a.type === 'point' && b.type === 'point' ? a.y - b.y : 0));
  const usedIds = new Set(sketch.entities.map(entity => entity.id));
  sketch = addRectangle(sketch, { x: x < 0 ? x - 300 : x, y: 0, width: 300, height: 500 });
  const own = sketch.entities.filter(entity => entity.type === 'point' && !usedIds.has(entity.id));
  for (const used of [bottom!, top!]) {
    const corner = own.find(entity => entity.type === 'point' && used.type === 'point' && entity.x === used.x && entity.y === used.y)!;
    sketch = addConstraint(sketch, { type: 'coincident', pointAId: corner.id, pointBId: used.id });
  }
  back.sketch = sketch;
  // Extruded as the studio does, by the region the rectangle closes.
  back.regions = sketchRegions(sketch, CAD_CHORD_TOLERANCE).map(region => region.id);
  expect(back.regions).toHaveLength(1);
  // As saved: the side board where the Front plane puts it.
  const source: CadDocument = { ...createCadDocument(), parts: [placed.parts[0]!, back] };
  sessions.push(source.id);
  const change = vi.fn<(document: CadDocument) => void>();
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={change} onFinish={async () => {}} onCancel={() => {}} />
    </div>
  );
  await settled();
  const latest = () => change.mock.calls.at(-1)?.[0] ?? source;
  const backHeight = () => {
    const ys = latest().parts[1]!.sketch.entities.flatMap(entity =>
      entity.type === 'point' && own.some(p => p.id === entity.id) ? [entity.y] : []
    );
    return Math.max(...ys) - Math.min(...ys);
  };
  // The side board made 100 mm taller in its sketch: the back board, tied to its edge, grows with it.
  await userEvent.dblClick(within(await screen.findByRole('region', { name: 'Features' })).getByRole('button', { name: /Sketch · Side/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Sketch · Side' });
  // The tall sketch is partly under its dialog, so the label is opened directly.
  fireEvent.doubleClick(await screen.findByRole('button', { name: /^Edit Height: 500 mm/ }));
  const height = await screen.findByRole('textbox', { name: /Height/ });
  await userEvent.clear(height);
  await userEvent.type(height, '600{Enter}');
  await settled();
  await userEvent.click(within(dialog).getByRole('button', { name: /Finish sketch/ }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sketch · Side' })).toBeNull());
  await waitFor(() => expect(backHeight()).toBeCloseTo(600, 6));
});

it('keeps an unpicked Extrude dialog title non-red, surfaces zero-thickness errors inline, and blocks finishing while a feature dialog is open', async () => {
  const { latest, narrow } = await splitShelf();
  const controller = createRef<CadEditorController>();
  const finish = vi.fn();
  const blocked = vi.fn();
  const source = latest();
  cleanup();
  sessions.push(source.id);
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor
        document={source}
        controller={controller}
        startIn3D
        onDraftChange={() => {}}
        onFinish={finish}
        onCancel={() => {}}
        onFinishBlocked={blocked}
      />
    </div>
  );
  await settled();
  const toolbar = within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' }));
  await userEvent.click(toolbar.getByRole('button', { name: /Extrude/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Extrude 2' });
  await settled();
  // Initial profile prompt is non-alarmist (title not marked failing).
  expect(within(dialog).getByRole('heading', { name: 'Extrude 2' }).classList.contains('cad-feature-dialog-failing')).toBe(false);
  expect(within(dialog).getByText('Pick a region of the sketch in the view.')).toBeDefined();

  // Navigating away while Extrude 2 is open blocks finishing with an explicit notice.
  expect(await controller.current!.finish()).toBe(false);
  expect(finish).not.toHaveBeenCalled();
  expect(blocked).toHaveBeenCalledWith('Finish or cancel the open feature dialog before leaving Design.');

  // Pick a region, then set Thickness = 0: surfaces inline error + failing header + disabled OK; -10 recovers.
  const shelf = source.parts[0]!.id;
  const features = screen.getByRole('region', { name: 'Features' });
  await userEvent.click(within(features).getByTitle('Show Sketch · Shelf in the view'));
  await settled();
  const props = vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  act(() => props.onPickRegion!(JSON.stringify([shelf, narrow])));
  const thickness = within(dialog).getByRole('textbox', { name: /Thickness/ });
  await userEvent.clear(thickness);
  await userEvent.type(thickness, '0');
  await userEvent.tab();
  await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('Failed to extrude selections, check input.'));
  expect(within(dialog).getByRole('button', { name: 'OK' })).toBeDisabled();
  expect(within(dialog).getByRole('heading', { name: 'Extrude 2' }).classList.contains('cad-feature-dialog-failing')).toBe(true);
  await userEvent.clear(thickness);
  await userEvent.type(thickness, '-10');
  await userEvent.tab();
  await waitFor(() => expect(within(dialog).queryByRole('alert')).toBeNull());
  expect(within(dialog).getByRole('button', { name: 'OK' })).toBeEnabled();
});
