import { useFrame, useThree } from '@react-three/fiber';
import { useEffect, useMemo, useRef } from 'react';
import {
  Box2,
  BufferGeometry,
  Color,
  DoubleSide,
  Float32BufferAttribute,
  LineBasicMaterial,
  LineSegments,
  PlaneGeometry,
  ShaderMaterial,
  Texture,
  Vector2,
} from 'three';
import type { ParsedToolpath } from '@/visualize/gcodeParsing';
import { HeightmapStamper, heightmapSize, type HeightmapDomain } from '@/visualize/stockSim/HeightmapStamper';
import type { Playhead } from '@/visualize/stockSim/jobTimeline';
import {
  kGridVertex,
  kSoftwareHeightmap,
  softwareRendering,
  useAdaptiveGrid,
  useDisposable,
  wallGeometry,
} from '@/visualize/stockSim/stockGrid';
import type { ToolShape } from '@/visualize/stockSim/toolShapes';
import type { BoardRequest, CamPartInfo } from '../camTypes';
import { designTexture, kCompareTolerance } from './compareMap';
import { cutsOf, onlyOps, type PlanOp } from './planModel';
import { kStockColor } from './palette';

const kMaxHeightmap = 2048;

const kSurfaceVertex = /* glsl */ `
  uniform sampler2D uCurrent;
  uniform vec2 uZRange;
  uniform vec4 uFootprint; // min x, min y, size x, size y
  varying vec3 vPos;
  varying vec2 vUv;
  ${kGridVertex}
  void main() {
    vec2 uv = gridUv();
    vUv = uv;
    float z = mix(uZRange.x, uZRange.y, texture(uCurrent, uv).r);
    vPos = vec3(uFootprint.xy + uv * uFootprint.zw, z);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(vPos, 1.0);
  }
`;

const kSurfaceFragment = /* glsl */ `
  uniform sampler2D uMask;
  uniform vec2 uZRange;
  uniform float uBottom;
  uniform vec3 uColor;
  uniform vec3 uHighlight;
  uniform bool uHasOp;
  uniform float uOpacity;
  // Compare with the model (see compareMap.ts): R height, G judged, B cut through.
  uniform bool uCompare;
  uniform sampler2D uDesign;
  uniform vec2 uTexel;
  uniform float uTol;
  varying vec3 vPos;
  varying vec2 vUv;

  float designZ(vec2 uv) { return mix(uZRange.x, uZRange.y, texture(uDesign, uv).r); }

  void main() {
    if (vPos.z <= uBottom + 1e-3) discard;
    vec3 n = normalize(cross(dFdx(vPos), dFdy(vPos)));
    if (n.z < 0.0) n = -n;
    float diffuse = 0.45 + 0.55 * max(dot(n, normalize(vec3(-0.4, -0.6, 1.0))), 0.0);
    float top = uZRange.y;
    float depth = clamp((top - vPos.z) / max(top - uBottom, 1e-3), 0.0, 1.0);
    bool uncut = top - vPos.z < 1e-3;
    vec3 color = uncut ? uColor * 1.08 : uColor * (0.92 - depth * 0.35);
    if (uHasOp) {
      // uMask: the stock after only the selected op. Where it cuts: solid once cut that deep, a tint until then.
      float op = mix(uZRange.x, uZRange.y, texture(uMask, vUv).r);
      if (op < top - 0.02) color = mix(color, uHighlight, vPos.z <= op + 0.02 ? 0.9 : 0.35);
    }
    if (uCompare) {
      vec4 d = texture(uDesign, vUv);
      if (d.g > 0.5) {
        // The model's lowest and highest height a cell around: a wall's edge isn't wrong for being a cell off.
        float lo = 1e9, hi = -1e9;
        for (int i = -1; i <= 1; i++)
          for (int j = -1; j <= 1; j++) {
            vec2 q = vUv + vec2(float(i), float(j)) * uTexel * 1.5;
            float z = designZ(q);
            lo = min(lo, z);
            hi = max(hi, z);
          }
        vec3 ok = vec3(0.13, 0.7, 0.35), left = vec3(0.96, 0.55, 0.1), over = vec3(0.86, 0.15, 0.15);
        vec3 c = d.b > 0.5 ? (vPos.z <= uTol ? ok : left) : vPos.z < lo - uTol ? over : vPos.z > hi + uTol ? left : ok;
        color = mix(color, c, 0.75);
      } else {
        color *= 0.6;
      }
    }
    gl_FragColor = vec4(color * diffuse, uOpacity);
    #include <colorspace_fragment>
  }
`;

const kBottomVertex = /* glsl */ `
  uniform float uBottom;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position.xy, uBottom, 1.0);
  }
`;

const kBottomFragment = /* glsl */ `
  uniform sampler2D uCurrent;
  uniform vec2 uZRange;
  uniform float uBottom;
  uniform vec3 uColor;
  uniform float uOpacity;
  varying vec2 vUv;
  void main() {
    if (mix(uZRange.x, uZRange.y, texture(uCurrent, vUv).r) <= uBottom + 1e-3) discard;
    gl_FragColor = vec4(uColor, uOpacity);
    #include <colorspace_fragment>
  }
`;

const kWallVertex = /* glsl */ `
  uniform sampler2D uCurrent;
  uniform vec2 uZRange;
  uniform float uBottom;
  uniform vec2 uFrom;
  uniform vec2 uTo;
  uniform vec4 uFootprint;
  attribute vec2 edge;
  varying float vTop;
  void main() {
    vec2 uv = mix(uFrom, uTo, edge.x);
    float top = mix(uZRange.x, uZRange.y, texture(uCurrent, uv).r);
    vTop = top;
    vec2 xy = uFootprint.xy + uv * uFootprint.zw;
    float z = edge.y > 0.5 ? max(top, uBottom) : uBottom;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(xy, z, 1.0);
  }
`;

const kWallFragment = /* glsl */ `
  uniform float uBottom;
  uniform vec3 uColor;
  uniform float uOpacity;
  varying float vTop;
  void main() {
    if (vTop <= uBottom + 1e-3) discard;
    gl_FragColor = vec4(uColor, uOpacity);
    #include <colorspace_fragment>
  }
`;

const kWalls: { from: [number, number]; to: [number, number]; shade: number }[] = [
  { from: [0, 0], to: [1, 0], shade: 0.78 },
  { from: [1, 0], to: [1, 1], shade: 0.66 },
  { from: [1, 1], to: [0, 1], shade: 0.55 },
  { from: [0, 1], to: [0, 0], shade: 0.7 },
];

/**
 * The board as the simulation has cut it up to `playhead`, from a GPU heightmap. With ops selected, what they remove
 * is colored. `opacity` < 1 makes the stock see-through.
 */
export function SimStock({
  toolpath,
  size,
  toolShape,
  playhead,
  selected,
  highlight,
  opacity,
  compare,
  active = true,
}: {
  /** Colour the cut against the model: these parts on this board. */
  compare?: { board: BoardRequest; parts: CamPartInfo[] };
  toolpath: ParsedToolpath;
  size: [number, number, number];
  toolShape: (tool: number | undefined) => ToolShape;
  playhead: Playhead;
  /** The ops whose removal is colored; empty for none. */
  selected: PlanOp[];
  highlight: string;
  opacity: number;
  /** Keep mounted when hidden (e.g. Toolpath mode) so toggling back skips rebuilding and re-stamping. */
  active?: boolean;
}) {
  const gl = useThree(s => s.gl);
  const invalidate = useThree(s => s.invalidate);
  const [w, h, zTop] = size;
  const domain = useMemo<HeightmapDomain>(() => {
    const pad = Math.max(1, toolShape(undefined).radius) * 2;
    const footprint = new Box2(new Vector2(-pad, -pad), new Vector2(w + pad, h + pad));
    const zLow = Math.min(0, toolpath.getBounds().min.z) - 1;
    // Stamping a whole job on the CPU takes many seconds at full size, and holds up all WebGL in the browser meanwhile.
    const largest = softwareRendering(gl.getContext()) ? kSoftwareHeightmap : kMaxHeightmap;
    const px = heightmapSize(footprint, Math.min(largest, gl.capabilities.maxTextureSize));
    return { footprint, zTop, zLow, width: px.width, height: px.height };
  }, [w, h, zTop, toolpath, gl, toolShape]);
  const stamper = useDisposable(
    () => new HeightmapStamper(toolpath, domain, toolShape),
    s => s.dispose(),
    [toolpath, domain, toolShape]
  );
  // The stock after only the selected ops, from fresh stock: where they cut and how deep.
  const mask = useDisposable(
    () => (selected.length ? new HeightmapStamper(onlyOps(toolpath, selected), domain, toolShape) : null),
    m => m?.dispose(),
    [toolpath, domain, toolShape, selected]
  );
  const design = useDisposable(
    () => (compare ? designTexture(compare.board, compare.parts, domain) : null),
    d => d?.dispose(),
    [compare, domain]
  );
  useEffect(() => {
    if (!stamper) return;
    const canvas = gl.domElement;
    const onLost = (e: Event) => {
      e.preventDefault();
    };
    const onRestored = () => {
      stamper.reset();
      mask?.reset();
      if (design) design.needsUpdate = true;
      invalidate();
    };
    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);
    return () => {
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestored);
    };
  }, [gl, stamper, mask, design, invalidate]);
  const maskPlayhead = useMemo(() => ({ index: Math.max(toolpath.pathPoints.length - 1, 0), fraction: 1 }), [toolpath]);
  useFrame(() => {
    if (!active || !stamper) return;
    stamper.update(gl, playhead);
    mask?.update(gl, maskPlayhead);
  });
  // The cut changes while the playhead moves (playing, scrubbing): the coarser grid meanwhile.
  const shown = useRef<Playhead | null>(null);
  const moving = () => {
    const was = shown.current;
    shown.current = playhead;
    return !was || was.index !== playhead.index || was.fraction !== playhead.fraction;
  };

  if (!stamper) return null;

  return (
    <StockMesh
      domain={domain}
      current={stamper.depthTexture}
      mask={mask?.depthTexture ?? null}
      design={design}
      highlight={highlight}
      opacity={opacity}
      moving={moving}
      active={active}
    />
  );
}

function StockMesh({
  domain,
  current,
  mask,
  design,
  highlight,
  opacity,
  moving,
  active,
}: {
  /** The picture changes (besides the camera): draw the coarser grid. */
  moving: () => boolean;
  domain: HeightmapDomain;
  current: Texture;
  mask: Texture | null;
  /** The model's heights (compareMap.ts): colour the cut against them; null for the plain stock colour. */
  design: Texture | null;
  highlight: string;
  opacity: number;
  active: boolean;
}) {
  const invalidate = useThree(s => s.invalidate);
  const { footprint } = domain;
  const sizeX = footprint.max.x - footprint.min.x;
  const sizeY = footprint.max.y - footprint.min.y;
  // About a vertex per heightmap texel, so cut walls are as sharp as the simulation. The bottom is flat: one quad,
  // with holes where the cut goes through (per pixel, from the heightmap).
  const grid = useAdaptiveGrid(domain, moving, active);
  const plane = useDisposable(
    () => new PlaneGeometry(sizeX, sizeY),
    g => g.dispose(),
    [sizeX, sizeY]
  );
  const wall = useDisposable(
    () => wallGeometry(Math.max(domain.width, domain.height)),
    g => g.dispose(),
    [domain.width, domain.height]
  );
  const materials = useDisposable(
    () => {
      const stock = new Color(kStockColor);
      const common = () => ({
        uCurrent: { value: null as Texture | null },
        uZRange: { value: new Vector2() },
        uBottom: { value: 0 },
        uOpacity: { value: 1 },
      });
      const surface = new ShaderMaterial({
        vertexShader: kSurfaceVertex,
        fragmentShader: kSurfaceFragment,
        uniforms: {
          ...common(),
          uMask: { value: null },
          uColor: { value: stock.clone() },
          uHighlight: { value: new Color() },
          uHasOp: { value: false },
          uCompare: { value: false },
          uDesign: { value: null },
          uTexel: { value: new Vector2() },
          uTol: { value: kCompareTolerance },
          uFootprint: { value: [0, 0, 0, 0] },
          uCells: { value: new Vector2() },
        },
        side: DoubleSide,
        // Toolpath lines lie right on the cut floors: push the surface back a little so they win the depth test.
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      const bottomFace = new ShaderMaterial({
        vertexShader: kBottomVertex,
        fragmentShader: kBottomFragment,
        uniforms: { ...common(), uColor: { value: stock.clone().multiplyScalar(0.5) } },
        side: DoubleSide,
      });
      const walls = kWalls.map(
        ({ from, to, shade }) =>
          new ShaderMaterial({
            vertexShader: kWallVertex,
            fragmentShader: kWallFragment,
            uniforms: {
              ...common(),
              uFrom: { value: new Vector2(...from) },
              uTo: { value: new Vector2(...to) },
              uFootprint: { value: [0, 0, 0, 0] },
              uColor: { value: stock.clone().multiplyScalar(shade) },
            },
            side: DoubleSide,
          })
      );
      return { surface, bottomFace, walls, all: [surface, bottomFace, ...walls] };
    },
    m => m.all.forEach(mat => mat.dispose()),
    []
  );

  useEffect(() => {
    if (!materials) return;
    const { surface, walls, all } = materials;
    const seeThrough = opacity < 1;
    for (const m of all) {
      m.uniforms.uCurrent.value = current;
      m.uniforms.uZRange.value.set(domain.zLow, domain.zTop);
      m.uniforms.uBottom.value = 0;
      m.uniforms.uOpacity.value = opacity;
      if (active && m.transparent !== seeThrough) {
        m.transparent = seeThrough;
        m.depthWrite = !seeThrough;
        m.needsUpdate = true;
      }
    }
    surface.uniforms.uMask.value = mask;
    surface.uniforms.uCompare.value = design !== null;
    surface.uniforms.uDesign.value = design;
    surface.uniforms.uTexel.value.set(1 / domain.width, 1 / domain.height);
    surface.uniforms.uHasOp.value = mask !== null;
    surface.uniforms.uHighlight.value.set(highlight);
    for (const m of [surface, ...walls]) m.uniforms.uFootprint.value = [footprint.min.x, footprint.min.y, sizeX, sizeY];
    invalidate();
  }, [materials, current, mask, highlight, opacity, domain, footprint, sizeX, sizeY, design, active, invalidate]);

  if (!grid.geometry || !plane || !wall || !materials) return null;

  const center: [number, number, number] = [(footprint.min.x + footprint.max.x) / 2, (footprint.min.y + footprint.max.y) / 2, 0];
  return (
    <group visible={active}>
      <mesh
        ref={grid.ref}
        geometry={grid.geometry}
        material={materials.surface}
        raycast={() => null}
        frustumCulled={false}
        renderOrder={1}
      />
      <mesh geometry={plane} material={materials.bottomFace} position={center} raycast={() => null} frustumCulled={false} renderOrder={1} />
      {materials.walls.map((m, i) => (
        <mesh key={i} geometry={wall} material={m} raycast={() => null} frustumCulled={false} renderOrder={1} />
      ))}
    </group>
  );
}

/**
 * Cutting moves of `ops`, split at the playhead: the part already cut dim (`doneOpacity`), the part still ahead in `color`. Thin
 * lines; rapids are left out. `onTop` draws them through the stock.
 */
export function SimLines({
  toolpath,
  ops,
  playhead,
  color,
  opacity,
  doneOpacity = opacity * 0.35,
  onTop,
}: {
  toolpath: ParsedToolpath;
  ops: PlanOp[];
  playhead: Playhead;
  color: string;
  opacity: number;
  doneOpacity?: number;
  onTop: boolean;
}) {
  const invalidate = useThree(s => s.invalidate);
  // Moves in path order, with the path index each one ends at, to split at the playhead.
  const lineData = useDisposable(
    () => {
      const points = toolpath.pathPoints;
      const cuts = cutsOf(toolpath, ops);
      const sortedOps = [...ops].sort((a, b) => a.from - b.from);
      let segCount = 0;
      for (const o of sortedOps) {
        for (let i = o.from; i <= o.to; i++) if (cuts(i)) segCount++;
      }
      const pos = new Float32Array(segCount * 6);
      const ends = new Int32Array(segCount);
      let k = 0;
      for (const o of sortedOps)
        for (let i = o.from; i <= o.to; i++) {
          if (!cuts(i)) continue;
          const a = points[i - 1];
          const b = points[i];
          const j = k * 6;
          pos[j] = a.x;
          pos[j + 1] = a.y;
          pos[j + 2] = a.z;
          pos[j + 3] = b.x;
          pos[j + 4] = b.y;
          pos[j + 5] = b.z;
          ends[k] = i;
          k++;
        }
      const geom = new BufferGeometry();
      geom.setAttribute('position', new Float32BufferAttribute(pos, 3));
      const make = () => {
        const l = new LineSegments(geom.clone(), new LineBasicMaterial({ transparent: true }));
        l.frustumCulled = false;
        l.renderOrder = 3;
        return l;
      };
      geom.dispose();
      return { lines: { done: make(), ahead: make() }, ends };
    },
    ({ lines }) => {
      for (const l of [lines.done, lines.ahead]) {
        l.geometry.dispose();
        (l.material as LineBasicMaterial).dispose();
      }
    },
    [toolpath, ops]
  );
  useEffect(() => {
    if (!lineData) return;
    const { lines } = lineData;
    const style = (l: LineSegments, c: string, o: number) => {
      const m = l.material as LineBasicMaterial;
      m.color.set(c);
      m.opacity = o;
      m.depthTest = !onTop;
    };
    style(lines.done, color, doneOpacity);
    style(lines.ahead, color, opacity);
    invalidate();
  }, [lineData, color, opacity, doneOpacity, onTop, invalidate]);
  const lastPlayhead = useRef<{ data: typeof lineData; reached: number } | null>(null);
  useEffect(() => {
    if (!lineData) return;
    const reached = playhead.fraction >= 1 ? playhead.index : playhead.index - 1;
    if (lastPlayhead.current?.data === lineData && lastPlayhead.current.reached === reached) return;
    lastPlayhead.current = { data: lineData, reached };
    const { lines, ends } = lineData;
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ends[mid] <= reached) lo = mid + 1;
      else hi = mid;
    }
    lines.done.geometry.setDrawRange(0, lo * 2);
    lines.ahead.geometry.setDrawRange(lo * 2, (ends.length - lo) * 2);
    invalidate();
  }, [lineData, playhead.index, playhead.fraction, invalidate]);
  if (!lineData) return null;
  return (
    <>
      <primitive object={lineData.lines.done} />
      <primitive object={lineData.lines.ahead} />
    </>
  );
}
