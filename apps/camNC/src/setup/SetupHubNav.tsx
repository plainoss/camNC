import { useCuttingData } from '@/cam/cuttingData';
import { useToolLibrary } from '@/cam/toolLibrary';
import { getCncApi } from '@/lib/fluidnc/machine';
import { isCameraReady, selectMachineBounds, useStore } from '@/store/store';
import { Link } from '@tanstack/react-router';
import { cn } from '@wbcnc/ui/lib/utils';
import { Camera, Maximize2, Plug, Wrench, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export type SetupHubTab = 'connection' | 'bounds' | 'tools' | 'camera';
export type SetupToolsSubTab = 'bits' | 'cutting-data';

function TrailingStatusDot({ status }: { status: 'ready' | 'warn' | 'idle' }) {
  if (status === 'idle') return null;
  return (
    <span
      aria-hidden
      className={cn('ml-0.5 inline-block size-1.5 shrink-0 rounded-full', status === 'ready' ? 'bg-green-500' : 'bg-amber-500')}
    />
  );
}

/**
 * Shared non-linear 4-tab navigation across Connection, Work Area, Bits & Feeds, and Camera setup,
 * styled as a segmented control strip so tabs read as interactive navigation across desktop and phone viewports.
 */
export function SetupHubNav({ active, toolsSub }: { active: SetupHubTab; toolsSub?: SetupToolsSubTab }) {
  'use no memo';
  const connected = getCncApi().connection.value === 'connected';
  const hasBounds = useStore(s => !!selectMachineBounds(s));
  const hasCustomBits = useToolLibrary(s => s.bits.length > 0);
  const hasSavedCutting = useCuttingData(s => Object.keys(s.saved).length > 0);
  const hasToolsConfigured = hasCustomBits || hasSavedCutting;
  const hasCameraReady = useStore(s => Object.values(s.camSources).some(isCameraReady));

  const tabs: { id: SetupHubTab; label: string; to: string; icon: LucideIcon; status: 'ready' | 'warn' | 'idle' }[] = [
    { id: 'connection', label: 'Connection', to: '/setup/fluidnc', icon: Plug, status: connected ? 'ready' : 'idle' },
    { id: 'bounds', label: 'Work Area', to: '/setup/machine-bounds', icon: Maximize2, status: hasBounds ? 'ready' : 'warn' },
    { id: 'tools', label: 'Bits & Feeds', to: '/settings/bits', icon: Wrench, status: hasToolsConfigured ? 'ready' : 'idle' },
    { id: 'camera', label: 'Camera', to: '/setup/cameras', icon: Camera, status: hasCameraReady ? 'ready' : 'idle' },
  ];

  return (
    <nav aria-label="Setup sections" className="border-b bg-muted/20 px-3 py-2.5">
      <div className="mx-auto flex max-w-xl flex-col gap-2">
        <div className="grid grid-cols-2 gap-1 rounded-lg border border-border/70 bg-muted p-1 sm:grid-cols-4">
          {tabs.map(tab => {
            const current = active === tab.id;
            const Icon = tab.icon;
            return (
              <Link
                key={tab.id}
                to={tab.to}
                aria-current={current ? 'page' : undefined}
                className={cn(
                  'inline-flex min-h-10 items-center justify-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs transition-all sm:min-h-9',
                  current
                    ? 'border-primary/40 bg-background font-semibold text-foreground shadow-sm ring-1 ring-primary/25'
                    : 'border-border/60 bg-background/55 font-medium text-foreground/85 hover:bg-background hover:text-foreground'
                )}>
                <Icon className="size-3.5 shrink-0" aria-hidden />
                <span className="truncate">{tab.label}</span>
                <TrailingStatusDot status={tab.status} />
              </Link>
            );
          })}
        </div>
        {active === 'tools' && (
          <div className="grid w-full grid-cols-2 items-center gap-1 rounded-lg border border-border/60 bg-muted p-1 text-xs sm:mx-auto sm:inline-flex sm:w-fit">
            <Link
              to="/settings/bits"
              aria-current={toolsSub === 'bits' ? 'page' : undefined}
              className={cn(
                'inline-flex min-h-10 items-center justify-center rounded-md border px-3 py-1 transition-all sm:min-h-8',
                toolsSub === 'bits'
                  ? 'border-primary/40 bg-background font-semibold text-foreground shadow-xs ring-1 ring-primary/20'
                  : 'border-border/60 bg-background/55 font-medium text-foreground/85 hover:bg-background hover:text-foreground'
              )}>
              Bits library
            </Link>
            <Link
              to="/settings/cutting-data"
              aria-current={toolsSub === 'cutting-data' ? 'page' : undefined}
              className={cn(
                'inline-flex min-h-10 items-center justify-center rounded-md border px-3 py-1 transition-all sm:min-h-8',
                toolsSub === 'cutting-data'
                  ? 'border-primary/40 bg-background font-semibold text-foreground shadow-xs ring-1 ring-primary/20'
                  : 'border-border/60 bg-background/55 font-medium text-foreground/85 hover:bg-background hover:text-foreground'
              )}>
              Cutting data &amp; feeds
            </Link>
          </div>
        )}
      </div>
    </nav>
  );
}

/** Sticky above the phone bottom bar on narrow screens, inline on desktop; keeps compact mobile buttons inside `max-w-xl`. */
export function SetupFooter({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'sticky bottom-14 z-20 -mx-3 sm:-mx-1 flex flex-wrap items-center justify-between gap-2 border-t bg-background/95 px-3 py-2.5 backdrop-blur-xs md:static md:mx-0 md:border-0 md:bg-transparent md:px-0 md:pb-6 md:pt-2 [&>a,&>button]:max-sm:h-10 [&>a,&>button]:max-sm:px-2.5 [&>a,&>button]:max-sm:text-xs',
        className
      )}>
      {children}
    </div>
  );
}
