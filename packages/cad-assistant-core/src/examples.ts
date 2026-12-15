import { cadScriptExamples } from '@wbcnc/cad-script';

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
    f.subtract(side, { with: [top, bottom, backPanel] });
  });
});
*/`;

const slottedBoxExample = `import { design } from '@wbcnc/cad-script';

// Glue-free thin-board assembly: plain overlapping boards on top/front/right planes joined with finger joints and dogbone relief (default 3.175mm bit compatible).
export default design(d => {
  d.folder('Slotted box', f => {
    f.variable('width', '100mm');
    f.variable('depth', '60mm');
    f.variable('height', '40mm');
    f.variable('board', '4mm');
    f.variable('cutter', '3.175mm');
    f.variable('fit', '0.1mm');
    f.variable('fingers', '3');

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

    const joint = { style: 'fingers', count: 'fingers', fit: 'fit', cornerRelief: { dogbone: 'cutter' } };
    f.joint([front, back], [left, right], joint);
    f.joint([front, back, left, right], base, joint);
  });
});`;

const interlockingFrameExample = `import { design } from '@wbcnc/cad-script';

// Glue-free raised interlocking frame: inset side rails and centered shelf with 100% enclosed 360-degree through-slots (solid cheeks >= 1.5*board, zero open edge notches, 3.175mm default bit).
export default design(d => {
  d.folder('Interlocking frame', f => {
    f.variable('length', '180mm');
    f.variable('width', '120mm');
    f.variable('board', '6mm');
    f.variable('cutter', '3.175mm');
    f.variable('fit', '0.1mm');
    f.variable('railInset', '12mm'); // >= 1.5*board so end panels keep sturdy outer cheeks
    f.variable('legClearance', '16mm');
    f.variable('railHeight', '24mm'); // >= 3*cutter + 2*shoulder so tabs are strong and machinable
    f.variable('endHeight', '54mm'); // extends >= board above rail top so every slot stays enclosed

    const frontEnd = f.newPart('Front end', { thickness: 'board' });
    frontEnd.profile.rect({ at: [0, 0], w: 'width', h: 'endHeight' });
    frontEnd.drawOn('front', { offset: 0, inward: true });

    const backEnd = f.newPart('Back end', { thickness: 'board' });
    backEnd.profile.rect({ at: [0, 0], w: 'width', h: 'endHeight' });
    backEnd.drawOn('front', { offset: '-(length - board)', inward: true });

    // Side rails INSET from outer edges of frontEnd & backEnd -> 100% enclosed through-slots.
    const leftRail = f.newPart('Left rail', { thickness: 'board' });
    leftRail.profile.rect({ at: ['board', 'legClearance'], w: 'length - 2*board', h: 'railHeight' });
    leftRail.drawOn('right', { offset: 'railInset' });

    const rightRail = f.newPart('Right rail', { thickness: 'board' });
    rightRail.profile.rect({ at: ['board', 'legClearance'], w: 'length - 2*board', h: 'railHeight' });
    rightRail.drawOn('right', { offset: 'width - railInset - board' });

    // Shelf seated vertically inside railHeight and tabbed into all four walls with enclosed slots.
    const shelf = f.newPart('Shelf', { thickness: 'board' });
    shelf.profile.rect({
      at: ['railInset + board', 'board'],
      w: 'width - 2*railInset - 2*board',
      h: 'length - 2*board',
    });
    shelf.drawOn('top', { offset: 'legClearance + (railHeight - board) / 2' });

    const relief = { dogbone: 'cutter' };
    f.joint([leftRail, rightRail], [frontEnd, backEnd], { style: 'tabs', count: 1, shoulder: 4, fit: 'fit', cornerRelief: relief });
    f.joint(shelf, [frontEnd, backEnd], { style: 'tabs', count: 2, shoulder: 10, fit: 'fit', cornerRelief: relief });
    f.joint(shelf, [leftRail, rightRail], { style: 'tabs', count: 2, shoulder: 20, fit: 'fit', cornerRelief: relief });
  });
});`;

const crossSlottedExample = `import { design } from '@wbcnc/cad-script';

// Two perpendicular 90-degree interlocking silhouettes centered on X=0 and Y=0 with an automatic half-lap cross slot.
export default design(d => {
  d.folder('Cross-slotted tree', f => {
    f.variable('height', '110mm');
    f.variable('width', '80mm');
    f.variable('board', '4mm');
    f.variable('cutter', '3.175mm');
    f.variable('fit', '0.15mm');

    // Keep flat top/bottom lands >= board wide across x=0 so style: 'half' sees straight edges in the overlap zone.
    const drawTree = part => {
      const p = part.profile.path([-10, 0]);
      p.lineTo([10, 0]);
      p.lineTo([10, 14]);
      p.lineTo(['width / 2', 14]);
      p.lineTo(['width * 0.22', 'height * 0.45']);
      p.lineTo(['width * 0.38', 'height * 0.45']);
      p.lineTo(['width * 0.14', 'height * 0.72']);
      p.lineTo(['width * 0.26', 'height * 0.72']);
      p.lineTo(['board', 'height']);
      p.lineTo(['-board', 'height']);
      p.lineTo(['-width * 0.26', 'height * 0.72']);
      p.lineTo(['-width * 0.14', 'height * 0.72']);
      p.lineTo(['-width * 0.38', 'height * 0.45']);
      p.lineTo(['-width * 0.22', 'height * 0.45']);
      p.lineTo(['-width / 2', 14]);
      p.lineTo([-10, 14]);
      p.close({ straight: true });
    };

    const frontTree = f.newPart('Tree A', { thickness: 'board' });
    drawTree(frontTree);
    frontTree.drawOn('front', { offset: 'board / 2', inward: true });

    const sideTree = f.newPart('Tree B', { thickness: 'board' });
    drawTree(sideTree);
    sideTree.drawOn('right', { offset: '-board / 2' });

    f.joint(frontTree, sideTree, { style: 'half', fit: 'fit', cornerRelief: { dogbone: 'cutter' } });
  });
});`;

const multiStudioExample = `import { project } from '@wbcnc/cad-script';

// Multi-studio project: separate independent assemblies in their own Part Studio tabs, nested onto one shared sheet in Boards.
// Follow-up edits preserving untouched studios can use: p.existingStudio('Gift Tag', d => { ... }); p.studio('Bell', d => { ... });
export default project('Holiday Ornaments', p => {
  p.studio('Tree', d => {
    d.folder('Christmas Tree', f => {
      f.variable('board', '4mm');
      f.variable('cutter', '3.175mm');
      f.variable('fit', '0.12mm');

      const drawTree = part => {
        const g = part.profile.path([-10, 0]);
        g.lineTo([10, 0]);
        g.lineTo([10, 12]);
        g.lineTo([34, 12]);
        g.lineTo([34, 24]);
        g.lineTo([20, 24]);
        g.lineTo([28, 42]);
        g.lineTo([15, 42]);
        g.lineTo([22, 62]);
        g.lineTo(['board', 84]);
        g.lineTo(['-board', 84]);
        g.lineTo([-22, 62]);
        g.lineTo([-15, 42]);
        g.lineTo([-28, 42]);
        g.lineTo([-20, 24]);
        g.lineTo([-34, 24]);
        g.lineTo([-34, 12]);
        g.lineTo([-10, 12]);
        const closed = g.close({ straight: true });
        part.profile.fillet([2, 5, 7, 12, 14, 17].map(i => closed.corners[i]), 2);
      };

      const front = f.newPart('Tree A', { thickness: 'board' });
      drawTree(front);
      front.drawOn('front', { offset: 'board / 2', inward: true });

      const side = f.newPart('Tree B', { thickness: 'board' });
      drawTree(side);
      side.drawOn('right', { offset: '-board / 2' });

      f.joint(front, side, { style: 'half', fit: 'fit', cornerRelief: { dogbone: 'cutter' } });
    });
  });

  p.studio('Gift Tag', d => {
    d.folder('Gift Tag', f => {
      f.variable('width', '64mm');
      f.variable('height', '38mm');
      f.variable('board', '4mm');
      f.variable('pocket', '0.8mm');

      const tag = f.newPart('Gift Tag', { thickness: 'board' });
      const outline = tag.profile.rect({ at: [0, 0], w: 'width', h: 'height' });
      tag.profile.fillet(outline.corners, 6);
      tag.profile.circle({ at: [8, 'height / 2'], d: 5 });
      tag.drawOn('top', { offset: 0 });

      const top = tag.sketchOn('top');
      top.rect({ at: [16, 9], w: 'width - 24', h: 'height - 18' });
      tag.cut(top.regionAt(36, 19), { depth: 'pocket' });
    });
  });
});`;

/** Worked examples served to cad_script_example in both the browser dock and live runner. */
export const assistantExamples: Record<string, string> = {
  cupboard: `${cadScriptExamples.cupboard!.trim()}\n\n${cupboardConstructionNote}\n`,
  'slotted-box': slottedBoxExample,
  'interlocking-frame': interlockingFrameExample,
  'cross-slotted': crossSlottedExample,
  plate: cadScriptExamples.plate!,
  tray: cadScriptExamples.tray!,
  'shelf-side': cadScriptExamples['shelf-side']!,
  'pebble-tray': cadScriptExamples['pebble-tray']!,
  'pitched-dollhouse': cadScriptExamples['pitched-dollhouse']!,
  'angled-stand': cadScriptExamples['angled-stand']!,
  'multi-studio': multiStudioExample,
};
