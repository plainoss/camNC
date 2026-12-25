import type { PathD, PathsD } from './geom';

export const kGridGuard = 0.0002;
export const kEpsilon = 1e-9;
/** Plan cell of the sweep index, mm. */
export const kIndexCell = 10;

export type Interval = readonly [number, number];

export interface Sweep {
  fx: number;
  fy: number;
  fz: number;
  tx: number;
  ty: number;
  tz: number;
  /** Original commanded Z, retained with (tx, ty) to anchor continuous cutting motion. */
  oz: number;
  radius: number;
  cutterRadius: number;
}

export interface StockOptions {
  stockTop: number;
  /** Initial material footprint, with holes; omit to conservatively assume material everywhere. */
  footprint?: PathsD;
  /** Maximum circle approximation error, mm. Smaller values give tighter, slower certificates. */
  tolerance?: number;
  /** Reserved deviation of previously cut and proposed paths from the supplied centerlines. */
  pathTolerance?: number;
  /** Deviation at occupied pass endpoints and straight cutting bridges. Defaults to pathTolerance;
   * a tighter value requires a caller that preserves these endpoints through fitting and posting. */
  endpointTolerance?: number;
  /** Reserved Z uncertainty; defaults to pathTolerance. Zero requires independently exact Z motion. */
  verticalTolerance?: number;
}

export interface LinkCertificate {
  clear: boolean;
  reason: 'above-stock' | 'previous-sweep' | 'swept-region' | 'uncleared';
  /** The deepest point is used for the entire link, making sloping links conservative. */
  depthPlane: number;
  /** Conservative area not proved clear; zero for an analytic previous-sweep proof. */
  unclearedArea: number;
}

export interface MoveEngagement {
  length: number;
  /** Upper bounds at the move's deepest plane, not a peak angular engagement estimate. */
  sweptArea: number;
  newArea: number;
  averageWidth: number;
}

export interface PocketTransitionPolicy {
  /** Planned pocket and center corridor, with retained islands represented by its inner boundaries. */
  region: PathsD;
  maximumStepover: number;
  cutFeed: number;
  transitionFeed: number;
  /** Additional radial material retained by roughing transitions. */
  wallAllowance?: number;
  /** Part material containing this pocket; outside it is removable waste for cutting, never proved travel clearance. */
  retainedSolid?: PathsD;
}

export interface CuttingTransitionCertificate {
  allowed: boolean;
  reason: 'bounded-cut' | 'pose-unproven' | 'depth-change' | 'stepover-exceeded' | 'outside-pocket';
  /** Radial penetration from the currently occupied disk, including independent XY endpoint deviations. */
  maximumImmersion: number;
  /** Full-slot translated-disk frontier bound, not an angular engagement estimate. */
  maximumFrontierWidth: number;
  feed: number;
}

export type OpeningGeometry = { material: PathsD; interior: PathsD };
export type Box2D = { x0: number; y0: number; x1: number; y1: number };
export type LoopBox = Box2D & { path: PathD };
