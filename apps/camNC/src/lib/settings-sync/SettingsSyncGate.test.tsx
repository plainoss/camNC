import { useCuttingData } from '@/cam/cuttingData';
import { kDefaultHardware, useHoldHardware } from '@/cam/holdHardware';
import { useToolLibrary } from '@/cam/toolLibrary';
import { cancelPendingSettingsSave, getServerSettingsState, getSettingsSyncStatus, resetSyncedUserStores } from '@/store/store-storage';
import { useStore } from '@/store/store';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import superjson from 'superjson';
import { Box2 } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reloadSyncedSettings } from './reloadSyncedSettings';
import { SettingsSyncGate } from './SettingsSyncGate';
import { clearSettingsSyncState, getSettingsEtag, setSettingsAuth } from './settings-api';

const authState = vi.hoisted(() => ({
  isLoaded: true,
  isSignedIn: false,
  userId: null as string | null,
  getToken: vi.fn(async () => 'token'),
}));

vi.mock('@clerk/clerk-react', () => ({
  useAuth: () => authState,
}));

function setClerkUser(userId: string | null) {
  authState.isLoaded = true;
  authState.isSignedIn = !!userId;
  authState.userId = userId;
}

beforeEach(() => {
  setClerkUser(null);
  resetSyncedUserStores();
  clearSettingsSyncState();
  setSettingsAuth(null);
});

afterEach(() => {
  cleanup();
  cancelPendingSettingsSave();
  resetSyncedUserStores();
  clearSettingsSyncState();
  setSettingsAuth(null);
  vi.restoreAllMocks();
});

describe('SettingsSyncGate', () => {
  it('calls onReady in useEffect after initial sync, never synchronously during render', async () => {
    const events: string[] = [];
    const onReady = vi.fn(() => events.push('onReady'));
    function Child() {
      events.push('render');
      return <div>app</div>;
    }
    render(
      <SettingsSyncGate onReady={onReady}>
        <Child />
      </SettingsSyncGate>
    );
    await waitFor(() => expect(screen.getByText('app')).toBeTruthy());
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(events[0]).toBe('render');
    expect(events[1]).toBe('onReady');
  });

  it('hydrates CAM stores from server without echo-uploading, syncs edits, and clears state on sign-out and user switch', async () => {
    const userASettings = superjson.serialize({
      state: {
        toolDiameter: 6,
        machine: { host: 'user-a.local' },
        toolLibrary: {
          bits: [{ id: 'a-bit', source: 'custom', number: 1, diameter: 6, name: 'User A bit' }],
          imports: [],
        },
        cuttingData: { '1|6|User A bit@oak': { feed: 2400 } },
        holdHardware: { ...kDefaultHardware, clamp: { ...kDefaultHardware.clamp, d: 11 } },
      },
      version: 4,
    });

    const fetchMock = vi.spyOn(window, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.method || init.method === 'GET') {
        if (authState.userId === 'user_a') {
          return new Response(JSON.stringify({ settings: userASettings, updatedAt: '2026-01-01T00:00:00Z' }), {
            status: 200,
            headers: { ETag: '"a1"' },
          });
        }
        return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
      }
      return new Response(JSON.stringify({ updatedAt: '2026-01-01T00:01:00Z' }), { status: 200, headers: { ETag: '"a2"' } });
    });

    setClerkUser('user_a');
    const view = render(
      <SettingsSyncGate>
        <div>ready</div>
      </SettingsSyncGate>
    );

    await waitFor(() => expect(useStore.getState().machine?.host).toBe('user-a.local'));
    expect(useToolLibrary.getState().bits.map(b => b.name)).toEqual(['User A bit']);
    expect(useCuttingData.getState().saved).toEqual({ '1|6|User A bit@oak': { feed: 2400 } });
    expect(useHoldHardware.getState().hardware.clamp.d).toBe(11);
    // Hydrating from server must not echo PUT back to the API.
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);

    // Editing a CAM store while signed in triggers the cloud settings sync.
    act(() => {
      useHoldHardware.getState().setHardware({ ...kDefaultHardware, clamp: { ...kDefaultHardware.clamp, d: 15 } });
    });
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1));

    // Signing out resets synced stores and localStorage so user A's settings never leak.
    setClerkUser(null);
    view.rerender(
      <SettingsSyncGate>
        <div>ready</div>
      </SettingsSyncGate>
    );
    await waitFor(() => expect(useStore.getState().machine).toBeNull());
    expect(useToolLibrary.getState().bits).toEqual([]);
    expect(useCuttingData.getState().saved).toEqual({});
    expect(useHoldHardware.getState().hardware).toEqual(kDefaultHardware);
    expect(localStorage.getItem('settings')).toBeNull();

    // Signing back in as user A then switching directly to user B (who has no server settings)
    // must NOT upload user A's settings to user B.
    setClerkUser('user_a');
    view.rerender(
      <SettingsSyncGate>
        <div>ready</div>
      </SettingsSyncGate>
    );
    await waitFor(() => expect(useStore.getState().machine?.host).toBe('user-a.local'));

    const putsBeforeSwitch = fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT').length;
    setClerkUser('user_b');
    view.rerender(
      <SettingsSyncGate>
        <div>ready</div>
      </SettingsSyncGate>
    );
    await waitFor(() => expect(useStore.getState().machine).toBeNull());
    expect(useToolLibrary.getState().bits).toEqual([]);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(putsBeforeSwitch);
  });

  it('migrates legacy v3 server settings on login without echoing an unsolicited PUT', async () => {
    const legacyV3 = superjson.serialize({
      state: {
        machine: { host: 'legacy-v3.local' },
        machinePrefs: { ...useStore.getState().machinePrefs, probePlateThickness: 0 },
      },
      version: 3,
    });
    const fetchMock = vi.spyOn(window, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ settings: legacyV3, updatedAt: '2026-01-01T00:00:00Z' }), {
        status: 200,
        headers: { ETag: '"v3"' },
      })
    );

    setClerkUser('user_v3');
    render(
      <SettingsSyncGate>
        <div>ready</div>
      </SettingsSyncGate>
    );

    await waitFor(() => expect(useStore.getState().machine?.host).toBe('legacy-v3.local'));
    expect(useStore.getState().machinePrefs.probePlateThickness).toBeNull();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it('aborts stale in-flight GET /api/settings on sign-out so late responses never leak into stores', async () => {
    let resolveFetch!: (resp: Response) => void;
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(window, 'fetch').mockImplementation((_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return new Promise<Response>(resolve => {
        resolveFetch = resolve;
      });
    });

    setClerkUser('user_a');
    const view = render(
      <SettingsSyncGate>
        <div>ready</div>
      </SettingsSyncGate>
    );

    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal!.aborted).toBe(false);

    // Sign out before GET /api/settings resolves.
    setClerkUser(null);
    view.rerender(
      <SettingsSyncGate>
        <div>ready</div>
      </SettingsSyncGate>
    );
    await waitFor(() => expect(capturedSignal!.aborted).toBe(true));

    // Resolve the stale response after sign-out.
    const leakedPayload = superjson.serialize({
      state: {
        machine: { host: 'leaked.local' },
        toolLibrary: { bits: [{ id: 'leak', source: 'custom', number: 1, diameter: 6, name: 'Leaked bit' }], imports: [] },
      },
      version: 4,
    });
    resolveFetch(
      new Response(JSON.stringify({ settings: leakedPayload, updatedAt: '2026-01-01T00:00:00Z' }), {
        status: 200,
        headers: { ETag: '"leak"' },
      })
    );
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(useStore.getState().machine).toBeNull();
    expect(useToolLibrary.getState().bits).toEqual([]);
    expect(getServerSettingsState()).toBeNull();
  });

  it('reloads MCP-written superjson settings (including Box2 machineBounds) live without echoing PUT, refreshes ETag, and ignores stale sign-out responses', async () => {
    // Exact superjson envelope shape produced by apps/mcp/src/appSettings.ts.
    const mcpWrittenPayload = {
      json: {
        state: {
          toolDiameter: 3,
          machine: { host: 'chat-cnc.local', variant: 'v4' },
          machineBounds: { min: [0, 0], max: [600, 400] },
          machinePrefs: {
            jogStepXY: 10,
            jogStepZ: 1,
            jogFeedXY: 4000,
            jogFeedZ: 600,
            keyboardJog: false,
            probePlateThickness: 1.5,
            probeMaxTravel: 50,
            probeFeed: 100,
            spindleSwitch: 'controller',
          },
          toolLibrary: {
            bits: [{ id: 'chat-3mm', source: 'custom', number: 1, diameter: 3, name: '3 mm upcut', flutes: 2, fluteLength: 18 }],
            imports: [],
          },
          cuttingData: { '5|3|3 mm flat@oak': { feed: 1500, stepdown: 1.2 } },
          holdHardware: { clamp: { d: 14, w: 12, height: 18 }, screw: { d: 8, height: 3 } },
        },
        version: 4,
      },
      meta: {
        values: {
          'state.machineBounds': [['custom', 'Box2']],
        },
      },
    };

    const fetchMock = vi.spyOn(window, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.method || init.method === 'GET') {
        return new Response(JSON.stringify({ settings: mcpWrittenPayload, updatedAt: '2026-12-10T10:00:00Z' }), {
          status: 200,
          headers: { ETag: '"etag-chat-1"' },
        });
      }
      return new Response(JSON.stringify({ updatedAt: '2026-12-10T10:01:00Z' }), {
        status: 200,
        headers: { ETag: '"etag-chat-2"' },
      });
    });

    setSettingsAuth(async () => 'token');
    const reloaded = await reloadSyncedSettings();
    expect(reloaded).toBe(true);
    expect(getSettingsEtag()).toBe('"etag-chat-1"');
    expect(getSettingsSyncStatus().state).toBe('idle');

    // Box2 custom type deserializes to a real Three.js Box2 instance.
    const bounds = useStore.getState().machineBounds;
    expect(bounds).toBeInstanceOf(Box2);
    expect(bounds!.min.toArray()).toEqual([0, 0]);
    expect(bounds!.max.toArray()).toEqual([600, 400]);
    expect(useStore.getState().machine).toEqual({ host: 'chat-cnc.local', variant: 'v4' });
    expect(useStore.getState().machinePrefs).toMatchObject({ probePlateThickness: 1.5, spindleSwitch: 'controller', jogFeedXY: 4000 });
    expect(useToolLibrary.getState().bits.map(b => b.name)).toEqual(['3 mm upcut']);
    expect(useCuttingData.getState().saved).toEqual({ '5|3|3 mm flat@oak': { feed: 1500, stepdown: 1.2 } });
    expect(useHoldHardware.getState().hardware.clamp.d).toBe(14);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);

    // Subsequent local edit uses the refreshed ETag so it does not hit 412 Conflict.
    act(() => {
      useStore.getState().setToolDiameter(6);
    });
    await waitFor(() => expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(1));
    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')!;
    expect((putCall[1]!.headers as Record<string, string>)['If-Match']).toBe('"etag-chat-1"');

    // If user signs out while a reload fetch is in flight, its late response is ignored.
    let resolveLate: ((resp: Response) => void) | undefined;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>(resolve => {
          resolveLate = resolve;
        })
    );
    const pendingReload = reloadSyncedSettings();
    await waitFor(() => expect(resolveLate).toBeDefined());
    resetSyncedUserStores();
    resolveLate!(
      new Response(JSON.stringify({ settings: mcpWrittenPayload, updatedAt: '2026-12-10T10:02:00Z' }), {
        status: 200,
        headers: { ETag: '"etag-late"' },
      })
    );
    expect(await pendingReload).toBe(false);
    expect(getSettingsEtag()).toBeNull();
    expect(useStore.getState().machine).toBeNull();
    expect(useToolLibrary.getState().bits).toEqual([]);
  });

  it('does not discard pending local edits or poison currentEtag when a local edit races with reloadSyncedSettings', async () => {
    const chatPayload = {
      json: {
        state: {
          toolDiameter: 3,
          toolLibrary: {
            bits: [{ id: 'chat-bit', source: 'custom', number: 1, diameter: 3, name: '3 mm from chat' }],
            imports: [],
          },
        },
        version: 4,
      },
    };

    const putHeaders: Array<Record<string, string>> = [];
    let resolveChatGet: ((resp: Response) => void) | undefined;
    let getCount = 0;

    vi.spyOn(window, 'fetch').mockImplementation(async (_url, init) => {
      if (!init?.method || init.method === 'GET') {
        getCount++;
        if (getCount === 1) {
          return new Response(
            JSON.stringify({
              settings: { json: { state: { toolDiameter: 3 }, version: 4 } },
              updatedAt: '2026-12-10T10:00:00Z',
            }),
            { status: 200, headers: { ETag: '"etag-base"' } }
          );
        }
        return new Promise<Response>(resolve => {
          resolveChatGet = resolve;
        });
      }
      putHeaders.push({ ...((init.headers as Record<string, string>) ?? {}) });
      return new Response(JSON.stringify({ error: 'precondition failed' }), { status: 412 });
    });

    setSettingsAuth(async () => 'token');
    expect(await reloadSyncedSettings()).toBe(true);
    expect(getSettingsEtag()).toBe('"etag-base"');

    // Start reloadSyncedSettings while a local edit happens mid-flight.
    const racingReload = reloadSyncedSettings();
    await waitFor(() => expect(resolveChatGet).toBeDefined());

    act(() => {
      useStore.getState().setToolDiameter(8);
    });
    // Wait for the immediate local PUT (sent with If-Match: "etag-base").
    await waitFor(() => expect(putHeaders).toHaveLength(1));
    expect(putHeaders[0]!['If-Match']).toBe('"etag-base"');

    // Now the in-flight GET returns Chat's newer settings + ETag.
    resolveChatGet!(
      new Response(JSON.stringify({ settings: chatPayload, updatedAt: '2026-12-10T10:01:00Z' }), {
        status: 200,
        headers: { ETag: '"etag-chat"' },
      })
    );
    expect(await racingReload).toBe(false);
    // Local edit is kept and currentEtag was NOT poisoned with "etag-chat".
    expect(useStore.getState().toolDiameter).toBe(8);
    expect(useToolLibrary.getState().bits).toEqual([]);
    expect(getSettingsEtag()).toBe('"etag-base"');

    // A second throttled local edit started BEFORE reloadSyncedSettings must also not be discarded.
    act(() => {
      useStore.getState().setToolDiameter(9);
    });
    expect(await reloadSyncedSettings()).toBe(false);
    expect(useStore.getState().toolDiameter).toBe(9);
    expect(getSettingsEtag()).toBe('"etag-base"');
  });
});
