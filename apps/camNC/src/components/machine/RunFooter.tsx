import { isManufacturingLocked, useCamMachine } from '@/cam/machine/camMachine';
import { useMachineLockReason } from '@/cam/machine/useMachineBusy';
import { getCncApi } from '@/lib/fluidnc/machine';
import {
  errorText,
  machineZeroPreview,
  moveTargetPreview,
  moveToolpathToMachineZero,
  setXYZeroFromToolpath,
  uploadAndRun,
  useJobChecklist,
  zeroAndRun,
  zeroXYAtBit,
} from '@/lib/machine/jobs';
import { checkTravel, nextRunStep } from '@/lib/machine/workflow';
import { alarmRecoveryPlan } from '@/lib/machine/alarms';
import { formatWcoZ, resolveZZeroTier } from '@/lib/machine/zZero';
import { hasProbeOrZeroCommand } from '@/visualize/gcodeChecks';
import { useStore } from '@/store/store';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@wbcnc/ui/components/alert-dialog';
import { Button } from '@wbcnc/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@wbcnc/ui/components/dropdown-menu';
import { toast } from '@wbcnc/ui/components/sonner';
import { cn } from '@wbcnc/ui/lib/utils';
import { AlertTriangle, Check, ChevronDown, CirclePlay, Ellipsis, MoveRight } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { DoneMenu } from './SetupStep';
import { ProbeZDialog } from './ProbeZDialog';
import { ZStatusStrip } from './ZStatusStrip';
import { useProbeZ } from './useProbeZ';

/** How long (ms) the main button stays locked once a step is done: a double press must not start the next one. */
const kSettleMs = 800;

const kStepLabels = { home: 'Home machine', run: 'Run job' };

/** Checklist items this footer shows as a check of its own, or that Run takes care of. */
const kHandledHere = new Set(['homed', 'xy-zero', 'z-zero']);

function report(promise: Promise<unknown>, what: string) {
  return promise.catch(err => toast.error(`${what} failed`, { description: errorText(err) }));
}

function DoneMark({ done, label, interactive = false }: { done: boolean; label: string; interactive?: boolean }) {
  if (!interactive) {
    return (
      <span
        className={cn(
          'inline-flex items-center gap-1.5 text-[11px] font-medium',
          done ? 'text-green-600 dark:text-green-400' : 'text-muted-foreground'
        )}>
        {done ? <Check className="size-3" /> : <span aria-hidden className="size-1.5 rounded-full bg-muted-foreground/60" />} {label}
      </span>
    );
  }
  return (
    <span
      className={cn(
        'inline-flex min-h-8 max-sm:min-h-9 items-center gap-1.5 rounded-md border px-2.5 py-0.5 text-[11px] font-medium shadow-2xs transition-colors hover:bg-muted/60',
        done ? 'border-green-500/40 bg-green-500/10 text-green-600 dark:text-green-400' : 'border-border/70 bg-background text-foreground'
      )}>
      {done ? <Check className="size-3" /> : <span aria-hidden className="size-1.5 rounded-full bg-muted-foreground/60" />} {label}
      <ChevronDown className="size-3 opacity-60" />
    </span>
  );
}

/** A menu row that's checked once it's done. */
function DoneItem({ done, children, ...item }: { done?: boolean } & React.ComponentProps<typeof DropdownMenuItem>) {
  return (
    <DropdownMenuItem {...item}>
      {children}
      {done && <Check className="ml-auto text-green-600 dark:text-green-400" />}
    </DropdownMenuItem>
  );
}

type Dialog = 'probe' | 'run' | 'keep';

/** Checklist warnings rendered in setup scroll flow (when docked) or directly above standalone RunFooter. */
export function JobWarningsBanner() {
  'use no memo';
  const api = getCncApi();
  const checklist = useJobChecklist();
  const lockReason = useMachineLockReason();
  const [mobileDetailsOpen, setMobileDetailsOpen] = useState(false);
  const controllerAlarm = api.state.value === 'Alarm';
  const idle = api.isConnected.value && api.state.value === 'Idle';
  const warnings = checklist.filter(item => !item.ok && !kHandledHere.has(item.id));
  if (controllerAlarm || warnings.length === 0) return null;
  const isAlarm = (item: (typeof checklist)[number]) => item.blocking && !item.zeroFirst;
  const outside = warnings.some(item => item.id === 'position');
  const hasDetails = warnings.some(item => !!item.details?.length);

  return (
    <div className="flex flex-col gap-1 rounded-lg border border-amber-500/30 bg-amber-500/5 px-2.5 py-1.5 sm:px-3 sm:py-2">
      <ul className="flex flex-col gap-0.5" data-testid="job-checklist">
        {warnings.map(item => (
          <li key={item.id} className="flex flex-row items-start gap-2 text-xs sm:text-sm">
            <AlertTriangle className={cn('mt-0.5 size-4 shrink-0', isAlarm(item) ? 'text-red-600' : 'text-amber-500')} />
            <span className={cn('text-amber-700 dark:text-amber-400', isAlarm(item) && 'text-red-700 dark:text-red-400')}>
              {item.label}
              {item.details && (
                <ul className={cn('list-disc pl-4 text-xs', !mobileDetailsOpen && 'hidden sm:block')}>
                  {item.details.map((detail, i) => (
                    <li key={i}>{detail}</li>
                  ))}
                </ul>
              )}
            </span>
          </li>
        ))}
      </ul>
      {hasDetails && (
        <button
          type="button"
          className="ml-6 self-start rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 max-sm:min-h-9 max-sm:px-3 text-xs font-medium text-amber-700 dark:text-amber-300 sm:hidden"
          onClick={() => setMobileDetailsOpen(o => !o)}>
          {mobileDetailsOpen ? 'Hide details' : 'Show details'}
        </button>
      )}
      {outside && (
        <Button
          size="sm"
          variant="outline"
          className="max-sm:h-10"
          disabled={!!lockReason || !idle}
          title="Jog the axes outside the travel 0.5 mm into it"
          onClick={() => report(api.moveIntoTravel(), 'Moving into the travel')}>
          <MoveRight /> Move into the travel
        </Button>
      )}
      {warnings.some(isAlarm) && (
        <p className="text-xs text-red-700 dark:text-red-400">
          {outside
            ? 'Move the machine into its travel first: FluidNC 3.9 stops any move from outside it, even a Z lift.'
            : 'Fix the travel problem above first: with soft limits on, the controller would stop this job with an alarm.'}
        </p>
      )}
    </div>
  );
}

/**
 * Pinned under the steps. The main button homes first if needed, then always keeps Run job accessible while the
 * contextual Z strip above it surfaces Probe Z / Zero Z here / Keep Z according to Z state.
 */
export function RunFooter({ docked = false }: { docked?: boolean } = {}) {
  'use no memo';
  const api = getCncApi();
  const checklist = useJobChecklist();
  const toolpath = useStore(s => s.toolpath);
  const offset = useStore(s => s.toolpathOffset);
  const toolDiameter = useStore(s => s.toolDiameter);
  const hasCamJob = useCamMachine(s => !!s.jobId);
  const midBoard = useCamMachine(s => s.midBoard);
  const zDatum = hasCamJob ? ('spoilboard' as const) : ('stock-top' as const);
  const { probe } = useProbeZ();
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [locked, setLocked] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const lockReason = useMachineLockReason();
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined);
  const switchDialogTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // The outline stays up while the dialog about running from there is open: the menu closing behind it mustn't hide it.
  const keepingZero = useRef(false);
  useEffect(
    () => () => {
      clearTimeout(settle.current);
      clearTimeout(switchDialogTimer.current);
      machineZeroPreview.value = false;
      moveTargetPreview.value = null;
    },
    []
  );

  const hasToolpath = !!toolpath;
  const idle = api.isConnected.value && api.state.value === 'Idle';
  const homed = api.homed.value;
  const wco = api.status.value?.wco;
  const workKnown = api.status.value?.workKnown ?? wco !== undefined;
  const zZeroedAt = api.zZeroedAt.value;
  const zZeroSource = api.zZeroSource?.value ?? null;
  const invalidatedReason = api.zInvalidatedReason?.value ?? null;
  const gcodeSetsZ = !!toolpath && hasProbeOrZeroCommand(toolpath.gcode);
  const zTier = resolveZZeroTier({
    zZeroedAt,
    gcodeSetsZ,
    wcoZ: wco?.z ?? null,
    workKnown,
    invalidatedReason,
  });
  const xyOk = !!checklist.find(i => i.id === 'xy-zero')?.ok;
  const step = nextRunStep({ homed });
  const warnings = checklist.filter(item => !item.ok && !kHandledHere.has(item.id));
  const blocked = warnings.some(item => item.blocking);

  const zero = api.currentZero.value;
  const movedBy = zero ? Math.hypot(offset.x - zero.x, offset.y - zero.y) : null;
  const zeroMoves = movedBy === null || movedBy >= 0.01;
  const travel = api.travel.value;
  // From the zero on the controller, the place doesn't count: only this run can stop on the old zero.
  const keepZero =
    toolpath && workKnown && wco && travel
      ? checkTravel({ toolpathBounds: toolpath.getBounds(), workOffset: wco, travel, gcode: toolpath.gcode })
      : null;

  /** Keeps the main button locked while `promise` runs and for a moment after. */
  const work = (promise: Promise<unknown>, what: string) => {
    clearTimeout(settle.current);
    setLocked(true);
    void report(promise, what).finally(() => {
      settle.current = setTimeout(() => setLocked(false), kSettleMs);
    });
  };
  const home = () => work(api.home(), 'Homing');
  const zeroHere = () => {
    if (isManufacturingLocked()) return;
    work(api.zeroAxes(['z']), 'Zeroing');
  };
  const confirmPriorZ = () => {
    if (typeof api.markZZeroed === 'function') api.markZZeroed('confirmed');
    else api.zZeroedAt.value = Date.now();
  };
  const markZNeeded = () => {
    if (typeof api.invalidateZZero === 'function') api.invalidateZZero('manual');
    else api.zZeroedAt.value = null;
  };
  const next = () => {
    if (isManufacturingLocked()) return;
    setRunError(null);
    if (step === 'home') home();
    else setDialog('run');
  };
  const hideZeroPreview = () => {
    if (!keepingZero.current) machineZeroPreview.value = false;
  };
  const closeDialog = () => {
    clearTimeout(switchDialogTimer.current);
    keepingZero.current = false;
    hideZeroPreview();
    setDialog(null);
  };
  const switchToProbeDialog = () => {
    closeDialog();
    // Wait for the closing AlertDialog's 200ms unmount animation so Radix FocusScope does not pull focus off ProbeZDialog.
    switchDialogTimer.current = setTimeout(() => setDialog('probe'), 220);
  };
  const previews = (show: () => void, hide: () => void) => ({ onFocus: show, onBlur: hide, onPointerEnter: show, onPointerLeave: hide });
  const zeroPreview = previews(() => (machineZeroPreview.value = true), hideZeroPreview);
  const movePreview = (target: { x: number; y: number } | null | undefined) =>
    previews(
      () => (moveTargetPreview.value = target ?? null),
      () => (moveTargetPreview.value = null)
    );
  const onMenuOpen = (open: boolean) => {
    if (open) return;
    moveTargetPreview.value = null;
    hideZeroPreview();
  };
  const runDescription = zeroMoves
    ? `Sets XY zero where the job is drawn${movedBy === null ? '' : ` (${movedBy.toFixed(0)} mm from the old zero)`}, uploads the G-code to a unique execution file on the SD card and starts it.`
    : `Keeps the XY zero, which is already where the job is drawn. Uploads the G-code to a unique execution file on the SD card and starts it.`;

  const buttonVariant = step === 'run' && zTier === 'needed' ? 'secondary' : 'default';
  const controllerAlarm = api.state.value === 'Alarm';
  const lastAlarm = api.lastAlarm?.value;
  const knownAlarm = lastAlarm && !lastAlarm.cleared ? lastAlarm : null;
  const alarmPlan = controllerAlarm ? alarmRecoveryPlan(knownAlarm, homed) : null;

  return (
    <>
      {!docked && <JobWarningsBanner />}
      <section
        aria-label="Run"
        className={
          docked
            ? 'shrink-0 flex flex-col gap-2 max-sm:gap-1 border-t bg-background px-3 py-2.5 max-sm:px-2.5 max-sm:py-1'
            : 'sticky bottom-0 z-10 -mx-3 -mb-3 mt-auto flex flex-col gap-2 border-t bg-background px-3 py-2.5 shadow-[0_-4px_12px_-8px_rgba(0,0,0,0.25)]'
        }>
        {controllerAlarm && alarmPlan ? (
          <p className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive" role="status">
            {alarmPlan.positionLost
              ? 'Clear the alarm above (Home all recommended) before running a job.'
              : 'Clear the alarm above before running a job (machine position stays valid).'}
          </p>
        ) : (
          <>
            <div className="flex flex-row flex-wrap items-center gap-x-3 gap-y-1">
              <DoneMenu disabled={!!lockReason} done={homed} label="Home" onChange={done => (api.homed.value = done)}>
                <DoneMark done={homed} label="Home" interactive />
              </DoneMenu>
              {hasToolpath && <DoneMark done={false} label="XY when you run" />}
            </div>
            <ZStatusStrip
              tier={zTier}
              gcodeSetsZ={gcodeSetsZ}
              datum={zDatum}
              wcoZ={workKnown && wco ? wco.z : null}
              zZeroedAt={zZeroedAt}
              zZeroSource={zZeroSource}
              invalidatedReason={invalidatedReason}
              toolDiameter={toolDiameter}
              homed={homed}
              disabled={!!lockReason || !idle || locked}
              canConfirm={!lockReason}
              onProbe={() => setDialog('probe')}
              onZeroHere={zeroHere}
              onConfirmPrior={confirmPriorZ}
              onMarkNeeded={markZNeeded}
            />
            <div className="flex flex-row gap-0.5">
              <Button
                size="lg"
                variant={buttonVariant}
                className="flex-1 max-sm:h-10 rounded-r-none"
                disabled={!!lockReason || !idle || locked || (step === 'run' && (blocked || !hasToolpath))}
                onClick={next}>
                {step === 'run' && <CirclePlay />} {kStepLabels[step]}
              </Button>
              <DropdownMenu onOpenChange={onMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <Button size="lg" variant={buttonVariant} className="max-sm:h-10 rounded-l-none px-3" aria-label="More actions">
                    <Ellipsis />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" side="top" className="w-64">
                  <DropdownMenuLabel className="text-xs text-muted-foreground">Setup</DropdownMenuLabel>
                  <DoneItem done={homed} disabled={!!lockReason || !idle} onClick={home}>
                    Home machine
                  </DoneItem>
                  <DoneItem done={zTier === 'verified'} disabled={!!lockReason || !idle} onClick={() => setDialog('probe')}>
                    Probe Z
                  </DoneItem>
                  <DropdownMenuItem disabled={!!lockReason || !idle || locked} onClick={zeroHere}>
                    Zero Z here
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-xs text-muted-foreground">XY zero</DropdownMenuLabel>
                  <DoneItem done={xyOk} disabled={!!lockReason || !idle || !hasToolpath} onClick={() => setXYZeroFromToolpath()}>
                    Set XY zero
                  </DoneItem>
                  <DropdownMenuItem
                    disabled={!!lockReason || !idle || !hasToolpath}
                    {...movePreview(offset)}
                    onClick={() => work(setXYZeroFromToolpath(true), 'Moving')}>
                    Set XY zero and move there
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!!lockReason || !idle}
                    {...movePreview(zero)}
                    onClick={() => work(api.goToXYZero(), 'Moving')}>
                    Move to XY zero
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={!!lockReason || !idle} onClick={() => zeroXYAtBit()}>
                    Zero XY at the bit
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!!lockReason || !idle || !hasToolpath}
                    {...zeroPreview}
                    onClick={() => moveToolpathToMachineZero()}>
                    Move job to the machine&apos;s zero
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuLabel className="text-xs text-muted-foreground">Run</DropdownMenuLabel>
                  <DropdownMenuItem
                    disabled={!!lockReason || !idle || !hasToolpath || !!keepZero?.blocking}
                    title={keepZero?.blocking ? keepZero.details?.join(' ') : undefined}
                    {...zeroPreview}
                    onClick={() => {
                      keepingZero.current = true;
                      machineZeroPreview.value = true;
                      setDialog('keep');
                    }}>
                    Run from the machine&apos;s zero
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {lockReason && <p className="text-sm text-amber-700 dark:text-amber-400">{lockReason}</p>}
            {runError && (
              <p role="alert" className="text-sm text-red-700 dark:text-red-400">
                {runError}
              </p>
            )}
          </>
        )}
        <ProbeZDialog
          open={dialog === 'probe'}
          onOpenChange={open => !open && closeDialog()}
          disabled={locked || !!lockReason || !idle}
          datum={zDatum}
          datumLocked={hasCamJob}
          onProbe={thickness => !isManufacturingLocked() && work(probe(thickness), 'Probing')}
          onZeroHere={zeroHere}
        />
        <AlertDialog open={dialog === 'run' || dialog === 'keep'} onOpenChange={open => !open && closeDialog()}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Run job?</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="flex flex-col gap-2">
                  <p>
                    {dialog === 'keep'
                      ? `Keeps the XY zero on the machine and cuts at the yellow outline, not where the job is drawn. Uploads the G-code to a unique execution file on the SD card and starts it.`
                      : runDescription}
                  </p>
                  {dialog === 'run' && midBoard && zeroMoves && (
                    <p className="text-amber-700 dark:text-amber-400">
                      This board already has cuts from the old zero. Unless you moved the board, this one will be out of line with them.
                    </p>
                  )}
                  {zTier === 'needed' && !gcodeSetsZ && (
                    <p className="text-amber-700 dark:text-amber-400">
                      {invalidatedReason === 'bit-swap'
                        ? 'The bit changed since Z was last set. Re-zero Z before cutting so the bit does not plunge too deep or cut air.'
                        : invalidatedReason === 'homed-after-z'
                          ? 'The machine was homed after Z was zeroed. Re-zero Z before cutting.'
                          : invalidatedReason === 'manual'
                            ? 'Z zero was marked as not done. Re-zero Z before cutting unless the controller already holds the right Z0.'
                            : 'Z zero has not been set yet. Re-zero Z before cutting unless the controller already holds the right Z0.'}
                    </p>
                  )}
                  {zTier === 'prior' && (
                    <p className="text-amber-700 dark:text-amber-400">
                      Using the controller&apos;s existing Z0 ({wco ? `${formatWcoZ(wco.z)} mm` : 'from before'}) set before connecting.
                    </p>
                  )}
                  {warnings.length > 0 && (
                    <ul className="list-disc pl-5 text-amber-700 dark:text-amber-400">
                      {warnings.map(w => (
                        <li key={w.id}>{w.label}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="sm:items-center">
              {zTier === 'needed' && !gcodeSetsZ && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={locked || !!lockReason || !idle}
                  className="sm:mr-auto"
                  onClick={switchToProbeDialog}>
                  Probe Z instead
                </Button>
              )}
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                disabled={locked || !!lockReason}
                onClick={() => {
                  if (isManufacturingLocked()) return;
                  setRunError(null);
                  const run = async () => {
                    // On confirmation the drawing and frozen board placement follow the physical zero too.
                    if (dialog === 'keep') {
                      if (!(await moveToolpathToMachineZero())) return;
                      await uploadAndRun();
                    } else await zeroAndRun();
                  };
                  work(
                    run().catch(err => {
                      const message = errorText(err);
                      setRunError(message);
                      toast.error('Run failed', { description: message });
                    }),
                    'Run'
                  );
                }}>
                {warnings.length || (zTier === 'needed' && !gcodeSetsZ) ? 'Run anyway' : 'Run'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </section>
    </>
  );
}
