import { useStore } from '@/store/store';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { getCncApi } from '@/lib/fluidnc/machine';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JogPanel } from './controls';
import { RealtimeButtons } from './MachineStatusBar';

// Once for the whole file: a signal's value can't be spied on twice.
beforeAll(() => {
  vi.spyOn(getCncApi().canJog, 'value', 'get').mockReturnValue(true);
});

const keyboardJog = () => useStore.getState().machinePrefs.keyboardJog;
const view = () => <JogPanel />;

afterEach(() => {
  cleanup();
  useStore.getState().setMachinePrefs({ keyboardJog: false });
});

describe('the jog panel, always in view while preparing', () => {
  it('turns keyboard jog off when it appears and when it goes, whatever was saved', () => {
    useStore.getState().setMachinePrefs({ keyboardJog: true });
    const { unmount } = render(view());
    expect(keyboardJog()).toBe(false);
    const toggle = screen.getByRole('button', { name: 'Keyboard off' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(toggle);
    expect(keyboardJog()).toBe(true);
    expect(screen.getByRole('button', { name: 'Keyboard on' }).getAttribute('aria-pressed')).toBe('true');

    unmount();
    expect(keyboardJog()).toBe(false);
  });

  it('never jogs from arrow keys meant for the step list', () => {
    const api = getCncApi();
    const jog = vi.spyOn(api, 'jogRelative').mockResolvedValue(undefined as never);
    try {
      render(view());
      fireEvent.click(screen.getByRole('button', { name: 'Keyboard off' }));
      fireEvent.keyDown(screen.getByRole('combobox', { name: 'XY jog step' }), { key: 'ArrowUp' });
      expect(jog).not.toHaveBeenCalled();
      // Elsewhere the same key does jog: that's what the toggle is for.
      fireEvent.keyDown(window, { key: 'ArrowUp' });
      expect(jog).toHaveBeenCalledTimes(1);
      fireEvent.keyUp(window, { key: 'ArrowUp' });
    } finally {
      jog.mockRestore();
    }
  });

  it('makes one micro step per press with Shift, and does not repeat it', () => {
    const api = getCncApi();
    const jog = vi.spyOn(api, 'jogRelative').mockResolvedValue(undefined as never);
    const cancel = vi.spyOn(api, 'jogCancel').mockImplementation(() => {});
    try {
      render(view());
      fireEvent.click(screen.getByRole('button', { name: 'Keyboard off' }));
      fireEvent.keyDown(window, { key: 'PageUp', shiftKey: true });
      expect(jog).toHaveBeenCalledTimes(1);
      expect(jog.mock.calls[0]![0].z).toBe(0.05);
      fireEvent.keyDown(window, { key: 'PageUp', shiftKey: true, repeat: true });
      expect(jog).toHaveBeenCalledTimes(1);
      fireEvent.keyUp(window, { key: 'PageUp' });
      expect(cancel).not.toHaveBeenCalled();

      jog.mockClear();
      fireEvent.keyDown(window, { key: 'ArrowUp', shiftKey: true });
      const { x = 0, y = 0 } = jog.mock.calls[0]![0];
      expect(Math.hypot(x, y)).toBeCloseTo(0.1);
    } finally {
      jog.mockRestore();
      cancel.mockRestore();
    }
  });

  describe('a jog button', () => {
    const setup = () => {
      const api = getCncApi();
      const jog = vi.spyOn(api, 'jogRelative').mockResolvedValue(undefined as never);
      useStore.getState().setMachinePrefs({ jogStepZ: 1 });
      render(view());
      return { jog, button: screen.getByRole('button', { name: /^Z\+/ }), restore: () => jog.mockRestore() };
    };

    it('moves the usual step on a click, and a micro step with Shift', () => {
      const { jog, button, restore } = setup();
      fireEvent.click(button);
      expect(jog.mock.calls[0]![0].z).toBe(1);
      fireEvent.click(button, { shiftKey: true });
      expect(jog.mock.calls[1]![0].z).toBe(0.05);
      restore();
    });

    it('offers other sizes on a long press, and letting go moves nothing', () => {
      vi.useFakeTimers();
      const { jog, button, restore } = setup();
      try {
        fireEvent.pointerDown(button, { button: 0 });
        act(() => vi.advanceTimersByTime(500));
        fireEvent.pointerUp(button);
        fireEvent.click(button);
        expect(jog).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: '5 mm' }));
        expect(jog.mock.calls[0]![0].z).toBe(5);
        // Just this move: the usual step stays.
        expect(useStore.getState().machinePrefs.jogStepZ).toBe(1);
      } finally {
        vi.useRealTimers();
        restore();
      }
    });

    it('keeps a size as the usual step when asked to, from a right click too', () => {
      const { jog, button, restore } = setup();
      fireEvent.contextMenu(button);
      fireEvent.click(screen.getByRole('checkbox'));
      fireEvent.click(screen.getByRole('button', { name: '10 mm' }));
      expect(jog.mock.calls[0]![0].z).toBe(10);
      expect(useStore.getState().machinePrefs.jogStepZ).toBe(10);
      restore();
    });

    it('moves nothing on a cancelled long press', () => {
      const { jog, button, restore } = setup();
      fireEvent.contextMenu(button);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(jog).not.toHaveBeenCalled();
      restore();
    });
  });

  it('picks the step sizes from short lists', () => {
    render(view());
    fireEvent.change(screen.getByRole('combobox', { name: 'XY jog step' }), { target: { value: '50' } });
    expect(useStore.getState().machinePrefs.jogStepXY).toBe(50);
    fireEvent.change(screen.getByRole('combobox', { name: 'Z jog step' }), { target: { value: '5' } });
    expect(useStore.getState().machinePrefs.jogStepZ).toBe(5);
  });

  it('supports laptop Z keys (R/F, Alt+Up/Down), WASD XY, Esc/Space stop, and legend toggle', () => {
    const api = getCncApi();
    const jog = vi.spyOn(api, 'jogRelative').mockResolvedValue(undefined as never);
    const cancel = vi.spyOn(api, 'jogCancel').mockImplementation(() => {});
    const prevConnection = api.connection.value;
    api.connection.value = 'connected';
    try {
      render(view());
      expect(screen.queryByText(/XY: ←↑↓→ \/ WASD/)).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Keyboard off' }));
      expect(screen.getByText(/XY: ←↑↓→ \/ WASD/)).toBeTruthy();

      // R/F for Z jog, continuous + keyup cancel even if Shift changed before keyup
      fireEvent.keyDown(window, { code: 'KeyR', key: 'r' });
      expect(jog).toHaveBeenCalledWith({ x: undefined, y: undefined, z: 300 }, expect.any(Number));
      fireEvent.keyUp(window, { code: 'KeyR', key: 'R', shiftKey: true });
      expect(cancel).toHaveBeenCalledTimes(1);

      jog.mockClear();
      fireEvent.keyDown(window, { code: 'KeyF', key: 'F', shiftKey: true });
      expect(jog).toHaveBeenCalledWith({ x: undefined, y: undefined, z: -0.05 }, expect.any(Number));

      // Alt + ArrowUp / ArrowDown for Z jog
      jog.mockClear();
      fireEvent.keyDown(window, { code: 'ArrowUp', key: 'ArrowUp', altKey: true, shiftKey: true });
      expect(jog).toHaveBeenCalledWith({ x: undefined, y: undefined, z: 0.05 }, expect.any(Number));
      jog.mockClear();
      fireEvent.keyDown(window, { code: 'ArrowDown', key: 'ArrowDown', altKey: true, shiftKey: true });
      expect(jog).toHaveBeenCalledWith({ x: undefined, y: undefined, z: -0.05 }, expect.any(Number));

      // WASD XY jog
      jog.mockClear();
      fireEvent.keyDown(window, { code: 'KeyW', key: 'w', shiftKey: true });
      const { x = 0, y = 0 } = jog.mock.calls[0]![0];
      expect(Math.hypot(x, y)).toBeCloseTo(0.1);

      // Ctrl / Meta shortcuts are ignored
      jog.mockClear();
      fireEvent.keyDown(window, { code: 'KeyR', key: 'r', ctrlKey: true });
      fireEvent.keyDown(window, { code: 'KeyW', key: 'w', metaKey: true });
      expect(jog).not.toHaveBeenCalled();

      // Space and Escape cancel active jog and stop propagation so document listeners (PlayPauseButton) don't fire
      const docKeyDown = vi.fn();
      document.addEventListener('keydown', docKeyDown);
      try {
        cancel.mockClear();
        fireEvent.keyDown(window, { code: 'KeyD', key: 'd' });
        fireEvent.keyDown(window, { code: 'Space', key: ' ' });
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(docKeyDown).not.toHaveBeenCalled();
      } finally {
        document.removeEventListener('keydown', docKeyDown);
      }

      fireEvent.keyDown(window, { code: 'KeyA', key: 'a' });
      fireEvent.keyDown(window, { code: 'Escape', key: 'Escape' });
      expect(cancel).toHaveBeenCalledTimes(2);

      // Releasing Alt cancels an active Alt+ArrowUp continuous jog
      jog.mockClear();
      cancel.mockClear();
      fireEvent.keyDown(window, { code: 'ArrowUp', key: 'ArrowUp', altKey: true });
      expect(jog).toHaveBeenCalledTimes(1);
      fireEvent.keyUp(window, { code: 'AltLeft', key: 'Alt' });
      expect(cancel).toHaveBeenCalledTimes(1);

      // Ignores jog keys when a dialog/alertdialog overlay is open
      jog.mockClear();
      const overlay = document.createElement('div');
      overlay.setAttribute('role', 'alertdialog');
      document.body.appendChild(overlay);
      try {
        fireEvent.keyDown(window, { code: 'KeyW', key: 'w' });
        expect(jog).not.toHaveBeenCalled();
      } finally {
        overlay.remove();
      }
    } finally {
      jog.mockRestore();
      cancel.mockRestore();
      api.connection.value = prevConnection;
    }
  });
});

describe('RealtimeButtons', () => {
  it('keeps Home mounted and disabled while jogging so the header does not jump', () => {
    const api = getCncApi();
    const prevConnection = api.connection.value;
    const prevStatus = api.status.value;
    const baseStatus = { state: 'Idle', mpos: { x: 0, y: 0, z: 0 }, wpos: { x: 0, y: 0, z: 0 }, wco: { x: 0, y: 0, z: 0 } };
    api.connection.value = 'connected';
    api.status.value = baseStatus as never;
    try {
      const { rerender } = render(<RealtimeButtons />);
      const idleHome = screen.getByRole('button', { name: 'Home' }) as HTMLButtonElement;
      expect(idleHome.disabled).toBe(false);

      api.status.value = { ...baseStatus, state: 'Jog' } as never;
      rerender(<RealtimeButtons />);
      const jogHome = screen.getByRole('button', { name: 'Home' }) as HTMLButtonElement;
      expect(jogHome.disabled).toBe(true);
    } finally {
      api.connection.value = prevConnection;
      api.status.value = prevStatus;
    }
  });
});
