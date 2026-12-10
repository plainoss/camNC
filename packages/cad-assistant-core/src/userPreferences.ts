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
  /\b(?:glue[- ]?free|no[- ]?glue|without\s+glue|snap[- ]?fit|press[- ]?fit|dry[- ]?fit|interlocking|friction[- ]?fit|no\s+fasteners?)\b/i;

/** Chair mention (excluding negated forms like "not a chair"). */
const kChairWord = /\bchairs?\b/i;
const kNegatedChair = /\b(?:not|no|isn't|without)\s+(?:an?\s+|the\s+)?chairs?\b/gi;

/** Explicit glued construction (excludes "glue-free", "no glue", "without glue"). */
const kGluedConstruction = /\b(?:glued|glue[- ]?up|with\s+(?:wood\s+)?glue|using\s+(?:wood\s+)?glue|glued\s+joints?)\b/i;

/** Explicit request to use the built-in verified seating patterns again. */
const kStandardSeatingPattern =
  /\b(?:use|switch\s+to|stick\s+(?:with|to)|back\s+to)\s+(?:the\s+)?(?:standard\s+|verified\s+|built[- ]?in\s+)?(?:seating\s+patterns?|panelChair|frameStool|stepStool)\b/i;

/** Explicit non-protruding / flush / hidden / blind / unkeyed seating joinery that panelChair cannot express. */
const kCustomSeatingFlushOrBlind = [
  /\b(?:non[- ]?protruding|no\s+protruding|without\s+protruding)\b/i,
  /\b(?:non[- ]?overlapping|no\s+overlapping|without\s+overlapping)\b/i,
  /\b(?:flush|hidden|concealed|blind|stopped)\s+(?:mortise(?:s|-and-tenon)?|tenons?|joints?|joinery|dados?)\b/i,
  /\b(?:mortises?|tenons?|joints?|joinery)\s+(?:that\s+are\s+|are\s+|be\s+|should\s+be\s+)?(?:flush|hidden|concealed|blind|stopped)\b/i,
  /\bflush\s+(?:modern\s+|wooden\s+|plywood\s+)?(?:chair|stool|sides?|edges?|exterior|outer|faces?|construction|design|look)\b/i,
  /\b(?:no|not|without|don't\s+want|do\s+not\s+want|remove|hide)\s+(?:any\s+)?(?:the\s+|those\s+)?(?:keys?|wedges?|protruding\s+\w+|sticking[- ]?out\s+\w+|through[- ]?tenons?|exposed\s+(?:tenons?|joints?|keys?|ends?))\b/i,
  /\bunkeyed\b/i,
];

/** Explicit non-pattern joinery techniques requested by the user. */
const kCustomSeatingJoineryWord = String.raw`(?:finger[- ]?joints?|finger[- ]?jointed|box[- ]?joints?|dovetails?|half[- ]?laps?|lap[- ]?joints?|bridle[- ]?joints?|miter(?:ed)?[- ]?joints?|butt[- ]?joints?|rabbets?|rabbeted|dowels?|doweled|biscuit[- ]?joints?|domino(?:es|s)?|pocket[- ]?(?:holes?|screws?)|slot[- ]?together|slotted|flat[- ]?pack|knock[- ]?down|interlocking|kerf[- ]?bent|bentwood|blind\s+mortises?|stopped\s+mortises?|stopped\s+dados?|sliding\s+dovetails?)`;
const kNegatedCustomSeatingJoinery = new RegExp(
  String.raw`\b(?:no|not|without|avoid(?:ing)?|don't\s+use|do\s+not\s+use)\s+(?:any\s+)?${kCustomSeatingJoineryWord}\b`,
  'gi'
);
const kCustomSeatingJoinery = new RegExp(String.raw`\b${kCustomSeatingJoineryWord}\b`, 'i');

/** Explicit custom/override phrasing or seating forms the built-in patterns cannot produce. */
const kCustomSeatingFormOrOverride = [
  /\b(?:custom|bespoke|from\s+scratch|hand[- ]?built|manual(?:ly)?|non[- ]?standard|freeform|custom[- ]?built)\s+(?:\w+\s+)?(?:chair|stool|seating|construction|joinery|design|frame|layout)\b/i,
  /\b(?:without|skip|bypass|override|ignore|don't\s+use|do\s+not\s+use|instead\s+of|not\s+(?:a\s+|the\s+)?)\s*(?:the\s+)?(?:seating\s+|construction\s+|built[- ]?in\s+|standard\s+)?(?:patterns?|templates?|panelChair|frameStool|stepStool)\b/i,
  /\b(?:allow\s+custom|even\s+if\s+unverified|unverified\s+(?:chair|stool|seating|construction))\b/i,
  /\b(?:cantilever(?:ed)?|rocking|rocker|folding|collapsible|adirondack|lounge|sling|butterfly|saddle|tri[- ]?leg|three[- ]?leg(?:ged)?|3[- ]?leg(?:ged)?|x[- ]?frame|a[- ]?frame|trestle|sawhorse|stacking|stackable|nesting|curved[- ]?back|sculpted|armchair|arm\s*rests?|swivel)\b/i,
];

/**
 * True when the user's open requests explicitly ask for a custom or non-pattern seating construction
 * (e.g. a glued chair, flush/non-overlapping/blind mortise-and-tenon chair, non-pattern joinery,
 * or a chair/stool geometry that panelChair/frameStool/stepStool cannot express).
 * Generic chair/stool requests return false so they continue defaulting to the verified patterns.
 */
export function asksForCustomSeating(requests: readonly string[]): boolean {
  let asksChair = false;
  let custom = false;
  for (const text of requests) {
    if (kChairWord.test(text.replace(kNegatedChair, ''))) asksChair = true;
    if (kStandardSeatingPattern.test(text)) {
      custom = false;
      continue;
    }
    const withoutNegatedJoinery = text.replace(kNegatedCustomSeatingJoinery, '');
    const explicitFlushOrBlind = kCustomSeatingFlushOrBlind.some(re => re.test(text));
    const explicitJoinery = kCustomSeatingJoinery.test(withoutNegatedJoinery);
    const explicitFormOrOverride = kCustomSeatingFormOrOverride.some(re => re.test(text));
    // panelChair only makes keyed protruding through-tenons, so an explicitly glued chair cannot use it.
    // (frameStool and stepStool already use glued tenons, so "glued stool" alone stays on the verified pattern.)
    const explicitGluedChair = asksChair && !kGlueFree.test(text) && kGluedConstruction.test(text);
    // Explicitly demanding single-sided-only milling also allows custom seating when a pattern (like frameStool) needs flips.
    const explicitSingleSidedOnly = rejectsTwoSidedText(text) && !acceptsTwoSidedText(text);
    if (explicitFlushOrBlind || explicitJoinery || explicitFormOrOverride || explicitGluedChair || explicitSingleSidedOnly) {
      custom = true;
    }
  }
  return custom;
}

const kNegatedOpenNotch =
  /\b(?:no|not|without|avoid(?:ing)?|fix|eliminate|prevent|don't\s+(?:leave|use|make|want))\s+(?:any\s+)?(?:open\s+)?(?:edge\s+)?(?:notches?|c-notches?|open\s+mortises?)\b/i;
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

const kNegatedButtJoint = /\b(?:no|not|without|avoid(?:ing)?)\s+(?:plain\s+)?butt[- ]?joints?\b/gi;
const kExplicitButtOrNoJoinery = [
  /\b(?:plain\s+|simple\s+|glued\s+|screwed\s+)?butt[- ]?joint(?:s|ed)?\b/i,
  /\b(?:no|without)\s+(?:cnc\s+|mechanical\s+)?(?:joinery|joints|mortises|tenons|tabs|slots|dados)\b/i,
  /\bunjoined\b/i,
  /\b(?:glue|screw|nail|fasten)\s+(?:the\s+)?(?:boards?|panels?|parts?|pieces?)\s+(?:directly|flat|butt)\b/i,
];
const kExplicitLooseOrRemovablePart = [
  /\b(?:loose|lift[- ]?off|removable|drop[- ]?in|unattached|free[- ]?resting|resting\s+on\s+top)\s+(?:lid|cover|top|tray|insert|divider|shelf|panel|part|piece)s?\b/i,
  /\b(?:lid|cover|tray|insert)\s+(?:that\s+)?(?:just\s+)?(?:sits|rests|lifts)\s+(?:loosely\s+)?(?:on\s+top|off)\b/i,
];
const kExplicitSeparatePieces = [
  /\b(?:separate|standalone|independent|detached|individual)\s+(?:[a-z0-9-]+\s+)?(?:parts?|pieces?|brackets?|coasters?|panels?|plates?|signs?|blocks?|stands?|shelves?)\b/i,
  /\b(?:set|pack|pair|collection)\s+of\s+\d+\b/i,
  /\b(?:spaced\s+apart|exploded\s+view|floating\s+shelves?|allow\s+floating(?:\s+parts?)?)\b/i,
];

/**
 * True when the user explicitly requests butt-jointed / no-joinery panels, loose/removable lids,
 * or separate standalone pieces (never overriding explicit glue-free interlocking requests).
 */
export function allowsUnjoinedParts(requests: readonly string[]): boolean {
  if (requests.some(text => kGlueFree.test(text))) return false;
  return requests.some(text => {
    const cleaned = text.replace(kNegatedButtJoint, '');
    return (
      kExplicitButtOrNoJoinery.some(re => re.test(cleaned)) ||
      kExplicitLooseOrRemovablePart.some(re => re.test(text)) ||
      kExplicitSeparatePieces.some(re => re.test(text))
    );
  });
}

/**
 * True ONLY when the user explicitly asks for multiple separate / spaced / standalone pieces
 * or an exploded layout (stricter than allowsUnjoinedParts: plain butt-jointed boards must still touch).
 */
export function allowsSeparateFloatingParts(requests: readonly string[]): boolean {
  return requests.some(text => kExplicitSeparatePieces.some(re => re.test(text)));
}

const kExplicitHandFinishOrManualCorners = [
  /\b(?:hand[- ]?chisel|chisel(?:\s+out)?|square\s+out|hand[- ]?finish|finish\s+by\s+hand|file\s+out)\b/i,
  /\b(?:no|without)\s+dogbones?\b/i,
  /\b(?:square\s+inside\s+corners?|leave\s+(?:the\s+)?corners?\s+(?:rounded|uncut|unrelieved))\b/i,
  /\b(?:smaller\s+bit\s+later|second(?:ary)?\s+(?:smaller\s+)?(?:bit|pass)|two[- ]?bit)\b/i,
  /\b(?:allow|ignore)\s+(?:unreachable\s+corners?|toolpath[- ]?missing)\b/i,
];

/** True when the user explicitly accepts hand-finishing tight corners/cuts or using a secondary smaller bit. */
export function allowsUnmachinedCornersOrCuts(requests: readonly string[]): boolean {
  return requests.some(text => kExplicitHandFinishOrManualCorners.some(re => re.test(text)));
}

const kNegatedTwoSidedPhrase =
  /\b(?:no|not|never|don't|do\s+not|cannot|can't|avoid(?:ing)?|without|prefer\s+not\s+to)\s+(?:want\s+|use\s+|do\s+|allow\s+)?(?:any\s+)?(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|2[- ]?sided|dual[- ]?sided|flip(?:ping)?(?:\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|it))?|turning\s+(?:the\s+)?(?:board|stock|part|piece)\s+over|second\s+setup)\b/gi;

const kPostNegatedTwoSided =
  /\b(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|2[- ]?sided|flip(?:ping)?|second\s+setup)\s+(?:milling\s+|machining\s+)?(?:is\s+not|isn't|not)\s+(?:ok|okay|fine|acceptable|allowed|possible|wanted)\b/gi;

const kRejectTwoSidedPatterns = [
  /\b(?:single[- ]?sided|one[- ]?sided|1[- ]?sided)\b/i,
  new RegExp(kNegatedTwoSidedPhrase.source, 'i'),
  new RegExp(kPostNegatedTwoSided.source, 'i'),
  /\bprefer\s+(?:not\s+to\s+flip|no\s+flip|single[- ]?sided|one[- ]?sided)\b/i,
];

const kMachiningFeatureWord = String.raw`(?:pockets?|grooves?|dados?|mortises?|cuts?|engravings?|carvings?|inlays?|recess(?:es|ed)?|grips?|handles?|chamfers?|roundovers?|fillets?|milling|machining|features?|slots?)`;

const kAcceptTwoSidedPatterns = [
  /\b(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|both[- ]?sided|2[- ]?sided|dual[- ]?sided)\b/i,
  /\b(?:flip(?:ping)?\s+(?:the\s+)?(?:board|stock|part|piece|sheet|panel|wood|it)|turn(?:ing)?\s+(?:the\s+)?(?:board|stock|part|piece)\s+over|second\s+setup|side\s*b|two\s+setups?)\b/i,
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
  /\b(?:two[- ]?sided|double[- ]?sided|multi[- ]?sided|2[- ]?sided|flip(?:ping)?\s+(?:the\s+)?(?:board|stock|part|piece)|second\s+setup|both\s+faces?)\b/i;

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

/** True when the user's latest milling preference explicitly requires single-sided milling (rejecting flips). */
export function explicitlyRequiresSingleSided(requests: readonly string[], messages?: readonly ConversationMessageLike[]): boolean {
  let rejected = false;
  if (messages?.length) {
    const applied = messages.findLastIndex(message => message.proposalOutcome === 'applied');
    for (const message of messages.slice(applied + 1)) {
      if (message.role !== 'user' || message.event) continue;
      if (acceptsTwoSidedText(message.text)) rejected = false;
      else if (rejectsTwoSidedText(message.text)) rejected = true;
    }
    return rejected;
  }
  for (const text of requests) {
    if (acceptsTwoSidedText(text)) rejected = false;
    else if (rejectsTwoSidedText(text)) rejected = true;
  }
  return rejected;
}

/**
 * True when the user explicitly requested or accepted two-sided milling (flipping a part for a second setup)
 * in the open requests or by answering affirmatively to an assistant question about two-sided milling.
 * Respects chronological order so a later "keep it single-sided" revokes an earlier acceptance.
 */
export function allowsTwoSidedMilling(requests: readonly string[], messages?: readonly ConversationMessageLike[]): boolean {
  if (messages?.length) {
    const applied = messages.findLastIndex(message => message.proposalOutcome === 'applied');
    const open = messages.slice(applied + 1);
    let allowed = false;
    let askedTwoSided = false;
    for (const message of open) {
      if (message.role === 'assistant') {
        const prompt = assistantPromptText(message);
        if (prompt.trim()) askedTwoSided = kAssistantTwoSidedQuestion.test(prompt);
        continue;
      }
      if (message.role !== 'user' || message.event) continue;
      if (acceptsTwoSidedText(message.text)) {
        allowed = true;
      } else if (rejectsTwoSidedText(message.text)) {
        allowed = false;
      } else if (askedTwoSided) {
        if (kNegativeReply.test(message.text)) {
          allowed = false;
        } else if (kAffirmativeReply.test(message.text)) {
          allowed = true;
        }
      }
      askedTwoSided = false;
    }
    return allowed;
  }

  let allowed = false;
  for (const text of requests) {
    if (acceptsTwoSidedText(text)) allowed = true;
    else if (rejectsTwoSidedText(text)) allowed = false;
  }
  return allowed;
}
