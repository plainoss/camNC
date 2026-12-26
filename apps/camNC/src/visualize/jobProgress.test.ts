import { describe, expect, it } from 'vitest';
import { parseGCode } from './gcodeParsing';
import { Vector3 } from 'three';
import { progressPointIndex, resolveJobProgressSplit, snapProgressToTool, trailBehind } from './jobProgress';

describe('job progress', () => {
  const gcode = 'G21\nG90\nG0 X0 Y0\nG1 X10 Y0 F100\nG1 X10 Y10\nG1 X0 Y10\nG1 X0 Y0\n';

  it('maps the SD percentage to a point index', () => {
    const toolpath = parseGCode(gcode);
    expect(progressPointIndex(toolpath, 0)).toBe(0);
    expect(progressPointIndex(toolpath, 100)).toBe(toolpath.pathPoints.length);
    const half = progressPointIndex(toolpath, 60);
    expect(half).toBeGreaterThan(0);
    expect(half).toBeLessThan(toolpath.pathPoints.length);
  });

  it('counts the points of arcs by their line, however many of them a line makes', () => {
    const arcs = Array.from({ length: 10 }, () => 'G3 X0 Y0 I5 J0');
    const straight = Array.from({ length: 10 }, (_, i) => `G1 X${i + 1} Y0`);
    const text = ['G1 X0 Y0 F100', ...arcs, ...straight].join('\n') + '\n';
    const toolpath = parseGCode(text);
    const byteOfLine = (line: number) => text.split('\n').slice(0, line).join('\n').length + 1;
    const percentAt = (line: number) => ((byteOfLine(line) + 0.5) / text.length) * 100;
    const pointsOfLine = (line: number) => toolpath.lines.filter(l => l <= line).length;
    // Half way through the lines, the arcs are done: well past half of the points.
    expect(progressPointIndex(toolpath, percentAt(11))).toBe(pointsOfLine(11));
    expect(pointsOfLine(11) / toolpath.pathPoints.length).toBeGreaterThan(0.9);
    expect(progressPointIndex(toolpath, percentAt(16))).toBe(pointsOfLine(16));
  });

  it('counts the progress in bytes', () => {
    const text = '(äöü äöü äöü äöü äöü)\nG1 X10 F100\nG1 X20\n';
    const toolpath = parseGCode(text);
    const bytes = new TextEncoder().encode(text).length;
    const firstLine = new TextEncoder().encode('(äöü äöü äöü äöü äöü)\n').length;
    expect(progressPointIndex(toolpath, ((firstLine - 1) / bytes) * 100)).toBe(0);
    expect(progressPointIndex(toolpath, ((firstLine + 0.5) / bytes) * 100)).toBe(toolpath.lines.filter(l => l <= 1).length);
    expect(progressPointIndex(toolpath, 100)).toBe(toolpath.pathPoints.length);
  });

  describe('snapping to the tool', () => {
    // Two passes around a 10 mm square, at Z -1 and Z -2.
    const square = (z: number) => [new Vector3(10, 0, z), new Vector3(10, 10, z), new Vector3(0, 10, z), new Vector3(0, 0, z)];
    const points = [new Vector3(0, 0, 5), new Vector3(0, 0, -1), ...square(-1), new Vector3(0, 0, -2), ...square(-2)];

    it('splits at the tool when the read position runs ahead', () => {
      // File read up to the second pass's second side, tool halfway along the first side of the first pass.
      const split = snapProgressToTool(points, 9, new Vector3(5, 0, -1));
      expect(split?.index).toBe(2);
      expect(split?.point.toArray()).toEqual([5, 0, -1]);
    });

    it('tells stacked passes apart by depth', () => {
      expect(snapProgressToTool(points, 10, new Vector3(5, 0, -2))?.index).toBe(7);
    });

    it('falls back to the read position without a nearby tool', () => {
      expect(snapProgressToTool(points, 4, null)?.index).toBe(4);
      expect(snapProgressToTool(points, 4, new Vector3(50, 50, 0))?.point.toArray()).toEqual(points[3]!.toArray());
      expect(snapProgressToTool(points, 0, new Vector3(5, 0, -1))).toBeNull();
    });

    it('draws a trail of the given length behind the tool', () => {
      const trail = trailBehind(points, { index: 3, point: new Vector3(10, 4, -1) }, 6);
      expect(trail.map(p => p.toArray())).toEqual([
        [8, 0, -1],
        [10, 0, -1],
        [10, 4, -1],
      ]);
    });
  });

  describe('ASCII fast-path byte offset parity', () => {
    function referenceProgressPointIndex(text: string, lines: number[], pointCount: number, percent: number): number {
      if (!pointCount) return 0;
      const encoder = new TextEncoder();
      const rawLines = text.split('\n');
      const lineEnds = new Uint32Array(rawLines.length);
      let offset = 0;
      for (let i = 0; i < rawLines.length; i++) {
        offset += encoder.encode(rawLines[i]!).length + 1;
        lineEnds[i] = offset;
      }
      const totalBytes = encoder.encode(text).length;
      const byte = (percent / 100) * totalBytes;
      let linesRead = 0;
      if (byte >= totalBytes) {
        linesRead = lineEnds.length;
      } else {
        let lo = 0;
        let hi = lineEnds.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (lineEnds[mid]! <= byte) lo = mid + 1;
          else hi = mid;
        }
        linesRead = lo;
      }
      if (linesRead === 0) return 0;
      let lo = 0;
      let hi = lines.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (lines[mid]! <= linesRead) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }

    it('matches UTF-8 byte offsets identically for ASCII G-code with and without trailing newline', () => {
      const asciiWithNewline = [
        '(header comment)',
        'G21 G90',
        'G0 X0 Y0 Z5',
        'G1 Z-1 F200',
        'G1 X25 Y0 F600',
        'G3 X25 Y20 I0 J10',
        'G1 X0 Y20',
        'G1 X0 Y0',
        '',
      ].join('\n');
      const asciiNoTrailing = asciiWithNewline.slice(0, -1);

      for (const text of [asciiWithNewline, asciiNoTrailing]) {
        const tp = parseGCode(text);
        const total = text.length;
        for (let b = 0; b <= total; b++) {
          const pct = (b / total) * 100;
          expect(progressPointIndex(tp, pct)).toBe(referenceProgressPointIndex(text, tp.lines, tp.pathPoints.length, pct));
        }
      }
    });

    it('matches UTF-8 byte offsets identically for multi-byte UTF-8 G-code', () => {
      const utf8Text = [
        '(Fräsen € — テスト 🛠️)',
        'G21 G90',
        'G0 X0 Y0 Z5',
        '(Übergang 日本語)',
        'G1 Z-1 F200',
        'G1 X15 Y0',
        'G3 X15 Y10 I0 J5',
        'G1 X0 Y10',
      ].join('\n');
      const tp = parseGCode(utf8Text);
      const totalBytes = new TextEncoder().encode(utf8Text).length;
      expect(totalBytes).toBeGreaterThan(utf8Text.length);
      for (let b = 0; b <= totalBytes; b++) {
        const pct = (b / totalBytes) * 100;
        expect(progressPointIndex(tp, pct)).toBe(referenceProgressPointIndex(utf8Text, tp.lines, tp.pathPoints.length, pct));
      }
    });
  });

  describe('resolveJobProgressSplit snapshot cache', () => {
    it('reuses cached ProgressSplit for identical scalar snapshots and invalidates on any scalar change', () => {
      const tpA = parseGCode('G21 G90\nG0 X0 Y0 Z5\nG1 Z-1 F200\nG1 X20 Y0 F500\nG1 X20 Y20\nG1 X0 Y20\n');
      const tpB = parseGCode('G21 G90\nG0 X0 Y0 Z5\nG1 Z-1 F200\nG1 X30 Y0 F500\nG1 X30 Y30\n');

      const first = resolveJobProgressSplit(tpA, 'sd/camnc.gcode', 75, { x: 10, y: 0, z: -1 }, 0, { x: 0, y: 0 });
      expect(first).not.toBeNull();
      expect(first!.point.x).toBeCloseTo(10);

      // Fresh wrapper objects with identical scalar coordinates hit the cache and return the exact same object.
      const hit = resolveJobProgressSplit(tpA, 'sd/camnc.gcode', 75, { x: 10, y: 0, z: -1 }, 0, { x: 0, y: 0 });
      expect(hit).toBe(first);

      // Changing any scalar field invalidates and returns a freshly computed split.
      const byPercent = resolveJobProgressSplit(tpA, 'sd/camnc.gcode', 85, { x: 10, y: 0, z: -1 }, 0, { x: 0, y: 0 });
      expect(byPercent).not.toBe(first);

      const base = resolveJobProgressSplit(tpA, 'sd/camnc.gcode', 85, { x: 10, y: 0, z: -1 }, 0, { x: 0, y: 0 });
      expect(base).toBe(byPercent);

      expect(resolveJobProgressSplit(tpA, 'sd/other.gcode', 85, { x: 10, y: 0, z: -1 }, 0, { x: 0, y: 0 })).not.toBe(base);
      expect(resolveJobProgressSplit(tpA, 'sd/other.gcode', 85, { x: 11, y: 0, z: -1 }, 0, { x: 0, y: 0 })).not.toBeNull();

      const preX = resolveJobProgressSplit(tpA, 'sd/other.gcode', 85, { x: 11, y: 0, z: -1 }, 0, { x: 0, y: 0 });
      expect(resolveJobProgressSplit(tpA, 'sd/other.gcode', 85, { x: 11, y: 0.5, z: -1 }, 0, { x: 0, y: 0 })).not.toBe(preX);

      const preZ = resolveJobProgressSplit(tpA, 'sd/other.gcode', 85, { x: 11, y: 0.5, z: -1 }, 0, { x: 0, y: 0 });
      expect(resolveJobProgressSplit(tpA, 'sd/other.gcode', 85, { x: 11, y: 0.5, z: -1.5 }, 0, { x: 0, y: 0 })).not.toBe(preZ);

      const preWco = resolveJobProgressSplit(tpA, 'sd/other.gcode', 85, { x: 11, y: 0.5, z: -1.5 }, 0, { x: 0, y: 0 });
      expect(resolveJobProgressSplit(tpA, 'sd/other.gcode', 85, { x: 11, y: 0.5, z: -1.5 }, 2, { x: 0, y: 0 })).not.toBe(preWco);

      const preOffset = resolveJobProgressSplit(tpA, 'sd/other.gcode', 85, { x: 11, y: 0.5, z: -1.5 }, 2, { x: 0, y: 0 });
      expect(resolveJobProgressSplit(tpA, 'sd/other.gcode', 85, { x: 11, y: 0.5, z: -1.5 }, 2, { x: 5, y: 0 })).not.toBe(preOffset);
      expect(resolveJobProgressSplit(tpA, 'sd/other.gcode', 85, { x: 11, y: 0.5, z: -1.5 }, 2, { x: 5, y: 4 })).not.toBe(preOffset);

      // Null result (0% progress) is also cached cleanly.
      const null1 = resolveJobProgressSplit(tpB, 'sd/camnc.gcode', 0, null, 0, { x: 0, y: 0 });
      const null2 = resolveJobProgressSplit(tpB, 'sd/camnc.gcode', 0, null, 0, { x: 0, y: 0 });
      expect(null1).toBeNull();
      expect(null2).toBeNull();
    });
  });
});
