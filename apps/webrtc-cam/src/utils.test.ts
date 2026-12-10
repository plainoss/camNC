import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hookRuntime = vi.hoisted(() => {
  const states: unknown[] = [];
  const cleanups: Array<() => void> = [];
  let cursor = 0;
  return {
    reset() {
      states.length = 0;
      cleanups.splice(0).forEach(fn => fn());
      cursor = 0;
    },
    startRender() {
      cursor = 0;
    },
    useState<T>(init: T | (() => T)): [T, (v: T | ((prev: T) => T)) => void] {
      const idx = cursor++;
      if (!(idx in states)) {
        states[idx] = typeof init === 'function' ? (init as () => T)() : init;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setState];
    },
    useEffect(fn: () => void | (() => void)) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    cleanup() {
      cleanups.splice(0).forEach(fn => fn());
    },
  };
});

vi.mock('react', () => ({
  useState: hookRuntime.useState,
  useEffect: hookRuntime.useEffect,
}));

describe('webrtc-cam utils', () => {
  const origNavigator = globalThis.navigator;
  const origScreen = globalThis.screen;
  const origWindow = globalThis.window;

  beforeEach(() => {
    hookRuntime.reset();
  });

  afterEach(async () => {
    hookRuntime.cleanup();
    const { resetActiveCameraLabel } = await import('./utils');
    resetActiveCameraLabel();
    Object.defineProperty(globalThis, 'navigator', { value: origNavigator, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'screen', { value: origScreen, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true, writable: true });
    vi.restoreAllMocks();
  });

  it('streamFactory aligns video constraints with portrait orientation', async () => {
    Object.defineProperty(globalThis, 'screen', {
      value: { orientation: { type: 'portrait-primary' } },
      configurable: true,
      writable: true,
    });

    const getUserMedia = vi.fn(async () => ({
      getVideoTracks: () => [{ label: 'Rear Camera', contentHint: '', addEventListener: vi.fn() }],
    }));
    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaDevices: { getUserMedia } },
      configurable: true,
      writable: true,
    });

    const { streamFactory, getCameraVideoConstraints } = await import('./utils');
    expect(getCameraVideoConstraints(false)).toEqual({
      width: { ideal: 3840 },
      height: { ideal: 2160 },
      aspectRatio: { ideal: 3840 / 2160 },
      facingMode: 'environment',
    });

    await streamFactory();
    expect(getUserMedia).toHaveBeenCalledWith({
      video: {
        width: { ideal: 2160 },
        height: { ideal: 3840 },
        aspectRatio: { ideal: 2160 / 3840 },
        facingMode: 'environment',
      },
      audio: false,
    });
  });

  it('useCameraName reads enumerateDevices and streamFactory label without racing getUserMedia', async () => {
    Object.defineProperty(globalThis, 'screen', {
      value: { orientation: { type: 'portrait-primary' } },
      configurable: true,
      writable: true,
    });

    const getUserMedia = vi.fn(async () => ({
      getVideoTracks: () => [{ label: 'Pixel Rear 4K', contentHint: '', addEventListener: vi.fn() }],
    }));
    const enumerateDevices = vi.fn(async () => [
      { kind: 'videoinput', label: 'Front Camera' },
      { kind: 'videoinput', label: 'Back Dual Camera' },
    ]);

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          getUserMedia,
          enumerateDevices,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      },
      configurable: true,
      writable: true,
    });

    const { useCameraName, streamFactory } = await import('./utils');

    hookRuntime.startRender();
    const initial = useCameraName();
    expect(initial).toBe('Waiting for camera stream...');
    expect(getUserMedia).not.toHaveBeenCalled();

    // enumerateDevices resolves without ever calling getUserMedia
    await Promise.resolve();
    await Promise.resolve();
    hookRuntime.startRender();
    expect(useCameraName()).toBe('Back Dual Camera');
    expect(getUserMedia).not.toHaveBeenCalled();

    // Once streamFactory opens the camera, active track label updates subscribers cleanly
    await streamFactory();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    hookRuntime.startRender();
    expect(useCameraName()).toBe('Pixel Rear 4K');
  });
});
