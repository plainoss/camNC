export const kTravelTol = 0.01;

export interface XYBounds {
  min: { x: number; y: number };
  max: { x: number; y: number };
}

export interface PlacedBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface TravelOverflow {
  left: number;
  right: number;
  bottom: number;
  top: number;
}

export interface TravelFitResult {
  inBounds: boolean;
  overflow: TravelOverflow;
  maxOverflowMm: number;
  placed: PlacedBounds;
}

export function hasFiniteXYBounds(bounds: XYBounds | null | undefined): bounds is XYBounds {
  if (!bounds?.min || !bounds?.max) return false;
  const { min, max } = bounds;
  return (
    Number.isFinite(min.x) && Number.isFinite(min.y) && Number.isFinite(max.x) && Number.isFinite(max.y) && min.x <= max.x && min.y <= max.y
  );
}

export function getPlacedToolpathBounds(localBounds: XYBounds, offset: { x: number; y: number }): PlacedBounds {
  return {
    minX: localBounds.min.x + offset.x,
    maxX: localBounds.max.x + offset.x,
    minY: localBounds.min.y + offset.y,
    maxY: localBounds.max.y + offset.y,
  };
}

export function checkToolpathBedFit(
  localBounds: XYBounds | null | undefined,
  offset: { x: number; y: number } | null | undefined,
  machineBounds: XYBounds | null | undefined
): TravelFitResult | null {
  if (!hasFiniteXYBounds(localBounds) || !hasFiniteXYBounds(machineBounds)) return null;
  if (!offset || !Number.isFinite(offset.x) || !Number.isFinite(offset.y)) return null;

  const placed = getPlacedToolpathBounds(localBounds, offset);
  const overflow: TravelOverflow = {
    left: Math.max(0, machineBounds.min.x - placed.minX),
    right: Math.max(0, placed.maxX - machineBounds.max.x),
    bottom: Math.max(0, machineBounds.min.y - placed.minY),
    top: Math.max(0, placed.maxY - machineBounds.max.y),
  };
  const maxOverflowMm = Math.max(overflow.left, overflow.right, overflow.bottom, overflow.top);
  return {
    inBounds: maxOverflowMm <= kTravelTol,
    overflow,
    maxOverflowMm,
    placed,
  };
}

export function canFitInMachineBounds(localBounds: XYBounds | null | undefined, machineBounds: XYBounds | null | undefined): boolean {
  if (!hasFiniteXYBounds(localBounds) || !hasFiniteXYBounds(machineBounds)) return false;
  const toolWidth = localBounds.max.x - localBounds.min.x;
  const toolHeight = localBounds.max.y - localBounds.min.y;
  const bedWidth = machineBounds.max.x - machineBounds.min.x;
  const bedHeight = machineBounds.max.y - machineBounds.min.y;
  return toolWidth <= bedWidth + kTravelTol && toolHeight <= bedHeight + kTravelTol;
}

export function centerToolpathOffset(
  localBounds: XYBounds,
  currentOffset: { x?: number; y?: number; z: number },
  machineBounds: XYBounds
): { x: number; y: number; z: number } {
  if (!hasFiniteXYBounds(localBounds) || !hasFiniteXYBounds(machineBounds)) {
    return { x: currentOffset.x ?? 0, y: currentOffset.y ?? 0, z: currentOffset.z };
  }
  const machineCenterX = (machineBounds.min.x + machineBounds.max.x) / 2;
  const machineCenterY = (machineBounds.min.y + machineBounds.max.y) / 2;
  const localCenterX = (localBounds.min.x + localBounds.max.x) / 2;
  const localCenterY = (localBounds.min.y + localBounds.max.y) / 2;
  return {
    x: machineCenterX - localCenterX,
    y: machineCenterY - localCenterY,
    z: currentOffset.z,
  };
}

export function snapToolpathOffsetToBedOrigin(
  localBounds: XYBounds,
  currentOffset: { x?: number; y?: number; z: number },
  machineBounds: XYBounds
): { x: number; y: number; z: number } {
  const safeZ = Number.isFinite(currentOffset.z) ? currentOffset.z : 0;
  if (!hasFiniteXYBounds(localBounds) || !hasFiniteXYBounds(machineBounds)) {
    return {
      x: Number.isFinite(currentOffset.x) ? currentOffset.x! : 0,
      y: Number.isFinite(currentOffset.y) ? currentOffset.y! : 0,
      z: safeZ,
    };
  }
  return {
    x: machineBounds.min.x - localBounds.min.x,
    y: machineBounds.min.y - localBounds.min.y,
    z: safeZ,
  };
}

export function fitToolpathOffsetToBounds(
  localBounds: XYBounds,
  currentOffset: { x: number; y: number; z: number },
  machineBounds: XYBounds
): { x: number; y: number; z: number } {
  if (!hasFiniteXYBounds(localBounds) || !hasFiniteXYBounds(machineBounds)) {
    return { x: currentOffset.x, y: currentOffset.y, z: currentOffset.z };
  }
  if (!canFitInMachineBounds(localBounds, machineBounds)) {
    return centerToolpathOffset(localBounds, currentOffset, machineBounds);
  }

  const minOffsetX = machineBounds.min.x - localBounds.min.x;
  const maxOffsetX = machineBounds.max.x - localBounds.max.x;
  const minOffsetY = machineBounds.min.y - localBounds.min.y;
  const maxOffsetY = machineBounds.max.y - localBounds.max.y;

  const clampAxis = (value: number, min: number, max: number) => {
    if (!Number.isFinite(value) || min > max) return (min + max) / 2;
    return Math.min(Math.max(value, min), max);
  };

  return {
    x: clampAxis(currentOffset.x, minOffsetX, maxOffsetX),
    y: clampAxis(currentOffset.y, minOffsetY, maxOffsetY),
    z: currentOffset.z,
  };
}
