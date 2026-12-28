import { Canvas, useThree, type RootState } from '@react-three/fiber';
import { cleanup, render, waitFor } from '@testing-library/react';
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolution: [640, 480] as [number, number],
}));

vi.mock('@/store/store', async () => {
  const THREE = await import('three');
  const calibration = {
    calibration_matrix: new THREE.Matrix3().identity(),
    new_camera_matrix: new THREE.Matrix3().identity(),
    distortion_coefficients: [0, 0, 0, 0, 0],
  };
  return {
    useCamResolution: () => mocks.resolution,
    useCalibrationData: () => calibration,
  };
});

vi.mock('./useCameraTexture', async () => {
  const THREE = await import('three');
  const videoTexture = new THREE.Texture();
  return {
    useCameraTexture: () => videoTexture,
  };
});

import { UnskewedVideoMesh } from './UnskewTsl';

let r3fState: RootState | null = null;
function Probe() {
  r3fState = useThree();
  return null;
}

function Harness({ tick }: { tick: number }) {
  return (
    <div style={{ width: 200, height: 150 }}>
      <Canvas>
        <Probe />
        <UnskewedVideoMesh name={`unskewed-${tick}`} />
      </Canvas>
    </div>
  );
}

describe('UnskewedVideoMesh', () => {
  beforeEach(() => {
    mocks.resolution = [640, 480];
    r3fState = null;
  });

  afterEach(() => {
    cleanup();
    r3fState = null;
    vi.restoreAllMocks();
  });

  it('disposes planeGeometry on resolution change and unmount', async () => {
    const view = render(<Harness tick={0} />);

    await waitFor(() => {
      expect(r3fState?.scene.getObjectByName('unskewed-0')).toBeInstanceOf(THREE.Mesh);
    });

    const firstMesh = r3fState!.scene.getObjectByName('unskewed-0') as THREE.Mesh;
    const firstGeometry = firstMesh.geometry;
    const firstDisposeSpy = vi.spyOn(firstGeometry, 'dispose');

    mocks.resolution = [1280, 720];
    view.rerender(<Harness tick={1} />);

    await waitFor(() => {
      expect(firstDisposeSpy).toHaveBeenCalledTimes(1);
    });

    const secondMesh = r3fState!.scene.getObjectByName('unskewed-1') as THREE.Mesh;
    const secondGeometry = secondMesh.geometry;
    expect(secondGeometry).not.toBe(firstGeometry);
    const secondDisposeSpy = vi.spyOn(secondGeometry, 'dispose');

    view.unmount();

    await waitFor(() => {
      expect(secondDisposeSpy).toHaveBeenCalledTimes(1);
    });
  });
});
