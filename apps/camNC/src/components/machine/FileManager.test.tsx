import { signal } from '@preact/signals-react';
import { useCamMachine } from '@/cam/machine/camMachine';
import { useStore } from '@/store/store';
import { toast } from '@wbcnc/ui/components/sonner';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { SdFile } from '@wbcnc/fluidnc';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileManager } from './FileManager';

const h = vi.hoisted(() => ({
  api: null as unknown as {
    isConnected: ReturnType<typeof signal<boolean>>;
    state: ReturnType<typeof signal<string | null>>;
    homed?: ReturnType<typeof signal<boolean>>;
    zZeroedAt?: ReturnType<typeof signal<number | null>>;
    jobProgress: ReturnType<typeof signal<unknown>>;
    jobStartedAt: ReturnType<typeof signal<number | null>>;
    listFiles: ReturnType<typeof vi.fn>;
    uploadGcode: ReturnType<typeof vi.fn>;
    runFile: ReturnType<typeof vi.fn>;
    deleteFile: ReturnType<typeof vi.fn>;
  },
}));

vi.mock('@/lib/fluidnc/machine', () => ({ getCncApi: () => h.api, getExistingCncApi: () => h.api }));
vi.mock('@/lib/fluidnc/machineInstance', () => ({ getExistingCncApi: () => h.api }));

function makeApi(files: SdFile[] = [{ name: 'part.gcode', size: 2048, isDirectory: false }]) {
  return {
    isConnected: signal(true),
    state: signal<string | null>('Idle'),
    jobProgress: signal<unknown>(null),
    jobStartedAt: signal<number | null>(null),
    listFiles: vi.fn().mockResolvedValue({ files }),
    uploadGcode: vi.fn().mockResolvedValue(undefined),
    runFile: vi.fn().mockResolvedValue(undefined),
    deleteFile: vi.fn().mockResolvedValue(undefined),
  };
}

function makeFileInputInterceptor(file: File) {
  const realCreateElement = document.createElement.bind(document);
  return vi.spyOn(document, 'createElement').mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
    const el = realCreateElement(tagName, options);
    if (tagName.toLowerCase() === 'input') {
      const input = el as HTMLInputElement;
      input.click = () => {
        Object.defineProperty(input, 'files', { value: [file], configurable: true });
        void input.onchange?.(new Event('change'));
      };
    }
    return el;
  }) as typeof document.createElement);
}

beforeEach(() => {
  h.api = makeApi();
  useCamMachine.setState(useCamMachine.getInitialState(), true);
  useStore.setState(s => {
    s.stockHeight = 18;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useCamMachine.setState(useCamMachine.getInitialState(), true);
  useStore.setState(useStore.getInitialState(), true);
});

describe('FileManager', () => {
  it('blocks unsafe G-code uploads (G20 inches, rapid inside stock, missing feed, line > 127 bytes) without calling uploadGcode or refresh', async () => {
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    render(<FileManager />);
    await waitFor(() => {
      expect(h.api.listFiles).toHaveBeenCalledTimes(1);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: /Upload file/ }).disabled).toBe(false);
    });

    const longLine = `(${'x'.repeat(130)})`;
    const cases: { name: string; gcode: string; match: RegExp }[] = [
      { name: 'inches.gcode', gcode: 'G20 G90\nG0 Z1\nG1 X10 F300', match: /G20/ },
      { name: 'rapid-stock.gcode', gcode: 'G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG0 X10 Z-1\nG1 X20 F800\nM5', match: /rapid/i },
      { name: 'bad-feed.gcode', gcode: 'G21 G90\nG0 Z20\nG1 X10 Y10', match: /feed/i },
      { name: 'spindle-off.gcode', gcode: 'G21 G90\nM3 S12000\nG0 X0 Y0 Z5\nG1 Z-2 F400\nM5\nG1 X20 F800', match: /spindle/i },
      { name: 'long-line.gcode', gcode: `${longLine}\nG21 G90\nG0 Z20\nG1 X10 F300`, match: /127|long/i },
    ];

    for (const c of cases) {
      errorSpy.mockClear();
      const spy = makeFileInputInterceptor(new File([c.gcode], c.name, { type: 'text/plain' }));
      fireEvent.click(screen.getByRole('button', { name: /Upload file/ }));
      await waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));
      spy.mockRestore();

      expect(errorSpy.mock.calls[0]?.[0]).toBe('Unsafe G-code file — upload blocked');
      expect((errorSpy.mock.calls[0]?.[1] as { description?: string })?.description).toMatch(c.match);
      expect(h.api.uploadGcode).not.toHaveBeenCalled();
      expect(h.api.listFiles).toHaveBeenCalledTimes(1);
    }
  });

  it('aborts cleanly inside try/catch if reading the selected file fails', async () => {
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    render(<FileManager />);
    await waitFor(() => {
      expect(h.api.listFiles).toHaveBeenCalledTimes(1);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: /Upload file/ }).disabled).toBe(false);
    });

    const unreadable = new File(['G21'], 'broken.gcode', { type: 'text/plain' });
    vi.spyOn(unreadable, 'text').mockRejectedValue(new Error('disk read failure'));
    const spy = makeFileInputInterceptor(unreadable);
    fireEvent.click(screen.getByRole('button', { name: /Upload file/ }));
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('Could not read file', { description: 'disk read failure' }));
    spy.mockRestore();

    expect(h.api.uploadGcode).not.toHaveBeenCalled();
    expect(h.api.listFiles).toHaveBeenCalledTimes(1);
  });

  it('warns via toast.warning (or toast.info fallback) for warn-only G-code (G91) and proceeds with upload + refresh', async () => {
    const warningSpy = vi.spyOn(toast, 'warning').mockImplementation(() => '');
    const infoSpy = vi.spyOn(toast, 'info').mockImplementation(() => '');
    const promiseSpy = vi.spyOn(toast, 'promise');
    render(<FileManager />);
    await waitFor(() => {
      expect(h.api.listFiles).toHaveBeenCalledTimes(1);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: /Upload file/ }).disabled).toBe(false);
    });

    const g91 = 'G21 G91\nG0 Z5\nG1 X10 F300';
    const spy1 = makeFileInputInterceptor(new File([g91], 'rel.gcode', { type: 'text/plain' }));
    fireEvent.click(screen.getByRole('button', { name: /Upload file/ }));
    await waitFor(() => expect(h.api.uploadGcode).toHaveBeenCalledWith(g91, 'rel.gcode'));
    spy1.mockRestore();

    expect(warningSpy).toHaveBeenCalledWith('G-code safety warning', {
      description: expect.stringMatching(/G91/),
    });
    expect(promiseSpy).toHaveBeenCalled();
    await waitFor(() => {
      expect(h.api.listFiles).toHaveBeenCalledTimes(2);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: /Upload file/ }).disabled).toBe(false);
    });

    // Verify toast.info fallback when toast.warning is missing.
    const originalWarning = toast.warning;
    Object.defineProperty(toast, 'warning', { value: undefined, configurable: true });
    try {
      const spy2 = makeFileInputInterceptor(new File([g91], 'rel2.gcode', { type: 'text/plain' }));
      fireEvent.click(screen.getByRole('button', { name: /Upload file/ }));
      await waitFor(() => expect(h.api.uploadGcode).toHaveBeenCalledWith(g91, 'rel2.gcode'));
      spy2.mockRestore();
      expect(infoSpy).toHaveBeenCalledWith('G-code safety warning', {
        description: expect.stringMatching(/G91/),
      });
    } finally {
      Object.defineProperty(toast, 'warning', { value: originalWarning, configurable: true });
    }
  });

  it('requires AlertDialog confirmation before running an SD file and allows cancelling without calling runFile', async () => {
    render(<FileManager />);
    const runBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Run part.gcode' });
    expect(runBtn.disabled).toBe(false);

    fireEvent.click(runBtn);
    expect(h.api.runFile).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Run part.gcode?')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.api.runFile).not.toHaveBeenCalled();

    fireEvent.click(runBtn);
    const dialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(h.api.runFile).toHaveBeenCalledWith('part.gcode'));
  });

  it('disables Run when setupLocked or non-idle with an explanatory title, and re-checks before calling runFile if state drifts while dialog is open', async () => {
    const { rerender } = render(<FileManager />);
    const runBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Run part.gcode' });

    // Setup lock disables Run with lock reason title.
    useCamMachine.setState({ preparingRun: true });
    rerender(<FileManager />);
    expect(runBtn.disabled).toBe(true);
    expect(runBtn.title).toMatch(/Preparing a program/);

    // Unlock, open confirmation dialog, then drift into setup lock before clicking confirm.
    useCamMachine.setState({ preparingRun: false });
    rerender(<FileManager />);
    expect(runBtn.disabled).toBe(false);

    fireEvent.click(runBtn);
    const dialog = await screen.findByRole('alertdialog');
    useCamMachine.setState({ preparingRun: true });
    rerender(<FileManager />);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Run' }));
    expect(h.api.runFile).not.toHaveBeenCalled();

    // Unlock, open confirmation dialog again, then drift to non-idle state before clicking confirm.
    useCamMachine.setState({ preparingRun: false });
    rerender(<FileManager />);
    fireEvent.click(runBtn);
    const dialog2 = await screen.findByRole('alertdialog');
    h.api.state.value = 'Run';
    rerender(<FileManager />);
    expect(runBtn.disabled).toBe(true);
    expect(runBtn.title).toMatch(/idle/i);
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Run' }));
    expect(h.api.runFile).not.toHaveBeenCalled();
  });

  it('disables Upload file… when disconnected, non-idle (Run/Jog), or busy with an explanatory title', async () => {
    let resolveUpload!: () => void;
    h.api.uploadGcode.mockImplementation(
      () =>
        new Promise<void>(resolve => {
          resolveUpload = resolve;
        })
    );

    const { rerender } = render(<FileManager />);
    const uploadBtn = screen.getByRole<HTMLButtonElement>('button', { name: /Upload file/ });
    const deleteBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Delete' });
    await waitFor(() => expect(uploadBtn.disabled).toBe(false));
    expect(uploadBtn.title).toBe('Upload G-code file to SD card');

    // Non-idle states disable Upload file… and Delete with explanatory title.
    for (const state of ['Run', 'Jog']) {
      h.api.state.value = state;
      rerender(<FileManager />);
      expect(uploadBtn.disabled).toBe(true);
      expect(uploadBtn.title).toBe('Machine must be idle');
      expect(deleteBtn.disabled).toBe(true);
    }

    // Disconnected disables Upload file… with connect prompt.
    h.api.state.value = 'Idle';
    h.api.isConnected.value = false;
    rerender(<FileManager />);
    expect(uploadBtn.disabled).toBe(true);
    expect(uploadBtn.title).toBe('Connect to machine first');

    // Back to connected + Idle: busy while uploadGcode is in flight disables Upload file…, Refresh, and Delete.
    h.api.isConnected.value = true;
    rerender(<FileManager />);
    await waitFor(() => expect(uploadBtn.disabled).toBe(false));

    const validGcode = 'G21 G90\nG0 Z5\nG1 X10 F300';
    const spy = makeFileInputInterceptor(new File([validGcode], 'job.gcode', { type: 'text/plain' }));
    fireEvent.click(uploadBtn);
    await waitFor(() => expect(h.api.uploadGcode).toHaveBeenCalledWith(validGcode, 'job.gcode'));
    spy.mockRestore();

    expect(uploadBtn.disabled).toBe(true);
    expect(deleteBtn.disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Refresh/ }).disabled).toBe(true);

    resolveUpload();
    await waitFor(() => expect(uploadBtn.disabled).toBe(false));
    expect(deleteBtn.disabled).toBe(false);
  });

  it('closes Delete confirmation immediately, no-ops on non-idle state drift, and deletes + refreshes when idle', async () => {
    const errorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const { rerender } = render(<FileManager />);
    const deleteBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Delete' });
    await waitFor(() => expect(deleteBtn.disabled).toBe(false));

    // Open Delete dialog then drift controller state to Run before clicking confirm.
    fireEvent.click(deleteBtn);
    const dialog1 = await screen.findByRole('alertdialog');
    expect(within(dialog1).getByText('Delete part.gcode?')).toBeTruthy();
    h.api.state.value = 'Run';
    rerender(<FileManager />);
    fireEvent.click(within(dialog1).getByRole('button', { name: 'Delete' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.api.deleteFile).not.toHaveBeenCalled();

    // Return to Idle and confirm deletion; handles failure cleanly and recovers busy state.
    h.api.state.value = 'Idle';
    rerender(<FileManager />);
    h.api.deleteFile.mockRejectedValueOnce(new Error('SD busy'));
    fireEvent.click(deleteBtn);
    const dialog2 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('Delete failed', { description: 'SD busy' }));
    await waitFor(() => expect(deleteBtn.disabled).toBe(false));

    // Confirm deletion succeeds and triggers refresh.
    fireEvent.click(deleteBtn);
    const dialog3 = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog3).getByRole('button', { name: 'Delete' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(h.api.deleteFile).toHaveBeenCalledWith('part.gcode'));
    await waitFor(() => expect(h.api.listFiles).toHaveBeenCalledTimes(2));
  });

  it('sorts directories first then case-insensitive alphabetically and adds mobile touch-target classes', async () => {
    h.api = makeApi([
      { name: 'zeta.gcode', size: 100, isDirectory: false },
      { name: 'Sub', size: 0, isDirectory: true },
      { name: 'alpha.gcode', size: 2048, isDirectory: false },
      { name: 'docs', size: 0, isDirectory: true },
    ]);
    render(<FileManager />);

    const list = screen.getByTestId('sd-files');
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(4));

    const items = within(list).getAllByRole('listitem');
    expect(items.map(li => li.querySelector('span[title]')?.getAttribute('title'))).toEqual(['docs', 'Sub', 'alpha.gcode', 'zeta.gcode']);
    expect(within(items[0]!).queryByRole('button')).toBeNull();
    expect(within(items[2]!).getByRole('button', { name: 'Run alpha.gcode' }).className).toContain('max-sm:size-10');
    expect(within(items[2]!).getByRole('button', { name: 'Delete' }).className).toContain('max-sm:size-10');
    expect(screen.getByRole('button', { name: 'Refresh' }).className).toContain('max-sm:size-10');
    expect(screen.getByRole('button', { name: /Upload file/ }).className).toContain('max-sm:h-10');
  });

  it('shows clear disconnected and empty SD card states', async () => {
    h.api = makeApi([]);
    h.api.isConnected.value = false;
    const { rerender } = render(<FileManager />);

    expect(screen.getByText('Connect to the machine to browse SD card files.')).toBeTruthy();
    expect(screen.queryByText('No files on SD card.')).toBeNull();
    expect(h.api.listFiles).not.toHaveBeenCalled();

    h.api.isConnected.value = true;
    rerender(<FileManager />);
    await waitFor(() => expect(screen.getByText('No files on SD card.')).toBeTruthy());
    expect(screen.queryByText('Connect to the machine to browse SD card files.')).toBeNull();
  });

  it('shows cold-start unhomed / Z-not-zeroed warning inside Run dialog description without nested block tags', async () => {
    h.api.homed = signal(false);
    h.api.zZeroedAt = signal<number | null>(null);

    const { rerender } = render(<FileManager />);
    const runBtn = await screen.findByRole('button', { name: 'Run part.gcode' });

    fireEvent.click(runBtn);
    const dialog1 = await screen.findByRole('alertdialog');
    expect(within(dialog1).getByText('Only run this if you know the machine is clear and ready to cut part.gcode.')).toBeTruthy();
    const bothWarn = within(dialog1).getByText('Warning: machine is not homed and Z zero has not been set since connecting.');
    expect(bothWarn.tagName).toBe('SPAN');
    expect(bothWarn.closest('p')?.querySelector('p, div')).toBeNull();
    fireEvent.click(within(dialog1).getByRole('button', { name: 'Cancel' }));

    h.api.homed!.value = true;
    rerender(<FileManager />);
    fireEvent.click(runBtn);
    const dialog2 = await screen.findByRole('alertdialog');
    expect(within(dialog2).getByText('Warning: Z zero has not been set since connecting.')).toBeTruthy();
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Cancel' }));

    h.api.homed!.value = false;
    h.api.zZeroedAt!.value = 1000;
    rerender(<FileManager />);
    fireEvent.click(runBtn);
    const dialog3 = await screen.findByRole('alertdialog');
    expect(within(dialog3).getByText('Warning: machine is not homed.')).toBeTruthy();
    fireEvent.click(within(dialog3).getByRole('button', { name: 'Cancel' }));

    h.api.homed!.value = true;
    rerender(<FileManager />);
    fireEvent.click(runBtn);
    const dialog4 = await screen.findByRole('alertdialog');
    expect(within(dialog4).getByText('Only run this if you know the machine is clear and ready to cut part.gcode.')).toBeTruthy();
    expect(within(dialog4).queryByText(/Warning:/)).toBeNull();
  });
});
