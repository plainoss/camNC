import { cv2 } from '@wbcnc/load-opencv';

function validateSourceAndTarget(src: ImageData, width: number, height: number): void {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`Invalid target dimensions: [${width}, ${height}]`);
  }
  if (!src || !Number.isInteger(src.width) || src.width <= 0 || !Number.isInteger(src.height) || src.height <= 0) {
    throw new RangeError(`Invalid source ImageData dimensions: [${src?.width}, ${src?.height}]`);
  }
  const expectedSrcLength = src.width * src.height * 4;
  if (!src.data || src.data.length !== expectedSrcLength) {
    throw new RangeError(`Source ImageData length ${src.data?.length} does not match ${src.width}x${src.height}x4 (${expectedSrcLength})`);
  }
}

function validateMapMat(mat: cv2.Mat, name: string, width: number, height: number): void {
  if (!mat || mat.isDeleted()) {
    throw new Error(`${name} Mat is missing or already deleted`);
  }
  if (mat.type() !== cv2.CV_32FC1) {
    throw new RangeError(`${name} Mat type ${mat.type()} must be CV_32FC1 (${cv2.CV_32FC1})`);
  }
  if (mat.rows !== height || mat.cols !== width) {
    throw new RangeError(`${name} Mat dimensions ${mat.cols}x${mat.rows} do not match ${width}x${height}`);
  }
}

/**
 * Wrapper around cv2.remap using pre-allocated CV_32FC1 map Mats.
 * Caller retains ownership of `map1Mat`, `map2Mat`, and the returned `Mat`.
 */
export function remapCvWithMaps(src: ImageData, [width, height]: [number, number], map1Mat: cv2.Mat, map2Mat: cv2.Mat): cv2.Mat {
  validateSourceAndTarget(src, width, height);
  validateMapMat(map1Mat, 'map1Mat', width, height);
  validateMapMat(map2Mat, 'map2Mat', width, height);

  let srcMat: cv2.Mat | null = null;
  let tempMat: cv2.Mat | null = null;
  let dstMat: cv2.Mat | null = null;

  try {
    srcMat = cv2.matFromImageData(src);
    if (srcMat.cols !== width || srcMat.rows !== height) {
      tempMat = new cv2.Mat();
      cv2.resize(srcMat, tempMat, new cv2.Size(width, height), 0, 0, cv2.INTER_LINEAR);
      const prev = srcMat;
      srcMat = tempMat;
      tempMat = null;
      prev.delete();
    }
    dstMat = new cv2.Mat();
    cv2.remap(srcMat, dstMat, map1Mat, map2Mat, cv2.INTER_LINEAR);
    const result = dstMat;
    dstMat = null;
    return result;
  } finally {
    dstMat?.delete();
    tempMat?.delete();
    srcMat?.delete();
  }
}

/**
 * Wrapper around cv2.remap with data types we use in three js shaders for remapping.
 */
export function remapCv(src: ImageData, [width, height]: [number, number], map1: Float32Array, map2: Float32Array): cv2.Mat {
  validateSourceAndTarget(src, width, height);
  const expectedMapLength = width * height;
  if (map1.length !== expectedMapLength || map2.length !== expectedMapLength) {
    throw new RangeError(
      `Undistortion map lengths (${map1.length}, ${map2.length}) do not match ${width}x${height} (${expectedMapLength})`
    );
  }

  let map1Mat: cv2.Mat | null = null;
  let map2Mat: cv2.Mat | null = null;
  try {
    map1Mat = cv2.matFromArray(height, width, cv2.CV_32FC1, map1);
    map2Mat = cv2.matFromArray(height, width, cv2.CV_32FC1, map2);
    return remapCvWithMaps(src, [width, height], map1Mat, map2Mat);
  } finally {
    map2Mat?.delete();
    map1Mat?.delete();
  }
}
