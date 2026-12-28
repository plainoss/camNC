import { useFrame, useThree } from '@react-three/fiber';
import { type DependencyList, useEffect, useMemo, useRef, useState } from 'react';
import {
  BufferAttribute,
  BufferGeometry,
  Float32BufferAttribute,
  InstancedBufferGeometry,
  Matrix4,
  type Mesh,
  type ShaderMaterial,
} from 'three';

/** Largest display grid side (cells): about one vertex per heightmap texel on big boards. */
export const kMaxGridSize = 2048;
/** Software-renderer heightmap cap (px): avoids multi-second CPU stamping and huge textures on SwiftShader/llvmpipe. */
export const kSoftwareHeightmap = 512;
/** Grid side while the view moves (playing, orbiting, zooming): light enough for weak GPUs. */
const kMovingGridSize = 768;
/** The view counts as still this long after the last change, ms: then the full grid. */
const kSettleMs = 200;

function sameDeps(a: DependencyList, b: DependencyList) {
  return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
}

/**
 * Manages a GPU resource across React StrictMode/effect remounts: creates and disposes inside `useEffect`
 * so a StrictMode cleanup + remount always produces a fresh, non-disposed resource.
 */
export function useDisposable<T>(create: () => T, dispose: (value: T) => void, deps: DependencyList): T | null {
  const [state, setState] = useState<{ value: T; deps: DependencyList } | null>(null);

  // oxlint-disable react-hooks/exhaustive-deps -- caller supplies explicit dependency list for the GPU resource
  useEffect(() => {
    const value = create();
    setState({ value, deps });
    return () => {
      dispose(value);
    };
  }, deps);
  // oxlint-enable react-hooks/exhaustive-deps

  return state && sameDeps(state.deps, deps) ? state.value : null;
}

/**
 * Equal to the eye. Orbit controls move a still camera by rounding errors on every update, and their damping dies
 * away for seconds after the last visible move; neither should keep the coarser grid.
 */
export const sameMatrix = (a: Matrix4, b: Matrix4) =>
  a.elements.every((v, i) => Math.abs(v - b.elements[i]) <= 1e-4 * Math.max(Math.abs(v), Math.abs(b.elements[i])) + 1e-9);

/** Is WebGL drawn on the CPU (no GPU, or none Chromium trusts)? */
export function softwareRendering(gl: WebGLRenderingContext | WebGL2RenderingContext) {
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return /swiftshader|llvmpipe|software/i.test(info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : '');
}

/** Grid cells per side for a heightmap of this size: one per texel, up to `kMaxGridSize`. */
export const gridCells = (heightmap: { width: number; height: number }) => ({
  x: Math.min(heightmap.width, kMaxGridSize),
  y: Math.min(heightmap.height, kMaxGridSize),
});

/**
 * The stock surface's mesh: `cells.y` instanced rows of `cells.x` quads. It holds only one row's indices (vertex
 * 2i is the lower, 2i + 1 the upper corner of column i): the vertex shader places every vertex from gl_VertexID and
 * gl_InstanceID (`kGridVertex`), so a 2048 × 2048 grid needs no position, normal or uv buffers.
 */
export function gridGeometry(cells: { x: number; y: number }): InstancedBufferGeometry {
  const geom = new InstancedBufferGeometry();
  const index = new Uint16Array(cells.x * 6);
  for (let i = 0; i < cells.x; i++) {
    const [a, b, c, d] = [i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 3];
    index.set([a, c, b, b, c, d], i * 6);
  }
  geom.setIndex(new BufferAttribute(index, 1));
  geom.instanceCount = cells.y;
  return geom;
}

/** GLSL: `gridUv()`, the 0..1 position of this vertex of `gridGeometry` on the heightmap. */
export const kGridVertex = /* glsl */ `
  uniform vec2 uCells;
  vec2 gridUv() {
    return vec2(float(gl_VertexID / 2) / uCells.x, float(gl_InstanceID + gl_VertexID % 2) / uCells.y);
  }
`;

/** A wall along one stock edge, `segments` quads long: x along the edge 0..1, y 0 at the bottom, 1 at the top. */
export function wallGeometry(segments: number) {
  const geom = new BufferGeometry();
  const edge: number[] = [];
  const index: number[] = [];
  for (let i = 0; i <= segments; i++) {
    edge.push(i / segments, 0, i / segments, 1);
    if (i < segments) index.push(i * 2, i * 2 + 2, i * 2 + 1, i * 2 + 1, i * 2 + 2, i * 2 + 3);
  }
  geom.setAttribute('edge', new Float32BufferAttribute(edge, 2));
  // Bounds only, positions come from the heightmap.
  geom.setAttribute('position', new Float32BufferAttribute(new Array((segments + 1) * 6).fill(0), 3));
  geom.setIndex(index);
  return geom;
}

/**
 * The surface grid for a heightmap, adaptive: the full grid (`gridCells`) once the view has been still for
 * `kSettleMs`, a coarser one while the camera moves or `moving()` says the picture changes (the timeline playing).
 * Put `ref` and `geometry` on the mesh; its material gets `uCells` set to match.
 */
export function useAdaptiveGrid(heightmap: { width: number; height: number }, moving: () => boolean, active = true) {
  const { width, height } = heightmap;
  const gl = useThree(s => s.gl);
  const invalidate = useThree(s => s.invalidate);
  // Without a GPU every vertex is drawn on the CPU: the coarser grid stays, or one frame takes seconds.
  const software = useMemo(() => softwareRendering(gl.getContext()), [gl]);
  const full = useMemo(() => {
    const cells = gridCells({ width, height });
    return software ? { x: Math.min(cells.x, kMovingGridSize), y: Math.min(cells.y, kMovingGridSize) } : cells;
  }, [width, height, software]);
  const coarse = useMemo(() => ({ x: Math.min(full.x, kMovingGridSize), y: Math.min(full.y, kMovingGridSize) }), [full]);
  const adaptive = full.x !== coarse.x || full.y !== coarse.y;
  const grids = useDisposable(
    () => {
      const fine = gridGeometry(full);
      const rough = adaptive ? gridGeometry(coarse) : fine;
      return { fine, rough };
    },
    ({ fine, rough }) => {
      fine.dispose();
      if (rough !== fine) rough.dispose();
    },
    [full, coarse, adaptive]
  );
  useEffect(() => invalidate(), [grids, invalidate]);
  const ref = useRef<Mesh>(null);
  const seen = useRef({ view: new Matrix4(), projection: new Matrix4(), changed: -Infinity });
  const settle = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    if (!active) clearTimeout(settle.current);
    return () => clearTimeout(settle.current);
  }, [active]);
  useFrame(({ camera, invalidate: requestFrame }) => {
    if (!active || !grids) return;
    const s = seen.current;
    const now = performance.now();
    if (!sameMatrix(s.view, camera.matrixWorld) || !sameMatrix(s.projection, camera.projectionMatrix) || moving()) {
      s.view.copy(camera.matrixWorld);
      s.projection.copy(camera.projectionMatrix);
      s.changed = now;
      // On a canvas that draws on demand, nothing else would draw the frame that turns sharp.
      if (adaptive) {
        clearTimeout(settle.current);
        settle.current = setTimeout(() => requestFrame(), kSettleMs + 1);
      }
    }
    const mesh = ref.current;
    if (!mesh) return;
    const sharp = !adaptive || now - s.changed >= kSettleMs;
    const [geometry, cells] = sharp ? [grids.fine, full] : [grids.rough, coarse];
    const uCells = (mesh.material as ShaderMaterial).uniforms.uCells.value;
    if (mesh.geometry !== geometry || uCells.x !== cells.x || uCells.y !== cells.y) {
      mesh.geometry = geometry;
      uCells.set(cells.x, cells.y);
    }
  });
  return { ref, geometry: grids?.rough };
}
