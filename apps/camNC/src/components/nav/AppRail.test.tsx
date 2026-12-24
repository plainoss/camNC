import { setDemoModeForTest } from '@/lib/demo/demo-mode';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { SidebarProvider } from '@wbcnc/ui/components/sidebar';
import type { ReactNode } from 'react';
// The app's styles: these tests measure real boxes.
import '@/style.css';
import { page } from '@vitest/browser/context';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCamMachine } from '@/cam/machine/camMachine';
import { PageHeader } from '@/components/page-header';
import { useStageNavigation } from './stageNavigation';
import type { CamJobV1 } from '@/cam/jobDb';
import { AppRail } from './AppRail';
import { useAppRail } from './appRailStore';

const route = vi.hoisted(() => ({
  job: undefined as CamJobV1 | undefined,
  path: '/',
  board: undefined as string | undefined,
  navigate: vi.fn(),
  open: vi.fn(),
}));
vi.mock('@tanstack/react-router', () => ({
  useLocation: ({ select }: { select: (l: { pathname: string }) => string }) => select({ pathname: route.path }),
  useSearch: () => ({ board: route.board }),
  useNavigate: () => route.navigate,
  useRouter: () => ({ preloadRoute: () => undefined }),
  Link: ({
    children,
    to,
    params,
    search,
    className,
    activeOptions,
    activeProps,
    preload,
    ...props
  }: {
    children: ReactNode;
    to: string;
    params?: { jobId: string };
    search?: { board?: string };
    className?: string;
    activeOptions?: unknown;
    activeProps?: unknown;
    preload?: unknown;
  }) => (
    <a
      data-search={JSON.stringify(search)}
      data-router-options={Boolean(activeOptions || activeProps || preload) || undefined}
      {...props}
      href={`${to.replace('$jobId', params?.jobId ?? '')}${search?.board ? `?board=${search.board}` : ''}`}
      className={className}>
      {children}
    </a>
  ),
}));
vi.mock('@/cam/camQueries', () => ({ useCamJob: () => ({ data: route.job }) }));
vi.mock('@/cam/machine/openAtMachine', () => ({ openAtMachine: route.open }));
vi.mock('@/components/app-sidebar', () => ({ AppSidebar: () => <aside>The full panel</aside> }));

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SidebarProvider forceMobile>
        <AppRail />
      </SidebarProvider>
    </QueryClientProvider>
  );
const panel = () => within(screen.getByRole('navigation', { name: 'Steps and app menu' }));

beforeAll(() => setDemoModeForTest(true));
afterAll(() => setDemoModeForTest(false));
beforeEach(async () => {
  await page.viewport(1100, 800);
  route.job = undefined;
  useStageNavigation.setState({ guard: null });
  route.path = '/cam/job/plan';
  route.board = undefined;
  useAppRail.setState({ rail: 'icons' });
  useCamMachine.setState({ jobId: null, active: null });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the left panel', () => {
  it('starts as icons, with the steps in the same place in every view', () => {
    const seen = ['/cam/job/model', '/cam/job/boards', '/cam/job/plan', '/visualize/2DView', '/cam', '/settings/bits'].map(path => {
      route.path = path;
      const view = show();
      const where = ['Model', 'Boards', 'Plan', 'Machine'].map(name => {
        const { left, top, width, height } = panel().getByText(name).getBoundingClientRect();
        return { left, top, width, height };
      });
      view.unmount();
      return where;
    });
    for (const where of seen) expect(where).toEqual(seen[0]);
  });

  it('marks the current step, and links the job’s others', () => {
    show();
    expect(panel().getByText('Plan').getAttribute('aria-current')).toBe('step');
    expect(panel().getByText('Boards').getAttribute('href')).toBe('/cam/job/boards');
  });

  it('gives a carving one Carve step instead of Model and Boards', () => {
    route.job = {
      id: 'job',
      name: 'Sign',
      carving: {
        items: [{ id: '1', art: { kind: 'text', text: 'Sign', font: 'sans' } }],
        region: [
          [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
            { x: 10, y: 10 },
          ],
        ],
        maxDepth: 3,
      },
      boards: [{ id: 'carving-board', thickness: 18, items: [] }],
    } as unknown as CamJobV1;
    route.path = '/cam/job/carve';
    show();
    expect(panel().getByText('Carve').getAttribute('aria-current')).toBe('step');
    expect(panel().getByText('Plan').getAttribute('href')).toBe('/cam/job/plan');
    expect(panel().queryByText('Boards')).toBeNull();
    expect(panel().queryByText('Model')).toBeNull();
  });

  it('disables Plan on an empty carving with an explanatory title', () => {
    route.job = {
      id: 'job',
      name: 'Sign',
      carving: { items: [], region: [], maxDepth: 3 },
      boards: [{ id: 'carving-board', thickness: 18, items: [] }],
    } as unknown as CamJobV1;
    route.path = '/cam/job/carve';
    show();
    const plan = panel().getByText<HTMLButtonElement>('Plan');
    expect(plan.disabled).toBe(true);
    expect(plan.getAttribute('title')).toBe('Add text or an SVG to carve first');
  });

  it('without a job, leaves only the machine to go to', () => {
    route.path = '/settings/bits';
    show();
    expect(panel().getByText<HTMLButtonElement>('Model').disabled).toBe(true);
    expect(panel().getByText('Model').getAttribute('title')).toBe('Open a project first');
    expect(panel().getByText<HTMLButtonElement>('Plan').disabled).toBe(true);
    expect(panel().getByText('Machine').getAttribute('href')).toBe('/visualize/2DView');
    expect(panel().getByText('Projects').getAttribute('href')).toBe('/cam');
  });

  it('takes the board shown to the machine, and Plan back to the board at the machine', () => {
    route.board = 'a';
    route.open.mockReturnValue('/visualize/2DView');
    const view = show();
    fireEvent.click(panel().getByText('Machine'));
    expect(route.open).toHaveBeenCalledWith('job', 'a');
    expect(route.navigate).toHaveBeenCalledWith({ to: '/visualize/2DView' });
    view.unmount();

    route.path = '/visualize/2DView';
    useCamMachine.setState({ jobId: 'job', active: 'a:1' });
    show();
    expect(panel().getByText('Machine').getAttribute('aria-current')).toBe('step');
    expect(panel().getByText('Model').getAttribute('href')).toBe('/cam/job/model');
  });

  it('remembers Hide, and only stays open beside the page with room for it', async () => {
    const view = show();
    fireEvent.click(panel().getByText('Hide'));
    expect(useAppRail.getState().rail).toBe('hidden');
    expect(screen.queryByRole('navigation', { name: 'Steps and app menu' })).toBeNull();
    view.unmount();

    useAppRail.setState({ rail: 'full' });
    const narrow = show();
    expect(screen.queryByText('The full panel')).toBeNull();
    expect(panel().getByText('Plan')).toBeTruthy();
    narrow.unmount();

    await page.viewport(1440, 900);
    show();
    expect(screen.getByText('The full panel')).toBeTruthy();
  });

  it('once hidden, keeps the way back to the menu clear of the window edge in a page header', async () => {
    useAppRail.setState({ rail: 'hidden' });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SidebarProvider forceMobile>
          <PageHeader title="Get started" />
        </SidebarProvider>
      </QueryClientProvider>
    );
    const button = await screen.findByRole('button', { name: /^Open the menu/ });
    expect(button.getBoundingClientRect().left).toBeGreaterThanOrEqual(8);
  });

  it('is tabs at the bottom of a phone, whole and on screen', async () => {
    await page.viewport(375, 812);
    show();
    const tabs = screen.getByRole('navigation', { name: 'Steps' });
    const tabsRect = tabs.getBoundingClientRect();
    expect(tabsRect.bottom).toBe(812);
    expect(tabsRect.height).toBe(56);
    for (const name of ['Model', 'Boards', 'Plan', 'Machine', 'Menu']) {
      const { left, right } = within(tabs).getByText(name).getBoundingClientRect();
      expect(left).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(375);
    }
  });
});

it('uses Design and guards ordinary, modified and middle-click rail exits with the mounted editor', () => {
  route.path = '/cam/job/design';
  route.board = 'a';
  route.job = { id: 'job', design: {} } as CamJobV1;
  const navigate = vi.fn();
  useStageNavigation.setState({ guard: { jobId: 'job', navigate, pending: false } });
  show();
  expect(panel().getByText('Design').getAttribute('aria-current')).toBe('step');
  const boards = panel().getByRole('link', { name: 'Boards' });
  expect(boards.getAttribute('href')).toBe('/cam/job/boards?board=a');
  fireEvent.click(boards);
  expect(navigate).toHaveBeenLastCalledWith({ stage: 'boards', board: 'a', newTab: false });
  fireEvent.click(boards, { ctrlKey: true });
  expect(navigate).toHaveBeenLastCalledWith({ stage: 'boards', board: 'a', newTab: true });
  fireEvent(boards, new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
  expect(navigate).toHaveBeenLastCalledWith({ stage: 'boards', board: 'a', newTab: true });
  fireEvent.click(panel().getByRole('button', { name: 'At the machine' }));
  expect(navigate).toHaveBeenLastCalledWith({ stage: 'machine', board: 'a', newTab: false });
  act(() => useStageNavigation.setState({ guard: { jobId: 'job', navigate, pending: true } }));
  fireEvent.click(panel().getByText('Plan'));
  expect(navigate).toHaveBeenCalledTimes(4);
});

it('returns from the machine to the right design, board and part', () => {
  route.path = '/visualize/2DView';
  route.job = { id: 'job', design: {}, boards: [{ id: 'a', items: ['part#0'] }] } as CamJobV1;
  useCamMachine.setState({ jobId: 'job', active: 'a:bit:0' });
  show();
  const edit = panel().getByRole('link', { name: 'Edit design' });
  expect(edit.getAttribute('href')).toContain('/cam/job/design');
  expect(JSON.parse(edit.getAttribute('data-search')!)).toEqual({ returnTo: 'machine', board: 'a', part: 'part' });
});

it('switches rail and mobile navigation bar between light and dark-canvas routes', async () => {
  route.path = '/cam/job/plan';
  let view = show();
  let desktopRail = screen.getByRole('navigation', { name: 'Steps and app menu' });
  expect(desktopRail.classList.contains('dark')).toBe(false);
  expect(getComputedStyle(desktopRail).colorScheme).toBe('light');
  view.unmount();

  await page.viewport(375, 812);
  view = show();
  let mobileBar = screen.getByRole('navigation', { name: 'Steps' });
  expect(mobileBar.classList.contains('dark')).toBe(false);
  expect(getComputedStyle(mobileBar).colorScheme).toBe('light');
  view.unmount();

  for (const darkPath of ['/visualize/2DView', '/start']) {
    route.path = darkPath;
    await page.viewport(1100, 800);
    view = show();
    desktopRail = screen.getByRole('navigation', { name: 'Steps and app menu' });
    expect(desktopRail.classList.contains('dark')).toBe(true);
    expect(getComputedStyle(desktopRail).colorScheme).toBe('dark');
    view.unmount();

    await page.viewport(375, 812);
    view = show();
    mobileBar = screen.getByRole('navigation', { name: 'Steps' });
    expect(mobileBar.classList.contains('dark')).toBe(true);
    expect(getComputedStyle(mobileBar).colorScheme).toBe('dark');
    view.unmount();
  }
});

it('highlights Projects with the M3 active indicator pill only on /cam and /cam/', () => {
  for (const activePath of ['/cam', '/cam/']) {
    route.path = activePath;
    const view = show();
    const projectsLink = panel().getByRole('link', { name: 'Projects' });
    const indicator = projectsLink.querySelector('span')!;
    expect(indicator.className).toContain('bg-secondary-container');
    expect(getComputedStyle(indicator).backgroundColor).toBe('rgb(229, 223, 249)');
    view.unmount();
  }

  route.path = '/settings/bits';
  show();
  const projectsLink = panel().getByRole('link', { name: 'Projects' });
  const indicator = projectsLink.querySelector('span')!;
  expect(indicator.className).not.toContain('bg-secondary-container');
});

it('highlights Menu on mobile non-step routes without marking Machine as current', async () => {
  await page.viewport(390, 844);
  for (const path of ['/cam', '/settings/bits', '/about']) {
    route.path = path;
    const view = show();
    const tabs = screen.getByRole('navigation', { name: 'Steps' });
    const machine = within(tabs).getByText('Machine');
    expect(machine.getAttribute('aria-current')).toBeNull();
    const menuBtn = within(tabs).getByRole('button', { name: 'Menu' });
    expect(menuBtn.querySelector('span')!.className).toContain('bg-secondary-container');
    view.unmount();
  }

  route.path = '/cam/job/plan';
  show();
  const tabs = screen.getByRole('navigation', { name: 'Steps' });
  const menuBtn = within(tabs).getByRole('button', { name: 'Menu' });
  expect(menuBtn.querySelector('span')!.className).not.toContain('bg-secondary-container');
  fireEvent.click(menuBtn);
  expect(menuBtn.querySelector('span')!.className).toContain('bg-secondary-container');
});
