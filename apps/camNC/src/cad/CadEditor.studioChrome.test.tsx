import { createCadDocument, createCadPart, createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { afterEach, expect, it, vi } from 'vitest';
import { endCadSession } from '@wbcnc/cad-editor/session';
import { settled } from '@/test/settled';
import { CadEditor } from './CadEditor';
import { closeStudioMenu, studioCommand } from './studioToolbarTesting';

vi.mock('@/viewport/ModelViewport', () => import('./mockModelViewport'));

const sessions: string[] = [];
afterEach(() => {
  cleanup();
  sessions.splice(0).forEach(endCadSession);
});

async function studio(source: CadDocument) {
  sessions.push(source.id);
  const onCancel = vi.fn();
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={() => {}} onFinish={() => {}} onCancel={onCancel} />
    </div>
  );
  await screen.findByRole('toolbar', { name: 'Part Studio toolbar' }, { timeout: 20_000 });
  await settled({ timeout: 20_000 });
  return { onCancel };
}

const toolbar = () => within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' }));

it('says how the 3D view turns and pans in its footer', async () => {
  await studio(createPlateDocument());
  expect(screen.getByText('Scroll to zoom · right-drag to turn · middle-drag to pan')).toBeDefined();
}, 30_000);

it('keeps Close design waiting while a step’s dialog is open, and asks before discarding changes', async () => {
  const { onCancel } = await studio(createPlateDocument());
  const close = toolbar().getByRole('button', { name: 'Close design' });
  expect(close).toBeEnabled();
  await userEvent.click(await studioCommand(/^Plane/));
  const dialog = await screen.findByRole('dialog', { name: /^Plane \d/ });
  expect(close).toBeDisabled();
  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(close).toBeEnabled());
  // Nothing changed yet: closing doesn't ask.
  await userEvent.click(await studioCommand('Variable'));
  const variable = await screen.findByRole('dialog', { name: /^#\? = / });
  await userEvent.type(within(variable).getByRole('textbox', { name: /Name/ }), 'gap');
  await userEvent.click(within(variable).getByRole('button', { name: 'OK' }));
  await settled({ timeout: 20_000 });
  await closeStudioMenu();
  await userEvent.click(close);
  const ask = await screen.findByRole('alertdialog', { name: 'Close this design?' });
  expect(onCancel).not.toHaveBeenCalled();
  await userEvent.click(within(ask).getByRole('button', { name: 'Discard changes' }));
  await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
}, 40_000);

it('closes an unchanged design without asking', async () => {
  const { onCancel } = await studio(createPlateDocument());
  await userEvent.click(toolbar().getByRole('button', { name: 'Close design' }));
  await waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
  expect(screen.queryByRole('alertdialog')).toBeNull();
}, 30_000);

it('selects a part right-clicked in the Parts list, as a feature right-clicked is', async () => {
  const source = createPlateDocument();
  const second = structuredClone(source.parts[0]!);
  second.id = 'second-part';
  second.name = 'Shelf';
  source.parts.push(second);
  await studio(source);
  const parts = screen.getByRole('region', { name: 'Parts panel' });
  const shelf = within(parts).getByRole('button', { name: /^Shelf$/ });
  expect(shelf).toHaveAttribute('aria-pressed', 'false');
  fireEvent.contextMenu(shelf);
  expect(screen.getByRole('menu', { name: 'Shelf actions' })).toBeDefined();
  await waitFor(() => expect(within(parts).getByRole('button', { name: /^Shelf$/ })).toHaveAttribute('aria-pressed', 'true'));
}, 30_000);

it('finds tools that need something first in a new design, greyed with why', async () => {
  const source = createCadDocument();
  source.parts.push(createCadPart());
  await studio(source);
  await userEvent.keyboard('{Alt>}c{/Alt}');
  const input = await screen.findByRole('combobox', { name: 'Search tools' });
  await userEvent.fill(input, 'ext');
  const extrude = screen.getByRole('option', { name: 'Extrude' });
  expect(extrude).toHaveAttribute('aria-disabled', 'true');
  expect(extrude.title).toBeTruthy();
  await userEvent.keyboard('{Enter}');
  // Enter on it opens nothing, and the search stays open.
  expect(screen.queryByRole('dialog', { name: /^Extrude/ })).toBeNull();
  expect(screen.getByRole('combobox', { name: 'Search tools' })).toBeDefined();
}, 30_000);
