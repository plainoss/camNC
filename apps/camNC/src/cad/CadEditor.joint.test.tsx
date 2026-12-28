import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { createCadDocument, createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { endCadSession } from '@wbcnc/cad-editor/session';
import { afterEach, expect, it, vi } from 'vitest';
import { CadEditor } from './CadEditor';
import { solveCadDocument } from './solveCad';
import { studioCommand } from './studioToolbarTesting';

vi.mock('@/viewport/ModelViewport', () => import('./mockModelViewport'));

let session: string | undefined;
afterEach(() => {
  cleanup();
  if (session) endCadSession(session);
  session = undefined;
});

/** A shelf lying flat whose end meets an upright side's face. */
function shelfAndSide(): CadDocument {
  const plate = (name: string, width: number, position: [number, number, number], rotation: [number, number, number, number]) => ({
    ...createPlateDocument({ width, height: 200, thickness: 18 }).parts[0]!,
    name,
    placement: { position, rotation },
  });
  return {
    ...createCadDocument(),
    parts: [plate('Shelf', 300, [0, 0, 100], [0, 0, 0, 1]), plate('Side', 400, [300, 0, 400], [0, Math.SQRT1_2, 0, Math.SQRT1_2])],
  };
}

it('joins a shelf to a side from the Joint command: tabs on the shelf, slots through the side, then edits it', async () => {
  const source = (await solveCadDocument(shelfAndSide())).document;
  session = source.id;
  const changed = vi.fn<(document: CadDocument) => void>();
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={changed} onFinish={() => {}} onCancel={() => {}} />
    </div>
  );
  const latest = () => changed.mock.calls.at(-1)?.[0] ?? source;
  await screen.findByTestId('workspace-3d', {}, { timeout: 20_000 });
  await waitFor(() => expect(document.querySelector('.cad-editor')).toHaveAttribute('aria-busy', 'false'), { timeout: 20_000 });
  await userEvent.click(await studioCommand(/^Joint/));
  const dialog = await screen.findByRole('dialog', { name: 'Joint' });
  const parts = within(screen.getByRole('list', { name: 'Parts' }));
  // The part selected when the command starts is the tenon part already; otherwise it's picked first.
  const tenons = within(dialog).getByRole('group', { name: 'Tenon parts' });
  if (!within(tenons).queryByText('Shelf')) {
    await userEvent.click(tenons);
    await userEvent.click(parts.getByRole('button', { name: 'Shelf' }));
  }
  await waitFor(() => expect(within(tenons).getByText('Shelf')).toBeDefined());
  await userEvent.click(within(dialog).getByRole('group', { name: 'Mortise parts' }));
  await userEvent.click(parts.getByRole('button', { name: 'Side' }));
  await waitFor(() => expect(within(within(dialog).getByRole('group', { name: 'Mortise parts' })).getByText('Side')).toBeDefined());
  expect(within(dialog).getByRole('combobox', { name: 'Joint style' })).toHaveValue('tabs');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Join' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Joint' })).toBeNull());
  await waitFor(() => expect(latest().partCuts).toHaveLength(1));
  const step = latest().partCuts![0]!;
  expect(step).toMatchObject({ joint: { style: 'tabs' }, clearance: 0.1 });
  const solved = await solveCadDocument(latest());
  const side = solved.parts.find(part => part.name === 'Side')!;
  expect(side.cuts?.filter(cut => cut.through)).toHaveLength(2);

  await userEvent.dblClick(within(screen.getByRole('region', { name: 'Features' })).getByRole('button', { name: /^Joint 1/ }));
  const again = await screen.findByRole('dialog', { name: 'Joint' });
  await userEvent.selectOptions(within(again).getByRole('combobox', { name: 'Joint style' }), 'housed');
  await userEvent.click(within(again).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(latest().partCuts![0]!.joint).toEqual({ style: 'housed' }));
  expect(latest().partCuts).toHaveLength(1);
}, 60_000);
