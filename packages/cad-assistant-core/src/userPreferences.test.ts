import { describe, expect, it } from 'vitest';
import {
  allowsOpenEdgeNotch,
  allowsSeparateFloatingParts,
  allowsTwoSidedMilling,
  allowsUnjoinedParts,
  allowsUnmachinedCornersOrCuts,
  asksForCustomSeating,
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
      'Design a modern chair without protruding tenons or keys.',
      'Build a chair with hidden mortises and clean flush sides.',
      'Build a stool with finger joints.',
      'Make a doweled dining chair.',
      'Design a flat-pack slot-together chair.',
      'Build a custom chair from scratch instead of panelChair.',
      'Make a rocking chair.',
      'Design a 3-legged stool.',
      'Build a cantilevered plywood chair.',
    ]) {
      expect(asksForCustomSeating([prompt]), prompt).toBe(true);
    }
  });

  it('tracks multi-turn requests and allows reverting back to standard patterns', () => {
    expect(asksForCustomSeating(['Build a modern chair.', "I don't want sticking-out tenons or keys, make it glued."])).toBe(true);
    expect(asksForCustomSeating(['Build a custom glued chair.', 'Actually, switch to the standard panelChair pattern instead.'])).toBe(
      false
    );
  });
});

describe('stability override preferences', () => {
  it('allows open edge notches only when explicitly requested and not negated', () => {
    expect(allowsOpenEdgeNotch(['Build a dollhouse.'])).toBe(false);
    expect(allowsOpenEdgeNotch(['No open notches, make mortises enclosed.'])).toBe(false);
    expect(allowsOpenEdgeNotch(['Parts keep falling out, fix the joints.'])).toBe(false);
    expect(allowsOpenEdgeNotch(['Use open edge notches for the rails.'])).toBe(true);
    expect(allowsOpenEdgeNotch(['Join the frame with a bridle joint.'])).toBe(true);
    expect(allowsOpenEdgeNotch(['Make a slide-in open slot on the edge.'])).toBe(true);
    expect(allowsOpenEdgeNotch(['Use open edge notches.', 'Actually parts slide out, no open notches.'])).toBe(false);
  });

  it('distinguishes butt-jointed / loose parts from separate floating parts and respects glue-free', () => {
    expect(allowsUnjoinedParts(['Build a box.'])).toBe(false);
    expect(allowsUnjoinedParts(['Build a box with plain butt joints.'])).toBe(true);
    expect(allowsSeparateFloatingParts(['Build a box with plain butt joints.'])).toBe(false);
    expect(allowsUnjoinedParts(['Build a glue-free box with butt joints.'])).toBe(false);
    expect(allowsUnjoinedParts(['Build a box with a loose lift-off lid.'])).toBe(true);
    expect(allowsSeparateFloatingParts(['Build a box with a loose lift-off lid.'])).toBe(false);
    expect(allowsUnjoinedParts(['Make a set of 4 coasters.'])).toBe(true);
    expect(allowsSeparateFloatingParts(['Make a set of 4 coasters.'])).toBe(true);
    expect(allowsSeparateFloatingParts(['Make two separate wall brackets.'])).toBe(true);
    expect(allowsUnjoinedParts(['No butt joints please.'])).toBe(false);
  });

  it('allows unmachined corners/cuts only when hand-finishing or secondary bit is explicitly requested', () => {
    expect(allowsUnmachinedCornersOrCuts(['Build a mortise and tenon table.'])).toBe(false);
    expect(allowsUnmachinedCornersOrCuts(['No dogbones, I will chisel the tight corners by hand.'])).toBe(true);
    expect(allowsUnmachinedCornersOrCuts(['I will finish narrow slots with a smaller bit later.'])).toBe(true);
  });
});

describe('allowsTwoSidedMilling', () => {
  it('defaults to false for generic requests and unrelated top/underneath assembly layout', () => {
    for (const prompt of [
      'Build a bookshelf with a center divider.',
      'Build a simple tray.',
      'Put a shelf on top and a drawer underneath.',
      'Keep it single-sided only.',
      'No two-sided milling please.',
      "Don't flip the board.",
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
