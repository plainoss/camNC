import { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CalibrationResult, CapturedFrame } from '../lib/calibrationTypes';
import { useCalibrationStore } from '../store/calibrationStore';
import { GridHeatmapOverlay, GridHeatmapTracker } from './CoverageHeatmap';
import { GalleryView } from './GalleryView';

function makeFrame(id: string, perViewError?: number): CapturedFrame {
  return {
    id,
    imageBlob: null,
    corners: [{ x: 10, y: 10 }],
    timestamp: 1_700_000_000_000,
    perViewError,
  };
}

function makeResult(rms: number, perViewErrors: number[]): CalibrationResult {
  return {
    rms,
    cameraMatrix: [
      [500, 0, 320],
      [0, 500, 240],
      [0, 0, 1],
    ],
    distCoeffs: [0, 0, 0, 0, 0],
    newCameraMatrix: [
      [500, 0, 320],
      [0, 500, 240],
      [0, 0, 1],
    ],
    perViewErrors,
  };
}

function findButtonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll('button')).find(btn => btn.textContent?.includes(text));
}

describe('GalleryView, CalibrationResultDisplay & CoverageHeatmap', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    useCalibrationStore.setState({
      frameWidth: 640,
      frameHeight: 480,
      heatmapTracker: null,
      heatmapTick: 0,
      capturedFrames: [],
      isCalibrating: false,
      calibrationResult: null,
      calibrationStale: false,
      calibrationError: null,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('enables Calibrate for >= 3 frames even without imageBlob, renders zero perViewError and coverage badge gracefully', async () => {
    const tracker = new GridHeatmapTracker(10, 10, 100, 100);
    // Test clamping of out-of-bounds coordinates and zero-size safety
    tracker.addCorners([
      { x: -10, y: -10 },
      { x: 150, y: 150 },
    ]);
    expect(tracker.bins[0]).toBe(1);
    expect(tracker.bins[99]).toBe(1);

    const zeroTracker = new GridHeatmapTracker(10, 10, 0, 100);
    zeroTracker.addCorners([{ x: 10, y: 10 }]);
    expect(zeroTracker.coverage()).toBe(0);

    useCalibrationStore.setState({
      heatmapTracker: tracker,
      heatmapTick: 1,
      capturedFrames: [makeFrame('f1', 0), makeFrame('f2', 0.2), makeFrame('f3', 0.3)],
      calibrationResult: makeResult(0.25, [0, 0.2, 0.3]),
    });

    await act(async () => {
      root.render(<GalleryView isOpen={true} onClose={vi.fn()} />);
    });

    const calibrateBtn = findButtonByText('Calibrate');
    expect(calibrateBtn).toBeDefined();
    expect(calibrateBtn?.disabled).toBe(false);
    expect(document.body.textContent).toContain('3 frames');
    expect(document.body.textContent).toContain('2% coverage');
    expect(document.body.textContent).toContain('err: 0.00');
  });

  it('displays calibrationError alert, stale notice, and working Drop N high-error frame(s) action', async () => {
    const onConfirm = vi.fn();
    useCalibrationStore.setState({
      heatmapTracker: null,
      capturedFrames: [makeFrame('f1', 0.1), makeFrame('f2', 0.2), makeFrame('f3', 0.2), makeFrame('f4', 2.0)],
      calibrationResult: makeResult(0.4, [0.1, 0.2, 0.2, 2.0]),
      calibrationStale: true,
      calibrationError: 'Calibration failed badly',
    });

    await act(async () => {
      root.render(<GalleryView isOpen={true} onClose={vi.fn()} onCalibrationConfirmed={onConfirm} />);
    });

    const alert = document.body.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Calibration failed badly');
    expect(document.body.textContent).toContain('Frames changed since last calibration — recalibrate to update');
    expect(document.body.textContent).toContain('4 frames');

    const dropBtn = findButtonByText('Drop 1 high-error frame(s)');
    expect(dropBtn).toBeDefined();

    await act(async () => {
      dropBtn?.click();
    });

    expect(useCalibrationStore.getState().capturedFrames.map(f => f.id)).toEqual(['f1', 'f2', 'f3']);
    expect(findButtonByText('Drop')).toBeUndefined();

    const confirmBtn = findButtonByText('Use this calibration');
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn?.click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('renders GridHeatmapOverlay as null without throwing when heatmapTracker is null', async () => {
    useCalibrationStore.setState({ heatmapTracker: null });

    await act(async () => {
      root.render(<GridHeatmapOverlay />);
    });

    expect(container.innerHTML).toBe('');
  });
});
