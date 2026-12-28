import {
  Box2,
  BufferGeometry,
  Camera,
  DepthTexture,
  DoubleSide,
  Float32BufferAttribute,
  FloatType,
  InstancedBufferAttribute,
  InstancedBufferGeometry,
  LessEqualDepth,
  Mesh,
  RawShaderMaterial,
  GLSL3,
  RedFormat,
  Scene,
  UnsignedByteType,
  WebGLRenderer,
  WebGLRenderTarget,
} from 'three';
import { ParsedToolpath } from '../gcodeParsing';
import { isRapidSegment } from '../depthInspection';
import { Playhead } from './jobTimeline';
import { ToolShape } from './toolShapes';

const kToolKindIds = { flat: 0, ball: 1, vbit: 2, roundover: 3 } as const;
export const kHeightmapChunkSize = 2048;

/** Area and depth range the heightmap covers, in toolpath (work) coordinates. */
export interface HeightmapDomain {
  footprint: Box2;
  /** Stock top. The heightmap starts out at this height. */
  zTop: number;
  /** Lowest representable height, below the stock bottom and the deepest cut. */
  zLow: number;
  width: number;
  height: number;
}

/** Texel size about 0.1 mm for small parts, coarser for large ones so the texture stays within `maxSize`. */
export function heightmapSize(footprint: Box2, maxSize: number, minCell = 0.1) {
  const sizeX = footprint.max.x - footprint.min.x;
  const sizeY = footprint.max.y - footprint.min.y;
  const cell = Math.max(minCell, Math.max(sizeX, sizeY) / maxSize);
  return { width: Math.max(2, Math.ceil(sizeX / cell)), height: Math.max(2, Math.ceil(sizeY / cell)), cell };
}

// Vertex shader: each instance is one segment, drawn as a rectangle that covers everything the tool can touch
// while moving along it. Positions map straight to clip space: X/Y over the footprint, depth from the tool height.
const kStampVertex = /* glsl */ `
  precision highp float;
  in vec2 corner; // x: 0 at the start, 1 at the end; y: -1 / 1 for the two sides
  in vec3 aStart;
  in vec3 aEnd;
  in vec4 aTool; // kind, radius (< 0: skip), param1 (cot / roundoverRadius), param2 (tipRadius)
  uniform vec4 uFootprint; // min x, min y, size x, size y
  uniform float uPad;
  uniform int uFrom;
  flat out vec3 vStart;
  flat out vec3 vEnd;
  flat out vec4 vTool;
  void main() {
    vStart = aStart;
    vEnd = aEnd;
    vTool = aTool;
    if (gl_InstanceID < uFrom || aTool.y < 0.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    vec2 d = aEnd.xy - aStart.xy;
    float len = length(d);
    vec2 dir = len > 1e-6 ? d / len : vec2(1.0, 0.0);
    vec2 normal = vec2(-dir.y, dir.x);
    float r = aTool.y + uPad;
    vec2 xy = mix(aStart.xy, aEnd.xy, corner.x) + dir * (corner.x * 2.0 - 1.0) * r + normal * corner.y * r;
    vec2 ndc = (xy - uFootprint.xy) / uFootprint.zw * 2.0 - 1.0;
    gl_Position = vec4(ndc, 0.0, 1.0);
  }
`;

// Fragment shader: lowest point of the tool over this texel during the move, the same method as `sweptToolDepth`.
const kStampFragment = /* glsl */ `
  precision highp float;
  flat in vec3 vStart;
  flat in vec3 vEnd;
  flat in vec4 vTool;
  uniform vec4 uFootprint; // min x, min y, size x, size y
  uniform vec2 uSize; // width, height in texels
  uniform vec2 uZRange; // low, top
  out vec4 outColor;

  float profile(float d, float r) {
    if (vTool.x < 0.5) return 0.0;
    if (vTool.x < 1.5) return r - sqrt(max(r * r - d * d, 0.0));
    if (vTool.x < 2.5) return d * vTool.z;
    float R = vTool.z;
    float tip = vTool.w;
    if (d <= tip || R <= 0.0) return 0.0;
    float u = d - tip;
    if (u >= R) return R;
    return sqrt(max(R * R - (R - u) * (R - u), 0.0));
  }

  float depthAt(float t, vec2 o, vec2 dxy, float r) {
    float d = min(length(o + t * dxy), r);
    return mix(vStart.z, vEnd.z, t) + profile(d, r);
  }

  void main() {
    float r = vTool.y;
    vec2 fragXY = uFootprint.xy + (gl_FragCoord.xy / uSize) * uFootprint.zw;
    vec2 dxy = vEnd.xy - vStart.xy;
    vec2 o = vStart.xy - fragXY;
    float len2 = dot(dxy, dxy);
    float z;
    if (len2 < 1e-12) {
      float d = length(o);
      if (d > r) discard;
      z = min(vStart.z, vEnd.z) + profile(d, r);
    } else {
      float b = dot(o, dxy) / len2;
      float c = (dot(o, o) - r * r) / len2;
      float disc = b * b - c;
      if (disc < 0.0) discard;
      float s = sqrt(disc);
      float t0 = max(-b - s, 0.0);
      float t1 = min(-b + s, 1.0);
      if (t0 > t1) discard;
      float closest = clamp(-b, t0, t1);
      if (vTool.x < 0.5) {
        z = min(depthAt(t0, o, dxy, r), depthAt(t1, o, dxy, r));
      } else {
        float dz = vEnd.z - vStart.z;
        if (abs(dz) < 1e-6) {
          z = depthAt(closest, o, dxy, r);
        } else if (vTool.x >= 2.5) {
          z = min(depthAt(t0, o, dxy, r), min(depthAt(t1, o, dxy, r), depthAt(closest, o, dxy, r)));
          float perp = o.x * dxy.y - o.y * dxy.x;
          float h2 = (perp * perp) / len2;
          float tip = vTool.w;
          if (tip > 0.0 && h2 < tip * tip) {
            float dt = sqrt((tip * tip - h2) / len2);
            z = min(z, min(depthAt(clamp(-b - dt, t0, t1), o, dxy, r), depthAt(clamp(-b + dt, t0, t1), o, dxy, r)));
          }
          for (int i = 1; i < 24; i++) {
            z = min(z, depthAt(mix(t0, t1, float(i) / 24.0), o, dxy, r));
          }
        } else {
          float perp = o.x * dxy.y - o.y * dxy.x;
          float h2 = (perp * perp) / len2;
          float L = sqrt(len2);
          if (vTool.x < 1.5) {
            float Rh = sqrt(max(r * r - h2, 0.0));
            float tStar = -b - (dz * Rh) / (L * sqrt(len2 + dz * dz));
            z = depthAt(clamp(tStar, t0, t1), o, dxy, r);
          } else {
            float kL = vTool.z * L;
            float tOpt = abs(dz) >= kL
              ? (dz > 0.0 ? t0 : t1)
              : clamp(-b - (sqrt(h2) * dz) / (L * sqrt(max(kL * kL - dz * dz, 1e-12))), t0, t1);
            z = depthAt(tOpt, o, dxy, r);
          }
        }
      }
    }
    gl_FragDepth = clamp((z - uZRange.x) / (uZRange.y - uZRange.x), 0.0, 1.0);
    outColor = vec4(0.0);
  }
`;

function createStampMaterial(domain: HeightmapDomain) {
  const { footprint } = domain;
  const cell = Math.max((footprint.max.x - footprint.min.x) / domain.width, (footprint.max.y - footprint.min.y) / domain.height);
  return new RawShaderMaterial({
    glslVersion: GLSL3,
    vertexShader: kStampVertex,
    fragmentShader: kStampFragment,
    uniforms: {
      uFootprint: {
        value: [footprint.min.x, footprint.min.y, footprint.max.x - footprint.min.x, footprint.max.y - footprint.min.y],
      },
      uSize: { value: [domain.width, domain.height] },
      uPad: { value: cell * 1.5 },
      uFrom: { value: 0 },
      uZRange: { value: [domain.zLow, domain.zTop] },
    },
    depthTest: true,
    depthWrite: true,
    depthFunc: LessEqualDepth,
    colorWrite: false,
    side: DoubleSide,
  });
}

function createQuad<T extends BufferGeometry>(geometry: T): T {
  geometry.setAttribute('corner', new Float32BufferAttribute([0, -1, 1, -1, 1, 1, 0, 1], 2));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  return geometry;
}

interface StampChunk {
  start: number;
  end: number;
  geometry: InstancedBufferGeometry;
  mesh: Mesh;
}

/**
 * Simulated stock as a heightmap on the GPU: a depth texture over the stock footprint that holds the lowest height
 * the tool has reached at each texel. Segments are drawn as swept tool shapes, and the depth test keeps the
 * deepest cut. Moving the playhead forward only draws the new segments; moving it back starts over.
 */
export class HeightmapStamper {
  readonly target: WebGLRenderTarget;
  readonly domain: HeightmapDomain;
  private readonly scene = new Scene();
  private readonly camera = new Camera();
  private readonly material: RawShaderMaterial;
  // Used only for the single chunk where incremental stamping starts mid-chunk (uFrom = from - chunk.start).
  private readonly headMaterial: RawShaderMaterial;
  private readonly chunks: StampChunk[] = [];
  private readonly partial: InstancedBufferGeometry;
  private readonly partialStart: InstancedBufferAttribute;
  private readonly partialEnd: InstancedBufferAttribute;
  private readonly partialTool: InstancedBufferAttribute;
  private readonly partialMesh: Mesh;
  private readonly starts: Float32Array;
  private readonly ends: Float32Array;
  private readonly tools: Float32Array;
  private readonly count: number;
  // Sorted, strictly ascending 1-based path point indices packed into starts/ends/tools when `ranges` is given.
  private readonly segmentPointIndices: Int32Array | null;
  private disposed = false;
  // Segments 0..done-1 are stamped completely, plus `partialFraction` of segment `done`.
  private done = -1;
  private partialFraction = 0;

  constructor(
    toolpath: ParsedToolpath,
    domain: HeightmapDomain,
    toolShapeOf: (tool: number | undefined) => ToolShape,
    ranges?: readonly { from: number; to: number }[]
  ) {
    this.domain = domain;
    const depthTexture = new DepthTexture(domain.width, domain.height, FloatType);
    this.target = new WebGLRenderTarget(domain.width, domain.height, {
      format: RedFormat,
      type: UnsignedByteType,
      depthBuffer: true,
      depthTexture,
    });

    // Instance i is the segment ending at path point p (where p = i + 1 when un-ranged, or segmentPointIndices[i]).
    const points = toolpath.pathPoints;
    const maxPoint = Math.max(points.length - 1, 0);
    if (ranges !== undefined) {
      const merged = normalizeRanges(ranges, maxPoint);
      let count = 0;
      for (const r of merged) count += r.to - r.from + 1;
      this.count = count;
      const pointIndices = new Int32Array(count);
      let k = 0;
      for (const r of merged) for (let p = r.from; p <= r.to; p++) pointIndices[k++] = p;
      this.segmentPointIndices = pointIndices;
    } else {
      this.count = maxPoint;
      this.segmentPointIndices = null;
    }

    this.starts = new Float32Array(this.count * 3);
    this.ends = new Float32Array(this.count * 3);
    this.tools = new Float32Array(this.count * 4);
    const toolValues = new Map<number | undefined, [number, number, number, number]>();
    for (let i = 0; i < this.count; i++) {
      const p = this.segmentPointIndices ? this.segmentPointIndices[i] : i + 1;
      const a = points[p - 1];
      const b = points[p];
      const j = i * 3;
      const tj = i * 4;
      this.starts[j] = a.x;
      this.starts[j + 1] = a.y;
      this.starts[j + 2] = a.z;
      this.ends[j] = b.x;
      this.ends[j + 1] = b.y;
      this.ends[j + 2] = b.z;
      const toolNumber = toolpath.modals[p]?.tool;
      let t = toolValues.get(toolNumber);
      if (!t) {
        t = toolData(toolShapeOf(toolNumber), false);
        toolValues.set(toolNumber, t);
      }
      // Rapids are not stamped: moves before the first position is known (from the assumed origin) and machine
      // coordinate moves (G53, G28) are reported as work coordinate rapids and would cut into the stock.
      const skip = isRapidSegment(toolpath, p);
      this.tools[tj] = t[0];
      this.tools[tj + 1] = skip ? -1 : t[1];
      this.tools[tj + 2] = t[2];
      this.tools[tj + 3] = t[3];
    }

    this.material = createStampMaterial(domain);
    this.headMaterial = createStampMaterial(domain);
    for (let start = 0; start < this.count; start += kHeightmapChunkSize) {
      const end = Math.min(start + kHeightmapChunkSize, this.count);
      const geometry = createQuad(new InstancedBufferGeometry());
      geometry.setAttribute('aStart', new InstancedBufferAttribute(this.starts.subarray(start * 3, end * 3), 3));
      geometry.setAttribute('aEnd', new InstancedBufferAttribute(this.ends.subarray(start * 3, end * 3), 3));
      geometry.setAttribute('aTool', new InstancedBufferAttribute(this.tools.subarray(start * 4, end * 4), 4));
      geometry.instanceCount = 0;
      const mesh = new Mesh(geometry, this.material);
      mesh.frustumCulled = false;
      mesh.visible = false;
      this.scene.add(mesh);
      this.chunks.push({ start, end, geometry, mesh });
    }

    this.partial = createQuad(new InstancedBufferGeometry());
    this.partialStart = new InstancedBufferAttribute(new Float32Array(3), 3);
    this.partialEnd = new InstancedBufferAttribute(new Float32Array(3), 3);
    this.partialTool = new InstancedBufferAttribute(new Float32Array(4), 4);
    this.partial.setAttribute('aStart', this.partialStart);
    this.partial.setAttribute('aEnd', this.partialEnd);
    this.partial.setAttribute('aTool', this.partialTool);
    this.partial.instanceCount = 1;

    this.partialMesh = new Mesh(this.partial, this.material);
    this.partialMesh.frustumCulled = false;
    this.scene.add(this.partialMesh);
  }

  get depthTexture() {
    return this.target.depthTexture!;
  }

  /** Marks the heightmap dirty so the next `update` re-stamps from scratch (e.g. after WebGL context loss). */
  reset(): void {
    this.done = -1;
    this.partialFraction = 0;
  }

  /** Brings the heightmap to the state at `playhead`. */
  update(renderer: WebGLRenderer, { index, fraction }: Playhead) {
    if (this.disposed || renderer.getContext().isContextLost?.()) return;
    if (this.count === 0) {
      // Clear once even when no segments are packed so untouched stock starts at depth 1.0 (zTop), not 0.0.
      if (this.done >= 0) return;
      const previousTarget = renderer.getRenderTarget();
      const autoClear = renderer.autoClear;
      renderer.autoClear = false;
      renderer.setRenderTarget(this.target);
      renderer.clear(false, true, false);
      renderer.setRenderTarget(previousTarget);
      renderer.autoClear = autoClear;
      this.done = 0;
      this.partialFraction = 0;
      return;
    }

    let full: number;
    let partialFraction: number;
    if (this.segmentPointIndices) {
      const pts = this.segmentPointIndices;
      const reached = fraction >= 1 ? index : index - 1;
      let lo = 0;
      let hi = pts.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (pts[mid] <= reached) lo = mid + 1;
        else hi = mid;
      }
      full = lo;
      partialFraction = index > 0 && fraction < 1 && lo < pts.length && pts[lo] === index ? Math.max(0, fraction) : 0;
    } else {
      // Complete segments: instances 0 .. full - 1. At index <= 0 no segment has started yet.
      full = Math.max(0, Math.min(fraction >= 1 ? index : index - 1, this.count));
      partialFraction = index <= 0 || fraction >= 1 ? 0 : Math.max(0, fraction);
    }
    if (full === this.done && partialFraction === this.partialFraction) return;

    const previousTarget = renderer.getRenderTarget();
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(this.target);
    const backwards = full < this.done || (full === this.done && partialFraction < this.partialFraction);
    let from = Math.max(this.done, 0);
    if (this.done < 0 || backwards) {
      renderer.clear(false, true, false);
      from = 0;
    }

    for (const chunk of this.chunks) {
      const end = Math.min(full, chunk.end);
      const visible = end > Math.max(from, chunk.start);
      chunk.mesh.visible = visible;
      if (!visible) continue;
      chunk.geometry.instanceCount = end - chunk.start;
      if (from > chunk.start) {
        this.headMaterial.uniforms.uFrom.value = from - chunk.start;
        chunk.mesh.material = this.headMaterial;
      } else {
        chunk.mesh.material = this.material;
      }
    }
    this.partialMesh.visible = partialFraction > 0 && full < this.count;
    if (this.partialMesh.visible) this.setPartial(full, partialFraction);
    renderer.render(this.scene, this.camera);

    renderer.setRenderTarget(previousTarget);
    renderer.autoClear = autoClear;
    this.done = full;
    this.partialFraction = partialFraction;
  }

  private setPartial(instance: number, fraction: number) {
    const i = instance * 3;
    const ti = instance * 4;
    const start = this.partialStart.array as Float32Array;
    const end = this.partialEnd.array as Float32Array;
    const tool = this.partialTool.array as Float32Array;
    const sx = this.starts[i];
    const sy = this.starts[i + 1];
    const sz = this.starts[i + 2];
    start[0] = sx;
    start[1] = sy;
    start[2] = sz;
    end[0] = sx + (this.ends[i] - sx) * fraction;
    end[1] = sy + (this.ends[i + 1] - sy) * fraction;
    end[2] = sz + (this.ends[i + 2] - sz) * fraction;
    tool[0] = this.tools[ti];
    tool[1] = this.tools[ti + 1];
    tool[2] = this.tools[ti + 2];
    tool[3] = this.tools[ti + 3];
    this.partialStart.needsUpdate = true;
    this.partialEnd.needsUpdate = true;
    this.partialTool.needsUpdate = true;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.target.depthTexture?.dispose();
    this.target.dispose();
    this.material.dispose();
    this.headMaterial.dispose();
    for (const chunk of this.chunks) chunk.geometry.dispose();
    this.partial.dispose();
  }
}

function normalizeRanges(ranges: readonly { from: number; to: number }[], maxPoint: number): { from: number; to: number }[] {
  if (maxPoint < 1 || ranges.length === 0) return [];
  const clamped: { from: number; to: number }[] = [];
  for (const r of ranges) {
    const from = Math.max(1, Math.ceil(r.from));
    const to = Math.min(maxPoint, Math.floor(r.to));
    if (from <= to) clamped.push({ from, to });
  }
  if (clamped.length === 0) return [];
  clamped.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged = [clamped[0]];
  for (let i = 1; i < clamped.length; i++) {
    const prev = merged[merged.length - 1];
    const next = clamped[i];
    if (next.from <= prev.to + 1) prev.to = Math.max(prev.to, next.to);
    else merged.push(next);
  }
  return merged;
}

function toolData(shape: ToolShape, skip: boolean): [number, number, number, number] {
  const radiusOrSkip = skip ? -1 : shape.radius;
  if (shape.kind === 'vbit') {
    const cot = 1 / Math.tan(((shape.halfAngle ?? 45) * Math.PI) / 180);
    return [kToolKindIds.vbit, radiusOrSkip, cot, 0];
  }
  if (shape.kind === 'roundover') {
    const tip = Math.max(0, Math.min(shape.radius, shape.tipRadius ?? 0));
    const roundoverRadius = Math.max(0, Math.min(shape.radius - tip, shape.roundoverRadius ?? 0));
    return [kToolKindIds.roundover, radiusOrSkip, roundoverRadius, tip];
  }
  return [kToolKindIds[shape.kind], radiusOrSkip, 0, 0];
}
