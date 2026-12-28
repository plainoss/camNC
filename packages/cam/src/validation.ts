import type { PartFeatures } from './features';
import type { PathD, PathsD } from './geom';
import type { CamSettings, Tool } from './toolpaths';
import { planAccuracy } from './accuracy';

export interface CamInputIssue {
  field: string;
  message: string;
}

/** Invalid cutting data is rejected before geometry algorithms or machine output run. */
export class CamInputError extends Error {
  constructor(readonly issues: CamInputIssue[]) {
    super(issues.map(issue => `${issue.field}: ${issue.message}`).join('; '));
    this.name = 'CamInputError';
  }
}

const fail = (field: string, message: string): never => {
  throw new CamInputError([{ field, message }]);
};

export function finiteValue(field: string, value: number): void {
  if (!Number.isFinite(value)) fail(field, 'must be finite');
}

export function positiveValue(field: string, value: number): void {
  finiteValue(field, value);
  if (value <= 0) fail(field, 'must be greater than zero');
}

function nonnegative(field: string, value: number): void {
  finiteValue(field, value);
  if (value < 0) fail(field, 'must not be negative');
}

export function validateTool(tool: Tool, field = 'tool'): void {
  if (!tool || typeof tool !== 'object') fail(field, 'is required');
  nonnegative(`${field}.number`, tool.number);
  if (!Number.isInteger(tool.number)) fail(`${field}.number`, 'must be an integer');
  positiveValue(`${field}.diameter`, tool.diameter);
  for (const key of [
    'stepdown',
    'feed',
    'plungeFeed',
    'rampFeed',
    'leadFeed',
    'leadOutFeed',
    'finishFeed',
    'reducedFeed',
    'transitionFeed',
    'rpm',
    'stepover',
    'finalFeedFactor',
    'fluteLength',
    'stickout',
    'flutes',
  ] as const)
    if (tool[key] !== undefined) positiveValue(`${field}.${key}`, tool[key]);
  if (tool.flutes !== undefined && !Number.isInteger(tool.flutes)) fail(`${field}.flutes`, 'must be an integer');
  if (tool.shape !== undefined && tool.shape !== 'flat' && tool.shape !== 'v' && tool.shape !== 'roundover' && tool.shape !== 'ball')
    fail(`${field}.shape`, 'must be flat, v, roundover or ball');
  if (tool.shape === 'roundover') {
    if (!(tool.radius! > 0)) fail(`${field}.radius`, 'must be more than 0');
    if (tool.tipDiameter !== undefined && !(tool.tipDiameter >= 0)) fail(`${field}.tipDiameter`, 'must be at least 0');
    if (tool.diameter < 2 * tool.radius! + (tool.tipDiameter ?? 0) - 1e-6)
      fail(`${field}.diameter`, 'must be at least the tip and twice the radius');
  }
  if (tool.shape === 'v') {
    if (tool.angle === undefined || !(tool.angle > 0 && tool.angle < 180)) fail(`${field}.angle`, 'must be between 0 and 180 degrees');
    if (tool.tipDiameter !== undefined && !(tool.tipDiameter >= 0 && tool.tipDiameter < tool.diameter))
      fail(`${field}.tipDiameter`, 'must be at least 0 and smaller than the diameter');
  }
  if (tool.stepover !== undefined && tool.stepover > tool.diameter) fail(`${field}.stepover`, 'must not exceed the tool diameter');
  if (tool.stepover !== undefined && tool.stepover < 0.001) fail(`${field}.stepover`, 'must be at least 0.001 mm');
}

export function validateCamSettings(settings: CamSettings): void {
  if (!Array.isArray(settings.tools) || !settings.tools.length) fail('tools', 'at least one cutting tool is required');
  settings.tools.forEach((tool, i) => validateTool(tool, `tools[${i}]`));
  if (settings.tools.some(tool => tool.shape === 'roundover')) fail('tools', 'roundover bits go in roundoverBits');
  if (settings.roundBall) {
    validateTool(settings.roundBall, 'roundBall');
    if (settings.roundBall.shape !== 'ball') fail('roundBall.shape', 'must be ball');
  }
  settings.roundoverBits?.forEach((tool, i) => {
    validateTool(tool, `roundoverBits[${i}]`);
    if (tool.shape !== 'roundover') fail(`roundoverBits[${i}].shape`, 'must be roundover');
  });
  for (const key of [
    'feed',
    'plungeFeed',
    'stepoverFactor',
    'pocketFinishFeedFactor',
    'finalFeedFactor',
    'safeHeight',
    'retractHeight',
  ] as const)
    positiveValue(key, settings[key]);
  for (const key of [
    'maxStepdown',
    'profileStepdown',
    'profileFinishStepdown',
    'pocketFinishStepdown',
    'rampFeed',
    'leadFeed',
    'leadOutFeed',
    'finishFeed',
    'reducedFeed',
    'transitionFeed',
    'spindleRpm',
    'maxPlanarRemovalRate',
    'minimumCuttingFeed',
  ] as const)
    if (settings[key] !== undefined) positiveValue(key, settings[key]);
  if (settings.minimumCuttingFeed !== undefined && settings.minimumCuttingFeed < 0.001)
    fail('minimumCuttingFeed', 'must be representable at the posted feed precision');
  if (settings.sourceTolerance !== undefined) nonnegative('sourceTolerance', settings.sourceTolerance);
  try {
    planAccuracy(settings.geometryTolerance, settings.sourceTolerance);
  } catch (error) {
    fail('geometryTolerance', error instanceof Error ? error.message : 'invalid accuracy limits');
  }
  if (settings.blankFootprint) validatePaths(settings.blankFootprint, 'blankFootprint');
  positiveValue('material.stepdownFactor', settings.material?.stepdownFactor);
  if (settings.material?.stepdownAllowance) {
    nonnegative('material.stepdownAllowance.mm', settings.material.stepdownAllowance.mm);
    nonnegative('material.stepdownAllowance.maxFactor', settings.material.stepdownAllowance.maxFactor);
  }
  if (settings.stepoverFactor > 1) fail('stepoverFactor', 'must not exceed one tool diameter');
  for (const tool of settings.tools)
    if ((tool.stepover ?? settings.stepoverFactor * tool.diameter) < 0.001)
      fail('stepoverFactor', 'must produce at least 0.001 mm between passes');
  for (const key of ['leaveStock', 'pocketWallAllowance', 'innerCornerRadius'] as const) nonnegative(key, settings[key]);
  if (settings.openWallAllowance !== undefined) nonnegative('openWallAllowance', settings.openWallAllowance);
  if (settings.profileEntry !== undefined && !['plunge', 'ramp'].includes(settings.profileEntry))
    fail('profileEntry', 'must be plunge or ramp');
  if (settings.pocketEntry !== undefined && !['plunge', 'ramp'].includes(settings.pocketEntry))
    fail('pocketEntry', 'must be plunge or ramp');
  if (settings.cornerFeed) {
    for (const key of ['factor', 'minAngleDeg', 'maxRadius', 'distance'] as const)
      positiveValue(`cornerFeed.${key}`, settings.cornerFeed[key]);
    if (settings.cornerFeed.factor > 1) fail('cornerFeed.factor', 'must not exceed one');
    if (settings.cornerFeed.minAngleDeg >= 180) fail('cornerFeed.minAngleDeg', 'must be less than 180 degrees');
  }
  for (const key of ['profileRoughBottom', 'finalZ'] as const) finiteValue(key, settings[key]);
  for (const key of ['stockTop', 'outlineFloor'] as const) if (settings[key] !== undefined) finiteValue(key, settings[key]);
  positiveValue('rampAngleDeg', settings.rampAngleDeg);
  if (settings.rampAngleDeg >= 90) fail('rampAngleDeg', 'must be less than 90 degrees');
  if (settings.safeHeight < settings.retractHeight) fail('safeHeight', 'must be at least retractHeight');
  if (settings.tabs) {
    for (const key of ['height', 'width', 'spacing', 'minCount'] as const) positiveValue(`tabs.${key}`, settings.tabs[key]);
    if (!Number.isInteger(settings.tabs.minCount)) fail('tabs.minCount', 'must be an integer');
    if (settings.tabs.rampAngleDeg !== undefined) {
      positiveValue('tabs.rampAngleDeg', settings.tabs.rampAngleDeg);
      if (settings.tabs.rampAngleDeg > 90) fail('tabs.rampAngleDeg', 'must be at most 90 degrees');
    }
    settings.tabs.centers?.forEach((point, i) => {
      finiteValue(`tabs.centers[${i}].x`, point.x);
      finiteValue(`tabs.centers[${i}].y`, point.y);
    });
  }
}

export function validatePaths(paths: PathsD, field: string): void {
  paths.forEach((path: PathD, i) => {
    if (path.length < 3) fail(`${field}[${i}]`, 'a closed boundary needs at least three points');
    path.forEach((point, j) => {
      finiteValue(`${field}[${i}][${j}].x`, point.x);
      finiteValue(`${field}[${i}][${j}].y`, point.y);
    });
  });
}

export function validateFeatures(features: PartFeatures): void {
  positiveValue('thickness', features.thickness);
  for (const key of ['footprint', 'outlines', 'throughHoles'] as const) validatePaths(features[key], key);
  features.levels.forEach((level, i) => {
    finiteValue(`levels[${i}].z`, level.z);
    validatePaths(level.region, `levels[${i}].region`);
  });
  features.pockets.forEach((pocket, i) => {
    finiteValue(`pockets[${i}].floorZ`, pocket.floorZ);
    if (pocket.floorZ > features.thickness) fail(`pockets[${i}].floorZ`, 'must not be above the part top');
    validatePaths(pocket.region, `pockets[${i}].region`);
    validatePaths(pocket.strictRegion, `pockets[${i}].strictRegion`);
    validatePaths(pocket.above, `pockets[${i}].above`);
  });
  features.terraces?.forEach((terrace, i) => {
    finiteValue(`terraces[${i}].z`, terrace.z);
    if (terrace.z > features.thickness) fail(`terraces[${i}].z`, 'must not be above the part top');
    validatePaths(terrace.strictRegion, `terraces[${i}].strictRegion`);
  });
}

/** A bounded pass count also rejects underflowing increments that cannot make numerical progress. */
export function validateDepthRange(top: number, bottom: number, maxStep: number): void {
  finiteValue('topZ', top);
  finiteValue('floorZ', bottom);
  positiveValue('stepdown', maxStep);
  if (bottom > top) fail('floorZ', 'must not be above the cut top');
  if ((top - bottom) / maxStep > 10_000) fail('stepdown', 'would require more than 10000 depth passes');
}
