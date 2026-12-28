import { getCncApi } from '@/lib/fluidnc/machine';
import { alarmRecoveryPlan, explainAlarm, kUnknownAlarmHelp, type AlarmPrimaryAction, type TravelBounds } from '@/lib/machine/alarms';
import { useMachineBoundsOrNull } from '@/store/store';
import { parseSoftLimitMessage } from '@wbcnc/fluidnc';
import { Button } from '@wbcnc/ui/components/button';
import { toast } from '@wbcnc/ui/components/sonner';
import { cn } from '@wbcnc/ui/lib/utils';
import { Home, LockOpen, OctagonX } from 'lucide-react';

function report(promise: Promise<unknown>, what: string) {
  return promise.catch(err => toast.error(`${what} failed`, { description: err instanceof Error ? err.message : String(err) }));
}

const fmt = (n: number) => n.toFixed(2);

/**
 * Shown while the controller is in Alarm: what happened, where, and ordered recovery steps with the
 * recommended primary action highlighted.
 */
export function AlarmCard({ onShowConsole }: { onShowConsole?: () => void }) {
  'use no memo';
  const api = getCncApi();
  const bounds = useMachineBoundsOrNull();
  // Status reports can show the alarm while (re)connecting, before commands are accepted.
  const connected = api.isConnected.value;
  const lastAlarm = api.lastAlarm.value;
  if (api.state.value !== 'Alarm') return null;

  const machineTravel = api.travel.value;
  const travel: TravelBounds = {
    ...(bounds
      ? { X: { min: bounds.min.x, max: bounds.max.x }, Y: { min: bounds.min.y, max: bounds.max.y } }
      : { ...(machineTravel?.x ? { X: machineTravel.x } : {}), ...(machineTravel?.y ? { Y: machineTravel.y } : {}) }),
    ...(machineTravel?.z ? { Z: machineTravel.z } : {}),
  };
  // Only an alarm the controller has not left since is the current one.
  const known = lastAlarm && !lastAlarm.cleared ? lastAlarm : null;
  const knownMessages = known ? known.messages.filter(m => known.code === 2 || !parseSoftLimitMessage(m)) : [];
  const help = known ? explainAlarm(known, travel) : { title: 'Alarm', ...kUnknownAlarmHelp };
  const plan = alarmRecoveryPlan(known, api.homed.value);
  const recent = known ? [] : api.consoleLines.value.slice(-5);

  const actions: { id: AlarmPrimaryAction; label: string; title?: string; icon: React.ReactNode; onClick: () => void }[] = [
    {
      id: 'reset',
      label: 'Reset',
      title: "Soft reset (Ctrl-X): clears the alarm's lock-out and the planner",
      icon: <OctagonX />,
      onClick: () => api.softReset(),
    },
    {
      id: 'home',
      label: 'Home all',
      icon: <Home />,
      onClick: () => report(api.home(), 'Homing'),
    },
    {
      id: 'unlock',
      label: 'Unlock',
      icon: <LockOpen />,
      onClick: () => report(api.unlock(), 'Unlock'),
    },
  ];
  const orderedActions = [...actions.filter(a => a.id === plan.primary), ...actions.filter(a => a.id !== plan.primary)];

  return (
    <div className="rounded-md bg-red-600 text-white p-3 text-sm flex flex-col gap-2" role="alert" data-testid="alarm-card">
      <div className="flex flex-row items-baseline justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <b>{help.title}</b>
          {!plan.positionLost && (
            <span className="shrink-0 whitespace-nowrap rounded bg-white/15 px-1.5 py-0.5 text-[11px] font-medium text-red-50">
              Position kept
            </span>
          )}
        </div>
        {known && <span className="shrink-0 whitespace-nowrap text-xs text-red-100">{new Date(known.at).toLocaleTimeString()}</span>}
      </div>
      <p>{help.cause}</p>
      <p className="text-red-50">
        <b>Fix:</b> {help.fix}
      </p>
      <ol className="list-decimal pl-4 space-y-0.5 text-xs text-red-50" aria-label="Recovery steps">
        {plan.steps.map((step, i) => (
          <li key={i}>{step}</li>
        ))}
      </ol>
      {known?.mpos && (
        <p className="text-xs text-red-100 font-mono">
          At machine X {fmt(known.mpos.x)} Y {fmt(known.mpos.y)} Z {fmt(known.mpos.z)}
          {known.job && ` · ${known.job.file.split('/').pop()} ${known.job.percent.toFixed(1)} %`}
        </p>
      )}
      {knownMessages.length > 0 && (
        <ul className="text-xs font-mono bg-red-700/60 rounded p-1.5 flex flex-col gap-0.5">
          {knownMessages.map((message, i) => (
            <li key={i}>[MSG:{message}]</li>
          ))}
        </ul>
      )}
      {recent.length > 0 && (
        <ul className="text-xs font-mono bg-red-700/60 rounded p-1.5 flex flex-col gap-0.5" aria-label="Last console lines">
          {recent.map((line, i) => (
            <li key={i} className="truncate">
              {line.text}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-row flex-wrap gap-2 items-center">
        {/* FluidNC answers some alarms (soft limits among them) with "Reset to continue": Unlock alone is refused then. */}
        {orderedActions.map(action => {
          const isPrimary = action.id === plan.primary;
          return (
            <Button
              key={action.id}
              size="sm"
              variant={isPrimary ? 'secondary' : 'outline'}
              disabled={!connected}
              title={action.title}
              className={cn(
                isPrimary
                  ? 'bg-white text-red-700 hover:bg-red-50 font-semibold shadow-sm'
                  : 'border-white/40 bg-red-700/40 text-white hover:bg-red-700/70 hover:text-white'
              )}
              onClick={action.onClick}>
              {action.icon} {action.label}
            </Button>
          );
        })}
        {onShowConsole && (
          <Button size="sm" variant="link" className="ml-auto px-1 text-white underline underline-offset-2" onClick={onShowConsole}>
            Show console
          </Button>
        )}
      </div>
    </div>
  );
}
