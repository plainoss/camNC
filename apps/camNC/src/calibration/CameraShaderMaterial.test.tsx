import { useDepthTexturesStore } from '@/depth/depthTextures';
import { Canvas, useThree, type RootState } from '@react-three/fiber';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CameraShaderMaterial } from './CameraShaderMaterial';
import {
  advanceMaskTransition,
  createCameraShaderUniforms,
  createFallbackTexture,
  createInitialMaskTransitionState,
  MASK_TRANSITION_MS,
  projectWorldPointToCamera,
  stepMaskTransition,
  syncCameraShaderUniforms,
} from './cameraShaderHelpers';

const storeMocks = vi.hoisted(() => ({
  R: null as unknown as THREE.Matrix3,
  t: null as unknown as THREE.Vector3,
  K: null as unknown as THREE.Matrix3,
  cameraMatrix: null as unknown as THREE.Matrix3,
  newCameraMatrix: null as unknown as THREE.Matrix3,
  distCoeffs: [0, 0, 0, 0, 0] as number[],
  resolution: [100, 100] as [number, number],
  depthBlendEnabled: false,
  minMaskVal: 0,
}));

function resetStoreMocks() {
  const K = new THREE.Matrix3().set(100, 0, 50, 0, 100, 50, 0, 0, 1);
  storeMocks.R = new THREE.Matrix3().identity();
  storeMocks.t = new THREE.Vector3(0, 0, 100);
  storeMocks.K = K.clone();
  storeMocks.cameraMatrix = K.clone();
  storeMocks.newCameraMatrix = K.clone();
  storeMocks.distCoeffs = [0, 0, 0, 0, 0];
  storeMocks.resolution = [100, 100];
  storeMocks.depthBlendEnabled = false;
  storeMocks.minMaskVal = 0;
}

vi.mock('@/store/store', () => ({
  useCameraExtrinsics: () => ({ R: storeMocks.R, t: storeMocks.t }),
  useNewCameraMatrix: () => storeMocks.K,
  useCamResolution: () => storeMocks.resolution,
  useDepthBlendEnabled: () => storeMocks.depthBlendEnabled,
  useDepthSettings: () => ({ minMaskVal: storeMocks.minMaskVal }),
  useCalibrationData: () => ({
    calibration_matrix: storeMocks.cameraMatrix,
    new_camera_matrix: storeMocks.newCameraMatrix,
    distortion_coefficients: storeMocks.distCoeffs,
  }),
}));

function makeSolidTexture(r: number, g: number, b: number, a = 255, flipY = false): THREE.DataTexture {
  const tex = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1, THREE.RGBAFormat);
  tex.flipY = flipY;
  tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

let r3fState: RootState | null = null;
function Probe() {
  r3fState = useThree();
  return null;
}

function Harness({
  texture,
  opacity = 1,
  planeSize = 200,
}: {
  texture: THREE.Texture;
  opacity?: number;
  planeSize?: number;
  tick?: number;
}) {
  return (
    <div style={{ width: 100, height: 100 }}>
      <Canvas
        gl={{ alpha: true, antialias: false }}
        orthographic
        camera={{ position: [0, 0, 10], zoom: 1, left: -100, right: 100, top: 100, bottom: -100, near: 0.1, far: 100 }}>
        <Probe />
        <mesh name="camera-plane">
          <planeGeometry args={[planeSize, planeSize]} />
          <CameraShaderMaterial texture={texture} opacity={opacity} />
        </mesh>
      </Canvas>
    </div>
  );
}

function renderAndReadPixels(state: RootState, width = 100, height = 100): Uint8Array {
  const target = new THREE.WebGLRenderTarget(width, height, {
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    depthBuffer: true,
  });
  const prevTarget = state.gl.getRenderTarget();
  const prevClearColor = state.gl.getClearColor(new THREE.Color());
  const prevClearAlpha = state.gl.getClearAlpha();
  try {
    state.gl.setRenderTarget(target);
    state.gl.setClearColor(0x000000, 0);
    state.gl.clear(true, true, true);
    state.gl.render(state.scene, state.camera);
    const pixels = new Uint8Array(width * height * 4);
    state.gl.readRenderTargetPixels(target, 0, 0, width, height, pixels);
    return pixels;
  } finally {
    state.gl.setRenderTarget(prevTarget);
    state.gl.setClearColor(prevClearColor, prevClearAlpha);
    target.dispose();
  }
}

function pixelAt(pixels: Uint8Array, width: number, x: number, y: number): [number, number, number, number] {
  const i = (y * width + x) * 4;
  return [pixels[i]!, pixels[i + 1]!, pixels[i + 2]!, pixels[i + 3]!];
}

describe('cameraShaderHelpers', () => {
  it('creates a 1x1 opaque white fallback DataTexture with ClampToEdgeWrapping', () => {
    const tex = createFallbackTexture();
    try {
      expect(tex).toBeInstanceOf(THREE.DataTexture);
      expect(tex.format).toBe(THREE.RGBAFormat);
      expect(tex.generateMipmaps).toBe(false);
      expect(tex.minFilter).toBe(THREE.LinearFilter);
      expect(tex.magFilter).toBe(THREE.LinearFilter);
      expect(tex.wrapS).toBe(THREE.ClampToEdgeWrapping);
      expect(tex.wrapT).toBe(THREE.ClampToEdgeWrapping);
      expect(tex.version).toBeGreaterThan(0);
      expect(tex.image.width).toBe(1);
      expect(tex.image.height).toBe(1);
      expect(Array.from(tex.image.data as Uint8Array)).toEqual([255, 255, 255, 255]);
    } finally {
      tex.dispose();
    }
  });

  it('transitions masks through null -> maskA -> maskB -> null -> maskC cleanly', () => {
    const fallback = createFallbackTexture();
    const maskA = makeSolidTexture(0, 0, 0);
    const maskB = makeSolidTexture(128, 128, 128);
    const maskC = makeSolidTexture(255, 255, 255);
    try {
      const s0 = createInitialMaskTransitionState(fallback);
      expect(s0.maskTexture).toBe(fallback);
      expect(s0.prevMaskTexture).toBe(fallback);
      expect(s0.blendFactor).toBe(1);
      expect(s0.transitionStart).toBeNull();

      // null -> null is a no-op
      expect(advanceMaskTransition(s0, null, fallback, 100)).toBe(s0);

      // null -> maskA snaps cleanly with blendFactor = 1.0 (no fade from fallback)
      const s1 = advanceMaskTransition(s0, maskA, fallback, 100);
      expect(s1.currentMask).toBe(maskA);
      expect(s1.maskTexture).toBe(maskA);
      expect(s1.prevMaskTexture).toBe(maskA);
      expect(s1.blendFactor).toBe(1.0);
      expect(s1.transitionStart).toBeNull();

      // Same mask reference is a no-op
      expect(advanceMaskTransition(s1, maskA, fallback, 150)).toBe(s1);

      // maskA -> maskB starts a 200ms cross-fade from maskA
      const s2 = advanceMaskTransition(s1, maskB, fallback, 200);
      expect(s2.currentMask).toBe(maskB);
      expect(s2.prevMask).toBe(maskA);
      expect(s2.maskTexture).toBe(maskB);
      expect(s2.prevMaskTexture).toBe(maskA);
      expect(s2.blendFactor).toBe(0.0);
      expect(s2.transitionStart).toBe(200);

      // Halfway through transition
      const s2Mid = stepMaskTransition(s2, 200 + MASK_TRANSITION_MS / 2);
      expect(s2Mid.blendFactor).toBeCloseTo(0.5, 5);
      expect(s2Mid.transitionStart).toBe(200);
      expect(s2Mid.prevMaskTexture).toBe(maskA);

      // Same maskB mid-transition does not reset blendFactor
      expect(advanceMaskTransition(s2Mid, maskB, fallback, 310)).toBe(s2Mid);

      // Complete transition aligns prevMaskTexture to maskB
      const s2Done = stepMaskTransition(s2Mid, 200 + MASK_TRANSITION_MS);
      expect(s2Done.blendFactor).toBe(1.0);
      expect(s2Done.transitionStart).toBeNull();
      expect(s2Done.prevMaskTexture).toBe(maskB);

      // maskB -> null resets to fallback texture
      const s3 = advanceMaskTransition(s2Mid, null, fallback, 350);
      expect(s3.currentMask).toBeNull();
      expect(s3.prevMask).toBeNull();
      expect(s3.maskTexture).toBe(fallback);
      expect(s3.prevMaskTexture).toBe(fallback);
      expect(s3.blendFactor).toBe(1.0);
      expect(s3.transitionStart).toBeNull();

      // null -> maskC snaps cleanly again without fading from fallback
      const s4 = advanceMaskTransition(s3, maskC, fallback, 400);
      expect(s4.maskTexture).toBe(maskC);
      expect(s4.prevMaskTexture).toBe(maskC);
      expect(s4.blendFactor).toBe(1.0);
      expect(s4.transitionStart).toBeNull();
    } finally {
      fallback.dispose();
      maskA.dispose();
      maskB.dispose();
      maskC.dispose();
    }
  });

  it('syncs uniforms without leaking videoTexture into mask or bg slots', () => {
    const fallback = createFallbackTexture();
    const videoTex = makeSolidTexture(255, 0, 0, 255, true);
    const maskA = makeSolidTexture(64, 64, 64);
    const bgTex = makeSolidTexture(0, 255, 0);
    try {
      const uniforms = createCameraShaderUniforms(fallback);
      const K = new THREE.Matrix3().set(100, 0, 50, 0, 100, 50, 0, 0, 1);
      const R = new THREE.Matrix3().identity();
      const t = new THREE.Vector3(0, 0, 100);
      const dist = new THREE.Vector4(0.1, -0.2, 0.01, -0.01);

      let state = createInitialMaskTransitionState(fallback);
      state = syncCameraShaderUniforms(uniforms, state, {
        videoTexture: videoTex,
        maskTex: null,
        bgTex: null,
        fallbackTexture: fallback,
        depthBlendEnabled: true,
        videoDimensions: [640, 480],
        K,
        cameraMatrix: K,
        newCameraMatrix: K,
        distCoeffs: dist,
        k3: 0.05,
        R,
        t,
        minMaskVal: 0.2,
        opacity: 0.8,
        now: 100,
      });
      expect(uniforms.videoTexture.value).toBe(videoTex);
      expect(uniforms.maskTexture.value).toBe(fallback);
      expect(uniforms.prevMaskTexture.value).toBe(fallback);
      expect(uniforms.bgTexture.value).toBe(fallback);
      expect(uniforms.useMask.value).toBe(false);
      expect(uniforms.resolution.value.toArray()).toEqual([640, 480]);
      expect(uniforms.k3.value).toBe(0.05);
      expect(uniforms.minMaskVal.value).toBe(0.2);
      expect(uniforms.opacity.value).toBe(0.8);

      state = syncCameraShaderUniforms(uniforms, state, {
        videoTexture: videoTex,
        maskTex: maskA,
        bgTex,
        fallbackTexture: fallback,
        depthBlendEnabled: true,
        videoDimensions: [640, 480],
        K,
        cameraMatrix: K,
        newCameraMatrix: K,
        distCoeffs: dist,
        k3: 0.05,
        R,
        t,
        minMaskVal: 0.2,
        opacity: 0.8,
        now: 200,
      });
      expect(uniforms.maskTexture.value).toBe(maskA);
      expect(uniforms.prevMaskTexture.value).toBe(maskA);
      expect(uniforms.bgTexture.value).toBe(bgTex);
      expect(uniforms.useMask.value).toBe(true);
      expect(uniforms.blendFactor.value).toBe(1.0);
    } finally {
      fallback.dispose();
      videoTex.dispose();
      maskA.dispose();
      bgTex.dispose();
    }
  });

  it('rejects behind-camera, focal-plane, and out-of-frame points in projection helper', () => {
    const K = new THREE.Matrix3().set(100, 0, 50, 0, 100, 50, 0, 0, 1);
    const R = new THREE.Matrix3().identity();
    const res: [number, number] = [100, 100];

    expect(projectWorldPointToCamera(new THREE.Vector3(0, 0, 0), R, new THREE.Vector3(0, 0, -10), K, res)).toEqual({
      visible: false,
      pCamZ: -10,
      pImageZ: -10,
      undistortedUV: null,
    });

    expect(projectWorldPointToCamera(new THREE.Vector3(0, 0, 0), R, new THREE.Vector3(0, 0, 0), K, res)).toEqual({
      visible: false,
      pCamZ: 0,
      pImageZ: 0,
      undistortedUV: null,
    });

    const flippedK = new THREE.Matrix3().set(100, 0, 50, 0, 100, 50, 0, 0, -1);
    expect(projectWorldPointToCamera(new THREE.Vector3(0, 0, 0), R, new THREE.Vector3(0, 0, 50), flippedK, res)).toEqual({
      visible: false,
      pCamZ: 50,
      pImageZ: -50,
      undistortedUV: null,
    });

    const outOfFrame = projectWorldPointToCamera(new THREE.Vector3(80, 0, 0), R, new THREE.Vector3(0, 0, 100), K, res);
    expect(outOfFrame.visible).toBe(false);
    expect(outOfFrame.undistortedUV![0]).toBeCloseTo(1.3, 5);

    const inFrame = projectWorldPointToCamera(new THREE.Vector3(0, 0, 0), R, new THREE.Vector3(0, 0, 100), K, res);
    expect(inFrame.visible).toBe(true);
    expect(inFrame.undistortedUV).toEqual([0.5, 0.5]);
  });
});

describe('CameraShaderMaterial WebGL rendering', () => {
  beforeEach(() => {
    resetStoreMocks();
    useDepthTexturesStore.setState({ maskTexture: null, bgTexture: null });
    r3fState = null;
  });

  afterEach(() => {
    cleanup();
    useDepthTexturesStore.setState({ maskTexture: null, bgTexture: null });
    r3fState = null;
    vi.restoreAllMocks();
  });

  it('renders rgba=(0,0,0,0) in out-of-frame overSize margins even with useMask=true and ClampToEdgeWrapping bgTexture', async () => {
    const videoTex = makeSolidTexture(255, 0, 0, 255, true);
    const maskTex = makeSolidTexture(0, 0, 0);
    const bgTex = makeSolidTexture(0, 255, 0);
    storeMocks.depthBlendEnabled = true;
    storeMocks.minMaskVal = 0;
    useDepthTexturesStore.setState({ maskTexture: maskTex, bgTexture: bgTex });

    try {
      render(<Harness texture={videoTex} />);
      await waitFor(() => {
        expect(r3fState?.scene.getObjectByName('camera-plane')).toBeInstanceOf(THREE.Mesh);
      });

      const pixels = renderAndReadPixels(r3fState!);
      // Center worldPos=(1, 1, 0) -> undistortedUV=(0.51, 0.51) -> green bgTexture
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([0, 255, 0, 255]);
      // Out-of-frame overSize margins must be completely transparent (no smeared bgTexture)
      expect(pixelAt(pixels, 100, 10, 50)).toEqual([0, 0, 0, 0]);
      expect(pixelAt(pixels, 100, 90, 50)).toEqual([0, 0, 0, 0]);
      expect(pixelAt(pixels, 100, 50, 10)).toEqual([0, 0, 0, 0]);
      expect(pixelAt(pixels, 100, 50, 90)).toEqual([0, 0, 0, 0]);
    } finally {
      videoTex.dispose();
      maskTex.dispose();
      bgTex.dispose();
    }
  });

  it('blocks radial-distortion foldback outside [0,1] and remappedUV outside [0,1]', async () => {
    const videoTex = makeSolidTexture(255, 0, 0, 255, true);
    const maskTex = makeSolidTexture(0, 0, 0);
    const bgTex = makeSolidTexture(0, 255, 0);
    storeMocks.depthBlendEnabled = true;
    storeMocks.minMaskVal = 0;
    // Strong barrel distortion folds worldPos=(-70, 0, 0) (undistortedUV=-0.2) back into remappedUV ~ 0.486
    storeMocks.distCoeffs = [-2.0, 0, 0, 0, 0];
    useDepthTexturesStore.setState({ maskTexture: maskTex, bgTexture: bgTex });

    try {
      const view = render(<Harness texture={videoTex} tick={0} />);
      await waitFor(() => {
        expect(r3fState?.scene.getObjectByName('camera-plane')).toBeInstanceOf(THREE.Mesh);
      });

      const mesh = r3fState!.scene.getObjectByName('camera-plane') as THREE.Mesh;
      const material = mesh.material as THREE.ShaderMaterial;

      let pixels = renderAndReadPixels(r3fState!);
      // Center is valid (0, 255, 0, 255)
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([0, 255, 0, 255]);
      // Foldback margin pixel (15, 50) -> worldPos=(-69, 1) -> undistortedUV=(-0.19, 0.51) must stay (0,0,0,0)
      expect(pixelAt(pixels, 100, 15, 50)).toEqual([0, 0, 0, 0]);

      // Strong pincushion distortion pushes undistorted corner (0.05, 0.05) -> remappedUV outside [0,1]
      storeMocks.distCoeffs = [5.0, 0, 0, 0, 0];
      view.rerender(<Harness texture={videoTex} tick={1} />);
      await waitFor(() => {
        expect(material.uniforms.distCoeffs.value.x).toBe(5.0);
      });
      pixels = renderAndReadPixels(r3fState!);
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([0, 255, 0, 255]);
      // Pixel (27, 27) -> worldPos=(-45, -45) -> undistortedUV=(0.05, 0.05) in bounds, remappedUV out of bounds
      expect(pixelAt(pixels, 100, 27, 27)).toEqual([0, 0, 0, 0]);
    } finally {
      videoTex.dispose();
      maskTex.dispose();
      bgTex.dispose();
    }
  });

  it('renders rgba=(0,0,0,0) when world coordinates are behind the camera or on/past focal plane', async () => {
    const videoTex = makeSolidTexture(255, 0, 0, 255, true);
    storeMocks.depthBlendEnabled = false;
    storeMocks.t = new THREE.Vector3(0, 0, -50);

    try {
      const view = render(<Harness texture={videoTex} tick={0} />);
      await waitFor(() => {
        expect(r3fState?.scene.getObjectByName('camera-plane')).toBeInstanceOf(THREE.Mesh);
      });

      const mesh = r3fState!.scene.getObjectByName('camera-plane') as THREE.Mesh;
      const material = mesh.material as THREE.ShaderMaterial;

      // Behind camera: pCam.z = -50 <= 0
      let pixels = renderAndReadPixels(r3fState!);
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([0, 0, 0, 0]);
      expect(pixelAt(pixels, 100, 35, 65)).toEqual([0, 0, 0, 0]);

      // On focal plane: pCam.z = 0, pImage.z = 0
      storeMocks.t = new THREE.Vector3(0, 0, 0);
      view.rerender(<Harness texture={videoTex} tick={1} />);
      await waitFor(() => {
        expect(material.uniforms.t.value.z).toBe(0);
      });
      pixels = renderAndReadPixels(r3fState!);
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([0, 0, 0, 0]);

      // pCam.z > 0 but pImage.z <= 0
      storeMocks.t = new THREE.Vector3(0, 0, 100);
      storeMocks.K = new THREE.Matrix3().set(100, 0, 50, 0, 100, 50, 0, 0, -1);
      view.rerender(<Harness texture={videoTex} tick={2} />);
      await waitFor(() => {
        expect(material.uniforms.t.value.z).toBe(100);
        expect(material.uniforms.K.value.elements[8]).toBe(-1);
      });
      pixels = renderAndReadPixels(r3fState!);
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([0, 0, 0, 0]);

      // Straddling plane (45 deg rotation around Y, t=(0,0,10), fx=fy=10):
      // x = 0 -> pCam.z = 10 > 0 (visible red); x = +50 -> pCam.z = -25.3 < 0 (transparent 0,0,0,0)
      storeMocks.K = new THREE.Matrix3().set(10, 0, 50, 0, 10, 50, 0, 0, 1);
      storeMocks.newCameraMatrix = storeMocks.K.clone();
      storeMocks.cameraMatrix = storeMocks.K.clone();
      storeMocks.R = new THREE.Matrix3().setFromMatrix4(new THREE.Matrix4().makeRotationY(Math.PI / 4));
      storeMocks.t = new THREE.Vector3(0, 0, 10);
      view.rerender(<Harness texture={videoTex} tick={3} />);
      await waitFor(() => {
        expect(material.uniforms.t.value.z).toBe(10);
        expect(material.uniforms.K.value.elements[8]).toBe(1);
      });
      pixels = renderAndReadPixels(r3fState!);
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([255, 0, 0, 255]);
      expect(pixelAt(pixels, 100, 75, 50)).toEqual([0, 0, 0, 0]);
    } finally {
      videoTex.dispose();
    }
  });

  it('snaps initial mask arrival without video red bleed, cross-fades maskA -> maskB, resets on null, and disposes fallback on unmount', async () => {
    const videoTex = makeSolidTexture(255, 0, 0, 255, true);
    const maskA = makeSolidTexture(0, 0, 0);
    const maskB = makeSolidTexture(255, 255, 255);
    const bgTex = makeSolidTexture(0, 0, 255);
    storeMocks.depthBlendEnabled = true;
    storeMocks.minMaskVal = 0;

    let nowMs = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => nowMs);

    try {
      const view = render(<Harness texture={videoTex} tick={0} />);
      await waitFor(() => {
        expect(r3fState?.scene.getObjectByName('camera-plane')).toBeInstanceOf(THREE.Mesh);
      });

      const mesh = r3fState!.scene.getObjectByName('camera-plane') as THREE.Mesh;
      const material = mesh.material as THREE.ShaderMaterial;
      const fallbackTex = material.uniforms.maskTexture.value as THREE.DataTexture;

      // Never pass videoTexture as dummy mask/prevMask/bg
      expect(fallbackTex).toBeInstanceOf(THREE.DataTexture);
      expect(fallbackTex).not.toBe(videoTex);
      expect(material.uniforms.prevMaskTexture.value).toBe(fallbackTex);
      expect(material.uniforms.bgTexture.value).toBe(fallbackTex);
      expect(material.uniforms.useMask.value).toBe(false);

      const disposeSpy = vi.spyOn(fallbackTex, 'dispose');

      // Initial render without mask shows videoTex (red)
      let pixels = renderAndReadPixels(r3fState!);
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([255, 0, 0, 255]);

      // First mask arrival: null -> maskA (0.0) with blue bgTex
      await act(async () => {
        useDepthTexturesStore.setState({ maskTexture: maskA, bgTexture: bgTex });
      });

      expect(material.uniforms.maskTexture.value).toBe(maskA);
      expect(material.uniforms.prevMaskTexture.value).toBe(maskA);
      expect(material.uniforms.blendFactor.value).toBe(1.0);
      expect(material.uniforms.useMask.value).toBe(true);

      // Immediate render has ZERO red-channel bleed from videoTexture
      pixels = renderAndReadPixels(r3fState!);
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([0, 0, 255, 255]);

      // maskA -> maskB starts 200ms cross-fade at blendFactor = 0.0
      await act(async () => {
        useDepthTexturesStore.setState({ maskTexture: maskB, bgTexture: bgTex });
      });
      expect(material.uniforms.prevMaskTexture.value).toBe(maskA);
      expect(material.uniforms.maskTexture.value).toBe(maskB);
      expect(material.uniforms.blendFactor.value).toBe(0.0);

      pixels = renderAndReadPixels(r3fState!);
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([0, 0, 255, 255]);

      // Advance clock halfway (100ms) and wait for R3F useFrame to update blendFactor ~ 0.5
      nowMs = 1100;
      await waitFor(() => {
        expect(material.uniforms.blendFactor.value).toBeCloseTo(0.5, 2);
      });
      pixels = renderAndReadPixels(r3fState!);
      const midPixel = pixelAt(pixels, 100, 50, 50);
      expect(midPixel[0]).toBeGreaterThan(100);
      expect(midPixel[2]).toBeGreaterThan(100);

      // Complete 200ms cross-fade
      nowMs = 1250;
      await waitFor(() => {
        expect(material.uniforms.blendFactor.value).toBe(1.0);
      });
      expect(material.uniforms.prevMaskTexture.value).toBe(maskB);
      pixels = renderAndReadPixels(r3fState!);
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([255, 0, 0, 255]);

      // Clearing maskTex = null resets back to fallbackTexture cleanly
      await act(async () => {
        useDepthTexturesStore.setState({ maskTexture: null, bgTexture: null });
      });
      expect(material.uniforms.maskTexture.value).toBe(fallbackTex);
      expect(material.uniforms.prevMaskTexture.value).toBe(fallbackTex);
      expect(material.uniforms.bgTexture.value).toBe(fallbackTex);
      expect(material.uniforms.blendFactor.value).toBe(1.0);
      expect(material.uniforms.useMask.value).toBe(false);

      pixels = renderAndReadPixels(r3fState!);
      expect(pixelAt(pixels, 100, 50, 50)).toEqual([255, 0, 0, 255]);

      // Unmount disposes internal fallback DataTexture
      view.unmount();
      expect(disposeSpy).toHaveBeenCalledTimes(1);
    } finally {
      videoTex.dispose();
      maskA.dispose();
      maskB.dispose();
      bgTex.dispose();
    }
  });
});
