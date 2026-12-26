import GCodeToolpath, { type Modal, type Vector3D } from 'gcode-toolpath';
import { resolveArcGeometry } from '../arcGeometry';

export interface GcodePoint {
  x: number;
  y: number;
  z: number;
}

export interface GcodeBounds {
  min: GcodePoint;
  max: GcodePoint;
}

export class ParsedGcodeToolpath {
  public pathPoints: GcodePoint[] = [];
  // Index of the modal that corresponds to the path point (starting point of the segment)
  public modals: Modal[] = [];
  // Feed rate (mm/min, as programmed) and 1-based G-code line of the move ending at each path point.
  public feeds: number[] = [];
  public lines: number[] = [];
  public numArcSegments = 30;
  private bounds?: GcodeBounds;
  // Original GCode string
  public gcode = '';

  addLine(modal: Modal, start: GcodePoint, end: GcodePoint) {
    if (this.pathPoints.length === 0) {
      this.pathPoints.push(start);
      this.modals.push(modal);
    }
    this.pathPoints.push(end);
    this.modals.push(modal);
  }

  addArc(modal: Modal, start: GcodePoint, end: GcodePoint, center: GcodePoint) {
    const isCounterClockwise = modal.motion === 'G3';
    const points = generateArcPoints(start, end, center, isCounterClockwise, modal.plane, this.numArcSegments);
    this.pathPoints.push(...points);
    const modals = new Array<Modal>(points.length).fill(modal);
    this.modals.push(...modals);
  }

  private updateBounds() {
    if (this.pathPoints.length === 0) {
      this.bounds = {
        min: { x: Infinity, y: Infinity, z: Infinity },
        max: { x: -Infinity, y: -Infinity, z: -Infinity },
      };
      return;
    }
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity,
      maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (const p of this.pathPoints) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.z < minZ) minZ = p.z;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
      if (p.z > maxZ) maxZ = p.z;
    }
    this.bounds = {
      min: { x: minX, y: minY, z: minZ },
      max: { x: maxX, y: maxY, z: maxZ },
    };
  }

  getBounds(): GcodeBounds {
    if (!this.bounds) {
      this.updateBounds();
    }
    return this.bounds!;
  }
}

/**
 * Omit G53 coordinates: the interpreter would read a machine-coordinate lift to Z-5 as a work-coordinate dive.
 * Keep the rest of the block (especially modal G0/G1 and F) so subsequent moves are interpreted correctly.
 * Comments and line numbers stay intact; the machine's travel check reads the original G-code.
 */
function withoutMachineMoves(gcode: string) {
  return gcode.replace(/[^\r\n]+/g, line => {
    const pieces = line.split(/(\([^)]*\)|;.*$)/);
    const word = /([a-z])\s*([+-]?(?:\d+\.?\d*|\.\d+))/gi;
    const isMachineMove = pieces.some(
      (piece, i) =>
        i % 2 === 0 && [...piece.matchAll(word)].some(([, letter, value]) => letter?.toUpperCase() === 'G' && Number(value) === 53)
    );
    if (!isMachineMove) return line;
    const filtered = pieces
      .map((piece, i) =>
        i % 2
          ? piece
          : piece.replace(word, (match, letter: string, value: string) =>
              /[XYZ]/i.test(letter) || (letter.toUpperCase() === 'G' && Number(value) === 53) ? '' : match
            )
      )
      .join('');
    // A G53 block can inherit its motion mode. Keep even a block with only coordinates nonblank, since the
    // interpreter drops blank lines and its callback indices must still match sourceLines.
    return `(G53 machine coordinates omitted) ${filtered}`;
  });
}

type GPlane = 'G17' | 'G18' | 'G19';

interface GCodeToolpathRuntime {
  handlers: Record<string, (params: Record<string, unknown>) => void>;
  getPosition(): Vector3D;
  getModal(): Modal;
  setPosition(x: number, y: number, z: number): void;
  setModal(modal: Partial<Modal>): Modal;
  loadFromStringSync(gcode: string, callback?: (data: { line: string; words: [string, number][] }, index: number) => void): void;
}

interface ParsedWord {
  present: boolean;
  finite: boolean;
  num: number;
}

function readWord(value: unknown): ParsedWord {
  if (value === undefined) return { present: false, finite: true, num: 0 };
  const num = Number(value);
  return { present: true, finite: Number.isFinite(num), num };
}

function isFinitePoint(p: GcodePoint): boolean {
  return Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z);
}

/**
 * Parse GCode string into pure headless toolpath segments.
 */
export function parseGCode(gcode: string): ParsedGcodeToolpath {
  const parsed = new ParsedGcodeToolpath();

  // 1-based line numbers of the non-blank lines, which are the ones the interpreter reports.
  const sourceLines: number[] = [];
  gcode.split('\n').forEach((line, i) => {
    if (line.trim().length > 0) sourceLines.push(i + 1);
  });
  let feed = 0;
  let linearMotionOverride: 'G2' | 'G3' | null = null;

  const toolpath = new GCodeToolpath({
    position: { x: 0, y: 0, z: 0 },
    addLine: (modal: Modal, v1: Vector3D, v2: Vector3D) => {
      const effectiveModal = linearMotionOverride ? { ...modal, motion: linearMotionOverride } : modal;
      parsed.addLine(effectiveModal, { x: v1.x, y: v1.y, z: v1.z }, { x: v2.x, y: v2.y, z: v2.z });
    },
    addArcCurve: (modal: Modal, v1: Vector3D, v2: Vector3D, v0: Vector3D) => {
      parsed.addArc(modal, { x: v1.x, y: v1.y, z: v1.z }, { x: v2.x, y: v2.y, z: v2.z }, { x: v0.x, y: v0.y, z: v0.z });
    },
  }) as unknown as GCodeToolpathRuntime;

  const origG1 = toolpath.handlers.G1;
  const origG2 = toolpath.handlers.G2;
  const origG3 = toolpath.handlers.G3;

  const emitLinearArcFallback = (
    motion: 'G2' | 'G3',
    pos: Vector3D,
    xWord: ParsedWord,
    yWord: ParsedWord,
    zWord: ParsedWord,
    unitScale: number,
    isRelative: boolean
  ) => {
    const nextX = xWord.present && xWord.finite ? (isRelative ? pos.x + xWord.num * unitScale : xWord.num * unitScale) : pos.x;
    const nextY = yWord.present && yWord.finite ? (isRelative ? pos.y + yWord.num * unitScale : yWord.num * unitScale) : pos.y;
    const nextZ = zWord.present && zWord.finite ? (isRelative ? pos.z + zWord.num * unitScale : zWord.num * unitScale) : pos.z;

    if (
      Number.isFinite(nextX) &&
      Number.isFinite(nextY) &&
      Number.isFinite(nextZ) &&
      Math.hypot(nextX - pos.x, nextY - pos.y, nextZ - pos.z) > 0 &&
      origG1
    ) {
      linearMotionOverride = motion;
      try {
        origG1({
          X: xWord.present && xWord.finite ? xWord.num : undefined,
          Y: yWord.present && yWord.finite ? yWord.num : undefined,
          Z: zWord.present && zWord.finite ? zWord.num : undefined,
        });
      } finally {
        linearMotionOverride = null;
      }
    }
    toolpath.setModal({ motion });
  };

  const wrapArcHandler = (motion: 'G2' | 'G3', origHandler: (params: Record<string, unknown>) => void) => {
    const motionNum: 2 | 3 = motion === 'G2' ? 2 : 3;
    return (params: Record<string, unknown>) => {
      const pos = toolpath.getPosition();
      const modal = toolpath.getModal();
      const plane: GPlane = modal.plane === 'G18' || modal.plane === 'G19' ? modal.plane : 'G17';
      const isRelative = modal.distance === 'G91';
      const unitScale = modal.units === 'G20' ? 25.4 : 1;

      const xWord = readWord(params.X);
      const yWord = readWord(params.Y);
      const zWord = readWord(params.Z);
      const iWord = readWord(params.I);
      const jWord = readWord(params.J);
      const kWord = readWord(params.K);
      const rWord = readWord(params.R);

      const hasNonFiniteWord =
        !xWord.finite || !yWord.finite || !zWord.finite || !iWord.finite || !jWord.finite || !kWord.finite || !rWord.finite;
      if (hasNonFiniteWord || !isFinitePoint(pos)) {
        emitLinearArcFallback(motion, pos, xWord, yWord, zWord, unitScale, isRelative);
        return;
      }

      if (rWord.present) {
        const nextX = xWord.present ? (isRelative ? pos.x + xWord.num * unitScale : xWord.num * unitScale) : pos.x;
        const nextY = yWord.present ? (isRelative ? pos.y + yWord.num * unitScale : yWord.num * unitScale) : pos.y;
        const nextZ = zWord.present ? (isRelative ? pos.z + zWord.num * unitScale : zWord.num * unitScale) : pos.z;

        const dx = nextX - pos.x;
        const dy = nextY - pos.y;
        const dz = nextZ - pos.z;

        const [du, dv] = plane === 'G17' ? [dx, dy] : plane === 'G18' ? [dz, dx] : [dy, dz];
        const hasIJK = iWord.present || jWord.present || kWord.present;
        const resolved = resolveArcGeometry({
          motion: motionNum,
          du,
          dv,
          hasIJK,
          radiusWord: rWord.num * unitScale,
        });

        if (!resolved.ok) {
          emitLinearArcFallback(motion, pos, xWord, yWord, zWord, unitScale, isRelative);
          return;
        }

        const cu = resolved.arc.centerU / unitScale;
        const cv = resolved.arc.centerV / unitScale;
        const delegated: Record<string, unknown> = { ...params };
        delete delegated.R;
        if (plane === 'G17') {
          delegated.I = cu;
          delegated.J = cv;
        } else if (plane === 'G18') {
          delegated.K = cu;
          delegated.I = cv;
        } else {
          delegated.J = cu;
          delegated.K = cv;
        }
        origHandler(delegated);
        return;
      }

      origHandler(params);
    };
  };

  if (origG2) toolpath.handlers.G2 = wrapArcHandler('G2', origG2);
  if (origG3) toolpath.handlers.G3 = wrapArcHandler('G3', origG3);

  // Called after each line: the points it added get its line number and feed rate (an F word applies to its own line).
  toolpath.loadFromStringSync(withoutMachineMoves(gcode), (data: { words: [string, number][] }, index: number) => {
    for (const [letter, value] of data.words) if (letter === 'F') feed = value;
    for (let i = parsed.feeds.length; i < parsed.pathPoints.length; i++) {
      parsed.feeds.push(feed);
      parsed.lines.push(sourceLines[index] ?? 0);
    }
  });
  parsed.gcode = gcode;
  return parsed;
}

function reprojectPlanePoint(x: number, y: number, z: number, plane: GPlane): GcodePoint {
  if (plane === 'G17') {
    return { x, y, z };
  }
  if (plane === 'G18') {
    return { x: y, y: z, z: x }; // XZ plane
  }
  if (plane === 'G19') {
    return { x: z, y: x, z: y }; // YZ plane
  }
  throw new Error(`Unsupported plane: ${plane}`);
}

function generateArcPoints(
  start: GcodePoint, // v1 — transformed to XY plane
  end: GcodePoint, // v2 — transformed to XY plane
  center: GcodePoint, // v0 — transformed to XY plane
  isCounterClockwise: boolean,
  plane: GPlane = 'G17',
  numPoints = 30
): GcodePoint[] {
  if (!isFinitePoint(start) || !isFinitePoint(end)) {
    return [];
  }
  if (!isFinitePoint(center)) {
    const startPt = reprojectPlanePoint(start.x, start.y, start.z, plane);
    const endPt = reprojectPlanePoint(end.x, end.y, end.z, plane);
    return start.x === end.x && start.y === end.y && start.z === end.z ? [startPt] : [startPt, endPt];
  }

  const radius = Math.hypot(start.x - center.x, start.y - center.y);
  if (!Number.isFinite(radius) || radius <= 0) {
    const startPt = reprojectPlanePoint(start.x, start.y, start.z, plane);
    const endPt = reprojectPlanePoint(end.x, end.y, end.z, plane);
    return start.x === end.x && start.y === end.y && start.z === end.z ? [startPt] : [startPt, endPt];
  }

  const points: GcodePoint[] = [];
  const startAngle = Math.atan2(start.y - center.y, start.x - center.x);
  let endAngle = Math.atan2(end.y - center.y, end.x - center.x);

  // Handle full-circle case (check chord length so start/end straddling +-PI near (-R, 0) still triggers)
  if (radius > 1e-4 && Math.hypot(end.x - start.x, end.y - start.y) < 1e-4 * Math.min(1, radius)) {
    endAngle = startAngle + (isCounterClockwise ? 2 * Math.PI : -2 * Math.PI);
  } else {
    // Adjust for direction
    if (isCounterClockwise && endAngle < startAngle) {
      endAngle += 2 * Math.PI;
    } else if (!isCounterClockwise && endAngle > startAngle) {
      endAngle -= 2 * Math.PI;
    }
  }

  const steps = Number.isFinite(numPoints) && numPoints > 0 ? Math.floor(numPoints) : 30;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const angle = startAngle + (endAngle - startAngle) * t;

    const x = center.x + radius * Math.cos(angle);
    const y = center.y + radius * Math.sin(angle);
    const z = start.z + (end.z - start.z) * t;

    const vertex = reprojectPlanePoint(x, y, z, plane);
    if (isFinitePoint(vertex)) {
      points.push(vertex);
    }
  }

  return points;
}
