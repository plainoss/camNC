import { expect, it } from 'vitest';
import { cleanWarning, groupWarnings } from './reviewWarnings';

const square = (tool: string, target: string, at: string) =>
  `4 of the corners ${tool} cuts in ${target} stay square: a bone there would cut into another edge or opening. At ${at}.`;
const reach = (tool: string, target: string) =>
  `The ⌀3.175 bit doesn't reach 4 of the 4 corners of the opening ${tool} cuts in ${target}, missing by up to 0.52 mm, so a square-cornered part won't seat. Give that cut parts step cornerRelief: { dogbone: <bit diameter> } and a fit clearance, or plan with a smaller bit.`;

it('says a dollhouse bed’s fourteen corner warnings as two lines naming the parts', () => {
  const targets = ['Headboard', 'Footboard', 'Platform'];
  const issues = targets.flatMap(target =>
    ['Left rail', 'Right rail'].flatMap(tool => [
      { code: 'corner-relief-skipped', message: square(tool, target, '[5.9, 9.9], [9.1, 9.9], [9.1, 18.1], [5.9, 18.1]'), part: target },
      { code: 'corner-unreachable', message: reach(tool, target), part: target },
    ])
  );
  const groups = groupWarnings(issues);
  expect(groups.map(group => [group.title, group.parts])).toEqual([
    ['Some joint corners stay square', targets],
    ["The bit can't reach some joint corners", targets],
  ]);
  expect(groups[0]!.details[0]).toBe(
    '4 of the corners Left rail cuts in Headboard stay square: a bone there would cut into another edge or opening.'
  );
  expect(groups[1]!.details[0]).not.toContain('cornerRelief');
  expect(groups[1]!.details[0]).toContain("so a square-cornered part won't seat.");
});

it('keeps an unknown warning as its own line, titled by its first sentence', () => {
  expect(groupWarnings([{ code: 'new-kind', message: 'Something odd happened. Details follow.' }])).toEqual([
    { key: 'new-kind', title: 'Something odd happened', parts: [], details: ['Something odd happened. Details follow.'] },
  ]);
  expect(cleanWarning('Use close({ straight: true }).')).toBe('Use close({ straight: true }).');
});
