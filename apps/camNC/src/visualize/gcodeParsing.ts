import { parseGCode as parseHeadlessGCode } from '@wbcnc/cam/gcode';
import type { Modal } from 'gcode-toolpath';
import { Box3, Vector3 } from 'three';

export class ParsedToolpath {
  public pathPoints: Vector3[] = [];
  // Index of the modal that corresponds to the path point (starting point of the segment)
  public modals: Modal[] = [];
  // Feed rate (mm/min, as programmed) and 1-based G-code line of the move ending at each path point.
  public feeds: number[] = [];
  public lines: number[] = [];
  public numArcSegments = 30;
  private bounds?: Box3;
  // Original GCode string
  public gcode: string = '';

  constructor() {}

  private updateBounds() {
    const box = new Box3();
    box.setFromPoints(this.pathPoints);
    this.bounds = box;
  }

  getBounds() {
    if (!this.bounds) {
      this.updateBounds();
    }
    return this.bounds!;
  }
}

export interface Tool {
  number: number;
  diameter: number;
  color: string;
}

/**
 * Parse GCode string into toolpath segments
 */
export function parseGCode(gcode: string): ParsedToolpath {
  try {
    const raw = parseHeadlessGCode(gcode);
    const parsed = new ParsedToolpath();
    parsed.pathPoints = raw.pathPoints.map(p => new Vector3(p.x, p.y, p.z));
    parsed.modals = raw.modals;
    parsed.feeds = raw.feeds;
    parsed.lines = raw.lines;
    parsed.gcode = raw.gcode;
    const bounds = parsed.getBounds();
    if (
      parsed.pathPoints.length === 0 ||
      bounds.isEmpty() ||
      ![bounds.min.x, bounds.min.y, bounds.min.z, bounds.max.x, bounds.max.y, bounds.max.z].every(Number.isFinite)
    ) {
      throw new Error('No toolpath motion found in G-code.');
    }
    return parsed;
  } catch (error) {
    console.error('Error parsing GCode:', error);
    throw error;
  }
}
