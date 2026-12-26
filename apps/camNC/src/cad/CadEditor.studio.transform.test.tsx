import { createCadDocument, createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { beforeEach, expect, it, vi } from 'vitest';
import { ModelViewport } from '@/viewport/ModelViewport';
import { settled } from '@/test/settled';
import { CadEditor } from './CadEditor';
import { pickFirstPart, registerStudioTestHarness, studio, trackStudioSession } from './studioTestHarness';
import { studioCommand } from './studioToolbarTesting';

vi.mock('@/viewport/ModelViewport', () => import('./mockModelViewport'));
registerStudioTestHarness();
beforeEach(() => {
  vi.mocked(ModelViewport).mockClear();
});
const sessions = { push: trackStudioSession };

it('moves a part with a transform when Copy part is off, as the reference does by default, and edits the move from its step', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  source.parts[0]!.drawnOn = { on: { plane: 'top' }, offset: 0 };
  sessions.push(source.id);
  const change = vi.fn<(document: CadDocument) => void>();
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={change} onFinish={async () => {}} onCancel={() => {}} />
    </div>
  );
  await settled();
  const latest = () => change.mock.calls.at(-1)?.[0] ?? source;
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Transform/));
  const dialog = await screen.findByRole('dialog', { name: /^Transform \d/ });
  await pickFirstPart();
  expect(within(dialog).getByRole('checkbox', { name: 'Copy part' })).toHaveProperty('checked', false);
  const z = within(dialog).getAllByRole('textbox')[2]!;
  await userEvent.clear(z);
  await userEvent.type(z, '40');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await settled();
  expect(latest().parts[0]!.moved).toEqual({ by: [0, 0, 40] });
  expect(latest().parts[0]!.copies).toBeUndefined();
  // It's a step of its own, opened again to change.
  const features = screen.getByRole('region', { name: 'Features' });
  await userEvent.dblClick(within(features).getByRole('button', { name: /^Transform 1/ }));
  const again = await screen.findByRole('dialog', { name: /^Transform \d/ });
  expect(within(again).queryByRole('checkbox', { name: 'Copy part' })).toBeNull();
  expect(within(again).getAllByRole('textbox')[2]).toHaveProperty('value', '40');
  await userEvent.click(within(again).getByRole('button', { name: 'Cancel' }));
  // Another transform from the toolbar moves it on from there, keeping the first move.
  await userEvent.click(await studioCommand(/Transform/));
  const more = await screen.findByRole('dialog', { name: /^Transform \d/ });
  await pickFirstPart();
  const z2 = within(more).getAllByRole('textbox')[2]!;
  await userEvent.clear(z2);
  await userEvent.type(z2, '10');
  await userEvent.click(within(more).getByRole('button', { name: 'OK' }));
  await settled();
  expect(latest().parts[0]!.moved).toEqual({ by: [0, 0, 50] });
});

it('copies a part with a transform, and edits the copy from its feature', async () => {
  const { latest } = await studio();
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Transform/));
  let dialog = await screen.findByRole('dialog', { name: /^Transform \d/ });
  await pickFirstPart();
  // A transform moves the part unless Copy part is on, as in the reference.
  await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Copy part' }));
  const x = within(dialog).getAllByRole('textbox')[0]!;
  await userEvent.clear(x);
  await userEvent.type(x, '250');
  await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Mirror image' }));
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[0]!.copies?.[0]).toMatchObject({ mirrored: true, offset: { position: [250, 0, 0] } }));
  const features = screen.getByRole('region', { name: 'Features' });
  await userEvent.dblClick(within(features).getByRole('button', { name: /^Transform 1/ }));
  dialog = await screen.findByRole('dialog', { name: /^Transform \d/ });
  expect(within(dialog).getAllByRole('textbox')[0]).toHaveProperty('value', '250');
  // The copy is a part of its own in the parts list, with its own eye.
  const panel = screen.getByRole('region', { name: 'Parts panel' });
  expect(within(panel).getByRole('heading').textContent).toBe('Parts (2)');
  expect(within(panel).getByRole('button', { name: 'Hide Plate 2' })).toBeDefined();
});

it('patterns a part along an edge picked in the view', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  source.parts[0]!.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  const { latest } = await studio(source);
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  await waitFor(() => expect(props().instanceIds?.length).toBeGreaterThan(0), { timeout: 10_000 });
  const part = latest().parts[0]!;
  const copyY = () => {
    const index = props().instanceIds!.findIndex(id => id !== part.id);
    const ys = props().meshes[index]!.positions.filter((_, coordinate) => coordinate % 3 === 1);
    return [Math.min(...ys), Math.max(...ys)];
  };
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Pattern/));
  const dialog = await screen.findByRole('dialog', { name: /^Linear pattern/ });
  const click = (edge?: { a: [number, number, number]; b: [number, number, number] }) => {
    const { instanceIds, onSelect } = props();
    const index = instanceIds!.indexOf(part.id);
    act(() => onSelect!(part.id, index, { partId: part.id, index, point: [0, 50, 18], normal: [0, 0, 1], ...(edge && { edge }) }));
  };
  // A click off every edge says so.
  await userEvent.click(within(dialog).getByRole('button', { name: 'Direction edge' }));
  click();
  await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toMatch(/close to an edge/));
  // The plate's left edge, picked from its far end, runs along -y.
  await userEvent.click(within(dialog).getByRole('button', { name: 'Direction edge' }));
  click({ a: [0, 100, 18], b: [0, 0, 18] });
  await waitFor(() => expect(copyY()).toEqual([-100, 0]));
  expect(latest().parts[0]!.pattern).toBeUndefined();
  expect(within(dialog).getByRole('button', { name: 'Direction' }).textContent).toMatch(/Along an edge/);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Flip direction' }));
  await waitFor(() => expect(copyY()).toEqual([100, 200]));
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  expect(latest().parts[0]!.pattern?.vector).toEqual([0, 1, 0]);
  expect(latest().parts[0]!.copies?.map(copy => copy.placement?.position)).toEqual([[0, 100, 0]]);
});

it('patterns a part along a picked Front plane', async () => {
  // Copies are laid out from where their part is, so the part is placed first.
  const source = createPlateDocument({ width: 200, height: 100 });
  source.parts[0]!.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  const { latest } = await studio(source);
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Pattern/));
  const dialog = await screen.findByRole('dialog', { name: /^Linear pattern/ });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Direction' }));
  const features = screen.getByRole('region', { name: 'Features' });
  await userEvent.click(within(within(features).getByRole('list', { name: 'Default geometry' })).getByRole('button', { name: /Front/ }));
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Direction' }).textContent).toMatch(/front plane/i));
  await userEvent.clear(within(dialog).getByRole('textbox', { name: 'How many' }));
  await userEvent.type(within(dialog).getByRole('textbox', { name: 'How many' }), '3');
  await userEvent.clear(within(dialog).getByRole('textbox', { name: /Spacing/ }));
  await userEvent.type(within(dialog).getByRole('textbox', { name: /Spacing/ }), '20');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() =>
    expect(latest().parts[0]!.copies?.map(copy => copy.placement?.position)).toEqual([
      [0, -20, 0],
      [0, -40, 0],
    ])
  );
  expect(latest().parts[0]!.pattern?.direction).toEqual({ along: { plane: 'front' } });
});

it('copies a part by a distance along a plane picked for the direction, as the reference’s Translate by distance', async () => {
  const { latest } = await studio();
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Transform/));
  const dialog = await screen.findByRole('dialog', { name: /^Transform/ });
  await pickFirstPart();
  await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Copy part' }));
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Transform type' }), 'distance');
  // The Direction box waits for a plane or face; one from the feature list fills it.
  await userEvent.click(within(dialog).getByRole('button', { name: 'Direction' }));
  const features = screen.getByRole('region', { name: 'Features' });
  await userEvent.click(within(within(features).getByRole('list', { name: 'Default geometry' })).getByRole('button', { name: /Front/ }));
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Direction' }).textContent).toMatch(/front plane/i));
  const distance = within(dialog).getByRole('textbox', { name: 'Distance' });
  await userEvent.clear(distance);
  await userEvent.type(distance, '30');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[0]!.copies?.[0]?.along).toMatchObject({ along: { plane: 'front' }, distance: 30 }));
  // The front plane faces -Y, so the copy sits 30 mm that way.
  expect(latest().parts[0]!.copies![0]!.offset!.position).toEqual([0, -30, 0]);
  // Switched to X, Y and Z, it no longer follows the plane.
  fireEvent.contextMenu(within(features).getByRole('button', { name: /^Transform \d/ }));
  await userEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Edit…' }));
  const again = await screen.findByRole('dialog', { name: /^Transform/ });
  await userEvent.selectOptions(within(again).getByRole('combobox', { name: 'Transform type' }), 'xyz');
  await userEvent.click(within(again).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[0]!.copies![0]!.along).toBeUndefined());
});

it('moves a part so a corner of it lands on a corner of another, by mate connectors', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  const base = source.parts[0]!;
  source.parts.push({
    ...createPlateDocument({ width: 40, height: 40 }).parts[0]!,
    id: 'boss',
    name: 'Boss',
    drawnOn: { on: { partId: base.id, face: 'top' }, offset: 0 },
  });
  const { latest } = await studio(source);
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  const click = (partId: string, point: [number, number, number], normal: [number, number, number] = [0, 0, 1]) => {
    const { instanceIds, onSelect } = props();
    const index = instanceIds!.indexOf(partId);
    act(() => onSelect!(partId, index, { partId, index, point, normal }));
  };
  // The 3D view loads lazily, which can take a while.
  await waitFor(() => expect(props().instanceIds).toContain('boss'), { timeout: 10_000 });
  const panel = screen.getByRole('region', { name: 'Parts panel' });
  await userEvent.click(within(panel).getByRole('button', { name: /^▱?\s*Boss/ }));
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Transform/));
  const dialog = await screen.findByRole('dialog', { name: /^Transform \d/ });
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Transform type' }), 'mate');
  // The first connector has to be on the part itself.
  await userEvent.click(within(dialog).getByRole('button', { name: 'Mate connector' }));
  click(base.id, [5, 5, 18]);
  await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toMatch(/on Boss itself/));
  await userEvent.click(within(dialog).getByRole('button', { name: 'Mate connector' }));
  // The boss's underside corner onto the base's top corner: the faces already meet, so it only moves.
  click('boss', [40, 40, 18], [0, 0, -1]);
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Mate connector' }).textContent).toMatch(/Boss at 40, 40, 18/));
  await userEvent.click(within(dialog).getByRole('button', { name: 'Mate connector to move to' }));
  click(base.id, [200, 100, 18]);
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[1]!.moved).toEqual({ by: [160, 60, 0] }));
  // Its top onto the base's top turns it over first, about the point picked.
  const features = screen.getByRole('region', { name: 'Features' });
  await userEvent.dblClick(within(features).getByRole('button', { name: /^Transform 1/ }));
  const again = await screen.findByRole('dialog', { name: /^Transform \d/ });
  await userEvent.selectOptions(within(again).getByRole('combobox', { name: 'Transform type' }), 'mate');
  await userEvent.click(within(again).getByRole('button', { name: 'Mate connector' }));
  // Picked where the move put it, at the base's corner.
  click('boss', [200, 100, 36]);
  await userEvent.click(within(again).getByRole('button', { name: 'Mate connector to move to' }));
  click(base.id, [0, 0, 18]);
  await userEvent.click(within(again).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[1]!.moved).toMatchObject({ by: [-40, -40, -18], turn: { about: [40, 40, 36], degrees: 180 } }));
});

it('mates a part moved by a distance from where it’s drawn, not from where the distance put it', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  const base = source.parts[0]!;
  source.parts.push({
    ...createPlateDocument({ width: 40, height: 40 }).parts[0]!,
    id: 'boss',
    name: 'Boss',
    drawnOn: { on: { partId: base.id, face: 'top' }, offset: 0 },
    moved: { along: { plane: 'top' }, distance: 10 },
  });
  const { latest } = await studio(source);
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  await waitFor(() => expect(props().instanceIds?.length).toBeGreaterThan(0), { timeout: 10_000 });
  const click = (partId: string, point: [number, number, number], normal: [number, number, number]) => {
    const { instanceIds, onSelect } = props();
    const index = instanceIds!.indexOf(partId);
    act(() => onSelect!(partId, index, { partId, index, point, normal }));
  };
  const features = await screen.findByRole('region', { name: 'Features' });
  await userEvent.dblClick(within(features).getByRole('button', { name: /^Transform 1/ }));
  const dialog = await screen.findByRole('dialog', { name: /^Transform \d/ });
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Transform type' }), 'mate');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Mate connector' }));
  // Its underside, lifted 10 mm off the base.
  click('boss', [40, 40, 28], [0, 0, -1]);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Mate connector to move to' }));
  click(base.id, [200, 100, 18], [0, 0, 1]);
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[1]!.moved).toEqual({ by: [160, 60, 0] }));
});

it('copies a part along a line from one picked point to another, as Translate by line', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  source.parts[0]!.drawnOn = { on: { plane: 'top' }, offset: 0 };
  const { latest } = await studio(source);
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  await waitFor(() => expect(props().instanceIds?.length).toBeGreaterThan(0), { timeout: 10_000 });
  const part = latest().parts[0]!;
  const click = (point: [number, number, number]) => {
    const { instanceIds, onSelect } = props();
    const index = instanceIds!.indexOf(part.id);
    act(() => onSelect!(part.id, index, { partId: part.id, index, point, normal: [0, 0, 1] }));
  };
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Transform/));
  const dialog = await screen.findByRole('dialog', { name: /^Transform/ });
  await pickFirstPart();
  await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Copy part' }));
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Transform type' }), 'line');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  expect(within(dialog).getByRole('alert').textContent).toMatch(/Pick an edge for the line, or two points/);
  // Along the plate's long edge, by its length.
  await userEvent.click(within(dialog).getByRole('button', { name: 'Line start' }));
  click([0, 0, 18]);
  // The end picked near an edge, after the start, is still just a point: the diagonal, not the edge.
  await userEvent.click(within(dialog).getByRole('button', { name: 'Line end' }));
  {
    const { instanceIds, onSelect } = props();
    const index = instanceIds!.indexOf(part.id);
    act(() =>
      onSelect!(part.id, index, {
        partId: part.id,
        index,
        point: [200, 0, 18],
        normal: [0, 0, 1],
        edge: { a: [200, 0, 18], b: [200, 100, 18] },
      })
    );
  }
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[0]!.copies?.[0]?.offset?.position).toEqual([200, 0, 0]));
});

it('moves a part along an edge picked for the line, and turns it about an edge picked for the axis', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  source.parts[0]!.drawnOn = { on: { plane: 'top' }, offset: 0 };
  const { latest } = await studio(source);
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  await waitFor(() => expect(props().instanceIds?.length).toBeGreaterThan(0), { timeout: 10_000 });
  const part = latest().parts[0]!;
  // A click near the plate's front top edge picks that edge, end to end.
  const clickEdge = () => {
    const { instanceIds, onSelect } = props();
    const index = instanceIds!.indexOf(part.id);
    act(() =>
      onSelect!(part.id, index, { partId: part.id, index, point: [80, 0, 18], normal: [0, 0, 1], edge: { a: [0, 0, 18], b: [200, 0, 18] } })
    );
  };
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Transform/));
  let dialog = await screen.findByRole('dialog', { name: /^Transform/ });
  await pickFirstPart();
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Transform type' }), 'line');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Line start' }));
  clickEdge();
  await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Line start' }).textContent).toMatch(/Edge of Plate, 200 mm/));
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[0]!.moved).toEqual({ by: [200, 0, 0] }));
  // Rotate about the same edge, changing that Transform step.
  const features = screen.getByRole('region', { name: 'Features' });
  await userEvent.dblClick(within(features).getByRole('button', { name: /^Transform 1/ }));
  dialog = await screen.findByRole('dialog', { name: /^Transform/ });
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Transform type' }), 'rotate');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Axis' }));
  clickEdge();
  const angle = within(dialog).getByRole('textbox', { name: 'Angle' });
  await userEvent.clear(angle);
  await userEvent.type(angle, '90');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  // The edge was picked where the move put it, so it's taken back by the move: from x = -200 to 0.
  await waitFor(() =>
    expect(latest().parts[0]!.moved).toEqual({ by: [0, 0, 0], turn: { about: [-200, 0, 18], axis: [1, 0, 0], degrees: 90 } })
  );
});

it('rotates a part about the line out of a face picked for the axis', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  source.parts[0]!.drawnOn = { on: { plane: 'top' }, offset: 0 };
  const { latest } = await studio(source);
  const props = () => vi.mocked(ModelViewport).mock.calls.at(-1)![0];
  await waitFor(() => expect(props().instanceIds?.length).toBeGreaterThan(0), { timeout: 10_000 });
  const part = latest().parts[0]!;
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Transform/));
  const dialog = await screen.findByRole('dialog', { name: /^Transform/ });
  await pickFirstPart();
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Transform type' }), 'rotate');
  // Without an axis it says what to pick.
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  expect(within(dialog).getByRole('alert').textContent).toMatch(/Pick an edge for the axis, or a face/);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Axis' }));
  const { instanceIds, onSelect } = props();
  const index = instanceIds!.indexOf(part.id);
  act(() => onSelect!(part.id, index, { partId: part.id, index, point: [0, 0, 18], normal: [0, 0, 1] }));
  const angle = within(dialog).getByRole('textbox', { name: 'Angle' });
  await userEvent.clear(angle);
  await userEvent.type(angle, '90');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() =>
    expect(latest().parts[0]!.moved).toEqual({ by: [0, 0, 0], turn: { about: [0, 0, 18], axis: [0, 0, 1], degrees: 90 } })
  );
});

it('suppresses an extrude from the feature list, and rolls the design back with the bar', async () => {
  const { latest } = await studio();
  const features = await screen.findByRole('region', { name: 'Features' });
  const parts = screen.getByRole('region', { name: 'Parts panel' });
  // Suppressed, the extrude is struck through and its part is gone from the parts, as in the reference.
  fireEvent.contextMenu(within(features).getByRole('button', { name: /Extrude · Plate/ }));
  await userEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Suppress' }));
  await waitFor(() => expect(latest().parts[0]!.suppressed).toBe(true));
  expect(
    within(features)
      .getByRole('button', { name: /Extrude · Plate/ })
      .closest('li')!.className
  ).toMatch(/cad-feature-suppressed/);
  expect(within(parts).queryByText('Plate')).toBeNull();
  fireEvent.contextMenu(within(features).getByRole('button', { name: /Extrude · Plate/ }));
  await userEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Unsuppress' }));
  await waitFor(() => expect(latest().parts[0]!.suppressed).toBeUndefined());
  expect(within(parts).getByText('Plate')).toBeDefined();
  // Roll to here puts the bar after the sketch: the extrude after it is greyed out.
  fireEvent.contextMenu(within(features).getByRole('button', { name: /Sketch · Plate/ }));
  await userEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Roll to here' }));
  await waitFor(() =>
    expect(
      within(features)
        .getByRole('button', { name: /Extrude · Plate/ })
        .closest('li')!.className
    ).toMatch(/cad-feature-rolled-back/)
  );
  // A greyed step's menu offers Roll to end, found by the step itself even after the list re-renders.
  fireEvent.contextMenu(within(features).getByRole('button', { name: /Extrude · Plate/ }));
  expect(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Roll to end' })).toBeDefined();
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  // The bar steps down with the arrow keys, back to the end.
  const bar = within(features).getByRole('separator', { name: 'Shown up to here' });
  bar.focus();
  await userEvent.keyboard('{ArrowDown}');
  await waitFor(() =>
    expect(
      within(features)
        .getByRole('button', { name: /Extrude · Plate/ })
        .closest('li')!.className
    ).not.toMatch(/cad-feature-rolled-back/)
  );
});

it('saves a picked-direction distance expression and removes it when replaced by a number', async () => {
  const source = createPlateDocument({ width: 200, height: 100 });
  source.variables = [{ id: 'gap-variable', name: 'gap', expression: '30mm' }];
  const { latest } = await studio(source);
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' });
  await userEvent.click(await studioCommand(/Transform/));
  let dialog = await screen.findByRole('dialog', { name: /^Transform/ });
  await pickFirstPart();
  await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Copy part' }));
  await userEvent.selectOptions(within(dialog).getByRole('combobox', { name: 'Transform type' }), 'distance');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Direction' }));
  const features = screen.getByRole('region', { name: 'Features' });
  await userEvent.click(within(within(features).getByRole('list', { name: 'Default geometry' })).getByRole('button', { name: /Front/ }));
  const distance = within(dialog).getByRole('textbox', { name: 'Distance' });
  await userEvent.clear(distance);
  await userEvent.type(distance, '#gap');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[0]!.copies?.[0]?.along).toMatchObject({ distance: 30, distanceExpression: '#gap' }));
  await userEvent.dblClick(within(features).getByRole('button', { name: /^Transform 1/ }));
  dialog = await screen.findByRole('dialog', { name: /^Transform/ });
  expect(within(dialog).getByRole('textbox', { name: 'Distance' })).toHaveValue('#gap');
  await userEvent.clear(within(dialog).getByRole('textbox', { name: 'Distance' }));
  await userEvent.type(within(dialog).getByRole('textbox', { name: 'Distance' }), '40');
  await userEvent.click(within(dialog).getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(latest().parts[0]!.copies?.[0]?.along?.distance).toBe(40));
  expect(latest().parts[0]!.copies![0]!.along).not.toHaveProperty('distanceExpression');
});

it('reorders parts by dragging a step onto another in the feature list', async () => {
  const [a, b] = [
    { ...createPlateDocument({ width: 100, height: 50 }).parts[0]!, name: 'A' },
    { ...createPlateDocument({ width: 80, height: 40 }).parts[0]!, name: 'B' },
  ];
  const source: CadDocument = { ...createCadDocument(), parts: [a, b] };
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
  const dragged = within(features).getByRole('button', { name: /Extrude · B/ });
  const onto = within(features)
    .getByRole('button', { name: /Sketch · A/ })
    .closest('li')!;
  const dataTransfer = new DataTransfer();
  const drag = (target: Element, type: string) =>
    target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }));
  drag(dragged, 'dragstart');
  drag(onto, 'dragover');
  drag(onto, 'drop');
  await waitFor(() => expect(latest().parts.map(part => part.name)).toEqual(['B', 'A']));
});
