import { planAccuracy, type PlanAccuracy } from './accuracy';
import { limitRemovalRate } from './engagement';
import type { PathsD } from './geom';
import { StockModel } from './stock';
import { certifyStockLinks } from './stockPlan';
import type { PartCam, Pass } from './toolpaths';

export interface StockSummary {
  certifiedLinks: number;
  cuttingTransitions?: number;
  retractedLinks: number;
  limitedSegments: number;
  maximumPlanarRemovalRate: number;
  axialEntryExceptions: number;
  descendingSegments: number;
  conservativeFrontierSegments?: number;
}

export interface FinalizeSettings {
  feed: number;
  plungeFeed: number;
  stepoverFactor: number;
  geometryTolerance?: number;
  sourceTolerance?: number;
  maxPlanarRemovalRate?: number;
  minimumCuttingFeed?: number;
}

export type FinalizedCam = PartCam & { accuracy: PlanAccuracy; stockSummary: StockSummary; stockFootprint?: PathsD };

const cuttingTransitions = (passes: Pass[]) =>
  passes.filter(
    pass => pass.cuttingTransition && pass.clearLink && pass.pts[0]?.every((value, axis) => value === pass.cuttingTransition!.from[axis])
  ).length;

/** Resolve stock decisions after final ordering. Blank means original material, never the finished silhouette. */
export function finalizePlan(cam: PartCam, settings: FinalizeSettings, blank?: PathsD): FinalizedCam {
  const accuracy = planAccuracy(settings.geometryTolerance, settings.sourceTolerance);
  const pathTolerance = accuracy.budget.fitting + accuracy.budget.outputRounding + accuracy.budget.controllerRounding;
  // The post preserves pass-final XYZ and isolates generated cutting bridges from fitted runs.
  const endpointTolerance = accuracy.budget.outputRounding + accuracy.budget.controllerRounding;
  const stock = new StockModel({
    stockTop: cam.stockTop,
    footprint: blank,
    tolerance: accuracy.budget.offset,
    pathTolerance,
    endpointTolerance,
  });
  const summary: StockSummary = {
    certifiedLinks: 0,
    cuttingTransitions: 0,
    retractedLinks: 0,
    limitedSegments: 0,
    maximumPlanarRemovalRate: 0,
    axialEntryExceptions: 0,
    descendingSegments: 0,
    conservativeFrontierSegments: 0,
  };
  const operations = cam.operations.map(operation => {
    const rate = settings.maxPlanarRemovalRate;
    if (rate !== undefined) {
      // Resolve engaging bridges before limiting their explicit cutting segments, while
      // keeping the limiter's removal history at the start of this operation.
      const checkpoint = stock.checkpoint();
      let prepared: ReturnType<typeof certifyStockLinks>;
      try {
        prepared = certifyStockLinks({ ...cam, operations: [operation] }, { plungeFeed: settings.plungeFeed }, stock);
      } finally {
        stock.rollback(checkpoint);
      }
      const passes = prepared.cam.operations[0]!.passes;
      summary.retractedLinks += prepared.retractedLinks;
      summary.cuttingTransitions = (summary.cuttingTransitions ?? 0) + cuttingTransitions(passes);
      const resolved = limitRemovalRate(passes, operation.tool, stock, {
        maxPlanarRemovalRate: rate,
        minimumFeed: settings.minimumCuttingFeed ?? 1,
        plungeFeed: settings.plungeFeed,
      });
      summary.limitedSegments += resolved.limitedSegments;
      summary.maximumPlanarRemovalRate = Math.max(summary.maximumPlanarRemovalRate, resolved.maximumAreaRate);
      summary.axialEntryExceptions += resolved.axialEntries;
      summary.descendingSegments += resolved.descendingSegments;
      summary.conservativeFrontierSegments = (summary.conservativeFrontierSegments ?? 0) + resolved.conservativeFrontierSegments;
      summary.retractedLinks += resolved.retractedLinks;
      summary.certifiedLinks += resolved.passes.filter((pass, i) => i > 0 && pass.link === 'direct' && pass.clearLink).length;
      return { ...operation, passes: resolved.passes };
    }
    const resolved = certifyStockLinks({ ...cam, operations: [operation] }, { plungeFeed: settings.plungeFeed }, stock);
    const resolvedOperation = resolved.cam.operations[0]!;
    summary.cuttingTransitions = (summary.cuttingTransitions ?? 0) + cuttingTransitions(resolvedOperation.passes);
    summary.certifiedLinks += resolved.certificates.filter(proof => proof.certificate.clear).length;
    summary.retractedLinks += resolved.retractedLinks;
    return resolvedOperation;
  });
  const warnings = [...cam.warnings];
  if (summary.descendingSegments)
    warnings.push(
      `Planar material-rate limits exclude axial removal in ${summary.descendingSegments} descending moves; ramp/plunge feed and stepdown apply separately`
    );
  return {
    ...cam,
    operations,
    warnings: [...new Set(warnings)],
    accuracy,
    stockSummary: summary,
    stockFootprint: blank?.map(path => path.map(point => ({ ...point }))),
  };
}
