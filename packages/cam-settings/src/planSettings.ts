import type { CamSettings, HoleChoice, LibraryTool, Tool } from '@wbcnc/cam';
import { DEFAULT_CUT_THROUGH, MATERIALS } from '@wbcnc/cam/settings';
import { resolveCutting, savedCuttingFor, type CuttingData } from './index';

export type MaterialKey = keyof typeof MATERIALS;

/** Native keys name source loops; imported models retain their through-hole indices. */
export type HoleChoices = Record<string, Record<string, HoleChoice>>;

/** What the Plan step lets you choose; stored with the job. */
export interface PlanSettingsV1 {
  bit: LibraryTool;
  /** Optional smaller bit for features the main bit can't reach; boards then pause once to swap. */
  smallBit?: LibraryTool;
  /** The ball end mill that finishes rounded edges; unset: the largest ball bit offered (see `roundBallFor`). */
  roundBall?: LibraryTool;
  material: MaterialKey;
  /** How far the final pass cuts below the board into the spoilboard, mm. */
  cutBelow: number;
  /** Cutting data for the main bit in this job only, over what's saved for the bit + material. */
  cutting?: Partial<CuttingData>;
  /** Explicitly excluded instance IDs, until the user chooses Include again, even after geometry is repaired. */
  leaveOut?: string[];
  /** Bottom skin thickness, mm (default 1). */
  skin?: number;
  /** Part ID -> native loop ID (or imported hole index) -> choice for its middle. */
  holes?: HoleChoices;
  /** Set while camNC picked the main bit for the deepest cut (mm, from the stock top); gone once the user picks one. */
  autoBit?: { depth: number };
  /** The user picked the main bit: it stays, whatever the cut depth. */
  bitChosen?: boolean;
  /**
   * Outlines and through holes get a finish lap: roughing stays the outline wall finish off the wall, then a lap cuts
   * it to size. Off (default): one lap per stepdown straight to size.
   */
  finishLap?: boolean;
  /** How the bit gets down into pockets and outlines: straight down (default, a center-cutting bit) or on a ramp. */
  entry?: 'plunge' | 'ramp';
}

/** Whether the job's outlines get a finish lap (off unless switched on). */
export const finishLapOn = (p: Pick<PlanSettingsV1, 'finishLap'>) => p.finishLap === true;

/** How the job's bits get down into pockets and outlines (plunge unless set to ramp). */
export const entryOf = (p: Pick<PlanSettingsV1, 'entry'>) => p.entry ?? 'plunge';

/** The plan with this hole's choice set, for every copy of the part; no choice: its size and time decide again. */
export function withHoleChoice(p: PlanSettingsV1, partId: string, hole: string | number, choice: HoleChoice | undefined): PlanSettingsV1 {
  const choices = { ...p.holes?.[partId] };
  if (choice) choices[hole] = choice;
  else delete choices[hole];
  return { ...p, holes: { ...p.holes, [partId]: choices } };
}

/**
 * The built-in bit: no library values, so its cutting data shows as the defaults. Its flute length is a common 1/8″
 * bit's (1/2″): jobs on thicker stock start on a longer bit (`autoBitPlan`).
 */
export const kDefaultBit: LibraryTool = { number: 1, diameter: 3.175, name: '1/8″ flat', fluteLength: 12.7 };

/** The ball end mill rounded edges are finished with when none is imported: ⌀6, cautious cutting data for hardwood. */
export const kRoundBall: LibraryTool = {
  number: 21,
  diameter: 6,
  shape: 'ball',
  name: '6 mm ball end',
  flutes: 2,
  feed: 1200,
  plungeFeed: 300,
  rpm: 18000,
  stepdown: 1,
};

/** Whether a bit is a ball end mill, which only finishes rounded edges. */
export const isBallBit = (b: Pick<LibraryTool, 'shape'>) => b.shape === 'ball';

/**
 * The ball end mill that finishes rounded edges: the job's choice, else the largest of the user's own ball bits among
 * `offered` (imported or added by hand), else the built-in one.
 */
export function roundBallFor(p: Pick<PlanSettingsV1, 'roundBall'>, offered: LibraryTool[]): LibraryTool {
  if (p.roundBall) return p.roundBall;
  const balls = offered.filter(isBallBit).filter(b => b !== kRoundBall);
  return balls.reduce<LibraryTool | undefined>((best, b) => (!best || b.diameter > best.diameter ? b : best), undefined) ?? kRoundBall;
}

export const kBuiltInBits: LibraryTool[] = [
  kDefaultBit,
  { number: 2, diameter: 3.175, name: '1/8″ compression', flutes: 2, fluteLength: 25, feed: 2400, plungeFeed: 360, rpm: 15000 },
  { number: 5, diameter: 3, name: '3 mm flat', flutes: 2, fluteLength: 12 },
  { number: 3, diameter: 6, name: '6 mm flat', flutes: 2, fluteLength: 32, feed: 1800, plungeFeed: 330, rpm: 30000 },
  { number: 4, diameter: 8, name: '8 mm flat', flutes: 2, fluteLength: 32, feed: 3000, plungeFeed: 480, rpm: 30000 },
  kRoundBall,
];

export const kDefaultPlan: PlanSettingsV1 = {
  bit: kDefaultBit,
  material: 'oak',
  cutBelow: DEFAULT_CUT_THROUGH,
};

/**
 * The bit new corner relief starts at: the job's main bit. CAM warns when a board's widest bit is wider than a part's
 * relief, so relief sized for the optional small bit would come out rounded.
 */
export const plannedReliefBit = (plan: Pick<PlanSettingsV1, 'bit' | 'smallBit'> = kDefaultPlan): number => plan.bit.diameter;

/** This job's overrides for the main bit. */
export const jobCutting = (p: PlanSettingsV1): Partial<CuttingData> => p.cutting ?? {};

/** The most radial stock one full-depth outline lap takes, mm. */
const kMaxOutlineSkim = 0.2;

/** A ball bit as CAM cuts with it: its library feeds, else the built-in ball's cautious ones. */
function roundBallTool(b: LibraryTool, taken: number[]): Tool {
  return {
    // Its own number in the program's tools table, apart from the job's flat bits.
    number: taken.includes(b.number) ? Math.max(...taken) + 1 : b.number,
    diameter: b.diameter,
    shape: 'ball',
    name: b.name,
    guid: b.guid,
    flutes: b.flutes,
    fluteLength: b.fluteLength,
    stickout: b.stickout,
    feed: b.feed ?? kRoundBall.feed,
    plungeFeed: b.plungeFeed ?? kRoundBall.plungeFeed,
    rpm: b.rpm ?? kRoundBall.rpm,
    stepdown: b.stepdown ?? kRoundBall.stepdown,
  };
}

/**
 * The CAM settings for one board's material. `saved`: the cutting data saved per bit + material (`useCuttingData`);
 * each bit cuts by its own. The settings' own feeds and speed are the main bit's: it cuts the outlines, and what follows
 * them (freeing the parts, removing tabs).
 */
export function toCamSettings(
  p: PlanSettingsV1,
  material: MaterialKey = p.material,
  saved: Record<string, Partial<CuttingData>> = {}
): Partial<CamSettings> {
  const bits = [p.bit, ...(p.smallBit && p.smallBit.diameter < p.bit.diameter ? [p.smallBit] : [])];
  const cut = bits.map(
    (b, i) => resolveCutting(b, material, savedCuttingFor(saved, b, material), i === 0 ? jobCutting(p) : undefined).values
  );
  const main = cut[0]!;
  return {
    // Distinct tool numbers, so the program's tools table and swaps name them apart.
    tools: bits.map((b, i) => ({
      number: i === 0 ? b.number : Math.max(b.number, p.bit.number + 1),
      diameter: b.diameter,
      name: b.name.toLowerCase().includes('flat') ? b.name : `flat end mill: ${b.name}`,
      guid: b.guid,
      presetId: b.presetId,
      presetName: b.presetName,
      flutes: b.flutes,
      stickout: b.stickout,
      stepdown: cut[i]!.stepdown,
      feed: cut[i]!.feed,
      plungeFeed: cut[i]!.plungeFeed,
      rampFeed: cut[i]!.rampFeed,
      leadFeed: cut[i]!.leadFeed,
      leadOutFeed: cut[i]!.leadOutFeed,
      finishFeed: cut[i]!.finishFeed,
      reducedFeed: cut[i]!.reducedFeed,
      transitionFeed: cut[i]!.transitionFeed,
      rpm: cut[i]!.rpm,
      stepover: cut[i]!.stepover,
      finalFeedFactor: cut[i]!.finalFeedFactor,
      fluteLength: b.fluteLength,
    })),
    // Edges a design rounds over are finished with a ball end where no roundover bit of their radius is set up.
    roundBall: roundBallTool(
      p.roundBall ?? kRoundBall,
      bits.map((b, i) => (i === 0 ? b.number : Math.max(b.number, p.bit.number + 1)))
    ),
    material: MATERIALS[material],
    feed: main.feed,
    plungeFeed: main.plungeFeed,
    rampFeed: main.rampFeed,
    leadFeed: main.leadFeed,
    leadOutFeed: main.leadOutFeed,
    finishFeed: main.finishFeed,
    reducedFeed: main.reducedFeed,
    transitionFeed: main.transitionFeed,
    stepoverFactor: main.stepover / p.bit.diameter,
    finalFeedFactor: main.finalFeedFactor,
    pocketWallAllowance: main.wallFinish,
    // The finish lap is a switch: off, outlines are cut straight to size, whatever wall finish the cutting data holds.
    leaveStock: finishLapOn(p) ? main.outlineFinish : 0,
    // More than a skim is too much for one full-depth lap.
    ...(finishLapOn(p) && main.outlineFinish > kMaxOutlineSkim && { profileFinishStepdown: main.stepdown }),
    profileEntry: entryOf(p),
    pocketEntry: entryOf(p),
    spindleRpm: main.rpm,
    finalZ: -p.cutBelow,
  };
}
