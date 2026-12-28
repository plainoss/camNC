import { useBedEdit } from '@/cam/machine/bedEdit';
import { isManufacturingLocked, useCamMachine } from '@/cam/machine/camMachine';
import { saveMachinePlacement } from '@/cam/machine/saveMachinePlacement';
import { useMachineLockReason, useMachineSetupLocked } from '@/cam/machine/useMachineBusy';
import { getExistingCncApi } from '@/lib/fluidnc/machine';
import { stopTraceJobBounds, traceBoundsState, traceJobBounds, validateTraceBounds } from '@/lib/machine/traceBounds';
import { useIsCameraReady, usePnPResult, useStore } from '@/store/store';
import { ClientOnly } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { Popover, PopoverContent, PopoverTrigger } from '@wbcnc/ui/components/popover';
import { toast } from '@wbcnc/ui/components/sonner';
import { cn } from '@wbcnc/ui/lib/utils';
import { AlertCircle, AlertTriangle, Info } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import TimeAgo from 'react-timeago-i18n';
import { Vector3 } from 'three';
import { RecomputePnpButton } from './RecomputePnpButton';
import { useDepthView } from './depthViewStore';
import { type ToolInfo } from './guess-tools';
import { shapeFromToolInfo } from './stockSim/toolShapes';
import { getTimeAgoLocale } from './timeAgoLocale';
import { auditToolpath, formatAuditDuration, type ToolpathAuditWarning } from './toolpathAudit';
import {
  canFitInMachineBounds,
  centerToolpathOffset,
  checkToolpathBedFit,
  fitToolpathOffsetToBounds,
  hasFiniteXYBounds,
  snapToolpathOffsetToBedOrigin,
  type XYBounds,
} from './toolpathTravel';
import { TooltipIconButton } from './toolbar/TooltipIconButton';

/** The camera pose result, only while a camera is in use. */
function useCameraPnPResult() {
  const pnpResult = usePnPResult();
  return useIsCameraReady() ? pnpResult : null;
}

function formatLengthMm(mm: number): string {
  if (!Number.isFinite(mm) || mm <= 0) return '0 mm';
  if (mm >= 1000) return `${(mm / 1000).toFixed(2)} m`;
  return `${Math.round(mm)} mm`;
}

function formatFootprintMm(mm: number): string {
  if (!Number.isFinite(mm) || mm <= 0) return '0';
  return mm.toFixed(2).replace(/\.?0+$/, '');
}

/** Human-readable tool summary preserving `T<n> ⌀<D>mm` and adding V-bit, ball, or roundover geometry. */
// oxlint-disable-next-line react/only-export-components -- pure formatting helper exported for reuse and unit testing alongside BoundsInfo
export function formatToolSummary(info: ToolInfo): string {
  const base = `T${info.tool} ⌀${info.diameter}mm`;
  const shape = shapeFromToolInfo(info);
  switch (shape.kind) {
    case 'vbit': {
      const included = Number(((shape.halfAngle ?? 45) * 2).toFixed(3));
      return `${base} ${included}° V`;
    }
    case 'ball':
      return `${base} ball`;
    case 'roundover': {
      const r = shape.roundoverRadius;
      return r !== undefined && r > 0 ? `${base} R${Number(r.toFixed(3))} roundover` : `${base} roundover`;
    }
    case 'flat':
      return base;
  }
}

function WarningIcon({ severity }: { severity: ToolpathAuditWarning['severity'] }) {
  if (severity === 'error') return <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />;
  if (severity === 'warn') return <AlertCircle className="mt-0.5 size-3.5 shrink-0" />;
  return <Info className="mt-0.5 size-3.5 shrink-0" />;
}

function TraceBoundsControls({
  finiteBounds,
  machineBounds,
  toolpathOffset,
  setupLocked,
}: {
  finiteBounds: XYBounds;
  machineBounds: XYBounds | null;
  toolpathOffset: { x: number; y: number } | null | undefined;
  setupLocked: boolean;
}) {
  'use no memo';
  const api = getExistingCncApi() ?? null;
  const isConnected = api?.isConnected?.value ?? false;
  const machineState = api?.state?.value ?? null;
  const travel = api?.travel?.value ?? null;
  const hasActiveJob = api?.jobProgress?.value != null || api?.jobStartedAt?.value != null;
  const traceState = traceBoundsState.value;
  const [traceError, setTraceError] = useState<string | null>(null);

  useEffect(() => {
    if (isConnected && machineState === 'Idle') {
      api?.ensureTravel?.();
    }
  }, [api, isConnected, machineState]);

  const validation = validateTraceBounds({
    localBounds: finiteBounds,
    offset: toolpathOffset,
    machineBounds,
    travel,
    isConnected,
    machineState,
    isLocked: setupLocked,
    hasActiveJob,
  });

  async function handleTraceClick() {
    if (traceState.active) {
      stopTraceJobBounds();
      return;
    }
    if (!api) return;
    setTraceError(null);
    try {
      await traceJobBounds(api, {
        localBounds: finiteBounds,
        offset: toolpathOffset,
        machineBounds,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      setTraceError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <Button
        type="button"
        size="sm"
        variant={traceState.active ? 'destructive' : 'outline'}
        className="h-7 w-full px-2 text-xs"
        disabled={!traceState.active && !validation.ok}
        title={
          traceState.active
            ? 'Stop tracing job bounds'
            : validation.ok
              ? 'Dry-run bit (spindle off, safe Z) around placed toolpath bounds'
              : validation.reason
        }
        onClick={() => void handleTraceClick()}>
        {traceState.active ? 'Stop trace' : 'Trace bounds'}
      </Button>
      {traceState.active && (
        <div className="text-[11px] text-on-surface-variant">
          Tracing corner {traceState.step}/{traceState.total}…
        </div>
      )}
      {traceError && (
        <div role="alert" className="text-[11px] text-error">
          {traceError}
        </div>
      )}
    </div>
  );
}

export function BoundsInfo() {
  const toolpath = useStore(s => s.toolpath);
  const stockHeight = useStore(s => s.stockHeight ?? 0);
  const bounds = toolpath?.getBounds();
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
  const chosenZeroAt = useDepthView(s => s.zeroAt);
  const canUpdateOffset = typeof setToolpathOffset === 'function';
  const audit = useMemo(() => auditToolpath(toolpath, stockHeight, chosenZeroAt), [toolpath, stockHeight, chosenZeroAt]);

  function applyOffset(next: { x: number; y: number; z: number }) {
    if (isManufacturingLocked() || setupLocked) return;
    if (typeof setToolpathOffset !== 'function') return;
    if (!Number.isFinite(next.x) || !Number.isFinite(next.y) || !Number.isFinite(next.z)) return;
    setToolpathOffset(new Vector3(next.x, next.y, next.z));
    const { jobId, overlay } = useCamMachine.getState();
    const boardId = overlay?.boardId;
    if (!jobId || !boardId) return;
    const side = overlay.side ?? 'a';
    const place = useBedEdit.getState().place;
    if (place) {
      place({ x: next.x, y: next.y });
      return;
    }
    const stillCurrent = () => {
      const s = useCamMachine.getState();
      return s.jobId === jobId && s.overlay?.boardId === boardId && (s.overlay?.side ?? 'a') === side && !isManufacturingLocked();
    };
    void saveMachinePlacement(next.x, next.y, stillCurrent, { preserveUnsetDeg: true }).catch(err => {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (!stillCurrent()) return;
      toast.error('Unable to save board placement', { description: err instanceof Error ? err.message : String(err) });
    });
  }

  function moveInsideBed() {
    if (isManufacturingLocked() || setupLocked) return;
    if (!finiteBounds || !machineBounds || !toolpathOffset) return;
    const next = fitsInBed
      ? fitToolpathOffsetToBounds(finiteBounds, toolpathOffset, machineBounds)
      : centerToolpathOffset(finiteBounds, toolpathOffset, machineBounds);
    applyOffset(next);
  }

  function centerOnBed() {
    if (isManufacturingLocked() || setupLocked) return;
    if (!finiteBounds || !machineBounds || !toolpathOffset) return;
    applyOffset(centerToolpathOffset(finiteBounds, toolpathOffset, machineBounds));
  }

  function snapToBedOrigin() {
    if (isManufacturingLocked() || setupLocked) return;
    if (!finiteBounds || !machineBounds || !toolpathOffset) return;
    applyOffset(snapToolpathOffsetToBedOrigin(finiteBounds, toolpathOffset, machineBounds));
  }

  const lockedTitle = setupLocked ? (lockReason ?? 'Locked while a machine job is active or pending review.') : undefined;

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
            <div>
              Size: {formatFootprintMm(finiteBounds.max.x - finiteBounds.min.x)} ×{' '}
              {formatFootprintMm(finiteBounds.max.y - finiteBounds.min.y)} mm · ΔZ{' '}
              {formatFootprintMm(
                Number.isFinite(finiteBounds.min.z) && Number.isFinite(finiteBounds.max.z) ? finiteBounds.max.z - finiteBounds.min.z : 0
              )}{' '}
              mm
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
                  title={lockedTitle}
                  onClick={moveInsideBed}>
                  {fitsInBed ? 'Move inside bed' : 'Center on bed'}
                </Button>
              )}
            </div>
          )}
          {machineBounds && canUpdateOffset && fit?.inBounds && (
            <div className="flex gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 flex-1 px-2 text-xs"
                disabled={setupLocked}
                title={lockedTitle ?? 'Center toolpath on machine bed'}
                onClick={centerOnBed}>
                Center
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 flex-1 px-2 text-xs"
                disabled={setupLocked}
                title={lockedTitle ?? 'Place toolpath lower-left at bed origin'}
                onClick={snapToBedOrigin}>
                Bed 0,0
              </Button>
            </div>
          )}
          <TraceBoundsControls
            finiteBounds={finiteBounds}
            machineBounds={machineBounds}
            toolpathOffset={toolpathOffset}
            setupLocked={setupLocked}
          />
        </>
      ) : (
        <div className="text-xs text-on-surface-variant">{bounds ? 'Empty toolpath (no moves)' : 'No program loaded'}</div>
      )}
      {audit && (
        <>
          <h3 className="text-sm font-medium">Program</h3>
          <div className="grid gap-0.5 text-xs text-on-surface-variant">
            <div>
              Est. time:{' '}
              <span className="font-mono text-on-surface">
                {formatAuditDuration(audit.estimatedSeconds)}
                {audit.manualPauseCount > 0 && ` (+${audit.manualPauseCount} pause${audit.manualPauseCount > 1 ? 's' : ''})`}
                {!audit.complete && ' (partial)'}
              </span>
            </div>
            <div className="font-mono">
              Cut: {formatLengthMm(audit.cutLengthMm)} · Rapid: {formatLengthMm(audit.rapidLengthMm)}
            </div>
            <div className="font-mono">
              Plunges: {audit.plunges} · Z levels: {audit.zLevelsCount}
            </div>
            {audit.tools.length > 0 && (
              <div>
                {audit.tools.length === 1 ? 'Tool' : 'Tools'}:{' '}
                <span className="font-mono">{audit.tools.map(formatToolSummary).join(', ')}</span>
              </div>
            )}
          </div>
          {audit.warnings.length > 0 && (
            <>
              <h3 className="text-sm font-medium">Checks</h3>
              <div className="flex flex-col gap-1.5">
                {audit.warnings.map(warning => (
                  <div
                    key={warning.id}
                    role={warning.severity === 'error' ? 'alert' : undefined}
                    className={cn(
                      'flex items-start gap-1.5 rounded-md border p-2 text-xs',
                      warning.severity === 'error' && 'border-error/40 bg-error-container/80 text-on-error-container',
                      warning.severity === 'warn' && 'border-amber-500/40 bg-amber-500/15 text-amber-900 dark:text-amber-100',
                      warning.severity === 'info' && 'border-outline-variant/40 bg-surface-container-high text-on-surface-variant'
                    )}>
                    <WarningIcon severity={warning.severity} />
                    <span>{warning.message}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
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
  const toolpath = useStore(s => s.toolpath);
  const stockHeight = useStore(s => s.stockHeight ?? 0);
  const chosenZeroAt = useDepthView(s => s.zeroAt);
  const audit = useMemo(() => auditToolpath(toolpath, stockHeight, chosenZeroAt), [toolpath, stockHeight, chosenZeroAt]);
  const hasAuditError = audit?.warnings.some(w => w.severity === 'error') ?? false;
  const hasAuditWarn = audit?.warnings.some(w => w.severity === 'warn') ?? false;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <div className="relative">
          <TooltipIconButton
            label="Info"
            icon={<Info />}
            shortcut="i"
            onClick={() => setOpen(true)}
            className={isOld ? 'bg-warning' : ''}
          />
          {(hasAuditError || hasAuditWarn) && (
            <span
              aria-hidden="true"
              data-testid="bounds-info-badge"
              className={cn(
                'pointer-events-none absolute top-1.5 right-1.5 size-2 rounded-full',
                hasAuditError ? 'bg-error' : 'bg-amber-400'
              )}
            />
          )}
        </div>
      </PopoverTrigger>
      <PopoverContent>
        <BoundsInfo />
      </PopoverContent>
    </Popover>
  );
}
