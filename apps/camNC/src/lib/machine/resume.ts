import { FLUIDNC_POST_PROFILE } from '@wbcnc/cam';

const kMaxGcodeLine = FLUIDNC_POST_PROFILE.maxLineBytes;

/**
 * Resume a job that was interrupted (power cycle, reset, alarm, Stop) from close to where it stopped.
 *
 * camNC keeps the job's G-code and the last machine position with the SD progress (see jobRecord.ts). From these,
 * {@link findRestartLine} picks the motion line the tool was on, and {@link buildResumeProgram} writes a program that
 * restores the modal state, retracts, moves over the restart point, starts the spindle, plunges and runs the rest.
 */

export interface Point3 {
  x: number;
  y: number;
  z: number;
}

/** Modal state before a line, as far as resuming needs it. */
export interface ModalState {
  units: 'G20' | 'G21';
  distance: 'G90' | 'G91';
  plane: 'G17' | 'G18' | 'G19';
  wcs: string;
  /** Whether a WCS word (`G54`–`G59`, `G59.x`) appeared explicitly before this line. */
  wcsExplicit: boolean;
  motion: 'G0' | 'G1' | 'G2' | 'G3' | null;
  feedMode: 'G93' | 'G94';
  /** In the program's units per minute. */
  feed: number | null;
  speed: number | null;
  spindle: 'M3' | 'M4' | 'M5';
  mist: boolean;
  flood: boolean;
  tool: number | null;
}

export interface GcodeLine {
  /** 0-based line index. */
  index: number;
  raw: string;
  /** Upper case, without comments. */
  code: string;
  /** Byte offset just after the line (UTF-8, newline included), comparable with FluidNC's `SD:` percent. */
  byteEnd: number;
  /** Modal state before this line. */
  before: ModalState;
  /** Work position before and after this line, in mm. NaN where unknown (after G53, G28, …). */
  start: Point3;
  end: Point3;
  /** A move in work coordinates (G0–G3 with axis words). */
  motion: boolean;
  /** Points along the move, in mm, for the distance to the last known position. Arcs are sampled. */
  path: Point3[];
}

export interface ParsedProgram {
  lines: GcodeLine[];
  totalBytes: number;
}

const kInitialState: ModalState = {
  units: 'G21',
  distance: 'G90',
  plane: 'G17',
  wcs: 'G54',
  wcsExplicit: false,
  motion: null,
  feedMode: 'G94',
  feed: null,
  speed: null,
  spindle: 'M5',
  mist: false,
  flood: false,
  tool: null,
};

const kWord = /([A-Z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g;

function stripComments(raw: string) {
  return raw
    .replace(/\(.*?\)|;.*$/g, '')
    .trim()
    .toUpperCase();
}

function words(code: string) {
  return [...code.matchAll(kWord)].map(m => ({ letter: m[1]!, value: Number(m[2]) }));
}

/** G codes of a line as normalised strings: `G0`, `G1`, `G38.2`, `G90`, … */
function gCodes(code: string) {
  return words(code)
    .filter(w => w.letter === 'G')
    .map(w => `G${w.value}`);
}

const kNoMotion = new Set(['G4', 'G10', 'G28', 'G28.1', 'G30', 'G30.1', 'G53', 'G92', 'G92.1', 'G38.2', 'G38.3', 'G38.4', 'G38.5']);

/** Points along an arc in the active plane (G17/G18/G19), for the distance search. */
function arcPoints(
  start: Point3,
  end: Point3,
  plane: ModalState['plane'],
  params: { i?: number; j?: number; k?: number; r?: number },
  clockwise: boolean
): Point3[] {
  const [startU, startV, startW] =
    plane === 'G17' ? [start.x, start.y, start.z] : plane === 'G18' ? [start.z, start.x, start.y] : [start.y, start.z, start.x];
  const [endU, endV, endW] = plane === 'G17' ? [end.x, end.y, end.z] : plane === 'G18' ? [end.z, end.x, end.y] : [end.y, end.z, end.x];
  const [offsetU, offsetV] = plane === 'G17' ? [params.i, params.j] : plane === 'G18' ? [params.k, params.i] : [params.j, params.k];
  const hasOffset = offsetU !== undefined || offsetV !== undefined;
  const chord = Math.hypot(endU - startU, endV - startV);

  let cu: number;
  let cv: number;
  if (hasOffset) {
    cu = startU + (offsetU ?? 0);
    cv = startV + (offsetV ?? 0);
  } else if (params.r !== undefined) {
    if (chord === 0) return [start, end];
    const h = Math.sqrt(Math.max(0, params.r * params.r - (chord / 2) ** 2));
    // The centre is left of the chord for CCW arcs with positive R (and right for CW); negative R picks the long way.
    const side = (clockwise ? -1 : 1) * (params.r < 0 ? -1 : 1);
    const du = endU - startU;
    const dv = endV - startV;
    cu = (startU + endU) / 2 - (side * h * dv) / chord;
    cv = (startV + endV) / 2 + (side * h * du) / chord;
  } else {
    return [start, end];
  }

  const radius = Math.hypot(startU - cu, startV - cv);
  const a0 = Math.atan2(startV - cv, startU - cu);
  let a1 = Math.atan2(endV - cv, endU - cu);
  if (hasOffset && radius > 1e-4 && chord < 1e-4 * Math.min(1, radius)) {
    a1 = a0 + (clockwise ? -2 * Math.PI : 2 * Math.PI);
  } else if (clockwise) {
    while (a1 >= a0) a1 -= 2 * Math.PI;
  } else {
    while (a1 <= a0) a1 += 2 * Math.PI;
  }

  const steps = Math.max(4, Math.min(64, Math.ceil((Math.abs(a1 - a0) * radius) / 1)));
  const out: Point3[] = [];
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const a = a0 + (a1 - a0) * t;
    const u = cu + radius * Math.cos(a);
    const v = cv + radius * Math.sin(a);
    const w = startW + (endW - startW) * t;
    if (plane === 'G17') out.push({ x: u, y: v, z: w });
    else if (plane === 'G18') out.push({ x: v, y: w, z: u });
    else out.push({ x: w, y: u, z: v });
  }
  return out;
}

/** Track modal state and the work position through a program. Positions are in mm. */
export function parseProgram(gcode: string): ParsedProgram {
  const encoder = new TextEncoder();
  const lines: GcodeLine[] = [];
  let state: ModalState = { ...kInitialState };
  let pos: Point3 = { x: 0, y: 0, z: 0 };
  let byte = 0;
  const rawLines = gcode.split('\n');
  rawLines.forEach((raw, index) => {
    byte += encoder.encode(raw).length + 1;
    const code = stripComments(raw.replace(/\r$/, ''));
    const before = { ...state };
    const start = { ...pos };
    const ws = words(code);
    const gs = gCodes(code);
    const next = { ...state };
    for (const g of gs) {
      if (g === 'G20' || g === 'G21') next.units = g;
      else if (g === 'G90' || g === 'G91') next.distance = g;
      else if (g === 'G17' || g === 'G18' || g === 'G19') next.plane = g;
      else if (/^G5[4-9](?:\.\d+)?$/.test(g)) {
        next.wcs = g;
        next.wcsExplicit = true;
      } else if (g === 'G93' || g === 'G94') next.feedMode = g;
      else if (g === 'G0' || g === 'G1' || g === 'G2' || g === 'G3') next.motion = g;
      else if (g === 'G80') next.motion = null;
    }
    const scale = next.units === 'G20' ? 25.4 : 1;
    // FluidNC keeps a G94 feed internally in mm/min when units change without a new F word.
    if (next.feedMode !== state.feedMode) next.feed = null;
    else if (next.feedMode === 'G94' && next.feed !== null && next.units !== state.units) {
      next.feed = (next.feed * (state.units === 'G20' ? 25.4 : 1)) / scale;
    }
    const param: Record<string, number> = {};
    for (const w of ws) {
      if (w.letter === 'F') next.feed = w.value;
      else if (w.letter === 'S') next.speed = w.value;
      else if (w.letter === 'T') next.tool = w.value;
      else if (w.letter === 'M') {
        if (w.value === 3 || w.value === 4 || w.value === 5) next.spindle = `M${w.value}` as ModalState['spindle'];
        else if (w.value === 7) next.mist = true;
        else if (w.value === 8) next.flood = true;
        else if (w.value === 9) next.mist = next.flood = false;
        else if (w.value === 2 || w.value === 30) next.spindle = 'M5';
      } else param[w.letter] = w.value;
    }
    const hasAxis = 'X' in param || 'Y' in param || 'Z' in param;
    const nonModal = gs.find(g => kNoMotion.has(g));
    const hasArcCenter =
      next.plane === 'G17'
        ? 'I' in param || 'J' in param
        : next.plane === 'G18'
          ? 'I' in param || 'K' in param
          : 'J' in param || 'K' in param;
    let motion = false;
    let path: Point3[] = [];
    if (nonModal === 'G28' || nonModal === 'G30') {
      // Goes to a stored machine position: the work position is no longer known.
      pos = { x: NaN, y: NaN, z: NaN };
    } else if (hasAxis && nonModal) {
      // G53 moves in machine coordinates, G92 changes the coordinates: the axes named are no longer known.
      if (nonModal === 'G53' || nonModal === 'G92') {
        pos = { ...pos };
        for (const axis of ['X', 'Y', 'Z'] as const) if (axis in param) pos[axis.toLowerCase() as 'x' | 'y' | 'z'] = NaN;
      }
    } else if ((hasAxis || (!nonModal && (next.motion === 'G2' || next.motion === 'G3') && hasArcCenter)) && next.motion) {
      const end = { ...pos };
      for (const axis of ['x', 'y', 'z'] as const) {
        const value = param[axis.toUpperCase()];
        if (value === undefined) continue;
        end[axis] = next.distance === 'G91' ? pos[axis] + value * scale : value * scale;
      }
      motion = true;
      if (next.motion === 'G2' || next.motion === 'G3') {
        const scaled = (v: number | undefined) => (v === undefined ? undefined : v * scale);
        path = arcPoints(
          pos,
          end,
          next.plane,
          { i: scaled(param.I), j: scaled(param.J), k: scaled(param.K), r: scaled(param.R) },
          next.motion === 'G2'
        );
      } else {
        path = [pos, end];
      }
      pos = end;
    }
    state = next;
    lines.push({ index, raw, code, byteEnd: byte, before, start, end: { ...pos }, motion, path });
  });
  return { lines, totalBytes: byte };
}

function distanceToSegment(p: Point3, a: Point3, b: Point3) {
  const ab = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
  const len2 = ab.x * ab.x + ab.y * ab.y + ab.z * ab.z;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * ab.x + (p.y - a.y) * ab.y + (p.z - a.z) * ab.z) / len2));
  return Math.hypot(p.x - (a.x + ab.x * t), p.y - (a.y + ab.y * t), p.z - (a.z + ab.z * t));
}

function distanceToPath(p: Point3, path: Point3[]) {
  let best = Infinity;
  for (let i = 1; i < path.length; i++) best = Math.min(best, distanceToSegment(p, path[i - 1]!, path[i]!));
  return best;
}

const isKnownXY = (p: Point3) => Number.isFinite(p.x) && Number.isFinite(p.y);
const isKnown = (p: Point3) => isKnownXY(p) && Number.isFinite(p.z);

/** Vertical XY-stationary G0/G1 plunge or rapid after a G53/G28/G30 retract where only Z became unknown. */
function isVerticalZRestart(line: GcodeLine) {
  const code = motionCode(line);
  return (
    (code === 'G0' || code === 'G1') &&
    isKnownXY(line.start) &&
    isKnown(line.end) &&
    line.start.x === line.end.x &&
    line.start.y === line.end.y
  );
}

const isResumableMove = (line: GcodeLine) => isKnown(line.end) && (isKnown(line.start) || isVerticalZRestart(line));

/** G10 L2 P-number (1–6) for G54–G59, or null for extended/invalid WCS (e.g. G59.1–G59.3). */
export function wcsOffsetNumber(wcs: string): number | null {
  const match = /^G5([4-9])$/.exec(wcs.trim().toUpperCase());
  return match ? Number(match[1]) - 3 : null;
}

/**
 * Motion lines looked at before the reported read position. FluidNC reads ahead of the tool by its planner buffer
 * (and splits arcs into several planner blocks), so the tool is at most a few dozen lines behind.
 */
const kSearchWindow = 400;
/** Moves this close (mm) to the best one count as equally close; the earliest wins, so nothing is skipped. */
const kTieTolerance = 0.05;

export interface RestartPoint {
  /** 0-based index of the line to restart at. */
  line: number;
  /** Distance (mm) of that move from the last known position. */
  distance: number;
}

/**
 * The motion line the tool was on: the move closest to the last work position, among the lines read before the
 * reported SD percent. Restarting at the start of that move re-cuts a little air rather than skipping material.
 */
export function findRestartLine(program: ParsedProgram, percent: number, lastWorkPos: Point3): RestartPoint | null {
  const byte = (percent / 100) * program.totalBytes;
  // FluidNC rounds the percent to two decimals. Too small a tolerance only restarts a little earlier.
  const tolerance = program.totalBytes * 0.00005 + 2;
  let lastRead = -1;
  for (const line of program.lines) {
    if (line.byteEnd > byte + tolerance) break;
    lastRead = line.index;
  }
  if (lastRead < 0) return null;
  let best: RestartPoint | null = null;
  let seen = 0;
  const candidates: RestartPoint[] = [];
  for (let i = lastRead; i >= 0 && seen < kSearchWindow; i--) {
    const line = program.lines[i]!;
    if (!line.motion) continue;
    seen++;
    if (!isResumableMove(line)) continue;
    const path = isKnown(line.start)
      ? line.path
      : [{ x: line.end.x, y: line.end.y, z: Number.isFinite(lastWorkPos.z) ? Math.max(line.end.z, lastWorkPos.z) : line.end.z }, line.end];
    const distance = distanceToPath(lastWorkPos, path);
    candidates.push({ line: i, distance });
    if (!best || distance < best.distance) best = { line: i, distance };
  }
  if (!best) return null;
  // Earliest among the equally close (e.g. the same contour at the same depth, read twice).
  const limit = best.distance + kTieTolerance;
  return candidates.filter(c => c.distance <= limit).reduce((a, b) => (b.line < a.line ? b : a));
}

export interface ResumeOptions {
  /** 0-based line to restart at. */
  line: number;
  /** Machine Z to retract to before any XY move (`G53 G0 Z…`). */
  safeZMachine: number;
  /** Highest work Z allowed for the plunge clearance approach (clamps `resumeZ + plungeClearance`). */
  maxWorkZ?: number;
  /** Seconds to wait after starting the spindle. */
  spindleDwell?: number;
  /** Rapid down to this far (mm) above the restart point, then feed down. */
  plungeClearance?: number;
  name?: string;
}

export interface ResumeProgram {
  gcode: string;
  /** Lines before the original program's restart line, i.e. 1-based line numbers in the resume program are offset. */
  preambleLines: number;
  /** Where the tool goes down to, in work coordinates (mm). */
  start: Point3;
  warnings: string[];
}

const fmt = (n: number) => (Math.round(n * 1000) / 1000).toFixed(3).replace(/\.?0+$/, '') || '0';

/** Why a restart at `line` may go wrong, from what the program does before it. */
export function resumeWarnings(program: ParsedProgram, line: number): string[] {
  const warnings: string[] = [];
  const target = program.lines[line];
  if (!target) return ['That line is past the end of the program.'];
  const before = program.lines.slice(0, line);
  if (target.before.distance === 'G91' || before.some(l => l.motion && l.before.distance === 'G91' && /G91/.test(l.code))) {
    warnings.push('The program moves in incremental mode (G91), so the restart position may be wrong.');
  }
  if (before.some(l => /\bG92\b/.test(l.code))) {
    warnings.push('The program sets a G92 offset, which is lost after a reset. Check the position before resuming.');
  }
  if (target.before.feedMode === 'G93') warnings.push('The program uses inverse time feed (G93), which camNC cannot resume safely.');
  const toolChanges = before.filter(l => /\bM0?6\b/.test(l.code));
  if (toolChanges.length) {
    const tool = target.before.tool;
    warnings.push(
      `The program changed tools before this point. Make sure ${tool !== null ? `T${tool}` : 'the right tool'} is in the spindle and Z is zeroed for it.`
    );
  }
  if (target.before.plane !== 'G17') warnings.push(`The program cuts in ${target.before.plane}; only the XY plane is checked.`);
  return warnings;
}

/** The effective G94 feed of a line in mm/min, including an F word or units set on that line. */
function lineFeedMm(line: GcodeLine): number | null {
  const gs = gCodes(line.code);
  const mode = gs.find(g => g === 'G93' || g === 'G94') ?? line.before.feedMode;
  if (mode !== 'G94') return null;
  const explicit = words(line.code).find(w => w.letter === 'F');
  const units = gs.find(g => g === 'G20' || g === 'G21') ?? line.before.units;
  const feed = explicit
    ? explicit.value * (units === 'G20' ? 25.4 : 1)
    : line.before.feedMode === 'G94' && line.before.feed !== null
      ? line.before.feed * (line.before.units === 'G20' ? 25.4 : 1)
      : null;
  return feed !== null && Number.isFinite(feed) && feed > 0 ? feed : null;
}

/** The last usable downward cutting feed (vertical G1, ramped G1, or helical G2/G3), or the restart line's own feed, in mm/min. */
function plungeFeedMm(program: ParsedProgram, line: number): number | null {
  for (let i = line - 1; i >= 0; i--) {
    const l = program.lines[i]!;
    const code = l.motion ? motionCode(l) : null;
    if (code !== 'G1' && code !== 'G2' && code !== 'G3') continue;
    if (l.end.z < l.start.z || (code === 'G1' && Number.isNaN(l.start.z) && isVerticalZRestart(l))) {
      const feed = lineFeedMm(l);
      if (feed !== null) return feed;
    }
  }
  return program.lines[line] ? lineFeedMm(program.lines[line]!) : null;
}

const kEncoder = new TextEncoder();

function buildResumeComment(name: string | undefined, line: number): string {
  const prefix = '(camNC resume';
  const suffix = ` from line ${line + 1})`;
  const cleanName = name
    ? name
        .replace(/[();]/g, '')
        .replace(/[\r\n]+/g, ' ')
        .trim()
    : '';
  const maxNameBytes = kMaxGcodeLine - kEncoder.encode(`${prefix} of ${suffix}`).length;
  if (cleanName && maxNameBytes > 0) {
    const chars = [...cleanName];
    while (chars.length > 0 && kEncoder.encode(chars.join('')).length > maxNameBytes) chars.pop();
    const trimmed = chars.join('').trimEnd();
    if (trimmed) return `${prefix} of ${trimmed}${suffix}`;
  }
  const fallback = `${prefix}${suffix}`;
  if (kEncoder.encode(fallback).length <= kMaxGcodeLine) return fallback;
  const chars = [...fallback.slice(0, -1)];
  while (chars.length > 0 && kEncoder.encode(`${chars.join('')})`).length > kMaxGcodeLine) chars.pop();
  return `${chars.join('')})`;
}

/**
 * The program that continues `program` at `options.line`:
 * modal state → retract (G53) → over the restart point → confirm (M0) → spindle → plunge → the rest.
 */
export function buildResumeProgram(program: ParsedProgram, options: ResumeOptions): ResumeProgram {
  const { line, safeZMachine, maxWorkZ, spindleDwell = 5, plungeClearance = 2 } = options;
  const target = program.lines[line];
  if (!target) throw new Error(`Line ${line + 1} is past the end of the program`);
  if (!target.motion) throw new Error(`Line ${line + 1} is not a move`);
  if (!isResumableMove(target)) throw new Error(`The position before line ${line + 1} is not known (after a G53/G28 move)`);
  const state = target.before;
  const resumeZ = Number.isFinite(target.start.z) ? target.start.z : target.end.z;
  const start: Point3 = { x: target.start.x, y: target.start.y, z: resumeZ };
  const plungeMm = plungeFeedMm(program, line);
  if (plungeMm === null) throw new Error('Cannot resume without a known positive feed rate in units per minute (G94)');

  const out: string[] = [];
  out.push(buildResumeComment(options.name, line));
  out.push(`G21 G90 G17 G94 ${state.wcs}`);
  out.push(`G53 G0 Z${fmt(safeZMachine)}`);
  out.push(`G0 X${fmt(start.x)} Y${fmt(start.y)}`);
  out.push('M0 (MSG,Resume: check the bit is clear and the right tool is in, then Resume)');
  if (state.spindle !== 'M5') {
    out.push(`${state.spindle}${state.speed !== null ? ` S${fmt(state.speed)}` : ''}`);
    out.push(`G4 P${fmt(spindleDwell)}`);
  }
  if (state.mist) out.push('M7');
  if (state.flood) out.push('M8');
  const uncappedApproach = resumeZ + plungeClearance;
  const cappedApproach = maxWorkZ !== undefined && Number.isFinite(maxWorkZ) ? Math.min(uncappedApproach, maxWorkZ) : uncappedApproach;
  const approachZ = Math.max(resumeZ, cappedApproach);
  if (approachZ > resumeZ + 1e-6) out.push(`G0 Z${fmt(approachZ)}`);
  out.push(`G1 Z${fmt(resumeZ)} F${fmt(plungeMm)}`);
  // The program's own modes for the rest.
  out.push(
    [state.units, state.distance, state.plane, state.feedMode, state.feed !== null ? `F${fmt(state.feed)}` : ''].filter(Boolean).join(' ')
  );
  out.push('(camNC resume: original program continues)');
  const preambleLines = out.length;

  const first = program.lines[line]!;
  // A move that relies on the modal motion code (e.g. `X10 Y5` after G1) needs it spelled out now.
  const hasMotionCode = gCodes(first.code).some(g => ['G0', 'G1', 'G2', 'G3'].includes(g));
  out.push(hasMotionCode || !state.motion ? first.raw : `${state.motion} ${first.raw.trimStart()}`);
  for (const l of program.lines.slice(line + 1)) out.push(l.raw);
  let gcode = out.join('\n');
  // Keep the original's final newline (or lack of it).
  if (!gcode.endsWith('\n') && program.lines.at(-1)?.raw === '') gcode += '\n';

  return { gcode, preambleLines, start, warnings: resumeWarnings(program, line) };
}

/** Work-coordinate bounds of the moves in a program (mm), for the travel check. */
export function programBounds(program: ParsedProgram) {
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const l of program.lines) {
    if (!l.motion) continue;
    for (const p of l.path) {
      for (const axis of ['x', 'y', 'z'] as const) {
        if (!Number.isFinite(p[axis])) continue;
        min[axis] = Math.min(min[axis], p[axis]);
        max[axis] = Math.max(max[axis], p[axis]);
      }
    }
  }
  return { min, max };
}

/** A pass of a camNC CAM program, from its `(OP n/N name - Tk D=d)` and `(PASS k/K Zz)` marker comments. */
export interface PassStart {
  /** 1-based operation number and the number of operations, as in the marker. */
  op: number;
  opCount: number;
  opName: string;
  /** 1-based pass number within the operation and the number of passes. */
  pass: number;
  passCount: number;
  /** Deepest Z of the pass (work mm). */
  z: number;
  /** 0-based index of the PASS marker line. */
  markerLine: number;
  /**
   * 0-based index of the line to restart the pass at: its first move after the marker, skipping the rapids that
   * open a pass (retract, over, down to the approach height), since a resume program makes those moves itself.
   */
  line: number;
}

const kOpMarker = /^\(OP (\d+)\/(\d+) (.*) - T\d+ D=[-+\d.]+\)$/;
const kPassMarker = /^\(PASS (\d+)\/(\d+) Z([-+]?[\d.]+)\)$/;

/** The motion code a move line runs with: its own G0–G3, else the modal one. */
function motionCode(line: GcodeLine) {
  return gCodes(line.code).find(g => g === 'G0' || g === 'G1' || g === 'G2' || g === 'G3') ?? line.before.motion;
}

/** The passes of a program with camNC CAM markers, in program order. Empty for programs without markers. */
export function passStarts(program: ParsedProgram): PassStart[] {
  const out: PassStart[] = [];
  const { lines } = program;
  const isMarker = (l: GcodeLine) => kOpMarker.test(l.raw.trim()) || kPassMarker.test(l.raw.trim());
  let op: Pick<PassStart, 'op' | 'opCount' | 'opName'> | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.raw.trim();
    const opMatch = kOpMarker.exec(raw);
    if (opMatch) {
      op = { op: Number(opMatch[1]), opCount: Number(opMatch[2]), opName: opMatch[3]! };
      continue;
    }
    const passMatch = kPassMarker.exec(raw);
    if (!passMatch || !op) continue;
    // The pass's moves run up to the next marker.
    let firstMove = -1;
    let firstFeed = -1;
    for (let j = i + 1; j < lines.length && !isMarker(lines[j]!); j++) {
      const l = lines[j]!;
      if (!l.motion) continue;
      if (firstMove < 0) firstMove = j;
      if (motionCode(l) !== 'G0' && isResumableMove(l)) {
        firstFeed = j;
        break;
      }
    }
    const line = firstFeed >= 0 ? firstFeed : firstMove;
    if (line < 0) continue;
    out.push({ ...op, pass: Number(passMatch[1]), passCount: Number(passMatch[2]), z: Number(passMatch[3]), markerLine: i, line });
  }
  return out;
}

/** Index into `passes` of the pass `line` belongs to (the last marker at or before it), or -1 before the first. */
export function passContaining(passes: PassStart[], line: number): number {
  let found = -1;
  for (let i = 0; i < passes.length && passes[i]!.markerLine <= line; i++) found = i;
  return found;
}
