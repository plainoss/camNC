import { CAD_MIN_THICKNESS } from '@wbcnc/cad';

type Vec = [number, number, number];

export interface ExtrudeDepthView {
  partId: string;
  origin: Vec;
  direction: Vec;
  depth: number;
  /** Symmetric depth measures both halves; the positive handle moves only one half. */
  factor: number;
  editable: boolean;
}

export interface ExtrudeDepthControl extends ExtrudeDepthView {
  dragging: boolean;
  onStart: () => void;
  onPreview: (depth: number) => void;
  onFinish: (depth: number) => void;
  onCancel: () => void;
}

export const clampExtrudeDepth = (depth: number) => Math.round(Math.max(CAD_MIN_THICKNESS, depth) * 10) / 10;

/** Closest distance along an arbitrary extrusion axis; no unstable division when looking straight along it. */
export function distanceAlongAxis(rayOrigin: Vec, rayDirection: Vec, origin: Vec, direction: Vec): number | null {
  const dot = (a: Vec, b: Vec) => a.reduce((sum, value, axis) => sum + value * b[axis]!, 0);
  const parallel = dot(rayDirection, direction),
    denominator = 1 - parallel * parallel;
  if (denominator < 1e-4) return null;
  const relative = rayOrigin.map((value, axis) => value - origin[axis]!) as Vec;
  return (dot(relative, direction) - parallel * dot(relative, rayDirection)) / denominator;
}
