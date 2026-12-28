export { loadStep, detectFlat, flipPart, flatMatrix, groupIdentical, analyzeFaces, kMaxSlopedShare } from './import';
export type { StepBody, FlatPart, LoadStepOptions } from './import';
export { maxOf, minOf } from './geom';
export { extractFeatures } from './features';
export type { PartFeatures, PartRound, PocketFeature, Level } from './features';
export { kTerraceStep, type SlopeTerrace } from './slopeTerraces';
export { ballRoundOperation, roundoverBitFor, roundoverOperation } from './roundoverOperation';
export { cutsMeet, featuresFromCuts, flippedProfile, profileFeatures } from './cutFeatures';
export { union as unionPaths, intersect as intersectPaths } from './geom';
export type { FlatCut, FlatProfile, HoleSource, SidedCut } from './cutFeatures';
export {
  camPart,
  pocketOperation,
  profileOperation,
  placeTabs,
  DEFAULT_CUT_THROUGH,
  DEFAULT_SETTINGS,
  DEFAULT_TABS,
  DEFAULT_TAB_RAMP_ANGLE_DEG,
  DEFAULT_TOOL,
  defaultStepdown,
  stepdownFor,
  MATERIALS,
} from './toolpaths';
export type {
  CamSettings,
  Tool,
  Material,
  TabSettings,
  Operation,
  Pass,
  PartCam,
  HoleMiddle,
  HoleChoice,
  OutlineNotches,
} from './toolpaths';
export { describeOutlineNotches } from './outlineNotchNote';
export { MOTION_ROLES, applyFeedPolicy } from './motion';
export type { MotionRole, CornerFeedSettings, MotionPath, FeedPolicy } from './motion';
export { CamInputError, validateCamSettings, validateFeatures } from './validation';
export type { CamInputIssue } from './validation';
export { samePhysicalTool, toolIdentityKey, toolProgramKey } from './toolIdentity';
export { toGcode, postProgram, fitArcs, FLUIDNC_POST_PROFILE, validateFluidNCOutput } from './gcode';
export { pauseMarker, parsePauseMarker } from './pauseMarker';
export type { GcodeOptions, SpindleSwitch, FluidNCPostProfile, PostedProgram } from './gcode';
export type { PauseMarker } from './pauseMarker';
export { readGcode, metrics } from './analyze';
export type { Move, Metrics, ReadGcodeOptions } from './analyze';
export { estimateProgramTime, LOWRIDER_V4_REFERENCE_PROFILE } from './timing';
export type { MachineTimingProfile, ProgramTimingOptions, ProgramTimeEstimate } from './timing';
export { accuracyBudget, planAccuracy, checkAccuracyBudget } from './accuracy';
export type { AccuracyBudget, PlanAccuracy } from './accuracy';
export { StockModel, sweptCapsule } from './stock';
export type { StockOptions, LinkCertificate, MoveEngagement, PocketTransitionPolicy, CuttingTransitionCertificate } from './stock';
export { certifyStockLinks } from './stockPlan';
export type { StockPlanOptions, StockPlanResult } from './stockPlan';
export { finalizePlan } from './finalizePlan';
export type { FinalizeSettings, FinalizedCam, StockSummary } from './finalizePlan';
export { limitRemovalRate } from './engagement';
export type { RemovalRateOptions, RemovalRateResult } from './engagement';
export { loadStl } from './stl';
export { summarizePart } from './summary';
export type { FeatureChip, PartSummary } from './summary';
export { parseFusionToolLibrary } from './tools';
export { selectToolPreset } from './tools';
export type { LibraryTool, ToolCuttingPreset, ToolLibraryImportOptions } from './tools';
export { summarizeSetup, setupSheet, machiningRecord, planFingerprint, operationBounds } from './setupSummary';
export type { SetupSummary, SetupSummaryOptions, SetupPostSettings, ProgramBounds, MachiningRecord } from './setupSummary';
export { programStatistics } from './programStatistics';
export type { ProgramStatistics } from './programStatistics';
export { checkGcodeSafety, checkProgramSafety, kMaxFeed } from './safety';
export type { SafetyIssue, SafetyLimits } from './safety';
export {
  nestPolygons,
  nestRects,
  normalizeAngleDeg,
  partRotated,
  placedSize,
  polyNetArea,
  rotatedBox,
  toPlacementFields,
} from './nest';
export type {
  NestItem,
  NestOptions,
  NestResult,
  Placement,
  Poly2D,
  PolyNestItem,
  PolyNestOptions,
  Rect,
  RotationPolicy,
} from './nest';
export { holdCheck, holdTimeline } from './hold';
export {
  heldByPoints,
  holdClashes,
  holdHeight,
  pathClearance,
  nutReaches,
  kDefaultStickout,
  kHoldDefaults,
  kHoldHeights,
  kClampWidth,
  holdBox,
  holdDist,
  edgeDir,
  snapClamp,
} from './holdPoints';
export type { HoldPoint, HoldKind } from './holdPoints';
export { boardToPart, planTabs, freePartsProgram, kDefaultSkin } from './tabPlan';
export type { PartHolding } from './tabPlan';
export {
  clampPlay,
  defaultHolds,
  edgeBands,
  fewerHolds,
  fixtureBox,
  fixtureFree,
  fixturesAround,
  largestOffcut,
  moreHolds,
  screwPlay,
  settle,
  snapScrew,
  suggestHolds,
  suggestHoldsGrowing,
  workBox,
} from './settle';
export type { BoardSide, EdgeFit, Fixture, SettleBoard, SettlePart, Settled, Spots } from './settle';
export { sideBSpec, sideBTransform, dowelClearance, dowelProblem, dowelSpots, dowelOperations } from './flip';
export type { FlipRegistration, DowelSpec, TurnedOver } from './flip';
export type { HoldOptions, PartHold, TabHold, HoldEvent } from './hold';
export type { OnProgress } from './progress';
export {
  camBoard,
  boardBits,
  boardToolKeys,
  holdOptionsOf,
  holdsOnParts,
  jobHoldClashes,
  orderBoardQueue,
  partPolygonToBoard,
  partToBoard,
  releasesAtEnd,
  rotateAboutOrigin,
  splitByBit,
  usesTabs,
} from './board';
export type { BoardNestOptions, BoardPart, BoardShapeInput, BoardSpec, HoldDown } from './board';
export { carvingOperations, kVCarveStep, vConeDepth, vSlope } from './vcarve';
export type { BoardCarving } from './vcarve';
export { tabRemovalProgram } from './tabRemoval';
export type { TabStop } from './tabRemoval';
export { planBoard } from './plan';
export type { BoardPartSource, BoardRequest, OpSummary, PlanResult, ReleaseProgram } from './plan';
export { cutoutPastBoard, cutoutSilhouette } from './cutout';
export { simplifyLoop } from './simplifyLoop';
export type { BoardCutout, CutoutShape } from './cutout';
export { partBrep, brepProblems } from './step/brep';
export { slantedBrep } from './step/slant';
export { roundMover, roundOver, roundSlices, type MeshRound } from './roundOver';
export { withDrillTips, tipLength, type DrillTip } from './drillTips';
export {
  convexSolid,
  revolvedSolid,
  type RevolveAxis,
  loadSolidKernel,
  solidKernel,
  slantedExtrude,
  trimmedSolid,
  subtractedSolid,
  unitedSolid,
  intersectedSolid,
  solidVolume,
  type SolidMesh,
} from './solid/kernel';
export { meshBrep } from './step/meshBrep';
export type { Brep } from './step/brep';
export { writeStep } from './step/writer';
export type { StepLengthUnit, StepOptions, StepProduct } from './step/writer';
