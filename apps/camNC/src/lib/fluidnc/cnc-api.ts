import { batch, computed, signal } from '@preact/signals-react';
import {
  BuildInfo,
  ConsoleLine,
  deleteSdFile,
  FirmwareVariant,
  FluidncProtocol,
  FluidncSocket,
  kOffsetCodes,
  listSdFiles,
  MachineStatus,
  normalizeHost,
  ParsedOffset,
  Position,
  ProbeResult,
  readConfigText,
  MachineTravel,
  readAxisTravel,
  readMachineBounds,
  readMaxRateXY,
  Realtime,
  runSdFile,
  uploadSdFile,
  UploadOptions,
} from '@wbcnc/fluidnc';
import { AlarmRecord, loadLastAlarm, saveLastAlarm } from '../machine/alarms';
import { Macro, macroCommands } from '../machine/macros';
import { kIntoTravel, OutsideTravel, outsideTravel } from '../machine/workflow';
import { clearZZero, commandSetsZZero, kWcoZTolerance, loadZZero, saveZZero, ZZeroSource } from '../machine/zZero';
import { waitForSignal } from '../signals-helper';
import { isLoopbackPage, localNetworkPermission } from './machine-support';
import { workOffsetCommand } from './work-offset';

export type ConnectionState =
  /** No host configured, or disconnected on purpose */
  | 'disconnected'
  | 'connecting'
  | 'connected'
  /** Chrome's local network access permission was denied */
  | 'permission-denied'
  /** No socket opened and Chrome has not been granted local network access yet (the prompt is pending or was dismissed) */
  | 'needs-permission'
  /** Nothing answered: wrong IP, controller off, or another network */
  | 'unreachable'
  /** Another camNC tab holds the machine */
  | 'other-tab'
  /** Another camNC tab took the machine over from this one */
  | 'taken-over';

const kLockName = 'camnc-machine';
/** Only report 'other-tab' if the lock is still held after this long. */
const kOtherTabDelayMs = 300;
const kMaxConsoleLines = 500;
/** Controller messages this long before an alarm are kept with it (FluidNC logs the cause just before `ALARM:N`). */
const kAlarmContextBeforeMs = 3000;
/** …and this long after it (e.g. `[MSG:ERR: Reset to continue]`). */
const kAlarmContextAfterMs = 1500;
/** Click-to-jog feed when the controller does not report its max rate. */
const kFallbackJogFeed = 3000;
/** How far (mm) to lift Z before a move to XY zero on a machine not homed since connecting. */
const kLiftUnhomed = 10;
/** Feed (mm/min) for the short jog back into the travel. */
const kIntoTravelFeed = 600;
/**
 * After homing, an axis this little outside its travel (mm) is the controller's own step rounding, not a wrong
 * config: camNC jogs it back in right away (see {@link CncApi.home}).
 */
const kHomingSlip = 0.1;

/** Jogs only start from these states. */
export function canJog(state: string | undefined | null) {
  return state === 'Idle' || state === 'Jog';
}

/**
 * The machine connection used throughout camNC. Wraps {@link FluidncProtocol} in Preact signals.
 *
 * Safety rules: commands fail immediately (reject) while disconnected, nothing is re-sent after a reconnect,
 * feed hold/resume/reset are realtime bytes outside the queue, and only one tab can hold the connection.
 */
export class CncApi {
  public readonly connection = signal<ConnectionState>('disconnected');
  public readonly host = signal<string | null>(null);
  public readonly variant = signal<FirmwareVariant | null>(null);
  public readonly firmware = signal<BuildInfo | null>(null);
  public readonly status = signal<MachineStatus | null>(null);
  public readonly alarm = signal<{ code: number; message: string } | null>(null);
  /**
   * The controller's last message of the current job, for the pause card. Cleared when a job starts; replies to the
   * queries camNC sends while connecting (`$I`'s "Machine: …", the report interval) are left out, as they belong to no
   * job and would read as the reason for a pause.
   */
  public readonly lastMessage = signal<string | null>(null);
  /**
   * The last alarm with its context (messages, position, job), kept per host for this tab so that it survives a
   * reload. Unlike {@link alarm}, it stays after the alarm is cleared.
   */
  public readonly lastAlarm = signal<AlarmRecord | null>(null);
  public readonly consoleLines = signal<ConsoleLine[]>([]);
  public readonly coordinateOffsets = signal<Map<string, Position>>(new Map());
  public readonly modals = signal<Set<string>>(new Set());

  public readonly machinePos = computed(() => this.status.value?.mpos);
  public readonly workPos = computed(() => this.status.value?.wpos);
  public readonly state = computed(() => this.status.value?.state ?? null);
  public readonly overrides = computed(() => this.status.value?.overrides ?? { feed: 100, rapid: 100, spindle: 100 });
  public readonly jobProgress = computed(() => this.status.value?.job ?? null);
  public readonly currentOffsetModal = computed(() => kOffsetCodes.find(code => this.modals.value.has(code)));
  /** Work zero (offset of the active WCS) in machine coordinates. */
  public readonly currentZero = signal<Position | null>(null);
  /** `$H` completed since connecting (FluidNC does not report it). Cleared by alarms and resets. */
  public readonly homed = signal(false);
  /** When Z zero was last set from camNC (probe or "Zero Z"), for the pre-job checklist. */
  public readonly zZeroedAt = signal<number | null>(null);
  /** How Z zero was established in this session or restored from storage. */
  public readonly zZeroSource = signal<ZZeroSource | null>(null);
  /** Why Z zero was explicitly invalidated (e.g. 'bit-swap' or 'manual'), overriding prior controller offsets. */
  public readonly zInvalidatedReason = signal<string | null>(null);
  /**
   * camNC sent the feed hold (Pause, Stop) the controller is in or going into. FluidNC reports a program pause (M0) as
   * the same Hold, so this is what tells the user's Pause apart from one. Cleared by Resume, when a job starts, and once
   * the job runs again or ends.
   */
  public readonly holdRequested = signal(false);
  /** The furthest the controller has read the running SD file (FluidNC reads forward only), for the start pause. */
  public readonly jobReadTo = signal<{ file: string; percent: number } | null>(null);
  /**
   * The spindle state from a report sent during the current hold (Hold or Door), so known to be the state while held;
   * `undefined` until such a report, which FluidNC sends every few reports. {@link MachineStatus.spindleOn} alone may be
   * from before the hold, e.g. from before an M3 the job ran since.
   */
  public readonly spindleInHold = signal<boolean | undefined>(undefined);
  /** The SD percent once camNC's Pause had held the job, see {@link holdRequested}. */
  private pauseHeldAt: number | null = null;
  /**
   * Machine position in the first report of a job camNC started in this tab, so that a hold can tell nothing has moved
   * since. Not known for a job found running (after a reload): it may have moved before.
   */
  public readonly jobStartPos = signal<{ file: string; mpos: Position } | null>(null);
  /** The SD file {@link runFile} started, until its first report: only that one's start position is recorded. */
  private awaitingJobStart: string | null = null;
  /** When the current SD job was first seen running, for the time estimate. */
  public readonly jobStartedAt = signal<number | null>(null);
  public readonly isConnected = computed(() => this.connection.value === 'connected');
  public readonly canJog = computed(() => this.isConnected.value && canJog(this.state.value));

  /** Notified when the controller reports a detected transport, so callers can persist it. */
  public onVariantDetected: ((variant: FirmwareVariant) => void) | null = null;

  private protocol: FluidncProtocol | null = null;
  private releaseLock: (() => void) | null = null;
  private lockAbort: AbortController | null = null;
  /** Bumped by every connect/disconnect, so that late lock grants of an older attempt are ignored. */
  private attempt = 0;
  /** Variant passed to {@link connect}, reused by {@link takeOver}. */
  private variantHint: FirmwareVariant | undefined;
  private readonly zeroTimeoutMs = 5000;
  /** Recent controller messages, for the context of the next alarm. */
  private recentMessages: { text: string; at: number }[] = [];
  /** XY max rate of the connected controller, read on the first click-to-jog. */
  private maxRateXY: Promise<number> | null = null;
  /** Axis travel of the connected controller (null per axis when unknown), read on demand while idle. */
  public readonly travel = signal<MachineTravel | null>(null);
  private travelRead: Promise<void> | null = null;
  private modalsRead: Promise<void> | null = null;
  private lastObservedWcoZ: number | null = null;
  private lastSavedWcoZ: number | null = null;
  private restoredZForConnection = false;
  private ownZOpDepth = 0;
  /** Waiting for the next live `|WCO:` status frame after an in-app Z-setting command. */
  private pendingOwnWco = false;
  /** True after sending `G91` until `G90` has been acknowledged by the controller. */
  private pendingAbsoluteMode = false;

  /** `WebSocketImpl` and `fetchImpl` can be swapped for a simulated controller (demo mode, tests). */
  constructor(
    private readonly WebSocketImpl?: typeof WebSocket,
    private readonly fetchImpl?: typeof fetch,
    /** A controller simulated in the page (demo mode). It never competes for the Web Lock that protects real hardware. */
    private readonly simulated = false
  ) {}

  /** Connect to `host`, replacing any previous connection. */
  connect(host: string, variant?: FirmwareVariant) {
    host = normalizeHost(host);
    if (!host) return this.disconnect();
    if (this.protocol && this.host.value === host) return;
    this.disconnect();
    this.homed.value = false;
    this.zZeroedAt.value = null;
    this.zZeroSource.value = null;
    this.zInvalidatedReason.value = null;
    this.lastObservedWcoZ = null;
    this.lastSavedWcoZ = null;
    this.restoredZForConnection = false;
    this.ownZOpDepth = 0;
    this.pendingOwnWco = false;
    this.pendingAbsoluteMode = false;
    this.holdRequested.value = false;
    this.jobReadTo.value = null;
    this.jobStartPos.value = null;
    this.awaitingJobStart = null;
    this.lastMessage.value = null;
    this.lastAlarm.value = loadLastAlarm(host);
    this.host.value = host;
    this.connection.value = 'connecting';
    this.variantHint = variant;
    this.acquireLockThen(() => this.open(host, variant));
  }

  /**
   * Take the machine over from the camNC tab that holds it (after 'other-tab'), or back after 'taken-over'. The other
   * tab disconnects; a job running from the SD card keeps running on the controller.
   */
  takeOver() {
    const host = this.host.value;
    if (!host || this.protocol) return;
    this.attempt++;
    this.lockAbort?.abort();
    this.connection.value = 'connecting';
    this.acquireLockThen(() => this.open(host, this.variant.value ?? this.variantHint), { steal: true });
  }

  disconnect() {
    this.attempt++;
    this.lockAbort?.abort();
    this.lockAbort = null;
    this.protocol?.stop();
    this.protocol = null;
    this.modalsRead = null;
    this.pendingAbsoluteMode = false;
    this.releaseLock?.();
    this.releaseLock = null;
    batch(() => {
      this.connection.value = 'disconnected';
      this.status.value = null;
      this.host.value = null;
    });
  }

  /** Reconnect now instead of after the backoff, if a connection is wanted but currently down. */
  retryNow() {
    this.protocol?.socket.retryNow();
  }

  /**
   * Hold the Web Lock for as long as we are connected. Waits (as 'other-tab') while another tab has it.
   *
   * Lock callbacks run asynchronously, so a reconnect (disconnect + connect in one go) can get the lock granted to the
   * attempt it just cancelled. Each attempt therefore has a token: a stale attempt releases the lock at once and never
   * opens a connection.
   */
  private acquireLockThen(open: () => void, { steal = false } = {}) {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
    if (!locks || this.simulated) {
      open();
      return;
    }
    const attempt = this.attempt;
    const abort = new AbortController();
    this.lockAbort = abort;
    const stale = () => abort.signal.aborted || attempt !== this.attempt;
    const hold = () => {
      if (stale()) return null;
      return new Promise<void>(release => {
        this.releaseLock = release;
        open();
      });
    };
    // The holder's request rejects with an AbortError when another tab steals the lock ("Take over").
    const onLost = (err: unknown) => {
      if (stale() || !this.releaseLock || (err as Error)?.name !== 'AbortError') return;
      this.lockStolen();
    };
    if (steal) {
      void locks.request(kLockName, { steal: true }, () => hold()).catch(onLost);
      return;
    }
    void locks
      .request(kLockName, { ifAvailable: true }, lock => (lock ? hold() : null))
      .then(result => {
        if (result !== null || stale() || this.releaseLock) return;
        // Usually the lock is only still held by our own cancelled attempt, which releases it right away.
        const otherTab = setTimeout(() => {
          if (!stale() && !this.releaseLock) this.connection.value = 'other-tab';
        }, kOtherTabDelayMs);
        return locks.request(kLockName, { signal: abort.signal }, () => hold()).finally(() => clearTimeout(otherTab));
      })
      .catch(onLost);
  }

  /** Another tab took the lock: stop using the machine at once, but keep the host so it can be taken back. */
  private lockStolen() {
    this.attempt++;
    this.protocol?.stop();
    this.protocol = null;
    this.modalsRead = null;
    this.pendingAbsoluteMode = false;
    this.releaseLock = null;
    batch(() => {
      this.connection.value = 'taken-over';
      this.status.value = null;
    });
  }

  private open(host: string, variant?: FirmwareVariant) {
    this.maxRateXY = null;
    this.travel.value = null;
    this.travelRead = null;
    this.modalsRead = null;
    this.lastObservedWcoZ = null;
    this.lastSavedWcoZ = null;
    this.restoredZForConnection = false;
    this.pendingOwnWco = false;
    this.pendingAbsoluteMode = false;
    const socket = new FluidncSocket({ host, variant, WebSocketImpl: this.WebSocketImpl });
    const protocol = new FluidncProtocol(socket);
    this.protocol = protocol;

    protocol.on('connected', ({ variant, buildInfo }) => {
      if (this.protocol !== protocol) return;
      batch(() => {
        this.variant.value = variant;
        this.firmware.value = buildInfo;
        this.connection.value = 'connected';
      });
      this.onVariantDetected?.(variant);
    });
    protocol.on('disconnected', ({ wasOpen }) => {
      if (this.protocol !== protocol) return;
      this.status.value = null;
      if (wasOpen) {
        this.connection.value = 'connecting';
        return;
      }
      // A page on localhost reaches the LAN without asking, so only a public page can be missing the permission.
      void (isLoopbackPage() ? Promise.resolve(null) : localNetworkPermission(host)).then(permission => {
        if (this.protocol !== protocol || protocol.isConnected()) return;
        // 'granted' (or no such permission in this browser) means the network is the problem, not Chrome.
        this.connection.value =
          permission === 'denied' ? 'permission-denied' : permission === 'prompt' ? 'needs-permission' : 'unreachable';
      });
    });
    protocol.on('status', status => {
      batch(() => {
        // 4.x drops the SD field while in Hold, so only a finished job (not Hold) clears the start time.
        if (status.job && this.jobStartedAt.value === null) this.jobStartedAt.value = Date.now();
        if (!status.job && status.state !== 'Hold') this.jobStartedAt.value = null;
        const read = this.jobReadTo.value;
        if (status.job && (read?.file !== status.job.file || status.job.percent > read.percent)) this.jobReadTo.value = { ...status.job };
        else if (!status.job && status.state !== 'Hold') this.jobReadTo.value = null;
        // A new hold, or the job read on (it ran in between, the Run report missed): what was known is from before.
        const holding = (state: string | undefined) => state === 'Hold' || state === 'Door';
        const readOn = !!status.job && read?.file === status.job.file && status.job.percent > read.percent;
        if (!holding(status.state)) this.spindleInHold.value = undefined;
        else if (status.overridesReported) this.spindleInHold.value = status.spindleOn;
        else if (!holding(this.status.value?.state) || readOn) this.spindleInHold.value = undefined;
        if (status.job && this.awaitingJobStart && status.job.file.endsWith(`/${this.awaitingJobStart}`)) {
          this.awaitingJobStart = null;
          this.jobStartPos.value = { file: status.job.file, mpos: status.mpos };
        }
        // Run after anything but Run means the hold is over. Run after Run can be a report sent just before the controller
        // took the Pause, so it does not.
        const runsAgain = status.state === 'Run' && this.status.value?.state !== 'Run';
        if (runsAgain || status.state === 'Idle' || status.state === 'Alarm') this.holdRequested.value = false;
        // Reading on past where the Pause held the file also means the job ran again, if the Run report was missed. Taken
        // once the hold is complete (Hold:0): while it slows down, the controller still reads lines into the planner.
        if (this.holdRequested.value && status.job) {
          if (this.pauseHeldAt === null) {
            if (status.state === 'Hold' && status.subState === 0) this.pauseHeldAt = status.job.percent;
          } else if (status.job.percent > this.pauseHeldAt) this.holdRequested.value = false;
        }
        this.status.value = status;
        const wcoFresh = status.wcoReported ?? status.workKnown;
        if (wcoFresh) {
          const wcoZ = status.wco.z;
          if (this.lastObservedWcoZ === null) {
            this.lastObservedWcoZ = wcoZ;
            this.pendingOwnWco = false;
            if (!this.restoredZForConnection) {
              this.restoredZForConnection = true;
              if (this.zZeroedAt.value === null && this.zInvalidatedReason.value === null && Math.abs(wcoZ) > kWcoZTolerance) {
                const saved = loadZZero(host);
                if (saved && Math.abs(wcoZ - saved.wcoZ) <= kWcoZTolerance) {
                  this.zZeroedAt.value = saved.at;
                  this.zZeroSource.value = 'restored';
                  this.lastSavedWcoZ = wcoZ;
                }
              }
            }
          } else if (this.ownZOpDepth === 0) {
            if (this.pendingOwnWco) {
              // The first live `WCO:` report after an in-app command carries its new Z offset; keep its source.
              this.pendingOwnWco = false;
              this.lastObservedWcoZ = wcoZ;
            } else if (Math.abs(wcoZ - this.lastObservedWcoZ) > kWcoZTolerance) {
              this.lastObservedWcoZ = wcoZ;
              if (Math.abs(wcoZ) > kWcoZTolerance) {
                this.markZZeroed('detected');
              } else {
                // External offset clear (e.g. G92.1, switching to an unzeroed WCS, or reboot) must not mark Z0 0.00 verified.
                this.invalidateZZero(null);
              }
            }
          }
          if (
            this.zZeroedAt.value !== null &&
            !this.pendingOwnWco &&
            (this.lastSavedWcoZ === null || Math.abs(wcoZ - this.lastSavedWcoZ) > kWcoZTolerance)
          ) {
            saveZZero(host, { wcoZ, at: this.zZeroedAt.value, source: this.zZeroSource.value ?? 'probe' });
            this.lastSavedWcoZ = wcoZ;
          }
        }
        if (status.state !== 'Alarm' && this.alarm.value) this.alarm.value = null;
        const lastAlarm = this.lastAlarm.value;
        if (status.state !== 'Alarm' && lastAlarm && !lastAlarm.cleared) this.updateLastAlarm(host, { ...lastAlarm, cleared: true });
      });
    });
    protocol.on('alarm', alarm => {
      this.alarm.value = alarm;
      this.homed.value = false;
      this.recordAlarm(host, alarm.code);
    });
    protocol.on('reset', () => {
      this.homed.value = false;
      if (this.protocol === protocol) this.modalsRead = null;
    });
    protocol.on('message', message => {
      // Until 'connected', messages answer camNC's connect-time queries (see lastMessage).
      if (this.connection.value === 'connected') this.lastMessage.value = message;
      const now = Date.now();
      this.recentMessages = [...this.recentMessages.filter(m => now - m.at < kAlarmContextBeforeMs), { text: message, at: now }];
      // Messages right after the alarm belong to it too, except the program's own (MSG, …) texts: FluidNC still prints
      // those of the lines it parses before the job stops ("Spindle starts …"), which reads as if the job went on.
      const alarm = this.lastAlarm.value;
      if (alarm && now - alarm.at < kAlarmContextAfterMs && !/^INFO:\s*MSG,/i.test(message))
        this.updateLastAlarm(host, { ...alarm, messages: [...alarm.messages, message] });
    });
    protocol.on('modals', modals => {
      this.modals.value = new Set(modals.words);
      this.refreshCurrentZero();
    });
    protocol.on('offset', (offset: ParsedOffset) => {
      // Assign a new Map so that subscribers (e.g. waitForSignal) are notified.
      this.coordinateOffsets.value = new Map(this.coordinateOffsets.value).set(offset.code, offset.position);
      this.refreshCurrentZero();
    });
    protocol.on('console', line => {
      const lines = this.consoleLines.value;
      this.consoleLines.value = [...(lines.length >= kMaxConsoleLines ? lines.slice(-kMaxConsoleLines + 1) : lines), line];
    });
    protocol.start();
  }

  private get api() {
    if (!this.protocol || !this.isConnected.value) {
      throw new Error('Machine not connected');
    }
    return this.protocol;
  }

  // --- commands -----------------------------------------------------------------------------------

  async send(line: string, timeoutMs?: number) {
    const res = await this.api.send(line, { timeoutMs });
    if (this.ownZOpDepth === 0 && commandSetsZZero(line)) this.markZZeroed('console');
    return res;
  }

  async sendLines(text: string, timeoutMs?: number) {
    const res = await this.api.sendLines(text, { timeoutMs });
    if (this.ownZOpDepth === 0 && commandSetsZZero(text)) this.markZZeroed('console');
    return res;
  }

  /**
   * Move to machine coordinates as a (cancellable) jog. Without `feed` it runs at the machine's XY max rate,
   * the speed a `G0` rapid would use.
   */
  async jogToMachineCoordinates(x: number, y: number, feed?: number) {
    const api = this.api;
    feed ??= await this.getMaxRateXY(api);
    return api.send(`$J=G53 G21 X${x.toFixed(3)} Y${y.toFixed(3)} F${feed}`);
  }

  /**
   * Read the axis travel for the pre-job check, once per connection. Only while idle: on 3.9.x even single config
   * queries compete with a running job for the controller's time.
   */
  ensureTravel() {
    if (this.travelRead || !this.isConnected.value || this.state.value !== 'Idle') return;
    const protocol = this.protocol!;
    this.travelRead = readAxisTravel(protocol)
      .then(travel => {
        if (this.protocol === protocol) this.travel.value = travel;
      })
      .catch(() => {
        // Try again next time.
        if (this.protocol === protocol) this.travelRead = null;
      });
  }

  /** Read the active modal state (`$G`) once per connection/reset while idle. */
  ensureModals() {
    if (this.modalsRead || !this.isConnected.value || this.state.value !== 'Idle') return;
    const protocol = this.protocol;
    if (!protocol) return;
    this.modalsRead = protocol
      .send('$G')
      .then(() => {})
      .catch(() => {
        if (this.protocol === protocol) this.modalsRead = null;
      });
  }

  private getMaxRateXY(api: FluidncProtocol) {
    this.maxRateXY ??= readMaxRateXY(api)
      .catch(() => null)
      .then(rate => rate ?? kFallbackJogFeed);
    return this.maxRateXY;
  }

  async jogRelative(delta: { x?: number; y?: number; z?: number }, feed: number) {
    const words = (['x', 'y', 'z'] as const)
      .filter(axis => delta[axis])
      .map(axis => `${axis.toUpperCase()}${delta[axis]!.toFixed(3)}`)
      .join(' ');
    if (!words) return [];
    return this.api.send(`$J=G91 G21 ${words} F${feed}`);
  }

  jogCancel() {
    this.api.jogCancel();
  }

  feedHold() {
    this.api.feedHold();
    // Only something moving takes a feed hold: one sent while Idle (or already in Hold) must not mark the next M0 as ours.
    if (['Run', 'Jog', 'Home'].includes(this.state.value ?? '')) {
      this.holdRequested.value = true;
      this.pauseHeldAt = null;
    }
  }

  /** Cycle start. FluidNC ignores it while a hold is still decelerating, so wait for Hold:0 first. */
  async resume() {
    const api = this.api;
    const state = this.status.value;
    if (state?.state === 'Hold' && state.subState !== 0) {
      await waitForSignal(() => (this.status.value?.state === 'Hold' && this.status.value.subState === 0 ? true : null), 5000).catch(
        () => {}
      );
    }
    api.cycleStart();
    // The Pause is over even if the Run report that says so is missed; the next Hold may be the program's M0.
    this.holdRequested.value = false;
  }

  softReset() {
    this.api.softReset();
  }

  async unlock() {
    const api = this.api;
    const lines = await api.send('$X');
    if (this.pendingAbsoluteMode) {
      await api.send('G90');
      if (this.protocol === api) this.pendingAbsoluteMode = false;
    }
    return lines;
  }

  async home() {
    const api = this.api;
    const before = this.status.value;
    const wasHomed = this.homed.value;
    const lines = await api.send('$H', { timeoutMs: 0 });
    if (this.pendingAbsoluteMode) {
      await api.send('G90');
      if (this.protocol === api) this.pendingAbsoluteMode = false;
    }
    this.homed.value = true;
    // Homing from an unhomed state shifts machine coordinates, so any Z zero set before homing no longer matches.
    if (!wasHomed && this.zZeroedAt.value !== null) this.invalidateZZero('homed-after-z');
    await this.pullIntoTravelAfterHoming(before).catch(() => {});
    return lines;
  }

  /**
   * FluidNC 3.9 can end homing one step outside the soft limits (X at 2.99 with a travel from 3), and then rejects every
   * move, even a Z lift, with a soft limit alarm. Jog such an axis half a millimetre into the travel.
   */
  private async pullIntoTravelAfterHoming(before: typeof this.status.value) {
    const status = await waitForSignal(() => {
      const s = this.status.value;
      return s && s !== before && s.state === 'Idle' ? s : null;
    }, 3000);
    this.ensureTravel();
    const travel = await waitForSignal(() => this.travel.value, 5000);
    const outside = outsideTravel(status.mpos, travel).filter(o => o.softLimits);
    if (!outside.length || outside.some(o => Math.abs(o.jog) > kHomingSlip + kIntoTravel + 1e-6)) return;
    // Only these axes: anything else outside the travel is for the user to move (the pre-job check says so).
    await this.jogInto(outside);
  }

  /** Jog every axis the machine sits outside of back into the travel (relative, see `outsideTravel`). */
  async moveIntoTravel() {
    const mpos = this.status.value?.mpos;
    const travel = this.travel.value;
    if (!mpos || !travel) throw new Error('The machine position or travel is not known yet');
    return this.jogInto(outsideTravel(mpos, travel));
  }

  private jogInto(outside: OutsideTravel[]) {
    const delta: { x?: number; y?: number; z?: number } = {};
    for (const o of outside) delta[o.axis] = o.jog;
    return this.jogRelative(delta, kIntoTravelFeed);
  }

  /** Set feed/rapid/spindle override to `target` percent with the realtime override bytes. */
  setOverride(kind: 'feed' | 'spindle' | 'rapid', target: number) {
    const api = this.api;
    if (kind === 'rapid') {
      api.realtime(target >= 100 ? Realtime.rapidOvr100 : target >= 50 ? Realtime.rapidOvr50 : Realtime.rapidOvr25);
      return;
    }
    const bytes =
      kind === 'feed'
        ? {
            reset: Realtime.feedOvrReset,
            p10: Realtime.feedOvrPlus10,
            m10: Realtime.feedOvrMinus10,
            p1: Realtime.feedOvrPlus1,
            m1: Realtime.feedOvrMinus1,
          }
        : {
            reset: Realtime.spindleOvrReset,
            p10: Realtime.spindleOvrPlus10,
            m10: Realtime.spindleOvrMinus10,
            p1: Realtime.spindleOvrPlus1,
            m1: Realtime.spindleOvrMinus1,
          };
    for (const byte of overrideSteps(target, bytes)) api.realtime(byte);
  }

  async getCurrentZero() {
    await this.api.send('$G');
    await this.api.send('$#');
    const offset = await waitForSignal(() => this.currentOffsetModal.value, this.zeroTimeoutMs);
    return waitForSignal(() => this.coordinateOffsets.value.get(offset), this.zeroTimeoutMs);
  }

  /** Set the workspace XY zero point to given machine coordinates. */
  async setWorkspaceXYZero(x: number, y: number) {
    const result = await this.api.send(workOffsetCommand({ x, y }));
    this.currentZero.value = { x, y, z: this.currentZero.value?.z ?? 0 };
    return result;
  }

  async setWorkspaceXYZeroAndMove(x: number, y: number) {
    await this.setWorkspaceXYZero(x, y);
    return this.goToXYZero();
  }

  /** Lift Z clear of the board and its clamps, then go to XY zero: the bit may be low, right after probing. */
  async goToXYZero() {
    await this.liftClear();
    return this.api.send('G90 G0 X0 Y0');
  }

  /** Just below the top of the Z travel once homed. Unhomed, machine Z means nothing: lift by a fixed distance. */
  private async liftClear() {
    const limits = this.travel.value?.z;
    const at = this.status.value?.mpos.z;
    if (this.homed.value && limits && at !== undefined) {
      const safe = limits.max - 1;
      if (at < safe) await this.api.send(`G53 G0 Z${safe}`);
      return;
    }
    if (limits && at !== undefined && limits.max - at <= 0.05) return;
    const room = limits && at !== undefined ? limits.max - at : kLiftUnhomed;
    const lift = Math.min(kLiftUnhomed, room);
    if (lift <= 0) return;
    const api = this.api;
    this.pendingAbsoluteMode = true;
    try {
      await api.send(`G91 G0 Z${lift.toFixed(3)}`);
    } finally {
      try {
        await api.send('G90');
        if (this.protocol === api) this.pendingAbsoluteMode = false;
      } catch {
        // Kept true on alarm/error:8 so unlock()/home() restores G90 once cleared.
      }
    }
  }

  /** Record that Z zero is valid from `source` and persist it once live WCO is known. */
  markZZeroed(source: ZZeroSource, at = Date.now()) {
    const status = this.status.value;
    const host = this.host.value;
    const isInAppCommand = source === 'probe' || source === 'zero-here' || source === 'macro' || source === 'console';
    batch(() => {
      this.zZeroedAt.value = at;
      this.zZeroSource.value = source;
      this.zInvalidatedReason.value = null;
    });
    this.pendingOwnWco = isInAppCommand;
    const wcoFresh = status?.wcoReported ?? status?.workKnown;
    if (host && status && wcoFresh && !isInAppCommand) {
      saveZZero(host, { wcoZ: status.wco.z, at, source });
      this.lastSavedWcoZ = status.wco.z;
    } else {
      // Wait for the next live `WCO:` report after an in-app G10/G38 command so we save the updated WCO.z, not the stale one.
      this.lastSavedWcoZ = null;
    }
  }

  /** Clear Z zero validity (e.g. after a bit swap or manual mark-not-done) and forget any stored Z record. */
  invalidateZZero(reason: string | null = null) {
    batch(() => {
      this.zZeroedAt.value = null;
      this.zZeroSource.value = null;
      this.zInvalidatedReason.value = reason;
    });
    this.lastSavedWcoZ = null;
    this.pendingOwnWco = false;
    if (this.host.value) clearZZero(this.host.value);
  }

  /** Zero the given axes at the current position (G10 L20). */
  async zeroAxes(axes: ('x' | 'y' | 'z')[]) {
    const setsZ = axes.includes('z');
    if (setsZ) this.ownZOpDepth++;
    try {
      const lines = await this.api.send(`G10 L20 P0 ${axes.map(a => `${a.toUpperCase()}0`).join(' ')}`);
      if (setsZ) this.markZZeroed('zero-here');
      return lines;
    } finally {
      if (setsZ) this.ownZOpDepth--;
    }
  }

  /**
   * Probe Z down onto a touch plate and set Z zero to the plate thickness, then lift.
   * The probe failing raises ALARM:4/5, which rejects this promise.
   */
  async probeZ({ plateThickness, maxTravel, feed }: { plateThickness: number; maxTravel: number; feed: number }) {
    const api = this.api;
    this.ownZOpDepth++;
    let probedZ: number | undefined;
    const onProbe = (probe: ProbeResult) => {
      if (probe.success) probedZ = probe.position.z;
    };
    api.on('probe', onProbe);
    this.pendingAbsoluteMode = true;
    try {
      await api.send('G21 G91 G94');
      await api.send(`G38.2 Z-${Math.abs(maxTravel)} F${feed}`, { timeoutMs: 0 });
      await api.send(`G10 L20 P0 Z${plateThickness}`);
      this.markZZeroed('probe');
      const mposZ = probedZ !== undefined && Number.isFinite(probedZ) ? probedZ : this.status.value?.mpos?.z;
      const zTravel = this.travel.value?.z;
      if (zTravel && Number.isFinite(zTravel.max) && mposZ !== undefined && Number.isFinite(mposZ)) {
        const safeLift = Math.min(5, Math.max(0, zTravel.max - mposZ - 0.1));
        if (safeLift <= 0.05) {
          console.warn(
            `[probeZ] Skipping post-probe retract: contact Z=${mposZ.toFixed(3)} mm leaves ${safeLift.toFixed(3)} mm below Z max=${zTravel.max.toFixed(3)} mm.`
          );
        } else if (safeLift < 5) {
          await api.send(`G0 Z${Number(safeLift.toFixed(3))}`);
        } else {
          await api.send('G0 Z5');
        }
      } else {
        await api.send('G0 Z5');
      }
    } finally {
      api.off('probe', onProbe);
      this.ownZOpDepth--;
      try {
        await api.send('G90');
        if (this.protocol === api) this.pendingAbsoluteMode = false;
      } catch {
        // Kept true on alarm/error:8 so unlock()/home() restores G90 once cleared.
      }
    }
  }

  async runMacro(macro: Macro) {
    const commands = macroCommands(macro);
    const setsZ = macro.kind === 'gcode' && commandSetsZZero(macro.content);
    if (setsZ) this.ownZOpDepth++;
    try {
      const lines = await this.api.sendLines(commands, { timeoutMs: 0 });
      if (setsZ) this.markZZeroed('macro');
      return lines;
    } finally {
      if (setsZ) this.ownZOpDepth--;
    }
  }

  // --- files and config -----------------------------------------------------------------------------

  async uploadGcode(content: string, filename: string, options?: UploadOptions) {
    await uploadSdFile(this.api, this.host.value!, filename, content, { fetchImpl: this.fetchImpl, ...options });
  }

  async runFile(filename: string) {
    const api = this.api;
    // A new job: no Pause of ours yet, nothing of it read, no message of it yet.
    batch(() => {
      this.lastMessage.value = null;
      this.holdRequested.value = false;
      this.jobReadTo.value = null;
      this.jobStartPos.value = null;
    });
    this.awaitingJobStart = filename.replace(/^\/+/, '');
    return runSdFile(api, filename).catch(err => {
      this.awaitingJobStart = null;
      throw err;
    });
  }

  async listFiles() {
    return listSdFiles(this.api);
  }

  async deleteFile(filename: string) {
    return deleteSdFile(this.api, filename);
  }

  async readConfigText() {
    return readConfigText(this.api);
  }

  async readMachineBounds() {
    return readMachineBounds(this.api);
  }

  /** Read a file from the controller's flash, e.g. the WebUI's `/preferences.json`. */
  async readLocalFile(path: string) {
    const lines = await this.api.send(`$LocalFS/Show=${path}`, { timeoutMs: 15_000 });
    return lines.filter(line => !line.startsWith('[MSG:')).join('\n');
  }

  clearConsole() {
    this.consoleLines.value = [];
  }

  private recordAlarm(host: string, code: number) {
    const now = Date.now();
    const status = this.status.value;
    this.updateLastAlarm(host, {
      code,
      at: now,
      messages: this.recentMessages.filter(m => now - m.at < kAlarmContextBeforeMs).map(m => m.text),
      mpos: status?.mpos ?? null,
      job: status?.job ?? null,
    });
  }

  private updateLastAlarm(host: string, alarm: AlarmRecord) {
    this.lastAlarm.value = alarm;
    saveLastAlarm(host, alarm);
  }

  /** Update `currentZero` based on current modal & offset tables */
  private refreshCurrentZero() {
    const code = this.currentOffsetModal.value;
    this.currentZero.value = code ? (this.coordinateOffsets.value.get(code) ?? null) : null;
  }
}

/** Realtime bytes that move an override from 100 % (after reset) to `target`, in steps of 10 and 1. */
export function overrideSteps(target: number, bytes: { reset: number; p10: number; m10: number; p1: number; m1: number }) {
  // FluidNC clamps feed to 10–200 % and spindle to 10–200 %.
  const clamped = Math.round(Math.min(200, Math.max(10, target)));
  const out = [bytes.reset];
  let delta = clamped - 100;
  while (Math.abs(delta) >= 10) {
    out.push(delta > 0 ? bytes.p10 : bytes.m10);
    delta += delta > 0 ? -10 : 10;
  }
  while (delta !== 0) {
    out.push(delta > 0 ? bytes.p1 : bytes.m1);
    delta += delta > 0 ? -1 : 1;
  }
  return out;
}
