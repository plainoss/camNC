import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { hasSpecHooksBuild, keepResourceEntries, openPage, openPageInContext, resolveServerUrl } from './harness.mjs';

describe('spec pages', () => {
  it('keep every resource entry, so adapters still find the app modules a long dev-server load fetched last', async () => {
    const scripts = [];
    const page = { setDefaultTimeout: vi.fn(), on: vi.fn() };
    const context = { addInitScript: vi.fn(async script => scripts.push(script)), newPage: vi.fn(async () => page) };
    await openPage({ newContext: vi.fn(async () => context) });
    expect(scripts).toEqual([keepResourceEntries]);
    expect(context.addInitScript.mock.invocationCallOrder[0]).toBeLessThan(context.newPage.mock.invocationCallOrder[0]);
    const setResourceTimingBufferSize = vi.fn();
    vi.stubGlobal('performance', { setResourceTimingBufferSize });
    try {
      keepResourceEntries();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(setResourceTimingBufferSize.mock.calls[0][0]).toBeGreaterThan(250);
  });

  it('clears origin storage via CDP when reusing a context, without touching HTTP cache', async () => {
    const send = vi.fn(async () => {});
    const detach = vi.fn(async () => {});
    const page = { setDefaultTimeout: vi.fn(), on: vi.fn() };
    const context = {
      newPage: vi.fn(async () => page),
      newCDPSession: vi.fn(async () => ({ send, detach })),
    };

    await openPageInContext(context, { url: 'http://127.0.0.1:4173/cam', clear: false });
    expect(context.newCDPSession).not.toHaveBeenCalled();

    await openPageInContext(context, { url: 'http://127.0.0.1:4173/cam', clear: true });
    expect(context.newCDPSession).toHaveBeenCalledWith(page);
    expect(send).toHaveBeenCalledWith('Storage.clearDataForOrigin', {
      origin: 'http://127.0.0.1:4173',
      storageTypes: 'cookies,local_storage,indexeddb,websql,cache_storage,service_workers',
    });
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('resolves explicit --url before SPEC_BASE_URL', () => {
    const prev = process.env.SPEC_BASE_URL;
    try {
      delete process.env.SPEC_BASE_URL;
      expect(resolveServerUrl()).toBeNull();
      expect(resolveServerUrl('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173');
      process.env.SPEC_BASE_URL = 'http://127.0.0.1:4173';
      expect(resolveServerUrl()).toBe('http://127.0.0.1:4173');
      expect(resolveServerUrl('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173');
    } finally {
      if (prev === undefined) delete process.env.SPEC_BASE_URL;
      else process.env.SPEC_BASE_URL = prev;
    }
  });

  it('recognizes dist builds only when both spec hooks and settled signal are bundled', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'camnc-dist-'));
    try {
      expect(hasSpecHooksBuild(dir)).toBe(false);
      await mkdir(path.join(dir, 'dist', 'assets'), { recursive: true });
      await writeFile(path.join(dir, 'dist', 'index.html'), '<!doctype html>');
      await writeFile(path.join(dir, 'dist', 'assets', 'index-abc.js'), 'console.log("prod");');
      expect(hasSpecHooksBuild(dir)).toBe(false);
      await writeFile(path.join(dir, 'dist', 'assets', 'specHooks-abc.js'), 'window.__camncSpecHooks={};');
      expect(hasSpecHooksBuild(dir)).toBe(false);
      await writeFile(path.join(dir, 'dist', 'assets', 'settled-abc.js'), 'window.__camncSettled=()=>{};');
      expect(hasSpecHooksBuild(dir)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
