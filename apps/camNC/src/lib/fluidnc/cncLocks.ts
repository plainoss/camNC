const kLockName = 'camnc-machine';
/** Only report 'other-tab' if the lock is still held after this long. */
const kOtherTabDelayMs = 300;

export interface MachineLockOptions {
  steal?: boolean;
  simulated?: boolean;
  attempt: number;
  getAttempt: () => number;
  setAbort: (abort: AbortController) => void;
  setRelease: (release: () => void) => void;
  hasRelease: () => boolean;
  onGranted: () => void;
  onOtherTab: () => void;
  onStolen: () => void;
}

/**
 * Hold the Web Lock for as long as the machine connection is active. Waits (as 'other-tab') while another tab has it.
 *
 * Lock callbacks run asynchronously, so a reconnect (disconnect + connect in one go) can get the lock granted to the
 * attempt it just cancelled. Each attempt therefore has a token: a stale attempt releases the lock at once and never
 * opens a connection.
 */
export function acquireMachineLock(opts: MachineLockOptions): void {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks || opts.simulated) {
    opts.onGranted();
    return;
  }
  const abort = new AbortController();
  opts.setAbort(abort);
  const stale = () => abort.signal.aborted || opts.attempt !== opts.getAttempt();
  const hold = () => {
    if (stale()) return null;
    return new Promise<void>(release => {
      opts.setRelease(release);
      opts.onGranted();
    });
  };
  // The holder's request rejects with an AbortError when another tab steals the lock ("Take over").
  const onLost = (err: unknown) => {
    if (stale() || !opts.hasRelease() || (err as Error)?.name !== 'AbortError') return;
    opts.onStolen();
  };
  if (opts.steal) {
    void locks.request(kLockName, { steal: true }, () => hold()).catch(onLost);
    return;
  }
  void locks
    .request(kLockName, { ifAvailable: true }, lock => (lock ? hold() : null))
    .then(result => {
      if (result !== null || stale() || opts.hasRelease()) return;
      // Usually the lock is only still held by our own cancelled attempt, which releases it right away.
      const otherTab = setTimeout(() => {
        if (!stale() && !opts.hasRelease()) opts.onOtherTab();
      }, kOtherTabDelayMs);
      return locks.request(kLockName, { signal: abort.signal }, () => hold()).finally(() => clearTimeout(otherTab));
    })
    .catch(onLost);
}

/**
 * Compute the post-probe Z retract command (clamped below `zTravel.max - 0.1`), or `null` when clearance <= 0.05 mm.
 */
export function computeSafeProbeLift(
  mposZ: number | undefined,
  zTravel: { max: number } | null | undefined
): { command: string | null; warning?: string } {
  if (zTravel && Number.isFinite(zTravel.max) && mposZ !== undefined && Number.isFinite(mposZ)) {
    const safeLift = Math.min(5, Math.max(0, zTravel.max - mposZ - 0.1));
    if (safeLift <= 0.05) {
      return {
        command: null,
        warning: `[probeZ] Skipping post-probe retract: contact Z=${mposZ.toFixed(3)} mm leaves ${safeLift.toFixed(3)} mm below Z max=${zTravel.max.toFixed(3)} mm.`,
      };
    }
    if (safeLift < 5) {
      return { command: `G0 Z${Number(safeLift.toFixed(3))}` };
    }
    return { command: 'G0 Z5' };
  }
  return { command: 'G0 Z5' };
}
