import { design } from '@wbcnc/cad-script';

/** A 20-degree ergonomic tilted wooden stand with 2D-machinable angled dado pockets in side cheeks, tabbed rear brace, and inset slotted front retention lip. */
export default design(d => {
  d.variable('width', '240mm');
  d.variable('depth', '200mm');
  d.variable('board', '12mm');
  d.variable('cutter', '3.175mm');
  d.variable('fit', '0.1mm');

  // 20-degree ergonomic tilt (precomputed constants: cos = 0.93969262, sin = 0.34202014).
  d.variable('tiltDeg', '20deg');
  d.variable('frontY', '20mm');
  d.variable('frontH', '28mm');
  d.variable('deckLen', '185mm');
  d.variable('rearY', 'frontY + deckLen * 0.9396926207859084');
  d.variable('rearZ', 'frontH + deckLen * 0.3420201433256687');
  d.variable('topLift', 'board / 0.9396926207859084');
  d.variable('braceH', '42mm');
  d.variable('lipH', '14mm');
  d.variable('lipInset', '14mm'); // >= board so front lip tabs stay 100% enclosed inside the deck

  // Angled dado corners in the side panel's (Y, Z) sketch plane, padded along the deck length so filleted corners clear the deck ends.
  d.variable('dadoPad', 'cutter');
  d.variable('d0y', 'frontY - dadoPad * 0.9396926207859084');
  d.variable('d0z', 'frontH - dadoPad * 0.3420201433256687');
  d.variable('d1y', 'rearY + dadoPad * 0.9396926207859084');
  d.variable('d1z', 'rearZ + dadoPad * 0.3420201433256687');
  d.variable('ny', '-0.3420201433256687 * (board + 2 * fit)');
  d.variable('nz', '0.9396926207859084 * (board + 2 * fit)');

  const leftSide = d.newPart('Left side', { thickness: 'board' });
  leftSide.profile
    .path([0, 0])
    .lineTo(['depth', 0])
    .lineTo(['depth', 'rearZ + topLift + 4mm'])
    .lineTo(['rearY', 'rearZ + topLift + 4mm'])
    .lineTo(['frontY - 6mm', 'frontH + topLift + 4mm'])
    .lineTo([0, 'frontH'])
    .close({ straight: true });
  leftSide.drawOn('right', { offset: '0mm' });
  // Real 2D CNC-machinable 20-degree blind housing dado cut from the inner ('top') face with cutter-reachable rounded corners.
  const dado = leftSide.sketchOn('top');
  const dadoLoop = dado
    .path(['d0y', 'd0z'])
    .lineTo(['d1y', 'd1z'])
    .lineTo(['d1y + ny', 'd1z + nz'])
    .lineTo(['d0y + ny', 'd0z + nz'])
    .close({ straight: true });
  dado.fillet(dadoLoop.corners, 'cutter * 0.6');
  leftSide.cut(dado.regionAt(d.value('(d0y + d1y + ny) / 2'), d.value('(d0z + d1z + nz) / 2')), { depth: 'board / 2' });
  // Mirrored copy puts Right side's top face inward so both sides share one-sided CNC machining.
  leftSide.copy({ at: ['width', 0, 0], x: '-y', y: '+z', mirrored: true, name: 'Right side' });

  const deck = d.newPart('Deck', { thickness: 'board' });
  deck.profile.rect({ at: ['board / 2', 'frontY'], w: 'width - board', h: 'deckLen' });
  deck.drawOn('top', { offset: 'frontH' });
  deck.rotate({ about: [0, 'frontY', 'frontH'], axis: 'x', degrees: 'tiltDeg' });

  const rearBrace = d.newPart('Rear brace', { thickness: 'board' });
  rearBrace.profile.rect({ at: ['board', 'board'], w: 'width - 2 * board', h: 'braceH' });
  rearBrace.drawOn('front', { offset: '-(depth - board * 2)', inward: true });

  const frontLip = d.newPart('Front lip', { thickness: 'board' });
  frontLip.profile.rect({ at: ['board + 2', 'frontH + board'], w: 'width - 2 * board - 4', h: 'lipH' });
  frontLip.drawOn('front', { offset: '-(frontY + lipInset)', inward: true });
  frontLip.rotate({ about: [0, 'frontY', 'frontH'], axis: 'x', degrees: 'tiltDeg' });

  d.joint(rearBrace, leftSide, {
    style: 'tabs',
    count: 1,
    shoulder: 8,
    fit: 'fit',
    cornerRelief: { dogbone: 'cutter' },
  });
  d.joint(frontLip, deck, {
    style: 'tabs',
    count: 2,
    shoulder: 24,
    fit: 'fit',
    cornerRelief: { dogbone: 'cutter' },
  });
});
