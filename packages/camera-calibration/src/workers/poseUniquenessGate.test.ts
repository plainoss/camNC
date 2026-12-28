import { cv2, ensureOpenCvIsLoaded } from '@wbcnc/load-opencv';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { convertCorners, createObjectPoints } from '../lib/calibrationCore';
import { Corner } from '../lib/calibrationTypes';
import { PoseUniquenessGate } from './poseUniquenessGate';

const patternSize = { width: 9, height: 6 };
const frameW = 640;
const frameH = 480;

function makeProjectedCornersMat(rvecArr: number[], tvecArr: number[]): cv2.Mat {
  const objp = createObjectPoints(patternSize, 1.0);
  const r = cv2.matFromArray(3, 1, cv2.CV_64F, rvecArr);
  const t = cv2.matFromArray(3, 1, cv2.CV_64F, tvecArr);
  const K = cv2.matFromArray(3, 3, cv2.CV_64F, [640, 0, 320, 0, 640, 240, 0, 0, 1]);
  const dist = cv2.Mat.zeros(1, 5, cv2.CV_64F);
  const imgPts = new cv2.Mat();
  try {
    cv2.projectPoints(objp, r, t, K, dist, imgPts);
    return imgPts;
  } finally {
    dist.delete();
    K.delete();
    t.delete();
    r.delete();
    objp.delete();
  }
}

function makeProjectedCorners(rvecArr: number[], tvecArr: number[]): Corner[] {
  const mat = makeProjectedCornersMat(rvecArr, tvecArr);
  try {
    return convertCorners(mat);
  } finally {
    mat.delete();
  }
}

function trackMats() {
  const cv = (globalThis as any).cv;
  const OrigMat = cv.Mat;
  const records: { mat: any; deleteSpy: ReturnType<typeof vi.fn> }[] = [];

  cv.Mat = function (...args: any[]) {
    const mat = new OrigMat(...args);
    const origDelete = mat.delete.bind(mat);
    const deleteSpy = vi.fn(() => origDelete());
    mat.delete = deleteSpy;
    records.push({ mat, deleteSpy });
    return mat;
  };

  return {
    records,
    restore() {
      cv.Mat = OrigMat;
    },
  };
}

describe('PoseUniquenessGate', () => {
  beforeAll(async () => {
    await ensureOpenCvIsLoaded();
  });

  it('cleans up objPts if emptyMat allocation throws in constructor', () => {
    const cv = (globalThis as any).cv;
    const OrigMat = cv.Mat;
    const deleteSpies: ReturnType<typeof vi.fn>[] = [];
    let count = 0;

    cv.Mat = function (...args: any[]) {
      count++;
      // 1st Mat is objPts inside createObjectPoints; 2nd is emptyMat in constructor
      if (count === 2) {
        throw new Error('simulated emptyMat allocation failure');
      }
      const mat = new OrigMat(...args);
      const origDelete = mat.delete.bind(mat);
      const spy = vi.fn(() => origDelete());
      mat.delete = spy;
      deleteSpies.push(spy);
      return mat;
    };

    try {
      expect(() => new PoseUniquenessGate(patternSize)).toThrow('simulated emptyMat allocation failure');
      expect(deleteSpies).toHaveLength(1);
      expect(deleteSpies[0]).toHaveBeenCalledTimes(1);
    } finally {
      cv.Mat = OrigMat;
    }
  });

  it('accepts distinct poses, rejects similar poses, and makes destroy()/dispose() idempotent', () => {
    const corners1 = makeProjectedCornersMat([0.1, 0.2, 0], [-4, -3, 12]);
    const corners2 = makeProjectedCornersMat([0.8, -0.7, 0.5], [-1, 2, 16]);
    const tracker = trackMats();
    const gate = new PoseUniquenessGate(patternSize, 1.0);

    try {
      expect(gate.isUnique(corners1, frameW, frameH)).toBe(true);
      expect(gate.isUnique(corners1, frameW, frameH)).toBe(false);
      expect(gate.isUnique(corners2, frameW, frameH)).toBe(true);

      gate.destroy();
      gate.dispose();
      gate.destroy();

      expect(gate.isUnique(corners1, frameW, frameH)).toBe(false);
      for (const r of tracker.records) {
        expect(r.deleteSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      gate.destroy();
      tracker.restore();
      corners1.delete();
      corners2.delete();
    }
  });

  it('returns false and frees rvec/tvec without calling Rodrigues when solvePnP returns false', () => {
    const cv = (globalThis as any).cv;
    const corners = makeProjectedCornersMat([0.1, 0.2, 0], [-4, -3, 12]);
    const gate = new PoseUniquenessGate(patternSize, 1.0);
    const solveSpy = vi.spyOn(cv, 'solvePnP').mockReturnValue(false);
    const rodriguesSpy = vi.spyOn(cv, 'Rodrigues');

    const tracker = trackMats();
    try {
      expect(gate.isUnique(corners, frameW, frameH)).toBe(false);
      expect(rodriguesSpy).not.toHaveBeenCalled();

      // rvec, tvec (plus K created in updateCameraMatrix)
      const rvecTvecRecords = tracker.records.slice(-2);
      expect(rvecTvecRecords).toHaveLength(2);
      for (const r of rvecTvecRecords) {
        expect(r.deleteSpy).toHaveBeenCalledTimes(1);
      }

      gate.dispose();
      for (const r of tracker.records) {
        expect(r.deleteSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      solveSpy.mockRestore();
      rodriguesSpy.mockRestore();
      gate.destroy();
      tracker.restore();
      corners.delete();
    }
  });

  it('deletes rvec, tvec, R1, R2, and R when Rodrigues or gemm throws', () => {
    const corners1 = makeProjectedCornersMat([0.1, 0.2, 0], [-4, -3, 12]);
    const corners2 = makeProjectedCornersMat([0.4, -0.3, 0.2], [-3, -2, 13]);
    const gate = new PoseUniquenessGate(patternSize, 1.0);

    try {
      expect(gate.isUnique(corners1, frameW, frameH)).toBe(true);

      const cv = (globalThis as any).cv;
      const gemmSpy = vi.spyOn(cv, 'gemm').mockImplementation(() => {
        throw new Error('simulated gemm failure');
      });
      const tracker = trackMats();
      try {
        expect(() => gate.isUnique(corners2, frameW, frameH)).toThrow('simulated gemm failure');
        // rvec, tvec, R1, R2, R = 5 Mats allocated during second isUnique call
        expect(tracker.records).toHaveLength(5);
        for (const r of tracker.records) {
          expect(r.deleteSpy).toHaveBeenCalledTimes(1);
        }
      } finally {
        gemmSpy.mockRestore();
        tracker.restore();
      }
    } finally {
      gate.destroy();
      corners1.delete();
      corners2.delete();
    }
  });

  it('rebuilds poses in syncPoses so deleted poses become unique again while surviving poses stay blocked', () => {
    const pose1Mat = makeProjectedCornersMat([0.1, 0.2, 0], [-4, -3, 12]);
    const pose2Mat = makeProjectedCornersMat([0.8, -0.7, 0.5], [-1, 2, 16]);
    const pose2Corners = makeProjectedCorners([0.8, -0.7, 0.5], [-1, 2, 16]);
    const gate = new PoseUniquenessGate(patternSize, 1.0);

    try {
      expect(gate.isUnique(pose1Mat, frameW, frameH)).toBe(true);
      expect(gate.isUnique(pose2Mat, frameW, frameH)).toBe(true);
      expect(gate.isUnique(pose1Mat, frameW, frameH)).toBe(false);

      // Keep only pose2 (plus an invalid corner count entry that must be skipped)
      gate.syncPoses([pose2Corners, [{ x: 1, y: 1 }]], frameW, frameH);

      expect(gate.isUnique(pose2Mat, frameW, frameH)).toBe(false);
      expect(gate.isUnique(pose1Mat, frameW, frameH)).toBe(true);
    } finally {
      gate.destroy();
      pose1Mat.delete();
      pose2Mat.delete();
    }
  });

  it('ignores invalid frame dimensions or destroyed gates in syncPoses and frees all Mats on solvePnP failures/throws', () => {
    const pose1Corners = makeProjectedCorners([0.1, 0.2, 0], [-4, -3, 12]);
    const pose2Corners = makeProjectedCorners([0.8, -0.7, 0.5], [-1, 2, 16]);
    const cv = (globalThis as any).cv;
    const tracker = trackMats();
    const gate = new PoseUniquenessGate(patternSize, 1.0);

    try {
      gate.syncPoses([pose1Corners], 0, frameH);
      gate.syncPoses([pose1Corners], frameW, 0);

      let calls = 0;
      const solveSpy = vi.spyOn(cv, 'solvePnP').mockImplementation(() => {
        calls++;
        if (calls === 1) return false;
        throw new Error('simulated solvePnP failure');
      });
      try {
        expect(() => gate.syncPoses([pose1Corners, pose2Corners], frameW, frameH)).toThrow('simulated solvePnP failure');
      } finally {
        solveSpy.mockRestore();
      }

      gate.destroy();
      gate.syncPoses([pose1Corners], frameW, frameH);

      for (const r of tracker.records) {
        expect(r.deleteSpy).toHaveBeenCalledTimes(1);
      }
    } finally {
      gate.destroy();
      tracker.restore();
    }
  });
});
