import { useCallback, useEffect, useMemo, useRef } from 'react';

import { useCameraTexture } from '@/calibration/useCameraTexture';
import { CanvasTexture } from 'three';

function createAbortError(): DOMException {
  return new DOMException('Aborted', 'AbortError');
}

/**
 * Averages a specified number of frames from a video element.
 *
 * @param videoElement The HTMLVideoElement to capture frames from.
 * @param targetFrameCount The number of frames to average.
 * @param signal Optional AbortSignal to cancel pending frame capture.
 * @returns A Promise that resolves with the averaged ImageData.
 */
export function averageVideoFrames(
  videoElement: HTMLVideoElement,
  targetFrameCount: number = 25,
  signal?: AbortSignal
): Promise<ImageData> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    if (!videoElement.videoWidth || !videoElement.videoHeight) {
      reject(new Error('Video dimensions are not available. Ensure the video has loaded metadata.'));
      return;
    }
    if (targetFrameCount <= 0) {
      reject(new Error('targetFrameCount must be positive.'));
      return;
    }

    const offCanvas = document.createElement('canvas');
    offCanvas.width = videoElement.videoWidth;
    offCanvas.height = videoElement.videoHeight;
    const offCtx = offCanvas.getContext('2d', { willReadFrequently: true }); // Optimize for frequent readback

    if (!offCtx) {
      reject(new Error('Could not get 2D context for offscreen canvas'));
      return;
    }

    let frameCount = 0;
    let runningAverage: Float32Array | null = null;
    let rvfcHandle: number | undefined;
    let settled = false;

    const cleanupAbortListener = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      rvfcHandle = undefined;
      cleanupAbortListener();
      reject(error);
    };

    const succeed = (imageData: ImageData) => {
      if (settled) return;
      settled = true;
      rvfcHandle = undefined;
      cleanupAbortListener();
      resolve(imageData);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      const activeHandle = rvfcHandle;
      rvfcHandle = undefined;
      cleanupAbortListener();
      if (activeHandle !== undefined) {
        videoElement.cancelVideoFrameCallback?.(activeHandle);
      }
      reject(createAbortError());
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const processFrame = () => {
      if (settled || signal?.aborted) {
        return;
      }
      // Ensure we don't exceed the target frame count due to async callbacks
      if (frameCount >= targetFrameCount) {
        // finishAveraging should have already been called, but guard just in case
        return;
      }

      // Draw frame and get data
      offCtx.drawImage(videoElement, 0, 0, offCanvas.width, offCanvas.height);
      let frameData: ImageData;
      try {
        frameData = offCtx.getImageData(0, 0, offCanvas.width, offCanvas.height);
      } catch (error) {
        // Handle potential security errors (e.g., tainted canvas)
        fail(new Error(`Could not get image data: ${error}`));
        return;
      }
      const data = frameData.data;

      // Initialize or update average
      if (!runningAverage) {
        runningAverage = new Float32Array(data.length);
        // Initialize with the first frame's data
        for (let i = 0; i < data.length; i++) {
          runningAverage[i] = data[i];
        }
        frameCount = 1;
      } else {
        frameCount++;
        // Incremental update: avg_n = avg_{n-1} + (sample_n - avg_{n-1}) / n
        for (let i = 0; i < data.length; i++) {
          runningAverage[i] += (data[i] - runningAverage[i]) / frameCount;
        }
      }

      // Check if done
      if (frameCount >= targetFrameCount) {
        finishAveraging();
      } else if (!settled && !signal?.aborted) {
        // Request next frame
        rvfcHandle = videoElement.requestVideoFrameCallback(processFrame);
      }
    };

    const finishAveraging = () => {
      if (!runningAverage) {
        // Should not happen if targetFrameCount > 0
        fail(new Error('Averaging finished unexpectedly without data.'));
        return;
      }
      // Convert float average back to clamped byte array
      const finalDataArray = new Uint8ClampedArray(runningAverage.length);
      for (let i = 0; i < runningAverage.length; i++) {
        finalDataArray[i] = Math.round(Math.max(0, Math.min(255, runningAverage[i])));
      }

      const finalImageData = new ImageData(finalDataArray, offCanvas.width, offCanvas.height);
      succeed(finalImageData);
    };

    // Start the process
    if (!settled && !signal?.aborted) {
      rvfcHandle = videoElement.requestVideoFrameCallback(processFrame);
    }
  });
}

/**
 * Returns a texture that averages the last 25 frames of the camera video.
 * @returns A tuple containing the texture and an update function to start averaging.
 */
export function useStillFrameTexture() {
  const camTexture = useCameraTexture();
  const activeAbortRef = useRef<AbortController | null>(null);

  const [texture, ctx] = useMemo(() => {
    const canvas = document.createElement('canvas');
    canvas.width = camTexture.image.videoWidth;
    canvas.height = camTexture.image.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to get 2d context');
    return [new CanvasTexture(canvas), ctx];
  }, [camTexture.image]);

  useEffect(
    () => () => {
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
      texture.dispose();
    },
    [texture]
  );

  const update = useCallback(async () => {
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;

    if (
      camTexture.image.videoWidth > 0 &&
      camTexture.image.videoHeight > 0 &&
      (ctx.canvas.width !== camTexture.image.videoWidth || ctx.canvas.height !== camTexture.image.videoHeight)
    ) {
      ctx.canvas.width = camTexture.image.videoWidth;
      ctx.canvas.height = camTexture.image.videoHeight;
    }
    ctx.drawImage(camTexture.image, 0, 0);
    texture.needsUpdate = true;

    try {
      const imageData = await averageVideoFrames(camTexture.image, 25, controller.signal);
      if (controller.signal.aborted || activeAbortRef.current !== controller) {
        return;
      }
      if (ctx.canvas.width !== imageData.width || ctx.canvas.height !== imageData.height) {
        ctx.canvas.width = imageData.width;
        ctx.canvas.height = imageData.height;
      }
      ctx.putImageData(imageData, 0, 0);
      texture.needsUpdate = true;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return;
      }
      throw error;
    } finally {
      if (activeAbortRef.current === controller) {
        activeAbortRef.current = null;
      }
    }
  }, [camTexture.image, ctx, texture]);
  return [texture, update] as const;
}
