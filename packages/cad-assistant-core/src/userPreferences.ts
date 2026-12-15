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
  /\b(?:glue[- ]?free|no[- ]?glue|without\s+(?:any\s+)?(?:wood\s+)?glue|snap[- ]?fit|press[- ]?fit|dry[- ]?fit|interlocking|friction[- ]?fit|no\s+fasteners?|steckbar\w*|steckverbindung\w*|ohne\s+(?:holz)?leim|ohne\s+kleb\w*|leimfrei\w*|klebefrei\w*|klemmpassung|presspassung)\b/i;

const kExplicitNoGlue =
  /\b(?:glue[- ]?free|no[- ]?glue|leimfrei\w*|klebefrei\w*|ohne\s+(?:holz)?leim|ohne\s+kleb\w*|ohne\s+verleimung|(?:nicht(?:\s+(?:zu|zusammen))?|ohne)\s+verleim\w*|nicht\s+geleimt\w*|(?:no|not|without|avoid(?:ing)?)\s+(?:any\s+)?(?:using\s+)?(?:wood\s+)?glue(?!\s*[- ]?free)|(?:don't|do\s+not|never|won't|will\s+not|wouldn't|would\s+not|prefer\s+not\s+to|rather\s+not)\s+(?:(?:want|need|have|like|prefer)\s+to\s+){0,2}(?:use\s+)?(?:wood\s+)?glue(?:\s+(?:it|them|the\s+(?:joints?|chair|stool|parts?|pieces?|boards?|panels?|frame|box))(?:\s+together)?|\s+(?:[\w.-]+\s+){1,5}together)?|(?:(?:no|not|without|avoid(?:ing)?)\s+|(?:don't|do\s+not|never|won't|will\s+not|wouldn't|would\s+not)\s+(?:(?:want|need|have|like|prefer)(?:\s+to)?\s+){0,2}(?:use\s+|have\s+)?)(?:(?:it|them|this|that)\s+(?:to\s+be\s+)?)?(?:any\s+)?(?:(?:wood\s+)?glued(?:\s+(?:joints?|together|up|construction))?|glue[- ]?up))\b/gi;

const kNegatedGlueFree =
  /\b(?:(?:not|no\s+longer|never\s+mind|forget|skip|instead\s+of|(?:don't|do\s+not)\s+(?:need|want|make)(?:\s+(?:it|them|this|that))?(?:\s+to\s+be)?)\s+(?:about\s+)?(?:being\s+|an?\s+)?(?:glue[- ]?free|no[- ]?glue|dry[- ]?fit|snap[- ]?fit|press[- ]?fit|friction[- ]?fit)|(?:nicht(?:\s+mehr)?\s+(?:als\s+)?(?:steckbar\w*|leimfrei\w*|klebefrei\w*)|statt\s+(?:steckbar\w*|leimfrei\w*)))\b/gi;

/** Explicit glued construction (evaluated after stripping explicit no-glue phrases). */
const kGluedConstruction =
  /\b(?:glued(?:\s+together|\s+up|\s+joints?)?|glue[- ]?up|(?:with|using|use)\s+(?:wood\s+)?glue|glue\s+(?:it|them|the\s+(?:joints?|chair|stool|parts?|pieces?|boards?|panels?|frame|box))(?:\s+together)?|glue\s+(?:[\w.-]+\s+){1,5}together|mit\s+(?:holz)?leim|verleim\w*|geleimt\w*)\b/i;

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
const kStepStoolWord = /\bstep[- ]?stools?\b/i;
const kNegatedStepStool = /\b(?:not|no|isn't|without)\s+(?:an?\s+|the\s+)?step[- ]?stools?\b/gi;
const kTallStoolWord = /\b(?:bar|counter|tall|high)\s+stools?\b/i;
const kNegatedTallStool = /\b(?:not|no|isn't|without)\s+(?:an?\s+|the\s+)?(?:bar|counter|tall|high)\s+stools?\b/gi;

/** Negated seating pattern verbs so "don't use panelChair" never triggers kStandardSeatingPattern. */
const kNegatedStandardSeatingPattern =
  /\b(?:don't|do\s+not|never|avoid(?:ing)?|stop|not(?:\s+to)?)\s+(?:use|using|build|make|do|try|switch\s+to|stick\s+(?:with|to)|go\s+with)\s+(?:an?\s+|the\s+)?(?:standard\s+|verified\s+|built[- ]?in\s+)?(?:(?:seating|construction)\s+(?:patterns?|templates?)|panelChair|frameStool|stepStool)(?:\s+(?:or|and)\s+(?:panelChair|frameStool|stepStool))?\b/gi;

/** Explicit request to use the built-in verified seating patterns again. */
const kStandardSeatingPattern =
  /\b(?:use|build|make|do|try|switch\s+to|stick\s+(?:with|to)|back\s+to|go\s+with)\s+(?:an?\s+|the\s+)?(?:standard\s+|verified\s+|built[- ]?in\s+)?(?:seating\s+patterns?|panelChair|frameStool|stepStool)\b/i;

/** Explicit request to use frameStool (whose laminated legs are inherently two-sided). */
const kExplicitFrameStoolPattern =
  /\b(?:use|build|make|do|try|switch\s+to|stick\s+(?:with|to)|back\s+to|go\s+with)\s+(?:an?\s+|the\s+)?(?:standard\s+|verified\s+|built[- ]?in\s+)?frameStool\b/i;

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

/**
 * Explicit non-pattern joinery techniques requested by the user (excludes interlocking/flat-pack/knock-down
 * which panelChair already provides, and generic "with/using wood screws" which frameStool & stepStool
 * already use for seats/treads — chair-only screws are tracked separately below).
 */
const kCustomSeatingJoineryWord = String.raw`(?:finger[- ]?joints?|finger[- ]?jointed|box[- ]?joints?|dovetails?|half[- ]?laps?|lap[- ]?joints?|bridle[- ]?joints?|miter(?:ed)?[- ]?joints?|butt[- ]?joints?|rabbets?|rabbeted|dowels?|doweled|biscuit[- ]?joints?|domino(?:es|s)?|pocket[- ]?(?:holes?|screws?)|(?:with|using)\s+bolts?|screwed\s+(?:frame|legs?|joints?|together|construction)|(?:frame|legs?|joints?)\s+(?:with|using)\s+(?:wood\s+)?screws?|bolted\s+(?:frame|legs?|joints?|together|construction)|slot[- ]?together|kerf[- ]?bent|bentwood|blind\s+mortises?|stopped\s+mortises?|stopped\s+dados?|sliding\s+dovetails?)`;
const kNegatedCustomSeatingJoinery = new RegExp(
  String.raw`\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:use|want)|do\s+not\s+(?:use|want))\s+(?:any\s+)?${kCustomSeatingJoineryWord}\b`,
  'gi'
);
const kCustomSeatingJoinery = new RegExp(String.raw`\b${kCustomSeatingJoineryWord}\b`, 'i');

const kNegatedWoodScrews =
  /\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:use|want)|do\s+not\s+(?:use|want))\s+(?:any\s+)?(?:wood\s+)?screws?\b/gi;
const kWithWoodScrews = /\b(?:with|using)\s+(?:wood\s+)?screws?\b/i;

const kCustomSeatingFormWord = String.raw`(?:cantilever(?:ed)?|rocking|rocker|folding|collapsible|adirondack|lounge|sling|butterfly|saddle|tri[- ]?leg|three[- ]?leg(?:ged)?|3[- ]?leg(?:ged)?|x[- ]?frame|a[- ]?frame|trestle|sawhorse|stacking|stackable|nesting|curved[- ]?back|sculpted|armchair|arm\s*rests?|swivel)`;
const kNegatedCustomSeatingForm = new RegExp(
  String.raw`\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:want|use|add|include)|do\s+not\s+(?:want|use|add|include))\s+(?:any\s+|an?\s+|the\s+)?${kCustomSeatingFormWord}\b`,
  'gi'
);
const kCustomSeatingForm = new RegExp(String.raw`\b${kCustomSeatingFormWord}\b`, 'i');

/** Explicit custom/override phrasing for seating (requires seating/construction/built-in/standard context for "patterns"). */
const kCustomSeatingOverride = [
  /\b(?:custom|bespoke|hand[- ]?built|manual(?:ly)?|non[- ]?standard|freeform|custom[- ]?built)\s+(?:[a-z0-9-]+\s+){0,3}(?:chair|stool|seating|construction|joinery|design|frame|layout)\b/i,
  /\bfrom\s+scratch\b/i,
  /\b(?:without(?:\s+using)?|avoid(?:ing)?(?:\s+using)?|skip|bypass|override|ignore|don't\s+use|do\s+not\s+use|instead\s+of|not\s+(?:an?\s+|the\s+)?)\s*(?:an?\s+|the\s+)?(?:seating|construction|built[- ]?in|standard|verified|default|preset)\s+(?:[a-z0-9-]+\s+)?(?:patterns?|templates?)\b/i,
  /\b(?:allow\s+custom|even\s+if\s+unverified|unverified\s+(?:chair|stool|seating|construction))\b/i,
];

const kRejectPrefix = String.raw`(?:without(?:\s+using)?|avoid(?:ing)?(?:\s+using)?|skip|bypass|override|ignore|don't\s+use|do\s+not\s+use|instead\s+of|not\s+(?:an?\s+|the\s+)?)`;
const kRejectedPanelChair = new RegExp(String.raw`\b${kRejectPrefix}\s*(?:an?\s+|the\s+)?panelChair\b`, 'i');
const kRejectedFrameStool = new RegExp(String.raw`\b${kRejectPrefix}\s*(?:an?\s+|the\s+)?frameStool\b`, 'i');
const kRejectedStepStool = new RegExp(String.raw`\b${kRejectPrefix}\s*(?:an?\s+|the\s+)?stepStool\b`, 'i');
const kRejectedBothStools = new RegExp(
  String.raw`\b${kRejectPrefix}\s*(?:an?\s+|the\s+)?(?:frameStool\s+(?:or|and)\s+stepStool|stepStool\s+(?:or|and)\s+frameStool)\b`,
  'i'
);

const kAssistantCustomSeatingQuestion =
  /\b(?:custom\s+(?:[a-z0-9-]+\s+){0,2}(?:chair|stool|seating|construction|design|joinery)|unverified\s+(?:chair|stool|seating|construction)|non[- ]?pattern|instead\s+of\s+(?:the\s+)?(?:standard\s+|verified\s+)?(?:panelChair|frameStool|stepStool|seating\s+pattern))\b/i;
const kAssistantPreferStandardSeatingQuestion =
  /\b(?:should\s+i|would\s+you\s+(?:prefer|like)(?:\s+me)?\s+to|do\s+you\s+want(?:\s+me)?\s+to)\s+(?:(?:use|stick\s+(?:with|to)|switch(?:\s+back)?\s+to|go\s+with)\s+(?:an?\s+|the\s+)?(?:standard|verified|built[- ]?in|panelChair|frameStool|stepStool)|(?:drop|remove|cancel|skip|revert(?:\s+from)?|switch\s+back\s+from)\s+(?:the\s+)?(?:custom|unverified)\s+(?:[a-z0-9-]+\s+){0,2}(?:chair|stool|seating|construction|design|joinery))\b/i;

const kNegatedOpenNotch =
  /\b(?:(?:no|not|without|avoid(?:ing)?|fix|eliminate|prevent|don't\s+(?:leave|use|make|want|allow)|do\s+not\s+(?:leave|use|make|want|allow))\s+(?:any\s+)?(?:(?:open[- ]?(?:edge\s+|ended\s+)?)?(?:edge\s+)?(?:notches?|c-notches?|bridle\s+joints?)|(?:open[- ]?(?:edge|ended)|open|slide[- ]?in(?:\s+open)?(?:\s+edge)?)\s+(?:mortises?|slots?|dados?))|(?:keine(?:r|n|s|m)?|nicht|ohne|vermeide(?:n)?)\s+(?:offene(?:r|n|s|m)?\s+)?(?:(?:steck)?schlitz(?:e|en)?|nut(?:en)?|kerb(?:e|en)?|randkerb(?:e|en)?))\b/gi;
const kFallOutComplaint = /\b(?:fall(?:s|ing)?\s+out|slide(?:s|ing)?\s+out|won't\s+hold|doesn't\s+hold|don't\s+hold)\b/i;
const kExplicitOpenNotch = [
  /\b(?:open[- ]?edge|open[- ]?ended|open)\s+(?:notch(?:es)?|mortise(?:s)?|slot(?:s)?|dado(?:s|es)?)\b/i,
  /\bedge\s+notch(?:es)?\b/i,
  /\bbridle\s+joints?\b/i,
  /\bslide[- ]?in\s+(?:open\s+)?(?:edge\s+)?(?:slot(?:s)?|notch(?:es)?|mortise(?:s)?)\b/i,
  /\ballow\s+open[- ]?(?:edge\s+|joint\s+)?notch(?:es)?\b/i,
  /\boffene(?:r|n|s|m)?\s+(?:steck)?(?:schlitz(?:e|en)?|nut(?:en)?|kerb(?:e|en)?)\b/i,
];

/** True when the user explicitly requests open edge notches / bridle joints instead of enclosed mortises. */
export function allowsOpenEdgeNotch(requests: readonly string[]): boolean {
  let allowed = false;
  for (const text of requests) {
    const stripped = text.replace(kNegatedOpenNotch, '');
    const hadNegation = stripped !== text;
    const hasExplicit = kExplicitOpenNotch.some(re => re.test(stripped));
    if (kFallOutComplaint.test(text) || (hadNegation && !hasExplicit)) {
      allowed = false;
      continue;
    }
    if (hasExplicit) {
      allowed = true;
    }
  }
  return allowed;
}

const kNegatedButtJoint =
  /\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:use|want|make|leave)|do\s+not\s+(?:use|want|make|leave))\s+(?:any\s+)?(?:plain\s+|simple\s+|glued\s+|screwed\s+)?(?:butt[- ]?joints?|unjoined(?:\s+(?:parts?|panels?|boards?))?)\b/gi;
const kExplicitButtOrNoJoinery = [
  /\b(?:plain\s+|simple\s+|glued\s+|screwed\s+)?butt[- ]?joint(?:s|ed)?\b/i,
  /\b(?:no|without)\s+(?:any\s+)?(?:cnc\s+|mechanical\s+)?(?:joinery|joints)\b/i,
  /\bunjoined\b/i,
  /\b(?:glue|screw|nail|fasten)\s+(?:the\s+)?(?:boards?|panels?|parts?|pieces?)\s+(?:directly|flat|butt)\b/i,
];
const kNegatedLoosePart =
  /\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:make|want|leave)|do\s+not\s+(?:make|want|leave))\s+(?:any\s+|an?\s+)?(?:loose|lift[- ]?off|removable|drop[- ]?in|unattached|free[- ]?resting)\s+(?:lid|cover|top|tray|insert|divider|shelf|panel|part|piece)s?\b/gi;
const kExplicitLooseOrRemovablePart = [
  /\b(?:loose|lift[- ]?off|removable|drop[- ]?in|unattached|free[- ]?resting|resting\s+on\s+top)\s+(?:lid|cover|top|tray|insert|divider|shelf|panel|part|piece)s?\b/i,
  /\b(?:lid|cover|tray|insert)\s+(?:that\s+)?(?:just\s+)?(?:sits|rests|lifts)\s+(?:loosely\s+)?(?:on\s+top|off)\b/i,
];
const kSeparateNouns =
  '(?:parts?|pieces?|brackets?|coasters?|panels?|plates?|signs?|blocks?|stands?|shelves?|ornaments?|decorations?|cutouts?|shapes?|tags?|tokens?|charms?|tiles?|baubles?)';
const kSeparateAdjectiveGap = String.raw`(?:(?!(?:of|from|to|for|with|than|as|between)\b)[a-z0-9-]+\s+){0,4}`;
const kNegatedSeparatePieces = new RegExp(
  String.raw`\b(?:no|not|without|avoid(?:ing)?|don't\s+(?:make|want|leave|use)|do\s+not\s+(?:make|want|leave|use))\s+(?:any\s+|an?\s+)?(?:(?:separate|standalone|independent|detached|individual|loose)\s+${kSeparateAdjectiveGap}${kSeparateNouns}|spaced\s+apart|exploded\s+view|floating\s+(?:shelves?|parts?|ornaments?|decorations?|pieces?))\b`,
  'gi'
);
const kExplicitSeparatePieces = [
  new RegExp(String.raw`\b(?:separate|standalone|independent|detached|individual)\s+${kSeparateAdjectiveGap}${kSeparateNouns}\b`, 'i'),
  /\b(?:nested\s+side[- ]?by[- ]?side|(?:set|pack|pair|collection)\s+of\s+\d+)\b/i,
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
  /\b(?:no|not|never|without|avoid(?:ing)?|don't(?:\s+(?:want(?:\s+to)?|use))?|do\s+not(?:\s+(?:want(?:\s+to)?|use))?)\s+(?:any\s+|an?\s+|to\s+)?(?:hand[- ]?chisel(?:ing)?|chisel(?:ing)?(?:\s+out)?|square\s+out|hand[- ]?finish(?:ing)?|finish(?:ing)?\s+by\s+hand|file\s+out|square\s+inside\s+corners?|leave\s+(?:the\s+)?corners?\s+(?:rounded|uncut|unrelieved)|smaller\s+bit|second(?:ary)?\s+(?:smaller\s+)?(?:bit|pass)|two[- ]?bit)\b/gi;
const kNegatedDogbones =
  /\b(?:(?:no|without)\s+(?:any\s+)?dogbones?|(?:don't|do\s+not|never|skip(?:ping)?|avoid(?:ing)?)\s+(?:add(?:ing)?|use|using|include|including)\s+(?:any\s+)?dogbones?)\b/gi;
const kExplicitWantDogbones = /\b(?:add|use|include|with)\s+dogbones?\b/i;
const kExplicitHandFinishOrManualCorners = [
  /\b(?:hand[- ]?chisel|chisel(?:\s+out)?|square\s+out|hand[- ]?finish|finish\s+by\s+hand|file\s+out)\b/i,
  new RegExp(kNegatedDogbones.source, 'i'),
  /\b(?:square\s+inside\s+corners?|leave\s+(?:the\s+)?corners?\s+(?:rounded|uncut|unrelieved))\b/i,
  /\b(?:smaller\s+bit\s+later|second(?:ary)?\s+(?:smaller\s+)?(?:bit|pass)|two[- ]?bit)\b/i,
  /\b(?:allow|ignore)\s+unreachable\s+corners?\b/i,
];

const kNegatedSecondaryBit =
  /\b(?:no|not|never|without|avoid(?:ing)?|don't(?:\s+(?:want(?:\s+to)?|use))?|do\s+not(?:\s+(?:want(?:\s+to)?|use))?)\s+(?:any\s+|an?\s+|to\s+)?(?:smaller\s+bit|second(?:ary)?\s+(?:smaller\s+)?(?:bit|pass)|two[- ]?bit)\b/gi;
const kExplicitUnmachinedCuts = [
  /\b(?:smaller\s+bit\s+later|second(?:ary)?\s+(?:smaller\s+)?(?:bit|pass)|two[- ]?bit)\b/i,
  /\b(?:allow|ignore)\s+toolpath[- ]?missing\b/i,
];

/** True when the user explicitly accepts hand-finishing tight corners (e.g. no dogbones, chisel by hand) or a secondary smaller bit. */
export function allowsUnreachedCorners(requests: readonly string[]): boolean {
  let allowed = false;
  for (const text of requests) {
    const cleaned = text.replace(kNegatedHandFinishOrManualCorners, '');
    if (cleaned !== text) allowed = false;
    if (kExplicitHandFinishOrManualCorners.some(re => re.test(cleaned))) {
      allowed = true;
    } else if (kExplicitWantDogbones.test(cleaned.replace(kNegatedDogbones, ''))) {
      allowed = false;
    }
  }
  return allowed;
}

/**
 * True ONLY when the user explicitly plans a secondary smaller bit / two-bit pass or explicitly asks
 * to ignore `toolpath-missing`. Hand-chiseling / "no dogbones" does NOT relax completely unmachined cuts.
 */
export function allowsUnmachinedCuts(requests: readonly string[]): boolean {
  let allowed = false;
  for (const text of requests) {
    const cleaned = text.replace(kNegatedSecondaryBit, '');
    if (cleaned !== text) allowed = false;
    if (kExplicitUnmachinedCuts.some(re => re.test(cleaned))) {
      allowed = true;
    }
  }
  return allowed;
}

/** Strict blind/surface-machining nouns that require face access (excludes handles, slots, fillets, cuts, features). */
const kSurfaceMachiningWord = String.raw`(?:pockets?|grooves?|dados?|blind\s+mortises?|engravings?|carvings?|inlays?|recess(?:es|ed)?|roundovers?|milling|machining)`;

/** Broader feature/part nouns allowed inside negated two-sided phrases (so "Don't cut blind mortises on both faces" registers as rejection). */
const kNegatableTwoSidedFeature = String.raw`(?:(?:blind|stopped|recessed|hidden|flush)\s+)?(?:pockets?|grooves?|dados?|mortises?|cuts?|engravings?|carvings?|inlays?|recess(?:es|ed)?|roundovers?|chamfers?|milling|machining|parts?|pieces?|boards?|panels?|dividers?|shelves?|sides?|legs?|tops?|rails?|sheets?|stock|features?|slots?)`;

const kNegatedTwoSidedPhrase = new RegExp(
  String.raw`\b(?:no|not|never(?:\s+mind)?|don't|do\s+not|doesn't|does\s+not|didn't|did\s+not|won't|will\s+not|wouldn't|would\s+not|cannot|can't|avoid(?:ed|ing)?|without|skip(?:ping)?|forget(?:ting)?|instead\s+of|prefer\s+not\s+to|rather\s+not)\s+(?:(?:want|need|have|like|prefer)(?:\s+to)?\s+){0,2}(?:(?:do(?:ing)?|use|using|make|making|put(?:ting)?|add(?:ing)?|allow(?:ing)?|cut(?:ting)?|mill(?:ing)?|machin(?:e|ing)|require|requiring|need(?:ing)?|have|having)\s+(?:(?:it|them|this|that)\s+)?)?(?:an?\s+|the\s+|any\s+)?(?:${kNegatableTwoSidedFeature}\s+)?(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|both[- ]?sided|2[- ]?sided|dual[- ]?sided|flip(?:ping)?(?:\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|wood|it|over))?|turn(?:ing)?\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|it)\s+over|second\s+setup|two\s+setups?|side\s*b(?:\s+(?:milling|machining|setup|pockets?|cuts?))?|(?:on|from|in)\s+both\s+(?:sides?|faces?)|both\s+(?:sides?|faces?)|reversible(?:\s+(?:cutting\s+board|chopping\s+board|board|tray|sign|plaque|coaster|trivet))?)(?:\s+(?:milling|machining|parts?|pieces?|setup|cuts?))?\b`,
  'gi'
);

const kPostNegatedTwoSided = new RegExp(
  String.raw`\b(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|2[- ]?sided|flip(?:ping)?(?:\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|wood|it|over))?|turn(?:ing)?\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|it)\s+over|second\s+setup|two\s+setups?|side\s*b(?:\s+(?:milling|machining|setup|pockets?|cuts?))?|(?:${kNegatableTwoSidedFeature}\s+)?(?:on|from|in)\s+both\s+(?:sides?|faces?))\s+(?:(?:milling|machining|parts?|pieces?|boards?|panels?|design|setup)\s+)?(?:is\s+not|isn't|are\s+not|aren't|not)\s+(?:ok|okay|fine|acceptable|allowed|possible|wanted|needed|necessary)\b`,
  'gi'
);

const kNegatedSingleSided =
  /\b(?:not|no\s+longer|never\s+mind|forget|skip|instead\s+of|don't\s+(?:make|keep|need|want|worry\s+about)(?:\s+(?:it|them))?|do\s+not\s+(?:make|keep|need|want|worry\s+about)(?:\s+(?:it|them))?)\s+(?:single[- ]?sided|one[- ]?sided|1[- ]?sided)\b/gi;

const kConditionalTwoSidedFallback =
  /\b(?:otherwise|if\s+(?:needed|necessary|required|much\s+better|better|unavoidable)|unless\s+(?:needed|necessary)|or\s+else|if\s+it\s+(?:has|needs)\s+to\s+be|when\s+needed)\b/i;

const kRejectTwoSidedPatterns = [
  /\b(?:single[- ]?sided|one[- ]?sided|1[- ]?sided)\b/i,
  new RegExp(kNegatedTwoSidedPhrase.source, 'i'),
  new RegExp(kPostNegatedTwoSided.source, 'i'),
  /\bprefer\s+(?:not\s+to\s+flip|no\s+flip|single[- ]?sided|one[- ]?sided)\b/i,
];

const kAcceptTwoSidedPatterns = [
  /\b(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|both[- ]?sided|2[- ]?sided|dual[- ]?sided)\b/i,
  /\b(?:flip(?:ping)?\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|wood|it)|turn(?:ing)?\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|it)\s+over|second\s+setup|two\s+setups?)\b/i,
  /\b(?:side\s*b\s+(?:milling|machining|setup|ops?|operations?|pockets?|cuts?|grooves?|dados?|engravings?|carvings?|toolpaths?)|(?:mill(?:ing)?|cut(?:ting)?|machin(?:e|ing)|flip(?:ping)?(?:\s+(?:to|for))?|turn(?:ing)?(?:\s+over)?(?:\s+(?:to|for))?|setup\s+(?:for|on))\s+(?:the\s+|on\s+|for\s+|to\s+)?side\s*b)\b/i,
  /\b(?:flip(?:ping)?\s+(?:is\s+)?(?:fine|ok|okay|acceptable|good|allowed)|(?:ok|okay|fine|acceptable|happy)\s+to\s+flip|can\s+flip|allow\s+flip(?:ping)?)\b/i,
  /\b(?:on|from|in)\s+both\s+faces?\b/i,
  /\bboth\s+faces?\s+(?:milled|machined|cut|carved|engraved|pocketed|grooved|rabbeted|mortised|rounded|chamfered)\b/i,
  /\bboth\s+sides?\s+(?:milled|machined|carved|engraved|pocketed|grooved|rabbeted|mortised|rounded)\b/i,
  new RegExp(String.raw`\b${kSurfaceMachiningWord}\s+(?:on|from|in)\s+both\s+(?:sides?|faces?)\b`, 'i'),
  /\b(?:mill(?:ing)?|machin(?:e|ing)|carv(?:e|ing)|engrav(?:e|ing)|pocket(?:ing)?|groov(?:e|ing)|dado(?:ing)?|round(?:ing)?)\s+(?:(?:it|them|the\s+\w+)\s+)?(?:on|from|in)\s+both\s+(?:sides?|faces?)\b/i,
  new RegExp(String.raw`\b(?:top\s+and\s+(?:bottom|underside)|underside\s+and\s+top|front\s+and\s+back)\s+${kSurfaceMachiningWord}\b`, 'i'),
  /\breversible\s+(?:cutting\s+board|chopping\s+board|board|tray|sign|plaque|coaster|trivet)\b/i,
];

const kTopFeature = new RegExp(
  String.raw`(?:\b${kSurfaceMachiningWord}\s+(?:on|in)\s+(?:the\s+)?top\b|\btop\s+(?:face\s+)?${kSurfaceMachiningWord}\b)`,
  'i'
);
const kUndersideFeature = new RegExp(
  String.raw`(?:\b(?:${kSurfaceMachiningWord}|finger\s+grips?)\s+(?:on\s+(?:the\s+)?(?:bottom|underside)|underneath|from\s+below)\b|\b(?:bottom|underside)\s+(?:face\s+)?(?:${kSurfaceMachiningWord}|finger\s+grips?)\b)`,
  'i'
);

const kAssistantTwoSidedQuestion = new RegExp(
  String.raw`\b(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|2[- ]?sided|flip(?:ping)?(?:\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|wood|it|over)|\s+(?:is\s+)?(?:ok|okay|fine|acceptable))|(?:ok|okay|fine|acceptable)\s+(?:with\s+|to\s+)?flip(?:ping)?|turn(?:ing)?\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|it)\s+over|second\s+setup|both\s+faces?|${kSurfaceMachiningWord}\s+on\s+both\s+sides?)\b`,
  'i'
);

const kAssistantPreferSingleSidedQuestion =
  /\b(?:should\s+i|would\s+you\s+(?:prefer|like)(?:\s+me)?\s+to|do\s+you\s+want(?:\s+me)?\s+to)\s+(?:keep\s+(?:it|them|all|the\s+\w+)\s+(?:single|one|1)[- ]?sided|switch(?:\s+back)?\s+to\s+(?:single|one|1)[- ]?sided|make\s+(?:it|them|all|the\s+\w+)\s+(?:single|one|1)[- ]?sided|(?:avoid|drop|remove|cancel|skip|revert(?:\s+from)?|switch\s+back\s+from)\s+(?:the\s+)?(?:two[- ]?sided|double[- ]?sided|flip(?:ping)?|a\s+second\s+setup))\b/i;

/** Confirm-retention questions ("Do you still want...", "Should I keep...") where "No" revokes an established preference. */
const kAssistantConfirmKeepQuestion = /\b(?:still\s+(?:want|need|prefer)|keep|continue\s+with)\b/i;

const kAnaphoricConfirmationQuestion =
  /^(?:(?:is|would|does|are|will|can|should)\s+(?:that|this|it|you|we|i)\s+(?:(?:be\s+)?(?:ok|okay|fine|acceptable|good|alright|all\s+right)(?:\s+(?:with\s+(?:that|this|it|you)|for\s+you|to\s+(?:proceed|go\s+ahead)))?|work(?:\s+(?:for|with)\s+you)?|(?:sound|look|seem)\s+(?:ok|okay|good|fine|alright|acceptable)|(?:like|prefer)(?:\s+me)?\s+to\s+(?:proceed|go\s+ahead|continue|do\s+(?:that|this|it)|build\s+(?:it|them)\s+(?:this|that)\s+way)|(?:go\s+ahead|proceed)(?:\s+with\s+(?:that|this|it))?)|do\s+you\s+want(?:\s+me)?\s+to\s+(?:proceed|go\s+ahead|continue|do\s+(?:that|this|it))(?:\s+with\s+(?:that|this|it))?|(?:ok|okay|acceptable|fine|alright|go\s+ahead|proceed)(?:\s+with\s+(?:that|this|it))?)\s*\??$/i;

const kBenignPositiveIdioms =
  /\b(?:no\s+(?:problem|worries|issue|issues|trouble|big\s+deal|sweat)|not\s+a\s+problem|don't\s+mind|do\s+not\s+mind|doesn't\s+bother\s+me)(?:\s+at\s+all)?\b/gi;

const kAffirmativeReply =
  /^\s*(?:yes|yeah|yep|yup|sure|ok|okay|fine|alright|all\s+right|(?:please\s+)?(?:go\s+ahead|proceed|do\s+it)|sounds\s+good|that(?:'s|\s+is)\s+(?:fine|ok|okay|acceptable|good)|acceptable|approved|please\s+do|works\s+for\s+me|that\s+works)\b/i;

const kAnchoredNegativeReply =
  /^\s*(?:no|nope|nah|never|not\s+(?:really|at\s+all|ok|okay|fine|acceptable)|(?:i(?:'d|\s+would)\s+)?rather\s+not|(?:please\s+)?(?:don't|do\s+not|avoid\b)|keep\s+(?:it|them|all)\s+(?:single|one|1)[- ]?sided|prefer\s+(?:single|one|1)[- ]?sided)\b/i;

const kNegativePivotReply =
  /\b(?:nope|nah|rather\s+not|no\s+thanks|never\s+mind|(?:actually|wait|sorry)[,\s]+(?:no|don't|do\s+not)\b|keep\s+(?:it|them|all)\s+(?:single|one|1)[- ]?sided|prefer\s+(?:single|one|1)[- ]?sided)\b/i;

function classifyShortReply(text: string): 'affirmative' | 'negative' | 'neutral' {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const stripped = normalized
    .replace(kBenignPositiveIdioms, ' ')
    .replace(/^[\s,;.!-]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const hadBenignPositive = stripped !== normalized;
  if (kAnchoredNegativeReply.test(stripped)) return 'negative';
  if (kNegativePivotReply.test(stripped)) return 'negative';
  if (kAffirmativeReply.test(stripped)) return 'affirmative';
  if (hadBenignPositive && /^(?:(?:i|that(?:'s|\s+is)?)\s+)?[.,!?\s]*$/i.test(stripped)) return 'affirmative';
  return 'neutral';
}

function rejectsTwoSidedText(text: string): boolean {
  const withoutNegatedSingle = text.replace(kNegatedSingleSided, '');
  return kRejectTwoSidedPatterns.some(re => re.test(withoutNegatedSingle));
}

function acceptsTwoSidedText(text: string): boolean {
  const stripped = text.replace(kNegatedTwoSidedPhrase, '').replace(kPostNegatedTwoSided, '');
  if (kAcceptTwoSidedPatterns.some(re => re.test(stripped))) return true;
  return kTopFeature.test(stripped) && kUndersideFeature.test(stripped);
}

function requestsFrameStool(text: string): boolean {
  const cleaned = text.replace(kNegatedStandardSeatingPattern, '');
  return kExplicitFrameStoolPattern.test(cleaned);
}

/**
 * Extracts only actual assistant questions (`ask_user` arguments.question or messages starting with `Question:`).
 * Ignores `Proposal:` messages and tool narration so rejected proposals never masquerade as questions.
 */
function assistantQuestionText(message: ConversationMessageLike): { question: string; isProposal: boolean } {
  const askQuestions: string[] = [];
  for (const call of message.calls ?? []) {
    if (call.name === 'ask_user' && typeof call.arguments?.question === 'string' && call.arguments.question.trim()) {
      askQuestions.push(call.arguments.question.trim());
    }
  }
  if (askQuestions.length) {
    return { question: askQuestions.join('\n'), isProposal: false };
  }
  const trimmed = message.text.trim();
  if (/^Question:\s*/i.test(trimmed)) {
    return { question: trimmed.replace(/^Question:\s*/i, '').trim(), isProposal: false };
  }
  return { question: '', isProposal: /^Proposal:/i.test(trimmed) };
}

interface ClassifiedAssistantQuestion {
  askedTwoSided: boolean;
  askedPreferSingleSided: boolean;
  askedRevertTwoSided: boolean;
  askedCustomSeating: boolean;
  askedPreferStandard: boolean;
  askedRevertCustom: boolean;
  resetsPending: boolean;
}

function classifyAssistantQuestion(message: ConversationMessageLike): ClassifiedAssistantQuestion {
  const empty: ClassifiedAssistantQuestion = {
    askedTwoSided: false,
    askedPreferSingleSided: false,
    askedRevertTwoSided: false,
    askedCustomSeating: false,
    askedPreferStandard: false,
    askedRevertCustom: false,
    resetsPending: false,
  };
  const { question, isProposal } = assistantQuestionText(message);
  if (!question) {
    return isProposal ? { ...empty, resetsPending: true } : empty;
  }

  const sentences = question
    .split(/(?<=[.!?])\s+|\n+/)
    .map(sentence => sentence.trim())
    .filter(Boolean);
  let qIdx = -1;
  for (let i = sentences.length - 1; i >= 0; i--) {
    if (sentences[i]!.endsWith('?')) {
      qIdx = i;
      break;
    }
  }
  const interrogative = qIdx >= 0 ? sentences[qIdx]! : (sentences.at(-1) ?? question);
  const anaphoricContext = qIdx > 0 && kAnaphoricConfirmationQuestion.test(interrogative) ? sentences[qIdx - 1]! : '';

  const twoSidedTarget = [anaphoricContext, interrogative]
    .filter(Boolean)
    .map(clause => clause.replace(kNegatedTwoSidedPhrase, ''))
    .join(' ');
  const askedPreferSingleSided = kAssistantPreferSingleSidedQuestion.test(interrogative);
  const askedTwoSided = !askedPreferSingleSided && kAssistantTwoSidedQuestion.test(twoSidedTarget);
  const askedRevertTwoSided = askedTwoSided && kAssistantConfirmKeepQuestion.test(interrogative);

  // A two-sided milling question must never also set askedCustomSeating (e.g. "The custom chair legs need
  // two-sided milling. Is flipping okay?" is about flipping, not reverting custom seating).
  const customSeatingTarget = [anaphoricContext, interrogative].filter(Boolean).join(' ');
  const askedPreferStandard = !askedTwoSided && !askedPreferSingleSided && kAssistantPreferStandardSeatingQuestion.test(interrogative);
  const askedCustomSeating =
    !askedTwoSided && !askedPreferSingleSided && !askedPreferStandard && kAssistantCustomSeatingQuestion.test(customSeatingTarget);
  const askedRevertCustom = askedCustomSeating && kAssistantConfirmKeepQuestion.test(interrogative);

  return {
    askedTwoSided,
    askedPreferSingleSided,
    askedRevertTwoSided,
    askedCustomSeating,
    askedPreferStandard,
    askedRevertCustom,
    resetsPending: true,
  };
}

function evaluateTwoSidedPreference(
  requests: readonly string[],
  messages?: readonly ConversationMessageLike[]
): { allowed: boolean; explicitlySingleSided: boolean } {
  let allowed = false;
  let explicitlySingleSided = false;

  const applyUserText = (
    text: string,
    pending: Pick<ClassifiedAssistantQuestion, 'askedTwoSided' | 'askedPreferSingleSided' | 'askedRevertTwoSided'>
  ) => {
    const accepts = acceptsTwoSidedText(text);
    const rejects = rejectsTwoSidedText(text);
    if (rejects && (!accepts || !kConditionalTwoSidedFallback.test(text))) {
      allowed = false;
      explicitlySingleSided = true;
    } else if (accepts) {
      allowed = true;
      explicitlySingleSided = false;
    } else if (requestsFrameStool(text)) {
      // Explicitly switching to frameStool supersedes an earlier single-sided-only constraint without
      // granting blanket two-sided permission to arbitrary unrelated parts.
      explicitlySingleSided = false;
    } else if (pending.askedTwoSided) {
      const reply = classifyShortReply(text);
      if (reply === 'affirmative') {
        allowed = true;
        explicitlySingleSided = false;
      } else if (reply === 'negative' && (!allowed || pending.askedRevertTwoSided)) {
        allowed = false;
        explicitlySingleSided = true;
      }
    } else if (pending.askedPreferSingleSided) {
      if (classifyShortReply(text) === 'affirmative') {
        allowed = false;
        explicitlySingleSided = true;
      }
    }
  };

  if (messages?.length) {
    const applied = messages.findLastIndex(message => message.proposalOutcome === 'applied');
    const open = messages.slice(applied + 1);
    let pending: Pick<ClassifiedAssistantQuestion, 'askedTwoSided' | 'askedPreferSingleSided' | 'askedRevertTwoSided'> = {
      askedTwoSided: false,
      askedPreferSingleSided: false,
      askedRevertTwoSided: false,
    };
    for (const message of open) {
      if (message.role === 'assistant') {
        const classified = classifyAssistantQuestion(message);
        if (classified.resetsPending) {
          pending = classified;
        }
        continue;
      }
      if (message.role !== 'user' || message.event) continue;
      applyUserText(message.text, pending);
      pending = { askedTwoSided: false, askedPreferSingleSided: false, askedRevertTwoSided: false };
    }
    return { allowed, explicitlySingleSided };
  }

  for (const text of requests) {
    applyUserText(text, { askedTwoSided: false, askedPreferSingleSided: false, askedRevertTwoSided: false });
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
  let asksStepStool = false;
  let asksTallStool = false;
  let wantsGlued = false;
  let wantsScrews = false;
  let explicitCustom = false;
  let rejectedPanelChair = false;
  let rejectedFrameStool = false;
  let rejectedStepStool = false;

  const resetToStandard = () => {
    explicitCustom = false;
    wantsGlued = false;
    wantsScrews = false;
    rejectedPanelChair = false;
    rejectedFrameStool = false;
    rejectedStepStool = false;
  };

  const processUserText = (
    text: string,
    pending: Pick<ClassifiedAssistantQuestion, 'askedCustomSeating' | 'askedPreferStandard' | 'askedRevertCustom'>
  ) => {
    const cleanedChair = text.replace(kNegatedChair, '');
    const cleanedStool = text.replace(kNegatedStool, '');
    if (kChairWord.test(cleanedChair)) asksChair = true;
    if (kStoolWord.test(cleanedStool)) asksStool = true;
    if (kStepStoolWord.test(text.replace(kNegatedStepStool, ''))) asksStepStool = true;
    if (kTallStoolWord.test(text.replace(kNegatedTallStool, ''))) asksTallStool = true;

    const withoutNegatedStandard = text.replace(kNegatedStandardSeatingPattern, '');
    if (kStandardSeatingPattern.test(withoutNegatedStandard)) {
      resetToStandard();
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

    const withoutNegatedScrews = text.replace(kNegatedWoodScrews, '');
    if (withoutNegatedScrews !== text) {
      wantsScrews = false;
    } else if (kWithWoodScrews.test(withoutNegatedScrews)) {
      wantsScrews = true;
    }

    if (kRejectedPanelChair.test(text)) rejectedPanelChair = true;
    if (kRejectedFrameStool.test(text)) rejectedFrameStool = true;
    if (kRejectedStepStool.test(text)) rejectedStepStool = true;
    if (kRejectedBothStools.test(text)) {
      rejectedFrameStool = true;
      rejectedStepStool = true;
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
    } else if (pending.askedCustomSeating) {
      const reply = classifyShortReply(text);
      if (reply === 'affirmative' || (reply !== 'negative' && /\bcustom\b/i.test(text))) {
        explicitCustom = true;
      } else if (reply === 'negative' && (!explicitCustom || pending.askedRevertCustom)) {
        explicitCustom = false;
      }
    } else if (pending.askedPreferStandard) {
      if (classifyShortReply(text) === 'affirmative') {
        resetToStandard();
      }
    }
  };

  if (messages?.length) {
    const applied = messages.findLastIndex(message => message.proposalOutcome === 'applied');
    let pending: Pick<ClassifiedAssistantQuestion, 'askedCustomSeating' | 'askedPreferStandard' | 'askedRevertCustom'> = {
      askedCustomSeating: false,
      askedPreferStandard: false,
      askedRevertCustom: false,
    };
    for (const message of messages.slice(applied + 1)) {
      if (message.role === 'assistant') {
        const classified = classifyAssistantQuestion(message);
        if (classified.resetsPending) {
          pending = classified;
        }
        continue;
      }
      if (message.role !== 'user' || message.event) continue;
      processUserText(message.text, pending);
      pending = { askedCustomSeating: false, askedPreferStandard: false, askedRevertCustom: false };
    }
  } else {
    for (const text of requests) {
      processUserText(text, { askedCustomSeating: false, askedPreferStandard: false, askedRevertCustom: false });
    }
  }

  const rejectedAllApplicablePatterns =
    (asksChair && rejectedPanelChair) ||
    (!asksChair && !asksStool && rejectedPanelChair) ||
    (asksStool &&
      ((rejectedFrameStool && rejectedStepStool) ||
        (asksStepStool && rejectedStepStool) ||
        (asksTallStool && !asksStepStool && rejectedFrameStool)));

  // panelChair only makes keyed protruding through-tenons without glue or wood screws, so an explicitly
  // glued or wood-screwed chair cannot use it (frameStool and stepStool already use glued tenons and wood
  // screws for the seat/treads, so "glued stool" and "step stool using wood screws" stay on the verified patterns).
  // Conversely, frameStool's laminated legs require two-sided milling, so an explicitly single-sided-only
  // stool allows a custom single-sided construction instead of deadlocking (panelChair is already single-sided).
  const singleSidedOnly = explicitlyRequiresSingleSided(requests, messages);
  return explicitCustom || rejectedAllApplicablePatterns || (asksChair && (wantsGlued || wantsScrews)) || (asksStool && singleSidedOnly);
}
