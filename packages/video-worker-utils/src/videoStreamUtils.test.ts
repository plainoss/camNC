import { afterEach, describe, expect, it, vi } from 'vitest';
import { PolyfillMediaStreamTrackProcessor } from './media-stream-processor-polyfil';
import { attachMediaStreamTrackReplacer, isMediaStreamTrackProcessorSupported } from './videoStreamUtils';

function createCanvasVideoTrack(width = 64, height = 64) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#00ff00';
  ctx.fillRect(0, 0, width, height);
  const stream = canvas.captureStream(30);
  const track = stream.getVideoTracks()[0]!;
  return {
    stream,
    track,
    draw() {
      ctx.fillStyle = '#ff0000';
      ctx.fillRect(0, 0, width, height);
    },
    stop() {
      stream.getTracks().forEach(t => t.stop());
    },
  };
}

describe('video-worker-utils', () => {
  const originalProcessor = (globalThis as any).MediaStreamTrackProcessor;

  afterEach(() => {
    if (originalProcessor === undefined) {
      delete (globalThis as any).MediaStreamTrackProcessor;
    } else {
      (globalThis as any).MediaStreamTrackProcessor = originalProcessor;
    }
    vi.restoreAllMocks();
  });

  it('isMediaStreamTrackProcessorSupported checks globalThis', () => {
    delete (globalThis as any).MediaStreamTrackProcessor;
    expect(isMediaStreamTrackProcessorSupported()).toBe(false);

    (globalThis as any).MediaStreamTrackProcessor = class {};
    expect(isMediaStreamTrackProcessorSupported()).toBe(true);
  });

  it('clones track before transferring in attachMediaStreamTrackReplacer when MediaStreamTrackProcessor is absent', async () => {
    delete (globalThis as any).MediaStreamTrackProcessor;

    const first = createCanvasVideoTrack();
    const second = createCanvasVideoTrack();
    const cloneSpy = vi.spyOn(second.track, 'clone');

    const replaceStream = vi.fn(async () => {});
    const detach = attachMediaStreamTrackReplacer(first.stream, { replaceStream } as any);

    first.stream.addTrack(second.track);
    first.stream.dispatchEvent(new MediaStreamTrackEvent('addtrack', { track: second.track }));

    await vi.waitFor(() => expect(replaceStream).toHaveBeenCalledTimes(1));

    expect(cloneSpy).toHaveBeenCalledTimes(1);
    const clonedTrack = cloneSpy.mock.results[0]!.value as MediaStreamTrack;
    expect(clonedTrack).not.toBe(second.track);
    expect(replaceStream).toHaveBeenCalledWith(clonedTrack);
    expect(second.track.readyState).toBe('live');

    detach();
    clonedTrack.stop();
    first.stop();
    second.stop();
  });

  it('PolyfillMediaStreamTrackProcessor handles missing/zero/NaN frameRate, sets playsInline, and emits microsecond timestamps', async () => {
    const canvasSource = createCanvasVideoTrack();
    const getSettingsSpy = vi.spyOn(canvasSource.track, 'getSettings').mockReturnValue({
      width: 64,
      height: 64,
      frameRate: Number.NaN,
    });

    const createdVideos: HTMLVideoElement[] = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
      const el = origCreateElement(tagName, options);
      if (tagName.toLowerCase() === 'video') {
        createdVideos.push(el as HTMLVideoElement);
      }
      return el;
    }) as typeof document.createElement);

    const processor = new PolyfillMediaStreamTrackProcessor({ track: canvasSource.track });
    const reader = processor.readable.getReader();

    // Ensure a frame is painted so canvas capture emits metadata/frames promptly.
    const interval = setInterval(() => canvasSource.draw(), 16);
    try {
      const beforeUs = Math.floor(performance.now() * 1000);
      const { value: frame, done } = await reader.read();
      const afterUs = Math.ceil(performance.now() * 1000);

      expect(done).toBe(false);
      expect(frame).toBeInstanceOf(VideoFrame);
      expect(createdVideos[0]?.playsInline).toBe(true);
      expect(getSettingsSpy).toHaveBeenCalled();
      // Timestamp must be in microseconds (~performance.now() * 1000), not milliseconds.
      expect(frame!.timestamp).toBeGreaterThanOrEqual(beforeUs - 1000);
      expect(frame!.timestamp).toBeLessThanOrEqual(afterUs + 100_000);
      frame!.close();

      // Also verify 0 and undefined frameRate fallback cleanly without hanging/NaN.
      getSettingsSpy.mockReturnValue({ width: 64, height: 64, frameRate: 0 });
      const second = await reader.read();
      expect(second.done).toBe(false);
      second.value!.close();

      getSettingsSpy.mockReturnValue({ width: 64, height: 64 });
      const third = await reader.read();
      expect(third.done).toBe(false);
      third.value!.close();
    } finally {
      clearInterval(interval);
      await reader.cancel();
      canvasSource.stop();
    }
  });

  it('imports safely in a Web Worker without document or requestAnimationFrame', async () => {
    const worker = new Worker(new URL('./workerSafety.worker.ts', import.meta.url), { type: 'module' });
    try {
      const msg = await new Promise<{ ok: boolean; hasDocument: boolean; hasRaf: boolean }>((resolve, reject) => {
        worker.onmessage = ev => resolve(ev.data);
        worker.onerror = err => reject(err);
        worker.postMessage('ping');
      });
      expect(msg.ok).toBe(true);
      expect(msg.hasDocument).toBe(false);
    } finally {
      worker.terminate();
    }
  });
});
