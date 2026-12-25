import GCodeToolpath, { type Modal, type Vector3D } from 'gcode-toolpath';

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

  const toolpath = new GCodeToolpath({
    position: { x: 0, y: 0, z: 0 },
    addLine: (modal: Modal, v1: Vector3D, v2: Vector3D) => {
      parsed.addLine(modal, { x: v1.x, y: v1.y, z: v1.z }, { x: v2.x, y: v2.y, z: v2.z });
    },
    addArcCurve: (modal: Modal, v1: Vector3D, v2: Vector3D, v0: Vector3D) => {
      parsed.addArc(modal, { x: v1.x, y: v1.y, z: v1.z }, { x: v2.x, y: v2.y, z: v2.z }, { x: v0.x, y: v0.y, z: v0.z });
    },
  });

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

type GPlane = 'G17' | 'G18' | 'G19';

function generateArcPoints(
  start: GcodePoint, // v1 — transformed to XY plane
  end: GcodePoint, // v2 — transformed to XY plane
  center: GcodePoint, // v0 — transformed to XY plane
  isCounterClockwise: boolean,
  plane: GPlane = 'G17',
  numPoints = 30
): GcodePoint[] {
  const points: GcodePoint[] = [];

  const radius = Math.hypot(start.x - center.x, start.y - center.y);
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

  for (let i = 0; i <= numPoints; i++) {
    const t = i / numPoints;
    const angle = startAngle + (endAngle - startAngle) * t;

    const x = center.x + radius * Math.cos(angle);
    const y = center.y + radius * Math.sin(angle);
    const z = start.z + (end.z - start.z) * t;

    let vertex: GcodePoint;

    // Reproject from arc-in-XY-plane back to 3D space
    if (plane === 'G17') {
      vertex = { x, y, z };
    } else if (plane === 'G18') {
      vertex = { x: y, y: z, z: x }; // XZ plane
    } else if (plane === 'G19') {
      vertex = { x: z, y: x, z: y }; // YZ plane
    } else {
      throw new Error(`Unsupported plane: ${plane}`);
    }

    points.push(vertex);
  }

  return points;
}
