import createChunkedPort from '@wbcnc/webrtc-channel/data-chunker';
import Peer from '@wbcnc/webrtc-channel/peer';
import { RolePeering } from '@wbcnc/webrtc-channel/role-peering';
import * as Comlink from 'comlink';
import log from 'loglevel';
import { useEffect, useRef, useState } from 'react';
import { createSerializer } from './asyncSerializer';

export { setSignalWebSocket } from '@wbcnc/webrtc-channel/ws-signaller';

export enum ServerState {
  IDLE = 'idle',
  STREAMING = 'streaming',
  DISCONNECTED = 'disconnected',
}

export enum ClientState {
  CONNECTING = 'connecting',
  CONNECTED = 'connected',
  STREAMING = 'streaming',
  DISCONNECTED = 'disconnected',
}

export interface ServerOptions {
  accessToken: string;
  streamFactory: () => Promise<MediaStream>;
  onStateChange?: (state: ServerState) => void;
}

export interface ClientOptions {
  accessToken: string;
  onStateChange?: (state: ClientState) => void;
}

export interface IResolution {
  width: number;
  height: number;
}

async function getMaxResolution(stream: MediaStream) {
  const track = stream.getVideoTracks()[0];
  if (!track) throw new Error('No video track found');
  let width = track.getSettings().width;
  let height = track.getSettings().height;
  if (!width || !height) throw new Error('No width or height found');
  if (width > height) [width, height] = [height, width];
  return { width, height };
}

function attachTrackEndedListener(track: MediaStreamTrack, onEnded: () => void): () => void {
  let fired = false;
  const handleEnded = () => {
    if (fired) return;
    fired = true;
    onEnded();
  };

  if (typeof track.addEventListener === 'function') {
    track.addEventListener('ended', handleEnded);
  }
  const previousOnEnded = track.onended;
  track.onended = function (this: MediaStreamTrack, ev: Event) {
    if (typeof previousOnEnded === 'function') {
      previousOnEnded.call(this, ev);
    }
    handleEnded();
  };

  return () => {
    fired = true;
    if (typeof track.removeEventListener === 'function') {
      track.removeEventListener('ended', handleEnded);
    }
    if (track.onended) {
      track.onended = previousOnEnded ?? null;
    }
  };
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error('Aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      val => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function dispatchTrackEvent(stream: MediaStream, type: 'addtrack' | 'removetrack', track: MediaStreamTrack) {
  if (typeof MediaStreamTrackEvent !== 'undefined' && typeof stream.dispatchEvent === 'function') {
    stream.dispatchEvent(new MediaStreamTrackEvent(type, { track }));
  }
}

export const createServer = (options: ServerOptions) => {
  const peering = new RolePeering(options.accessToken, 'server', 'client');
  let streamCache: MediaStream | null = null;
  let streamPromise: Promise<MediaStream> | null = null;
  let streamRequestId = 0;
  let destroyed = false;
  let disconnectingPromise: Promise<void> | null = null;
  let clearTrackHandlers: Array<() => void> = [];
  const peers = new Map<string, Peer>();

  function detachTrackHandlers() {
    for (const cleanup of clearTrackHandlers) cleanup();
    clearTrackHandlers = [];
  }

  function cleanupStream() {
    detachTrackHandlers();
    if (streamCache) {
      streamCache.getTracks().forEach(t => t.stop());
      streamCache = null;
    }
  }

  function cleanupIfEmpty() {
    if (peers.size === 0) {
      cleanupStream();
      if (!destroyed) {
        options.onStateChange?.(ServerState.IDLE);
      }
    }
  }

  function watchStreamTracks(stream: MediaStream) {
    detachTrackHandlers();
    for (const track of stream.getTracks()) {
      const cleanup = attachTrackEndedListener(track, () => {
        if (streamCache !== stream) return;
        const hasLiveTrack = stream.getTracks().some(t => t.readyState !== 'ended');
        if (!hasLiveTrack || track.kind === 'video') {
          log.debug('Server media track ended, clearing cached stream');
          streamPromise = null;
          cleanupStream();
          if (!destroyed && peers.size > 0) {
            options.onStateChange?.(ServerState.IDLE);
          }
        }
      });
      clearTrackHandlers.push(cleanup);
    }
  }

  async function getStream(): Promise<MediaStream> {
    if (destroyed) {
      throw new Error('Server disconnected');
    }
    if (streamCache) {
      const liveVideoTracks = streamCache.getVideoTracks().filter(t => t.readyState !== 'ended');
      if (liveVideoTracks.length > 0) {
        return streamCache;
      }
      // Track was reclaimed/ended by OS/browser before we noticed; discard dead stream.
      cleanupStream();
    }
    if (streamPromise) return streamPromise;

    const requestId = ++streamRequestId;
    const pending = (async () => {
      try {
        const stream = await options.streamFactory();
        if (destroyed) {
          stream.getTracks().forEach(t => t.stop());
          throw new Error('Server disconnected while acquiring stream');
        }
        const liveVideoTracks = stream.getVideoTracks().filter(t => t.readyState !== 'ended');
        if (liveVideoTracks.length === 0) {
          stream.getTracks().forEach(t => t.stop());
          throw new Error('No live video track found');
        }
        streamCache = stream;
        watchStreamTracks(stream);
        return stream;
      } finally {
        if (streamRequestId === requestId) {
          streamPromise = null;
        }
      }
    })();

    streamPromise = pending;
    return pending;
  }

  function exposeToPeer(peer: Peer) {
    const port = createChunkedPort(peer.dataChannel);
    const api = {
      getStream: async (): Promise<IResolution> => {
        const stream = await getStream();
        stream.getTracks().forEach(track => peer.pc.addTrack(track, stream));
        if (!destroyed) {
          options.onStateChange?.(ServerState.STREAMING);
        }
        return getMaxResolution(stream);
      },
    };
    Comlink.expose(api, port);
  }

  peering.on('peerConnected', ({ peerId, peer }: { peerId: string; peer: Peer }) => {
    if (destroyed) return;
    log.debug('peerConnected', peerId);
    peers.set(peerId, peer);
    peer.on('close', () => {
      peers.delete(peerId);
      cleanupIfEmpty();
    });
    exposeToPeer(peer);
  });

  return {
    getStream,
    connect: async () => {
      if (destroyed) throw new Error('Server disconnected');
      await peering.join();
      if (!destroyed) {
        options.onStateChange?.(ServerState.IDLE);
      }
    },
    disconnect: async () => {
      if (disconnectingPromise) return disconnectingPromise;
      destroyed = true;
      streamPromise = null;
      cleanupStream();
      disconnectingPromise = (async () => {
        await peering.destroy();
        options.onStateChange?.(ServerState.DISCONNECTED);
      })();
      return disconnectingPromise;
    },
  };
};

export interface IConnectResult {
  stream: MediaStream;
  maxResolution: IResolution;
}

export const createClient = (options: ClientOptions) => {
  const peering = new RolePeering(options.accessToken, 'client', 'server', {
    maxPeers: 1,
  });
  const abortController = new AbortController();
  let disconnected = false;
  let disconnectingPromise: Promise<void> | null = null;
  let activeOutputStream: MediaStream | null = null;
  let clearTrackHandlers: Array<() => void> = [];

  function detachTrackHandlers() {
    for (const cleanup of clearTrackHandlers) cleanup();
    clearTrackHandlers = [];
  }

  return {
    connect: async (): Promise<IConnectResult> => {
      if (disconnected || abortController.signal.aborted) {
        throw abortController.signal.reason ?? new Error('Client disconnected');
      }

      options.onStateChange?.(ClientState.CONNECTING);
      await raceWithAbort(peering.join(), abortController.signal);
      if (disconnected || abortController.signal.aborted) {
        throw abortController.signal.reason ?? new Error('Client disconnected');
      }

      const outputStream = new MediaStream();
      activeOutputStream = outputStream;

      let resolveStream!: (s: MediaStream) => void;
      let rejectStream!: (err: unknown) => void;
      const streamPromise = new Promise<MediaStream>((res, rej) => {
        resolveStream = res;
        rejectStream = rej;
      });

      let resolveRes!: (r: IResolution) => void;
      let rejectRes!: (err: unknown) => void;
      const resPromise = new Promise<IResolution>((res, rej) => {
        resolveRes = res;
        rejectRes = rej;
      });

      const onAbort = () => {
        const reason = abortController.signal.reason ?? new Error('Client disconnected');
        rejectStream(reason);
        rejectRes(reason);
      };
      abortController.signal.addEventListener('abort', onAbort, { once: true });

      peering.on('peerConnected', async ({ peer }: { peerId: string; peer: Peer }) => {
        if (disconnected || abortController.signal.aborted) return;

        peer.on('close', () => {
          if (!disconnected) {
            options.onStateChange?.(ClientState.CONNECTING);
          }
        });
        const port = createChunkedPort(peer.dataChannel);
        const remote = Comlink.wrap<{ getStream: () => Promise<IResolution> }>(port);
        peer.pc.addEventListener('track', (ev: RTCTrackEvent) => {
          if (disconnected || abortController.signal.aborted) return;
          detachTrackHandlers();
          outputStream.getTracks().forEach(t => {
            outputStream.removeTrack(t);
            dispatchTrackEvent(outputStream, 'removetrack', t);
          });
          const stream = ev.streams[0];
          const incomingTracks = stream ? stream.getTracks() : [ev.track];
          const liveTracks = incomingTracks.filter((track): track is MediaStreamTrack => Boolean(track) && track.readyState !== 'ended');
          if (liveTracks.length === 0) return;

          liveTracks.forEach((track: MediaStreamTrack) => {
            outputStream.addTrack(track);
            dispatchTrackEvent(outputStream, 'addtrack', track);
            const cleanup = attachTrackEndedListener(track, () => {
              outputStream.removeTrack(track);
              dispatchTrackEvent(outputStream, 'removetrack', track);
              if (!disconnected && outputStream.getTracks().length === 0) {
                options.onStateChange?.(ClientState.CONNECTED);
              }
            });
            clearTrackHandlers.push(cleanup);
          });
          resolveStream(outputStream);
        });
        if (!disconnected) {
          options.onStateChange?.(ClientState.CONNECTED);
        }
        try {
          const resolution = await remote.getStream();
          if (!disconnected && !abortController.signal.aborted) {
            resolveRes(resolution);
          }
        } catch (err) {
          rejectStream(err);
          rejectRes(err);
        }
      });

      try {
        const [stream, maxResolution] = await Promise.all([streamPromise, resPromise]);
        return { stream, maxResolution };
      } finally {
        abortController.signal.removeEventListener('abort', onAbort);
      }
    },
    disconnect: async () => {
      if (disconnectingPromise) return disconnectingPromise;
      disconnected = true;
      abortController.abort(new Error('Client disconnected'));
      detachTrackHandlers();
      if (activeOutputStream) {
        activeOutputStream.getTracks().forEach(t => {
          activeOutputStream?.removeTrack(t);
        });
        activeOutputStream = null;
      }
      disconnectingPromise = (async () => {
        await peering.destroy();
        options.onStateChange?.(ClientState.DISCONNECTED);
      })();
      return disconnectingPromise;
    },
  };
};

// Global serializer guarantees that connect / disconnect operations run sequentially
const serialize = createSerializer();

export function useSignalCameraServer(options: ServerOptions) {
  const [serverState, setServerState] = useState<ServerState>(ServerState.IDLE);
  const serverRef = useRef<ReturnType<typeof createServer> | null>(null);

  useEffect(() => {
    let disposed = false;
    const srv = createServer({
      ...options,
      onStateChange: state => {
        if (!disposed && serverRef.current === srv) {
          setServerState(state);
        }
        options.onStateChange?.(state);
      },
    });
    serverRef.current = srv;
    serialize(async () => {
      if (disposed) return;
      try {
        await srv.connect();
      } catch (error) {
        if (!disposed) {
          console.error('Failed to start signal camera server:', error);
        }
      }
    });

    return () => {
      disposed = true;
      const disconnecting = srv.disconnect();
      serialize(() => disconnecting);
      if (serverRef.current === srv) serverRef.current = null;
    };
    // Reconnect only for a new access token: callers pass a fresh options object on every render, and
    // depending on it would tear the connection down and rebuild it each time.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [options.accessToken]);

  return {
    serverState,
    disconnect: () => serverRef.current?.disconnect(),
  };
}

export function useSignalCameraClient(options: ClientOptions) {
  const [clientState, setClientState] = useState<ClientState>(ClientState.DISCONNECTED);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const clientRef = useRef<ReturnType<typeof createClient> | null>(null);

  useEffect(() => {
    let disposed = false;
    const cl = createClient({
      ...options,
      onStateChange: state => {
        if (!disposed && clientRef.current === cl) {
          setClientState(state);
        }
        options.onStateChange?.(state);
      },
    });
    clientRef.current = cl;

    serialize(async () => {
      if (disposed) return;
      try {
        const { stream } = await cl.connect();
        if (!disposed && clientRef.current === cl) {
          setStream(stream);
        }
      } catch (error) {
        if (!disposed) {
          console.error('Failed to connect:', error);
        }
      }
    });

    return () => {
      disposed = true;
      // Abort pending connect() immediately so serialize never deadlocks when unmounting before a peer connects.
      const disconnecting = cl.disconnect();
      serialize(() => disconnecting);
      if (clientRef.current === cl) clientRef.current = null;
      setStream(null);
    };
    // Reconnect only for a new access token: callers pass a fresh options object on every render, and
    // depending on it would tear the connection down and rebuild it each time.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [options.accessToken]);

  return {
    clientState,
    stream,
    disconnect: () => clientRef.current?.disconnect(),
  };
}
