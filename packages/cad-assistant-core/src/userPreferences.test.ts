import { describe, expect, it } from 'vitest';
import {
  allowsOpenEdgeNotch,
  allowsSeparateFloatingParts,
  allowsTwoSidedMilling,
  allowsUnjoinedParts,
  allowsUnmachinedCornersOrCuts,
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
  });
});

describe('stability override preferences', () => {
  it('allows open edge notches only when explicitly requested and not negated', () => {
    expect(allowsOpenEdgeNotch(['Build a dollhouse.'])).toBe(false);
    expect(allowsOpenEdgeNotch(['No open notches, make mortises enclosed.'])).toBe(false);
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
    expect(allowsSeparateFloatingParts(['Build a floor bookshelf, not floating shelves.'])).toBe(false);
    expect(allowsSeparateFloatingParts(["Don't make separate parts, join them."])).toBe(false);
    expect(allowsUnjoinedParts(['No butt joints please.'])).toBe(false);
  });

  it('allows unmachined corners/cuts only when hand-finishing or secondary bit is explicitly requested and not negated', () => {
    expect(allowsUnmachinedCornersOrCuts(['Build a mortise and tenon table.'])).toBe(false);
    expect(allowsUnmachinedCornersOrCuts(["I don't want to chisel corners by hand, add dogbones."])).toBe(false);
    expect(allowsUnmachinedCornersOrCuts(["Don't leave the corners rounded, add dogbones."])).toBe(false);
    expect(allowsUnmachinedCornersOrCuts(['No dogbones, I will chisel the tight corners by hand.'])).toBe(true);
    expect(allowsUnmachinedCornersOrCuts(['I will finish narrow slots with a smaller bit later.'])).toBe(true);
    expect(allowsUnmachinedCornersOrCuts(["No dogbones, I'll chisel them.", 'Actually add dogbones.'])).toBe(false);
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
      'Make a reversible cutting board.',
      'Add a juice groove on top and finger grips underneath.',
      'Single-sided if possible, otherwise two-sided is fine.',
    ]) {
      expect(allowsTwoSidedMilling([prompt]), prompt).toBe(true);
    }
  });

  it('respects chronological reversals in requests', () => {
    expect(allowsTwoSidedMilling(['Two-sided milling is fine.', 'Actually keep it single-sided.'])).toBe(false);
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
  });
});
