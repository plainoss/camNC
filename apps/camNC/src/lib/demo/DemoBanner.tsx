import { RehearsalBanner } from '../rehearsal/RehearsalBanner';
import { useStore } from '@/store/store';
import { Link, useNavigate } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { cn } from '@wbcnc/ui/lib/utils';
import { CircleHelp, FlaskConical, LogOut, Wrench } from 'lucide-react';
import { useState } from 'react';
import { exitDemo, getRehearsalId, isDemoMode, isLocalPreviewDemo } from './demo-mode';
import { getDemoMachine } from './demo-machine';
import { DemoTour } from './DemoTour';
import { openDemoTour } from './tour-events';

const kSpeeds = [1, 4, 16];

function SpeedControl() {
  const [speed, setSpeed] = useState(() => getDemoMachine()?.speed ?? 4);
  return (
    <div className="flex flex-row items-center gap-1 text-xs" role="group" aria-label="Simulation speed">
      <span className="text-muted-foreground max-sm:sr-only">Speed</span>
      {kSpeeds.map(value => (
        <button
          key={value}
          type="button"
          aria-pressed={speed === value}
          className={cn(
            'inline-flex min-h-6 items-center justify-center rounded-full px-2.5 py-1 font-medium transition-colors',
            speed === value ? 'bg-secondary-container text-on-secondary-container' : 'text-on-surface-variant hover:bg-on-surface/8'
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
export function DemoBanner() {
  const navigate = useNavigate();
  const hasToolpath = useStore(s => !!s.toolpath);
  if (!isDemoMode()) return null;
  if (getRehearsalId()) return <RehearsalBanner />;
  const localPreview = isLocalPreviewDemo();
  return (
    <>
      <DemoTour />
      <div
        role="region"
        aria-label="Demo mode"
        className="dark scheme-dark fixed bottom-4 max-md:bottom-18 left-4 md:left-[calc(var(--app-rail,0rem)+1rem)] z-50 flex max-w-[calc(100vw-2rem)] max-sm:max-w-[calc(100vw-7.5rem)] flex-row flex-wrap items-center gap-x-2.5 gap-y-1.5 max-sm:gap-x-1.5 max-sm:gap-y-1 rounded-[24px] max-sm:rounded-[18px] border border-outline-variant/60 bg-surface-container-high/95 px-4 py-2 max-sm:px-3 max-sm:py-1.5 text-sm text-on-surface shadow-elevation-3 backdrop-blur-md">
        <span
          className="flex flex-row items-center gap-1.5 font-medium"
          title={
            localPreview
              ? 'Simulated local preview. Real machine setup and saved settings require sign-in or the desktop build.'
              : undefined
          }>
          <FlaskConical className="size-4 text-primary" />
          {localPreview ? (
            <>
              Local preview<span className="hidden sm:inline text-xs font-normal text-muted-foreground">· simulated machine</span>
            </>
          ) : (
            'Demo machine'
          )}
        </span>
        <SpeedControl />
        <Button size="sm" variant="ghost" className="h-7 px-2.5" onClick={openDemoTour}>
          <CircleHelp /> Tour
        </Button>
        {localPreview ? (
          <Button asChild size="sm" variant="outline" className="h-7 px-2.5">
            <Link to="/demo">Demo options</Link>
          </Button>
        ) : (
          <>
            <Button size="sm" className="h-7 px-3.5" onClick={() => exitDemo('/start')}>
              <Wrench /> Set up my machine
            </Button>
            <Button size="sm" variant="ghost" className="h-7 px-2.5" onClick={() => exitDemo('/')}>
              <LogOut /> Exit
            </Button>
          </>
        )}
        {!hasToolpath && (
          <Button size="sm" variant="outline" className="h-7 px-3" onClick={() => navigate({ to: '/demo' })}>
            Reload demo job
          </Button>
        )}
      </div>
    </>
  );
}
