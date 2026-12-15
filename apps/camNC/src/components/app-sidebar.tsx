import { Link } from '@tanstack/react-router';
import {
  Box,
  Bug,
  Cctv,
  ChevronsLeft,
  Gauge,
  HardDriveDownload,
  Layers,
  Info,
  MessageSquare,
  Pin,
  Puzzle,
  Rocket,
  Scale3d,
  Wrench,
} from 'lucide-react';
import * as React from 'react';
import { ConnectAgentsDialog } from '@/cam/agent/ConnectAgentsDialog';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';

import { useLocation } from '@tanstack/react-router';
import { DarkScope } from '@wbcnc/ui/components/dark-scope';
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from '@wbcnc/ui/components/sidebar';
import { useEffect } from 'react';
import { cn } from '@wbcnc/ui/lib/utils';
import { CamNcBrand } from './CamNcLogo';
import { CamSourceSelector } from './CamSourceSelector';
import { StepControl } from './nav/StepControl';
import { useRoomForFullPanel } from './nav/useRoomForFullPanel';
import { useAppRail } from './nav/appRailStore';
import { useAppSteps } from './nav/useAppSteps';
import { useIsMobile } from '@wbcnc/ui/hooks/use-mobile';
import { SidebarAuthStatus } from './sidebar-auth';

// Remove or comment out the mock data
// const data = {...}

type NavRoute = {
  title: string;
  to: string;
  icon: React.ComponentType<{ className?: string }>;
  exact?: boolean;
  /** Small label after the title, e.g. "Beta". */
  badge?: string;
};

const routes: NavRoute[] = [
  {
    title: 'Projects',
    to: '/cam',
    icon: Box,
    badge: 'Beta',
  },
  {
    title: 'Get started',
    to: '/start',
    icon: Rocket,
  },
];

// Each camera's source and setup steps are on its own page, reached from here or the camera switcher.
const machineRoutes: NavRoute[] = [
  {
    title: 'Connection',
    to: '/setup/fluidnc',
    icon: Puzzle,
  },
  {
    title: 'Work area',
    to: '/setup/machine-bounds',
    icon: Scale3d,
  },
  {
    title: 'Cameras',
    to: '/setup/cameras',
    icon: Cctv,
  },
  {
    title: 'Hide machine',
    to: '/settings/hide-machine',
    icon: Layers,
    badge: 'Beta',
  },
];

const toolRoutes: NavRoute[] = [
  {
    title: 'Bits',
    to: '/settings/bits',
    icon: Wrench,
  },
  {
    title: 'Cutting data',
    to: '/settings/cutting-data',
    icon: Gauge,
  },
];

const appRoutes: NavRoute[] = [
  { title: 'About', to: '/about', icon: Info },
  {
    title: 'Backup & restore',
    to: '/settings/backup',
    icon: HardDriveDownload,
  },
  {
    title: 'Advanced settings',
    to: '/setup/edit-settings',
    icon: Bug,
  },
];

function NavRoutes({ routes, label }: { routes: NavRoute[]; label?: string }) {
  return (
    <SidebarGroup>
      {label && <SidebarGroupLabel>{label}</SidebarGroupLabel>}
      <SidebarMenu>
        {routes.map(route => (
          <SidebarMenuItem key={route.to}>
            <SidebarMenuButton asChild tooltip={route.title}>
              <Link to={route.to} activeProps={{ 'data-active': 'true' }} activeOptions={{ exact: route.exact }}>
                <route.icon className="size-4" />
                <span>{route.title}</span>
                {route.badge && (
                  <span className="ml-auto rounded-full bg-tertiary-container px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-tertiary-container">
                    {route.badge}
                  </span>
                )}
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
    </SidebarGroup>
  );
}

/** The job's steps, on a phone they're in the tabs at the bottom. */
function JobSteps() {
  const { steps, jobName } = useAppSteps();
  return (
    <SidebarGroup>
      <SidebarGroupLabel className="truncate">{jobName}</SidebarGroupLabel>
      <SidebarMenu>
        {steps.map(step => (
          <SidebarMenuItem key={step.key}>
            <SidebarMenuButton asChild isActive={step.current} disabled={step.disabled} className="disabled:opacity-40">
              <StepControl step={step}>
                <step.icon className="size-4" />
                <span>{step.label}</span>
              </StepControl>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
      </SidebarMenu>
    </SidebarGroup>
  );
}

type AppSidebarProps = React.ComponentProps<typeof Sidebar> & {
  /** Open beside the page, rather than over it. */
  pinned?: boolean;
};

export function AppSidebar({ className, pinned = false, ...props }: AppSidebarProps) {
  const setRail = useAppRail(s => s.setRail);
  const roomForFull = useRoomForFullPanel();
  const phone = useIsMobile();
  const location = useLocation({ select: l => l.pathname });
  const { setOpenMobile: setOpen } = useSidebar();
  const [connectAgentsOpen, setConnectAgentsOpen] = React.useState(false);
  // Auto-close the sidebar when the location changes
  useEffect(() => {
    setOpen(false);
  }, [location, setOpen]);
  const darkCanvas = location.startsWith('/start') || location.startsWith('/visualize');
  const sidebar = (
    <Sidebar variant="floating" className={cn('text-sidebar-foreground', darkCanvas && 'dark scheme-dark', className)} {...props}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild>
              <Link to="/visualize/2DView">
                <CamNcBrand />
              </Link>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
        <CamSourceSelector />
      </SidebarHeader>
      <SidebarContent>
        {!phone && <JobSteps />}
        <NavRoutes routes={routes} />
        <NavRoutes routes={machineRoutes} label="Machine setup" />
        <NavRoutes routes={toolRoutes} label="Tools" />
        <NavRoutes routes={appRoutes} label="App" />
        {!isDemoMode() && !isDesktopApp() && (
          <SidebarGroup>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton tooltip="Connect Chat Agents" onClick={() => setConnectAgentsOpen(true)}>
                  <MessageSquare className="size-4" />
                  <span>Connect Chat Agents</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroup>
        )}
      </SidebarContent>
      <ConnectAgentsDialog open={connectAgentsOpen} onOpenChange={setConnectAgentsOpen} />
      {!phone && (pinned || roomForFull) && (
        <div className="px-2 pb-1">
          <SidebarMenuButton onClick={() => (setOpen(false), setRail(pinned ? 'icons' : 'full'))}>
            {pinned ? <ChevronsLeft className="size-4" /> : <Pin className="size-4" />}
            <span>{pinned ? 'Collapse to icons' : 'Keep open'}</span>
          </SidebarMenuButton>
        </div>
      )}
      <SidebarAuthStatus />
    </Sidebar>
  );
  return darkCanvas ? <DarkScope>{sidebar}</DarkScope> : sidebar;
}
