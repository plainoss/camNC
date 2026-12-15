import { describe, expect, it } from 'vitest';
import { bitKey, cuttingKey, defaultCutting, kBuiltInBits, kDefaultBit, resolveCutting, savedCuttingFor } from './index';

describe('cutting recipes without browser storage', () => {
  const bit = { number: 1, diameter: 6, name: 'flat', feed: 3000 };
  it('resolves each layer and derives dependent feeds from the resolved values', () => {
    const resolved = resolveCutting(bit, 'oak', { feed: 2000 }, { plungeFeed: 300, finalFeedFactor: 0.3 });
    expect(resolved.values).toMatchObject({ feed: 2000, plungeFeed: 300, rampFeed: 300, finishFeed: 600, leadFeed: 2000 });
    expect(resolved.source).toMatchObject({ feed: 'saved', plungeFeed: 'job', stepdown: 'default' });
    expect(defaultCutting(6, 'oak').stepdown).toBe(3);
  });
  it('adds default cut-through to softwood default stepdown when at most 15% of diameter', () => {
    expect(defaultCutting(1.5, 'softwood').stepdown).toBe(1.5);
    expect(defaultCutting(1.99, 'softwood').stepdown).toBe(1.99);
    expect(defaultCutting(2, 'softwood').stepdown).toBe(2.3);
    expect(defaultCutting(3, 'softwood').stepdown).toBe(3.3);
    expect(defaultCutting(3.175, 'softwood').stepdown).toBe(3.48);
    expect(defaultCutting(6, 'softwood').stepdown).toBe(6.3);
    expect(defaultCutting(3, 'mdf').stepdown).toBe(3);
    expect(defaultCutting(3, 'plywood').stepdown).toBe(2.25);
  });
  it('keeps explicit zero values, and reads saved values by physical tool', () => {
    const physical = { ...bit, guid: 'tool' };
    expect(resolveCutting(bit, 'oak', undefined, { outlineFinish: 0 }).values.outlineFinish).toBe(0);
    expect(savedCuttingFor({ [cuttingKey(physical, 'oak')]: { feed: 1000 }, ['1|6|flat@oak']: { feed: 2000 } }, physical, 'oak')).toEqual({
      feed: 1000,
    });
  });

  it('includes a built-in 3 mm flat bit alongside the default 1/8″ bit with unique keys and tool numbers', () => {
    expect(kBuiltInBits[0]).toEqual(kDefaultBit);
    const threeMm = kBuiltInBits.find(b => b.diameter === 3 && b.shape !== 'ball');
    expect(threeMm).toMatchObject({ number: 5, diameter: 3, name: '3 mm flat', flutes: 2, fluteLength: 12 });
    expect(new Set(kBuiltInBits.map(b => b.number)).size).toBe(kBuiltInBits.length);
    expect(new Set(kBuiltInBits.map(bitKey)).size).toBe(kBuiltInBits.length);
    expect(resolveCutting(threeMm!, 'oak', undefined, undefined).values).toMatchObject({ stepdown: 1.5, stepover: 1.2, feed: 1800 });
  });
});
