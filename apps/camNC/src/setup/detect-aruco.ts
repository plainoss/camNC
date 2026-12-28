import { cv2 } from '@wbcnc/load-opencv';
import { Vector2 } from 'three';

const kDictId = 0; // DICT_4X4_50
const kRefinementMethod = 1; // subpixel

export type IMarker = {
  id: number;
  corners: Vector2[];
};

type Deletable = { delete(): void };
type MatVector = InstanceType<typeof cv2.MatVector>;
type ArucoDetectorHandle = Deletable & {
  detectMarkers: (gray: cv2.Mat, corners: MatVector, ids: cv2.Mat, rejected: MatVector) => void;
};

// Returns markers in camera coordinates. Returns markers in order of id.
export function detectAruco(img: cv2.Mat) {
  const cv = cv2 as any;
  let gray: cv2.Mat | null = null;
  let corners: MatVector | null = null;
  let ids: cv2.Mat | null = null;
  let rejected: MatVector | null = null;
  let detectorParams: Deletable | null = null;
  let refineParams: Deletable | null = null;
  let dictionary: Deletable | null = null;
  let detector: ArucoDetectorHandle | null = null;

  try {
    // Convert to grayscale for detection
    gray = new cv2.Mat();
    cv2.cvtColor(img, gray, cv2.COLOR_RGBA2GRAY);

    // Detect markers
    corners = new cv2.MatVector();
    ids = new cv2.Mat();
    rejected = new cv2.MatVector();

    detectorParams = new cv.aruco_DetectorParameters();
    (detectorParams as any).cornerRefinementMethod = kRefinementMethod;

    refineParams = new cv.aruco_RefineParameters(10.0, 3.0, true);

    dictionary = cv.getPredefinedDictionary(kDictId);
    detector = new cv.aruco_ArucoDetector(dictionary, detectorParams, refineParams);

    // Use the ArucoDetector to detect markers
    detector!.detectMarkers(gray, corners, ids, rejected);

    const markers: IMarker[] = [];
    for (let i = 0; i < corners.size(); i++) {
      let points: cv2.Mat | null = null;
      try {
        points = corners.get(i);
        const cornerVec = Array.from({ length: 4 }, (_, idx) => new Vector2(points!.data32F[idx * 2], points!.data32F[idx * 2 + 1]));
        const idValue = ids.data32S[i];
        markers.push({ id: idValue, corners: cornerVec });
      } finally {
        // MatVector.get returns a new Mat that must be freed.
        points?.delete();
      }
    }
    markers.sort((a, b) => a.id - b.id);

    return markers;
  } finally {
    detector?.delete();
    dictionary?.delete();
    refineParams?.delete();
    detectorParams?.delete();
    rejected?.delete();
    ids?.delete();
    corners?.delete();
    gray?.delete();
  }
}
