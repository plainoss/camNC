import { createPlateDocument } from '@wbcnc/cad';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { afterEach, expect, it, vi } from 'vitest';
import { CadEditor } from './CadEditor';
import { endCadSession } from '@wbcnc/cad-editor/session';

vi.mock('@/viewport/ModelViewport', () => import('./mockModelViewport'));

const sessions: string[] = [];
afterEach(() => {
  cleanup();
  sessions.splice(0).forEach(endCadSession);
});

async function studio() {
  const source = createPlateDocument({ width: 200, height: 100 });
  sessions.push(source.id);
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={() => {}} onFinish={async () => {}} onCancel={() => {}} />
    </div>
  );
  await waitFor(() => expect(document.querySelector('.cad-editor')!.getAttribute('aria-busy')).toBe('false'), { timeout: 20_000 });
  return screen.getByRole('group', { name: 'Part Studio features' });
}

it('does not run the editor shortcut of a key typed in the More menu', async () => {
  const features = await studio();
  await userEvent.click(within(features).getByRole('button', { name: /^More/ }));
  await screen.findByRole('menu');
  // Shift+S starts a sketch in the studio; inside the menu it is only typeahead.
  await userEvent.keyboard('{Shift>}S{/Shift}');
  expect(screen.queryByRole('dialog', { name: /^Sketch/ })).toBeNull();
  expect(screen.getByRole('menu')).toBeTruthy();
});

it('does not hand the editor a key pressed on the page while the More menu is open', async () => {
  const features = await studio();
  await userEvent.click(within(features).getByRole('button', { name: /^More/ }));
  const menu = await screen.findByRole('menu');
  // Focus slipping to the page would otherwise send the key to the editor's shortcuts.
  (document.activeElement as HTMLElement | null)?.blur();
  expect(document.activeElement).toBe(document.body);
  await userEvent.keyboard('{Shift>}S{/Shift}');
  expect(screen.queryByRole('dialog', { name: /^Sketch/ })).toBeNull();
  expect(menu.isConnected).toBe(true);
});
