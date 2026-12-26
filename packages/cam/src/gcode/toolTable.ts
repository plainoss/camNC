export type ToolInfo = {
  tool: number;
  diameter: number;
  taper?: number;
  /** Corner radius (CR=): half the diameter on a ball end mill. */
  cornerRadius?: number;
  /** Roundover radius (ROUNDOVER R=): quarter-round flank radius in mm. */
  roundoverRadius?: number;
  /** Roundover tip diameter (TIP=): flat/bearing tip diameter in mm (0 for pointed). */
  tipDiameter?: number;
  name: string;
  isFlat: boolean;
};

/** Try to guess tool information from CAM tool-table comments in G-code. */
export function parseToolInfo(gcode: string): ToolInfo[] {
  const lines = gcode.split(/\r?\n/);
  const toolInfo: ToolInfo[] = [];
  const seenTools = new Set<number>();
  // The regex captures:
  //  - Group 1: the tool number (after "T")
  //  - Group 2: the diameter from D=...
  //  - Group 3 (optional): the corner radius from CR=...
  //  - Group 4 (optional): the taper value from TAPER=...deg
  //  - Group 5 (optional): the roundover radius from ROUNDOVER R=...
  //  - Group 6 (optional): the roundover tip diameter from TIP=...
  //  - Group 7: the tool name (after the final "-" delimiter)
  // It handles lines starting with either '(' or ';' and accepts either a closing parenthesis or end-of-line.
  const toolRegex =
    /[;(]\s*T(\d+)\s+D=(\d+(?:\.\d*)?)(?:\s+CR=(\d*(?:\.\d*)?))?(?:\s+TAPER=(\d+(?:\.\d*)?)deg)?(?:\s+ROUNDOVER R=(\d*(?:\.\d*)?))?(?:\s+TIP=(\d*(?:\.\d*)?))?(?:\s+-\s+ZMIN=-?\d*(?:\.\d*)?)?\s+-\s+(.+?)(?:\s*\)|\s*$)/gm;

  for (let i = 0; i < lines.length; i++) {
    if (!/tools table:/i.test(lines[i]!)) continue;
    // Limit to 10 lines below each "Tools Table:" line
    const searchLines = lines.slice(i + 1, i + 11).join('\n');
    toolRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = toolRegex.exec(searchLines)) !== null) {
      const [, toolRaw, diameterRaw, cornerRaw, taperRaw, roundoverRaw, tipRaw, nameRaw] = match;
      if (!toolRaw || !diameterRaw || !nameRaw) continue;
      const toolNumber = parseInt(toolRaw, 10);
      if (seenTools.has(toolNumber)) continue;
      seenTools.add(toolNumber);
      const diameter = parseFloat(diameterRaw);
      const cornerRadius = cornerRaw ? parseFloat(cornerRaw) : undefined;
      const taper = taperRaw ? parseFloat(taperRaw) : undefined;
      const parsedRoundover = roundoverRaw ? parseFloat(roundoverRaw) : undefined;
      const roundoverRadius =
        parsedRoundover !== undefined && Number.isFinite(parsedRoundover) && parsedRoundover > 0 ? parsedRoundover : undefined;
      const parsedTip = tipRaw ? parseFloat(tipRaw) : undefined;
      const tipDiameter = parsedTip !== undefined && !Number.isNaN(parsedTip) ? parsedTip : undefined;
      const name = nameRaw.trim();
      const isFlat = name.toLowerCase().includes('flat');
      toolInfo.push({
        tool: toolNumber,
        diameter,
        ...(taper !== undefined && { taper }),
        ...(cornerRadius && { cornerRadius }),
        ...(roundoverRadius !== undefined && { roundoverRadius }),
        ...(tipDiameter !== undefined && { tipDiameter }),
        name,
        isFlat,
      });
    }
  }

  return toolInfo;
}
