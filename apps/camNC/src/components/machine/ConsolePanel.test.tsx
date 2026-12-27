import { signal } from '@preact/signals-react';
import type { ConsoleLine } from '@wbcnc/fluidnc';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsolePanel } from './ConsolePanel';

const h = vi.hoisted(() => ({
  api: null as unknown as {
    isConnected: ReturnType<typeof signal<boolean>>;
    consoleLines: ReturnType<typeof signal<ConsoleLine[]>>;
    sendLines: ReturnType<typeof vi.fn>;
    clearConsole: ReturnType<typeof vi.fn>;
  },
}));

vi.mock('@/lib/fluidnc/machine', () => ({ getCncApi: () => h.api, getExistingCncApi: () => h.api }));
vi.mock('@/lib/fluidnc/machineInstance', () => ({ getExistingCncApi: () => h.api }));

function makeLines(count: number, kind: ConsoleLine['kind'] = 'data'): ConsoleLine[] {
  return Array.from({ length: count }, (_, i) => ({ kind, text: `line ${i}`, time: i }));
}

beforeEach(() => {
  h.api = {
    isConnected: signal(true),
    consoleLines: signal<ConsoleLine[]>([]),
    sendLines: vi.fn().mockResolvedValue([]),
    clearConsole: vi.fn(() => {
      h.api.consoleLines.value = [];
    }),
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('ConsolePanel', () => {
  it('shows clear disconnected vs connected placeholders, guards trimmed/disconnected sends, and applies mobile tap sizes', () => {
    h.api.isConnected.value = false;
    const { rerender } = render(<ConsolePanel />);

    const input = screen.getByPlaceholderText<HTMLInputElement>('Connect to machine to send commands');
    const sendBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Send' });
    const clearBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Clear' });
    const showOkLabel = screen.getByText('Show ok').closest('label');

    expect(input.disabled).toBe(true);
    expect(sendBtn.disabled).toBe(true);
    expect(input.className).toContain('max-sm:min-h-10');
    expect(sendBtn.className).toContain('max-sm:h-10');
    expect(clearBtn.className).toContain('max-sm:h-10');
    expect(showOkLabel?.className).toContain('max-sm:h-10');

    // Guarded submit while disconnected does not send.
    fireEvent.submit(input.closest('form')!);
    expect(h.api.sendLines).not.toHaveBeenCalled();

    h.api.isConnected.value = true;
    rerender(<ConsolePanel />);
    expect(input.placeholder).toBe('Send G-code or $ command…');
    expect(input.disabled).toBe(false);

    // Whitespace-only input is ignored.
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.click(sendBtn);
    expect(h.api.sendLines).not.toHaveBeenCalled();

    // Trimmed non-empty command is sent and input clears.
    fireEvent.change(input, { target: { value: '  G0 X10  ' } });
    fireEvent.click(sendBtn);
    expect(h.api.sendLines).toHaveBeenCalledWith('G0 X10', 0);
    expect(input.value).toBe('');
  });

  it('recalls up to 50 commands with ArrowUp/ArrowDown and restores the in-progress draft', () => {
    render(<ConsolePanel />);
    const input = screen.getByPlaceholderText<HTMLInputElement>('Send G-code or $ command…');

    for (let i = 0; i < 55; i++) {
      fireEvent.change(input, { target: { value: `G0 X${i}` } });
      fireEvent.submit(input.closest('form')!);
    }

    fireEvent.change(input, { target: { value: 'M3 S12000' } });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.value).toBe('G0 X54');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.value).toBe('G0 X53');

    // Returning past the latest command restores the unsent draft.
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.value).toBe('G0 X54');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.value).toBe('M3 S12000');

    // History is capped at 50 entries (oldest 0..4 evicted, 5 retained).
    for (let i = 0; i < 60; i++) {
      fireEvent.keyDown(input, { key: 'ArrowUp' });
    }
    expect(input.value).toBe('G0 X5');
  });

  it('pauses auto-scroll when scrolled up > 24px and snaps + resumes on Jump to bottom', () => {
    h.api.consoleLines.value = makeLines(40);
    const { rerender } = render(<ConsolePanel />);
    const box = screen.getByTestId('machine-console');
    const scrollToSpy = vi.spyOn(box, 'scrollTo');

    expect(screen.queryByRole('button', { name: 'Jump to bottom' })).toBeNull();
    scrollToSpy.mockClear();

    // Simulate overflowing scroll container and user scrolling up (> 24px from bottom).
    Object.defineProperty(box, 'scrollHeight', { value: 600, configurable: true });
    Object.defineProperty(box, 'clientHeight', { value: 192, configurable: true });
    Object.defineProperty(box, 'scrollTop', { value: 100, writable: true, configurable: true });
    fireEvent.scroll(box);

    const jumpBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Jump to bottom' });
    expect(jumpBtn.type).toBe('button');

    // Appending new lines while paused must NOT auto-scroll.
    h.api.consoleLines.value = makeLines(42);
    rerender(<ConsolePanel />);
    expect(scrollToSpy).not.toHaveBeenCalled();

    // Clicking Jump to bottom snaps to bottom and resumes sticky auto-scroll.
    fireEvent.click(jumpBtn);
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 600 });
    expect(screen.queryByRole('button', { name: 'Jump to bottom' })).toBeNull();

    scrollToSpy.mockClear();
    h.api.consoleLines.value = makeLines(43);
    rerender(<ConsolePanel />);
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 600 });
  });

  it('filters ok lines unless Show ok is checked and clears console', () => {
    h.api.consoleLines.value = [
      { kind: 'sent', text: 'G0 X0', time: 1 },
      { kind: 'ok', text: 'ok', time: 2 },
    ];
    const { rerender } = render(<ConsolePanel />);
    const box = screen.getByTestId('machine-console');

    expect(box.textContent).toContain('> G0 X0');
    expect(box.textContent).not.toContain('ok');

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show ok' }));
    rerender(<ConsolePanel />);
    expect(box.textContent).toContain('ok');

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(h.api.clearConsole).toHaveBeenCalledTimes(1);
  });
});
