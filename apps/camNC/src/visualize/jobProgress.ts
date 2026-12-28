import { Vector3 } from 'three';
import { ParsedToolpath } from './gcodeParsing';

/** Colour of the already milled part of the toolpath, in the top and the 3D views. */
export const kJobDoneColor = '#22c55e';

const fileMaps = new WeakMap<ParsedToolpath, { lineEnds: Uint32Array; totalBytes: number }>();
const textEncoder = new TextEncoder();

/** Byte offset (in the uploaded file) where each source line ends, computed once per toolpath. */
function getFileMap(toolpath: ParsedToolpath) {
  let map = fileMaps.get(toolpath);
  if (!map) {
    const lines = toolpath.gcode.split('\n');
    const lineEnds = new Uint32Array(lines.length);
    const totalBytes = textEncoder.encode(toolpath.gcode).length;
    const ascii = totalBytes === toolpath.gcode.length;
    let offset = 0;
    // FluidNC reports progress in bytes, so multi-byte characters (comments in non-ASCII) count.
    if (ascii) {
      for (let i = 0; i < lines.length; i++) {
        offset += lines[i]!.length + 1;
        lineEnds[i] = offset;
      }
    } else {
      for (let i = 0; i < lines.length; i++) {
        offset += textEncoder.encode(lines[i]!).length + 1;
        lineEnds[i] = offset;
      }
    }
    // No newline after the last line.
    map = { lineEnds, totalBytes };
    fileMaps.set(toolpath, map);
  }
  return map;
}

/** How many of the ascending `values` are at most `limit`. */
function countUpTo(values: ArrayLike<number>, limit: number) {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid]! <= limit) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Index into `toolpath.pathPoints` up to which the job has progressed, given FluidNC's `SD:` percentage
 * (which is the share of the file read so far, a few planner blocks ahead of the tool). Goes by the source line of
 * each point, since an arc's line makes many points and other lines none.
 */
export function progressPointIndex(toolpath: ParsedToolpath, percent: number): number {
  if (!toolpath.pathPoints.length) return 0;
  const { lineEnds, totalBytes } = getFileMap(toolpath);
  const byte = (percent / 100) * totalBytes;
  const linesRead = byte >= totalBytes ? lineEnds.length : countUpTo(lineEnds, byte);
  return linesRead === 0 ? 0 : countUpTo(toolpath.lines, linesRead);
}

/** Where a running job splits the toolpath: the tool is at `point`, on the segment ending at `pathPoints[index]`. */
export interface ProgressSplit {
  index: number;
  point: Vector3;
}

/**
 * Snaps the job progress to the tool. `readIndex` (from `progressPointIndex`) runs ahead of the tool by the planner
 * buffer and is only approximate, so the segment nearest the tool position (in toolpath coordinates) is searched for
 * around it. Without a position, or when the tool is not near the path, falls back to `readIndex`.
 */
export function snapProgressToTool(
  points: Vector3[],
  readIndex: number,
  tool: Vector3 | null,
  { lookback = 2000, lookahead = 200, maxDistance = 3 } = {}
): ProgressSplit | null {
  if (points.length < 2 || readIndex < 1) return null;
  const fallback = () => {
    const index = Math.min(readIndex, points.length - 1);
    return { index, point: points[Math.min(readIndex, points.length) - 1]!.clone() };
  };
  if (!tool) return fallback();
  const ab = new Vector3();
  const ap = new Vector3();
  const closest = new Vector3();
  let best: ProgressSplit | null = null;
  let bestDistance = Infinity;
  const from = Math.max(1, readIndex - lookback);
  const to = Math.min(points.length - 1, readIndex + lookahead);
  for (let i = from; i <= to; i++) {
    const a = points[i - 1]!;
    ab.subVectors(points[i]!, a);
    const lengthSq = ab.lengthSq();
    const t = lengthSq === 0 ? 0 : Math.min(1, Math.max(0, ap.subVectors(tool, a).dot(ab) / lengthSq));
    closest.copy(a).addScaledVector(ab, t);
    const d = closest.distanceTo(tool);
    // A path that passes the same spot twice (e.g. a finishing pass): the occurrence nearest the read position wins.
    const tie = best && Math.abs(d - bestDistance) < 0.05;
    if (tie ? Math.abs(i - readIndex) < Math.abs(best!.index - readIndex) : d < bestDistance) {
      best = { index: i, point: closest.clone() };
      bestDistance = Math.min(d, bestDistance);
    }
  }
  return best && bestDistance <= maxDistance ? best : fallback();
}

/** The `length` mm of path just behind the tool, ending at the tool, for a short trail. */
export function trailBehind(points: Vector3[], split: ProgressSplit, length: number): Vector3[] {
  const trail = [split.point];
  let left = length;
  let prev = split.point;
  for (let i = split.index - 1; i >= 0 && left > 0; i--) {
    const p = points[i]!;
    const d = prev.distanceTo(p);
    if (d >= left) {
      trail.push(prev.clone().lerp(p, left / d));
      break;
    }
    trail.push(p);
    left -= d;
    prev = p;
  }
  return trail.reverse();
}

interface CachedProgressSplit {
  file: string;
  percent: number;
  mposX: number | undefined;
  mposY: number | undefined;
  mposZ: number | undefined;
  wcoZ: number;
  offsetX: number;
  offsetY: number;
  result: ProgressSplit | null;
}

const progressSplitCache = new WeakMap<ParsedToolpath, CachedProgressSplit>();

function sameScalar(a: number | undefined, b: number | undefined): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

/**
 * Resolves and caches the tool-snapped `ProgressSplit` for a scalar snapshot so simultaneous consumers
 * sharing the same `(toolpath, file, percent, mpos, wcoZ, offset)` snapshot reuse one object without
 * re-running `progressPointIndex` or `snapProgressToTool`.
 */
export function resolveJobProgressSplit(
  toolpath: ParsedToolpath,
  file: string,
  percent: number,
  mpos: { x: number; y: number; z: number } | null | undefined,
  wcoZ: number,
  offset: { x: number; y: number }
): ProgressSplit | null {
  const mposX = mpos?.x;
  const mposY = mpos?.y;
  const mposZ = mpos?.z;
  const cached = progressSplitCache.get(toolpath);
  if (
    cached &&
    cached.file === file &&
    sameScalar(cached.percent, percent) &&
    sameScalar(cached.mposX, mposX) &&
    sameScalar(cached.mposY, mposY) &&
    sameScalar(cached.mposZ, mposZ) &&
    sameScalar(cached.wcoZ, wcoZ) &&
    sameScalar(cached.offsetX, offset.x) &&
    sameScalar(cached.offsetY, offset.y)
  ) {
    return cached.result;
  }
  const readIndex = progressPointIndex(toolpath, percent);
  // Same placement as the tool marker: XY relative to where the toolpath sits on the bed, Z in work coordinates.
  const tool =
    mposX !== undefined && mposY !== undefined && mposZ !== undefined
      ? new Vector3(mposX - offset.x, mposY - offset.y, mposZ - wcoZ)
      : null;
  const result = snapProgressToTool(toolpath.pathPoints, readIndex, tool);
  progressSplitCache.set(toolpath, {
    file,
    percent,
    mposX,
    mposY,
    mposZ,
    wcoZ,
    offsetX: offset.x,
    offsetY: offset.y,
    result,
  });
  return result;
}
