import { design } from '@wbcnc/cad-script';

/** A 20-degree ergonomic tilted wooden stand with housed side supports, tabbed rear brace, and slotted front retention lip. */
export default design(d => {
  d.variable('width', '240mm');
  d.variable('depth', '200mm');
  d.variable('board', '12mm');
  d.variable('cutter', '3.175mm');
  d.variable('fit', '0.1mm');

  // 20-degree ergonomic tilt (precomputed constants: cos = 0.93969262, sin = 0.34202014, tan = 0.36397023).
  d.variable('tiltDeg', '20deg');
  d.variable('frontY', '20mm');
  d.variable('frontH', '28mm');
  d.variable('deckLen', '185mm');
  d.variable('rearY', 'frontY + deckLen * 0.9396926207859084');
  d.variable('rearZ', 'frontH + deckLen * 0.3420201433256687');
  d.variable('topLift', 'board / 0.9396926207859084');
  d.variable('braceH', '42mm');
  d.variable('lipH', '14mm');

  const addSide = (name: string, offset: string) => {
    const side = d.newPart(name, { thickness: 'board' });
    side.profile
      .path([0, 0])
      .lineTo(['depth', 0])
      .lineTo(['depth', 'rearZ + topLift'])
      .lineTo(['rearY', 'rearZ + topLift'])
      .lineTo(['frontY', 'frontH + topLift'])
      .lineTo([0, 'frontH'])
      .close({ straight: true });
    side.drawOn('right', { offset });
    return side;
  };

  const leftSide = addSide('Left side', '0mm');
  const rightSide = addSide('Right side', 'width - board');

  const deck = d.newPart('Deck', { thickness: 'board' });
  deck.profile.rect({ at: ['board / 2', 'frontY'], w: 'width - board', h: 'deckLen' });
  deck.drawOn('top', { offset: 'frontH' });
  deck.rotate({ about: [0, 'frontY', 'frontH'], axis: 'x', degrees: 'tiltDeg' });

  const rearBrace = d.newPart('Rear brace', { thickness: 'board' });
  rearBrace.profile.rect({ at: ['board', 'board'], w: 'width - 2 * board', h: 'braceH' });
  rearBrace.drawOn('front', { offset: '-(depth - board * 2)', inward: true });

  const frontLip = d.newPart('Front lip', { thickness: 'board' });
  frontLip.profile.rect({ at: ['board + 2', 'frontH + board'], w: 'width - 2 * board - 4', h: 'lipH' });
  frontLip.drawOn('front', { offset: '-frontY', inward: true });
  frontLip.rotate({ about: [0, 'frontY', 'frontH'], axis: 'x', degrees: 'tiltDeg' });

  d.subtract([leftSide, rightSide], { with: deck, clearance: 0 });
  d.joint(rearBrace, [leftSide, rightSide], {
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
