import { useBgTexture, useMaskTexture } from '@/depth/depthTextures';
import {
  useCalibrationData,
  useCameraExtrinsics,
  useCamResolution,
  useDepthBlendEnabled,
  useDepthSettings,
  useNewCameraMatrix,
} from '@/store/store';
import { useFrame } from '@react-three/fiber';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import {
  CAMERA_FRAGMENT_SHADER,
  CAMERA_VERTEX_SHADER,
  createCameraShaderUniforms,
  createFallbackTexture,
  createInitialMaskTransitionState,
  MASK_TRANSITION_MS,
  type MaskTransitionState,
  stepMaskTransition,
  syncCameraShaderUniforms,
} from './cameraShaderHelpers';

export function CameraShaderMaterial({
  texture,
  opacity = 1,
  onlyOnDepth = false,
}: {
  texture: THREE.Texture;
  opacity?: number;
  // Draw only where something already drawn lies at the plane's depth, e.g. the uncut top of the simulated stock.
  onlyOnDepth?: boolean;
}) {
  // These are extrinsics (rotation and translation) from world to camera space.
  const { R, t } = useCameraExtrinsics();
  // Intrinsic matrix for the undistorted output image.
  const K = useNewCameraMatrix();
  const videoDimensions = useCamResolution();

  // Depth blend feature
  const depthBlendEnabled = useDepthBlendEnabled();
  const maskTex = useMaskTexture();
  const bgTex = useBgTexture();
  const { minMaskVal } = useDepthSettings();

  const calibration = useCalibrationData();

  const fallbackTexture = useMemo(() => createFallbackTexture(), []);
  useEffect(() => {
    fallbackTexture.needsUpdate = true;
    return () => {
      fallbackTexture.dispose();
    };
  }, [fallbackTexture]);

  const transitionStateRef = useRef<MaskTransitionState | null>(null);

  const distCoeffsVec4 = useMemo(
    () =>
      new THREE.Vector4(
        calibration.distortion_coefficients[0] ?? 0,
        calibration.distortion_coefficients[1] ?? 0,
        calibration.distortion_coefficients[2] ?? 0,
        calibration.distortion_coefficients[3] ?? 0
      ),
    [calibration]
  );

  const k3 = calibration.distortion_coefficients[4] ?? 0;

  const uniforms = useMemo(() => createCameraShaderUniforms(fallbackTexture), [fallbackTexture]);

  // Synchronize uniforms and mask cross-fade state before paint/render.
  useLayoutEffect(() => {
    const current = transitionStateRef.current ?? createInitialMaskTransitionState(fallbackTexture);
    transitionStateRef.current = syncCameraShaderUniforms(uniforms, current, {
      videoTexture: texture,
      maskTex,
      bgTex,
      fallbackTexture,
      depthBlendEnabled,
      videoDimensions,
      K,
      cameraMatrix: calibration.calibration_matrix,
      newCameraMatrix: calibration.new_camera_matrix,
      distCoeffs: distCoeffsVec4,
      k3,
      R,
      t,
      minMaskVal,
      opacity,
      now: performance.now(),
    });
  }, [
    texture,
    videoDimensions,
    K,
    R,
    t,
    uniforms,
    fallbackTexture,
    maskTex,
    bgTex,
    depthBlendEnabled,
    minMaskVal,
    calibration,
    distCoeffsVec4,
    k3,
    opacity,
  ]);

  // Advance blendFactor each frame during mask-to-mask cross-fades.
  useFrame(() => {
    if (!transitionStateRef.current) return;
    const nextState = stepMaskTransition(transitionStateRef.current, performance.now(), MASK_TRANSITION_MS);
    if (nextState !== transitionStateRef.current) {
      transitionStateRef.current = nextState;
      uniforms.blendFactor.value = nextState.blendFactor;
      uniforms.prevMaskTexture.value = nextState.prevMaskTexture;
    }
  });

  return (
    <shaderMaterial
      vertexShader={CAMERA_VERTEX_SHADER}
      fragmentShader={CAMERA_FRAGMENT_SHADER}
      uniforms={uniforms}
      transparent={opacity < 1}
      // Let what lies below a see-through plane show, e.g. the stock box in the 3D views.
      depthWrite={opacity >= 1}
      // Pushed back slightly, so that it passes on surfaces coplanar with it and fails on anything behind.
      depthFunc={onlyOnDepth ? THREE.GreaterEqualDepth : THREE.LessEqualDepth}
      polygonOffset={onlyOnDepth}
      polygonOffsetFactor={1}
      polygonOffsetUnits={8}
    />
  );
}
