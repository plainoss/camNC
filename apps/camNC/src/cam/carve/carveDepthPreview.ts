import { vConeDepth, vSlope, type Tool } from '@wbcnc/cam';
import { distPointSegSq, fastOffset } from '@wbcnc/cam/geom';

export type Loop = { x: number; y: number }[];
export type VBitSpec = Pick<Tool, 'angle' | 'diameter' | 'tipDiameter'>;

export interface CarveDepthReading {
  depthMm: number;
  widthMm: number;
  flatBottom: boolean;
}

export interface VCarveMetrics {
  cap: number;
  slope: number;
  tipR: number;
  rCap: number;
}

export function vCarveMetrics(vBit: VBitSpec, maxDepth: number): VCarveMetrics {
  const slope = vSlope(vBit);
  const cap = Math.min(maxDepth, vConeDepth(vBit));
  const tipR = (vBit.tipDiameter ?? 0) / 2;
  const rCap = slope > 0 ? tipR + cap / slope : 0;
  return { cap, slope, tipR, rCap };
}

/**
 * Interior flat-bottom loops where the stroke's half-width exceeds `rCap`, matching `vcarve.ts`.
 */
export function carveFlatBottoms(region: readonly Loop[], vBit: VBitSpec, maxDepth: number): Loop[] {
  const { cap, rCap } = vCarveMetrics(vBit, maxDepth);
  if (!region.length || !Number.isFinite(cap) || cap <= 0 || !Number.isFinite(rCap) || rCap <= 0) return [];
  return fastOffset(region as Loop[], -rCap, Math.max(0.02, rCap * 0.01));
}

interface LoopBox {
  loop: Loop;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  boxDistSq: number;
}

/**
 * Depth, stroke width, and flat-bottom status at `point` inside a nonzero-filled carving region.
 * Returns `null` when `point` is outside the carved region (or inside a hole) or `cap <= 0`.
 */
export function carveDepthAt(
  region: readonly Loop[],
  vBit: VBitSpec,
  maxDepth: number,
  point: { x: number; y: number }
): CarveDepthReading | null {
  const { cap, slope, tipR } = vCarveMetrics(vBit, maxDepth);
  if (!region.length || !Number.isFinite(cap) || cap <= 0 || !Number.isFinite(slope) || slope <= 0) return null;

  const px = point.x;
  const py = point.y;
  const boxes: LoopBox[] = [];
  let winding = 0;

  for (let li = 0; li < region.length; li++) {
    const loop = region[li]!;
    const n = loop.length;
    if (n < 3) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const p = loop[i]!;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }

    if (px <= maxX && py >= minY && py <= maxY) {
      for (let i = 0; i < n; i++) {
        const a = loop[i]!;
        const b = loop[i + 1 < n ? i + 1 : 0]!;
        if (a.y <= py) {
          if (b.y > py && (b.x - a.x) * (py - a.y) - (px - a.x) * (b.y - a.y) > 0) winding++;
        } else {
          if (b.y <= py && (b.x - a.x) * (py - a.y) - (px - a.x) * (b.y - a.y) < 0) winding--;
        }
      }
    }

    const dx = px < minX ? minX - px : px > maxX ? px - maxX : 0;
    const dy = py < minY ? minY - py : py > maxY ? py - maxY : 0;
    boxes.push({ loop, minX, minY, maxX, maxY, boxDistSq: dx * dx + dy * dy });
  }

  if (winding === 0) return null;

  let bestDistSq = Infinity;
  // Evaluate containing AABBs first so `bestDistSq` tightens before checking distant loops.
  for (let pass = 0; pass < 2; pass++) {
    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi]!;
      if (pass === 0 ? box.boxDistSq !== 0 : box.boxDistSq === 0 || box.boxDistSq >= bestDistSq) continue;
      const { loop } = box;
      const n = loop.length;
      for (let i = 0; i < n; i++) {
        const a = loop[i]!;
        const b = loop[i + 1 < n ? i + 1 : 0]!;
        const d2 = distPointSegSq(px, py, a.x, a.y, b.x, b.y);
        if (d2 < bestDistSq) bestDistSq = d2;
      }
    }
  }

  if (!Number.isFinite(bestDistSq)) return null;
  const d = Math.sqrt(bestDistSq);
  const widthMm = 2 * d;
  const coneDepth = Math.max(0, d - tipR) * slope;
  const depthMm = Math.min(cap, coneDepth);
  const flatBottom = coneDepth >= cap - 1e-4;
  return { depthMm, widthMm, flatBottom };
}
