import { createPlateDocument } from '@wbcnc/cad';
import { editCad } from '@wbcnc/cad-script';
import { expect, it } from 'vitest';
import { finalizeBrowserCandidate } from './finalizeCandidate';
import { assistantInstructions, cadAssistantTools, createAskUserTool, svgAssistantTool } from './tools';

it('exposes shared tool definitions with MCP annotations and assistant instructions', () => {
  expect(cadAssistantTools.map(tool => tool.name)).toEqual([
    'cad_script_guide',
    'cad_script_example',
    'check_design',
    'read_design_report',
    'read_design',
    'finalize_design',
  ]);
  for (const tool of [...cadAssistantTools, svgAssistantTool, createAskUserTool()]) {
    expect(tool.annotations).toBeDefined();
    expect(typeof tool.annotations.readOnlyHint).toBe('boolean');
  }
  expect(assistantInstructions).toContain('check_design');
  expect(assistantInstructions).toContain("'3.175mm'");
  expect(assistantInstructions).toContain('unjoined-part');
  expect(assistantInstructions).toContain('play/access side open');
  expect(assistantInstructions).toContain("'iso'");
  expect(assistantInstructions).toContain('0.05mm');
  expect(assistantInstructions).toContain('25mm');
  expect(assistantInstructions).toContain('156mm');
  const checkDesign = cadAssistantTools.find(tool => tool.name === 'check_design')!;
  const viewsSchema = checkDesign.parameters as {
    properties: { views: { anyOf: [{ type: string }, { maxItems: number; items: { enum: string[] } }] } };
  };
  expect(viewsSchema.properties.views.anyOf[1].maxItems).toBe(4);
  expect(viewsSchema.properties.views.anyOf[1].items.enum).toEqual(['iso', 'top', 'front', 'right']);
});

it('finalizes a passing geometry candidate with toolpaths and retains close-straight warnings', async () => {
  const checked = await editCad(
    createPlateDocument(),
    d => {
      const part = d.part('Plate');
      part.thickness(18);
    },
    { toolpaths: false }
  );
  checked.report.warnings.push({ code: 'close-straight', message: 'retained warning' });
  const finalized = await finalizeBrowserCandidate(checked, new AbortController().signal, { bit: 3.175 });
  expect(finalized.ok).toBe(true);
  expect(finalized.report.warnings).toContainEqual({ code: 'close-straight', message: 'retained warning' });

  const aborted = new AbortController();
  aborted.abort();
  const stopped = await finalizeBrowserCandidate(checked, aborted.signal);
  expect(stopped.ok).toBe(false);
  expect(stopped.scriptError).toMatch(/stopped/);
});
