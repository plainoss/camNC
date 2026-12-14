import { useCuttingData } from '@/cam/cuttingData';
import { useToolLibrary } from '@/cam/toolLibrary';
import { getCncApi } from '@/lib/fluidnc/machine';
import { isCameraReady, selectMachineBounds, useStore } from '@/store/store';
import { Link } from '@tanstack/react-router';
import { cn } from '@wbcnc/ui/lib/utils';

export type SetupHubTab = 'connection' | 'bounds' | 'tools' | 'camera';
export type SetupToolsSubTab = 'bits' | 'cutting-data';

function StatusDot({ status }: { status: 'ready' | 'warn' | 'idle' }) {
  return (
    <span
      aria-hidden
      className={cn(
        'inline-block size-2 shrink-0 rounded-full',
        status === 'ready' ? 'bg-green-500' : status === 'warn' ? 'bg-amber-500' : 'bg-muted-foreground/40'
      )}
    />
  );
}

/**
 * Shared non-linear 4-tab navigation across Connection & Spindle, Work Area, Bits & Feeds, and Camera setup,
 * preserving every existing route URL while giving operators direct jumping and readiness indicators.
 */
export function SetupHubNav({ active, toolsSub }: { active: SetupHubTab; toolsSub?: SetupToolsSubTab }) {
  'use no memo';
  const connected = getCncApi().connection.value === 'connected';
  const hasBounds = useStore(s => !!selectMachineBounds(s));
  const hasCustomBits = useToolLibrary(s => s.bits.length > 0);
  const hasSavedCutting = useCuttingData(s => Object.keys(s.saved).length > 0);
  const hasToolsConfigured = hasCustomBits || hasSavedCutting;
  const hasCameraReady = useStore(s => Object.values(s.camSources).some(isCameraReady));

  const tabs: { id: SetupHubTab; label: string; to: string; dot: 'ready' | 'warn' | 'idle' }[] = [
    { id: 'connection', label: 'Connection & Spindle', to: '/setup/fluidnc', dot: connected ? 'ready' : 'idle' },
    { id: 'bounds', label: 'Work Area', to: '/setup/machine-bounds', dot: hasBounds ? 'ready' : 'warn' },
    { id: 'tools', label: 'Bits & Feeds', to: '/settings/bits', dot: hasToolsConfigured ? 'ready' : 'idle' },
    { id: 'camera', label: 'Camera (Optional)', to: '/setup/cameras', dot: hasCameraReady ? 'ready' : 'idle' },
  ];

  return (
    <nav aria-label="Setup sections" className="border-b bg-muted/20 px-3 py-2">
      <div className="mx-auto flex max-w-xl flex-col gap-1.5">
        <div className="flex flex-wrap gap-1.5">
          {tabs.map(tab => {
            const current = active === tab.id;
            return (
              <Link
                key={tab.id}
                to={tab.to}
                aria-current={current ? 'page' : undefined}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors',
                  current
                    ? 'border-primary/40 bg-background text-foreground shadow-xs'
                    : 'border-transparent text-muted-foreground hover:bg-background/70 hover:text-foreground'
                )}>
                <StatusDot status={tab.dot} />
                <span>{tab.label}</span>
              </Link>
            );
          })}
        </div>
        {active === 'tools' && (
          <div className="flex items-center gap-1 text-xs">
            <Link
              to="/settings/bits"
              aria-current={toolsSub === 'bits' ? 'page' : undefined}
              className={cn(
                'rounded px-2 py-0.5 transition-colors',
                toolsSub === 'bits'
                  ? 'bg-primary/10 font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              )}>
              Bits library
            </Link>
            <Link
              to="/settings/cutting-data"
              aria-current={toolsSub === 'cutting-data' ? 'page' : undefined}
              className={cn(
                'rounded px-2 py-0.5 transition-colors',
                toolsSub === 'cutting-data'
                  ? 'bg-primary/10 font-medium text-foreground'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              )}>
              Cutting data & feeds
            </Link>
          </div>
        )}
      </div>
    </nav>
  );
}
