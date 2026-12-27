import {
  checkGcodeSafety,
  estimateProgramTime,
  LOWRIDER_V4_REFERENCE_PROFILE,
  metrics,
  readGcode,
  type Move,
  type SafetyIssue,
} from '@wbcnc/cam';
import { parseToolInfo, type ToolInfo } from '@wbcnc/cam/gcode';
import { guessZeroAt, kOvercutTolerance, type ZeroAt } from './depthInspection';
import { detectGcodeModes } from './gcodeChecks';
import type { ParsedToolpath } from './gcodeParsing';

export interface ToolpathAuditWarning {
  id: string;
  severity: 'error' | 'warn' | 'info';
  message: string;
}

export interface GcodeSafetyAuditInput {
  gcode: string;
  stockHeight?: number;
  zeroAt?: ZeroAt;
  /** When false, skip spatial/feed checks (`checkGcodeSafety` mm-space/feed rules) while still enforcing `G20`, `G91`, and `line-too-long`. Defaults to `stockHeight !== undefined`. */
  checkMotionSafety?: boolean;
}

export interface ToolpathAudit {
  estimatedSeconds: number;
  motionLowerBoundSeconds: number;
  manualPauseCount: number;
  complete: boolean;
  cutLengthMm: number;
  rapidLengthMm: number;
  plunges: number;
  zLevelsCount: number;
  zeroAt: ZeroAt;
  tools: ToolInfo[];
  warnings: ToolpathAuditWarning[];
}

// Outer key: ParsedToolpath identity; inner key: `${safeStockHeight}:${zeroAtOverride ?? 'auto'}`.
const auditCache = new WeakMap<ParsedToolpath, Map<string, ToolpathAudit | null>>();

function coerceStockHeight(stockHeight: number): number {
  return Number.isFinite(stockHeight) && stockHeight > 0 ? stockHeight : 0;
}

function inferZeroAtFromMoves(moves: Move[], stockHeight: number, tolerance = kOvercutTolerance): ZeroAt {
  let zMin = Infinity;
  let zMax = -Infinity;
  for (const move of moves) {
    if (move.positionKnown === false) continue;
    if (!Number.isFinite(move.from[2]) || !Number.isFinite(move.to[2])) continue;
    zMin = Math.min(zMin, move.from[2], move.to[2]);
    zMax = Math.max(zMax, move.from[2], move.to[2]);
  }
  return stockHeight > 0 && Number.isFinite(zMin) && Number.isFinite(zMax) && zMin >= -tolerance && zMax > stockHeight + 1e-3
    ? 'bottom'
    : 'top';
}

/** Infer Z0 reference (`'top'` or `'bottom'`) directly from raw G-code and stock thickness. */
export function inferZeroAtFromGcode(gcode: string, stockHeight: number): ZeroAt {
  const safeStockHeight = coerceStockHeight(stockHeight);
  if (safeStockHeight <= 0 || typeof gcode !== 'string' || !gcode.trim()) return 'top';
  return inferZeroAtFromMoves(readGcode(gcode), safeStockHeight);
}

function appendGroupedIssues(
  warnings: ToolpathAuditWarning[],
  issues: SafetyIssue[],
  severityForRule: (rule: SafetyIssue['rule']) => ToolpathAuditWarning['severity'] | null
) {
  const counts = new Map<SafetyIssue['rule'], number>();
  const firstByRule = new Map<SafetyIssue['rule'], SafetyIssue>();
  for (const issue of issues) {
    if (severityForRule(issue.rule) === null) continue;
    counts.set(issue.rule, (counts.get(issue.rule) ?? 0) + 1);
    if (!firstByRule.has(issue.rule)) firstByRule.set(issue.rule, issue);
  }
  for (const [rule, first] of firstByRule) {
    const severity = severityForRule(rule);
    if (!severity) continue;
    const extra = (counts.get(rule) ?? 1) - 1;
    warnings.push({
      id: rule,
      severity,
      message: extra > 0 ? `${first.message} (+${extra} more)` : first.message,
    });
  }
}

/**
 * Pure G-code modal/unit/safety audit shared across file loading, live preflight checklist,
 * run-start enforcement, and toolpath inspection. Does not require `ParsedToolpath.getBounds()`.
 */
export function auditGcodeSafety(input: GcodeSafetyAuditInput): ToolpathAuditWarning[] {
  const { gcode } = input;
  if (typeof gcode !== 'string' || !gcode.trim()) return [];

  const modes = detectGcodeModes(gcode);
  const tools = parseToolInfo(gcode);
  const warnings: ToolpathAuditWarning[] = [];

  if (modes.hasG20) {
    warnings.push({
      id: 'inch-units',
      severity: 'error',
      message: 'Program uses inches (G20); camNC expects mm (G21)',
    });
  }
  if (modes.hasG91) {
    warnings.push({
      id: 'incremental-mode',
      severity: 'warn',
      message: 'Program uses incremental mode (G91); inspect moves carefully',
    });
  }

  const toolRadius = (tools[0]?.diameter ?? 3.175) / 2;
  const checkMotionSafety = input.checkMotionSafety ?? input.stockHeight !== undefined;

  if (modes.hasG20 || modes.hasG91 || !checkMotionSafety) {
    // Skip mm/absolute-assumed spatial and feed checks; line length remains controller-enforced.
    const issues = checkGcodeSafety(gcode, {
      stockTop: -1e6,
      size: [1e6, 1e6],
      minZ: -1e6,
      toolRadius,
      margin: 1e6,
    });
    appendGroupedIssues(warnings, issues, rule => (rule === 'line-too-long' ? 'error' : null));
    return warnings;
  }

  const safeStockHeight = coerceStockHeight(input.stockHeight ?? 0);
  const zeroAt = input.zeroAt ?? inferZeroAtFromMoves(readGcode(gcode), safeStockHeight);
  const safetyStockTop = safeStockHeight > 0 ? (zeroAt === 'bottom' ? safeStockHeight : 0) : 0;
  const minZ = safeStockHeight > 0 ? (zeroAt === 'bottom' ? -0.5 : -safeStockHeight - 0.5) : -1e6;
  const issues = checkGcodeSafety(gcode, {
    stockTop: safetyStockTop,
    size: [1e6, 1e6],
    minZ,
    toolRadius,
    margin: 1e6,
  });

  appendGroupedIssues(warnings, issues, rule => {
    if (rule === 'outside-board') return null;
    if (safeStockHeight === 0 && (rule === 'rapid-in-stock' || rule === 'too-deep')) return null;
    if (rule === 'too-deep') return 'warn';
    if (rule === 'unknown-position') return 'warn';
    if (rule === 'spindle-off') return modes.hasSpindleStart ? 'error' : null;
    if (rule === 'rapid-in-stock' || rule === 'bad-feed' || rule === 'line-too-long') return 'error';
    return null;
  });

  return warnings;
}

/**
 * Audit a parsed G-code toolpath for acceleration-aware timing, cut/rapid distances, tool metadata,
 * modal unit/distance hazards, and FluidNC/router safety issues. Cached per `(toolpath, stockHeight, zeroAtOverride)`.
 */
export function auditToolpath(
  toolpath: ParsedToolpath | null | undefined,
  stockHeight: number,
  zeroAtOverride?: ZeroAt | null
): ToolpathAudit | null {
  if (!toolpath || typeof toolpath.gcode !== 'string' || !toolpath.gcode.trim()) return null;

  const safeStockHeight = coerceStockHeight(stockHeight);
  const cacheKey = `${safeStockHeight}:${zeroAtOverride ?? 'auto'}`;
  let byStock = auditCache.get(toolpath);
  const cached = byStock?.get(cacheKey);
  if (cached !== undefined) return cached;

  const gcode = toolpath.gcode;
  const modes = detectGcodeModes(gcode);
  const tools = parseToolInfo(gcode);
  const moves = readGcode(gcode);
  const guessed =
    typeof (toolpath as Partial<ParsedToolpath>).getBounds === 'function'
      ? guessZeroAt(toolpath, safeStockHeight)
      : inferZeroAtFromMoves(moves, safeStockHeight);
  const zeroAt = zeroAtOverride ?? guessed;
  const timing = estimateProgramTime(gcode, LOWRIDER_V4_REFERENCE_PROFILE, { initialWorkPosition: [0, 0, 0] });
  const metricsStockTop = safeStockHeight > 0 && zeroAt === 'bottom' ? safeStockHeight : 0;
  const programMetrics = metrics(moves, metricsStockTop);

  const warnings = auditGcodeSafety({ gcode, stockHeight: safeStockHeight, zeroAt, checkMotionSafety: true });

  if (!modes.hasG20 && !modes.hasG91 && !modes.hasSpindleStart && programMetrics.cutLength > 0) {
    warnings.push({
      id: 'manual-spindle',
      severity: 'info',
      message: 'No M3/M4 spindle command (manual router?)',
    });
  }

  const audit: ToolpathAudit = {
    estimatedSeconds: timing.estimatedAutomaticSeconds,
    motionLowerBoundSeconds: timing.motionLowerBoundSeconds,
    manualPauseCount: timing.manualPauseCount,
    complete: timing.complete,
    cutLengthMm: programMetrics.cutLength,
    rapidLengthMm: programMetrics.rapidLength,
    plunges: programMetrics.plunges,
    zLevelsCount: programMetrics.zLevels.length,
    zeroAt,
    tools,
    warnings,
  };

  if (!byStock) {
    byStock = new Map();
    auditCache.set(toolpath, byStock);
  }
  byStock.set(cacheKey, audit);
  return audit;
}

export function formatAuditDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0s';
  const total = Math.round(seconds);
  if (total === 0) return '<1s';
  if (total < 60) return `${total}s`;
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}h ${mins}m`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}
