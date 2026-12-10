import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockIsMobile = vi.hoisted(() => ({ value: true }));

vi.mock('react-device-detect', () => ({
  get isMobile() {
    return mockIsMobile.value;
  },
}));

describe('portrait-orientation', () => {
  const origScreen = globalThis.screen;
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;

  afterEach(() => {
    Object.defineProperty(globalThis, 'screen', { value: origScreen, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: origDocument, configurable: true, writable: true });
    mockIsMobile.value = true;
    vi.restoreAllMocks();
  });

  it('getCurrentOrientation reads screen.orientation.type and falls back to matchMedia and window.orientation', async () => {
    const { getCurrentOrientation } = await import('./orientation-utils');

    Object.defineProperty(globalThis, 'screen', {
      value: { orientation: { type: 'landscape-secondary' } },
      configurable: true,
      writable: true,
    });
    expect(getCurrentOrientation()).toBe('landscape-secondary');

    Object.defineProperty(globalThis, 'screen', { value: {}, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'window', {
      value: { matchMedia: vi.fn(() => ({ matches: false })) },
      configurable: true,
      writable: true,
    });
    expect(getCurrentOrientation()).toBe('landscape-primary');

    Object.defineProperty(globalThis, 'window', {
      value: { matchMedia: vi.fn(() => ({ matches: true })) },
      configurable: true,
      writable: true,
    });
    expect(getCurrentOrientation()).toBe('portrait-primary');

    Object.defineProperty(globalThis, 'window', {
      value: { orientation: 90 },
      configurable: true,
      writable: true,
    });
    expect(getCurrentOrientation()).toBe('landscape-primary');
  });

  it('lockPortraitOrientation guards missing or rejecting requestFullscreen and orientation.lock', async () => {
    const { lockPortraitOrientation } = await import('./orientation-utils');

    const lock = vi.fn().mockResolvedValue(undefined);
    const requestFullscreen = vi.fn().mockRejectedValue(new Error('Fullscreen denied'));
    Object.defineProperty(globalThis, 'document', {
      value: { documentElement: { requestFullscreen } },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'screen', {
      value: { orientation: { lock } },
      configurable: true,
      writable: true,
    });

    await expect(lockPortraitOrientation()).resolves.toBe(true);
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    expect(lock).toHaveBeenCalledWith('portrait-primary');

    // Missing requestFullscreen + rejecting orientation.lock must not throw
    Object.defineProperty(globalThis, 'document', {
      value: { documentElement: {} },
      configurable: true,
      writable: true,
    });
    lock.mockRejectedValueOnce(new Error('NotSupportedError'));
    await expect(lockPortraitOrientation()).resolves.toBe(false);
  });

  it('PortraitOrientation renders overlay only on mobile in landscape and PortraitLockButton hides when lock is unavailable', async () => {
    const { PortraitLockButton, PortraitOrientation } = await import('./portrait-orientation');

    Object.defineProperty(globalThis, 'screen', {
      value: { orientation: { type: 'landscape-primary' } },
      configurable: true,
      writable: true,
    });
    const landscapeHtml = renderToStaticMarkup(createElement(PortraitOrientation));
    expect(landscapeHtml).toContain('Please Rotate Your Device and Lock Rotation');
    // Lock button is omitted when screen.orientation.lock is absent
    expect(landscapeHtml).not.toContain('Lock to Portrait');

    Object.defineProperty(globalThis, 'screen', {
      value: { orientation: { type: 'landscape-primary', lock: vi.fn() } },
      configurable: true,
      writable: true,
    });
    const lockBtnHtml = renderToStaticMarkup(createElement(PortraitLockButton));
    expect(lockBtnHtml).toContain('Lock to Portrait');

    Object.defineProperty(globalThis, 'screen', {
      value: { orientation: { type: 'portrait-primary', lock: vi.fn() } },
      configurable: true,
      writable: true,
    });
    expect(renderToStaticMarkup(createElement(PortraitOrientation))).toBe('');

    mockIsMobile.value = false;
    Object.defineProperty(globalThis, 'screen', {
      value: { orientation: { type: 'landscape-primary', lock: vi.fn() } },
      configurable: true,
      writable: true,
    });
    expect(renderToStaticMarkup(createElement(PortraitOrientation))).toBe('');
  });
});
