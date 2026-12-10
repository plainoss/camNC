import { useCuttingData } from '@/cam/cuttingData';
import { kDefaultHardware, useHoldHardware } from '@/cam/holdHardware';
import { useToolLibrary } from '@/cam/toolLibrary';
import { cancelPendingSettingsSave, getServerSettingsState, resetSyncedUserStores } from '@/store/store-storage';
import { useStore } from '@/store/store';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import superjson from 'superjson';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsSyncGate } from './SettingsSyncGate';
import { clearSettingsSyncState, setSettingsAuth } from './settings-api';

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
});
