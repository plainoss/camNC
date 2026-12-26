import { act, cleanup, renderHook } from '@testing-library/react';
import { CanvasTexture } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  videoElement: null as unknown as HTMLVideoElement,
}));

vi.mock('@/calibration/useCameraTexture', () => ({
  useCameraTexture: () => ({ image: mocks.videoElement }),
}));

import { averageVideoFrames, useStillFrameTexture } from './useStillFrameTexture';

function makeMockVideo(width = 4, height = 2) {
  const callbacks = new Map<number, VideoFrameRequestCallback>();
  let nextHandle = 1;
  const video = document.createElement('video');
  Object.defineProperty(video, 'videoWidth', { configurable: true, get: () => width });
  Object.defineProperty(video, 'videoHeight', { configurable: true, get: () => height });

  const cancelSpy = vi.fn((handle: number) => {
    callbacks.delete(handle);
  });
  const rvfcSpy = vi.fn((cb: VideoFrameRequestCallback) => {
    const handle = nextHandle++;
    callbacks.set(handle, cb);
    return handle;
  });

  video.requestVideoFrameCallback = rvfcSpy;
  video.cancelVideoFrameCallback = cancelSpy;

  const fireNextFrame = () => {
    const entry = callbacks.entries().next();
    if (entry.done) return false;
    const [handle, cb] = entry.value;
    callbacks.delete(handle);
    cb(performance.now(), {} as VideoFrameCallbackMetadata);
    return true;
  };

  return { video, callbacks, rvfcSpy, cancelSpy, fireNextFrame };
}

describe('averageVideoFrames', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects immediately with AbortError when signal is already aborted', async () => {
    const { video, rvfcSpy } = makeMockVideo();
    const controller = new AbortController();
    controller.abort();

    await expect(averageVideoFrames(video, 5, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(rvfcSpy).not.toHaveBeenCalled();
  });

  it('cancels active requestVideoFrameCallback handle and removes abort listener on mid-flight abort', async () => {
    const { video, rvfcSpy, cancelSpy, fireNextFrame } = makeMockVideo();
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, 'addEventListener');
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

    const promise = averageVideoFrames(video, 5, controller.signal);
    expect(rvfcSpy).toHaveBeenCalledTimes(1);
    const firstHandle = rvfcSpy.mock.results[0]!.value;

    // Advance one frame so handle updates to second callback
    fireNextFrame();
    expect(rvfcSpy).toHaveBeenCalledTimes(2);
    const secondHandle = rvfcSpy.mock.results[1]!.value;
    expect(secondHandle).not.toBe(firstHandle);

    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancelSpy).toHaveBeenCalledExactlyOnceWith(secondHandle);
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledTimes(1);
  });

  it('averages frames with 2-arg call and removes abort listener on resolve', async () => {
    const { video, cancelSpy, fireNextFrame } = makeMockVideo(2, 2);
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

    const drawSpy = vi.spyOn(CanvasRenderingContext2D.prototype, 'drawImage').mockImplementation(() => {});
    const getImageDataSpy = vi
      .spyOn(CanvasRenderingContext2D.prototype, 'getImageData')
      .mockReturnValueOnce(new ImageData(new Uint8ClampedArray(16).fill(10), 2, 2))
      .mockReturnValueOnce(new ImageData(new Uint8ClampedArray(16).fill(20), 2, 2));

    const p2 = averageVideoFrames(video, 2);
    expect(fireNextFrame()).toBe(true);
    expect(fireNextFrame()).toBe(true);
    const img2 = await p2;
    expect(img2.width).toBe(2);
    expect(img2.height).toBe(2);
    expect(img2.data[0]).toBe(15);

    getImageDataSpy
      .mockReturnValueOnce(new ImageData(new Uint8ClampedArray(16).fill(40), 2, 2))
      .mockReturnValueOnce(new ImageData(new Uint8ClampedArray(16).fill(60), 2, 2));
    const p3 = averageVideoFrames(video, 2, controller.signal);
    expect(fireNextFrame()).toBe(true);
    expect(fireNextFrame()).toBe(true);
    const img3 = await p3;
    expect(img3.data[0]).toBe(50);
    expect(removeSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).not.toHaveBeenCalled();

    drawSpy.mockRestore();
  });
});

describe('useStillFrameTexture', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('disposes CanvasTexture on unmount and when video element changes', () => {
    const first = makeMockVideo(4, 2);
    const second = makeMockVideo(4, 2);
    mocks.videoElement = first.video;

    const disposeSpy = vi.spyOn(CanvasTexture.prototype, 'dispose');
    const { result, rerender, unmount } = renderHook(() => useStillFrameTexture());
    const firstTexture = result.current[0];

    expect(disposeSpy).not.toHaveBeenCalled();

    mocks.videoElement = second.video;
    rerender();
    expect(result.current[0]).not.toBe(firstTexture);
    expect(disposeSpy).toHaveBeenCalledTimes(1);

    unmount();
    expect(disposeSpy).toHaveBeenCalledTimes(2);
  });

  it('aborts in-flight averaging on unmount and avoids mutating canvas after unmount', async () => {
    const mock = makeMockVideo(4, 2);
    mocks.videoElement = mock.video;
    const drawSpy = vi.spyOn(CanvasRenderingContext2D.prototype, 'drawImage').mockImplementation(() => {});
    const putSpy = vi.spyOn(CanvasRenderingContext2D.prototype, 'putImageData').mockImplementation(() => {});

    const { result, unmount } = renderHook(() => useStillFrameTexture());
    const [, update] = result.current;

    let updatePromise!: Promise<void>;
    act(() => {
      updatePromise = update();
    });

    expect(mock.rvfcSpy).toHaveBeenCalledTimes(1);
    unmount();

    await expect(updatePromise).resolves.toBeUndefined();
    expect(mock.cancelSpy).toHaveBeenCalledTimes(1);
    expect(putSpy).not.toHaveBeenCalled();
    drawSpy.mockRestore();
  });

  it('aborts superseded update() and syncs 0x0 initial canvas dimensions', async () => {
    let width = 0;
    let height = 0;
    const callbacks = new Map<number, VideoFrameRequestCallback>();
    let nextHandle = 1;
    const video = document.createElement('video');
    Object.defineProperty(video, 'videoWidth', { configurable: true, get: () => width });
    Object.defineProperty(video, 'videoHeight', { configurable: true, get: () => height });
    video.requestVideoFrameCallback = vi.fn((cb: VideoFrameRequestCallback) => {
      const h = nextHandle++;
      callbacks.set(h, cb);
      return h;
    });
    video.cancelVideoFrameCallback = vi.fn((h: number) => {
      callbacks.delete(h);
    });
    mocks.videoElement = video;

    const drawSpy = vi.spyOn(CanvasRenderingContext2D.prototype, 'drawImage').mockImplementation(() => {});
    const getImageDataSpy = vi
      .spyOn(CanvasRenderingContext2D.prototype, 'getImageData')
      .mockReturnValue(new ImageData(new Uint8ClampedArray(6 * 4 * 4).fill(123), 6, 4));
    const putSpy = vi.spyOn(CanvasRenderingContext2D.prototype, 'putImageData').mockImplementation(() => {});

    const { result } = renderHook(() => useStillFrameTexture());
    const [texture, update] = result.current;
    expect(texture.image.width).toBe(0);
    expect(texture.image.height).toBe(0);

    // Video metadata arrives before update
    width = 6;
    height = 4;

    let firstPromise!: Promise<void>;
    let secondPromise!: Promise<void>;
    act(() => {
      firstPromise = update();
      secondPromise = update();
    });

    await expect(firstPromise).resolves.toBeUndefined();
    expect(video.cancelVideoFrameCallback).toHaveBeenCalledTimes(1);

    // Drive all 25 frames for second call
    for (let i = 0; i < 25; i++) {
      const entry = callbacks.entries().next();
      expect(entry.done).toBe(false);
      const [h, cb] = entry.value!;
      callbacks.delete(h);
      cb(performance.now(), {} as VideoFrameCallbackMetadata);
    }

    await expect(secondPromise).resolves.toBeUndefined();
    expect(texture.image.width).toBe(6);
    expect(texture.image.height).toBe(4);
    expect(putSpy).toHaveBeenCalledTimes(1);

    getImageDataSpy.mockRestore();
    drawSpy.mockRestore();
  });
});
