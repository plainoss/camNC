import { settled } from '@/test/settled';
import { Canvas } from '@react-three/fiber';
import { cleanup, render } from '@testing-library/react';
import type { Modal } from 'gcode-toolpath';
import { Vector3 } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ParsedToolpath, parseGCode } from './gcodeParsing';
import { drawToolpath2D, kOutlineColor, kRapidColor, ToolpathCanvasPlane } from './ToolpathCanvasPlane';

const store = vi.hoisted(() => ({
  toolpath: null as ParsedToolpath | null,
  toolDiameter: 3,
  toolpathOpacity: 1,
}));

vi.mock('@/store/store', () => ({
  useStore: (selector: (s: typeof store) => unknown) => selector(store),
  useToolDiameter: () => store.toolDiameter,
  useToolpathOpacity: () => store.toolpathOpacity,
}));

afterEach(() => {
  cleanup();
  store.toolpath = null;
  store.toolDiameter = 3;
  store.toolpathOpacity = 1;
});

function buildSyntheticHelicalToolpath(numCuts = 20_500): ParsedToolpath {
  const tp = new ParsedToolpath();
  const g0: Modal = { motion: 'G0', plane: 'G17' };
  const g1: Modal = { motion: 'G1', plane: 'G17' };

  tp.pathPoints.push(new Vector3(0, 0, 5));
  tp.modals.push(g0);

  // Add helical/3D ramp transitions across Z=[-10, 0] interspersed with rapids.
  let cur = new Vector3(0, 0, 5);
  for (let i = 0; i < numCuts; i++) {
    const isRapid = i % 250 === 0;
    const angle = i * 0.05;
    const r = 10 + (i % 50) * 0.5;
    const z = isRapid ? 5 : -10 * (i / numCuts);
    const next = new Vector3(25 + r * Math.cos(angle), 25 + r * Math.sin(angle), z);
    if (!cur.equals(next)) {
      tp.pathPoints.push(next);
      tp.modals.push(isRapid ? g0 : g1);
      cur = next;
    }
  }
  return tp;
}

describe('drawToolpath2D', () => {
  it('batches 20,000+ helical ramp & rapid segments into <= 103 stroke calls with exact outline and rapid colors', () => {
    const tp = buildSyntheticHelicalToolpath(20_500);
    const canvas = document.createElement('canvas');
    canvas.width = 400;
    canvas.height = 400;
    const ctx = canvas.getContext('2d')!;

    // Seed dirty dash state to verify drawToolpath2D resets it cleanly.
    ctx.setLineDash([12, 6]);
    const observedStyles: string[] = [];
    const origStroke = ctx.stroke.bind(ctx);
    const strokeSpy = vi.spyOn(ctx, 'stroke').mockImplementation(() => {
      observedStyles.push(String(ctx.strokeStyle));
      origStroke();
    });

    const t0 = performance.now();
    const res = drawToolpath2D(ctx, {
      toolpath: tp,
      toolDiameter: 3,
      showRapids: true,
    });
    const elapsedMs = performance.now() - t0;

    expect(res.drawnSegments).toBeGreaterThan(20_000);
    expect(res.strokeCalls).toBeLessThanOrEqual(103);
    expect(strokeSpy).toHaveBeenCalledTimes(res.strokeCalls);
    expect(ctx.getLineDash()).toEqual([]);

    // Exact outline & rapid colors are normalized by canvas 2D (rgba(0, 0, 0, 0.7) / rgba(241, 245, 249, 0.95)).
    const normCtx = document.createElement('canvas').getContext('2d')!;
    normCtx.strokeStyle = kOutlineColor;
    const expectedOutline = String(normCtx.strokeStyle);
    normCtx.strokeStyle = kRapidColor;
    const expectedRapid = String(normCtx.strokeStyle);

    expect(observedStyles[0]).toBe(expectedOutline);
    expect(observedStyles.at(-2)).toBe(expectedOutline);
    expect(observedStyles.at(-1)).toBe(expectedRapid);
    expect(elapsedMs).toBeLessThan(2000);

    strokeSpy.mockClear();
    observedStyles.length = 0;
    const noRapidsRes = drawToolpath2D(ctx, {
      toolpath: tp,
      toolDiameter: 3,
      showRapids: false,
    });
    expect(noRapidsRes.strokeCalls).toBe(res.strokeCalls - 2);
    expect(noRapidsRes.drawnSegments).toBeLessThan(res.drawnSegments);
    expect(observedStyles).not.toContain(expectedRapid);
  });

  it('renders non-empty pixels for R-arc toolpaths and skips non-finite segments safely', () => {
    const tp = parseGCode(['G90 G17', 'G0 X0 Y0 Z1', 'G1 Z-1 F200', 'G2 X10 Y0 R4.9999 F400'].join('\n'));
    // Inject a non-finite vertex to confirm drawToolpath2D filters it without throwing or corrupting output.
    tp.pathPoints.push(new Vector3(Number.NaN, 5, -1));
    tp.modals.push({ motion: 'G1', plane: 'G17' });

    const canvas = document.createElement('canvas');
    canvas.width = 200;
    canvas.height = 140;
    const ctx = canvas.getContext('2d')!;

    const pxPerUnit = 10;
    const margin = 3;
    ctx.setTransform(pxPerUnit, 0, 0, -pxPerUnit, margin * pxPerUnit, canvas.height - margin * pxPerUnit);

    const res = drawToolpath2D(ctx, {
      toolpath: tp,
      toolDiameter: 2,
      zRange: { min: -1, max: -1 },
    });
    expect(res.strokeCalls).toBeGreaterThan(0);
    expect(res.strokeCalls).toBeLessThanOrEqual(103);

    // Check pixels around the arc midpoint (5, 5) in world coords -> (x=80, y=60) in canvas pixels.
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let nonEmptyPixels = 0;
    for (let i = 3; i < img.length; i += 4) {
      if (img[i]! > 0) nonEmptyPixels++;
    }
    expect(nonEmptyPixels).toBeGreaterThan(100);

    // Specifically sample near midpoint (5, 5) -> canvas px (5 + 3) * 10 = 80, 140 - (5 + 3) * 10 = 60.
    const midIdx = (60 * canvas.width + 80) * 4;
    expect(img[midIdx + 3]).toBeGreaterThan(0);
  });
});

describe('ToolpathCanvasPlane component', () => {
  it('handles null and empty/comment-only G-code (bounds.isEmpty()) without throwing or invalid geometry', async () => {
    store.toolpath = null;
    const { rerender } = render(
      <Canvas>
        <ToolpathCanvasPlane />
      </Canvas>
    );
    await settled();

    const emptyTp = parseGCode('(comment only)\n\n; another comment\n');
    expect(emptyTp.getBounds().isEmpty()).toBe(true);
    store.toolpath = emptyTp;
    rerender(
      <Canvas>
        <ToolpathCanvasPlane />
      </Canvas>
    );
    await settled();

    // Transition to a valid R-arc toolpath and confirm rendering settles cleanly.
    store.toolpath = parseGCode('G90 G17\nG0 X0 Y0 Z1\nG1 Z-1 F200\nG2 X10 Y0 R4.9999 F400');
    rerender(
      <Canvas>
        <ToolpathCanvasPlane />
      </Canvas>
    );
    await settled();
  });
});
