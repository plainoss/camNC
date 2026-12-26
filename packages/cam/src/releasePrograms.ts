import { rotateAboutOrigin, transformOperation } from './board';
import { postProgram } from './gcode';
import { checkGcodeSafety, type SafetyFilter } from './safety';
import { setupSheet } from './setupSummary';
import { freePartsProgram, kDefaultSkin } from './tabPlan';
import { tabRemovalProgram } from './tabRemoval';
import { estimateProgramTime } from './timing';
import { toolIdentityKey } from './toolIdentity';
import { DEFAULT_SETTINGS, stepdownFor, type CamSettings, type PartCam } from './toolpaths';
import type { BoardRequest, ReleaseProgram } from './plan';
import { opSummaries } from './planSummary';

// The guided programs `planBoard` adds after a board's cutting (cutting parts free, removing tabs), and turning a
// program like the board lies on the bed. Split out of plan.ts.

/**
 * The guided programs after the cutting, from the board as laid out (not turned on the bed): `freePartsProgram` for
 * parts that keep a skin or the layer on the tape, `tabRemovalProgram` for "tabs + guided removal". They follow the
 * outlines' finished paths.
 */
export function releasePrograms(
  flat: PartCam,
  board: BoardRequest,
  settings: Partial<CamSettings>,
  turned: boolean,
  perPart: boolean,
  keep?: SafetyFilter
) {
  const feed = settings.finishFeed ?? (settings.feed ?? 1800) * (settings.finalFeedFactor ?? 0.5);
  const plungeFeed = settings.plungeFeed ?? 480;
  const finalZ = settings.finalZ ?? -0.3;
  const flipped = turned ? { turned: { h: board.h } } : {};
  const taped = board.holdDown === 'fixture-tape';
  const out: ReleaseProgram[] = [];
  const pauses = (n: number, what: string) => `${n} ${n === 1 ? 'pause' : 'pauses'}: ${what}`;
  const add = (
    kind: ReleaseProgram['kind'],
    title: string,
    note: (n: number) => string,
    cam: PartCam,
    layer: number,
    more: Partial<ReleaseProgram>
  ) => {
    if (!cam.operations.length) return;
    const count = cam.operations.filter(o => o.pauseAfter || o.pauseBefore).length;
    const minZ = turned ? flat.stockTop - layer + finalZ : finalZ;
    const made = releaseProgram(kind, title, note(count), count, cam, board, settings, minZ, rotationDeg, keep);
    out.push({ ...made, turned, ...more });
  };
  const rotationDeg = sideRotation(board, turned);
  const turn = rotateAboutOrigin(rotationDeg);
  if (flat.holding?.some(h => h.how === 'skin')) {
    const program = freePartsProgram(flat, {
      feed,
      plungeFeed,
      finalZ,
      ...flipped,
      pause: !taped, // Taped down: nothing to take out in between.
      stepdown: t => stepdownFor(t, { ...DEFAULT_SETTINGS, ...settings }),
    });
    add(
      'free',
      'Cut the parts free',
      n => (taped ? 'No pauses: take the parts off the tape at the end' : pauses(n, n === 1 ? 'take out the part' : 'take out each part')),
      turnCam(program.cam, turn),
      board.skin ?? kDefaultSkin,
      { parts: program.parts.map(p => ({ ...p, at: turn2(turn, p.at) })) }
    );
  }
  if (board.holdDown === 'tabs-guided') {
    const program = tabRemovalProgram(flat, {
      feed,
      plungeFeed,
      ...flipped,
      ...(perPart && { perPart }),
    });
    add(
      'tabs',
      'Remove the tabs',
      n => pauses(n, perPart ? (n === 1 ? 'take out the part' : 'take out each part') : 'hold the part at each tab'),
      turnCam(program.cam, turn),
      board.tabs.height,
      { perPart, tabs: program.tabs.map(t => ({ ...t, at: turn2(turn, t.at), hold: turn2(turn, t.hold) })) }
    );
  }
  return out;
}

/**
 * G-code, numbers and safety checks of one guided program. `minZ`: turned over, the program cuts from the new top, so
 * the limit is what it has to cut through plus the usual depth past it, not the depth below the spoilboard's surface.
 */
function releaseProgram(
  kind: ReleaseProgram['kind'],
  title: string,
  note: string,
  pauses: number,
  cam: PartCam,
  board: BoardRequest,
  settings: Partial<CamSettings>,
  minZ: number,
  rotationDeg: number,
  keep: SafetyFilter = () => true
): ReleaseProgram {
  const { tool } = cam.operations[0]!;
  const size: [number, number, number] = [board.w, board.h, board.stockTop];
  const { gcode, setup } = postProgram(cam, {
    partName: `Board ${board.name}: ${title}`,
    board: board.name,
    stockSize: size,
    spindleRpm: settings.spindleRpm,
    spindle: settings.spindle,
  });
  const timing = estimateProgramTime(gcode);
  setup.timing = timing;
  return {
    kind,
    title,
    gcode,
    timeMin: timing.estimatedAutomaticSeconds / 60,
    timing,
    setup,
    setupSheet: setupSheet(setup),
    tool: tool.number,
    diameter: tool.diameter,
    toolKey: toolIdentityKey(tool),
    pauses,
    note,
    ops: opSummaries(cam, cam.stockTop).map(op => ({ ...op, program: { kind, title, note } })),
    safety: checkGcodeSafety(gcode, {
      stockTop: cam.stockTop,
      size: [size[0], size[1]],
      rotationDeg,
      minZ,
      toolRadius: tool.diameter / 2,
    })
      .filter(i => keep(i, tool.diameter / 2))
      .map(i => `${title}: ${i.message}`),
    turned: false,
  };
}

/** The angle a side of the board lies at on the bed. Turned over it can lie differently; unless corrected, like side A. */
export const sideRotation = (board: BoardRequest, turned: boolean) =>
  (turned ? board.sideBRotationDeg : undefined) ?? board.rotationDeg ?? 0;
/** Board coordinates -> the program's: turned like the board lies on the bed. */
const turn2 = (turn: ReturnType<typeof rotateAboutOrigin>, p: { x: number; y: number }) => {
  const [x, y] = turn([p.x, p.y, 0]);
  return { x, y };
};
/** A program turned like the board lies on the bed, with its cutting-transition evidence turned along with its passes. */
export const turnCam = (cam: PartCam, turn: ReturnType<typeof rotateAboutOrigin>): PartCam => ({
  ...cam,
  stockSummary: undefined,
  stockFootprint: cam.stockFootprint?.map(path =>
    path.map(point => {
      const [x, y] = turn([point.x, point.y, 0]);
      return { x, y };
    })
  ),
  operations: cam.operations.map(op => transformOperation(op, turn)),
});
