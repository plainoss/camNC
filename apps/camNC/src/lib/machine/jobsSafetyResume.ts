import { getCncApi } from '@/lib/fluidnc/machine';
import type { ZeroAt } from '@/visualize/depthInspection';
import { detectGcodeModes } from '@/visualize/gcodeChecks';
import { auditGcodeSafety, inferZeroAtFromGcode, type ToolpathAuditWarning } from '@/visualize/toolpathAudit';
import { kMaxFeed, readGcode } from '@wbcnc/cam';
import { toast } from '@wbcnc/ui/components/sonner';
import type { InterruptedJob } from './jobRecovery';
import type { Macro } from './macros';
import { buildResumeProgram, parseProgram, programBounds, type GcodeLine, type ResumeProgram } from './resume';
import { checkTravel } from './workflow';

export function errorText(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

/** Reject programs with blocking safety/unit errors (e.g., G20 inches, rapid inside stock, bad feed, line too long) before upload/run. */
export function assertProgramSafety(gcode: string, stockHeight = 0, zeroAt?: ZeroAt): void {
  const errors = auditGcodeSafety({
    gcode,
    stockHeight: stockHeight ?? 0,
    zeroAt,
    checkMotionSafety: true,
  }).filter(w => w.severity === 'error');
  if (errors.length > 0) {
    throw new Error(`Cannot run program: ${errors.map(e => e.message).join('; ')}`);
  }
}

/** Machine Z to retract to before moving over the restart point: just below the top of the Z travel. */
export function resumeSafeZ() {
  const api = getCncApi();
  const z = api.travel.value?.z;
  return z ? z.max - 1 : (api.status.value?.mpos.z ?? null);
}

const fmtSafetyCoord = (n: number) => (Math.abs(n) < 1e-9 ? '0' : n.toFixed(4).replace(/\.?0+$/, ''));

function mergeSafetyWarnings(...lists: ToolpathAuditWarning[][]): ToolpathAuditWarning[] {
  const rank = { error: 2, warn: 1, info: 0 } as const;
  const byId = new Map<string, ToolpathAuditWarning>();
  for (const list of lists) {
    for (const w of list) {
      const existing = byId.get(w.id);
      if (!existing || rank[w.severity] > rank[existing.severity]) byId.set(w.id, w);
    }
  }
  return [...byId.values()];
}

function preamblePlungeFeed(resume: ResumeProgram): number | null {
  const preamble = resume.gcode.split('\n').slice(0, resume.preambleLines);
  for (const raw of preamble) {
    const line = raw
      .replace(/\(.*?\)|;.*$/g, '')
      .trim()
      .toUpperCase();
    if (!/\bG1\b/.test(line) || !/\bZ[-+\d.]/.test(line)) continue;
    const fMatch = /\bF([-+]?(?:\d+\.?\d*|\.\d+))/.exec(line);
    if (fMatch) return Number(fMatch[1]);
  }
  return null;
}

/**
 * Audit a resumed program safely without false `unknown-position` or deep-pass `approachZ` `rapid-in-stock`
 * warnings: checks every line of `resume.gcode` for line-length/modal hazards, checks the resume preamble's
 * own plunge feed/spindle/Z bounds, and audits the state-primed continuation slice with motion safety enabled.
 */
export function auditResumeProgramSafety(
  job: InterruptedJob,
  resume: ResumeProgram,
  zeroAt?: ZeroAt,
  targetLine?: GcodeLine
): ToolpathAuditWarning[] {
  const safeStockHeight = Number.isFinite(job.record.stockHeight) && job.record.stockHeight > 0 ? job.record.stockHeight : 0;
  const resolvedZeroAt = safeStockHeight > 0 ? (zeroAt ?? inferZeroAtFromGcode(job.record.gcode, safeStockHeight)) : undefined;

  // 1. Check full resume program (preamble + continuation) for line-too-long, G20, and G91.
  const fullLineIssues = auditGcodeSafety({
    gcode: resume.gcode,
    stockHeight: safeStockHeight,
    zeroAt: resolvedZeroAt,
    checkMotionSafety: false,
  });

  const state = targetLine?.before ?? parseProgram(resume.gcode).lines[resume.preambleLines]?.before;
  const fullModes = detectGcodeModes(resume.gcode);
  const originalModes = detectGcodeModes(job.record.gcode);
  const safetyStockTop = safeStockHeight > 0 ? (resolvedZeroAt === 'bottom' ? safeStockHeight : 0) : 0;
  const minZ = safeStockHeight > 0 ? (resolvedZeroAt === 'bottom' ? -0.5 : -safeStockHeight - 0.5) : -1e6;

  const preambleIssues: ToolpathAuditWarning[] = [];
  if (!fullModes.hasG20 && !fullModes.hasG91) {
    const plungeFeed = preamblePlungeFeed(resume);
    if (plungeFeed !== null && (!Number.isFinite(plungeFeed) || plungeFeed <= 0 || plungeFeed > kMaxFeed)) {
      preambleIssues.push({
        id: 'bad-feed',
        severity: 'error',
        message: plungeFeed > 0 ? `feed F${plungeFeed} is above the limit of ${kMaxFeed} mm/min` : 'resume plunge move has no feed',
      });
    }
    if (safeStockHeight > 0 && resume.start.z < minZ - 1e-3) {
      preambleIssues.push({
        id: 'too-deep',
        severity: 'warn',
        message: `move to Z${+resume.start.z.toFixed(3)} is below ${minZ}`,
      });
    }
    if (
      safeStockHeight > 0 &&
      originalModes.hasSpindleStart &&
      resume.start.z < safetyStockTop &&
      (!state || state.spindle === 'M5' || state.speed === 0)
    ) {
      preambleIssues.push({
        id: 'spindle-off',
        severity: 'error',
        message: `cutting move to (${fmtSafetyCoord(resume.start.x)}, ${fmtSafetyCoord(resume.start.y)}, ${fmtSafetyCoord(resume.start.z)}) with the spindle off`,
      });
    }
  }

  // 2. Audit state-primed continuation slice (skipping preamble G53 & deep-pass approachZ).
  const continuationLines = resume.gcode.split('\n').slice(resume.preambleLines);
  const modalHeader = state
    ? [
        state.units,
        state.distance,
        state.plane,
        state.feedMode,
        state.spindle !== 'M5'
          ? `${state.spindle}${state.speed !== null && Number.isFinite(state.speed) ? ` S${fmtSafetyCoord(state.speed)}` : ''}`
          : null,
        state.feed !== null && Number.isFinite(state.feed) ? `F${fmtSafetyCoord(state.feed)}` : null,
      ]
        .filter(Boolean)
        .join(' ')
    : '';
  const primedContinuation = [
    `G0 X${fmtSafetyCoord(resume.start.x)} Y${fmtSafetyCoord(resume.start.y)} Z${fmtSafetyCoord(resume.start.z)}`,
    ...(modalHeader ? [modalHeader] : []),
    ...continuationLines,
  ].join('\n');

  const continuationIssues = auditGcodeSafety({
    gcode: primedContinuation,
    stockHeight: safeStockHeight,
    zeroAt: resolvedZeroAt,
    checkMotionSafety: true,
  }).filter(w => w.id !== 'line-too-long' && w.id !== 'inch-units' && w.id !== 'incremental-mode');

  if (
    safeStockHeight > 0 &&
    !fullModes.hasG20 &&
    !fullModes.hasG91 &&
    originalModes.hasSpindleStart &&
    (!state || state.spindle === 'M5' || state.speed === 0) &&
    !continuationIssues.some(w => w.id === 'spindle-off')
  ) {
    const offCut = readGcode(primedContinuation).find(
      (m, i) => i > 0 && !m.rapid && !m.spindle && Math.min(m.from[2], m.to[2]) < safetyStockTop
    );
    if (offCut) {
      preambleIssues.push({
        id: 'spindle-off',
        severity: 'error',
        message: `cutting move to (${offCut.to.map(v => +v.toFixed(3)).join(', ')}) with the spindle off`,
      });
    }
  }

  return mergeSafetyWarnings(fullLineIssues, preambleIssues, continuationIssues);
}

/** The program that resumes `job` at `line` (0-based), checked against the machine travel and G-code safety rules. */
export function prepareResume(job: InterruptedJob, line: number) {
  const api = getCncApi();
  const safeZMachine = resumeSafeZ();
  if (safeZMachine === null) throw new Error('The machine position is not known yet');
  const travel = api.travel.value;
  const wco = api.status.value?.wco;
  const maxWorkZ = wco ? (travel?.z ? Math.min(safeZMachine, travel.z.max) : safeZMachine) - wco.z : undefined;
  const parsed = parseProgram(job.record.gcode);
  const resume = buildResumeProgram(parsed, {
    line,
    safeZMachine,
    maxWorkZ,
    name: job.record.toolpathName ?? undefined,
  });
  const safeStockHeight = Number.isFinite(job.record.stockHeight) && job.record.stockHeight > 0 ? job.record.stockHeight : 0;
  const zeroAt = safeStockHeight > 0 ? inferZeroAtFromGcode(job.record.gcode, safeStockHeight) : undefined;
  const safetyIssues = auditResumeProgramSafety(job, resume, zeroAt, parsed.lines[line]);
  const safetyBlocking = safetyIssues.some(w => w.severity === 'error');
  const check =
    travel && wco
      ? checkTravel({ toolpathBounds: programBounds(parseProgram(resume.gcode)), workOffset: wco, travel, gcode: resume.gcode })
      : null;
  return { ...resume, travel: check, safetyIssues, safetyBlocking, zeroAt };
}

export async function runMacro(macro: Macro) {
  const promise = getCncApi().runMacro(macro);
  toast.promise(promise, {
    loading: `Running ${macro.name}…`,
    success: `${macro.name} done`,
    error: err => `${macro.name}: ${errorText(err)}`,
  });
  return promise.catch(() => {});
}
