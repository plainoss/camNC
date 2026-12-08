import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

// These are evidence, not repaired candidates. Keep the exact supplied bytes so
// later joint regressions cannot silently replace a difficult original input. The
// only change since they were supplied: their plain cuts are saved as Subtract steps.
describe('issue 585 original furniture inputs', () => {
  it.each([
    ['panel-chair', 'fb2bb5410e42b3762038d72ef08fd8080d71f3bcf81924fbc6846f46215830d1'],
    ['frame-stool', '1317f71377b7539b600724736ae1075b910230db60f7260a9a0dc1a276be160b'],
  ])('preserves the supplied %s bytes', async (name, hash) => {
    const file = new URL(`../fixtures/designs/furniture-original-${name}.json`, import.meta.url);
    expect(
      createHash('sha256')
        .update(await readFile(file))
        .digest('hex')
    ).toBe(hash);
  });
});
