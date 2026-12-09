import { design } from '@wbcnc/cad-script';

/** A 100 x 80 x 100 mm open-back pitched-roof dollhouse with joined walls, loft floor, and tilted roof panels. */
export default design(d => {
  d.variable('width', '100mm');
  d.variable('depth', '80mm');
  d.variable('height', '100mm');
  d.variable('board', '6mm');
  d.variable('cutter', '3.175mm');
  d.variable('fit', '0.1mm');
  d.variable('loftZ', '40mm');

  // 3-4-5 gable slope (36.87 deg: sin = 0.6, cos = 0.8, tan = 0.75) so eaves and ridge stay inside 100 x 80 x 100 mm.
  d.variable('pitchDeg', '36.86989764584402deg');
  d.variable('eaveInset', 'board * 0.6');
  d.variable('wallDepth', 'depth - 2 * eaveInset');
  d.variable('gableRise', 'wallDepth * 0.375');
  d.variable('ridgeZ', 'height - board * 0.8');
  d.variable('eaveZ', 'ridgeZ - gableRise');
  d.variable('roofLen', 'wallDepth / 1.6');

  const base = d.newPart('Base', { thickness: 'board' });
  base.profile.rect({ at: [0, 0], w: 'width', h: 'depth' });
  base.drawOn('top', { offset: 0 });

  const addGableWall = (name: string, offset: string) => {
    const wall = d.newPart(name, { thickness: 'board' });
    wall.profile
      .path(['eaveInset', 'board'])
      .lineTo(['depth - eaveInset', 'board'])
      .lineTo(['depth - eaveInset', 'eaveZ - 0.05'])
      .lineTo(['depth / 2', 'ridgeZ - 0.05'])
      .lineTo(['eaveInset', 'eaveZ - 0.05'])
      .lineTo(['eaveInset', 'board'])
      .close();
    wall.drawOn('right', { offset });
    return wall;
  };

  const leftGable = addGableWall('Left gable', '0mm');
  const rightGable = addGableWall('Right gable', 'width - board');

  const frontWall = d.newPart('Front wall', { thickness: 'board' });
  frontWall.profile.rect({ at: ['board', 'board'], w: 'width - 2 * board', h: 'eaveZ - board - 0.05' });
  const doorway = frontWall.profile.rect({ at: [18, 'board + 4'], w: 22, h: 26 });
  frontWall.profile.fillet(doorway.corners, 3);
  const window = frontWall.profile.rect({ at: [54, 18], w: 24, h: 16 });
  frontWall.profile.fillet(window.corners, 3);
  const atticWindow = frontWall.profile.rect({ at: [40, 51], w: 20, h: 11 });
  frontWall.profile.fillet(atticWindow.corners, 3);
  frontWall.drawOn('front', { offset: '-eaveInset', inward: true });

  const loft = d.newPart('Loft floor', { thickness: 'board' });
  loft.profile.rect({ at: ['board', 'eaveInset + board'], w: 'width - 2 * board', h: 'wallDepth - board' });
  loft.drawOn(base.face('top'), { offset: 'loftZ - board' });

  const joint = { style: 'tabs' as const, count: 2, shoulder: 10, fit: 'fit', cornerRelief: { dogbone: 'cutter' } };
  d.joint([leftGable, rightGable], base, joint);
  d.joint(frontWall, base, { ...joint, shoulder: 12 });
  d.joint(frontWall, [leftGable, rightGable], joint);
  d.joint(loft, [leftGable, rightGable], joint);
  d.joint(loft, frontWall, { ...joint, shoulder: 12 });

  const frontRoof = d.newPart('Front roof', { thickness: 'board' });
  frontRoof.profile.rect({ at: [0, 'eaveInset'], w: 'width', h: 'roofLen' });
  frontRoof.drawOn(frontWall.face('+z'), { offset: '0.05mm' });
  frontRoof.rotate({ about: [0, 'eaveInset', 'eaveZ'], axis: 'x', degrees: 'pitchDeg' });

  const backRoof = d.newPart('Back roof', { thickness: 'board' });
  backRoof.profile.rect({ at: [0, 'depth / 2'], w: 'width', h: 'roofLen' });
  backRoof.drawOn(frontWall.face('+z'), { offset: 'gableRise + 0.05' });
  backRoof.rotate({ about: [0, 'depth / 2', 'ridgeZ'], axis: 'x', degrees: '-pitchDeg' });
});
