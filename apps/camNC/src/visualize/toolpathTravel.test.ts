import { Box3 } from 'three';
import { describe, expect, it } from 'vitest';
import {
  canFitInMachineBounds,
  centerToolpathOffset,
  checkToolpathBedFit,
  fitToolpathOffsetToBounds,
  getPlacedToolpathBounds,
  hasFiniteXYBounds,
  kTravelTol,
  snapToolpathOffsetToBedOrigin,
  type XYBounds,
} from './toolpathTravel';

const machineBed: XYBounds = {
  min: { x: 0, y: 0 },
  max: { x: 300, y: 200 },
};

const negativeBed: XYBounds = {
  min: { x: -400, y: -300 },
  max: { x: 0, y: 0 },
};

const partBounds: XYBounds = {
  min: { x: 10, y: 20 },
  max: { x: 110, y: 70 },
};

describe('hasFiniteXYBounds', () => {
  it('rejects null, undefined, empty Box3, NaN, Infinity, and inverted bounds', () => {
    expect(hasFiniteXYBounds(null)).toBe(false);
    expect(hasFiniteXYBounds(undefined)).toBe(false);
    expect(hasFiniteXYBounds(new Box3())).toBe(false);
    expect(hasFiniteXYBounds({ min: { x: Number.NaN, y: 0 }, max: { x: 10, y: 10 } })).toBe(false);
    expect(hasFiniteXYBounds({ min: { x: 0, y: 0 }, max: { x: Number.POSITIVE_INFINITY, y: 10 } })).toBe(false);
    expect(hasFiniteXYBounds({ min: { x: 20, y: 0 }, max: { x: 10, y: 10 } })).toBe(false);
    expect(hasFiniteXYBounds({ min: { x: 0, y: 20 }, max: { x: 10, y: 10 } })).toBe(false);
  });

  it('accepts valid finite bounds including zero-size and negative coordinates', () => {
    expect(hasFiniteXYBounds(partBounds)).toBe(true);
    expect(hasFiniteXYBounds(negativeBed)).toBe(true);
    expect(hasFiniteXYBounds({ min: { x: 5, y: -3 }, max: { x: 5, y: -3 } })).toBe(true);
  });
});

describe('getPlacedToolpathBounds', () => {
  it('adds XY offset to local bounds', () => {
    expect(getPlacedToolpathBounds(partBounds, { x: 25, y: -10 })).toEqual({
      minX: 35,
      maxX: 135,
      minY: 10,
      maxY: 60,
    });
  });
});

describe('checkToolpathBedFit', () => {
  it('returns null safely for empty Box3 or non-finite bounds/offset', () => {
    expect(checkToolpathBedFit(new Box3(), { x: 0, y: 0 }, machineBed)).toBeNull();
    expect(checkToolpathBedFit(partBounds, { x: 0, y: 0 }, new Box3())).toBeNull();
    expect(checkToolpathBedFit(partBounds, { x: Number.NaN, y: 0 }, machineBed)).toBeNull();
  });

  it('reports inBounds when placed inside bed and within 0.01 mm tolerance', () => {
    const inside = checkToolpathBedFit(partBounds, { x: 0, y: 0 }, machineBed);
    expect(inside).toEqual({
      inBounds: true,
      overflow: { left: 0, right: 0, bottom: 0, top: 0 },
      maxOverflowMm: 0,
      placed: { minX: 10, maxX: 110, minY: 20, maxY: 70 },
    });

    const justWithinTol = checkToolpathBedFit(partBounds, { x: -10 - kTravelTol / 2, y: 0 }, machineBed);
    expect(justWithinTol?.inBounds).toBe(true);

    const pastTol = checkToolpathBedFit(partBounds, { x: -10 - (kTravelTol + 0.01), y: 0 }, machineBed);
    expect(pastTol?.inBounds).toBe(false);
    expect(pastTol?.overflow.left).toBeCloseTo(kTravelTol + 0.01, 6);
  });

  it('detects overflow across all four edges and computes maxOverflowMm', () => {
    // Left overflow: placed minX = 10 - 25 = -15 => left = 15
    expect(checkToolpathBedFit(partBounds, { x: -25, y: 0 }, machineBed)).toMatchObject({
      inBounds: false,
      overflow: { left: 15, right: 0, bottom: 0, top: 0 },
      maxOverflowMm: 15,
    });

    // Right overflow: placed maxX = 110 + 205 = 315 => right = 15
    expect(checkToolpathBedFit(partBounds, { x: 205, y: 0 }, machineBed)).toMatchObject({
      inBounds: false,
      overflow: { left: 0, right: 15, bottom: 0, top: 0 },
      maxOverflowMm: 15,
    });

    // Bottom overflow: placed minY = 20 - 30 = -10 => bottom = 10
    expect(checkToolpathBedFit(partBounds, { x: 0, y: -30 }, machineBed)).toMatchObject({
      inBounds: false,
      overflow: { left: 0, right: 0, bottom: 10, top: 0 },
      maxOverflowMm: 10,
    });

    // Top overflow: placed maxY = 70 + 155 = 225 => top = 25
    expect(checkToolpathBedFit(partBounds, { x: 0, y: 155 }, machineBed)).toMatchObject({
      inBounds: false,
      overflow: { left: 0, right: 0, bottom: 0, top: 25 },
      maxOverflowMm: 25,
    });

    // Combined left (15) + top (25) => maxOverflowMm = 25
    expect(checkToolpathBedFit(partBounds, { x: -25, y: 155 }, machineBed)).toMatchObject({
      inBounds: false,
      overflow: { left: 15, right: 0, bottom: 0, top: 25 },
      maxOverflowMm: 25,
    });
  });

  it('supports negative machine coordinate bounds', () => {
    const fit = checkToolpathBedFit(partBounds, { x: -350, y: -250 }, negativeBed);
    expect(fit?.inBounds).toBe(true);
    expect(fit?.placed).toEqual({ minX: -340, maxX: -240, minY: -230, maxY: -180 });
  });
});

describe('canFitInMachineBounds', () => {
  it('checks XY spans against machine travel with tolerance', () => {
    expect(canFitInMachineBounds(partBounds, machineBed)).toBe(true);
    expect(canFitInMachineBounds({ min: { x: 0, y: 0 }, max: { x: 300 + kTravelTol, y: 200 } }, machineBed)).toBe(true);
    expect(canFitInMachineBounds({ min: { x: 0, y: 0 }, max: { x: 301, y: 200 } }, machineBed)).toBe(false);
    expect(canFitInMachineBounds({ min: { x: 0, y: 0 }, max: { x: 100, y: 201 } }, machineBed)).toBe(false);
    expect(canFitInMachineBounds(new Box3(), machineBed)).toBe(false);
  });
});

describe('fitToolpathOffsetToBounds & centerToolpathOffset', () => {
  it('returns currentOffset unchanged when bounds are empty/non-finite', () => {
    const offset = { x: 12, y: 34, z: 5.5 };
    expect(fitToolpathOffsetToBounds(new Box3(), offset, machineBed)).toEqual(offset);
  });

  it('nudges only overflowing axes by minimum displacement and preserves Z', () => {
    // Overflow left by 15 (minX = -15 => needs x >= -10) while Y=40 stays valid (placed Y: [60, 110])
    expect(fitToolpathOffsetToBounds(partBounds, { x: -25, y: 40, z: 3.25 }, machineBed)).toEqual({
      x: -10,
      y: 40,
      z: 3.25,
    });

    // Overflow right by 15 (maxX = 315 => needs x <= 190) and top by 25 (maxY = 225 => needs y <= 130)
    expect(fitToolpathOffsetToBounds(partBounds, { x: 205, y: 155, z: -1.5 }, machineBed)).toEqual({
      x: 190,
      y: 130,
      z: -1.5,
    });

    // Already inside bounds -> zero change
    expect(fitToolpathOffsetToBounds(partBounds, { x: 10, y: 10, z: 2 }, machineBed)).toEqual({
      x: 10,
      y: 10,
      z: 2,
    });
  });

  it('centers XY inside machineBounds when oversized and preserves Z', () => {
    const oversized: XYBounds = { min: { x: 0, y: 0 }, max: { x: 400, y: 100 } };
    expect(fitToolpathOffsetToBounds(oversized, { x: 99, y: 99, z: 4.5 }, machineBed)).toEqual({
      x: -50,
      y: 50,
      z: 4.5,
    });

    expect(centerToolpathOffset(partBounds, { z: 7 }, negativeBed)).toEqual({
      x: -260,
      y: -195,
      z: 7,
    });
  });
});

describe('snapToolpathOffsetToBedOrigin', () => {
  it('places bounds.min at machineBounds.min while preserving Z', () => {
    const next = snapToolpathOffsetToBedOrigin(partBounds, { x: 50, y: 80, z: 3.5 }, machineBed);
    expect(next).toEqual({ x: -10, y: -20, z: 3.5 });
    expect(getPlacedToolpathBounds(partBounds, next)).toMatchObject({ minX: 0, minY: 0 });
  });

  it('supports negative machine coordinate origins and preserves Z', () => {
    const next = snapToolpathOffsetToBedOrigin(partBounds, { x: 0, y: 0, z: -2 }, negativeBed);
    expect(next).toEqual({ x: -410, y: -320, z: -2 });
    expect(getPlacedToolpathBounds(partBounds, next)).toMatchObject({ minX: -400, minY: -300 });
  });

  it('falls back safely when bounds or currentOffset contain non-finite values', () => {
    expect(snapToolpathOffsetToBedOrigin(new Box3(), { x: 12, y: 34, z: 5 }, machineBed)).toEqual({
      x: 12,
      y: 34,
      z: 5,
    });
    expect(snapToolpathOffsetToBedOrigin(new Box3(), { x: Number.NaN, y: Number.POSITIVE_INFINITY, z: Number.NaN }, machineBed)).toEqual({
      x: 0,
      y: 0,
      z: 0,
    });
    expect(snapToolpathOffsetToBedOrigin(partBounds, { z: Number.NaN }, machineBed)).toEqual({
      x: -10,
      y: -20,
      z: 0,
    });
  });
});
