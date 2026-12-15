/// <reference lib="webworker" />

/**
 * Converts a MediaStreamTrack to a ReadableStream<VideoFrame> if it is not already.
 * @param trackOrReadable - The MediaStreamTrack or ReadableStream<VideoFrame> to convert.
 * @returns A ReadableStream<VideoFrame>.
 */
export function ensureReadableStream(trackOrReadable: MediaStreamTrack | ReadableStream<VideoFrame>): ReadableStream<VideoFrame> {
  if (trackOrReadable instanceof ReadableStream) {
    return trackOrReadable;
  }
  const Processor = (globalThis as any).MediaStreamTrackProcessor;
  if (!Processor) {
    throw new Error('MediaStreamTrackProcessor is not available in this environment');
  }
  const processor = new Processor({
    track: trackOrReadable,
  });
  return processor.readable;
}
