import { design } from '@wbcnc/cad-script';

/** A 100 x 80 x 100 mm open-back pitched-roof dollhouse with eaves overhangs, ridge beam joinery, and flush roof seating. */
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
  d.variable('sideEave', '7mm');
  d.variable('eaveInset', '10mm');
  d.variable('wallDepth', 'depth - 2 * eaveInset');
  d.variable('gableRise', 'wallDepth * 0.375');
  d.variable('ridgeZ', 'height - board * 0.8');
  d.variable('eaveZ', 'ridgeZ - gableRise');
  d.variable('eaveRun', 'eaveInset - board * 0.6');
  d.variable('eaveOverhang', 'eaveRun / 0.8');
  d.variable('roofLen', 'eaveOverhang + (wallDepth / 2) / 0.8');
  d.variable('ridgeH', '16mm');
  d.variable('ridgeTopZ', 'ridgeZ - board * 0.375');

  const base = d.newPart('Base', { thickness: 'board' });
  base.profile.rect({ at: [0, 0], w: 'width', h: 'depth' });
  base.drawOn('top', { offset: 0 });

  const addGableWall = (name: string, offset: string) => {
    const wall = d.newPart(name, { thickness: 'board' });
    wall.profile
      .path(['eaveInset', 'board'])
      .lineTo(['depth - eaveInset', 'board'])
      .lineTo(['depth - eaveInset', 'eaveZ'])
      .lineTo(['depth / 2', 'ridgeZ'])
      .lineTo(['eaveInset', 'eaveZ'])
      .close({ straight: true });
    wall.drawOn('right', { offset });
    return wall;
  };

  const leftGable = addGableWall('Left gable', 'sideEave');
  const rightGable = addGableWall('Right gable', 'width - sideEave - board');

  const frontWall = d.newPart('Front wall', { thickness: 'board' });
  // Overlap the gables at the flush front corners so a finger joint interlocks them without open edge notches.
  frontWall.profile.rect({ at: ['sideEave', 'board'], w: 'width - 2 * sideEave', h: 'eaveZ - board' });
  const doorway = frontWall.profile.rect({ at: ['sideEave + board + 8', 'board * 2'], w: '20mm', h: '20mm' });
  frontWall.profile.fillet(doorway.corners, 'board * 0.5');
  const window = frontWall.profile.rect({ at: ['width - sideEave - board - 28', 'board + 8'], w: '20mm', h: '16mm' });
  frontWall.profile.fillet(window.corners, 'board * 0.5');
  const atticWindow = frontWall.profile.rect({ at: ['width / 2 - 11', 'loftZ + 8'], w: '22mm', h: '14mm' });
  frontWall.profile.fillet(atticWindow.corners, 'board * 0.5');
  frontWall.drawOn('front', { offset: '-eaveInset', inward: true });

  const loft = d.newPart('Loft floor', { thickness: 'board' });
  loft.profile.rect({
    at: ['sideEave + board', 'eaveInset + board'],
    w: 'width - 2 * sideEave - 2 * board',
    h: 'wallDepth - board',
  });
  loft.drawOn(base.face('top'), { offset: 'loftZ - board' });

  const ridgeBeam = d.newPart('Ridge beam', { thickness: 'board' });
  ridgeBeam.profile.rect({
    at: ['sideEave + board', 'ridgeTopZ - ridgeH'],
    w: 'width - 2 * sideEave - 2 * board',
    h: 'ridgeH',
  });
  ridgeBeam.drawOn('front', { offset: '-(depth / 2 - board / 2)', inward: true });

  const joint = { style: 'tabs' as const, count: 2, shoulder: 10, fit: 'fit', cornerRelief: { dogbone: 'cutter' } };
  const cornerFingers = { style: 'fingers' as const, count: 5, fit: 'fit', cornerRelief: { dogbone: 'cutter' } };
  d.joint([leftGable, rightGable], base, joint);
  d.joint(frontWall, base, { ...joint, shoulder: 18 });
  d.joint(frontWall, [leftGable, rightGable], cornerFingers);
  d.joint(loft, [leftGable, rightGable], joint);
  d.joint(loft, frontWall, { ...joint, shoulder: 12 });
  d.joint(ridgeBeam, [leftGable, rightGable], { ...joint, count: 1, shoulder: 3 });

  const frontRoof = d.newPart('Front roof', { thickness: 'board' });
  frontRoof.profile.rect({ at: [0, 'eaveInset - eaveOverhang'], w: 'width', h: 'roofLen' });
  frontRoof.drawOn(frontWall.face('+z'), { offset: 0 });
  frontRoof.rotate({ about: [0, 'eaveInset', 'eaveZ'], axis: 'x', degrees: 'pitchDeg' });

  const backRoof = d.newPart('Back roof', { thickness: 'board' });
  backRoof.profile.rect({ at: [0, 'depth / 2'], w: 'width', h: 'roofLen' });
  backRoof.drawOn(ridgeBeam.face('+z'), { offset: 'board * 0.375' });
  backRoof.rotate({ about: [0, 'depth / 2', 'ridgeZ'], axis: 'x', degrees: '-pitchDeg' });
});
