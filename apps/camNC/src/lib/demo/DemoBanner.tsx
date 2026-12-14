import { RehearsalBanner } from '../rehearsal/RehearsalBanner';
import { useStore } from '@/store/store';
import { useNavigate } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { cn } from '@wbcnc/ui/lib/utils';
import { CircleHelp, FlaskConical, LogOut, Wrench, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { exitDemo, getRehearsalId, isDemoMode } from './demo-mode';
import { getDemoMachine } from './demo-machine';
import { DemoTour } from './DemoTour';
import { openDemoTour } from './tour-events';

const kSpeeds = [1, 4, 16];

function SpeedControl() {
  const [speed, setSpeed] = useState(() => getDemoMachine()?.speed ?? 4);
  return (
    <div className="flex flex-row items-center gap-1 text-xs" role="group" aria-label="Simulation speed">
      <span className="text-muted-foreground">Speed</span>
      {kSpeeds.map(value => (
        <button
          key={value}
          type="button"
          aria-pressed={speed === value}
          className={cn(
            'rounded px-1.5 py-0.5 max-sm:min-h-8',
            speed === value ? 'bg-primary text-primary-foreground' : 'border border-border/60 bg-background/70 hover:bg-muted'
          )}
          onClick={() => {
            const demo = getDemoMachine();
            if (demo) demo.speed = value;
            setSpeed(value);
          }}>
          {value}×
        </button>
      ))}
    </div>
  );
}

/**
 * Marks the machine view as the demo, with the simulation's controls, the way out and the way into the real setup.
 * Other pages have `DemoHeaderMark`. Renders nothing outside demo mode.
 */
function useIsBelowSm() {
  const [belowSm, setBelowSm] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 640 : false));
  useEffect(() => {
    const mql = window.matchMedia('(max-width: 639px)');
    const onChange = () => setBelowSm(mql.matches);
    onChange();
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);
  return belowSm;
}

export function DemoBanner() {
  const navigate = useNavigate();
  const hasToolpath = useStore(s => !!s.toolpath);
  const panelOpen = useStore(s => s.machinePanelOpen);
  const isMobile = useIsBelowSm();
  const [mobileExpanded, setMobileExpanded] = useState(false);
  if (!isDemoMode()) return null;
  if (getRehearsalId()) return <RehearsalBanner />;
  if (isMobile && panelOpen && !mobileExpanded) {
    return (
      <>
        <DemoTour />
        <button
          type="button"
          aria-label="Demo mode controls"
          onClick={() => setMobileExpanded(true)}
          className="fixed top-12 right-2 z-40 inline-flex min-h-9 items-center gap-1.5 rounded-full border bg-background/95 px-2.5 py-1 text-xs font-medium shadow-md backdrop-blur">
          <FlaskConical className="size-3.5" />
          Demo
        </button>
      </>
    );
  }
  return (
    <>
      <DemoTour />
      <div
        role="region"
        aria-label="Demo mode"
        className={cn(
          'fixed left-3 md:left-[calc(var(--app-rail,0rem)+0.75rem)] z-50 flex max-w-[calc(100vw-1.5rem)] flex-row flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border bg-background/95 px-3 py-2 text-sm shadow-lg backdrop-blur',
          isMobile && panelOpen ? 'top-14' : 'bottom-3 max-md:bottom-17'
        )}>
        <span className="flex flex-row items-center gap-1.5 font-medium">
          <FlaskConical className="size-4" /> Demo machine
        </span>
        <SpeedControl />
        <Button size="sm" variant="outline" className="h-7 max-sm:h-8 px-2" onClick={openDemoTour}>
          <CircleHelp /> Tour
        </Button>
        <Button size="sm" className="h-7 max-sm:h-8 px-2" onClick={() => exitDemo('/start')}>
          <Wrench /> Set up my machine
        </Button>
        <Button size="sm" variant="outline" className="h-7 max-sm:h-8 px-2" onClick={() => exitDemo('/')}>
          <LogOut /> Exit
        </Button>
        {!hasToolpath && (
          <Button size="sm" variant="outline" className="h-7 px-2" onClick={() => navigate({ to: '/demo' })}>
            Reload demo job
          </Button>
        )}
        {isMobile && panelOpen && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-1.5 ml-auto"
            aria-label="Collapse demo banner"
            onClick={() => setMobileExpanded(false)}>
            <X className="size-3.5" />
          </Button>
        )}
      </div>
    </>
  );
}
