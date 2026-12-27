import { addPoint, createCadDocument, createCadPart, createPlateDocument, type CadDocument } from '@wbcnc/cad';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CadEditor } from './CadEditor';
import { endCadSession } from '@wbcnc/cad-editor/session';
import { solveCadDocument } from './solveCad';

const ids: string[] = [];
afterEach(() => {
  cleanup();
  ids.forEach(endCadSession);
  ids.length = 0;
});
async function setup() {
  const doc = createCadDocument();
  doc.parts.push(createCadPart());
  for (const point of [
    { x: 60, y: 60 },
    { x: 160, y: 90 },
  ])
    doc.parts[0]!.sketch = addPoint(doc.parts[0]!.sketch, point);
  ids.push(doc.id);
  const change = vi.fn<(d: CadDocument) => void>();
  render(
    <div style={{ height: 700 }}>
      <CadEditor document={doc} onDraftChange={change} onFinish={() => {}} onCancel={() => {}} />
    </div>
  );
  const canvas = screen.getByTestId('cad-canvas') as unknown as SVGSVGElement;
  vi.spyOn(canvas, 'setPointerCapture').mockImplementation(() => {});
  await waitFor(() => expect(screen.queryByText(/^Checking sketch/)).toBeNull(), { timeout: 20000 });
  return { latest: () => change.mock.calls.at(-1)?.[0].parts[0]!.sketch ?? doc.parts[0]!.sketch };
}
const key = (key: string, extra = {}) => fireEvent.keyDown(screen.getByTestId('cad-canvas'), { key, ...extra });
function pick(x: number, y: number) {
  const canvas = screen.getByTestId('cad-canvas') as unknown as SVGSVGElement;
  const p = new DOMPoint(x, -y).matrixTransform(canvas.getScreenCTM()!);
  const event = { clientX: p.x, clientY: p.y, pointerId: 1, button: 0 };
  fireEvent.pointerDown(canvas, event);
  fireEvent.pointerUp(canvas, event);
}
const constraints = () => screen.getByRole('button', { name: 'Constraints' });
const fixedAt = (sketch: ReturnType<Awaited<ReturnType<typeof setup>>['latest']>, x: number) =>
  sketch.entities.some(e => e.type === 'point' && e.x === x && e.fixed);

it('starts Fix with nothing selected, fixes each point clicked, and stays on until Escape', async () => {
  const { latest } = await setup();
  key('J', { shiftKey: true });
  expect(constraints().getAttribute('aria-pressed')).toBe('true');
  pick(60, 60);
  await waitFor(() => expect(fixedAt(latest(), 60)).toBe(true));
  pick(160, 90);
  await waitFor(() => expect(fixedAt(latest(), 160)).toBe(true));
  expect(constraints().getAttribute('aria-pressed')).toBe('true');
  // A second click on a fixed point unfixes it.
  pick(60, 60);
  await waitFor(() => expect(fixedAt(latest(), 60)).toBe(false));
  key('Escape');
  expect(constraints().getAttribute('aria-pressed')).toBe('false');
});

it('starts the Normal, Pierce and Curvature tools on Shift+K, Shift+G and Shift+U with nothing selected', async () => {
  await setup();
  for (const [letter, name] of [
    ['K', 'Normal'],
    ['G', 'Pierce'],
    ['U', 'Curvature'],
  ] as const) {
    key(letter, { shiftKey: true });
    expect(screen.getByRole('button', { name: 'Select (Esc)' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: 'Constraints' }).getAttribute('aria-pressed')).toBe('true');
    expect(
      screen.getByText(
        new RegExp(name === 'Normal' ? 'make them normal' : name === 'Pierce' ? 'crosses the sketch plane' : 'match their curvature')
      )
    ).toBeDefined();
    key('Escape');
    expect(screen.getByRole('button', { name: 'Select (Esc)' }).getAttribute('aria-pressed')).toBe('true');
  }
});

it('lists the sketch shortcuts on ?, and closes the list with Escape', async () => {
  await setup();
  key('?', { shiftKey: true });
  const list = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
  const tools = within(list).getByRole('region', { name: 'Sketch tools' });
  expect(within(tools).getByText('Corner rectangle')).toBeDefined();
  expect(within(tools).getByText('G')).toBeDefined();
  expect(within(within(list).getByRole('region', { name: 'Constraints' })).getByText('Shift+J')).toBeDefined();
  fireEvent.keyDown(list, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).toBeNull());
  expect(screen.getByRole('button', { name: 'Select (Esc)' }).getAttribute('aria-pressed')).toBe('true');
});

it('pierces a 3D plane-crossing edge onto a sketch point in Pierce mode without touching Use pickedEdges', async () => {
  const source = createPlateDocument({ width: 80, height: 40, thickness: 18 }).parts[0]!;
  source.name = 'Source';
  source.placement = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
  const target = createCadPart('Target');
  target.drawnOn = { on: { plane: 'top' }, offset: 9 };
  target.extrude = false;
  target.sketch = addPoint(target.sketch, { x: 20, y: 20 });
  const ptId = target.sketch.entities.at(-1)!.id;
  const doc = (await solveCadDocument({ ...createCadDocument(), parts: [source, target] })).document;
  ids.push(doc.id);
  const change = vi.fn<(d: CadDocument) => void>();
  render(
    <div style={{ height: 700, display: 'flex' }}>
      <CadEditor document={doc} startIn3D onDraftChange={change} onFinish={() => {}} onCancel={() => {}} />
    </div>
  );
  await screen.findByTestId('workspace-3d', {}, { timeout: 20_000 });
  await waitFor(() => expect(window.document.querySelector('.cad-editor')).toHaveAttribute('aria-busy', 'false'), { timeout: 20_000 });
  fireEvent.dblClick(within(screen.getByRole('region', { name: 'Features' })).getByRole('button', { name: 'Sketch · Target' }));
  await screen.findByRole('dialog', { name: 'Sketch · Target' });
  const canvas = screen.getByTestId('cad-canvas') as unknown as SVGSVGElement;
  vi.spyOn(canvas, 'setPointerCapture').mockImplementation(() => {});
  await waitFor(() => expect(screen.queryByText(/^Checking sketch/)).toBeNull(), { timeout: 20_000 });

  // Turn on Pierce mode via Shift+G: piercing markers appear
  key('G', { shiftKey: true });
  await waitFor(() => expect(window.document.querySelectorAll('[data-part-pierce-edge]').length).toBeGreaterThanOrEqual(4), {
    timeout: 10_000,
  });

  // Click the piercing edge at (80, 40) first, verify pressing 'u' does not trigger Use, then click the sketch point
  const pierceTarget = [...window.document.querySelectorAll<SVGGElement>('[data-part-pierce-edge]')].find(el => {
    const circle = el.querySelector('circle');
    return Number(circle?.getAttribute('cx')) === 80 && Number(circle?.getAttribute('cy')) === -40;
  })!;
  expect(pierceTarget).toBeDefined();
  const hitCircle = pierceTarget.querySelector('circle')!;
  const rect = hitCircle.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  fireEvent.pointerDown(hitCircle, { clientX: cx, clientY: cy, pointerId: 1, button: 0 });
  fireEvent.pointerUp(hitCircle, { clientX: cx, clientY: cy, pointerId: 1, button: 0 });
  await waitFor(() => expect(screen.getByText(/Select a sketch point to pierce with this edge/)).toBeDefined());

  // Sketch point at (20, 20)
  pick(20, 20);
  const latest = () => change.mock.calls.at(-1)?.[0] ?? doc;
  await waitFor(() => {
    const pt = latest()
      .parts.find(p => p.id === target.id)!
      .sketch.entities.find(e => e.id === ptId);
    expect(pt?.type === 'point' && pt.used?.pierce).toBeTruthy();
  });
  const boundPt = latest()
    .parts.find(p => p.id === target.id)!
    .sketch.entities.find(e => e.id === ptId)!;
  if (boundPt.type !== 'point') throw Error();
  expect(boundPt).toMatchObject({ x: 80, y: 40, fixed: true });
  expect(boundPt.used?.pierce?.a.partId).toBe(source.id);

  // Escape exits pierce mode cleanly and leaves no pending pierce edge in Use pickedEdges
  key('Escape');
  expect(window.document.querySelectorAll('[data-part-pierce-edge]').length).toBe(0);
  key('u');
  expect(screen.getByText(/Use: click the edges or vertices/)).toBeDefined();
}, 40_000);
