import { batch, computed, signal } from '@preact/signals-react';
import * as fluidnc from '@wbcnc/fluidnc';
import { AlarmRecord, loadLastAlarm, saveLastAlarm } from '../machine/alarms';
import { Macro, macroCommands } from '../machine/macros';
import { OutsideTravel, outsideTravel } from '../machine/workflow';
import { commandSetsZZero, ZZeroSource } from '../machine/zZero';
import { waitForSignal } from '../signals-helper';
import { acquireMachineLock } from './cncLocks';
import * as motion from './cncMotion';
import * as statusOps from './cncStatus';
import { canJog, type ConnectionState } from './cncStatus';
import { isLoopbackPage, localNetworkPermission } from './machine-support';

export { overrideSteps } from './cncOverrides';
export { canJog, type ConnectionState };

/**
 * Wraps {@link fluidnc.FluidncProtocol} in Preact signals. Commands reject while disconnected, nothing re-sends
 * after a reconnect, feed hold/resume/reset bypass the queue, and a Web Lock ensures only one tab holds hardware.
 */
export class CncApi {
  public readonly connection = signal<ConnectionState>('disconnected');
  public readonly host = signal<string | null>(null);
  public readonly variant = signal<fluidnc.FirmwareVariant | null>(null);
  public readonly firmware = signal<fluidnc.BuildInfo | null>(null);
  public readonly status = signal<fluidnc.MachineStatus | null>(null);
  public readonly alarm = signal<{ code: number; message: string } | null>(null);
  public readonly lastMessage = signal<string | null>(null);
  public readonly lastAlarm = signal<AlarmRecord | null>(null);
  public readonly consoleLines = signal<fluidnc.ConsoleLine[]>([]);
  public readonly coordinateOffsets = signal<Map<string, fluidnc.Position>>(new Map());
  public readonly modals = signal<Set<string>>(new Set());
  public readonly machinePos = computed(() => this.status.value?.mpos);
  public readonly workPos = computed(() => this.status.value?.wpos);
  public readonly state = computed(() => this.status.value?.state ?? null);
  public readonly overrides = computed(() => this.status.value?.overrides ?? { feed: 100, rapid: 100, spindle: 100 });
  public readonly jobProgress = computed(() => this.status.value?.job ?? null);
  public readonly currentOffsetModal = computed(() => fluidnc.kOffsetCodes.find(code => this.modals.value.has(code)));
  public readonly currentZero = signal<fluidnc.Position | null>(null);
  public readonly homed = signal(false);
  public readonly zZeroedAt = signal<number | null>(null);
  public readonly zZeroSource = signal<ZZeroSource | null>(null);
  public readonly zInvalidatedReason = signal<string | null>(null);
  public readonly holdRequested = signal(false);
  public readonly jobReadTo = signal<{ file: string; percent: number } | null>(null);
  public readonly spindleInHold = signal<boolean | undefined>(undefined);
  public readonly jobStartPos = signal<{ file: string; mpos: fluidnc.Position } | null>(null);
  public readonly jobStartedAt = signal<number | null>(null);
  public readonly travel = signal<fluidnc.MachineTravel | null>(null);
  public readonly isConnected = computed(() => this.connection.value === 'connected');
  public readonly canJog = computed(() => this.isConnected.value && canJog(this.state.value));
  public onVariantDetected: ((variant: fluidnc.FirmwareVariant) => void) | null = null;

  private protocol: fluidnc.FluidncProtocol | null = null;
  private releaseLock: (() => void) | null = null;
  private lockAbort: AbortController | null = null;
  private attempt = 0;
  private variantHint: fluidnc.FirmwareVariant | undefined;
  private readonly zeroTimeoutMs = 5000;
  private maxRateXY: Promise<number> | null = null;
  private travelRead: Promise<void> | null = null;
  private modalsRead: Promise<void> | null = null;
  private pendingAbsoluteMode = false;
  private session = statusOps.createSessionStatusState();

  constructor(
    private readonly WebSocketImpl?: typeof WebSocket,
    private readonly fetchImpl?: typeof fetch,
    private readonly simulated = false
  ) {}

  connect(rawHost: string, variant?: fluidnc.FirmwareVariant) {
    const host = fluidnc.normalizeHost(rawHost);
    if (!host) return this.disconnect();
    if (this.protocol && this.host.value === host) return;
    this.disconnect();
    this.session = statusOps.createSessionStatusState();
    batch(() => {
      this.homed.value = this.holdRequested.value = false;
      this.zZeroedAt.value = this.zZeroSource.value = this.zInvalidatedReason.value = null;
      this.jobReadTo.value = this.jobStartPos.value = this.lastMessage.value = null;
      this.lastAlarm.value = loadLastAlarm(host);
      this.host.value = host;
      this.connection.value = 'connecting';
    });
    this.resetConnectionCaches();
    this.variantHint = variant;
    this.acquireLockThen(() => this.open(host, variant));
  }

  takeOver() {
    const host = this.host.value;
    if (!host || this.protocol) return;
    this.attempt++;
    this.lockAbort?.abort();
    this.connection.value = 'connecting';
    this.acquireLockThen(() => this.open(host, this.variant.value ?? this.variantHint), { steal: true });
  }

  disconnect() {
    this.clearActiveProtocol('disconnected');
    this.releaseLock?.();
    this.releaseLock = null;
    this.host.value = null;
  }

  retryNow = () => this.protocol?.socket.retryNow();

  private clearActiveProtocol(nextState: ConnectionState) {
    this.attempt++;
    this.lockAbort?.abort();
    this.lockAbort = null;
    this.protocol?.stop();
    this.protocol = null;
    this.modalsRead = null;
    this.pendingAbsoluteMode = false;
    batch(() => {
      this.connection.value = nextState;
      this.status.value = null;
    });
  }

  private resetConnectionCaches() {
    this.maxRateXY = this.travelRead = this.modalsRead = null;
    this.travel.value = null;
    this.pendingAbsoluteMode = false;
    this.session.lastObservedWcoZ = this.session.lastSavedWcoZ = null;
    this.session.restoredZForConnection = this.session.pendingOwnWco = false;
  }

  private acquireLockThen(open: () => void, { steal = false } = {}) {
    acquireMachineLock({
      steal,
      simulated: this.simulated,
      attempt: this.attempt,
      getAttempt: () => this.attempt,
      setAbort: abort => (this.lockAbort = abort),
      setRelease: release => (this.releaseLock = release),
      hasRelease: () => this.releaseLock !== null,
      onGranted: open,
      onOtherTab: () => (this.connection.value = 'other-tab'),
      onStolen: () => {
        this.clearActiveProtocol('taken-over');
        this.releaseLock = null;
      },
    });
  }

  private open(host: string, variant?: fluidnc.FirmwareVariant) {
    this.resetConnectionCaches();
    const socket = new fluidnc.FluidncSocket({ host, variant, WebSocketImpl: this.WebSocketImpl });
    const protocol = new fluidnc.FluidncProtocol(socket);
    this.protocol = protocol;

    protocol.on('connected', ({ variant: detected, buildInfo }) => {
      if (this.protocol !== protocol) return;
      batch(() => {
        this.variant.value = detected;
        this.firmware.value = buildInfo;
        this.connection.value = 'connected';
      });
      this.onVariantDetected?.(detected);
    });
    protocol.on('disconnected', ({ wasOpen }) => {
      if (this.protocol !== protocol) return;
      this.status.value = null;
      if (wasOpen) return void (this.connection.value = 'connecting');
      void (isLoopbackPage() ? Promise.resolve(null) : localNetworkPermission(host)).then(permission => {
        if (this.protocol !== protocol || protocol.isConnected()) return;
        this.connection.value = statusOps.permissionToConnectionState(permission);
      });
    });
    protocol.on('status', status => {
      if (this.protocol !== protocol) return;
      batch(() => statusOps.applyStatusFrame(this.session, this, status, host, (h, a) => this.updateLastAlarm(h, a)));
    });
    protocol.on('alarm', alarm => {
      if (this.protocol !== protocol) return;
      this.alarm.value = alarm;
      this.homed.value = false;
      const record = statusOps.buildAlarmRecord(alarm.code, this.status.value, this.session.recentMessages);
      this.session.recentMessages = [];
      this.updateLastAlarm(host, record);
    });
    protocol.on('reset', () => {
      if (this.protocol !== protocol) return;
      this.homed.value = false;
      this.modalsRead = null;
      this.session.recentMessages = [];
    });
    protocol.on('message', message => {
      if (this.protocol !== protocol) return;
      if (this.connection.value === 'connected') this.lastMessage.value = message;
      const res = statusOps.pushAlarmContextMessage(this.session.recentMessages, this.lastAlarm.value, message);
      this.session.recentMessages = res.recentMessages;
      if (res.appendedToAlarm) this.updateLastAlarm(host, res.appendedToAlarm);
    });
    protocol.on('modals', modals => {
      if (this.protocol !== protocol) return;
      this.modals.value = new Set(modals.words);
      this.refreshCurrentZero();
    });
    protocol.on('offset', (offset: fluidnc.ParsedOffset) => {
      if (this.protocol !== protocol) return;
      this.coordinateOffsets.value = new Map(this.coordinateOffsets.value).set(offset.code, offset.position);
      this.refreshCurrentZero();
    });
    protocol.on('console', line => {
      if (this.protocol !== protocol) return;
      this.consoleLines.value = statusOps.appendConsoleLine(this.consoleLines.value, line);
    });
    protocol.start();
  }

  private get api() {
    if (!this.protocol || !this.isConnected.value) throw new Error('Machine not connected');
    return this.protocol;
  }

  private async runZOp<T>(setsZ: boolean, source: ZZeroSource, fn: (api: fluidnc.FluidncProtocol) => Promise<T>): Promise<T> {
    const api = this.api;
    if (setsZ) this.session.ownZOpDepth++;
    try {
      const result = await fn(api);
      if (setsZ && this.protocol === api) this.markZZeroed(source);
      return result;
    } finally {
      if (setsZ && this.protocol === api && this.session.ownZOpDepth > 0) this.session.ownZOpDepth--;
    }
  }

  private async sendTracked(text: string, fn: (api: fluidnc.FluidncProtocol) => Promise<string[]>) {
    const api = this.api;
    const res = await fn(api);
    if (this.protocol === api && this.session.ownZOpDepth === 0 && commandSetsZZero(text)) this.markZZeroed('console');
    return res;
  }

  send = (line: string, timeoutMs?: number) => this.sendTracked(line, api => api.send(line, { timeoutMs }));
  sendLines = (text: string, timeoutMs?: number) => this.sendTracked(text, api => api.sendLines(text, { timeoutMs }));

  async jogToMachineCoordinates(x: number, y: number, feed?: number) {
    motion.validateMachineJogCoordinates(x, y);
    if (feed !== undefined) motion.validatePositiveFeed(feed);
    const api = this.api;
    feed ??= await (this.maxRateXY ??= fluidnc
      .readMaxRateXY(api)
      .catch(() => null)
      .then(rate => rate ?? motion.kFallbackJogFeed));
    if (this.protocol !== api) throw new Error('Machine not connected');
    return api.send(motion.buildMachineJogCommand(x, y, feed));
  }

  ensureTravel = () => this.ensureIdleRead('travel');
  ensureModals = () => this.ensureIdleRead('modals');

  private ensureIdleRead(kind: 'travel' | 'modals') {
    const busy = kind === 'travel' ? this.travelRead : this.modalsRead;
    if (busy || !this.isConnected.value || this.state.value !== 'Idle' || !this.protocol) return;
    const protocol = this.protocol;
    const task = (
      kind === 'travel'
        ? fluidnc.readAxisTravel(protocol).then(travel => {
            if (this.protocol === protocol) this.travel.value = travel;
          })
        : protocol.send('$G').then(() => {})
    ).catch(() => {
      if (this.protocol !== protocol) return;
      if (kind === 'travel') this.travelRead = null;
      else this.modalsRead = null;
    });
    if (kind === 'travel') this.travelRead = task;
    else this.modalsRead = task;
  }

  async jogRelative(delta: { x?: number; y?: number; z?: number }, feed: number) {
    const command = motion.buildRelativeJogCommand(delta, feed);
    return command ? this.api.send(command) : [];
  }

  jogCancel = () => this.api.jogCancel();
  softReset = () => this.api.softReset();

  feedHold() {
    this.api.feedHold();
    if (['Run', 'Jog', 'Home'].includes(this.state.value ?? '')) {
      this.holdRequested.value = true;
      this.session.pauseHeldAt = null;
    }
  }

  async resume() {
    const api = this.api;
    const state = this.status.value;
    if (state?.state === 'Hold' && state.subState !== 0) {
      await waitForSignal(() => (this.status.value?.state === 'Hold' && this.status.value.subState === 0 ? true : null), 5000).catch(
        () => {}
      );
    }
    if (this.protocol !== api) return;
    api.cycleStart();
    this.holdRequested.value = false;
  }

  async unlock() {
    const api = this.api;
    const lines = await api.send('$X');
    if (this.protocol !== api) return lines;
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
    if (this.protocol !== api) return lines;
    if (this.pendingAbsoluteMode) {
      await api.send('G90');
      if (this.protocol !== api) return lines;
      this.pendingAbsoluteMode = false;
    }
    this.homed.value = true;
    if (!wasHomed && this.zZeroedAt.value !== null) this.invalidateZZero('homed-after-z');
    await this.pullIntoTravelAfterHoming(api, before).catch(() => {});
    if (this.protocol !== api) return lines;
    return lines;
  }

  private async pullIntoTravelAfterHoming(protocol: fluidnc.FluidncProtocol, before: typeof this.status.value) {
    const status = await waitForSignal(() => {
      void this.connection.value;
      if (this.protocol !== protocol) return 'stale' as const;
      const s = this.status.value;
      return s && s !== before && s.state === 'Idle' ? s : null;
    }, 3000);
    if (status === 'stale' || this.protocol !== protocol) return;
    this.ensureTravel();
    const travel = await waitForSignal(() => {
      void this.connection.value;
      return this.protocol !== protocol ? ('stale' as const) : this.travel.value;
    }, 5000);
    if (travel === 'stale' || this.protocol !== protocol) return;
    const outside = motion.shouldAutoPullIntoTravel(outsideTravel(status.mpos, travel));
    if (outside.length) await this.jogInto(outside);
  }

  async moveIntoTravel() {
    const mpos = this.status.value?.mpos;
    const travel = this.travel.value;
    if (!mpos || !travel) throw new Error('The machine position or travel is not known yet');
    return this.jogInto(outsideTravel(mpos, travel));
  }

  private jogInto(outside: OutsideTravel[]) {
    const command = motion.buildJogIntoTravelCommand(outside);
    return command ? this.api.send(command) : Promise.resolve([]);
  }

  setOverride(kind: 'feed' | 'spindle' | 'rapid', target: number) {
    if (!Number.isFinite(target)) return;
    const api = this.api;
    for (const byte of motion.buildOverrideBytes(kind, target)) api.realtime(byte);
  }

  async getCurrentZero() {
    const api = this.api;
    await api.send('$G');
    if (this.protocol !== api) throw new Error('Machine not connected');
    await api.send('$#');
    if (this.protocol !== api) throw new Error('Machine not connected');
    const offset = await waitForSignal(() => this.currentOffsetModal.value, this.zeroTimeoutMs);
    return waitForSignal(() => this.coordinateOffsets.value.get(offset), this.zeroTimeoutMs);
  }

  async setWorkspaceXYZero(x: number, y: number) {
    const command = motion.workOffsetCommand({ x, y });
    const api = this.api;
    const result = await api.send(command);
    if (this.protocol === api) this.currentZero.value = { x, y, z: this.currentZero.value?.z ?? 0 };
    return result;
  }

  async setWorkspaceXYZeroAndMove(x: number, y: number) {
    await this.setWorkspaceXYZero(x, y);
    return this.goToXYZero();
  }

  goToXYZero() {
    const api = this.api;
    return motion.runGoToXYZero(
      api,
      this.travel.value?.z,
      this.status.value?.mpos.z,
      this.homed.value,
      () => this.protocol === api,
      p => (this.pendingAbsoluteMode = p)
    );
  }

  markZZeroed = (source: ZZeroSource, at = Date.now()) => batch(() => statusOps.applyMarkZZeroed(this.session, this, source, at));
  invalidateZZero = (reason: string | null = null) => batch(() => statusOps.applyInvalidateZZero(this.session, this, reason));

  zeroAxes(axes: ('x' | 'y' | 'z')[]) {
    return this.runZOp(axes.includes('z'), 'zero-here', api => api.send(`G10 L20 P0 ${axes.map(a => `${a.toUpperCase()}0`).join(' ')}`));
  }

  async probeZ(params: { plateThickness: number; maxTravel: number; feed: number }) {
    motion.validateProbeZParams(params);
    const api = this.api;
    this.session.ownZOpDepth++;
    try {
      await motion.runProbeZSequence(api, {
        ...params,
        zTravel: this.travel.value?.z,
        getMposZ: () => this.status.value?.mpos?.z,
        isCurrent: () => this.protocol === api,
        onZeroed: () => this.markZZeroed('probe'),
        setPendingG90: p => (this.pendingAbsoluteMode = p),
      });
    } finally {
      if (this.protocol === api && this.session.ownZOpDepth > 0) this.session.ownZOpDepth--;
    }
  }

  runMacro(macro: Macro) {
    const commands = macroCommands(macro);
    const setsZ = macro.kind === 'gcode' && commandSetsZZero(macro.content);
    return this.runZOp(setsZ, 'macro', api => api.sendLines(commands, { timeoutMs: 0 }));
  }

  uploadGcode(content: string, filename: string, options?: fluidnc.UploadOptions) {
    return fluidnc.uploadSdFile(this.api, this.host.value!, filename, content, { fetchImpl: this.fetchImpl, ...options });
  }

  async runFile(filename: string) {
    const api = this.api;
    batch(() => {
      this.lastMessage.value = this.jobReadTo.value = this.jobStartPos.value = null;
      this.holdRequested.value = false;
    });
    this.session.awaitingJobStart = filename.replace(/^\/+/, '');
    return fluidnc.runSdFile(api, filename).catch(err => {
      if (this.protocol === api) this.session.awaitingJobStart = null;
      throw err;
    });
  }

  listFiles = () => fluidnc.listSdFiles(this.api);
  deleteFile = (filename: string) => fluidnc.deleteSdFile(this.api, filename);
  readConfigText = () => fluidnc.readConfigText(this.api);
  readMachineBounds = () => fluidnc.readMachineBounds(this.api);
  clearConsole = () => (this.consoleLines.value = []);

  async readLocalFile(path: string) {
    const lines = await this.api.send(`$LocalFS/Show=${path}`, { timeoutMs: 15_000 });
    return lines.filter(line => !line.startsWith('[MSG:')).join('\n');
  }

  private updateLastAlarm(host: string, alarm: AlarmRecord) {
    this.lastAlarm.value = alarm;
    saveLastAlarm(host, alarm);
  }

  private refreshCurrentZero() {
    const code = this.currentOffsetModal.value;
    this.currentZero.value = code ? (this.coordinateOffsets.value.get(code) ?? null) : null;
  }
}
