import { kDefaultHardware, useHoldHardware } from '@/cam/holdHardware';
import { useCuttingData } from '@/cam/cuttingData';
import { useToolLibrary } from '@/cam/toolLibrary';
import { clearSettingsSyncState, fetchUserSettings, setSettingsAuth } from '@/lib/settings-sync/settings-api';
import { toast } from '@wbcnc/ui/components/sonner';
import superjson from 'superjson';
import { Vector2 } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelPendingSettingsSave,
  createStorage,
  getSettingsSyncStatus,
  isSyncHydrating,
  runWithoutSync,
  runWithoutSyncAsync,
  setServerSettings,
} from './store-storage';

const value = { state: { toolDiameter: 6, offset: new Vector2(1, 2) }, version: 1 };

afterEach(() => {
  cancelPendingSettingsSave();
  clearSettingsSyncState();
  setServerSettings(null);
  setSettingsAuth(null);
  useToolLibrary.setState({ bits: [], imports: [] });
  useCuttingData.setState({ saved: {} });
  useHoldHardware.setState({ hardware: kDefaultHardware });
  localStorage.removeItem('settings');
  vi.restoreAllMocks();
});

describe('createStorage', () => {
  it('prefers settings loaded from the server over localStorage', () => {
    localStorage.setItem('settings', superjson.stringify({ state: { toolDiameter: 3 }, version: 1 }));
    setServerSettings(superjson.serialize(value));
    expect(createStorage().getItem('settings')).toEqual(value);
  });

  it('falls back to localStorage when signed out', () => {
    localStorage.setItem('settings', superjson.stringify(value));
    expect(createStorage().getItem('settings')).toEqual(value);
  });

  it('saves locally and uploads full settings (including CAM stores) when signed in', async () => {
    const fetchMock = vi
      .spyOn(window, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ updatedAt: '2026-01-01T00:00:00Z' }), { status: 200, headers: { ETag: '"v1"' } }));
    setSettingsAuth(async () => 'token');
    useToolLibrary.setState({
      bits: [{ id: 'b1', source: 'custom', number: 1, diameter: 6, name: '6 mm flat' }],
      imports: [],
    });
    useCuttingData.setState({ saved: { '1|6|6 mm flat@oak': { feed: 2000 } } });
    useHoldHardware.setState({ hardware: { ...kDefaultHardware, clamp: { ...kDefaultHardware.clamp, d: 7 } } });

    await createStorage().setItem('settings', value as any);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(superjson.parse(localStorage.getItem('settings')!)).toEqual(value);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/settings');
    expect(init?.method).toBe('PUT');
    expect((init!.headers as Record<string, string>).Authorization).toBe('Bearer token');
    expect(superjson.deserialize(JSON.parse(init!.body as string))).toEqual({
      state: {
        ...value.state,
        toolLibrary: {
          bits: [{ id: 'b1', source: 'custom', number: 1, diameter: 6, name: '6 mm flat' }],
          imports: [],
        },
        cuttingData: { '1|6|6 mm flat@oak': { feed: 2000 } },
        holdHardware: { ...kDefaultHardware, clamp: { ...kDefaultHardware.clamp, d: 7 } },
      },
      version: 1,
    });
  });

  it('does not call the API when signed out', async () => {
    const fetchMock = vi.spyOn(window, 'fetch');
    await createStorage().setItem('settings', value as any);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('settings')).not.toBeNull();
  });

  it('catches async upload failures and surfaces sync error cleanly', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const toastSpy = vi.spyOn(toast, 'error').mockImplementation(() => 'err');
    vi.spyOn(window, 'fetch').mockResolvedValue(new Response('oops', { status: 500 }));
    setSettingsAuth(async () => 'token');

    createStorage().setItem('settings', value as any);
    await vi.waitFor(() => expect(getSettingsSyncStatus().state).toBe('error'));
    expect(getSettingsSyncStatus()).toMatchObject({ state: 'error', conflict: false });
    expect(toastSpy).toHaveBeenCalled();
  });

  it('handles 412 conflict responses gracefully with conflict status and toast', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const toastSpy = vi.spyOn(toast, 'error').mockImplementation(() => 'conflict');
    const fetchMock = vi
      .spyOn(window, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ settings: value, updatedAt: '2026-01-01T00:00:00Z' }), {
          status: 200,
          headers: { ETag: '"etag-1"' },
        })
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'precondition failed' }), { status: 412 }));

    setSettingsAuth(async () => 'token');
    await fetchUserSettings();
    createStorage().setItem('settings', value as any);

    await vi.waitFor(() => expect(getSettingsSyncStatus()).toMatchObject({ state: 'error', conflict: true }));
    expect((fetchMock.mock.calls[1]![1]!.headers as Record<string, string>)['If-Match']).toBe('"etag-1"');
    expect(toastSpy).toHaveBeenCalledWith(expect.stringContaining('another device'), expect.any(Object));
  });

  it('flushes pending throttled writes on pagehide and beforeunload with keepalive: true', async () => {
    const fetchMock = vi.spyOn(window, 'fetch').mockResolvedValue(new Response(JSON.stringify({ updatedAt: 't' }), { status: 200 }));
    setSettingsAuth(async () => 'token');
    const storage = createStorage();

    // First write fires immediately; second write within 500ms is throttled.
    storage.setItem('settings', value as any);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    storage.setItem('settings', { ...value, state: { ...value.state, toolDiameter: 8 } } as any);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new PageTransitionEvent('pagehide'));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1]![1]?.keepalive).toBe(true);

    // Also verify beforeunload flushes a pending throttled write.
    storage.setItem('settings', { ...value, state: { ...value.state, toolDiameter: 4 } } as any);
    window.dispatchEvent(new Event('beforeunload'));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[2]![1]?.keepalive).toBe(true);
  });

  it('serializes overlapping cloud PUT uploads so the second waits for the first ETag', async () => {
    let resolveFirst!: (resp: Response) => void;
    const fetchMock = vi
      .spyOn(window, 'fetch')
      .mockImplementationOnce(
        () =>
          new Promise<Response>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ updatedAt: 't2' }), { status: 200, headers: { ETag: '"etag-2"' } }));

    setSettingsAuth(async () => 'token');
    const storage = createStorage();

    // First edit triggers immediate PUT #1 (held open).
    storage.setItem('settings', { state: { toolDiameter: 3 }, version: 1 } as any);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // Second edit 600ms later fires while PUT #1 is still in flight; it must wait for PUT #1 to finish.
    storage.setItem('settings', { state: { toolDiameter: 6 }, version: 1 } as any);
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Complete PUT #1 with ETag "etag-1"; PUT #2 must then run with If-Match: "etag-1".
    resolveFirst(new Response(JSON.stringify({ updatedAt: 't1' }), { status: 200, headers: { ETag: '"etag-1"' } }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect((fetchMock.mock.calls[1]![1]!.headers as Record<string, string>)['If-Match']).toBe('"etag-1"');
    expect(getSettingsSyncStatus().state).toBe('idle');
  });

  it('uses UTF-8 byte length for the keepalive 60 KB limit', async () => {
    const fetchMock = vi.spyOn(window, 'fetch').mockResolvedValue(new Response(JSON.stringify({ updatedAt: 't' }), { status: 200 }));
    setSettingsAuth(async () => 'token');
    const storage = createStorage();

    // First write consumes the leading throttle slot.
    storage.setItem('settings', value as any);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // 20,000 4-byte emoji: UTF-16 length ~40k (<= 60k), UTF-8 byteLength ~80k (> 60k) -> must omit keepalive.
    const emojiPayload = { state: { label: '😀'.repeat(20_000) }, version: 1 };
    expect(JSON.stringify(emojiPayload).length).toBeLessThan(60_000);
    expect(new TextEncoder().encode(JSON.stringify(emojiPayload)).byteLength).toBeGreaterThan(60_000);

    storage.setItem('settings', emojiPayload as any);
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1]![1]?.keepalive).toBeUndefined();
  });

  it('does not drop new account saves or leak error toasts when signing out during an in-flight PUT', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const toastSpy = vi.spyOn(toast, 'error').mockImplementation(() => 'err');
    let rejectOld!: (err: Error) => void;
    const fetchMock = vi
      .spyOn(window, 'fetch')
      .mockImplementationOnce(
        () =>
          new Promise<Response>((_, reject) => {
            rejectOld = reject;
          })
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ updatedAt: 't2' }), { status: 200, headers: { ETag: '"etag-new"' } }));

    setSettingsAuth(async () => 'old-token');
    const storage = createStorage();
    storage.setItem('settings', { state: { toolDiameter: 3 }, version: 1 } as any);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // Switch account while old PUT is still in flight.
    cancelPendingSettingsSave();
    setSettingsAuth(async () => 'new-token');
    storage.setItem('settings', { state: { toolDiameter: 8 }, version: 1 } as any);

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect((fetchMock.mock.calls[1]![1]!.headers as Record<string, string>).Authorization).toBe('Bearer new-token');

    // Old in-flight PUT rejects later; must not overwrite status or show error toast for the new session.
    rejectOld(new Error('network error'));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(getSettingsSyncStatus().state).toBe('idle');
    expect(toastSpy).not.toHaveBeenCalled();
  });

  it('uses a ref counter so overlapping runWithoutSyncAsync calls cleanly restore isSyncHydrating()', async () => {
    let resolveA!: () => void;
    let resolveB!: () => void;
    let rejectC!: (err: Error) => void;

    expect(isSyncHydrating()).toBe(false);

    const callA = runWithoutSyncAsync(
      () =>
        new Promise<void>(resolve => {
          resolveA = resolve;
        })
    );
    const callB = runWithoutSyncAsync(async () => {
      await new Promise<void>(resolve => {
        resolveB = resolve;
      });
      // Nested synchronous runWithoutSync while async call B is active.
      runWithoutSync(() => {
        expect(isSyncHydrating()).toBe(true);
      });
      expect(isSyncHydrating()).toBe(true);
    });
    const callC = runWithoutSyncAsync(
      () =>
        new Promise<void>((_, reject) => {
          rejectC = reject;
        })
    );

    expect(isSyncHydrating()).toBe(true);

    // A finishes before B (out-of-order relative to entry); hydrating must stay true until B and C finish.
    resolveA();
    await callA;
    expect(isSyncHydrating()).toBe(true);

    // C rejects while B is still active; hydrating must stay true until B finishes.
    rejectC(new Error('boom'));
    await expect(callC).rejects.toThrow('boom');
    expect(isSyncHydrating()).toBe(true);

    // Finishing the last active call cleanly restores isSyncHydrating() to false.
    resolveB();
    await callB;
    expect(isSyncHydrating()).toBe(false);

    // Subsequent writes persist to localStorage and upload to the cloud normally.
    const fetchMock = vi
      .spyOn(window, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ updatedAt: 't' }), { status: 200, headers: { ETag: '"ok"' } }));
    setSettingsAuth(async () => 'token');
    createStorage().setItem('settings', value as any);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem('settings')).not.toBeNull();
  });
});
