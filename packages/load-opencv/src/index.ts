import type * as cv from '@techstark/opencv-js';

export const OPENCV_JS_URL = '/opencv_js.js';

const win = globalThis as any;
async function loadOpenCv() {
  const _cv = (await (await import(/* @vite-ignore */ location.origin + OPENCV_JS_URL)).default()) as typeof cv;
  win.cv = _cv;
}

let _ensureOpenCvIsLoadedPromise: Promise<void> | null = null;

// Always return the same promise object to allow passing it to react use()
export function ensureOpenCvIsLoaded() {
  if (_ensureOpenCvIsLoadedPromise) {
    return _ensureOpenCvIsLoadedPromise;
  }
  const promise = _ensureOpenCvIsLoaded().catch(err => {
    // Allow retrying after e.g. a network error instead of caching the failure forever.
    if (_ensureOpenCvIsLoadedPromise === promise) _ensureOpenCvIsLoadedPromise = null;
    throw err;
  });
  _ensureOpenCvIsLoadedPromise = promise;
  return promise;
}

// Npm import does not work well with vite, so load it globally and just use types
async function _ensureOpenCvIsLoaded() {
  if (win.cv) return;
  await loadOpenCv();
}

// Hack until we've a better way to re-export namespace.
// A type-only namespace merged with the `cv2` value below, so `cv2.Mat` names the type and `cv2.imread` the function.
// oxlint-disable-next-line typescript/no-namespace
export namespace cv2 {
  export type AdaptiveThresholdTypes = cv.AdaptiveThresholdTypes;
  export type Mat = cv.Mat;
  export type Point = cv.Point;
  export type Size = cv.Size;
  export type Rect = cv.Rect;
  export type Scalar = cv.Scalar;
  // ... add other commonly used types as needed

  // export type * from '@techstark/opencv-js'
}

export const cv2 = new Proxy(
  {},
  {
    get: (_target, prop) => {
      if (!win.cv) {
        throw new Error('OpenCV is not loaded. Call ensureOpenCvIsLoaded() first.');
      }
      return win.cv[prop as keyof typeof cv];
    },
  }
) as typeof cv;
