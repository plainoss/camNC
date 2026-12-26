import { useStore, useToolDiameter, useToolpathOpacity } from '@/store/store';
import React from 'react';
import * as THREE from 'three';
import { Vector3 } from 'three';
import { getCutZRange, isRapidSegment } from './depthInspection';
import type { ParsedToolpath } from './gcodeParsing';
import { getPlasmaColor } from './toolpathColors';
import { useCanvasTexture } from './useCanvasTexture';

export const kOutlineColor = 'rgba(0, 0, 0, 0.7)';
export const kRapidColor = 'rgba(241, 245, 249, 0.95)';

const kShadeCount = 100;
const kPlasmaHexPalette: readonly string[] = Array.from(
  { length: kShadeCount },
  (_, idx) => `#${getPlasmaColor(idx / (kShadeCount - 1)).getHexString()}`
);

export interface PreparedToolpath2D {
  pointCount: number;
  validMask: Uint8Array;
  rapidMask: Uint8Array;
  shadeIndices: Uint8Array;
}

export interface DrawToolpath2DParams {
  toolpath: ParsedToolpath;
  toolDiameter: number;
  showRapids?: boolean;
  zRange?: { min: number; max: number };
  prepared?: PreparedToolpath2D;
}

export interface DrawToolpath2DResult {
  strokeCalls: number;
  drawnSegments: number;
}

// eslint-disable-next-line react-refresh/only-export-components -- Pure precomputation exported for direct unit testing.
export function prepareToolpath2D(toolpath: ParsedToolpath, zMin: number, zMax: number): PreparedToolpath2D {
  const points = toolpath.pathPoints;
  const pointCount = points.length;
  const validMask = new Uint8Array(pointCount);
  const rapidMask = new Uint8Array(pointCount);
  const shadeIndices = new Uint8Array(pointCount);

  const hasRange = Number.isFinite(zMin) && Number.isFinite(zMax);
  const zRange = hasRange ? zMax - zMin || 1 : 1;

  for (let i = 1; i < pointCount; i++) {
    const p0 = points[i - 1];
    const p1 = points[i];
    if (
      !Number.isFinite(p0.x) ||
      !Number.isFinite(p0.y) ||
      !Number.isFinite(p0.z) ||
      !Number.isFinite(p1.x) ||
      !Number.isFinite(p1.y) ||
      !Number.isFinite(p1.z)
    ) {
      continue;
    }
    if (p0.x === p1.x && p0.y === p1.y && p0.z === p1.z) continue;

    validMask[i] = 1;
    if (isRapidSegment(toolpath, i)) {
      rapidMask[i] = 1;
    } else {
      const zMid = (p0.z + p1.z) * 0.5;
      const u = hasRange ? Math.min(Math.max((zMid - zMin) / zRange, 0), 1) : 0;
      shadeIndices[i] = Math.min(kShadeCount - 1, Math.max(0, Math.floor(u * (kShadeCount - 1))));
    }
  }

  return { pointCount, validMask, rapidMask, shadeIndices };
}

/**
 * Draw all toolpath cut and rapid segments onto `ctx` using batched paths:
 * 1 cut outline stroke + up to 100 shade-bucketed cut strokes (highest-to-deepest) + 2 coalesced rapid strokes (<= 103 total).
 */
// eslint-disable-next-line react-refresh/only-export-components -- Pure canvas 2D renderer exported for direct unit testing.
export function drawToolpath2D(ctx: CanvasRenderingContext2D, params: DrawToolpath2DParams): DrawToolpath2DResult {
  const { toolpath, toolDiameter, showRapids = true, zRange, prepared } = params;

  // Explicit stroke state reset so prior canvas callers cannot leak dash/cap/join state.
  ctx.setLineDash([]);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (!toolpath || toolpath.pathPoints.length < 2) {
    return { strokeCalls: 0, drawnSegments: 0 };
  }

  const points = toolpath.pathPoints;
  const effectiveZRange = zRange ?? getCutZRange(toolpath);
  const prep =
    prepared && prepared.pointCount === points.length ? prepared : prepareToolpath2D(toolpath, effectiveZRange.min, effectiveZRange.max);

  const buckets: number[][] = Array.from({ length: kShadeCount }, () => []);
  const rapids: number[] = [];
  let cutCount = 0;

  for (let i = 1; i < points.length; i++) {
    if (!prep.validMask[i]) continue;
    const p0 = points[i - 1];
    const p1 = points[i];
    if (!Number.isFinite(p0.x) || !Number.isFinite(p0.y) || !Number.isFinite(p1.x) || !Number.isFinite(p1.y)) continue;

    if (prep.rapidMask[i]) {
      if (showRapids) rapids.push(i);
    } else {
      buckets[prep.shadeIndices[i]].push(i);
      cutCount++;
    }
  }

  const safeDiameter = Number.isFinite(toolDiameter) && toolDiameter > 0 ? toolDiameter : 2;
  const outline = Math.max(safeDiameter * 0.12, 0.3);
  const rapidWidth = Math.max(safeDiameter * 0.18, 0.4);
  const dash = Math.max(safeDiameter * 0.8, 1.5);

  let strokeCalls = 0;
  let drawnSegments = 0;

  if (cutCount > 0) {
    // A thin dark outline below all cuts keeps them readable on light and dark camera images.
    ctx.strokeStyle = kOutlineColor;
    ctx.lineWidth = safeDiameter + 2 * outline;
    ctx.beginPath();
    let prevIdx = -1;
    let prevX = Number.NaN;
    let prevY = Number.NaN;
    for (let i = 1; i < points.length; i++) {
      if (!prep.validMask[i] || prep.rapidMask[i]) continue;
      const p0 = points[i - 1];
      const p1 = points[i];
      if (!Number.isFinite(p0.x) || !Number.isFinite(p0.y) || !Number.isFinite(p1.x) || !Number.isFinite(p1.y)) continue;
      if (i !== prevIdx + 1 || p0.x !== prevX || p0.y !== prevY) {
        ctx.moveTo(p0.x, p0.y);
      }
      ctx.lineTo(p1.x, p1.y);
      prevIdx = i;
      prevX = p1.x;
      prevY = p1.y;
    }
    ctx.stroke();
    strokeCalls++;

    // Cuts are as wide as the tool, drawn highest shade to deepest shade so deepest cuts stay on top.
    ctx.lineWidth = safeDiameter;
    for (let shade = kShadeCount - 1; shade >= 0; shade--) {
      const bucket = buckets[shade];
      if (bucket.length === 0) continue;
      ctx.strokeStyle = kPlasmaHexPalette[shade];
      ctx.beginPath();
      let bucketPrevIdx = -1;
      let bucketPrevX = Number.NaN;
      let bucketPrevY = Number.NaN;
      for (let k = 0; k < bucket.length; k++) {
        const i = bucket[k];
        const p0 = points[i - 1];
        const p1 = points[i];
        if (i !== bucketPrevIdx + 1 || p0.x !== bucketPrevX || p0.y !== bucketPrevY) {
          ctx.moveTo(p0.x, p0.y);
        }
        ctx.lineTo(p1.x, p1.y);
        bucketPrevIdx = i;
        bucketPrevX = p1.x;
        bucketPrevY = p1.y;
        drawnSegments++;
      }
      ctx.stroke();
      strokeCalls++;
    }
  }

  // Rapids remove no material: thin dashed lines on top, coalesced across contiguous rapid runs.
  if (showRapids && rapids.length > 0) {
    const buildRapidPath = () => {
      ctx.beginPath();
      let prevIdx = -1;
      let prevX = Number.NaN;
      let prevY = Number.NaN;
      for (let k = 0; k < rapids.length; k++) {
        const i = rapids[k];
        const p0 = points[i - 1];
        const p1 = points[i];
        if (i !== prevIdx + 1 || p0.x !== prevX || p0.y !== prevY) {
          ctx.moveTo(p0.x, p0.y);
        }
        ctx.lineTo(p1.x, p1.y);
        prevIdx = i;
        prevX = p1.x;
        prevY = p1.y;
      }
    };

    ctx.lineCap = 'butt';
    ctx.setLineDash([dash, dash * 0.7]);

    ctx.strokeStyle = kOutlineColor;
    ctx.lineWidth = rapidWidth + 2 * outline;
    buildRapidPath();
    ctx.stroke();
    strokeCalls++;

    ctx.strokeStyle = kRapidColor;
    ctx.lineWidth = rapidWidth;
    buildRapidPath();
    ctx.stroke();
    strokeCalls++;

    ctx.setLineDash([]);
    drawnSegments += rapids.length;
  }

  return { strokeCalls, drawnSegments };
}

/**
 * Render the tool-path into a plain 2-D <canvas> using the 2-D context.
 * The canvas becomes a `THREE.CanvasTexture` that we map onto a plane.
 * This guarantees exactly one fragment per pixel → no alpha accumulation.
 */
export function ToolpathCanvasPlane({ showRapids = true }: { showRapids?: boolean } = {}) {
  const toolpath = useStore(s => s.toolpath);
  const toolDiameter = useToolDiameter();
  const toolpathOpacity = useToolpathOpacity();

  const bounds = toolpath?.getBounds();

  // Original bounding size (without stroke thickness)
  const origSize = React.useMemo(() => {
    if (!bounds || bounds.isEmpty()) return null;
    const size = new Vector3();
    bounds.getSize(size);
    return size;
  }, [bounds]);

  const hasValidBounds = Boolean(
    toolpath &&
      bounds &&
      !bounds.isEmpty() &&
      origSize &&
      Number.isFinite(origSize.x) &&
      Number.isFinite(origSize.y) &&
      Number.isFinite(bounds.min.x) &&
      Number.isFinite(bounds.min.y)
  );

  // Add a margin equal to half the tool diameter so wide strokes aren't clipped
  const strokeMargin = toolDiameter / 2; // world-units

  const expandedSize = React.useMemo(() => {
    if (!hasValidBounds || !origSize) return null;
    return new Vector3(Math.max(origSize.x + 2 * strokeMargin, 1e-3), Math.max(origSize.y + 2 * strokeMargin, 1e-3), origSize.z);
  }, [hasValidBounds, origSize, strokeMargin]);

  const zRange = React.useMemo(() => (toolpath ? getCutZRange(toolpath) : { min: 0, max: 0 }), [toolpath]);
  const prepared = React.useMemo(
    () => (toolpath ? prepareToolpath2D(toolpath, zRange.min, zRange.max) : null),
    [toolpath, zRange.min, zRange.max]
  );

  const materialRef = React.useRef<THREE.MeshBasicMaterial>(null!);

  const pxPerUnit = expandedSize ? getPxPerUnit(expandedSize) : 1;
  const texWidth = expandedSize ? Math.max(1, Math.ceil(expandedSize.x * pxPerUnit)) : 1;
  const texHeight = expandedSize ? Math.max(1, Math.ceil(expandedSize.y * pxPerUnit)) : 1;
  const { texture, canvas, ctx } = useCanvasTexture(texWidth, texHeight);

  React.useEffect(() => {
    if (!hasValidBounds || !toolpath || !bounds || !expandedSize || !prepared) return;

    // Smoothing & filtering
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.colorSpace = THREE.SRGBColorSpace;
    ctx.imageSmoothingEnabled = true;

    // Clear in identity coordinates so reused canvases clear their entire pixel buffer.
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // World → pixel transform
    const tx = -(bounds.min.x - strokeMargin) * pxPerUnit;
    const ty = expandedSize.y * pxPerUnit + (bounds.min.y - strokeMargin) * pxPerUnit;
    ctx.setTransform(pxPerUnit, 0, 0, -pxPerUnit, tx, ty);

    drawToolpath2D(ctx, {
      toolpath,
      toolDiameter,
      showRapids,
      zRange,
      prepared,
    });

    texture.needsUpdate = true;
  }, [
    hasValidBounds,
    toolpath,
    texture,
    expandedSize,
    toolDiameter,
    bounds,
    strokeMargin,
    pxPerUnit,
    ctx,
    canvas,
    showRapids,
    zRange,
    prepared,
  ]);

  // update material map when texture object changes
  React.useEffect(() => {
    if (materialRef.current) {
      materialRef.current.map = texture;
    }
  }, [texture]);

  if (!hasValidBounds || !bounds || !expandedSize) return null;

  return (
    <mesh
      position={[expandedSize.x / 2 + (bounds.min.x - strokeMargin), expandedSize.y / 2 + (bounds.min.y - strokeMargin), 0]}
      renderOrder={-1}>
      <planeGeometry args={[expandedSize.x, expandedSize.y]} />
      <meshBasicMaterial ref={materialRef} map={texture} transparent opacity={toolpathOpacity} depthWrite={false} />
    </mesh>
  );
}

// Returns pixel density (px/unit) that fits the drawing into MAX_TEX while
// honouring the base supersampling factor.
const MAX_TEX = 16384;
function getPxPerUnit(size: Vector3): number {
  const dpr = window.devicePixelRatio || 1;
  const base = 5 * dpr * 2; // base supersampling
  const limitX = size.x > 0 ? MAX_TEX / size.x : base;
  const limitY = size.y > 0 ? MAX_TEX / size.y : base;
  return Math.max(1, Math.min(base, limitX, limitY));
}
