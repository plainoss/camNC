import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  Box2,
  Camera,
  FloatType,
  Mesh,
  PlaneGeometry,
  RGBAFormat,
  Scene,
  ShaderMaterial,
  Vector2,
  WebGLRenderer,
  WebGLRenderTarget,
} from 'three';
import { loadIntoMachineView } from '@/cam/showOnMachine';
import { onlyOps } from '@/cam/plan3d/planModel';
import { useStore } from '@/store/store';
import { useDepthView } from '@/visualize/depthViewStore';
import { parseGCode } from '../gcodeParsing';
import { HeightmapDomain, HeightmapStamper, kHeightmapChunkSize } from './HeightmapStamper';
import { computeJobTimes, playheadAt } from './jobTimeline';
import { sweptToolDepth, ToolShape } from './toolShapes';

const renderer = new WebGLRenderer({ canvas: document.createElement('canvas') });
afterAll(() => renderer.dispose());

/** Heights (toolpath Z) of the stamper's heightmap, read back through a float render target. */
function readHeights(stamper: HeightmapStamper) {
  const { width, height, zLow, zTop } = stamper.domain;
  const target = new WebGLRenderTarget(width, height, { type: FloatType, format: RGBAFormat });
  const material = new ShaderMaterial({
    uniforms: { uDepth: { value: stamper.depthTexture }, uRange: { value: [zLow, zTop] } },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy * 2.0, 0.0, 1.0); }',
    fragmentShader:
      'uniform sampler2D uDepth; uniform vec2 uRange; varying vec2 vUv; void main() { gl_FragColor = vec4(mix(uRange.x, uRange.y, texture(uDepth, vUv).r)); }',
  });
  const scene = new Scene();
  scene.add(new Mesh(new PlaneGeometry(1, 1), material));
  renderer.setRenderTarget(target);
  renderer.render(scene, new Camera());
  renderer.setRenderTarget(null);
  const pixels = new Float32Array(width * height * 4);
  renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
  target.dispose();
  material.dispose();
  return (x: number, y: number) => pixels[(y * width + x) * 4];
}

function makeStamper(gcode: string, shape: ToolShape) {
  const toolpath = parseGCode(gcode);
  const domain: HeightmapDomain = {
    footprint: new Box2(new Vector2(-10, -10), new Vector2(30, 10)),
    zTop: 0,
    zLow: -11,
    width: 80,
    height: 40,
  };
  return { toolpath, stamper: new HeightmapStamper(toolpath, domain, () => shape) };
}

/** CPU reference: the deepest swept tool depth over all cutting segments up to `end` (exclusive point index). */
function referenceHeight(toolpath: ReturnType<typeof parseGCode>, shape: ToolShape, x: number, y: number, end: number) {
  let z = 0;
  for (let i = 1; i < end; i++) {
    if (toolpath.modals[i]?.motion === 'G0') continue;
    z = Math.min(z, sweptToolDepth(shape, toolpath.pathPoints[i - 1], toolpath.pathPoints[i], x, y, 128));
  }
  return Math.max(z, -11);
}

const kGcode = 'G0 X0 Y0 Z1\nG1 Z-3 F100\nG1 X20 Y5 Z-5 F500\nG0 Z1\nG0 X5 Y-5\nG1 Z-1\nG1 X15 Y-5\n';

describe('HeightmapStamper', () => {
  for (const shape of [
    { kind: 'flat', radius: 3 },
    { kind: 'ball', radius: 3 },
    { kind: 'vbit', radius: 3, halfAngle: 30 },
    { kind: 'roundover', radius: 5, roundoverRadius: 3, tipRadius: 2 },
  ] as ToolShape[]) {
    it(`matches the CPU reference for a ${shape.kind} tool`, () => {
      const { toolpath, stamper } = makeStamper(kGcode, shape);
      stamper.update(renderer, { index: toolpath.pathPoints.length - 1, fraction: 1 });
      const heightAt = readHeights(stamper);
      let maxError = 0;
      // Texel centers: 0.5 mm cells starting at (-10, -10).
      for (let ty = 0; ty < 40; ty += 3) {
        for (let tx = 0; tx < 80; tx += 3) {
          const expected = referenceHeight(toolpath, shape, -10 + (tx + 0.5) * 0.5, -10 + (ty + 0.5) * 0.5, toolpath.pathPoints.length);
          maxError = Math.max(maxError, Math.abs(heightAt(tx, ty) - expected));
        }
      }
      expect(maxError).toBeLessThan(0.05);
      stamper.dispose();
    });
  }

  it('goes back in time by starting over', () => {
    const shape: ToolShape = { kind: 'flat', radius: 3 };
    const { toolpath, stamper } = makeStamper(kGcode, shape);
    const times = computeJobTimes(toolpath);
    const total = times[times.length - 1];
    stamper.update(renderer, playheadAt(times, total));
    const half = playheadAt(times, total / 2);
    stamper.update(renderer, half);
    const heightAt = readHeights(stamper);
    // The second slot (along y = -5) is cut after the first half.
    expect(heightAt(Math.round((10 + 10) / 0.5), Math.round((-5 + 10) / 0.5))).toBeCloseTo(0, 3);
    // The ramp start is cut.
    expect(heightAt(20, 20)).toBeLessThan(-2.9);
    stamper.dispose();
  });

  it('cuts the segment under the playhead while playing forward', () => {
    const shape: ToolShape = { kind: 'flat', radius: 3 };
    // One long cut along X at Z -2.
    const { toolpath, stamper } = makeStamper('G0 X-5 Y0 Z1\nG1 Z-2 F100\nG1 X25 F500\nG0 Z1\n', shape);
    const last = toolpath.pathPoints.length - 2;
    // Playback: first the start of the long cut, then further along it, as consecutive frames do.
    stamper.update(renderer, { index: last, fraction: 0.1 });
    stamper.update(renderer, { index: last, fraction: 0.6 });
    const heightAt = readHeights(stamper);
    // x = 10 (60 % of the way from -5 to 25) is cut, x = 20 is not yet.
    expect(heightAt(Math.round((9 + 10) / 0.5), 20)).toBeCloseTo(-2, 2);
    expect(heightAt(Math.round((20 + 10) / 0.5), 20)).toBeCloseTo(0, 2);
    stamper.dispose();
  });

  it('re-stamps at the same playhead after reset()', () => {
    const shape: ToolShape = { kind: 'flat', radius: 3 };
    const { toolpath, stamper } = makeStamper(kGcode, shape);
    const full = { index: toolpath.pathPoints.length - 1, fraction: 1 };
    stamper.update(renderer, full);

    const renderSpy = vi.spyOn(renderer, 'render');
    try {
      stamper.update(renderer, full);
      expect(renderSpy).not.toHaveBeenCalled();

      stamper.reset();
      stamper.update(renderer, full);
      expect(renderSpy).toHaveBeenCalledTimes(1);
    } finally {
      renderSpy.mockRestore();
    }

    const heightAt = readHeights(stamper);
    let maxError = 0;
    for (let ty = 0; ty < 40; ty += 3) {
      for (let tx = 0; tx < 80; tx += 3) {
        const expected = referenceHeight(toolpath, shape, -10 + (tx + 0.5) * 0.5, -10 + (ty + 0.5) * 0.5, toolpath.pathPoints.length);
        maxError = Math.max(maxError, Math.abs(heightAt(tx, ty) - expected));
      }
    }
    expect(maxError).toBeLessThan(0.05);
    stamper.dispose();
  });

  it('makes dispose() idempotent and turns subsequent update() calls into no-ops', () => {
    const shape: ToolShape = { kind: 'flat', radius: 3 };
    const { toolpath, stamper } = makeStamper(kGcode, shape);
    const renderSpy = vi.spyOn(renderer, 'render');
    try {
      stamper.dispose();
      expect(() => stamper.dispose()).not.toThrow();
      stamper.update(renderer, { index: toolpath.pathPoints.length - 1, fraction: 1 });
      expect(renderSpy).not.toHaveBeenCalled();
    } finally {
      renderSpy.mockRestore();
    }
  });

  it('skips update() while context is lost without advancing done, then stamps when restored', () => {
    const shape: ToolShape = { kind: 'flat', radius: 3 };
    const { toolpath, stamper } = makeStamper(kGcode, shape);
    const full = { index: toolpath.pathPoints.length - 1, fraction: 1 };
    let lost = true;
    const lostSpy = vi.spyOn(renderer.getContext(), 'isContextLost').mockImplementation(() => lost);
    const renderSpy = vi.spyOn(renderer, 'render');
    try {
      stamper.update(renderer, full);
      expect(renderSpy).not.toHaveBeenCalled();

      lost = false;
      stamper.update(renderer, full);
      expect(renderSpy).toHaveBeenCalledTimes(1);
    } finally {
      renderSpy.mockRestore();
      lostSpy.mockRestore();
    }

    const heightAt = readHeights(stamper);
    expect(heightAt(Math.round((10 + 10) / 0.5), Math.round((-5 + 10) / 0.5))).toBeCloseTo(-1, 1);
    stamper.dispose();
  });

  it('matches high-resolution analytic sweptToolDepth across ramps, plunges, tool shapes, and leaves stock untouched at index 0', () => {
    const rampGcode = [
      'G0 X0 Y0 Z1',
      'G1 Z-4 F100', // vertical plunge (len2 === 0)
      'G1 X10 Y2 Z-9 F300', // steep downward ramp
      'G1 X14 Y4 Z-1 F300', // steep upward ramp (|dz| > kL for steep V-bits)
      'G1 X24 Y0 Z-0.5 F400', // shallow upward ramp
      'G1 X24 Y-6 Z-2.5 F400', // downward ramp along Y
      'G1 X12 Y-6 Z-8 F200', // steep downward ramp along X
    ].join('\n');

    const shapes: ToolShape[] = [
      { kind: 'flat', radius: 3 },
      { kind: 'ball', radius: 3 },
      { kind: 'vbit', radius: 3, halfAngle: 15 },
      { kind: 'vbit', radius: 3, halfAngle: 30 },
      { kind: 'vbit', radius: 3, halfAngle: 45 },
      { kind: 'vbit', radius: 3, halfAngle: 60 },
      { kind: 'roundover', radius: 5, roundoverRadius: 3, tipRadius: 2 },
    ];

    for (const shape of shapes) {
      const { toolpath, stamper } = makeStamper(rampGcode, shape);
      // Playhead at index 0, partial fraction must leave stock untouched at zTop (0).
      stamper.update(renderer, { index: 0, fraction: 0.5 });
      const untouchedAt = readHeights(stamper);
      for (let ty = 0; ty < 40; ty += 4) {
        for (let tx = 0; tx < 80; tx += 4) {
          expect(untouchedAt(tx, ty)).toBeCloseTo(0, 4);
        }
      }

      stamper.update(renderer, { index: toolpath.pathPoints.length - 1, fraction: 1 });
      const heightAt = readHeights(stamper);
      let maxError = 0;
      for (let ty = 0; ty < 40; ty += 2) {
        for (let tx = 0; tx < 80; tx += 2) {
          const px = -10 + (tx + 0.5) * 0.5;
          const py = -10 + (ty + 0.5) * 0.5;
          let expected = 0;
          for (let i = 1; i < toolpath.pathPoints.length; i++) {
            if (toolpath.modals[i]?.motion === 'G0') continue;
            expected = Math.min(expected, sweptToolDepth(shape, toolpath.pathPoints[i - 1], toolpath.pathPoints[i], px, py, 128));
          }
          expected = Math.max(expected, -11);
          maxError = Math.max(maxError, Math.abs(heightAt(tx, ty) - expected));
        }
      }
      expect(maxError, `${shape.kind} halfAngle=${shape.halfAngle ?? '-'}`).toBeLessThan(0.05);
      stamper.dispose();
    }
  });

  it('matches full-stamp reference across multi-chunk forward playback, boundaries, partials, and rewind', () => {
    const lines = ['G0 X-8 Y-8 Z1', 'G1 Z-1 F200'];
    const totalSegments = 4600;
    for (let i = 0; i < totalSegments - 1; i++) {
      const x = -6 + ((i * 7) % 32);
      const y = -6 + (Math.floor((i * 7) / 32) % 13);
      const z = -1 - (i % 7) * 0.8;
      lines.push(`G1 X${x.toFixed(2)} Y${y.toFixed(2)} Z${z.toFixed(2)}`);
    }
    const bigGcode = lines.join('\n');
    const shape: ToolShape = { kind: 'ball', radius: 2 };
    const { toolpath, stamper } = makeStamper(bigGcode, shape);
    expect(toolpath.pathPoints.length - 1).toBeGreaterThan(4500);
    expect(Math.ceil((toolpath.pathPoints.length - 1) / kHeightmapChunkSize)).toBeGreaterThanOrEqual(3);

    const expectMatchesFresh = (playhead: { index: number; fraction: number }) => {
      const ref = makeStamper(bigGcode, shape).stamper;
      ref.update(renderer, playhead);
      const actualAt = readHeights(stamper);
      const refAt = readHeights(ref);
      let maxDiff = 0;
      for (let ty = 0; ty < 40; ty += 2) {
        for (let tx = 0; tx < 80; tx += 2) {
          maxDiff = Math.max(maxDiff, Math.abs(actualAt(tx, ty) - refAt(tx, ty)));
        }
      }
      ref.dispose();
      expect(maxDiff).toBeLessThan(1e-3);
    };

    // Forward across 3 chunks with boundary crossings and partial advancement.
    stamper.update(renderer, { index: 1000, fraction: 0.5 });
    stamper.update(renderer, { index: 2048, fraction: 1 });
    stamper.update(renderer, { index: 2500, fraction: 0.4 });
    stamper.update(renderer, { index: 4200, fraction: 0.75 });
    expectMatchesFresh({ index: 4200, fraction: 0.75 });

    // Rewind across chunk boundaries.
    stamper.update(renderer, { index: 1500, fraction: 0.25 });
    expectMatchesFresh({ index: 1500, fraction: 0.25 });
    stamper.dispose();
  });

  it('draws only incremental chunk instances when advancing forward past 4096 segments', () => {
    const lines = ['G0 X0 Y0 Z1', 'G1 Z-2 F200'];
    for (let i = 0; i < 4600; i++) {
      const x = (i % 20) + 1;
      const y = (i % 10) - 5;
      lines.push(`G1 X${x} Y${y} Z-2`);
    }
    const { stamper } = makeStamper(lines.join('\n'), { kind: 'flat', radius: 2 });
    stamper.update(renderer, { index: 4096, fraction: 1 });

    const drawSpy = vi.spyOn(WebGL2RenderingContext.prototype, 'drawElementsInstanced');
    try {
      stamper.update(renderer, { index: 4106, fraction: 1 });
      expect(drawSpy).toHaveBeenCalledTimes(1);
      const instanceCount = drawSpy.mock.calls[0]?.[4];
      expect(instanceCount).toBe(10);
      expect(instanceCount).toBeLessThanOrEqual(kHeightmapChunkSize);

      drawSpy.mockClear();
      stamper.update(renderer, { index: 4116, fraction: 1 });
      expect(drawSpy).toHaveBeenCalledTimes(1);
      expect(drawSpy.mock.calls[0]?.[4]).toBe(20);
      expect(drawSpy.mock.calls[0]?.[4]).toBeLessThanOrEqual(kHeightmapChunkSize);
    } finally {
      drawSpy.mockRestore();
      stamper.dispose();
    }
  });

  it('stamps a constant-Z edge roundover pass as a smooth concave quarter-round bevel', () => {
    const R = 3;
    const tipRadius = 2;
    const shape: ToolShape = { kind: 'roundover', radius: 5, roundoverRadius: R, tipRadius };
    const passGcode = ['G0 X-5 Y0 Z2', 'G1 Z-3 F100', 'G1 X25 Y0 F500', 'G0 Z2'].join('\n');
    const { toolpath, stamper } = makeStamper(passGcode, shape);
    stamper.update(renderer, { index: toolpath.pathPoints.length - 1, fraction: 1 });
    const heightAt = readHeights(stamper);
    let maxError = 0;
    // Domain y runs from -10 to +10 in 0.5 mm cells (ty = 0..39 -> py = -9.75..+9.75).
    const tx = 40; // px = 10.25 (well along the straight pass)
    for (let ty = 20; ty < 36; ty++) {
      const py = -10 + (ty + 0.5) * 0.5;
      const into = py - tipRadius;
      const expected =
        py > shape.radius ? 0 : into <= 0 ? -R : into >= R ? 0 : -R + Math.sqrt(Math.max(0, R * R - (R - into) * (R - into)));
      maxError = Math.max(maxError, Math.abs(heightAt(tx, ty) - expected));
    }
    expect(maxError).toBeLessThan(0.05);
    stamper.dispose();
  });

  it('sets Depth Inspector toolShape to auto on roundover plans and flat on flat-bit plans', () => {
    const prevDepth = useDepthView.getState();
    const prevStore = useStore.getState();
    try {
      const padding = '; '.padEnd(4200, 'x') + '\n';
      loadIntoMachineView(
        {
          gcode: `${padding}( Tools Table:)\n(  T2 D=10 CR=0 ROUNDOVER R=3 TIP=4 - ZMIN=-3 - R3 roundover )\nG21\nG1 X10 F300\n`,
          size: [100, 80, 20],
          bits: [10],
        },
        'roundover-plan.gcode'
      );
      expect(useDepthView.getState().toolShape).toBe('auto');

      loadIntoMachineView(
        {
          gcode: '( Tools Table:)\n(  T1 D=6 CR=0 - ZMIN=-4 - flat end mill )\nG21\nG1 X10 F300\n',
          size: [100, 80, 20],
          bits: [6],
        },
        'flat-plan.gcode'
      );
      expect(useDepthView.getState().toolShape).toBe('flat');
    } finally {
      useDepthView.setState({ zeroAt: prevDepth.zeroAt, toolShape: prevDepth.toolShape });
      useStore.setState({
        toolpath: prevStore.toolpath,
        toolpathName: prevStore.toolpathName,
        stockHeight: prevStore.stockHeight,
        toolDiameter: prevStore.toolDiameter,
      });
    }
  });

  it('matches onlyOps pixel-for-pixel when ranges overlap, touch, are out of order, or span gaps/partials/rewinds', () => {
    const multiGcode = [
      'G0 X-5 Y-6 Z1',
      'G1 Z-2 F200', // pt 2
      'G1 X5 Y-6 F400', // pt 3 (op A)
      'G0 Z1', // pt 4 (gap)
      'G0 X8 Y0', // pt 5 (gap)
      'G1 Z-3 F200', // pt 6 (op B1)
      'G1 X18 Y0 F400', // pt 7 (op B1)
      'G1 X18 Y5 Z-4 F400', // pt 8 (op B2 adjacent)
      'G0 Z1', // pt 9 (gap)
      'G0 X0 Y6', // pt 10 (gap)
      'G1 Z-1.5 F200', // pt 11 (op C)
      'G1 X12 Y6 F400', // pt 12 (op C)
      'G0 Z1', // pt 13
    ].join('\n');
    const shape: ToolShape = { kind: 'flat', radius: 3 };
    const toolpath = parseGCode(multiGcode);
    const domain: HeightmapDomain = {
      footprint: new Box2(new Vector2(-10, -10), new Vector2(30, 10)),
      zTop: 0,
      zLow: -11,
      width: 80,
      height: 40,
    };
    const ops = [
      { from: 11, to: 12 }, // out of order
      { from: 6, to: 7 }, // adjacent to [8..8]
      { from: 6, to: 8 }, // overlaps [6..7]
      { from: 100, to: 120 }, // out of bounds
      { from: 5, to: 4 }, // inverted
    ];
    const ranged = new HeightmapStamper(toolpath, domain, () => shape, ops);
    const refToolpath = onlyOps(toolpath, [
      { from: 6, to: 8 },
      { from: 11, to: 12 },
    ]);
    const ref = new HeightmapStamper(refToolpath, domain, () => shape);

    const expectSamePixels = (playhead: { index: number; fraction: number }) => {
      ranged.update(renderer, playhead);
      ref.update(renderer, playhead);
      const a = readHeights(ranged);
      const b = readHeights(ref);
      let maxDiff = 0;
      for (let ty = 0; ty < 40; ty += 2) {
        for (let tx = 0; tx < 80; tx += 2) {
          maxDiff = Math.max(maxDiff, Math.abs(a(tx, ty) - b(tx, ty)));
        }
      }
      expect(maxDiff).toBeLessThan(1e-3);
    };

    // Outside range (before op B), on partial segment inside op B, in gap between B and C, inside op C, end, then rewind.
    expectSamePixels({ index: 3, fraction: 0.5 });
    expectSamePixels({ index: 7, fraction: 0.4 });
    expectSamePixels({ index: 10, fraction: 0.6 });
    expectSamePixels({ index: 12, fraction: 0.5 });
    expectSamePixels({ index: toolpath.pathPoints.length - 1, fraction: 1 });
    expectSamePixels({ index: 7, fraction: 0.7 });

    // Unchanged playhead and same-gap playhead are no-ops.
    const renderSpy = vi.spyOn(renderer, 'render');
    try {
      ranged.update(renderer, { index: 7, fraction: 0.7 });
      expect(renderSpy).not.toHaveBeenCalled();
      ranged.update(renderer, { index: 9, fraction: 0.2 });
      ranged.update(renderer, { index: 10, fraction: 0.8 });
      expect(renderSpy).toHaveBeenCalledTimes(1);
    } finally {
      renderSpy.mockRestore();
      ranged.dispose();
      ref.dispose();
    }
  });

  it('clears depth to zTop once for empty or rapid-only ranges and skips subsequent no-op updates', () => {
    const toolpath = parseGCode('G0 X0 Y0 Z1\nG0 X10 Y0 Z1\nG1 Z-4 F200\nG1 X20 Y0 F400\n');
    const domain: HeightmapDomain = {
      footprint: new Box2(new Vector2(-10, -10), new Vector2(30, 10)),
      zTop: 0,
      zLow: -11,
      width: 40,
      height: 20,
    };
    for (const ranges of [[], [{ from: 50, to: 60 }]]) {
      const stamper = new HeightmapStamper(toolpath, domain, () => ({ kind: 'flat', radius: 3 }), ranges);
      const clearSpy = vi.spyOn(renderer, 'clear');
      try {
        stamper.update(renderer, { index: toolpath.pathPoints.length - 1, fraction: 1 });
        expect(clearSpy).toHaveBeenCalledTimes(1);
        const heightAt = readHeights(stamper);
        for (let ty = 0; ty < 20; ty += 4) {
          for (let tx = 0; tx < 40; tx += 4) {
            expect(heightAt(tx, ty)).toBeCloseTo(0, 4);
          }
        }
        clearSpy.mockClear();
        stamper.update(renderer, { index: 1, fraction: 0.5 });
        expect(clearSpy).not.toHaveBeenCalled();
      } finally {
        clearSpy.mockRestore();
        stamper.dispose();
      }
    }

    // Rapid-only range: clears once on first update, leaves stock untouched at zTop, and skips unchanged playhead.
    const rapidStamper = new HeightmapStamper(toolpath, domain, () => ({ kind: 'flat', radius: 3 }), [{ from: 1, to: 1 }]);
    const rapidClearSpy = vi.spyOn(renderer, 'clear');
    try {
      const end = { index: toolpath.pathPoints.length - 1, fraction: 1 };
      rapidStamper.update(renderer, end);
      expect(rapidClearSpy).toHaveBeenCalledTimes(1);
      const heightAt = readHeights(rapidStamper);
      for (let ty = 0; ty < 20; ty += 4) {
        for (let tx = 0; tx < 40; tx += 4) {
          expect(heightAt(tx, ty)).toBeCloseTo(0, 4);
        }
      }
      rapidClearSpy.mockClear();
      rapidStamper.update(renderer, end);
      expect(rapidClearSpy).not.toHaveBeenCalled();
    } finally {
      rapidClearSpy.mockRestore();
      rapidStamper.dispose();
    }
  });

  it('packs and draws only the covered range segments on large multi-chunk toolpaths', () => {
    const lines = ['G0 X0 Y0 Z1', 'G1 Z-2 F200'];
    for (let i = 0; i < 4600; i++) {
      lines.push(`G1 X${(i % 20) + 1} Y${(i % 10) - 5} Z-2`);
    }
    const toolpath = parseGCode(lines.join('\n'));
    const domain: HeightmapDomain = {
      footprint: new Box2(new Vector2(-10, -10), new Vector2(30, 10)),
      zTop: 0,
      zLow: -11,
      width: 40,
      height: 20,
    };
    const stamper = new HeightmapStamper(toolpath, domain, () => ({ kind: 'flat', radius: 2 }), [{ from: 4100, to: 4109 }]);
    const drawSpy = vi.spyOn(WebGL2RenderingContext.prototype, 'drawElementsInstanced');
    try {
      stamper.update(renderer, { index: toolpath.pathPoints.length - 1, fraction: 1 });
      expect(drawSpy).toHaveBeenCalledTimes(1);
      expect(drawSpy.mock.calls[0]?.[4]).toBe(10);
    } finally {
      drawSpy.mockRestore();
      stamper.dispose();
    }
  });
});
