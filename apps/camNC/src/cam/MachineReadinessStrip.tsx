import { getCncApi } from '@/lib/fluidnc/machine';
import { isCameraReady, selectMachineBounds, useStore } from '@/store/store';
import { Link } from '@tanstack/react-router';
import { cn } from '@wbcnc/ui/lib/utils';
import { ChevronRight } from 'lucide-react';

/**
 * Compact hardware readiness strip for Workshop Home (`/cam`): keeps each pill visibly interactive
 * with a button-like surface and chevron while surfacing honest bed/probe defaults.
 */
export function MachineReadinessStrip() {
  'use no memo';
  const connected = getCncApi().connection.value === 'connected';
  const bounds = useStore(selectMachineBounds);
  const plateThickness = useStore(s => s.machinePrefs.probePlateThickness);
  const cameraReady = useStore(s => Object.values(s.camSources).some(isCameraReady));

  const bedLabel = bounds
    ? `${Math.round(bounds.max.x - bounds.min.x)} × ${Math.round(bounds.max.y - bounds.min.y)} mm`
    : 'Default bed — unconfirmed';

  const pill =
    'inline-flex min-h-10 sm:min-h-8 items-center gap-1.5 rounded-full border border-border bg-background px-3 sm:px-2.5 py-1 text-xs font-medium shadow-2xs transition-colors hover:border-foreground/25 hover:bg-muted/60';
  const warnPill =
    'border-amber-500/60 bg-amber-500/10 text-amber-900 shadow-none hover:border-amber-500/80 hover:bg-amber-500/15 dark:text-amber-200';
  const dot = (tone: 'ok' | 'warn' | 'muted') =>
    cn('size-2 shrink-0 rounded-full', tone === 'ok' ? 'bg-green-500' : tone === 'warn' ? 'bg-amber-500' : 'bg-muted-foreground/40');

  return (
    <section
      aria-label="Machine readiness"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 font-medium text-muted-foreground max-sm:basis-full">Machine:</span>
        <Link to="/setup/fluidnc" className={pill}>
          <span aria-hidden className={dot(connected ? 'ok' : 'muted')} />
          <span>{connected ? 'FluidNC connected' : 'Controller offline'}</span>
          <ChevronRight className="size-3.5 shrink-0 opacity-60" aria-hidden />
        </Link>
        <Link to="/setup/machine-bounds" className={cn(pill, !bounds && warnPill)}>
          <span aria-hidden className={dot(bounds ? 'ok' : 'warn')} />
          <span>Bed: {bedLabel}</span>
          <ChevronRight className="size-3.5 shrink-0 opacity-60" aria-hidden />
        </Link>
        <Link to="/setup/fluidnc" className={cn(pill, plateThickness === null && warnPill)}>
          <span aria-hidden className={dot(plateThickness !== null ? 'ok' : 'warn')} />
          <span>{plateThickness !== null ? `Probe: ${plateThickness} mm` : 'Probe: not set'}</span>
          <ChevronRight className="size-3.5 shrink-0 opacity-60" aria-hidden />
        </Link>
        <Link to="/setup/cameras" className={pill}>
          <span aria-hidden className={dot(cameraReady ? 'ok' : 'muted')} />
          <span>{cameraReady ? 'Camera ready' : 'Camera: optional'}</span>
          <ChevronRight className="size-3.5 shrink-0 opacity-60" aria-hidden />
        </Link>
      </div>
    </section>
  );
}
