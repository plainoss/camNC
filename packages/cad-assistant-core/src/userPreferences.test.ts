import { describe, expect, it } from 'vitest';
import {
  allowsOpenEdgeNotch,
  allowsSeparateFloatingParts,
  allowsTwoSidedMilling,
  allowsUnjoinedParts,
  allowsUnmachinedCuts,
  allowsUnreachedCorners,
  asksForCustomSeating,
  explicitlyRequiresSingleSided,
  isGlueFreePreference,
  type ConversationMessageLike,
} from './userPreferences';

describe('asksForCustomSeating', () => {
  it('keeps generic chair and stool requests on the verified seating patterns', () => {
    for (const prompt of [
      'Build a stool.',
      'Build a chair.',
      'Build a wooden dining chair, 850 mm tall.',
      'Design a bar stool with 18 mm plywood.',
      'Build a modern chair.',
      'Build a glued stool.',
      'Build a glue-free chair.',
      'Build an interlocking plywood chair.',
      'Build a flat-pack chair.',
      'Build a knock-down chair.',
      'Build a chair, keep it single-sided.',
      'Build a dining chair, no armrests.',
      'Build a chair, not a rocking chair.',
      'Build a chair, no blind mortises.',
      'Build a chair without dowels.',
      'Build a stool, no butt joints.',
      // Blocker #3: negated glue phrasing keeps panelChair default.
      "Build a chair, don't use glue.",
      'Build a chair, not glued.',
      'Build a chair without glued joints.',
      "Build a chair, I don't want to glue it.",
      "Build a chair, I don't want it glued.",
      'Build a chair, not using glue.',
      "Build a chair, I don't want to have to use glue.",
      // Medium #9: step/bar stool with wood screws, decorative "patterns", and excluding only the wrong stool pattern.
      'Build a step stool using wood screws.',
      'Build a bar stool with wood screws for the seat.',
      'Build a plain chair without patterns.',
      'Build a stool, not a stepStool.',
      'Build a bar stool, not a stepStool.',
      'Build a step stool, not a frameStool.',
      'Build a stool, not a panelChair.',
    ]) {
      expect(asksForCustomSeating([prompt]), prompt).toBe(false);
    }
  });

  it('recognizes explicit glued, flush, blind-mortise, non-overlapping, or custom seating requests', () => {
    for (const prompt of [
      'Build a glued modern chair with non-overlapping flush blind mortise-and-tenon joints.',
      'Build a glued chair from 18 mm birch plywood.',
      'Build a modern chair. I want to glue it together.',
      'Build a chair where nothing sticks out.',
      'Build a chair, tenons should not protrude.',
      'Build a modern chair using wood screws.',
      'Design a modern chair without protruding tenons or keys.',
      'Build a chair with hidden mortises and clean flush sides.',
      'Build a stool with finger joints.',
      'Make a doweled dining chair.',
      'Design a flat-pack slot-together chair.',
      'Build a custom wooden dining chair.',
      'Build a chair from scratch.',
      'Build a custom chair from scratch instead of panelChair.',
      "Build a chair, don't use panelChair.",
      'Build a chair without using panelChair.',
      'Build a chair, avoid panelChair.',
      'Build a chair without seating patterns.',
      'Build a stool with screwed frame joints.',
      'Build a stool using bolts.',
      'Build a stool without frameStool or stepStool.',
      'Build a stool without using stepStool or frameStool.',
      'Build a step stool, do not use stepStool.',
      'Build a bar stool, instead of frameStool.',
      'Make a rocking chair.',
      'Design a 3-legged stool.',
      'Build a cantilevered plywood chair.',
      'Build a 650 mm bar stool, single-sided only.',
    ]) {
      expect(asksForCustomSeating([prompt]), prompt).toBe(true);
    }
  });

  it('tracks multi-turn requests, reversals, and ask_user custom-seating confirmations', () => {
    expect(asksForCustomSeating(['Build a modern chair.', "I don't want sticking-out tenons or keys, make it glued."])).toBe(true);
    // Glued declared before chair is mentioned still resolves as a glued chair.
    expect(asksForCustomSeating(['I want to glue 18 mm birch plywood together.', 'Build a modern chair.'])).toBe(true);
    // Reversing a glued chair back to glue-free returns to panelChair.
    expect(asksForCustomSeating(['Build a glued chair.', 'Actually make it glue-free.'])).toBe(false);
    expect(asksForCustomSeating(['Build a custom glued chair.', 'Actually, switch to the standard panelChair pattern instead.'])).toBe(
      false
    );

    const user = (text: string): ConversationMessageLike => ({ role: 'user', text });
    const askCustom: ConversationMessageLike = {
      role: 'assistant',
      text: '',
      calls: [
        {
          name: 'ask_user',
          arguments: {
            question: 'panelChair uses protruding keyed through-tenons. Would you like a custom unverified chair instead?',
          },
        },
      ],
    };
    const askTwoSided: ConversationMessageLike = {
      role: 'assistant',
      text: '',
      calls: [
        {
          name: 'ask_user',
          arguments: { question: 'frameStool legs require two-sided milling (flipping the board). Is that acceptable?' },
        },
      ],
    };
    expect(asksForCustomSeating(['Build a sleek chair.', 'Yes'], [user('Build a sleek chair.'), askCustom, user('Yes')])).toBe(true);
    expect(asksForCustomSeating(['Build a sleek chair.', 'No'], [user('Build a sleek chair.'), askCustom, user('No')])).toBe(false);
    // Answering "No" to two-sided milling on a stool unlocks a custom single-sided stool.
    expect(asksForCustomSeating(['Build a 650 mm stool.', 'No'], [user('Build a 650 mm stool.'), askTwoSided, user('No')])).toBe(true);
    // Answering "No" to two-sided milling on a chair keeps panelChair (which is already single-sided).
    expect(asksForCustomSeating(['Build a chair.', 'No'], [user('Build a chair.'), askTwoSided, user('No')])).toBe(false);

    // Medium #9: explicitly switching to frameStool supersedes an earlier single-sided-only constraint.
    expect(asksForCustomSeating(['Build a 650 mm bar stool, single-sided only.', 'Actually, switch to frameStool.'])).toBe(false);
    expect(explicitlyRequiresSingleSided(['Build a 650 mm bar stool, single-sided only.', 'Actually, switch to frameStool.'])).toBe(false);
    expect(asksForCustomSeating(['Build a 650 mm bar stool, single-sided only.', 'Actually, use a frameStool instead.'])).toBe(false);
    expect(explicitlyRequiresSingleSided(['Build a 650 mm bar stool, single-sided only.', 'Actually, use a frameStool instead.'])).toBe(
      false
    );

    // Blocker #4: a two-sided milling question mentioning "custom chair" must NOT clobber user-authored custom seating.
    const askCustomChairTwoSided: ConversationMessageLike = {
      role: 'assistant',
      text: '',
      calls: [
        {
          name: 'ask_user',
          arguments: {
            question: 'The custom chair legs need blind mortises on both faces (two-sided milling). Is flipping okay?',
          },
        },
      ],
    };
    expect(
      asksForCustomSeating(
        ['Build a modern chair with flush blind mortises.', 'No'],
        [user('Build a modern chair with flush blind mortises.'), askCustomChairTwoSided, user('No')]
      )
    ).toBe(true);
    expect(
      allowsTwoSidedMilling(
        ['Build a modern chair with flush blind mortises.', 'No'],
        [user('Build a modern chair with flush blind mortises.'), askCustomChairTwoSided, user('No')]
      )
    ).toBe(false);

    // Blocker #4: discarded Proposal: followed by "No, make it wider." must NOT clobber custom seating.
    const discardedProposal: ConversationMessageLike[] = [
      user('Build a modern chair with flush blind mortises.'),
      { role: 'assistant', text: 'Proposal: Here is your custom chair.' },
      { role: 'user', event: true, proposalOutcome: 'discarded', text: 'Application event: discarded.' },
      user('No, make it wider.'),
    ];
    expect(asksForCustomSeating(['Build a modern chair with flush blind mortises.', 'No, make it wider.'], discardedProposal)).toBe(true);

    // Blocker #4: positive idioms like "Yes, no problem!" and "Sure, I don't mind." confirm custom seating.
    expect(
      asksForCustomSeating(
        ['Build a sleek chair.', 'Yes, no problem!'],
        [user('Build a sleek chair.'), askCustom, user('Yes, no problem!')]
      )
    ).toBe(true);
    expect(
      asksForCustomSeating(
        ['Build a sleek chair.', "Sure, I don't mind."],
        [user('Build a sleek chair.'), askCustom, user("Sure, I don't mind.")]
      )
    ).toBe(true);
  });
});

describe('isGlueFreePreference', () => {
  it('handles negated glue and negated glue-free phrasing accurately', () => {
    expect(isGlueFreePreference(["Build a chair, don't use glue."])).toBe(true);
    expect(isGlueFreePreference(['Build a chair, not glued.'])).toBe(true);
    expect(isGlueFreePreference(['Build a chair without glued joints.'])).toBe(true);
    expect(isGlueFreePreference(["Build a chair, I don't want to glue it."])).toBe(true);
    expect(isGlueFreePreference(["Build a chair, I don't want it glued."])).toBe(true);
    expect(isGlueFreePreference(['Build a chair, not using glue.'])).toBe(true);
    expect(isGlueFreePreference(["Build a chair, I don't want to have to use glue."])).toBe(true);
    expect(isGlueFreePreference(["Actually don't make it glue-free, use glue."])).toBe(false);
    expect(isGlueFreePreference(['Instead of glue-free, use glue.'])).toBe(false);
    expect(isGlueFreePreference(['Build a glue-free chair.', "Actually don't make it glue-free, use glue."])).toBe(false);
    expect(isGlueFreePreference(['Tannenbaum steckbar, 3mm MDF'])).toBe(true);
    expect(isGlueFreePreference(['Box ohne Leim, mit Klemmpassung'])).toBe(true);
    expect(isGlueFreePreference(['Bitte nicht verleimen'])).toBe(true);
    expect(isGlueFreePreference(['Ohne Verleimung stecken'])).toBe(true);
    expect(isGlueFreePreference(['Box ohne Leim', 'Doch mit Holzleim verleimen'])).toBe(false);
    expect(isGlueFreePreference(['Tannenbaum steckbar', 'Nicht mehr steckbar, lieber verleimen'])).toBe(false);
  });
});

describe('stability override preferences', () => {
  it('allows open edge notches only when explicitly requested and not negated', () => {
    expect(allowsOpenEdgeNotch(['Build a dollhouse.'])).toBe(false);
    expect(allowsOpenEdgeNotch(['Tannenbaum steckbar, 3mm MDF'])).toBe(false);
    expect(allowsOpenEdgeNotch(['Rahmen mit offenem Schlitz am Rand'])).toBe(true);
    expect(allowsOpenEdgeNotch(['Bitte keine offenen Schlitze am Rand'])).toBe(false);
    expect(allowsOpenEdgeNotch(['Ohne offene Nuten bauen'])).toBe(false);
    expect(allowsOpenEdgeNotch(['Rahmen mit offenem Schlitz am Rand', 'Bitte keine offenen Schlitze'])).toBe(false);
    expect(allowsOpenEdgeNotch(['No open notches, make mortises enclosed.'])).toBe(false);
    expect(allowsOpenEdgeNotch(['No open slots please.'])).toBe(false);
    expect(allowsOpenEdgeNotch(['Avoid open dados.'])).toBe(false);
    expect(allowsOpenEdgeNotch(['Build a frame, avoid bridle joints.'])).toBe(false);
    expect(allowsOpenEdgeNotch(['Parts keep falling out, fix the joints.'])).toBe(false);
    expect(allowsOpenEdgeNotch(['Use open edge notches for the rails.'])).toBe(true);
    expect(allowsOpenEdgeNotch(['Join the frame with a bridle joint.'])).toBe(true);
    expect(allowsOpenEdgeNotch(['Make a slide-in open slot on the edge.'])).toBe(true);
    expect(allowsOpenEdgeNotch(['Use open edge notches.', 'Actually parts slide out, no open notches.'])).toBe(false);
  });

  it('distinguishes butt-jointed / loose parts from separate floating parts and handles negations and reversals', () => {
    expect(allowsUnjoinedParts(['Build a box.'])).toBe(false);
    expect(allowsUnjoinedParts(['Build a box with plain butt joints.'])).toBe(true);
    expect(allowsSeparateFloatingParts(['Build a box with plain butt joints.'])).toBe(false);
    expect(allowsUnjoinedParts(['Build a glue-free box with butt joints.'])).toBe(false);
    // Loose lift-off lids remain allowed even on glue-free boxes.
    expect(allowsUnjoinedParts(['Build a glue-free box with a loose lift-off lid.'])).toBe(true);
    // Reversing glue-free to glued butt joints is honored chronologically.
    expect(isGlueFreePreference(["Not glue-free, I'll glue it."])).toBe(false);
    expect(isGlueFreePreference(['Build a glue-free box.', 'Actually never mind glue-free, use plain butt joints with glue.'])).toBe(false);
    expect(allowsUnjoinedParts(['Build a glue-free box.', 'Actually never mind glue-free, use plain butt joints with glue.'])).toBe(true);
    // Negated butt joints and chronological revocation return false.
    expect(allowsUnjoinedParts(["Build a box, don't use butt joints."])).toBe(false);
    expect(allowsUnjoinedParts(['Build a box with plain butt joints.', 'Actually use finger joints, no butt joints.'])).toBe(false);
    expect(allowsUnjoinedParts(['Build a box with a loose lift-off lid.'])).toBe(true);
    expect(allowsSeparateFloatingParts(['Build a box with a loose lift-off lid.'])).toBe(false);
    expect(allowsUnjoinedParts(['Make a set of 4 coasters.'])).toBe(true);
    expect(allowsSeparateFloatingParts(['Make a set of 4 coasters.'])).toBe(true);
    expect(allowsSeparateFloatingParts(['Make two separate wall brackets.'])).toBe(true);
    expect(
      allowsSeparateFloatingParts([
        'These are intentionally six independent loose flat cutout decorations, not an assembled object. They are separate CNC cutout parts nested side-by-side on a 3 mm MDF sheet, with no mechanical joints required.',
      ])
    ).toBe(true);
    expect(
      allowsUnjoinedParts([
        'These are intentionally six independent loose flat cutout decorations, not an assembled object. They are separate CNC cutout parts nested side-by-side on a 3 mm MDF sheet, with no mechanical joints required.',
      ])
    ).toBe(true);
    expect(allowsSeparateFloatingParts(["Don't make separate cutout decorations, join them."])).toBe(false);
    expect(allowsSeparateFloatingParts(['Make the shelf depth independent of the side panels.'])).toBe(false);
    expect(allowsUnjoinedParts(['Make the shelf depth independent of the side panels.'])).toBe(false);
    expect(allowsSeparateFloatingParts(['Keep the divider separate from the outer parts.'])).toBe(false);
    expect(allowsUnjoinedParts(['Keep the divider separate from the outer parts.'])).toBe(false);
    expect(allowsSeparateFloatingParts(['Build a floor bookshelf, not floating shelves.'])).toBe(false);
    expect(allowsSeparateFloatingParts(["Don't make separate parts, join them."])).toBe(false);
    expect(allowsUnjoinedParts(['No butt joints please.'])).toBe(false);
    // Medium #6: rejecting a specific joint style does NOT mean "no joinery at all".
    expect(allowsUnjoinedParts(['Build a box with finger joints, no dados.'])).toBe(false);
    expect(allowsUnjoinedParts(['Build a box with mortises, no tabs.'])).toBe(false);
    expect(allowsUnjoinedParts(['Build a box without mortises.'])).toBe(false);
    expect(allowsUnjoinedParts(['Build a box with no joinery.'])).toBe(true);
  });

  it('splits corner-relief relaxation from missing-toolpath relaxation', () => {
    expect(allowsUnreachedCorners(['Build a mortise and tenon table.'])).toBe(false);
    expect(allowsUnmachinedCuts(['Build a mortise and tenon table.'])).toBe(false);
    expect(allowsUnreachedCorners(["I don't want to chisel corners by hand, add dogbones."])).toBe(false);
    expect(allowsUnreachedCorners(["Don't leave the corners rounded, add dogbones."])).toBe(false);
    // Medium #7: "no dogbones" / hand-chiseling relaxes unreachable corners ONLY, never completely missing toolpaths.
    expect(allowsUnreachedCorners(['No dogbones, I will chisel the tight corners by hand.'])).toBe(true);
    expect(allowsUnmachinedCuts(['No dogbones, I will chisel the tight corners by hand.'])).toBe(false);
    expect(allowsUnreachedCorners(['No dogbones.'])).toBe(true);
    expect(allowsUnmachinedCuts(['No dogbones.'])).toBe(false);
    // Secondary smaller bit / two-bit / explicit toolpath-missing override relaxes both.
    expect(allowsUnreachedCorners(['I will finish narrow slots with a smaller bit later.'])).toBe(true);
    expect(allowsUnmachinedCuts(['I will finish narrow slots with a smaller bit later.'])).toBe(true);
    expect(allowsUnmachinedCuts(['Use a two-bit setup for the fine slots.'])).toBe(true);
    expect(allowsUnmachinedCuts(['Allow toolpath-missing for the decorative engraving.'])).toBe(true);
    expect(allowsUnmachinedCuts(['I will finish narrow slots with a smaller bit later.', 'Actually no smaller bit.'])).toBe(false);
    expect(allowsUnreachedCorners(["No dogbones, I'll chisel them.", 'Actually add dogbones.'])).toBe(false);
    expect(allowsUnreachedCorners(['No dogbones.', "Seriously, don't use dogbones."])).toBe(true);
  });
});

describe('allowsTwoSidedMilling', () => {
  it('defaults to false for generic requests, unrelated layout, and negated two-sided phrases', () => {
    for (const prompt of [
      'Build a bookshelf with a center divider.',
      'Build a simple tray.',
      'Put a shelf on top and a drawer underneath.',
      'Keep it single-sided only.',
      'No two-sided milling please.',
      "Don't flip the board.",
      "I don't want a second setup.",
      'Can we avoid doing a second setup?',
      "Don't cut on both sides.",
      'No pockets on both faces.',
      'Two-sided milling is not okay.',
      'Flipping is not acceptable.',
      // Blocker #1: non-surface-machining "both sides" / "top and bottom" / "front and back" / bare "side B".
      'Build a serving tray with cutout handles on both sides.',
      'Build a desk with drawers on both sides.',
      'Add a 20 mm overhang on both sides.',
      'Make a crate with front and back handles.',
      'Build a bookshelf with top and bottom slots for the shelves.',
      'Build a stand with top fillets and bottom slots.',
      'Join side A and side B of the box.',
      // Blocker #2: negated two-sided phrases & same-message single-sided overrides.
      "I don't want to do two-sided milling.",
      "I don't want to have to flip the board.",
      "Don't put pockets on both faces.",
      "Don't put blind mortises on both faces.",
      "Don't machine the panel on both faces.",
      "Don't make it two-sided.",
      'Flipping the board is not okay.',
      'Two-sided parts are not acceptable.',
      'Pockets on both faces are not okay.',
      'Side B milling is not okay.',
      'Two setups are not acceptable.',
      'Instead of two-sided milling, make it single-sided.',
      'Skip two-sided milling.',
    ]) {
      expect(allowsTwoSidedMilling([prompt]), prompt).toBe(false);
    }
  });

  it('returns true when two-sided milling or features on both faces are explicitly requested or accepted', () => {
    for (const prompt of [
      'Build a double-sided sign.',
      'Two-sided milling is fine.',
      'Ok to flip the board for a second setup.',
      'Cut blind dados on both faces of the center divider.',
      'Mill pockets on both sides of the panel.',
      'Side B milling is fine.',
      'Flip to side B for the rear pockets.',
      'Make a reversible cutting board.',
      'Add a juice groove on top and finger grips underneath.',
      'Single-sided if possible, otherwise two-sided is fine.',
    ]) {
      expect(allowsTwoSidedMilling([prompt]), prompt).toBe(true);
    }
  });

  it('respects chronological reversals in requests', () => {
    expect(allowsTwoSidedMilling(['Two-sided milling is fine.', 'Actually keep it single-sided.'])).toBe(false);
    expect(allowsTwoSidedMilling(['Two-sided is fine.', 'Never mind two-sided, keep it single-sided.'])).toBe(false);
    expect(allowsTwoSidedMilling(['Keep it single-sided.', 'On second thought, flipping the board is fine.'])).toBe(true);
  });

  it('recognizes short affirmative replies to an assistant two-sided question and scopes after applied proposals', () => {
    const user = (text: string): ConversationMessageLike => ({ role: 'user', text });
    const askTwoSided: ConversationMessageLike = {
      role: 'assistant',
      text: '',
      calls: [
        {
          name: 'ask_user',
          arguments: { question: 'Blind dados on both faces require two-sided milling (flipping the board). Is that acceptable?' },
        },
      ],
    };
    const askHeight: ConversationMessageLike = {
      role: 'assistant',
      text: '',
      calls: [{ name: 'ask_user', arguments: { question: 'How tall should the shelf be?' } }],
    };
    const applied: ConversationMessageLike = {
      role: 'user',
      event: true,
      proposalOutcome: 'applied',
      text: 'Application event (data): applied.',
    };

    expect(allowsTwoSidedMilling(['Build a bookshelf.', 'Yes'], [user('Build a bookshelf.'), askTwoSided, user('Yes')])).toBe(true);
    expect(
      allowsTwoSidedMilling(['Build a bookshelf.', 'Sure, go ahead.'], [user('Build a bookshelf.'), askTwoSided, user('Sure, go ahead.')])
    ).toBe(true);
    expect(allowsTwoSidedMilling(['Build a bookshelf.', 'No'], [user('Build a bookshelf.'), askTwoSided, user('No')])).toBe(false);
    expect(explicitlyRequiresSingleSided(['Build a bookshelf.', 'No'], [user('Build a bookshelf.'), askTwoSided, user('No')])).toBe(true);
    // Plain-text Question: mentioning "both sides" / "flipping the panel" pairs with "Yes".
    const textAskPanel: ConversationMessageLike = {
      role: 'assistant',
      text: 'Question: Cutting pockets on both sides requires flipping the panel over. Is that okay?',
    };
    expect(allowsTwoSidedMilling(['Build a shelf.', 'Yes'], [user('Build a shelf.'), textAskPanel, user('Yes')])).toBe(true);
    // "Yes" to "Should I keep it single-sided instead of flipping the board?" does NOT grant two-sided consent.
    const askKeepSingle: ConversationMessageLike = {
      role: 'assistant',
      text: 'Question: Should I keep it single-sided instead of flipping the board?',
    };
    expect(allowsTwoSidedMilling(['Build a shelf.', 'Yes'], [user('Build a shelf.'), askKeepSingle, user('Yes')])).toBe(false);
    expect(explicitlyRequiresSingleSided(['Build a shelf.', 'Yes'], [user('Build a shelf.'), askKeepSingle, user('Yes')])).toBe(true);
    // "Yes" to an unrelated question does NOT grant two-sided consent.
    expect(allowsTwoSidedMilling(['Build a bookshelf.', 'Yes'], [user('Build a bookshelf.'), askHeight, user('Yes')])).toBe(false);
    // Earlier two-sided consent does not leak past an applied proposal into the next piece.
    expect(
      allowsTwoSidedMilling(
        ['Now build a tray.'],
        [user('Build a bookshelf.'), askTwoSided, user('Yes'), applied, user('Now build a tray.')]
      )
    ).toBe(false);

    // Blocker #4: positive idioms ("Yes, no problem!", "Sure, I don't mind.", "I don't mind at all.", "No problem, please proceed.") confirm two-sided milling.
    expect(
      allowsTwoSidedMilling(['Build a bookshelf.', 'Yes, no problem!'], [user('Build a bookshelf.'), askTwoSided, user('Yes, no problem!')])
    ).toBe(true);
    expect(
      allowsTwoSidedMilling(
        ['Build a bookshelf.', "Sure, I don't mind."],
        [user('Build a bookshelf.'), askTwoSided, user("Sure, I don't mind.")]
      )
    ).toBe(true);
    expect(
      allowsTwoSidedMilling(
        ['Build a bookshelf.', "I don't mind at all."],
        [user('Build a bookshelf.'), askTwoSided, user("I don't mind at all.")]
      )
    ).toBe(true);
    expect(
      allowsTwoSidedMilling(
        ['Build a bookshelf.', 'No problem, please proceed.'],
        [user('Build a bookshelf.'), askTwoSided, user('No problem, please proceed.')]
      )
    ).toBe(true);

    // Mixed positive-then-negative pivots and "Actually, no." reject two-sided milling instead of confirming.
    expect(
      allowsTwoSidedMilling(
        ['Build a bookshelf.', 'Yes, actually no.'],
        [user('Build a bookshelf.'), askTwoSided, user('Yes, actually no.')]
      )
    ).toBe(false);
    expect(
      allowsTwoSidedMilling(
        ['Build a bookshelf.', "Sure, I'd rather not."],
        [user('Build a bookshelf.'), askTwoSided, user("Sure, I'd rather not.")]
      )
    ).toBe(false);
    expect(
      explicitlyRequiresSingleSided(
        ['Build a bookshelf.', 'Actually, no.'],
        [user('Build a bookshelf.'), askTwoSided, user('Actually, no.')]
      )
    ).toBe(true);

    // Propose-removal questions ("Should I drop two-sided milling?") have correct Yes=revoke / No=keep polarity.
    const askDropTwoSided: ConversationMessageLike = {
      role: 'assistant',
      text: 'Question: Should I drop two-sided milling?',
    };
    expect(
      allowsTwoSidedMilling(
        ['Build a divider with two-sided milling.', 'Yes'],
        [user('Build a divider with two-sided milling.'), askDropTwoSided, user('Yes')]
      )
    ).toBe(false);
    expect(
      allowsTwoSidedMilling(
        ['Build a divider with two-sided milling.', 'No'],
        [user('Build a divider with two-sided milling.'), askDropTwoSided, user('No')]
      )
    ).toBe(true);

    // Common anaphoric confirmation prompts ("Would you like me to proceed?", "Does that sound good?") inherit the preceding sentence.
    expect(
      allowsTwoSidedMilling(
        ['Build a divider.', 'Yes'],
        [
          user('Build a divider.'),
          { role: 'assistant', text: 'Question: Blind dados require two-sided milling. Would you like me to proceed?' },
          user('Yes'),
        ]
      )
    ).toBe(true);
    expect(
      allowsTwoSidedMilling(
        ['Build a divider.', 'Yes'],
        [
          user('Build a divider.'),
          { role: 'assistant', text: 'Question: Blind dados require two-sided milling. Does that sound good?' },
          user('Yes'),
        ]
      )
    ).toBe(true);

    // Blocker #4: discarded Proposal: followed by "No, make it wider." does NOT clobber earlier two-sided consent.
    expect(
      allowsTwoSidedMilling(
        ['Build a divider with two-sided milling.', 'No, make it wider.'],
        [
          user('Build a divider with two-sided milling.'),
          { role: 'assistant', text: 'Proposal: Here is the divider (two-sided milling).' },
          { role: 'user', event: true, proposalOutcome: 'discarded', text: 'Application event: discarded.' },
          user('No, make it wider.'),
        ]
      )
    ).toBe(true);

    // Blocker #4: background mention of avoiding two-sided milling in a Question: about width must NOT grant consent on "Yes"
    // (across multi-sentence, semicolon, or single-sentence questions).
    for (const qText of [
      'Question: I kept the divider single-sided to avoid two-sided milling. Should I make it 500 mm wide?',
      'Question: I kept the divider single-sided to avoid two-sided milling; should I make it 500 mm wide?',
      'Question: Since we want to avoid two-sided milling, should I make the divider 500 mm wide?',
    ]) {
      const widthQuestion: ConversationMessageLike = { role: 'assistant', text: qText };
      expect(allowsTwoSidedMilling(['Build a divider.', 'Yes'], [user('Build a divider.'), widthQuestion, user('Yes')]), qText).toBe(false);
    }
  });
});
