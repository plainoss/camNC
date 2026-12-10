import { AgentBridgeHost } from '@/cam/agent/useAgentBridge';
import { AppSidebar } from '@/components/app-sidebar';
import { AppRail } from '@/components/nav/AppRail';
import { isDemoMode } from '@/lib/demo/demo-mode';
import { isDesktopApp } from '@/lib/desktop/is-desktop';
import { GcodeDropZone } from '@/visualize/GcodeDropZone';
import { SidebarProvider } from '@wbcnc/ui/components/sidebar';
import { Toaster } from '@wbcnc/ui/components/sonner';
import { TooltipProvider } from '@wbcnc/ui/components/tooltip';

import { QueryClient } from '@tanstack/react-query';
import { createRootRouteWithContext, Outlet } from '@tanstack/react-router';

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient;
}>()({
  staleTime: Infinity,
  component: RootComponent,
});

function RootComponent() {
  return (
    <TooltipProvider>
      {/* Keep forceMobile={true}: <AppSidebar /> here is always the slide-over Sheet drawer for AppRail's Menu button, while AppRail renders the pinned desktop sidebar directly. */}
      <SidebarProvider defaultOpen={false} forceMobile={true}>
        <Toaster />
        {!isDemoMode() && !isDesktopApp() && <AgentBridgeHost />}
        <AppSidebar />
        <AppRail />
        <div className="flex min-w-0 flex-1 max-md:pb-14">
          <Outlet />
        </div>
        <GcodeDropZone />
      </SidebarProvider>
    </TooltipProvider>
  );
}
