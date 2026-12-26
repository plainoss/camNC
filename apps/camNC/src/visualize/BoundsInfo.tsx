import { isManufacturingLocked } from '@/cam/machine/camMachine';
import { useMachineLockReason, useMachineSetupLocked } from '@/cam/machine/useMachineBusy';
import { useIsCameraReady, usePnPResult, useStore } from '@/store/store';
import { ClientOnly } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { Popover, PopoverContent, PopoverTrigger } from '@wbcnc/ui/components/popover';
import { AlertTriangle, Info } from 'lucide-react';
import { useState } from 'react';
import TimeAgo from 'react-timeago-i18n';
import { Vector3 } from 'three';
import { RecomputePnpButton } from './RecomputePnpButton';
import { getTimeAgoLocale } from './timeAgoLocale';
import {
  canFitInMachineBounds,
  centerToolpathOffset,
  checkToolpathBedFit,
  fitToolpathOffsetToBounds,
  hasFiniteXYBounds,
} from './toolpathTravel';
import { TooltipIconButton } from './toolbar/TooltipIconButton';

/** The camera pose result, only while a camera is in use. */
function useCameraPnPResult() {
  const pnpResult = usePnPResult();
  return useIsCameraReady() ? pnpResult : null;
}

export function BoundsInfo() {
  const bounds = useStore(s => s.toolpath?.getBounds());
  const machineBounds = useStore(s => s.machineBounds ?? null);
  const toolpathOffset = useStore(s => s.toolpathOffset);
  const setToolpathOffset = useStore(s => s.setToolpathOffset);
  const setupLocked = useMachineSetupLocked(false);
  const lockReason = useMachineLockReason(false);
  const pnpResult = useCameraPnPResult();
  const isOld = pnpResult ? Date.now() - pnpResult.lastPnPTime > 60_000 : false;
  const locale = getTimeAgoLocale(typeof navigator === 'undefined' ? undefined : navigator.language);

  const finiteBounds = hasFiniteXYBounds(bounds) ? bounds : null;
  const fit = finiteBounds && machineBounds && toolpathOffset ? checkToolpathBedFit(finiteBounds, toolpathOffset, machineBounds) : null;
  const fitsInBed = finiteBounds && machineBounds ? canFitInMachineBounds(finiteBounds, machineBounds) : true;
  const canUpdateOffset = typeof setToolpathOffset === 'function';

  function moveInsideBed() {
    if (isManufacturingLocked()) return;
    if (!finiteBounds || !machineBounds || !toolpathOffset || typeof setToolpathOffset !== 'function') return;
    const next = fitsInBed
      ? fitToolpathOffsetToBounds(finiteBounds, toolpathOffset, machineBounds)
      : centerToolpathOffset(finiteBounds, toolpathOffset, machineBounds);
    setToolpathOffset(new Vector3(next.x, next.y, next.z));
  }

  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">Toolpath Bounds</h3>
      {finiteBounds ? (
        <>
          <div className="grid gap-0.5 font-mono text-xs text-on-surface-variant">
            <div>
              X: [{finiteBounds.min.x.toFixed(2)}, {finiteBounds.max.x.toFixed(2)}]
            </div>
            <div>
              Y: [{finiteBounds.min.y.toFixed(2)}, {finiteBounds.max.y.toFixed(2)}]
            </div>
            <div>
              Z: [{finiteBounds.min.z.toFixed(2)}, {finiteBounds.max.z.toFixed(2)}]
            </div>
            {fit && (
              <>
                <div>
                  Bed X: [{fit.placed.minX.toFixed(2)}, {fit.placed.maxX.toFixed(2)}]
                </div>
                <div>
                  Bed Y: [{fit.placed.minY.toFixed(2)}, {fit.placed.maxY.toFixed(2)}]
                </div>
              </>
            )}
          </div>
          {fit && !fit.inBounds && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-md border border-error/40 bg-error-container/80 p-2 text-xs text-on-error-container">
              <div className="flex items-start gap-1.5 font-medium">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span>Out of machine travel by {fit.maxOverflowMm.toFixed(1)} mm</span>
              </div>
              {!fitsInBed && <div className="text-[11px] opacity-90">Toolpath exceeds machine travel; centering minimizes overhang.</div>}
              {canUpdateOffset && (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  className="h-7 w-full text-xs"
                  disabled={setupLocked}
                  title={setupLocked ? (lockReason ?? 'Locked while a machine job is active or pending review.') : undefined}
                  onClick={moveInsideBed}>
                  {fitsInBed ? 'Move inside bed' : 'Center on bed'}
                </Button>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="text-xs text-on-surface-variant">{bounds ? 'Empty toolpath (no moves)' : 'No program loaded'}</div>
      )}
      {pnpResult && (
        <>
          <h3 className="text-sm font-medium">PnP</h3>
          <div className="grid items-center gap-0.5 text-xs">
            <ClientOnly>
              <div className={`flex items-center gap-1 ${isOld ? 'bg-warning' : ''}`}>
                <span>
                  PnP computed <TimeAgo date={pnpResult.lastPnPTime} hideSeconds={false} locale={locale} />
                </span>
                <RecomputePnpButton />
              </div>
            </ClientOnly>
            {pnpResult.lastReprojectionError !== undefined && (
              <div className={pnpResult.lastReprojectionError > 2 ? 'text-error' : ''}>
                Reprojection error: {pnpResult.lastReprojectionError.toFixed(2)}px
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function BoundsInfoButton() {
  const [open, setOpen] = useState(false);
  const pnp = useCameraPnPResult();
  const isOld = pnp ? Date.now() - pnp.lastPnPTime > 60_000 : false;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <div>
          <TooltipIconButton
            label="Info"
            icon={<Info />}
            shortcut="i"
            onClick={() => setOpen(true)}
            className={isOld ? 'bg-warning' : ''}
          />
        </div>
      </PopoverTrigger>
      <PopoverContent>
        <BoundsInfo />
      </PopoverContent>
    </Popover>
  );
}
