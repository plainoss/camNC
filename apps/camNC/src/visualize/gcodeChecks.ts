export { hasProbeOrZeroCommand } from '@wbcnc/cam/gcode';

export interface GcodeModes {
  hasG20: boolean;
  hasG91: boolean;
  hasSpindleStart: boolean;
}

/**
 * Scan G-code for modal units (G20 inches), incremental distance mode (G91), and spindle start (M3/M4 with non-zero S).
 * Strips `(...)` and `;...` comments and tokenizes individual words so `G91.1`, comments, and `M3 S0` do not false-positive.
 */
export function detectGcodeModes(gcode: string): GcodeModes {
  let hasG20 = false;
  let hasG91 = false;
  let hasSpindleStart = false;
  let speed: number | undefined;
  let spindle = false;

  for (const raw of gcode.split(/\r?\n/)) {
    const line = raw
      .replace(/\([^()\n]*\)/g, '')
      .replace(/;.*/, '')
      .toUpperCase();
    if (!line.trim()) continue;

    let hasWords = false;
    for (const match of line.matchAll(/([A-Z])[ \t]*(-?(?:\d+(?:\.\d*)?|\.\d+))/g)) {
      hasWords = true;
      const letter = match[1]!;
      const value = Number(match[2]!);
      if (!Number.isFinite(value)) continue;
      if (letter === 'G') {
        if (value === 20) hasG20 = true;
        else if (value === 91) hasG91 = true;
      } else if (letter === 'M') {
        if (value === 3 || value === 4) spindle = true;
        else if (value === 5 || value === 2 || value === 30) spindle = false;
      } else if (letter === 'S') {
        speed = value;
      }
    }
    if (!hasWords) continue;
    // M3 S0 / M4 S0 does not spin the tool.
    if (speed === 0) spindle = false;
    if (spindle) hasSpindleStart = true;
  }

  return { hasG20, hasG91, hasSpindleStart };
}
