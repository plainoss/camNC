import { Button } from '@wbcnc/ui/components/button';
import React from 'react';
import { useCalibrationStore } from '../store/calibrationStore';

export const CalibrationResultDisplay: React.FC = () => {
  const calibrationResult = useCalibrationStore(state => state.calibrationResult);
  const calibrationStale = useCalibrationStore(state => state.calibrationStale);
  const capturedFrames = useCalibrationStore(state => state.capturedFrames);
  const dropHighErrorFrames = useCalibrationStore(state => state.dropHighErrorFrames);

  if (!calibrationResult) {
    return null;
  }

  const getRmsColor = (rms: number) => {
    if (rms >= 1) return 'text-red-500';
    if (rms >= 0.5) return 'text-yellow-500';
    return 'text-green-500';
  };

  const rms = calibrationResult.rms;
  const rmsColor = getRmsColor(rms);
  const highErrorCount = capturedFrames.filter(f => f.perViewError !== undefined && f.perViewError > rms * 1.5).length;
  const canDropHighError = highErrorCount > 0 && capturedFrames.length - highErrorCount >= 3;

  return (
    <div className="calibration-results mb-5 p-4 bg-white/10 rounded-lg flex-shrink-0">
      <h3 className="text-lg font-semibold mb-2">Calibration Results</h3>
      <div className={`mb-1 ${rmsColor}`}>Reprojection Error (RMS): {rms.toFixed(4)}</div>
      {calibrationStale && (
        <div role="status" className="mt-2 rounded border border-yellow-500/40 bg-yellow-500/15 px-3 py-2 text-sm text-yellow-200">
          Frames changed since last calibration — recalibrate to update
        </div>
      )}
      {rms >= 1 && (
        <div className="text-red-500 text-sm mt-1">
          High reprojection error. Consider re-calibrating using 10-20 high-quality images (remove blurry frames, ensure good variety).
        </div>
      )}
      {canDropHighError && (
        <div className="mt-2">
          <Button variant="secondary" size="sm" onClick={() => dropHighErrorFrames()}>
            Drop {highErrorCount} high-error frame(s)
          </Button>
        </div>
      )}
      <details className="mt-2.5">
        <summary className="cursor-pointer font-bold">Camera Matrix</summary>
        <pre className="bg-black/30 p-2.5 rounded mt-1 overflow-x-auto font-mono text-sm">
          {JSON.stringify(calibrationResult.cameraMatrix, null, 2)}
        </pre>
      </details>
      <details className="mt-2.5">
        <summary className="cursor-pointer font-bold">New Camera Matrix (alpha 0.3)</summary>
        <pre className="bg-black/30 p-2.5 rounded mt-1 overflow-x-auto font-mono text-sm">
          {JSON.stringify(calibrationResult.newCameraMatrix, null, 2)}
        </pre>
      </details>
      <details className="mt-2.5">
        <summary className="cursor-pointer font-bold">Distortion Coefficients</summary>
        <pre className="bg-black/30 p-2.5 rounded mt-1 overflow-x-auto font-mono text-sm">
          {JSON.stringify(calibrationResult.distCoeffs, null, 2)}
        </pre>
      </details>
    </div>
  );
};
