import { cadScriptReference } from '@wbcnc/cad-script';
import { expect, it } from 'vitest';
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
  expect(readAssistantGuide('joints')).toContain("d.step('Boolean 1').set({ style: 'tabs'");
  expect(readAssistantGuide('joints')).toContain('rail.profile.clear()');
  expect(readAssistantGuide('assembly')).not.toContain('## Joint steps');
  expect(readAssistantGuide('unknown')).toContain('Available: geometry, editing, variables, folders, assembly, joints, reports');
});
