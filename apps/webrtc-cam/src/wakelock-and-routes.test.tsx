import { createMemoryHistory, createRouter } from '@tanstack/react-router';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { routeTree } from './routeTree.gen';
import { IndexLanding } from './routes/index';
import { ServerCard } from './server-card';

describe('ServerCard and routes', () => {
  const origNavigator = globalThis.navigator;

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', { value: origNavigator, configurable: true, writable: true });
    vi.restoreAllMocks();
  });

  it('hides Wake Lock Inactive banner when Wake Lock API is unsupported', () => {
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
    const html = renderToStaticMarkup(createElement(ServerCard, { status: 'idle' }));
    expect(html).toContain('WebRTC Camera Stream');
    expect(html).not.toContain('Wake Lock Inactive');
  });

  it('shows Wake Lock Inactive banner when Wake Lock API is supported and not active yet', () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: { wakeLock: { request: vi.fn() } },
      configurable: true,
      writable: true,
    });
    const html = renderToStaticMarkup(createElement(ServerCard, { status: 'idle' }));
    expect(html).toContain('Wake Lock Inactive');
  });

  it('registers / index route in routeTree and renders IndexLanding cleanly', async () => {
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    expect(Object.keys(router.routesByPath)).toContain('/');
    expect(Object.keys(router.routesByPath)).toContain('/webrtc-custom');

    await router.load();
    expect(router.state.matches.some(m => m.routeId === '/')).toBe(true);

    const html = renderToStaticMarkup(createElement(IndexLanding));
    expect(html).toContain('CamNC WebRTC Camera');
  });
});
