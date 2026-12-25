/**
 * Materials and tab defaults: plain data, importable without the geometry or the CAD kernel (UI thread:
 * '@wbcnc/cam/settings').
 */

/** Default cut-through depth below the stock bottom into the spoilboard, mm. */
export const DEFAULT_CUT_THROUGH = 0.3;

export interface Material {
  name: string;
  /** Stepdown (pockets and outline roughing) as a fraction of the tool diameter. */
  stepdownFactor: number;
  /**
   * Extra depth (mm) added to the default stepdown (e.g. spoilboard cut-through) so a bit can cut stock of its own
   * diameter in one pass, applied only when it does not exceed `maxFactor` × tool diameter.
   */
  stepdownAllowance?: { mm: number; maxFactor: number };
}

export const MATERIALS = {
  // Hardwood: half the diameter keeps small bits (1/8") alive at full feed.
  oak: { name: 'oak', stepdownFactor: 0.5 },
  softwood: {
    name: 'softwood',
    stepdownFactor: 1,
    // Lets a bit (⌀ >= 2 mm) clear stock of its own thickness plus the default cut-through in one pass.
    stepdownAllowance: { mm: DEFAULT_CUT_THROUGH, maxFactor: 0.15 },
  },
  plywood: { name: 'plywood', stepdownFactor: 0.75 },
  mdf: { name: 'mdf', stepdownFactor: 1 },
} satisfies Record<string, Material>;

/** Default stepdown for a bit diameter in a material, including any capped cut-through allowance. */
export function defaultStepdown(material: Material, diameter: number): number {
  const base = material.stepdownFactor * diameter;
  const allowance = material.stepdownAllowance;
  if (allowance && allowance.mm <= allowance.maxFactor * diameter + 1e-9) return base + allowance.mm;
  return base;
}

/** A piece in a through hole's middle up to this long, mm, is sucked up by the vacuum when it comes loose. */
export const kVacuumSlug = 15;

export interface TabSettings {
  /** Above the stock bottom (Z0). */
  height: number;
  /** Length of material left, along the cut. */
  width: number;
  minCount: number;
  /** Target distance between tabs; more tabs on longer outlines. */
  spacing: number;
  /** Ramp angle (degrees, (0, 90]) into and out of each tab plateau. 90 = vertical step. Default 30. */
  rampAngleDeg?: number;
  /** Where exactly (part coordinates, on the outline): placed by the board's tab plan. Default: spread over straight runs. */
  centers?: { x: number; y: number }[];
}

export const DEFAULT_TAB_RAMP_ANGLE_DEG = 30;
export const DEFAULT_TABS: TabSettings = { height: 2, width: 5, minCount: 3, spacing: 250 };
