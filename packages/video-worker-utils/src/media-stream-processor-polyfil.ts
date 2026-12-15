// Mozilla polyfill for MediaStreamTrackProcessor
// Based on https://jan-ivar.github.io/polyfills/mediastreamtrackprocessor.js
import { isFirefox } from 'react-device-detect';

interface PolyfillUnderlyingSource extends UnderlyingDefaultSource<VideoFrame> {
  video?: HTMLVideoElement;
  canvas?: OffscreenCanvas;
  ctx?: OffscreenCanvasRenderingContext2D | null;
  t1: number;
}

export class PolyfillMediaStreamTrackProcessor {
  static polyfill = true;
  readable: ReadableStream<VideoFrame>;

  constructor({ track }: { track: MediaStreamTrack }) {
    if (track.kind !== 'video') {
      throw new Error('Unsupported track kind: ' + track.kind);
    }

    const source: PolyfillUnderlyingSource = {
      t1: 0,
      async start() {
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.srcObject = new MediaStream([track]);
        this.video = video;

        const metadataReady =
          video.readyState >= 1
            ? Promise.resolve()
            : new Promise<void>(resolve => {
                video.addEventListener('loadedmetadata', () => resolve(), { once: true });
              });

        await Promise.all([video.play(), metadataReady]);
        this.canvas = new OffscreenCanvas(video.videoWidth || 1, video.videoHeight || 1);
        this.ctx = this.canvas.getContext('2d', { desynchronized: true });
        this.t1 = performance.now();
      },
      async pull(controller) {
        if (track.readyState === 'ended') {
          controller.close();
          return;
        }
        const rawFrameRate = track.getSettings().frameRate;
        const fps = rawFrameRate && Number.isFinite(rawFrameRate) && rawFrameRate > 0 ? rawFrameRate : 30;
        while (performance.now() - this.t1 < 1000 / fps) {
          await new Promise<number>(resolve => requestAnimationFrame(resolve));
        }
        this.t1 = performance.now();
        if (!this.ctx || !this.video || !this.canvas) {
          controller.close();
          return;
        }
        this.ctx.drawImage(this.video, 0, 0);
        // VideoFrame.timestamp expects microseconds.
        controller.enqueue(new VideoFrame(this.canvas, { timestamp: Math.round(this.t1 * 1000) }));
      },
      cancel() {
        if (this.video) {
          this.video.pause();
          this.video.srcObject = null;
        }
      },
    };

    this.readable = new ReadableStream<VideoFrame>(source);
  }
}

// Note: Chrome has native support, but only on the main thread against spec.
// Firefox has no support and does not support transferable tracks.
// Safari has native support on the worker thread and does support transferable tracks.
// Only add this polyfill in DOM main-thread contexts for Firefox. Prefer using transferable tracks on
// Safari (used when not present on the main thread).
if (
  typeof document !== 'undefined' &&
  typeof requestAnimationFrame !== 'undefined' &&
  !(globalThis as any).MediaStreamTrackProcessor &&
  isFirefox
) {
  (globalThis as any).MediaStreamTrackProcessor = PolyfillMediaStreamTrackProcessor;
}
