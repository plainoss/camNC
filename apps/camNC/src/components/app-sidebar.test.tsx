import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@wbcnc/ui/components/dropdown-menu';
import { SidebarProvider, SidebarTrigger } from '@wbcnc/ui/components/sidebar';
import type { ReactNode } from 'react';
import { page } from '@vitest/browser/context';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../style.css';
import { AppSidebar } from './app-sidebar';

const mockState = vi.hoisted(() => ({
  path: '/visualize/2DView',
  openCamMenu: false,
}));

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => mockState.path,
  Link: ({
    children,
    to,
    activeProps,
    activeOptions,
    ...props
  }: {
    children: ReactNode;
    to: string;
    activeProps?: Record<string, unknown>;
    activeOptions?: { exact?: boolean };
  } & Record<string, unknown>) => {
    const isActive = activeOptions?.exact ? mockState.path === to : mockState.path === to || mockState.path.startsWith(`${to}/`);
    return (
      <a href={to} {...props} {...(isActive ? activeProps : undefined)}>
        {children}
      </a>
    );
  },
}));
vi.mock('./CamSourceSelector', () => ({
  CamSourceSelector: () => (
    <DropdownMenu open={mockState.openCamMenu}>
      <DropdownMenuTrigger asChild>
        <button type="button">Camera source</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent data-testid="cam-source-menu">
        <DropdownMenuItem>Workshop cam</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ),
}));
vi.mock('./sidebar-auth', () => ({ SidebarAuthStatus: () => null }));
vi.mock('./nav/useAppSteps', () => ({ useAppSteps: () => ({ jobName: 'Standing shelf', steps: [] }) }));

beforeEach(() => {
  mockState.path = '/visualize/2DView';
  mockState.openCamMenu = false;
});
afterEach(cleanup);

function expectDarkSidebar(sidebar: HTMLElement) {
  const style = getComputedStyle(sidebar);
  expect(style.getPropertyValue('--sidebar').trim()).toBe('#1b1b21');
  expect(style.color).toBe('rgb(228, 225, 233)');
  expect(style.colorScheme).toBe('dark');
}

function expectLightSidebar(sidebar: HTMLElement) {
  const style = getComputedStyle(sidebar);
  expect(style.getPropertyValue('--sidebar').trim()).toBe('#f4f1fa');
  expect(style.color).toBe('rgb(27, 27, 33)');
  expect(style.colorScheme).toBe('light');
}

describe('app sidebar theme', () => {
  it('keeps the portaled drawer dark on a light page and preserves caller classes', () => {
    render(
      <SidebarProvider forceMobile>
        <SidebarTrigger />
        <AppSidebar className="sidebar-test" />
      </SidebarProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Toggle Sidebar' }));
    const drawer = screen.getByRole('dialog');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(drawer.classList.contains('sidebar-test')).toBe(true);
    expectDarkSidebar(drawer);
    expect(getComputedStyle(drawer).backgroundColor).toBe('rgb(27, 27, 33)');
  });

  it('uses dark colors for the persistent sidebar too', () => {
    const { container } = render(
      <SidebarProvider>
        <AppSidebar collapsible="none" />
      </SidebarProvider>
    );
    const sidebar = container.querySelector<HTMLElement>('[data-slot="sidebar"]')!;
    expectDarkSidebar(sidebar);
    expect(getComputedStyle(sidebar).backgroundColor).toBe('rgb(27, 27, 33)');
    expect(screen.getByRole('link', { name: 'About' }).getAttribute('href')).toBe('/about');
  });

  it('names each place once: the machine is a step of the job, not a second view', async () => {
    await page.viewport(1440, 900);
    render(
      <SidebarProvider>
        <AppSidebar collapsible="none" pinned />
      </SidebarProvider>
    );
    for (const name of [
      'Projects',
      'Get started',
      'Connection',
      'Work area',
      'Cameras',
      'Hide machine',
      'Bits',
      'Cutting data',
      'Backup & restore',
      'Advanced settings',
    ])
      expect(screen.getByRole('link', { name: new RegExp(`^${name}`) })).toBeTruthy();
    expect(screen.queryByText('Top View')).toBeNull();
    expect(screen.getByRole('button', { name: 'Collapse to icons' })).toBeTruthy();
    expect(screen.getByText('Standing shelf')).toBeTruthy();
  });

  it('stays light on non-canvas routes and styles the active route via data-active="true"', async () => {
    mockState.path = '/about';
    const view = render(
      <SidebarProvider>
        <AppSidebar collapsible="none" />
      </SidebarProvider>
    );
    const sidebar = view.container.querySelector<HTMLElement>('[data-slot="sidebar"]')!;
    expect(sidebar.classList.contains('dark')).toBe(false);
    expectLightSidebar(sidebar);
    expect(getComputedStyle(sidebar).backgroundColor).toBe('rgb(244, 241, 250)');

    const aboutLink = screen.getByRole('link', { name: 'About' });
    expect(aboutLink.getAttribute('data-active')).toBe('true');
    const activeStyle = getComputedStyle(aboutLink);
    expect(activeStyle.backgroundColor).toBe('rgb(229, 223, 249)');
    expect(activeStyle.color).toBe('rgb(27, 25, 44)');
    expect(activeStyle.fontWeight).toBe('500');

    const projectsLink = screen.getByRole('link', { name: /^Projects/ });
    expect(projectsLink.getAttribute('data-active')).toBe('false');
    expect(getComputedStyle(projectsLink).backgroundColor).not.toBe('rgb(229, 223, 249)');
    view.unmount();

    // Opening the portaled camera source menu on a light route keeps it out of DarkScope.
    mockState.openCamMenu = true;
    render(
      <SidebarProvider>
        <AppSidebar collapsible="none" />
      </SidebarProvider>
    );
    const menu = await screen.findByTestId('cam-source-menu');
    expect(menu.closest('.dark')).toBeNull();
  });

  it('wraps dark-canvas routes in DarkScope so CamSourceSelector portaled menus render dark', async () => {
    for (const darkPath of ['/visualize/2DView', '/start']) {
      mockState.path = darkPath;
      mockState.openCamMenu = true;
      const view = render(
        <SidebarProvider>
          <AppSidebar collapsible="none" />
        </SidebarProvider>
      );
      const menu = await screen.findByTestId('cam-source-menu');
      expect(menu.closest('.dark')).toBe(menu);
      view.unmount();
    }
  });
});
