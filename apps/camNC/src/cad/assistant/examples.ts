import cupboardExample from '../../../../../packages/cad-script/examples/cupboard.cad.ts?raw';
import plateExample from '../../../../../packages/cad-script/examples/plate.cad.ts?raw';
import trayExample from '../../../../../packages/cad-script/examples/tray.cad.ts?raw';
import shelfExample from '../../../../../packages/cad-script/examples/shelf-side.cad.ts?raw';
import pebbleExample from '../../../../../packages/cad-script/examples/pebble-tray.cad.ts?raw';

const cupboardConstructionNote = `// Plain-JS multi-part pattern inside cupboard() (draw profile BEFORE drawOn; front plane has Y = -offset, inward: true extrudes +Y):
/*
export default design(d => {
  d.folder('Cupboard', f => {
    f.variable('width', '600mm');
    f.variable('height', '720mm');
    f.variable('depth', '300mm');
    f.variable('board', '18mm');
    f.variable('back', '6mm');
    f.variable('housing', '8mm');
    const side = f.newPart('Side', { thickness: 'board' });
    side.profile.rect({ at: [0, 0], w: 'depth', h: 'height' });
    side.drawOn('right', { offset: 0 });
    side.copy({ at: ['width', 0, 0], x: '-y', y: '+z', mirrored: true, name: 'Right side' });
    const bottom = f.newPart('Bottom', { thickness: 'board' });
    bottom.profile.rect({ at: ['board - housing', 0], w: 'width - 2*board + 2*housing', h: 'depth - back' });
    bottom.drawOn('top', { offset: 0 });
    const top = f.newPart('Top', { thickness: 'board' });
    top.profile.rect({ at: ['board - housing', 0], w: 'width - 2*board + 2*housing', h: 'depth - back' });
    top.drawOn('top', { offset: 'height - board' });
    const backPanel = f.newPart('Back', { thickness: 'back' });
    backPanel.profile.rect({ at: ['board - housing', 0], w: 'width - 2*board + 2*housing', h: 'height' });
    backPanel.drawOn('front', { offset: '-(depth - back)', inward: true });
    f.cutParts(side, { with: [top, bottom, backPanel] });
  });
});
*/`;

const slottedBoxExample = `import { design } from '@wbcnc/cad-script';

// Glue-free thin-board assembly: plain overlapping boards on top/front/right planes joined with finger joints and dogbone relief.
export default design(d => {
  d.folder('Slotted box', f => {
    f.variable('width', '100mm');
    f.variable('depth', '60mm');
    f.variable('height', '40mm');
    f.variable('board', '3mm');
    f.variable('cutter', '1.5mm');
    f.variable('fit', '0.1mm');

    const front = f.newPart('Front', { thickness: 'board' });
    front.profile.rect({ at: [0, 0], w: 'width', h: 'height' });
    front.drawOn('front', { offset: 0, inward: true });

    const back = f.newPart('Back', { thickness: 'board' });
    back.profile.rect({ at: [0, 0], w: 'width', h: 'height' });
    back.drawOn('front', { offset: '-(depth - board)', inward: true });

    const left = f.newPart('Left', { thickness: 'board' });
    left.profile.rect({ at: [0, 0], w: 'depth', h: 'height' });
    left.drawOn('right', { offset: 0 });

    const right = f.newPart('Right', { thickness: 'board' });
    right.profile.rect({ at: [0, 0], w: 'depth', h: 'height' });
    right.drawOn('right', { offset: 'width - board' });

    const base = f.newPart('Base', { thickness: 'board' });
    base.profile.rect({ at: [0, 0], w: 'width', h: 'depth' });
    base.drawOn('top', { offset: 0 });

    const joint = { split: { fingers: 3 }, clearance: 'fit', cornerRelief: { dogbone: 'cutter' } };
    f.cutParts(front, { with: [left, right], ...joint });
    f.cutParts(back, { with: [left, right], ...joint });
    f.cutParts(base, { with: [front, back, left, right], ...joint });
  });
});`;

/** Worked examples served to cad_script_example in both the browser dock and live runner. */
export const assistantExamples: Record<string, string> = {
  cupboard: `${cupboardExample.trim()}\n\n${cupboardConstructionNote}\n`,
  'slotted-box': slottedBoxExample,
  plate: plateExample,
  tray: trayExample,
  'shelf-side': shelfExample,
  'pebble-tray': pebbleExample,
};
