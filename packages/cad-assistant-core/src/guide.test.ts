import { cadScriptReference, editCadProject, project } from '@wbcnc/cad-script';
import { expect, it } from 'vitest';
import { kInformationalWarningCodes } from './checkHints';
import { assistantExamples } from './examples';
import { assistantGuide, guideSections, readAssistantGuide } from './guide';

it('keeps the default model guide small and retrieves API-specific detail from the canonical reference', () => {
  expect(assistantGuide.length).toBeLessThan(5500);
  expect(assistantGuide.length).toBeLessThan(cadScriptReference.length / 3);
  expect(readAssistantGuide()).toBe(assistantGuide);
  for (const section of Object.values(guideSections)) expect(cadScriptReference).toContain(section);
  expect(readAssistantGuide('geometry')).toContain("count: '(height - 2*margin)/pitch + 1'");
  expect(readAssistantGuide('editing')).toContain("d.detachCopy('Shelf 2', 'Cable shelf')");
  expect(readAssistantGuide('editing')).toContain('mirrored detach');
  expect(readAssistantGuide('assembly')).toContain("d.joint(b, a, { style: 'half' })");
  expect(readAssistantGuide('joints')).toContain("style: 'fingers', count: 'fingers'");
  expect(readAssistantGuide('assembly')).toContain("cornerRelief: { dogbone: 'cutter' }");
  expect(readAssistantGuide('assembly')).toContain('Y = -offset');
  expect(readAssistantGuide('assembly')).toContain('inward: true');
  expect(readAssistantGuide('assembly')).toContain('slotted-box');
  expect(assistantGuide).toContain("cornerRelief: { dogbone: 'cutter' }");
  expect(readAssistantGuide('folders')).toContain('globally unique');
  // The Joint feature is in the quick reference, and its section says how to turn a Subtract into a joint.
  expect(assistantGuide).toContain('d.joint(tenons, mortises');
  expect(assistantGuide).toContain('stepStool');
  expect(assistantGuide).toContain("'top'");
  expect(assistantGuide).toContain("'front'");
  expect(assistantGuide).toContain("'right'");
  expect(assistantGuide).toContain('inward:true');
  expect(assistantGuide).toContain('p.rotate({');
  expect(assistantGuide).toContain('p.move({');
  expect(assistantGuide).toContain('pitched-dollhouse');
  expect(assistantGuide).toContain('angled-stand');
  expect(assistantGuide).toContain('close({ straight: true })');
  expect(assistantGuide).toContain("face('underside')");
  expect(assistantGuide).toContain('edge - 2*shoulder >= 3*cutter');
  expect(assistantGuide).toContain('cubicTo');
  expect(assistantGuide).toContain('2*r < adjacentEdgeLen');
  expect(assistantGuide).toContain("face('+y') has u=-X");
  expect(assistantGuide).toContain("d.part('Seat').profile.clear()");
  expect(assistantGuide).toContain('frameStool');
  expect(assistantGuide).toContain('panelChair');
  expect(readAssistantGuide('joints')).toContain("d.step('Boolean 1').set({ style: 'tabs'");
  expect(readAssistantGuide('joints')).toContain('rail.profile.clear()');
  expect(readAssistantGuide('assembly')).not.toContain('## Joint steps');
  expect(assistantGuide).toContain('d.sketch(');
  expect(assistantGuide).toContain('replaceWithLine');
  expect(assistantGuide).toContain('p.extrude(');
  expect(assistantGuide).toContain('d.extrude(');
  expect(readAssistantGuide('editing')).toContain('sketch.replaceWithLine');
  expect(readAssistantGuide('editing')).toContain('part.extrude');
  expect(readAssistantGuide('editing')).toContain('d.extrude');
  expect(readAssistantGuide('studios')).toContain("p.studio('Tree'");
  expect(readAssistantGuide('studios')).toContain("p.existingStudio('Gift Tag'");
  expect(assistantGuide).toContain("project('Name', p =>");
  expect(assistantGuide).toContain('multi-studio');
  expect(readAssistantGuide('unknown')).toContain('Available: geometry, editing, variables, folders, assembly, joints, studios, reports');
});

it('provides a runnable zero-error multi-studio example', async () => {
  const body = assistantExamples['multi-studio']!.replace(/^\s*import\s+[^;]+;\s*/m, '').replace(/export\s+default\s+/, 'return ');
  const descriptor = new Function('project', body)(project);
  const result = await editCadProject(null, descriptor, { toolpaths: true, bit: 3.175 });

  expect(result.ok).toBe(true);
  expect(result.scriptError).toBeUndefined();
  expect(result.studios.map(studio => studio.name)).toEqual(['Tree', 'Gift Tag']);
  for (const studio of result.studios) {
    expect(studio.result.ok).toBe(true);
    expect(studio.result.report.errors).toEqual([]);
    const blocking = studio.result.report.warnings.filter(warning => !kInformationalWarningCodes.has(warning.code));
    expect(blocking).toEqual([]);
  }
});
