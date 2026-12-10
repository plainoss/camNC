import type { LibraryTool } from '@wbcnc/cam';
import type { BoardV1 } from '../boards';
import { describe, expect, it } from 'vitest';
import { kBuiltInBits, kDefaultBit, kDefaultPlan, type PlanSettingsV1 } from '../planSettings';
import { autoBitNote, autoBitPlan, bitReach, chosenByUser, deepestCut, pickBitForDepth } from './autoBit';

const board = (thickness: number, over: Partial<Pick<BoardV1, 'measuredThickness' | 'cut'>> = {}) => ({ thickness, ...over });
const own = (b: Omit<LibraryTool, 'number'>): LibraryTool => ({ number: 9, ...b, id: b.name, source: 'library' }) as LibraryTool;

describe('bit reach', () => {
  it('is the flute length, or the stick-out when that is shorter', () => {
    expect(bitReach({ fluteLength: 32 })).toBe(32);
    expect(bitReach({ fluteLength: 32, stickout: 25 })).toBe(25);
    expect(bitReach({ stickout: 25 })).toBeUndefined();
  });

  it('is needed through the thickest board and the cut below', () => {
    expect(deepestCut([board(18), board(40)], 0.3)).toBe(40.3);
    expect(deepestCut([board(18, { measuredThickness: 19 })], 0.3)).toBe(19.3);
  });
});

describe('picking a bit for the depth', () => {
  it('keeps the 1/8″ bit where its flutes reach', () => {
    expect(pickBitForDepth(kBuiltInBits, 6.6)).toBe(kDefaultBit);
  });

  it('takes the thinnest bit that reaches through thicker stock', () => {
    expect(pickBitForDepth(kBuiltInBits, 18.3)?.name).toBe('1/8″ compression');
    expect(pickBitForDepth(kBuiltInBits, 28)?.diameter).toBe(6);
  });

  it('takes the longest bit when none reaches, the thicker of equal ones', () => {
    expect(pickBitForDepth(kBuiltInBits, 40.6)?.diameter).toBe(8);
  });

  it('prefers the user’s own bit, and passes over bits of unknown length and ball ends', () => {
    const long = own({ diameter: 8, name: '8 mm long', fluteLength: 42 });
    const unknown = own({ diameter: 4, name: '4 mm' });
    const ball = own({ diameter: 6, name: '6 mm ball', fluteLength: 50, shape: 'ball' });
    expect(pickBitForDepth([...kBuiltInBits, long, unknown, ball], 40.6)).toBe(long);
    expect(pickBitForDepth([...kBuiltInBits, own({ diameter: 6, name: 'my 6 mm', fluteLength: 32 })], 28)?.name).toBe('my 6 mm');
    const own3mm = own({ diameter: 3, name: 'my 3 mm', fluteLength: 14 });
    expect(pickBitForDepth([...kBuiltInBits, own3mm], 6.6)).toBe(own3mm);
  });
});

const fresh = { firstLayout: true };

describe('the job’s automatic bit', () => {
  it('switches a default job on thick stock and says why', () => {
    const plan = autoBitPlan(undefined, [board(40)], kBuiltInBits, fresh)!;
    expect(plan.bit.diameter).toBe(8);
    expect(plan.autoBit).toEqual({ depth: 40.3 });
    expect(autoBitNote(plan)).toMatch(/No bit reaches the 40.3 mm deep cut.*32 mm/);
    const reaches = autoBitPlan(undefined, [board(18)], kBuiltInBits, fresh)!;
    expect(autoBitNote(reaches)).toMatch(/Picked for the 18.3 mm deep cut.*25 mm/);
  });

  it('keeps the default bit on thin stock, and picks again when the stock gets thicker', () => {
    const thin = autoBitPlan(undefined, [board(6)], kBuiltInBits, fresh)!;
    expect(thin.bit).toBe(kDefaultBit);
    expect(autoBitNote(thin)).toMatch(/Picked for the 6.3 mm deep cut.*12.7 mm/);
    expect(autoBitPlan(thin, [board(40)], kBuiltInBits)?.bit.diameter).toBe(8);
  });

  it('leaves the bit of a job planned before, whose boards and programs may be made with it', () => {
    expect(autoBitPlan(kDefaultPlan, [board(40)], kBuiltInBits)).toBeUndefined();
  });

  it('picks again when the stock changes, and nothing when it is the same', () => {
    const first = autoBitPlan(undefined, [board(40)], kBuiltInBits, fresh)!;
    expect(autoBitPlan(first, [board(40)], kBuiltInBits)).toBeUndefined();
    const thinner = autoBitPlan(first, [board(6)], kBuiltInBits)!;
    expect(thinner.bit).toBe(kDefaultBit);
    expect(thinner.autoBit).toEqual({ depth: 6.3 });
  });

  it('drops job cutting overrides made for the old bit', () => {
    const plan: PlanSettingsV1 = { ...kDefaultPlan, cutting: { feed: 1000 } };
    expect(autoBitPlan(plan, [board(40)], kBuiltInBits, fresh)?.cutting).toBeUndefined();
  });

  it('never changes a bit the user chose, even the default one', () => {
    const six: PlanSettingsV1 = { ...kDefaultPlan, bit: kBuiltInBits.find(b => b.diameter === 6)! };
    expect(autoBitPlan(six, [board(40)], kBuiltInBits, fresh)).toBeUndefined();
    const chosen = chosenByUser(autoBitPlan(undefined, [board(40)], kBuiltInBits, fresh)!);
    expect(chosen.autoBit).toBeUndefined();
    expect(autoBitNote(chosen)).toBeUndefined();
    expect(autoBitPlan({ ...chosen, bit: kDefaultBit }, [board(40)], kBuiltInBits, fresh)).toBeUndefined();
  });

  it('never changes the bit once a board is cut', () => {
    expect(autoBitPlan(undefined, [board(40, { cut: { keys: ['a'], at: 1 } })], kBuiltInBits, fresh)).toBeUndefined();
  });
});
