import { createCadDocument } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import { assistantExamples } from '@wbcnc/cad-assistant-core';
import { checkScriptInBrowser } from './scriptCheck';

describe('assistant worked examples', () => {
  it('includes a valid glue-free multi-part slotted-box example and cupboard construction guidance', async () => {
    expect(assistantExamples.cupboard).toContain("drawOn('front'");
    expect(assistantExamples.cupboard).toContain('inward: true');
    expect(assistantExamples['pitched-dollhouse']).toContain('.rotate(');
    expect(assistantExamples['angled-stand']).toContain('.rotate(');

    const result = await checkScriptInBrowser(createCadDocument(), assistantExamples['slotted-box']!, { bit: 1.5 });
    expect(result.scriptError).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.report.errors).toEqual([]);
    expect(result.report.warnings.filter(w => w.code === 'corner-unreachable')).toEqual([]);
    expect(result.report.assembly?.collisions).toEqual([]);
    expect(result.report.parts).toHaveLength(5);
    expect(result.report.parts.every(part => part.thickness === 3)).toBe(true);
    const bodies = result.report.assembly?.parts ?? [];
    const size = [0, 1, 2].map(
      axis =>
        Math.round((Math.max(...bodies.map(b => b.at[axis]! + b.size[axis]!)) - Math.min(...bodies.map(b => b.at[axis]!))) * 100) / 100
    );
    expect(size).toEqual([100, 60, 40]);
  }, 60_000);
});
