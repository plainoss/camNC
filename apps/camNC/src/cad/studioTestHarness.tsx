/* eslint-disable react-refresh/only-export-components -- Shared browser test harness. */
import { createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { endCadSession } from '@wbcnc/cad-editor/session';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { afterEach, beforeAll, vi } from 'vitest';
import { settled } from '@/test/settled';
import { CadEditor } from './CadEditor';
import { solveCadDocument } from './solveCad';

const sessions: string[] = [];

export function trackStudioSession(id: string) {
  sessions.push(id);
}

/** Pre-load lazy studio views and WASM solver once per test file and clean up sessions after each test. */
export function registerStudioTestHarness() {
  beforeAll(async () => {
    await Promise.all([import('./WorkspaceView'), import('./SketchBackdrop'), import('./PartView3D'), import('./FaceSketchBackdrop')]);
    await solveCadDocument(createPlateDocument({ width: 200, height: 100 }));
  }, 60_000);

  afterEach(() => {
    cleanup();
    sessions.splice(0).forEach(endCadSession);
  });
}

/** Opens a part's extrude from its step in the feature list, as the reference edits a feature. */
export const editExtrude = async (part: string) =>
  userEvent.dblClick(
    within(await screen.findByRole('region', { name: 'Features' })).getByRole('button', { name: new RegExp(`Extrude · ${part}`) })
  );

export async function studio(source = createPlateDocument({ width: 200, height: 100 })) {
  sessions.push(source.id);
  const change = vi.fn<(document: CadDocument) => void>();
  const finish = vi.fn<(document: CadDocument) => Promise<void>>(async () => {});
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={source} startIn3D onDraftChange={change} onFinish={finish} onCancel={() => {}} />
    </div>
  );
  await settled();
  const latest = () => change.mock.calls.at(-1)?.[0] ?? source;
  return { latest, finish };
}

export async function newStudioSketch() {
  const result = await studio();
  await userEvent.click(within(screen.getByRole('toolbar', { name: 'Part Studio toolbar' })).getByRole('button', { name: /Sketch/ }));
  await userEvent.click(within(screen.getByRole('list', { name: 'Default geometry' })).getByRole('button', { name: /Top/ }));
  const dialog = await screen.findByRole('dialog', { name: /^Sketch( · | \d)/ });
  await settled();
  const canvas = screen.getByTestId('cad-canvas') as unknown as SVGSVGElement;
  vi.spyOn(canvas, 'setPointerCapture').mockImplementation(() => {});
  return { ...result, dialog, canvas };
}

export async function drawStudioLine(canvas: SVGSVGElement) {
  fireEvent.keyDown(canvas, { key: 'l' });
  for (const [x, y] of [
    [20, 20],
    [80, 40],
  ]) {
    const at = new DOMPoint(x, -y).matrixTransform(canvas.getScreenCTM()!);
    fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: at.x, clientY: at.y });
    fireEvent.pointerUp(canvas, { button: 0, pointerId: 1, clientX: at.x, clientY: at.y });
  }
  fireEvent.keyDown(canvas, { key: 'Escape' });
  await settled();
}

export async function blankSketchMenu(canvas: SVGSVGElement) {
  const box = canvas.getBoundingClientRect();
  const position = { clientX: box.right - 30, clientY: box.bottom - 30, button: 2, pointerId: 1 };
  fireEvent.pointerDown(canvas, position);
  fireEvent.pointerUp(canvas, position);
  return screen.findByRole('menu', { name: 'Sketch menu' });
}

/**
 * A new Transform starts with nothing picked, on Translate by line: the part is picked from the Parts list, as a person
 * does, and the type set to X, Y and Z, which these tests start from.
 */
export async function pickFirstPart() {
  const row = screen.getByRole('list', { name: 'Parts' }).querySelector<HTMLButtonElement>('li > button')!;
  await userEvent.click(row);
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Transform type' }), 'xyz');
}
