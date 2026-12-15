import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hookRuntime = vi.hoisted(() => {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const cleanups: Array<() => void> = [];
  let stateCursor = 0;
  let refCursor = 0;

  return {
    reset() {
      states.length = 0;
      refs.length = 0;
      cleanups.splice(0).forEach(fn => fn());
      stateCursor = 0;
      refCursor = 0;
    },
    startRender() {
      stateCursor = 0;
      refCursor = 0;
    },
    useState<T>(init: T): [T, (next: T | ((prev: T) => T)) => void] {
      const idx = stateCursor++;
      if (!(idx in states)) states[idx] = init;
      const setState = (next: T | ((prev: T) => T)) => {
        states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx] as T) : next;
      };
      return [states[idx] as T, setState];
    },
    useRef<T>(init: T) {
      const idx = refCursor++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx] as { current: T };
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
    useEffect(fn: () => void | (() => void)) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    unmount() {
      cleanups.splice(0).forEach(fn => fn());
    },
  };
});

vi.mock('react', () => ({
  useState: hookRuntime.useState,
  useRef: hookRuntime.useRef,
  useCallback: hookRuntime.useCallback,
  useEffect: hookRuntime.useEffect,
}));

describe('useWakeLock', () => {
  const origNavigator = globalThis.navigator;
  const origDocument = globalThis.document;

  beforeEach(() => {
    hookRuntime.reset();
  });

  afterEach(() => {
    hookRuntime.unmount();
    Object.defineProperty(globalThis, 'navigator', { value: origNavigator, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true, writable: true });
    vi.restoreAllMocks();
  });

  it('exposes isSupported = false and does not throw when Wake Lock API is absent', async () => {
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', {
      value: {
        visibilityState: 'visible',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });

    const { useWakeLock } = await import('@wbcnc/ui/hooks/use-wakelock');
    hookRuntime.startRender();
    const res = useWakeLock();
    expect(res.isSupported).toBe(false);
    expect(res.wakeLock).toBeNull();
    expect(() => res.requestWakeLock()).not.toThrow();
  });

  it('re-acquires wake lock on visibilitychange when document becomes visible', async () => {
    const docListeners = new Map<string, Set<() => void>>();
    const mockDoc = {
      visibilityState: 'visible' as DocumentVisibilityState,
      addEventListener: (ev: string, fn: () => void) => {
        const set = docListeners.get(ev) ?? new Set();
        set.add(fn);
        docListeners.set(ev, set);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        docListeners.get(ev)?.delete(fn);
      },
    };
    Object.defineProperty(globalThis, 'document', { value: mockDoc, configurable: true, writable: true });

    const createSentinel = () => {
      const listeners = new Map<string, Set<() => void>>();
      return {
        released: false,
        release: vi.fn(async () => {}),
        addEventListener: (ev: string, fn: () => void) => {
          const set = listeners.get(ev) ?? new Set();
          set.add(fn);
          listeners.set(ev, set);
        },
        emitRelease() {
          for (const fn of listeners.get('release') ?? []) fn();
        },
      };
    };

    const s1 = createSentinel();
    const s2 = createSentinel();
    const request = vi.fn().mockResolvedValueOnce(s1).mockResolvedValueOnce(s2);
    Object.defineProperty(globalThis, 'navigator', {
      value: { wakeLock: { request } },
      configurable: true,
      writable: true,
    });

    const { useWakeLock } = await import('@wbcnc/ui/hooks/use-wakelock');
    hookRuntime.startRender();
    const initial = useWakeLock();
    expect(initial.isSupported).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);

    await new Promise(r => setTimeout(r, 0));

    // Simulate OS releasing wake lock while tab goes hidden
    mockDoc.visibilityState = 'hidden';
    s1.emitRelease();

    // Becoming visible again triggers re-acquisition
    mockDoc.visibilityState = 'visible';
    for (const fn of docListeners.get('visibilitychange') ?? []) fn();
    expect(request).toHaveBeenCalledTimes(2);

    await new Promise(r => setTimeout(r, 0));

    // Unmount releases the active sentinel
    hookRuntime.unmount();
    expect(s2.release).toHaveBeenCalledTimes(1);
  });
});
