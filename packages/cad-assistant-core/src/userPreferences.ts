/**
 * Explicit user preference & override detection for assistant acceptance gates.
 *
 * Safe defaults apply whenever the user does not explicitly ask otherwise:
 * - Verified load-bearing seating patterns (panelChair, frameStool, stepStool) for generic chairs/stools
 * - Enclosed 360-degree mortises, joined assemblies, and reachable toolpaths
 * - Single-sided milled parts (avoiding board flips unless asked or accepted)
 *
 * When the user explicitly asks for a specific non-default construction, joinery style, or
 * two-sided milling (or confirms when asked), these helpers relax the rigid hard block so the
 * assistant can fulfill the request while still surfacing clear non-blocking warnings.
 */

export interface ConversationMessageLike {
  role: 'user' | 'assistant' | 'tool';
  /** Application-authored design lifecycle event rather than a user request. */
  event?: boolean;
  proposalOutcome?: 'applied' | 'discarded';
  text: string;
  /** Optional assistant tool calls (e.g. ask_user) so short replies like "Yes" can be paired with the question. */
  calls?: readonly { name: string; arguments?: Record<string, unknown> }[];
}

const kGlueFree =
  /\b(?:glue[- ]?free|no[- ]?glue|without\s+(?:any\s+)?(?:wood\s+)?glue|snap[- ]?fit|press[- ]?fit|dry[- ]?fit|interlocking|friction[- ]?fit|no\s+fasteners?)\b/i;

const kExplicitNoGlue =
  /\b(?:glue[- ]?free|no[- ]?glue|without\s+(?:any\s+)?(?:wood\s+)?glue|don't\s+glue|do\s+not\s+glue|never\s+glue)\b/gi;

const kNegatedGlueFree =
  /\b(?:not|no\s+longer|never\s+mind|forget|skip|don't\s+(?:need|want)|do\s+not\s+(?:need|want))\s+(?:about\s+)?(?:being\s+|an?\s+)?(?:glue[- ]?free|no[- ]?glue|dry[- ]?fit|snap[- ]?fit|press[- ]?fit|friction[- ]?fit)\b/gi;

/** Explicit glued construction (evaluated after stripping explicit no-glue phrases). */
const kGluedConstruction =
  /\b(?:glued(?:\s+together|\s+up|\s+joints?)?|glue[- ]?up|(?:with|using|use)\s+(?:wood\s+)?glue|glue\s+(?:it|them|the\s+(?:joints?|chair|stool|parts?|pieces?|boards?|panels?|frame|box))(?:\s+together)?|glue\s+(?:[\w.-]+\s+){1,5}together)\b/i;

/**
 * Chronological, negation-aware glue-free preference detector.
 * Honors reversals (e.g. "glue-free" followed later by "actually never mind glue-free, I'll glue it").
 */
export function isGlueFreePreference(requests: readonly string[] = []): boolean {
  let glueFree = false;
  for (const text of requests) {
    const withoutNegatedGlueFree = text.replace(kNegatedGlueFree, '');
    const negatedGlueFree = withoutNegatedGlueFree !== text;
    const withoutNoGlue = withoutNegatedGlueFree.replace(kExplicitNoGlue, '');
    const explicitNoGlue = withoutNoGlue !== withoutNegatedGlueFree;
    if (explicitNoGlue) {
      glueFree = true;
    } else if (negatedGlueFree || kGluedConstruction.test(withoutNoGlue)) {
      glueFree = false;
    } else if (kGlueFree.test(withoutNegatedGlueFree)) {
      glueFree = true;
    }
  }
  return glueFree;
}

/** Chair / stool mentions (excluding negated forms like "not a chair"). */
const kChairWord = /\bchairs?\b/i;
const kNegatedChair = /\b(?:not|no|isn't|without)\s+(?:an?\s+|the\s+)?chairs?\b/gi;
const kStoolWord = /\bstools?\b/i;
const kNegatedStool = /\b(?:not|no|isn't|without)\s+(?:an?\s+|the\s+)?stools?\b/gi;

/** Explicit request to use the built-in verified seating patterns again. */
const kStandardSeatingPattern =
  /\b(?:use|switch\s+to|stick\s+(?:with|to)|back\s+to)\s+(?:the\s+)?(?:standard\s+|verified\s+|built[- ]?in\s+)?(?:seating\s+patterns?|panelChair|frameStool|stepStool)\b/i;

const kNegatedFlushOrBlind =
  /\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:want|use)|do\s+not\s+(?:want|use))\s+(?:any\s+)?(?:flush|hidden|concealed|blind|stopped|recessed)\s+(?:mortise(?:s|-and-tenon)?|tenons?|joints?|joinery|dados?|sides?|edges?|exterior|outer|faces?|construction|design|look)\b/gi;

/** Explicit non-protruding / flush / hidden / blind / unkeyed seating joinery that panelChair cannot express. */
const kCustomSeatingFlushOrBlind = [
  /\b(?:non[- ]?protruding|no\s+protruding|without\s+(?:any\s+)?protruding|not\s+protrud(?:e|ing)|don't\s+protrude|do\s+not\s+protrude)\b/i,
  /\b(?:non[- ]?overlapping|no\s+overlapping|without\s+(?:any\s+)?overlapping|don't\s+overlap|do\s+not\s+overlap)\b/i,
  /\b(?:nothing\s+(?:sticking|sticks?)\s+out|no\s+(?:\w+\s+)?sticking[- ]?out|don't\s+stick\s+out|do\s+not\s+stick\s+out)\b/i,
  /\b(?:flush|hidden|concealed|blind|stopped|recessed)\s+(?:mortise(?:s|-and-tenon)?|tenons?|joints?|joinery|dados?)\b/i,
  /\b(?:mortises?|tenons?|joints?|joinery)\s+(?:that\s+are\s+|are\s+|be\s+|should\s+be\s+)?(?:flush|hidden|concealed|blind|stopped|recessed)\b/i,
  /\bflush\s+(?:modern\s+|wooden\s+|plywood\s+)?(?:chair|stool|sides?|edges?|exterior|outer|faces?|construction|design|look)\b/i,
  /\bkeep\s+(?:the\s+)?(?:outside|exterior|sides?|faces?)\s+flush\b/i,
  /\b(?:no|not|without|don't\s+want|do\s+not\s+want|remove|hide)\s+(?:any\s+)?(?:the\s+|those\s+)?(?:keys?|wedges?|protruding\s+\w+|sticking[- ]?out\s+\w+|through[- ]?tenons?|exposed\s+(?:tenons?|joints?|keys?|ends?))\b/i,
  /\bunkeyed\b/i,
];

/** Explicit non-pattern joinery techniques requested by the user (excludes interlocking/flat-pack/knock-down which panelChair already provides). */
const kCustomSeatingJoineryWord = String.raw`(?:finger[- ]?joints?|finger[- ]?jointed|box[- ]?joints?|dovetails?|half[- ]?laps?|lap[- ]?joints?|bridle[- ]?joints?|miter(?:ed)?[- ]?joints?|butt[- ]?joints?|rabbets?|rabbeted|dowels?|doweled|biscuit[- ]?joints?|domino(?:es|s)?|pocket[- ]?(?:holes?|screws?)|(?:with|using)\s+(?:wood\s+)?(?:screws?|bolts?)|screwed\s+(?:joints?|together|construction)|bolted\s+(?:joints?|together|construction)|slot[- ]?together|kerf[- ]?bent|bentwood|blind\s+mortises?|stopped\s+mortises?|stopped\s+dados?|sliding\s+dovetails?)`;
const kNegatedCustomSeatingJoinery = new RegExp(
  String.raw`\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:use|want)|do\s+not\s+(?:use|want))\s+(?:any\s+)?${kCustomSeatingJoineryWord}\b`,
  'gi'
);
const kCustomSeatingJoinery = new RegExp(String.raw`\b${kCustomSeatingJoineryWord}\b`, 'i');

const kCustomSeatingFormWord = String.raw`(?:cantilever(?:ed)?|rocking|rocker|folding|collapsible|adirondack|lounge|sling|butterfly|saddle|tri[- ]?leg|three[- ]?leg(?:ged)?|3[- ]?leg(?:ged)?|x[- ]?frame|a[- ]?frame|trestle|sawhorse|stacking|stackable|nesting|curved[- ]?back|sculpted|armchair|arm\s*rests?|swivel)`;
const kNegatedCustomSeatingForm = new RegExp(
  String.raw`\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:want|use|add|include)|do\s+not\s+(?:want|use|add|include))\s+(?:any\s+|an?\s+|the\s+)?${kCustomSeatingFormWord}\b`,
  'gi'
);
const kCustomSeatingForm = new RegExp(String.raw`\b${kCustomSeatingFormWord}\b`, 'i');

/** Explicit custom/override phrasing for seating. */
const kCustomSeatingOverride = [
  /\b(?:custom|bespoke|hand[- ]?built|manual(?:ly)?|non[- ]?standard|freeform|custom[- ]?built)\s+(?:[a-z0-9-]+\s+){0,3}(?:chair|stool|seating|construction|joinery|design|frame|layout)\b/i,
  /\bfrom\s+scratch\b/i,
  /\b(?:without|skip|bypass|override|ignore|don't\s+use|do\s+not\s+use|instead\s+of|not\s+(?:a\s+|the\s+)?)\s*(?:the\s+)?(?:seating\s+|construction\s+|built[- ]?in\s+|standard\s+)?(?:patterns?|templates?|panelChair|frameStool|stepStool)\b/i,
  /\b(?:allow\s+custom|even\s+if\s+unverified|unverified\s+(?:chair|stool|seating|construction))\b/i,
];

const kAssistantCustomSeatingQuestion =
  /\b(?:custom\s+(?:[a-z0-9-]+\s+){0,2}(?:chair|stool|seating|construction|design|joinery)|unverified\s+(?:chair|stool|seating|construction)|non[- ]?pattern|instead\s+of\s+(?:the\s+)?(?:standard\s+|verified\s+)?(?:panelChair|frameStool|stepStool|seating\s+pattern))\b/i;
const kAssistantPreferStandardSeatingQuestion =
  /\b(?:should\s+i|would\s+you\s+(?:prefer|like)(?:\s+me)?\s+to|do\s+you\s+want(?:\s+me)?\s+to)\s+(?:use|stick\s+(?:with|to)|switch\s+to)\s+(?:the\s+)?(?:standard|verified|built[- ]?in|panelChair|frameStool|stepStool)\b/i;

const kNegatedOpenNotch =
  /\b(?:no|not|without|avoid(?:ing)?|fix|eliminate|prevent|don't\s+(?:leave|use|make|want|allow)|do\s+not\s+(?:leave|use|make|want|allow))\s+(?:any\s+)?(?:open[- ]?(?:edge\s+|ended\s+)?)?(?:edge\s+)?(?:notches?|c-notches?|open\s+mortises?|bridle\s+joints?)\b/i;
const kFallOutComplaint = /\b(?:fall(?:s|ing)?\s+out|slide(?:s|ing)?\s+out|won't\s+hold|doesn't\s+hold|don't\s+hold)\b/i;
const kExplicitOpenNotch = [
  /\b(?:open[- ]?edge|open[- ]?ended|open)\s+(?:notch(?:es)?|mortise(?:s)?|slot(?:s)?|dado(?:s|es)?)\b/i,
  /\bedge\s+notch(?:es)?\b/i,
  /\bbridle\s+joints?\b/i,
  /\bslide[- ]?in\s+(?:open\s+)?(?:edge\s+)?(?:slot(?:s)?|notch(?:es)?|mortise(?:s)?)\b/i,
  /\ballow\s+open[- ]?(?:edge\s+|joint\s+)?notch(?:es)?\b/i,
];

/** True when the user explicitly requests open edge notches / bridle joints instead of enclosed mortises. */
export function allowsOpenEdgeNotch(requests: readonly string[]): boolean {
  let allowed = false;
  for (const text of requests) {
    if (kNegatedOpenNotch.test(text) || kFallOutComplaint.test(text)) {
      allowed = false;
      continue;
    }
    if (kExplicitOpenNotch.some(re => re.test(text))) {
      allowed = true;
    }
  }
  return allowed;
}

const kNegatedButtJoint =
  /\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:use|want|make|leave)|do\s+not\s+(?:use|want|make|leave))\s+(?:any\s+)?(?:plain\s+|simple\s+|glued\s+|screwed\s+)?(?:butt[- ]?joints?|unjoined(?:\s+(?:parts?|panels?|boards?))?)\b/gi;
const kExplicitButtOrNoJoinery = [
  /\b(?:plain\s+|simple\s+|glued\s+|screwed\s+)?butt[- ]?joint(?:s|ed)?\b/i,
  /\b(?:no|without)\s+(?:cnc\s+|mechanical\s+)?(?:joinery|joints|mortises|tenons|tabs|slots|dados)\b/i,
  /\bunjoined\b/i,
  /\b(?:glue|screw|nail|fasten)\s+(?:the\s+)?(?:boards?|panels?|parts?|pieces?)\s+(?:directly|flat|butt)\b/i,
];
const kNegatedLoosePart =
  /\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:make|want|leave)|do\s+not\s+(?:make|want|leave))\s+(?:any\s+|an?\s+)?(?:loose|lift[- ]?off|removable|drop[- ]?in|unattached|free[- ]?resting)\s+(?:lid|cover|top|tray|insert|divider|shelf|panel|part|piece)s?\b/gi;
const kExplicitLooseOrRemovablePart = [
  /\b(?:loose|lift[- ]?off|removable|drop[- ]?in|unattached|free[- ]?resting|resting\s+on\s+top)\s+(?:lid|cover|top|tray|insert|divider|shelf|panel|part|piece)s?\b/i,
  /\b(?:lid|cover|tray|insert)\s+(?:that\s+)?(?:just\s+)?(?:sits|rests|lifts)\s+(?:loosely\s+)?(?:on\s+top|off)\b/i,
];
const kNegatedSeparatePieces =
  /\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:make|want|leave|use)|do\s+not\s+(?:make|want|leave|use))\s+(?:any\s+|an?\s+)?(?:(?:separate|standalone|independent|detached|individual)\s+(?:[a-z0-9-]+\s+)?(?:parts?|pieces?|brackets?|coasters?|panels?|plates?|signs?|blocks?|stands?|shelves?)|spaced\s+apart|exploded\s+view|floating\s+(?:shelves?|parts?))\b/gi;
const kExplicitSeparatePieces = [
  /\b(?:separate|standalone|independent|detached|individual)\s+(?:[a-z0-9-]+\s+)?(?:parts?|pieces?|brackets?|coasters?|panels?|plates?|signs?|blocks?|stands?|shelves?)\b/i,
  /\b(?:set|pack|pair|collection)\s+of\s+\d+\b/i,
  /\b(?:spaced\s+apart|exploded\s+view|floating\s+shelves?|allow\s+floating(?:\s+parts?)?)\b/i,
];

function evaluateUnjoinedPreferences(requests: readonly string[]): { butt: boolean; loose: boolean; separate: boolean; glueFree: boolean } {
  const glueFree = isGlueFreePreference(requests);
  let butt = false;
  let loose = false;
  let separate = false;
  for (const text of requests) {
    const cleanedButt = text.replace(kNegatedButtJoint, '');
    if (cleanedButt !== text) butt = false;
    if (kExplicitButtOrNoJoinery.some(re => re.test(cleanedButt))) butt = true;

    const cleanedLoose = text.replace(kNegatedLoosePart, '');
    if (cleanedLoose !== text) loose = false;
    if (kExplicitLooseOrRemovablePart.some(re => re.test(cleanedLoose))) loose = true;

    const cleanedSeparate = text.replace(kNegatedSeparatePieces, '');
    if (cleanedSeparate !== text) separate = false;
    if (kExplicitSeparatePieces.some(re => re.test(cleanedSeparate))) separate = true;
  }
  return { butt, loose, separate, glueFree };
}

/**
 * True when the user explicitly requests butt-jointed / no-joinery panels, loose/removable lids,
 * or separate standalone pieces (plain butt-joint exemption never overrides active glue-free requests,
 * while loose lids and separate pieces remain compatible with glue-free assemblies).
 */
export function allowsUnjoinedParts(requests: readonly string[]): boolean {
  const prefs = evaluateUnjoinedPreferences(requests);
  return (prefs.butt && !prefs.glueFree) || prefs.loose || prefs.separate;
}

/**
 * True ONLY when the user explicitly asks for multiple separate / spaced / standalone pieces
 * or an exploded layout (stricter than allowsUnjoinedParts: plain butt-jointed boards must still touch).
 */
export function allowsSeparateFloatingParts(requests: readonly string[]): boolean {
  return evaluateUnjoinedPreferences(requests).separate;
}

const kNegatedHandFinishOrManualCorners =
  /\b(?:no|not|never|without|avoid(?:ing)?|don't(?:\s+(?:want(?:\s+to)?|use))?|do\s+not(?:\s+(?:want(?:\s+to)?|use))?)\s+(?:any\s+|to\s+)?(?:hand[- ]?chisel(?:ing)?|chisel(?:ing)?(?:\s+out)?|square\s+out|hand[- ]?finish(?:ing)?|finish(?:ing)?\s+by\s+hand|file\s+out|square\s+inside\s+corners?|leave\s+(?:the\s+)?corners?\s+(?:rounded|uncut|unrelieved)|smaller\s+bit|second(?:ary)?\s+(?:smaller\s+)?(?:bit|pass)|two[- ]?bit)\b/gi;
const kExplicitWantDogbones = /\b(?:add|use|include|with)\s+dogbones?\b/i;
const kExplicitHandFinishOrManualCorners = [
  /\b(?:hand[- ]?chisel|chisel(?:\s+out)?|square\s+out|hand[- ]?finish|finish\s+by\s+hand|file\s+out)\b/i,
  /\b(?:no|without)\s+dogbones?\b/i,
  /\b(?:square\s+inside\s+corners?|leave\s+(?:the\s+)?corners?\s+(?:rounded|uncut|unrelieved))\b/i,
  /\b(?:smaller\s+bit\s+later|second(?:ary)?\s+(?:smaller\s+)?(?:bit|pass)|two[- ]?bit)\b/i,
  /\b(?:allow|ignore)\s+(?:unreachable\s+corners?|toolpath[- ]?missing)\b/i,
];

/** True when the user explicitly accepts hand-finishing tight corners/cuts or using a secondary smaller bit. */
export function allowsUnmachinedCornersOrCuts(requests: readonly string[]): boolean {
  let allowed = false;
  for (const text of requests) {
    const cleaned = text.replace(kNegatedHandFinishOrManualCorners, '');
    if (cleaned !== text) allowed = false;
    if (kExplicitHandFinishOrManualCorners.some(re => re.test(cleaned))) {
      allowed = true;
    } else if (kExplicitWantDogbones.test(cleaned)) {
      allowed = false;
    }
  }
  return allowed;
}

const kMachiningFeatureWord = String.raw`(?:pockets?|grooves?|dados?|mortises?|cuts?|engravings?|carvings?|inlays?|recess(?:es|ed)?|grips?|handles?|chamfers?|roundovers?|fillets?|milling|machining|features?|slots?)`;

const kNegatedTwoSidedPhrase = new RegExp(
  String.raw`\b(?:no|not|never|don't|do\s+not|cannot|can't|avoid(?:ing)?|without|prefer\s+not\s+to|rather\s+not)\s+(?:want(?:\s+to)?\s+|use\s+|do(?:ing)?\s+|allow(?:ing)?\s+|cut(?:ting)?\s+|mill(?:ing)?\s+|machin(?:e|ing)\s+|need\s+|have\s+)?(?:an?\s+|the\s+|any\s+)?(?:${kMachiningFeatureWord}\s+)?(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|both[- ]?sided|2[- ]?sided|dual[- ]?sided|flip(?:ping)?(?:\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|wood|it))?|turning\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|it)\s+over|second\s+setup|two\s+setups?|(?:on|from|in)\s+both\s+(?:sides?|faces?)|both\s+(?:sides?|faces?)|reversible(?:\s+(?:cutting\s+board|chopping\s+board|board|tray|sign|plaque|coaster|trivet))?)\b`,
  'gi'
);

const kPostNegatedTwoSided =
  /\b(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|2[- ]?sided|flip(?:ping)?|second\s+setup)\s+(?:milling\s+|machining\s+)?(?:is\s+not|isn't|not)\s+(?:ok|okay|fine|acceptable|allowed|possible|wanted)\b/gi;

const kRejectTwoSidedPatterns = [
  /\b(?:single[- ]?sided|one[- ]?sided|1[- ]?sided)\b/i,
  new RegExp(kNegatedTwoSidedPhrase.source, 'i'),
  new RegExp(kPostNegatedTwoSided.source, 'i'),
  /\bprefer\s+(?:not\s+to\s+flip|no\s+flip|single[- ]?sided|one[- ]?sided)\b/i,
];

const kAcceptTwoSidedPatterns = [
  /\b(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|both[- ]?sided|2[- ]?sided|dual[- ]?sided)\b/i,
  /\b(?:flip(?:ping)?\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|wood|it)|turn(?:ing)?\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|it)\s+over|second\s+setup|side\s*b|two\s+setups?)\b/i,
  /\b(?:flip(?:ping)?\s+(?:is\s+)?(?:fine|ok|okay|acceptable|good|allowed)|(?:ok|okay|fine|acceptable|happy)\s+to\s+flip|can\s+flip|allow\s+flip(?:ping)?)\b/i,
  /\b(?:on|from|in)\s+both\s+(?:sides?|faces?)\b/i,
  /\bboth\s+(?:sides?|faces?)\s+(?:milled|machined|cut|carved|engraved|pocketed|grooved|rabbeted|mortised|rounded|chamfered)\b/i,
  new RegExp(String.raw`\b${kMachiningFeatureWord}\s+on\s+both\s+(?:sides?|faces?)\b`, 'i'),
  new RegExp(String.raw`\b(?:top\s+and\s+(?:bottom|underside)|underside\s+and\s+top|front\s+and\s+back)\s+${kMachiningFeatureWord}\b`, 'i'),
  /\breversible\s+(?:cutting\s+board|chopping\s+board|board|tray|sign|plaque|coaster|trivet)\b/i,
];

const kTopFeature = new RegExp(
  String.raw`(?:\b${kMachiningFeatureWord}\s+(?:on|in)\s+(?:the\s+)?top\b|\btop\s+(?:face\s+)?${kMachiningFeatureWord}\b)`,
  'i'
);
const kUndersideFeature = new RegExp(
  String.raw`(?:\b${kMachiningFeatureWord}\s+(?:on\s+(?:the\s+)?(?:bottom|underside)|underneath|from\s+below)\b|\b(?:bottom|underside)\s+(?:face\s+)?${kMachiningFeatureWord}\b)`,
  'i'
);

const kAssistantTwoSidedQuestion =
  /\b(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|2[- ]?sided|flip(?:ping)?\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|wood|it|over)|turn(?:ing)?\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|it)\s+over|second\s+setup|both\s+(?:faces?|sides?))\b/i;

const kAssistantPreferSingleSidedQuestion =
  /\b(?:should\s+i|would\s+you\s+(?:prefer|like)(?:\s+me)?\s+to|do\s+you\s+want(?:\s+me)?\s+to)\s+(?:keep\s+(?:it|them|all|the\s+\w+)\s+(?:single|one|1)[- ]?sided|avoid\s+(?:two[- ]?sided|double[- ]?sided|flip(?:ping)?|a\s+second\s+setup))\b/i;

const kAffirmativeReply =
  /^\s*(?:yes|yeah|yep|yup|sure|ok|okay|fine|alright|all\s+right|go\s+ahead|sounds\s+good|that(?:'s|\s+is)\s+(?:fine|ok|okay|acceptable|good)|acceptable|approved|proceed|do\s+it|please\s+do|works\s+for\s+me|that\s+works)\b/i;
const kNegativeReply =
  /\b(?:no|nope|nah|rather\s+not|don't|do\s+not|avoid|keep\s+(?:it|them|all)\s+(?:single|one|1)[- ]?sided|prefer\s+(?:single|one|1)[- ]?sided)\b/i;

function rejectsTwoSidedText(text: string): boolean {
  return kRejectTwoSidedPatterns.some(re => re.test(text));
}

function acceptsTwoSidedText(text: string): boolean {
  const stripped = text.replace(kNegatedTwoSidedPhrase, '').replace(kPostNegatedTwoSided, '');
  if (kAcceptTwoSidedPatterns.some(re => re.test(stripped))) return true;
  return kTopFeature.test(stripped) && kUndersideFeature.test(stripped);
}

function assistantPromptText(message: ConversationMessageLike): string {
  const parts = [message.text];
  for (const call of message.calls ?? []) {
    if (call.name === 'ask_user' && typeof call.arguments?.question === 'string') {
      parts.push(call.arguments.question);
    }
  }
  return parts.join('\n');
}

function evaluateTwoSidedPreference(
  requests: readonly string[],
  messages?: readonly ConversationMessageLike[]
): { allowed: boolean; explicitlySingleSided: boolean } {
  let allowed = false;
  let explicitlySingleSided = false;

  if (messages?.length) {
    const applied = messages.findLastIndex(message => message.proposalOutcome === 'applied');
    const open = messages.slice(applied + 1);
    let askedTwoSided = false;
    let askedPreferSingleSided = false;
    for (const message of open) {
      if (message.role === 'assistant') {
        const prompt = assistantPromptText(message);
        if (prompt.trim()) {
          askedPreferSingleSided = kAssistantPreferSingleSidedQuestion.test(prompt);
          askedTwoSided = !askedPreferSingleSided && kAssistantTwoSidedQuestion.test(prompt);
        }
        continue;
      }
      if (message.role !== 'user' || message.event) continue;
      if (acceptsTwoSidedText(message.text)) {
        allowed = true;
        explicitlySingleSided = false;
      } else if (rejectsTwoSidedText(message.text)) {
        allowed = false;
        explicitlySingleSided = true;
      } else if (askedTwoSided) {
        if (kNegativeReply.test(message.text)) {
          allowed = false;
          explicitlySingleSided = true;
        } else if (kAffirmativeReply.test(message.text)) {
          allowed = true;
          explicitlySingleSided = false;
        }
      } else if (askedPreferSingleSided) {
        if (kAffirmativeReply.test(message.text) && !kNegativeReply.test(message.text)) {
          allowed = false;
          explicitlySingleSided = true;
        }
      }
      askedTwoSided = false;
      askedPreferSingleSided = false;
    }
    return { allowed, explicitlySingleSided };
  }

  for (const text of requests) {
    if (acceptsTwoSidedText(text)) {
      allowed = true;
      explicitlySingleSided = false;
    } else if (rejectsTwoSidedText(text)) {
      allowed = false;
      explicitlySingleSided = true;
    }
  }
  return { allowed, explicitlySingleSided };
}

/** True when the user's latest milling preference explicitly requires single-sided milling (rejecting flips). */
export function explicitlyRequiresSingleSided(requests: readonly string[], messages?: readonly ConversationMessageLike[]): boolean {
  return evaluateTwoSidedPreference(requests, messages).explicitlySingleSided;
}

/**
 * True when the user explicitly requested or accepted two-sided milling (flipping a part for a second setup)
 * in the open requests or by answering affirmatively to an assistant question about two-sided milling.
 * Respects chronological order so a later "keep it single-sided" revokes an earlier acceptance.
 */
export function allowsTwoSidedMilling(requests: readonly string[], messages?: readonly ConversationMessageLike[]): boolean {
  return evaluateTwoSidedPreference(requests, messages).allowed;
}

/**
 * True when the user's open requests explicitly ask for (or confirm) a custom or non-pattern seating construction
 * (e.g. a glued chair, flush/non-overlapping/blind mortise-and-tenon chair, non-pattern joinery,
 * or a chair/stool geometry that panelChair/frameStool/stepStool cannot express).
 * Generic chair/stool requests return false so they continue defaulting to the verified patterns.
 */
export function asksForCustomSeating(requests: readonly string[], messages?: readonly ConversationMessageLike[]): boolean {
  let asksChair = false;
  let asksStool = false;
  let wantsGlued = false;
  let explicitCustom = false;

  const processUserText = (text: string, askedCustomSeating: boolean) => {
    if (kChairWord.test(text.replace(kNegatedChair, ''))) asksChair = true;
    if (kStoolWord.test(text.replace(kNegatedStool, ''))) asksStool = true;
    if (kStandardSeatingPattern.test(text)) {
      explicitCustom = false;
      wantsGlued = false;
      return;
    }

    const withoutNegatedGlueFree = text.replace(kNegatedGlueFree, '');
    const withoutNoGlue = withoutNegatedGlueFree.replace(kExplicitNoGlue, '');
    const explicitNoGlue = withoutNoGlue !== withoutNegatedGlueFree;
    if (explicitNoGlue || (withoutNegatedGlueFree === text && kGlueFree.test(withoutNegatedGlueFree))) {
      wantsGlued = false;
    } else if (kGluedConstruction.test(withoutNoGlue)) {
      wantsGlued = true;
    }

    const withoutNegatedFlushOrBlind = text.replace(kNegatedFlushOrBlind, '');
    const withoutNegatedJoinery = text.replace(kNegatedCustomSeatingJoinery, '');
    const withoutNegatedForm = text.replace(kNegatedCustomSeatingForm, '');
    const explicitFlushOrBlind = kCustomSeatingFlushOrBlind.some(re => re.test(withoutNegatedFlushOrBlind));
    const explicitJoinery = kCustomSeatingJoinery.test(withoutNegatedJoinery);
    const explicitForm = kCustomSeatingForm.test(withoutNegatedForm);
    const explicitOverride = kCustomSeatingOverride.some(re => re.test(text));
    if (explicitFlushOrBlind || explicitJoinery || explicitForm || explicitOverride) {
      explicitCustom = true;
    } else if (askedCustomSeating) {
      if (kNegativeReply.test(text)) {
        explicitCustom = false;
      } else if (kAffirmativeReply.test(text) || /\bcustom\b/i.test(text)) {
        explicitCustom = true;
      }
    }
  };

  if (messages?.length) {
    const applied = messages.findLastIndex(message => message.proposalOutcome === 'applied');
    let askedCustomSeating = false;
    for (const message of messages.slice(applied + 1)) {
      if (message.role === 'assistant') {
        const prompt = assistantPromptText(message);
        if (prompt.trim()) {
          askedCustomSeating = kAssistantCustomSeatingQuestion.test(prompt) && !kAssistantPreferStandardSeatingQuestion.test(prompt);
        }
        continue;
      }
      if (message.role !== 'user' || message.event) continue;
      processUserText(message.text, askedCustomSeating);
      askedCustomSeating = false;
    }
  } else {
    for (const text of requests) {
      processUserText(text, false);
    }
  }

  // panelChair only makes keyed protruding through-tenons, so an explicitly glued chair cannot use it
  // (frameStool and stepStool already use glued tenons, so "glued stool" stays on the verified pattern).
  // Conversely, frameStool's laminated legs require two-sided milling, so an explicitly single-sided-only
  // stool allows a custom single-sided construction instead of deadlocking (panelChair is already single-sided).
  const singleSidedOnly = explicitlyRequiresSingleSided(requests, messages);
  return explicitCustom || (asksChair && wantsGlued) || (asksStool && singleSidedOnly);
}
