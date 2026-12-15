import { ensureReadableStream, isMediaStreamTrackProcessorSupported } from './index';

self.addEventListener('message', () => {
  const readable = new ReadableStream<VideoFrame>();
  const result = ensureReadableStream(readable);
  self.postMessage({
    ok: result === readable,
    hasDocument: typeof document !== 'undefined',
    hasRaf: typeof requestAnimationFrame !== 'undefined',
    hasProcessor: isMediaStreamTrackProcessorSupported(),
  });
});
