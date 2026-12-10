import { useStillFrameTexture } from '@/hooks/useStillFrameTexture';
import { useMachineBounds, useShowStillFrame } from '@/store/store';
import { type ThreeElements } from '@react-three/fiber';
import { useEffect, useMemo } from 'react';
import * as THREE from 'three';
import { CameraShaderMaterial } from './CameraShaderMaterial';
import { getMachinePlaneLayout } from './machinePlane';
import { useCameraTexture } from './useCameraTexture';

export const UnprojectVideoMesh = ({
  overSize = 50,
  bounds,
  opacity = 1,
  onlyOnDepth,
  ref,
  ...props
}: {
  overSize?: number;
  // Area to cover (machine coordinates), defaults to the machine bounds plus `overSize`.
  bounds?: THREE.Box2;
  opacity?: number;
  onlyOnDepth?: boolean;
} & ThreeElements['mesh']) => {
  const machineBounds = useMachineBounds();
  const useStillFrame = useShowStillFrame();
  const [stillFrameTexture, updateStillFrameTexture] = useStillFrameTexture();
  const videoTexture = useCameraTexture();

  useEffect(() => {
    if (useStillFrame) updateStillFrameTexture();
  }, [updateStillFrameTexture, useStillFrame]);

  // Create a centered plane geometry matching the video dimensions.
  const planeGeometry = useMemo(() => {
    // PlaneGeometry(width, height) is centered at (0,0) by default.
    const { width, height, center } = bounds ? getMachinePlaneLayout(bounds) : getMachinePlaneLayout(machineBounds, overSize);
    const plane = new THREE.PlaneGeometry(width, height);
    plane.translate(center.x, center.y, 0);
    return plane;
  }, [bounds, machineBounds, overSize]);
  useEffect(() => () => planeGeometry.dispose(), [planeGeometry]);

  return (
    <mesh ref={ref} geometry={planeGeometry} {...props}>
      {useStillFrame ? (
        <CameraShaderMaterial key="stillFrame" texture={stillFrameTexture} opacity={opacity} onlyOnDepth={onlyOnDepth} />
      ) : (
        <CameraShaderMaterial key="video" texture={videoTexture} opacity={opacity} onlyOnDepth={onlyOnDepth} />
      )}
    </mesh>
  );
};

// Add display name for debugging
UnprojectVideoMesh.displayName = 'UnprojectVideoMesh';
