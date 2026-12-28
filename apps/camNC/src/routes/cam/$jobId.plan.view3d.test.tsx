import { createJob } from '@/cam/jobDb';
import { usePlan3dView } from '@/cam/plan3d/plan3dViewStore';
import { usePlanLayout } from '@/cam/plan/planLayoutStore';
import { HeightmapStamper } from '@/visualize/stockSim/HeightmapStamper';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { page } from '@vitest/browser/context';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentType } from 'react';
import { WebGLRenderTarget } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import stepUrl from '../../../../../packages/cam/test/fixtures/besteckkasten.step?url';
import { wrapCamWorker } from '@/cam/camQueries';
import { Route } from './$jobId.plan';
import { camWorkerCache } from '@/test/camWorkerCache';

const params = vi.hoisted(() => ({ jobId: '' }));

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  useParams: () => params,
  useSearch: () => ({}),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock('@/components/page-header', () => ({ PageHeader: () => null }));

const PlanStep = (Route as unknown as { options: { component: ComponentType } }).options.component;

// Tests open the same models as new jobs: read them and plan each board once for the file.
wrapCamWorker(camWorkerCache);

afterEach(() => {
  cleanup();
  usePlan3dView.setState(usePlan3dView.getInitialState(), true);
  localStorage.removeItem('camnc-plan-3d-view');
  usePlanLayout.setState(usePlanLayout.getInitialState(), true);
  localStorage.removeItem('camnc-plan-layout');
});

/** The accessible description: the text of the elements `aria-describedby` points to. */
const description = (el: Element) =>
  (el.getAttribute('aria-describedby') ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map(id => document.getElementById(id)?.textContent ?? '')
    .join(' ')
    .trim();

const pressed = (group: HTMLElement) =>
  within(group)
    .getAllByRole('button')
    .filter(b => b.getAttribute('aria-pressed') === 'true')
    .map(b => b.textContent);

describe('CAM plan step, 3D view', () => {
  it('draws no frames while nothing changes, and draws again when something does', async () => {
    const draws = vi.spyOn(WebGL2RenderingContext.prototype, 'drawElementsInstanced');
    const bytes = await (await fetch(stepUrl)).arrayBuffer();
    const job = await createJob(new File([bytes], 'besteckkasten.step'));
    params.jobId = job.id;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <PlanStep />
      </QueryClientProvider>
    );
    const view = await screen.findByRole('region', { name: /^3D view of board/ }, { timeout: 90_000 });
    const quiet = () =>
      vi.waitFor(
        async () => {
          const before = draws.mock.calls.length;
          await new Promise(r => setTimeout(r, 1000));
          expect(draws.mock.calls.length).toBe(before);
        },
        { timeout: 30_000, interval: 0 }
      );

    await vi.waitFor(() => expect(draws.mock.calls.length).toBeGreaterThan(0), { timeout: 30_000 });
    await quiet();
    for (const change of [
      () => within(within(view).getByRole('group', { name: 'View' })).getByRole('button', { name: 'Top' }),
      () => within(within(view).getByRole('group', { name: 'Show' })).getByRole('button', { name: 'Compare' }),
      () => within(view).getByRole('button', { name: 'Play' }),
    ]) {
      const before = draws.mock.calls.length;
      fireEvent.click(change());
      await vi.waitFor(() => expect(draws.mock.calls.length).toBeGreaterThan(before), { timeout: 30_000 });
    }
    fireEvent.click(within(view).getByRole('button', { name: 'Pause' }));
    await quiet();
    draws.mockRestore();
  }, 180_000);

  it('shows the board in 3D with its op list beside it, and the toggles switch between result and toolpath', async () => {
    const bytes = await (await fetch(stepUrl)).arrayBuffer();
    const job = await createJob(new File([bytes], 'besteckkasten.step'));
    params.jobId = job.id;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <PlanStep />
      </QueryClientProvider>
    );

    const view = await screen.findByRole('region', { name: /^3D view of board/ }, { timeout: 90_000 });
    expect(view.querySelector('canvas')).toBeTruthy();
    expect(view.dataset.mode).toBe('result');
    // The op list is in the sidebar, beside the view. Identical ops (the through holes of a part) are one row, with a count.
    const sidebar = screen.getByRole('complementary', { name: 'Operations and settings' });
    const list = within(sidebar).getByRole('list', { name: /^Operations for board/ });
    const rows = within(list).getAllByRole('listitem');
    expect(rows.some(r => /×\d/.test(r.textContent!))).toBe(true);
    expect(rows.some(r => r.textContent!.includes('Outline'))).toBe(true);
    expect(within(sidebar).getByText(/smallest bit first, inner features before outlines/)).toBeTruthy();

    // Result: the timeline, with one band per op; selecting an op offers to jump to its start and end.
    const playhead = within(view).getByRole('slider', { name: 'Playhead' });
    expect(Number(playhead.getAttribute('aria-valuenow'))).toBe(Number(playhead.getAttribute('aria-valuemax')));
    const hole = rows.find(r => /×\d/.test(r.textContent!))!;
    const holeName = hole.textContent!.split(' ×')[0];
    const select = within(hole).getAllByRole('button')[0];
    expect(select.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(select);
    // Selected in the list, selected in the view; the row opens with the op's numbers.
    expect(within(view).getByText(`${holeName}: solid where it has cut, a tint where it still cuts`)).toBeTruthy();
    expect(select.getAttribute('aria-expanded')).toBe('true');
    const numbers = hole.querySelector('dl')!;
    const terms = [...numbers.querySelectorAll('dt')].map(t => (t.querySelector('[tabindex]') ?? t).textContent);
    expect(terms).toEqual(['Z from bottom', 'Passes', 'Stepdown', 'Stepover', expect.stringMatching(/^Feed/), 'Time (sim)']);
    const values = [...numbers.querySelectorAll('dd')].map(d => d.textContent!);
    expect(values[0]).toMatch(/^[\d.]+ → -?[\d.]+$/);
    expect(values[1]).toMatch(/^\d+$/);
    // Stepdown and feed are fields right here; beside the stepdown, how deep the passes really are.
    const dds = [...numbers.querySelectorAll('dd')];
    expect(within(dds[2]).getByRole('textbox', { name: 'Stepdown' })).toBeTruthy();
    expect(values[2]).toMatch(/max · passes [\d.]+ mm$/);
    expect(within(dds[4]).getByRole('textbox', { name: 'Feed' })).toBeTruthy();
    expect(values[4]).toMatch(/mm\/min/);
    expect(values[5]).toMatch(/^\d+:\d\d$/);
    // A grouped row says its numbers are each op's; the row itself says its time is the simulated one.
    expect(within(hole).getByText(/^Per op, for each of the \d+ identical ops/)).toBeTruthy();
    expect(hole.textContent).toMatch(/\d+:\d\d sim/);
    expect(description(within(hole).getByText('Stepdown'))).toMatch(/How deep each pass cuts/);
    expect(within(hole).getByText(/apply on Enter, to every ⌀[\d.]+ operation of this job/)).toBeTruthy();
    fireEvent.click(within(hole).getByRole('button', { name: 'Jump to start' }));
    expect(Number(playhead.getAttribute('aria-valuenow'))).toBeLessThan(Number(playhead.getAttribute('aria-valuemax')));
    expect(screen.queryByRole('button', { name: /^Hide / })).toBeNull();

    // The table: the same ops, every op's numbers side by side; a row selects its op, in the list and the view too.
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Table' }));
    const table = within(sidebar).getByRole('table', { name: /^Operations for board/ });
    const tableRows = within(table).getAllByRole('row').slice(1);
    expect(tableRows.length).toBe(rows.length);
    const outline = tableRows.findIndex(r => r.textContent!.includes('Outline'));
    fireEvent.click(within(tableRows[outline]).getAllByRole('cell')[1]);
    expect(within(view).getByText(/Outline.*: solid where it has cut/)).toBeTruthy();
    fireEvent.click(within(sidebar).getByRole('button', { name: 'List' }));
    const opened = within(within(sidebar).getByRole('list', { name: /^Operations for board/ })).getAllByRole('listitem')[outline];
    expect(within(opened).getAllByRole('button')[0].getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(within(sidebar).getByRole('button', { name: 'Show all' }));

    // Every toggle and icon-only button says what it does.
    for (const name of [
      'Result',
      'Compare',
      'Toolpath',
      '3D',
      'Top',
      'Orthographic',
      'See through',
      'Show the whole board',
      'Play',
      'Pause',
    ])
      for (const b of within(view).queryAllByRole('button', { name })) expect(description(b), name).not.toBe('');
    expect(description(within(view).getByRole('combobox', { name: 'Speed' }))).toMatch(/seconds of cutting/);

    // Toolpath: no timeline, an eye per op, rapids can be hidden.
    const show = within(view).getByRole('group', { name: 'Show' });
    expect(pressed(show)).toEqual(['Result']);
    fireEvent.click(within(show).getByRole('button', { name: 'Toolpath' }));
    expect(view.dataset.mode).toBe('toolpath');
    expect(within(view).queryByRole('slider', { name: 'Playhead' })).toBeNull();
    const eyes = within(sidebar).getAllByRole('button', { name: /^Hide / });
    expect(eyes).toHaveLength(rows.length);
    expect(description(eyes[0])).toMatch(/still cut/);
    expect(description(within(view).getByRole('button', { name: 'Rapids' }))).toMatch(/fast moves/);
    fireEvent.click(eyes[0]);
    expect(within(sidebar).getAllByRole('button', { name: /^Show (?!all$)/ })).toHaveLength(1);
    fireEvent.click(within(view).getByRole('button', { name: 'Rapids' }));
    expect(usePlan3dView.getState().showRapids).toBe(false);

    // Toolpath always shows through the board: no See through toggle there.
    expect(within(view).queryByRole('button', { name: 'See through' })).toBeNull();

    // Compare: the cut against the model, with a legend and the timeline; no See through or Rapids.
    fireEvent.click(within(show).getByRole('button', { name: 'Compare' }));
    expect(view.dataset.mode).toBe('compare');
    expect(within(view).getByRole('note', { name: 'Compared to the model' }).textContent).toMatch(
      /As designed.*Material left.*Cut too deep/
    );
    expect(within(view).getByRole('slider', { name: 'Playhead' })).toBeTruthy();
    expect(within(view).queryByRole('button', { name: 'See through' })).toBeNull();
    expect(within(view).queryByRole('button', { name: 'Rapids' })).toBeNull();
    // Back to Toolpath: nothing of Compare is left on.
    fireEvent.click(within(show).getByRole('button', { name: 'Toolpath' }));
    expect(within(view).queryByRole('note', { name: 'Compared to the model' })).toBeNull();

    // Camera: 3D can be orthographic; Top always is, so the toggle is only there in 3D.
    const camera = within(view).getByRole('group', { name: 'View' });
    const ortho = within(view).getByRole('button', { name: 'Orthographic' });
    expect(ortho.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(ortho);
    expect(usePlan3dView.getState().ortho3d).toBe(true);
    fireEvent.click(within(camera).getByRole('button', { name: 'Top' }));
    expect(within(view).queryByRole('button', { name: 'Orthographic' })).toBeNull();

    // Result: See through is its own toggle.
    fireEvent.click(within(show).getByRole('button', { name: 'Result' }));
    fireEvent.click(within(view).getByRole('button', { name: 'See through' }));
    expect(within(view).getByRole('button', { name: 'See through' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(within(show).getByRole('button', { name: 'Toolpath' }));

    // Remembered.
    expect(JSON.parse(localStorage.getItem('camnc-plan-3d-view')!).state).toMatchObject({
      mode: 'toolpath',
      view: 'top',
      seeThrough: true,
      showRapids: false,
    });
  }, 120_000);

  it('preserves the HeightmapStamper instance across Result, Toolpath, Result, and Compare mode toggles', async () => {
    const instances = new Set<HeightmapStamper>();
    let stamps = 0;
    const origUpdate = HeightmapStamper.prototype.update;
    const updateSpy = vi.spyOn(HeightmapStamper.prototype, 'update').mockImplementation(function (
      this: HeightmapStamper,
      renderer,
      playhead
    ) {
      instances.add(this);
      const before = renderer.info.render.calls;
      origUpdate.call(this, renderer, playhead);
      if (renderer.info.render.calls > before) stamps++;
    });
    const disposeSpy = vi.spyOn(HeightmapStamper.prototype, 'dispose');
    const targetDisposeSpy = vi.spyOn(WebGLRenderTarget.prototype, 'dispose');

    try {
      const bytes = await (await fetch(stepUrl)).arrayBuffer();
      const job = await createJob(new File([bytes], 'besteckkasten.step'));
      params.jobId = job.id;
      render(
        <QueryClientProvider client={new QueryClient()}>
          <PlanStep />
        </QueryClientProvider>
      );

      const view = await screen.findByRole('region', { name: /^3D view of board/ }, { timeout: 90_000 });
      await vi.waitFor(() => expect(stamps).toBeGreaterThan(0), { timeout: 30_000 });
      expect(instances.size).toBe(1);
      const stampsAfterInit = stamps;

      const show = within(view).getByRole('group', { name: 'Show' });
      fireEvent.click(within(show).getByRole('button', { name: 'Toolpath' }));
      expect(view.dataset.mode).toBe('toolpath');

      const updatesBeforeResult = updateSpy.mock.calls.length;
      fireEvent.click(within(show).getByRole('button', { name: 'Result' }));
      expect(view.dataset.mode).toBe('result');
      await vi.waitFor(() => expect(updateSpy.mock.calls.length).toBeGreaterThan(updatesBeforeResult), { timeout: 30_000 });
      expect(stamps).toBe(stampsAfterInit);

      fireEvent.click(within(show).getByRole('button', { name: 'Compare' }));
      expect(view.dataset.mode).toBe('compare');
      await vi.waitFor(() => expect(within(view).getByRole('note', { name: 'Compared to the model' })).toBeTruthy());

      expect(instances.size).toBe(1);
      expect(stamps).toBe(stampsAfterInit);
      expect(disposeSpy).not.toHaveBeenCalled();
      expect(targetDisposeSpy).not.toHaveBeenCalled();
    } finally {
      targetDisposeSpy.mockRestore();
      disposeSpy.mockRestore();
      updateSpy.mockRestore();
    }
  }, 120_000);

  it('prevents default and shows recovering status on webglcontextlost, then resets and re-stamps on webglcontextrestored', async () => {
    let stamps = 0;
    const origUpdate = HeightmapStamper.prototype.update;
    const resetSpy = vi.spyOn(HeightmapStamper.prototype, 'reset');
    const updateSpy = vi.spyOn(HeightmapStamper.prototype, 'update').mockImplementation(function (
      this: HeightmapStamper,
      renderer,
      playhead
    ) {
      const before = renderer.info.render.calls;
      origUpdate.call(this, renderer, playhead);
      if (renderer.info.render.calls > before) stamps++;
    });

    try {
      const bytes = await (await fetch(stepUrl)).arrayBuffer();
      const job = await createJob(new File([bytes], 'besteckkasten.step'));
      params.jobId = job.id;
      render(
        <QueryClientProvider client={new QueryClient()}>
          <PlanStep />
        </QueryClientProvider>
      );

      const view = await screen.findByRole('region', { name: /^3D view of board/ }, { timeout: 90_000 });
      await vi.waitFor(() => expect(stamps).toBeGreaterThan(0), { timeout: 30_000 });
      const canvas = view.querySelector('canvas')!;
      expect(within(view).queryByRole('status')).toBeNull();

      const lostEvent = new Event('webglcontextlost', { cancelable: true });
      fireEvent(canvas, lostEvent);
      expect(lostEvent.defaultPrevented).toBe(true);
      expect(within(view).getByRole('status').textContent).toBe('Restoring 3D view…');

      const stampsBeforeRestore = stamps;
      fireEvent(canvas, new Event('webglcontextrestored'));

      expect(resetSpy).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(within(view).queryByRole('status')).toBeNull(), { timeout: 30_000 });
      await vi.waitFor(() => expect(stamps).toBeGreaterThan(stampsBeforeRestore), { timeout: 30_000 });
    } finally {
      updateSpy.mockRestore();
      resetSpy.mockRestore();
    }
  }, 120_000);

  it('shows active-op readout and supports Space / [ / ] keyboard playback & op-stepping', async () => {
    const bytes = await (await fetch(stepUrl)).arrayBuffer();
    const job = await createJob(new File([bytes], 'besteckkasten.step'));
    params.jobId = job.id;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <PlanStep />
      </QueryClientProvider>
    );

    const view = await screen.findByRole('region', { name: /^3D view of board/ }, { timeout: 90_000 });
    expect(view.getAttribute('tabindex')).toBe('-1');
    const playhead = within(view).getByRole('slider', { name: 'Playhead' });
    const trackWidthAtEnd = playhead.parentElement!.getBoundingClientRect().width;
    const total = Number(playhead.getAttribute('aria-valuemax'));
    expect(Number(playhead.getAttribute('aria-valuenow'))).toBe(total);
    expect(within(view).queryByTestId('active-op-readout')).toBeNull();
    expect(description(within(view).getByRole('button', { name: 'Play' }))).toMatch(/Space/);

    // `[` from the end jumps to the last op and reveals its active-op swatch + label + aria-valuetext without resizing the track.
    fireEvent.keyDown(view, { key: '[' });
    expect(playhead.parentElement!.getBoundingClientRect().width).toBe(trackWidthAtEnd);
    const afterBack = Number(playhead.getAttribute('aria-valuenow'));
    expect(afterBack).toBeLessThan(total);
    const readout = within(view).getByTestId('active-op-readout');
    const firstLabel = readout.textContent!.trim();
    expect(firstLabel.length).toBeGreaterThan(0);
    expect(readout.querySelector('span[style]')?.getAttribute('style')).toMatch(/background/);
    expect(playhead.getAttribute('aria-valuetext')).toContain(firstLabel);

    // `[` again steps to an earlier op; track width stays constant. `]` steps forward back toward the end.
    fireEvent.keyDown(view, { key: '[' });
    expect(playhead.parentElement!.getBoundingClientRect().width).toBe(trackWidthAtEnd);
    const scrubRow = playhead.parentElement!.parentElement!;
    expect(scrubRow.scrollWidth).toBeLessThanOrEqual(scrubRow.clientWidth);
    await page.viewport(375, 812);
    try {
      expect(scrubRow.scrollWidth).toBeLessThanOrEqual(scrubRow.clientWidth);
    } finally {
      await page.viewport(1280, 800);
    }
    expect(Number(playhead.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(afterBack);
    fireEvent.keyDown(view, { key: ']' });
    expect(Number(playhead.getAttribute('aria-valuenow'))).toBe(afterBack);
    fireEvent.keyDown(view, { key: ']' });
    expect(Number(playhead.getAttribute('aria-valuenow'))).toBe(total);
    expect(within(view).queryByTestId('active-op-readout')).toBeNull();

    // `Space` at the end restarts from 0 and starts playing; `Space` again pauses.
    fireEvent.keyDown(view, { key: ' ' });
    const pauseBtn = within(view).getByRole('button', { name: 'Pause' });
    expect(description(pauseBtn)).toMatch(/Space/);
    expect(Number(playhead.getAttribute('aria-valuenow'))).toBeLessThan(total);
    fireEvent.keyDown(view, { key: ' ' });
    expect(within(view).getByRole('button', { name: 'Play' })).toBeTruthy();

    // Modifiers and interactive targets do not trigger shortcuts.
    const pausedAt = Number(playhead.getAttribute('aria-valuenow'));
    fireEvent.keyDown(view, { key: ' ', ctrlKey: true });
    fireEvent.keyDown(view, { key: ']', metaKey: true });
    fireEvent.keyDown(view, { key: '[', altKey: true });
    expect(within(view).getByRole('button', { name: 'Play' })).toBeTruthy();
    expect(Number(playhead.getAttribute('aria-valuenow'))).toBe(pausedAt);

    const speedSelect = within(view).getByRole('combobox', { name: 'Speed' });
    fireEvent.keyDown(speedSelect, { key: ' ' });
    fireEvent.keyDown(speedSelect, { key: '[' });
    expect(within(view).getByRole('button', { name: 'Play' })).toBeTruthy();
    expect(Number(playhead.getAttribute('aria-valuenow'))).toBe(pausedAt);

    const playBtn = within(view).getByRole('button', { name: 'Play' });
    fireEvent.keyDown(playBtn, { key: ']' });
    expect(Number(playhead.getAttribute('aria-valuenow'))).toBe(pausedAt);

    // Toolpath mode ignores shortcuts (`!timed`).
    fireEvent.click(within(within(view).getByRole('group', { name: 'Show' })).getByRole('button', { name: 'Toolpath' }));
    expect(view.dataset.mode).toBe('toolpath');
    const ev = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    view.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  }, 120_000);
});
