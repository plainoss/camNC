import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSerializer } from './asyncSerializer';

type Listener = (ev: any) => void;

class MockMediaStreamTrack {
  readonly kind = 'video';
  readyState: 'live' | 'ended' = 'live';
  onended: ((ev: Event) => void) | null = null;
  stop = vi.fn(() => {
    this.readyState = 'ended';
  });
  private listeners = new Map<string, Set<Listener>>();

  constructor(private readonly settings: { width?: number; height?: number } = { width: 1280, height: 720 }) {}

  getSettings() {
    return this.settings;
  }

  addEventListener(type: string, fn: Listener) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev: Event) {
    for (const fn of this.listeners.get(ev.type) ?? []) {
      fn(ev);
    }
    if (ev.type === 'ended' && typeof this.onended === 'function') {
      this.onended(ev);
    }
    return true;
  }
}

class MockMediaStream {
  private tracks: MockMediaStreamTrack[];
  constructor(tracks: MockMediaStreamTrack[] = []) {
    this.tracks = [...tracks];
  }
  getTracks() {
    return [...this.tracks];
  }
  getVideoTracks() {
    return this.tracks.filter(t => t.kind === 'video');
  }
  addTrack(track: MockMediaStreamTrack) {
    if (!this.tracks.includes(track)) this.tracks.push(track);
  }
  removeTrack(track: MockMediaStreamTrack) {
    this.tracks = this.tracks.filter(t => t !== track);
  }
  dispatchEvent() {
    return true;
  }
}

interface MockRolePeeringInstance {
  accessToken: string;
  selfRole: string;
  toRole: string;
  join: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  emit: (event: string, payload: any) => void;
}

const peeringInstances: MockRolePeeringInstance[] = [];
let remoteGetStreamImpl: () => Promise<{ width: number; height: number }> = async () => ({ width: 720, height: 1280 });

vi.mock('@wbcnc/webrtc-channel/role-peering', () => {
  class RolePeering {
    private handlers = new Map<string, Set<Listener>>();
    join = vi.fn(async () => {});
    destroy = vi.fn(async () => {});

    constructor(
      public readonly accessToken: string,
      public readonly selfRole: string,
      public readonly toRole: string
    ) {
      peeringInstances.push(this as unknown as MockRolePeeringInstance);
    }

    on(event: string, handler: Listener) {
      const set = this.handlers.get(event) ?? new Set();
      set.add(handler);
      this.handlers.set(event, set);
    }

    emit(event: string, payload: any) {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(payload);
      }
    }
  }
  return { RolePeering };
});

vi.mock('@wbcnc/webrtc-channel/data-chunker', () => ({
  default: vi.fn(() => ({})),
}));

vi.mock('comlink', () => ({
  expose: vi.fn(),
  wrap: vi.fn(() => ({
    getStream: () => remoteGetStreamImpl(),
  })),
}));

const originalMediaStream = globalThis.MediaStream;

describe('signal-client', () => {
  beforeEach(() => {
    peeringInstances.length = 0;
    remoteGetStreamImpl = async () => ({ width: 720, height: 1280 });
    (globalThis as any).MediaStream = MockMediaStream;
  });

  afterEach(() => {
    (globalThis as any).MediaStream = originalMediaStream;
    vi.clearAllMocks();
  });

  it('clears streamPromise when streamFactory rejects so retries succeed', async () => {
    const { createServer } = await import('./signal-client');
    const freshTrack = new MockMediaStreamTrack();
    const freshStream = new MockMediaStream([freshTrack]);
    const streamFactory = vi
      .fn<() => Promise<MediaStream>>()
      .mockRejectedValueOnce(new Error('NotAllowedError'))
      .mockResolvedValueOnce(freshStream as unknown as MediaStream);

    const server = createServer({ accessToken: 'token-1', streamFactory });

    await expect(server.getStream()).rejects.toThrow('NotAllowedError');
    await expect(server.getStream()).resolves.toBe(freshStream);
    expect(streamFactory).toHaveBeenCalledTimes(2);

    await server.disconnect();
  });

  it('clears cached server stream when track.onended fires after OS reclaim', async () => {
    const { createServer, ServerState } = await import('./signal-client');
    const onStateChange = vi.fn();
    const track1 = new MockMediaStreamTrack();
    const stream1 = new MockMediaStream([track1]);
    const track2 = new MockMediaStreamTrack();
    const stream2 = new MockMediaStream([track2]);
    const streamFactory = vi
      .fn<() => Promise<MediaStream>>()
      .mockResolvedValueOnce(stream1 as unknown as MediaStream)
      .mockResolvedValueOnce(stream2 as unknown as MediaStream);

    const server = createServer({ accessToken: 'token-2', streamFactory, onStateChange });

    expect(await server.getStream()).toBe(stream1);
    expect(await server.getStream()).toBe(stream1);
    expect(streamFactory).toHaveBeenCalledTimes(1);

    // Simulate OS/browser reclaiming the camera track via track.onended
    track1.readyState = 'ended';
    track1.onended?.(new Event('ended'));

    expect(await server.getStream()).toBe(stream2);
    expect(streamFactory).toHaveBeenCalledTimes(2);

    await server.disconnect();
    expect(onStateChange).toHaveBeenLastCalledWith(ServerState.DISCONNECTED);
  });

  it('does not deadlock serializer when client disconnects before a remote peer connects', async () => {
    const { createClient, ClientState } = await import('./signal-client');
    const serialize = createSerializer();

    const state1: string[] = [];
    const cl1 = createClient({
      accessToken: 'token-deadlock-1',
      onStateChange: s => state1.push(s),
    });

    const connect1 = serialize(() => cl1.connect());
    // Wait until cl1.connect() has entered peering.join() and is waiting for a peer
    await Promise.resolve();
    await Promise.resolve();

    // Unmount/disconnect before any peer connects
    const disconnecting = cl1.disconnect();
    const disconnectTask = serialize(() => disconnecting);

    // Next client mount queues behind disconnect
    const state2: string[] = [];
    const cl2 = createClient({
      accessToken: 'token-deadlock-2',
      onStateChange: s => state2.push(s),
    });
    const connect2 = serialize(() => cl2.connect());

    await expect(connect1).rejects.toThrow('Client disconnected');
    await disconnectTask;

    // Now simulate a server peer connecting to cl2
    const peer2Peering = peeringInstances[1]!;
    const pcListeners = new Map<string, Listener[]>();
    const track = new MockMediaStreamTrack({ width: 720, height: 1280 });
    const peerMock = {
      on: vi.fn(),
      dataChannel: {},
      pc: {
        addEventListener: (ev: string, fn: Listener) => {
          const list = pcListeners.get(ev) ?? [];
          list.push(fn);
          pcListeners.set(ev, list);
        },
      },
    };
    peer2Peering.emit('peerConnected', { peerId: 'srv-1', peer: peerMock });
    for (const fn of pcListeners.get('track') ?? []) {
      fn({ streams: [new MockMediaStream([track])], track });
    }

    const res = await connect2;
    expect(res.stream.getTracks()).toHaveLength(1);
    expect(res.maxResolution).toEqual({ width: 720, height: 1280 });
    expect(state1).toContain(ClientState.DISCONNECTED);

    await cl2.disconnect();
  });

  it('removes remote tracks from client outputStream when track.onended fires', async () => {
    const { createClient } = await import('./signal-client');
    const cl = createClient({ accessToken: 'token-client-ended' });
    const connectPromise = cl.connect();
    await new Promise(r => setTimeout(r, 0));

    const peering = peeringInstances[0]!;
    const pcListeners = new Map<string, Listener[]>();
    const track = new MockMediaStreamTrack();
    peering.emit('peerConnected', {
      peerId: 'srv-2',
      peer: {
        on: vi.fn(),
        dataChannel: {},
        pc: {
          addEventListener: (ev: string, fn: Listener) => {
            const list = pcListeners.get(ev) ?? [];
            list.push(fn);
            pcListeners.set(ev, list);
          },
        },
      },
    });
    for (const fn of pcListeners.get('track') ?? []) {
      fn({ streams: [new MockMediaStream([track])], track });
    }

    const { stream } = await connectPromise;
    expect(stream.getTracks()).toHaveLength(1);

    track.readyState = 'ended';
    track.onended?.(new Event('ended'));
    expect(stream.getTracks()).toHaveLength(0);

    await cl.disconnect();
  });

  it('exports signal camera hooks and client/server constructors', async () => {
    const signalClient = await import('./signal-client');
    expect(typeof signalClient.useSignalCameraServer).toBe('function');
    expect(typeof signalClient.useSignalCameraClient).toBe('function');
    expect(typeof signalClient.createServer).toBe('function');
    expect(typeof signalClient.createClient).toBe('function');
    expect('useTrysteroServer' in signalClient).toBe(false);
    expect('useTrysteroClient' in signalClient).toBe(false);
  });
});
