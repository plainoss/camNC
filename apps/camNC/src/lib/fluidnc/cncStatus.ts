import { ConsoleLine, MachineStatus, Position } from '@wbcnc/fluidnc';
import { AlarmRecord } from '../machine/alarms';
import { clearZZero, kWcoZTolerance, loadZZero, saveZZero, ZZeroSource } from '../machine/zZero';

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'permission-denied'
  | 'needs-permission'
  | 'unreachable'
  | 'other-tab'
  | 'taken-over';

export const kMaxConsoleLines = 500;
export const kAlarmContextBeforeMs = 3000;
export const kAlarmContextAfterMs = 1500;

export interface TimestampedMessage {
  text: string;
  at: number;
}

export interface SignalRef<T> {
  value: T;
}

export interface StatusTargets {
  status: SignalRef<MachineStatus | null>;
  jobStartedAt: SignalRef<number | null>;
  jobReadTo: SignalRef<{ file: string; percent: number } | null>;
  spindleInHold: SignalRef<boolean | undefined>;
  jobStartPos: SignalRef<{ file: string; mpos: Position } | null>;
  holdRequested: SignalRef<boolean>;
  alarm: SignalRef<{ code: number; message: string } | null>;
  lastAlarm: SignalRef<AlarmRecord | null>;
  zZeroedAt: SignalRef<number | null>;
  zZeroSource: SignalRef<ZZeroSource | null>;
  zInvalidatedReason: SignalRef<string | null>;
  host: SignalRef<string | null>;
}

export interface SessionStatusState {
  pauseHeldAt: number | null;
  awaitingJobStart: string | null;
  recentMessages: TimestampedMessage[];
  lastObservedWcoZ: number | null;
  lastSavedWcoZ: number | null;
  restoredZForConnection: boolean;
  ownZOpDepth: number;
  pendingOwnWco: boolean;
}

export function createSessionStatusState(): SessionStatusState {
  return {
    pauseHeldAt: null,
    awaitingJobStart: null,
    recentMessages: [],
    lastObservedWcoZ: null,
    lastSavedWcoZ: null,
    restoredZForConnection: false,
    ownZOpDepth: 0,
    pendingOwnWco: false,
  };
}

/** Jogs only start from these states. */
export function canJog(state: string | undefined | null) {
  return state === 'Idle' || state === 'Jog';
}

export function permissionToConnectionState(permission: PermissionState | null): ConnectionState {
  return permission === 'denied' ? 'permission-denied' : permission === 'prompt' ? 'needs-permission' : 'unreachable';
}

export function appendConsoleLine(lines: ConsoleLine[], line: ConsoleLine): ConsoleLine[] {
  return [...(lines.length >= kMaxConsoleLines ? lines.slice(-kMaxConsoleLines + 1) : lines), line];
}

export function pushAlarmContextMessage(
  recentMessages: TimestampedMessage[],
  lastAlarm: AlarmRecord | null,
  message: string,
  now = Date.now()
): { appendedToAlarm: AlarmRecord | null; recentMessages: TimestampedMessage[] } {
  if (lastAlarm && !lastAlarm.cleared && now - lastAlarm.at < kAlarmContextAfterMs && !/^INFO:\s*MSG,/i.test(message)) {
    return { appendedToAlarm: { ...lastAlarm, messages: [...lastAlarm.messages, message] }, recentMessages };
  }
  return {
    appendedToAlarm: null,
    recentMessages: [...recentMessages.filter(m => now - m.at < kAlarmContextBeforeMs), { text: message, at: now }],
  };
}

export function buildAlarmRecord(
  code: number,
  status: MachineStatus | null,
  recentMessages: TimestampedMessage[],
  now = Date.now()
): AlarmRecord {
  return {
    code,
    at: now,
    messages: recentMessages.filter(m => now - m.at < kAlarmContextBeforeMs).map(m => m.text),
    mpos: status?.mpos ?? null,
    job: status?.job ?? null,
  };
}

export function applyMarkZZeroed(session: SessionStatusState, t: StatusTargets, source: ZZeroSource, at = Date.now()): void {
  const status = t.status.value;
  const host = t.host.value;
  const isInApp = source === 'probe' || source === 'zero-here' || source === 'macro' || source === 'console';
  t.zZeroedAt.value = at;
  t.zZeroSource.value = source;
  t.zInvalidatedReason.value = null;
  session.pendingOwnWco = isInApp;
  const wcoFresh = status?.wcoReported ?? status?.workKnown;
  if (host && status && wcoFresh && !isInApp) {
    saveZZero(host, { wcoZ: status.wco.z, at, source });
    session.lastSavedWcoZ = status.wco.z;
  } else {
    session.lastSavedWcoZ = null;
  }
}

export function applyInvalidateZZero(session: SessionStatusState, t: StatusTargets, reason: string | null = null): void {
  t.zZeroedAt.value = null;
  t.zZeroSource.value = null;
  t.zInvalidatedReason.value = reason;
  session.lastSavedWcoZ = null;
  session.pendingOwnWco = false;
  if (t.host.value) clearZZero(t.host.value);
}

export function applyStatusFrame(
  session: SessionStatusState,
  t: StatusTargets,
  status: MachineStatus,
  host: string,
  updateLastAlarm: (host: string, alarm: AlarmRecord) => void,
  now = Date.now()
): void {
  const prevState = t.status.value?.state;
  const prevRead = t.jobReadTo.value;
  if (status.job && t.jobStartedAt.value === null) t.jobStartedAt.value = now;
  else if (!status.job && status.state !== 'Hold') t.jobStartedAt.value = null;
  if (status.job && (prevRead?.file !== status.job.file || status.job.percent > prevRead.percent)) t.jobReadTo.value = { ...status.job };
  else if (!status.job && status.state !== 'Hold') t.jobReadTo.value = null;

  const holding = (s: string | undefined) => s === 'Hold' || s === 'Door';
  const readOn = !!status.job && prevRead?.file === status.job.file && status.job.percent > prevRead.percent;
  if (!holding(status.state)) t.spindleInHold.value = undefined;
  else if (status.overridesReported) t.spindleInHold.value = status.spindleOn;
  else if (!holding(prevState) || readOn) t.spindleInHold.value = undefined;

  if (status.job && session.awaitingJobStart && status.job.file.endsWith(`/${session.awaitingJobStart}`)) {
    session.awaitingJobStart = null;
    t.jobStartPos.value = { file: status.job.file, mpos: status.mpos };
  }
  if ((status.state === 'Run' && prevState !== 'Run') || status.state === 'Idle' || status.state === 'Alarm') {
    t.holdRequested.value = false;
  }
  if (t.holdRequested.value && status.job) {
    if (session.pauseHeldAt === null) {
      if (status.state === 'Hold' && status.subState === 0) session.pauseHeldAt = status.job.percent;
    } else if (status.job.percent > session.pauseHeldAt) {
      t.holdRequested.value = false;
    }
  }
  t.status.value = status;
  if (status.wcoReported ?? status.workKnown) {
    const wcoZ = status.wco.z;
    if (session.lastObservedWcoZ === null) {
      session.lastObservedWcoZ = wcoZ;
      session.pendingOwnWco = false;
      if (!session.restoredZForConnection) {
        session.restoredZForConnection = true;
        if (t.zZeroedAt.value === null && t.zInvalidatedReason.value === null && Math.abs(wcoZ) > kWcoZTolerance) {
          const saved = loadZZero(host);
          if (saved && Math.abs(wcoZ - saved.wcoZ) <= kWcoZTolerance) {
            t.zZeroedAt.value = saved.at;
            t.zZeroSource.value = 'restored';
            session.lastSavedWcoZ = wcoZ;
          }
        }
      }
    } else if (session.ownZOpDepth === 0) {
      if (session.pendingOwnWco) {
        session.pendingOwnWco = false;
        session.lastObservedWcoZ = wcoZ;
      } else if (Math.abs(wcoZ - session.lastObservedWcoZ) > kWcoZTolerance) {
        session.lastObservedWcoZ = wcoZ;
        if (Math.abs(wcoZ) > kWcoZTolerance) applyMarkZZeroed(session, t, 'detected', now);
        else applyInvalidateZZero(session, t, null);
      }
    }
    if (
      t.zZeroedAt.value !== null &&
      !session.pendingOwnWco &&
      (session.lastSavedWcoZ === null || Math.abs(wcoZ - session.lastSavedWcoZ) > kWcoZTolerance)
    ) {
      saveZZero(host, { wcoZ, at: t.zZeroedAt.value, source: t.zZeroSource.value ?? 'probe' });
      session.lastSavedWcoZ = wcoZ;
    }
  }
  if (status.state !== 'Alarm' && t.alarm.value) t.alarm.value = null;
  const lastAlarm = t.lastAlarm.value;
  if (status.state !== 'Alarm' && lastAlarm && !lastAlarm.cleared) {
    session.recentMessages = [];
    updateLastAlarm(host, { ...lastAlarm, cleared: true });
  }
}
