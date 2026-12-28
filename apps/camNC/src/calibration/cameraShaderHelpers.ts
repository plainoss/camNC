import * as THREE from 'three';

export const MASK_TRANSITION_MS = 200;

export const CAMERA_VERTEX_SHADER = /* glsl */ `
  uniform vec2 resolution;
  varying vec2 vUv;
  varying vec3 worldPos;
  void main() {
    vUv = uv;
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    worldPos = worldPosition.xyz;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

export const CAMERA_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D videoTexture;
  uniform sampler2D maskTexture;
  uniform sampler2D prevMaskTexture;
  uniform sampler2D bgTexture;
  uniform bool useMask;
  uniform vec2 resolution;
  uniform mat3 K;
  uniform mat3 cameraMatrix;
  uniform mat3 newCameraMatrix;
  uniform vec4 distCoeffs;
  uniform float k3;
  uniform mat3 R;
  uniform vec3 t;
  uniform float minMaskVal;
  uniform float blendFactor;
  uniform float opacity;
  varying vec2 vUv;
  varying vec3 worldPos;

  vec2 undistort_uv(float u, float v) {
    float fx_new = newCameraMatrix[0][0];
    float fy_new = newCameraMatrix[1][1];
    float cx_new = newCameraMatrix[2][0];
    float cy_new = newCameraMatrix[2][1];
    float nx = (u - cx_new) / fx_new;
    float ny = (v - cy_new) / fy_new;
    vec3 vec = vec3(nx, ny, 1.0);
    float x = vec.x / vec.z;
    float y = vec.y / vec.z;
    float r2 = x * x + y * y;
    float radial = 1.0 + distCoeffs.x * r2 + distCoeffs.y * r2 * r2 + k3 * r2 * r2 * r2;
    float deltaX = 2.0 * distCoeffs.z * x * y + distCoeffs.w * (r2 + 2.0 * x * x);
    float deltaY = distCoeffs.z * (r2 + 2.0 * y * y) + 2.0 * distCoeffs.w * x * y;
    float xd = x * radial + deltaX;
    float yd = y * radial + deltaY;
    float fx = cameraMatrix[0][0];
    float fy = cameraMatrix[1][1];
    float cx = cameraMatrix[2][0];
    float cy = cameraMatrix[2][1];
    float srcX = fx * xd + cx;
    float srcY = fy * yd + cy;
    return vec2(srcX, srcY);
  }

  vec2 remapTextureUv(vec2 uv) {
    vec2 srcPos = undistort_uv(uv.x * resolution.x, uv.y * resolution.y);
    return srcPos / resolution;
  }

  bool inUnitBounds(vec2 uv) {
    return uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0;
  }

  void main() {
    // Transform world point into camera space.
    vec3 pCam = R * worldPos + t;

    // Project into the camera image plane using the intrinsic matrix.
    vec3 pImage = K * pCam;

    // Guard against points behind the camera or on the focal plane before dividing by Z.
    if (!(pCam.z > 1e-5 && pImage.z > 1e-5)) {
      gl_FragColor = vec4(0.0);
      return;
    }

    vec2 idealUV = pImage.xy / pImage.z;
    // idealUV is in pixel coordinates for the undistorted image.
    // Normalize to [0,1] using the resolution.
    vec2 undistortedUV = idealUV / resolution;

    // Gate undistortedUV before sampling mask/bg textures (which use ClampToEdgeWrapping)
    // and before radial distortion polynomials can fold extreme coordinates back into [0,1].
    if (!inUnitBounds(undistortedUV)) {
      gl_FragColor = vec4(0.0);
      return;
    }

    vec2 remappedUV = remapTextureUv(undistortedUV);
    if (!inUnitBounds(remappedUV)) {
      gl_FragColor = vec4(0.0);
      return;
    }

    // Blend with background masks.
    float currMask = texture2D(maskTexture, undistortedUV).r;
    float prevMask = texture2D(prevMaskTexture, undistortedUV).r;
    float blendedMask = mix(prevMask, currMask, blendFactor);
    float maskVal = useMask ? max(blendedMask, minMaskVal) : 1.0;
    vec4 videoCol = texture2D(videoTexture, vec2(remappedUV.x, 1.0 - remappedUV.y));
    vec4 bgCol = useMask ? texture2D(bgTexture, undistortedUV) : vec4(0.0);
    gl_FragColor = videoCol * maskVal + bgCol * (1.0 - maskVal);
    gl_FragColor.a *= opacity;
  }
`;

export function createFallbackTexture(): THREE.DataTexture {
  const texture = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

export interface MaskTransitionState {
  currentMask: THREE.Texture | null;
  prevMask: THREE.Texture | null;
  maskTexture: THREE.Texture;
  prevMaskTexture: THREE.Texture;
  blendFactor: number;
  transitionStart: number | null;
}

export function createInitialMaskTransitionState(fallbackTexture: THREE.Texture): MaskTransitionState {
  return {
    currentMask: null,
    prevMask: null,
    maskTexture: fallbackTexture,
    prevMaskTexture: fallbackTexture,
    blendFactor: 1.0,
    transitionStart: null,
  };
}

export function advanceMaskTransition(
  state: MaskTransitionState,
  nextMask: THREE.Texture | null,
  fallbackTexture: THREE.Texture,
  now: number
): MaskTransitionState {
  if (!nextMask) {
    if (
      state.currentMask === null &&
      state.prevMask === null &&
      state.maskTexture === fallbackTexture &&
      state.prevMaskTexture === fallbackTexture &&
      state.blendFactor === 1.0 &&
      state.transitionStart === null
    ) {
      return state;
    }
    return createInitialMaskTransitionState(fallbackTexture);
  }

  if (nextMask === state.currentMask) {
    return state;
  }

  // First real mask arrival: snap cleanly without fading from dummy white or video texture.
  if (state.currentMask === null) {
    return {
      currentMask: nextMask,
      prevMask: null,
      maskTexture: nextMask,
      prevMaskTexture: nextMask,
      blendFactor: 1.0,
      transitionStart: null,
    };
  }

  // Real mask A -> real mask B: cross-fade from A to B.
  return {
    currentMask: nextMask,
    prevMask: state.currentMask,
    maskTexture: nextMask,
    prevMaskTexture: state.currentMask,
    blendFactor: 0.0,
    transitionStart: now,
  };
}

export function stepMaskTransition(state: MaskTransitionState, now: number, durationMs = MASK_TRANSITION_MS): MaskTransitionState {
  if (state.transitionStart === null) return state;
  const elapsed = Math.max(0, now - state.transitionStart);
  const f = durationMs <= 0 ? 1 : Math.min(1, elapsed / durationMs);
  if (f >= 1) {
    return {
      ...state,
      blendFactor: 1.0,
      transitionStart: null,
      prevMask: state.currentMask,
      prevMaskTexture: state.maskTexture,
    };
  }
  return {
    ...state,
    blendFactor: f,
  };
}

export interface CameraShaderUniforms {
  [uniform: string]: THREE.IUniform<unknown>;
  videoTexture: THREE.IUniform<THREE.Texture>;
  maskTexture: THREE.IUniform<THREE.Texture>;
  prevMaskTexture: THREE.IUniform<THREE.Texture>;
  bgTexture: THREE.IUniform<THREE.Texture>;
  useMask: THREE.IUniform<boolean>;
  resolution: THREE.IUniform<THREE.Vector2>;
  K: THREE.IUniform<THREE.Matrix3>;
  cameraMatrix: THREE.IUniform<THREE.Matrix3>;
  newCameraMatrix: THREE.IUniform<THREE.Matrix3>;
  distCoeffs: THREE.IUniform<THREE.Vector4>;
  k3: THREE.IUniform<number>;
  R: THREE.IUniform<THREE.Matrix3>;
  t: THREE.IUniform<THREE.Vector3>;
  minMaskVal: THREE.IUniform<number>;
  blendFactor: THREE.IUniform<number>;
  opacity: THREE.IUniform<number>;
}

export function createCameraShaderUniforms(fallbackTexture: THREE.Texture): CameraShaderUniforms {
  return {
    videoTexture: { value: fallbackTexture },
    maskTexture: { value: fallbackTexture },
    prevMaskTexture: { value: fallbackTexture },
    bgTexture: { value: fallbackTexture },
    useMask: { value: false },
    resolution: { value: new THREE.Vector2(1, 1) },
    K: { value: new THREE.Matrix3() },
    cameraMatrix: { value: new THREE.Matrix3() },
    newCameraMatrix: { value: new THREE.Matrix3() },
    distCoeffs: { value: new THREE.Vector4() },
    k3: { value: 0 },
    R: { value: new THREE.Matrix3() },
    t: { value: new THREE.Vector3() },
    minMaskVal: { value: 0 },
    blendFactor: { value: 1.0 },
    opacity: { value: 1.0 },
  };
}

export interface SyncCameraShaderParams {
  videoTexture: THREE.Texture;
  maskTex: THREE.Texture | null;
  bgTex: THREE.Texture | null;
  fallbackTexture: THREE.Texture;
  depthBlendEnabled: boolean;
  videoDimensions: readonly [number, number];
  K: THREE.Matrix3;
  cameraMatrix: THREE.Matrix3;
  newCameraMatrix: THREE.Matrix3;
  distCoeffs: THREE.Vector4;
  k3: number;
  R: THREE.Matrix3;
  t: THREE.Vector3;
  minMaskVal: number;
  opacity: number;
  now: number;
}

export function syncCameraShaderUniforms(
  uniforms: CameraShaderUniforms,
  transitionState: MaskTransitionState,
  params: SyncCameraShaderParams
): MaskTransitionState {
  const nextState = advanceMaskTransition(transitionState, params.maskTex, params.fallbackTexture, params.now);

  uniforms.videoTexture.value = params.videoTexture;
  uniforms.maskTexture.value = nextState.maskTexture;
  uniforms.prevMaskTexture.value = nextState.prevMaskTexture;
  uniforms.blendFactor.value = nextState.blendFactor;
  uniforms.bgTexture.value = params.bgTex ?? params.fallbackTexture;
  uniforms.useMask.value = params.depthBlendEnabled && !!params.maskTex && !!params.bgTex;
  uniforms.resolution.value.set(params.videoDimensions[0], params.videoDimensions[1]);
  uniforms.K.value = params.K;
  uniforms.cameraMatrix.value = params.cameraMatrix;
  uniforms.newCameraMatrix.value = params.newCameraMatrix;
  uniforms.distCoeffs.value.copy(params.distCoeffs);
  uniforms.k3.value = params.k3;
  uniforms.R.value = params.R;
  uniforms.t.value = params.t;
  uniforms.minMaskVal.value = params.minMaskVal;
  uniforms.opacity.value = params.opacity;

  return nextState;
}

export function isUnitUvInBounds(u: number, v: number): boolean {
  return u >= 0 && u <= 1 && v >= 0 && v <= 1;
}

export function projectWorldPointToCamera(
  worldPos: THREE.Vector3,
  R: THREE.Matrix3,
  t: THREE.Vector3,
  K: THREE.Matrix3,
  resolution: readonly [number, number]
): {
  visible: boolean;
  pCamZ: number;
  pImageZ: number;
  undistortedUV: [number, number] | null;
} {
  const pCam = worldPos.clone().applyMatrix3(R).add(t);
  const pImage = pCam.clone().applyMatrix3(K);
  if (!(pCam.z > 1e-5 && pImage.z > 1e-5)) {
    return { visible: false, pCamZ: pCam.z, pImageZ: pImage.z, undistortedUV: null };
  }
  const u = pImage.x / pImage.z / resolution[0];
  const v = pImage.y / pImage.z / resolution[1];
  return {
    visible: isUnitUvInBounds(u, v),
    pCamZ: pCam.z,
    pImageZ: pImage.z,
    undistortedUV: [u, v],
  };
}
