import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { getCncApi } from '@/lib/fluidnc/machine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runResume, prepareResume } from '@/lib/machine/jobs';
import { dismissInterruptedJob } from '@/lib/machine/jobRecovery';
import { ResumeJobCard } from './ResumeJobCard';

const kCamJob = [
  'G21 G90 G17', // 0
  'G0 Z5', // 1
  '(OP 1/1 left: Outline 1 - T1 D=3.175)', // 2
  '(PASS 1/2 Z-1)', // 3
  'G0 X0 Y0', // 4
  'Z1', // 5
  'G1 Z-1 F300', // 6: line 7
  'X20 F1200', // 7
  'Y10', // 8
  '(PASS 2/2 Z-2)', // 9
  'G1 X20 Y10 Z-2 F300', // 10: line 11
  'X0 F1200', // 11: line 12, where it stopped
  'Y0', // 12
  'G0 Z5', // 13
  '',
].join('\n');

const zero = { x: 100, y: 50, z: -20 };
const state = vi.hoisted(() => ({ job: null as unknown }));
const jobFor = (gcode: string) => ({
  reason: 'The machine was reset.',
  record: { gcode, host: 'cnc.local', toolpathName: 'Board' },
  // Stopped half way along line 12 (X20 to X0 at Y10, Z-2).
  progress: { percent: 100, at: 0, wco: zero, mpos: { x: zero.x + 10, y: zero.y + 10, z: zero.z - 2 } },
});

vi.mock('@/lib/fluidnc/machine', () => {
  const v = <T,>(value: T) => ({ value });
  const api = {
    isConnected: v(true),
    state: v('Idle'),
    status: v({ wco: { x: 100, y: 50, z: -20 } }),
    host: v('cnc.local'),
    homed: v(true),
    zZeroedAt: v(null),
    zInvalidatedReason: v(null as string | null),
    currentOffsetModal: v('G54'),
    ensureTravel: vi.fn(),
    ensureModals: vi.fn(),
    send: vi.fn(() => Promise.resolve()),
    home: () => Promise.resolve(),
    getCurrentZero: vi.fn(() => Promise.resolve()),
  };
  return { getCncApi: () => api };
});
vi.mock('@/lib/machine/jobs', () => ({
  errorText: String,
  kResumeFileName: 'camnc-resume.gcode',
  prepareResume: vi.fn(),
  runResume: vi.fn(),
}));
vi.mock('@/lib/machine/jobRecovery', () => ({
  dismissInterruptedJob: vi.fn(),
  interruptedJob: {
    get value() {
      return state.job;
    },
  },
}));

interface MockApi {
  state: { value: string };
  host: { value: string };
  status: { value: { wco: { x: number; y: number; z: number } } | null };
  zZeroedAt: { value: number | null };
  zInvalidatedReason: { value: string | null };
  currentOffsetModal: { value: string | undefined };
  ensureTravel: ReturnType<typeof vi.fn>;
  ensureModals: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  getCurrentZero: ReturnType<typeof vi.fn>;
}
const mockApi = () => getCncApi() as unknown as MockApi;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  const api = mockApi();
  api.host.value = 'cnc.local';
  api.state.value = 'Idle';
  api.zZeroedAt.value = null;
  api.zInvalidatedReason.value = null;
  api.currentOffsetModal.value = 'G54';
  api.status.value = { wco: zero };
});

const restartLine = () => (screen.getByRole('spinbutton', { name: 'Restart line' }) as HTMLInputElement).value;

describe('ResumeJobCard', () => {
  it.each([
    ['Restore XY and Z', 'G21 G10 L2 P1 X100.000 Y50.000 Z-20.000'],
    ['Restore XY only', 'G21 G10 L2 P1 X100.000 Y50.000'],
  ])('restores saved millimetre offsets with %s', (button, command) => {
    state.job = jobFor(kCamJob);
    const api = getCncApi();
    api.status.value = { wco: { x: 0, y: 0, z: 0 } } as typeof api.status.value;
    render(<ResumeJobCard />);
    fireEvent.click(screen.getByRole('button', { name: button }));
    expect(api.send).toHaveBeenCalledWith(command);
  });

  it('restarts a CAM job at the start of the pass it stopped in, or the previous pass, or where it stopped', () => {
    state.job = jobFor(kCamJob);
    render(<ResumeJobCard />);
    expect(screen.getByText('Stopped in left: Outline 1, pass 2 of 2 (Z-2).')).toBeTruthy();
    expect(restartLine()).toBe('11');
    expect((screen.getByRole('radio', { name: /Start of this pass/ }) as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByRole('radio', { name: 'Start of the previous pass: pass 1 (line 7)' }));
    expect(restartLine()).toBe('7');

    fireEvent.click(screen.getByRole('radio', { name: 'Where it stopped (line 12)' }));
    expect(restartLine()).toBe('12');
    expect(screen.getByText(/The move the tool was on/)).toBeTruthy();
  });

  it('keeps the exact line for programs without pass markers', () => {
    state.job = jobFor(
      kCamJob
        .split('\n')
        .filter(l => !l.startsWith('('))
        .join('\n')
    );
    render(<ResumeJobCard />);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByText(/Stopped in/)).toBeNull();
    // Line 12 without the three marker lines.
    expect(restartLine()).toBe('9');
  });

  it('calls ensureModals alongside ensureTravel while idle', () => {
    state.job = jobFor(kCamJob);
    const api = mockApi();
    render(<ResumeJobCard />);
    expect(api.ensureTravel).toHaveBeenCalledOnce();
    expect(api.ensureModals).toHaveBeenCalledOnce();
  });

  it('blocks resume on explicit WCS mismatch and restores targetWcs + P-number + getCurrentZero', async () => {
    const g55Job = ['G21 G90 G17', 'G55', 'G0 X0 Y0 Z5', 'G1 Z-2 F300', 'G1 X20 F1200', 'Y10', 'X0', ''].join('\n');
    state.job = jobFor(g55Job);
    const api = mockApi();
    api.currentOffsetModal.value = 'G54';

    // Even when numeric WCO already matches, an explicit G55 job vs active G54 blocks resume and alerts.
    const { rerender } = render(<ResumeJobCard />);
    expect(screen.getByRole('alert').textContent).toMatch(/G54.*G55/);
    expect((screen.getByRole('button', { name: /Preview and resume/ }) as HTMLButtonElement).disabled).toBe(true);

    // Restoring writes to G55 (P2), switches modal to G55, and refreshes getCurrentZero().
    fireEvent.click(screen.getByRole('button', { name: 'Restore XY and Z' }));
    expect(api.send).toHaveBeenCalledWith('G21 G10 L2 P2 X100.000 Y50.000 Z-20.000');
    expect(api.send).toHaveBeenCalledWith('G55');
    await waitFor(() => expect(api.getCurrentZero).toHaveBeenCalledOnce());

    // Once the controller reports G55 active, Preview and resume becomes enabled.
    api.currentOffsetModal.value = 'G55';
    rerender(<ResumeJobCard />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect((screen.getByRole('button', { name: /Preview and resume/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('disables offset restoration and shows a clear note for G59.1-G59.3 where p is null', () => {
    const g591Job = ['G21 G90 G17', 'G59.1', 'G0 X0 Y0 Z5', 'G1 Z-2 F300', 'G1 X20 F1200', ''].join('\n');
    state.job = jobFor(g591Job);
    const api = mockApi();
    api.currentOffsetModal.value = 'G54';
    api.status.value = { wco: { x: 0, y: 0, z: 0 } };
    render(<ResumeJobCard />);

    expect((screen.getByRole('button', { name: 'Restore XY and Z' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Restore XY only' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/only supports G54–G59/i)).toBeTruthy();
    expect(api.send).not.toHaveBeenCalled();
  });
});

it('P2 retains Dismiss for an interruption on another controller without offering machine actions', () => {
  state.job = jobFor(kCamJob);
  getCncApi().host.value = 'other.local';
  render(<ResumeJobCard />);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss interrupted job' }));
  expect(dismissInterruptedJob).toHaveBeenCalledOnce();
  expect(screen.getByText(/^Interrupted job on cnc.local$/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Preview and resume/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /Restore XY/ })).toBeNull();
});
it('P1/P9 shows a refused resume and describes its unique execution file', async () => {
  state.job = jobFor(kCamJob);
  vi.mocked(prepareResume).mockReturnValue({
    gcode: kCamJob,
    preambleLines: 1,
    start: { x: 0, y: 0, z: 0 },
    warnings: [],
    travel: null,
  } as unknown as ReturnType<typeof prepareResume>);
  vi.mocked(runResume).mockRejectedValue(new Error('The interrupted execution receipt was replaced.'));
  render(<ResumeJobCard />);
  fireEvent.click(screen.getByRole('button', { name: /Preview and resume/ }));
  const dialog = screen.getByRole('alertdialog');
  expect(dialog.textContent).not.toContain('camnc-resume.gcode');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Resume job' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('receipt was replaced'));
});

it('displays safetyIssues in the preview dialog, disables Resume job on safetyBlocking, and surfaces zInvalidatedReason', () => {
  state.job = jobFor(kCamJob);
  const api = mockApi();
  api.zInvalidatedReason.value = 'bit-swap';
  const { rerender } = render(<ResumeJobCard />);

  expect(screen.getByText(/cleared after a bit change/i)).toBeTruthy();
  expect((screen.getByRole('button', { name: /Preview and resume/ }) as HTMLButtonElement).disabled).toBe(true);

  api.zInvalidatedReason.value = null;
  rerender(<ResumeJobCard />);
  expect((screen.getByRole('button', { name: /Preview and resume/ }) as HTMLButtonElement).disabled).toBe(false);

  vi.mocked(prepareResume).mockReturnValue({
    gcode: kCamJob,
    preambleLines: 1,
    start: { x: 0, y: 0, z: 0 },
    warnings: [],
    travel: null,
    safetyIssues: [
      { id: 'too-deep', severity: 'warn', message: 'move to Z-20 is below -12.5' },
      { id: 'rapid-in-stock', severity: 'error', message: 'rapid move at Z-1 is inside the stock' },
    ],
    safetyBlocking: true,
    zeroAt: 'top',
  });

  fireEvent.click(screen.getByRole('button', { name: /Preview and resume/ }));
  const dialog = screen.getByRole('alertdialog');
  expect(within(dialog).getByRole('alert').textContent).toContain('rapid move at Z-1 is inside the stock');
  expect(within(dialog).getByText('move to Z-20 is below -12.5')).toBeTruthy();
  expect((within(dialog).getByRole('button', { name: 'Resume job' }) as HTMLButtonElement).disabled).toBe(true);
});

it('never offers Restore XY and Z when zInvalidatedReason is active, and restores XY only when XY is off or WCS mismatches', async () => {
  const g55Job = ['G21 G90 G17', 'G55', 'G0 X0 Y0 Z5', 'G1 Z-2 F300', 'G1 X20 F1200', 'Y10', 'X0', ''].join('\n');
  state.job = jobFor(kCamJob);
  const api = mockApi();
  api.zInvalidatedReason.value = 'bit-swap';

  // XY matches & WCS matches, Z invalidated: no Restore XY and Z, no Restore XY only, Z-probe guidance stays.
  const { rerender } = render(<ResumeJobCard />);
  expect(screen.getByText(/cleared after a bit change/i)).toBeTruthy();
  expect(screen.getByText(/probe or zero Z below/i)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Restore XY and Z' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Restore XY only' })).toBeNull();

  // XY is off & Z invalidated: only Restore XY only is offered and sends XY without Z.
  api.status.value = { wco: { x: 0, y: 0, z: zero.z } };
  rerender(<ResumeJobCard />);
  expect(screen.queryByRole('button', { name: 'Restore XY and Z' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Restore XY only' }));
  expect(api.send).toHaveBeenCalledWith('G21 G10 L2 P1 X100.000 Y50.000');
  expect(api.send).not.toHaveBeenCalledWith(expect.stringContaining('Z-20.000'));
  await waitFor(() => expect(api.getCurrentZero).toHaveBeenCalledOnce());

  // WCS mismatch with matching XY & Z invalidated: Restore XY only switches WCS and writes XY without Z.
  vi.clearAllMocks();
  state.job = jobFor(g55Job);
  api.status.value = { wco: zero };
  api.currentOffsetModal.value = 'G54';
  api.zInvalidatedReason.value = 'homed-after-z';
  rerender(<ResumeJobCard />);
  expect(screen.getByText(/cleared after homing/i)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Restore XY and Z' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Restore XY only' }));
  expect(api.send).toHaveBeenCalledWith('G21 G10 L2 P2 X100.000 Y50.000');
  expect(api.send).toHaveBeenCalledWith('G55');
  expect(api.send).not.toHaveBeenCalledWith(expect.stringContaining('Z-20.000'));
});

it('never offers Restore XY and Z after Z was already re-zeroed when XY still needs restoring', () => {
  state.job = jobFor(kCamJob);
  const api = mockApi();
  api.zZeroedAt.value = 10;
  api.status.value = { wco: { x: 0, y: 0, z: -5 } };

  render(<ResumeJobCard />);
  expect(screen.getByText(/Z \(re-zeroed\)/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Restore XY and Z' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Restore XY only' }));
  expect(api.send).toHaveBeenCalledWith('G21 G10 L2 P1 X100.000 Y50.000');
});
