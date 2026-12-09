import type { CadScript, PartEdit } from './editTypes';
import type { ScriptConstruction } from './constructionApi';
import { fail } from './editExisting';
import { placedFrom } from './furnitureOrigin';

export interface StepStoolOptions {
  name?: string;
  /** Outside width of the step stool (tread X). */
  width?: string;
  /** Outside depth of the step stool (tread Y). */
  depth?: string;
  /** Top of the step tread above the floor. */
  height?: string;
  /** Tread overhang past the side panels on every side. */
  overhang?: string;
  /** Plywood stock thickness for all panels, aprons, cleats, and tread. */
  board?: string;
  /** Height of the front and back aprons supporting the tread. */
  apronHeight?: string;
  /** Height of the lower center stretcher rail. */
  stretcherHeight?: string;
  /** Bottom of the lower stretcher above the floor. */
  stretcherZ?: string;
  /** Mills the mortises, corner relief, and 3.5 mm seat-screw pilots; up to 3.4 mm. */
  cutter?: string;
  /** Per-side tenon/mortise glue clearance, 0–0.2 mm. */
  fit?: string;
  measuredStock?: boolean;
  /** Assembly origin in mm, so the step stool can sit beside existing work. */
  at?: readonly [number, number, number];
}

/**
 * Bounded, permanent glued sheet-stock step stool: two vertical side panels, shouldered-tenon aprons and lower
 * stretcher, and a top tread screwed from below through tenoned cleats. Ordinary source geometry remains editable.
 */
export function stepStool(options: StepStoolOptions = {}): CadScript {
  const keys = [
    'name',
    'width',
    'depth',
    'height',
    'overhang',
    'board',
    'apronHeight',
    'stretcherHeight',
    'stretcherZ',
    'cutter',
    'fit',
    'measuredStock',
    'at',
  ];
  if (!options || typeof options !== 'object' || Array.isArray(options))
    return () => fail(`stepStool needs an options object. Available options: ${keys.join(', ')}.`);
  for (const key of Object.keys(options))
    if (!keys.includes(key)) return () => fail(`stepStool has no option ${key}. Available options: ${keys.join(', ')}.`);

  return root => {
    const at = placedFrom(options.at);
    const variables: Record<string, string> = {};
    const members: ScriptConstruction['members'] = [];
    const connections: ScriptConstruction['connections'] = [];
    const hardware: ScriptConstruction['hardware'] = [];
    const crossRoles: string[] = [];
    const cleatRoles: string[] = [];

    const folder = root.folder(options.name ?? 'Step stool', d => {
      for (const [name, expression] of Object.entries({
        board: options.board ?? '18mm',
        width: options.width ?? '350mm',
        depth: options.depth ?? '240mm',
        height: options.height ?? '220mm',
        overhang: options.overhang ?? '10mm',
        apronHeight: options.apronHeight ?? '48mm',
        stretcherHeight: options.stretcherHeight ?? '40mm',
        stretcherZ: options.stretcherZ ?? '20mm',
        cutter: options.cutter ?? '3.175mm',
        fit: options.fit ?? '0.1mm',
        apronInset: '10mm',
        // Keep at least 6 mm outer wall behind blind mortises in 15–24 mm board while engaging >= half the board.
        engagement: 'board - 7mm',
        shoulder: '10mm',
        frameTop: 'height - board',
        cleatWidth: '38mm',
        cleatDrop: '8mm',
        pilotDepth: 'min(12mm; board - 3.5mm)',
        // Engagement in the seat is pilotDepth - 1 mm (at least 10 mm), stopping 1 mm short of the blind pilot floor.
        screwLength: 'board + cleatDrop + pilotDepth',
      }))
        variables[name] = d.variable(name, expression);

      const v = (expression: string) => d.value(expression);
      if (
        !(
          v('board') >= 15 &&
          v('board') <= 24 &&
          v('width') >= 240 &&
          v('width') <= 500 &&
          v('depth') >= 180 &&
          v('depth') <= 360 &&
          v('height') >= 160 &&
          v('height') <= 350 &&
          v('overhang') >= 0 &&
          v('overhang') <= 30 &&
          v('engagement') >= v('board/2') &&
          v('board - engagement') >= 6 &&
          v('apronHeight - 2*shoulder') >= 24 &&
          v('stretcherHeight - 2*shoulder') >= 20 &&
          v('cleatWidth - 2*shoulder') >= 18 &&
          v('width - 2*overhang - 2*board') >= 120 &&
          v('depth - 2*overhang - 2*apronInset - 2*board - 2*cleatWidth') >= 12 &&
          v('width/3 - (overhang + board)') >= 16 &&
          v('stretcherZ') >= 10 &&
          v('stretcherZ + stretcherHeight + 15mm') <= v('frameTop - max(apronHeight; cleatDrop + board)') &&
          v('frameTop - cleatDrop - board') >= 50 &&
          v('cutter') > 0 &&
          // The cutter also mills the 3.5 mm seat-screw pilots.
          v('cutter') <= 3.4 &&
          v('fit') >= 0 &&
          v('fit') <= 0.2
        )
      )
        return fail(
          'This step-stool pattern needs 15–24 mm board, 240–500 mm width, 180–360 mm depth, 160–350 mm height, 0–30 mm overhang, clearance for aprons, cleats and lower stretcher, cutter up to 3.4 mm, and fit 0–0.2 mm. Change the layout or stock before completing it.'
        );
      if (v('min(width; depth)') < v('height/2'))
        return fail('The footprint is narrower than half the step height. Widen the stance or lower the step before offering this stool.');

      // Both side panels orient their inside faces toward `top` (+z in local part frame), so all mortises mill from one side.
      const leftSide = d.newPart('Left side', { thickness: 'board', relief: 'cutter' });
      leftSide.profile.rect({ at: [0, 0], w: 'depth - 2*overhang', h: 'frameTop' });
      leftSide.place(at({ at: ['overhang', 'overhang', 0], x: '+y', y: '+z' }));
      members.push({ role: 'left-side', member: leftSide });

      const rightSide = d.newPart('Right side', { thickness: 'board', relief: 'cutter' });
      rightSide.profile.rect({ at: [0, 0], w: 'depth - 2*overhang', h: 'frameTop' });
      rightSide.place(at({ at: ['width - overhang', 'depth - overhang', 0], x: '-y', y: '+z' }));
      members.push({ role: 'right-side', member: rightSide });

      const sides = [leftSide, rightSide];
      const crosspieces: PartEdit[] = [];

      const rail = (name: string, low: string, yCenter: string, high: string) => {
        const p = d.newPart(name, { thickness: 'board' });
        p.profile
          .path(['overhang + board', low])
          .lineTo(['width - overhang - board', low])
          .lineTo(['width - overhang - board', `${low} + shoulder`])
          .lineTo(['width - overhang - board + engagement', `${low} + shoulder`])
          .lineTo(['width - overhang - board + engagement', `${high} - shoulder`])
          .lineTo(['width - overhang - board', `${high} - shoulder`])
          .lineTo(['width - overhang - board', high])
          .lineTo(['overhang + board', high])
          .lineTo(['overhang + board', `${high} - shoulder`])
          .lineTo(['overhang + board - engagement', `${high} - shoulder`])
          .lineTo(['overhang + board - engagement', `${low} + shoulder`])
          .lineTo(['overhang + board', `${low} + shoulder`])
          .close({ straight: true });
        p.place(at({ at: [0, `(${yCenter}) + board/2`, 0], x: '+x', y: '+z' }));
        const role = name.toLowerCase().replaceAll(' ', '-');
        members.push({ role, member: p });
        crossRoles.push(role);
        crosspieces.push(p);
        connections.push(
          { id: `${role}-left`, kind: 'glued-shouldered-tenon', roles: ['left-side', role], hardwareIds: [] },
          { id: `${role}-right`, kind: 'glued-shouldered-tenon', roles: ['right-side', role], hardwareIds: [] }
        );
        return p;
      };

      rail('Front apron', 'frameTop - apronHeight', 'overhang + apronInset + board/2', 'frameTop');
      rail('Back apron', 'frameTop - apronHeight', 'depth - overhang - apronInset - board/2', 'frameTop');
      rail('Lower stretcher', 'stretcherZ', 'depth/2', 'stretcherZ + stretcherHeight');

      const seat = d.newPart('Seat', { thickness: 'board' });
      seat.profile.rect({ at: [0, 0], w: 'width', h: 'depth' });
      seat.place(at({ at: [0, 0, 'frameTop'] }));
      members.push({ role: 'seat', member: seat });
      const pilots = seat.sketchOn('underside');

      const cleatSpan = 'depth - 2*overhang - 2*apronInset - 2*board';
      const cleatCenters = [`overhang + apronInset + board + (${cleatSpan})/4`, `depth - overhang - apronInset - board - (${cleatSpan})/4`];
      for (const [index, y] of cleatCenters.entries()) {
        const name = `Seat cleat ${index + 1}`;
        const role = `seat-cleat-${index + 1}`;
        const low = `(${y}) - cleatWidth/2`;
        const high = `(${y}) + cleatWidth/2`;
        const p = d.newPart(name, { thickness: 'board' });
        p.profile
          .path(['overhang + board', low])
          .lineTo(['width - overhang - board', low])
          .lineTo(['width - overhang - board', `${low} + shoulder`])
          .lineTo(['width - overhang - board + engagement', `${low} + shoulder`])
          .lineTo(['width - overhang - board + engagement', `${high} - shoulder`])
          .lineTo(['width - overhang - board', `${high} - shoulder`])
          .lineTo(['width - overhang - board', high])
          .lineTo(['overhang + board', high])
          .lineTo(['overhang + board', `${high} - shoulder`])
          .lineTo(['overhang + board - engagement', `${high} - shoulder`])
          .lineTo(['overhang + board - engagement', `${low} + shoulder`])
          .lineTo(['overhang + board', `${low} + shoulder`])
          .close({ straight: true });
        p.place(at({ at: [0, 0, 'frameTop - cleatDrop - board'] }));
        members.push({ role, member: p });
        crossRoles.push(role);
        cleatRoles.push(role);
        crosspieces.push(p);
        connections.push(
          { id: `${role}-left`, kind: 'glued-shouldered-tenon', roles: ['left-side', role], hardwareIds: [] },
          { id: `${role}-right`, kind: 'glued-shouldered-tenon', roles: ['right-side', role], hardwareIds: [] }
        );
        const screws: string[] = [];
        for (const [k, x] of ['width/3', 'width*2/3'].entries()) {
          const clearance = p.profile.circle({ at: [x, y], d: 5.5 });
          // Underside sketches reverse local X.
          const pilot = pilots.circle({ at: [`-(${x})`, y], d: 3.5 });
          seat.cut(pilots.regionAt(-d.value(x), d.value(y)), { depth: 'pilotDepth' });
          const id = `${role}-screw-${k + 1}`;
          screws.push(id);
          hardware.push({
            id,
            kind: 'seat-screw',
            specification:
              'Purchased 5 mm pan-head wood screw of the screwLength, with a 12 mm OD × 1 mm washer, driven from below through the cleat into a 3.5 mm blind pilot. Do not cut hardware from board stock.',
            holes: [
              { purpose: 'clearance', role, sketchId: p.profile.id, entityIds: [clearance.id] },
              { purpose: 'pilot', role: 'seat', sketchId: pilots.id, entityIds: [pilot.id] },
            ],
            lengthVariable: variables.screwLength!,
            diameter: 5,
            headDiameter: 10,
            headHeight: 3.5,
            washerDiameter: 12,
            washerThickness: 1,
            nutHeight: 0,
            minimumThreadProjection: 0,
            accessRadius: 8,
            accessLength: 40,
            installation: 'pilot-and-drive-from-below',
          });
        }
        connections.push({ id: `${role}-seat`, kind: 'seat-attachment', roles: [role, 'seat'], hardwareIds: screws });
      }
      d.subtract(sides, { with: crosspieces, clearance: 'fit' });
    });

    root.construction({
      folderId: folder.id,
      recipe: 'frame-stool-glued-v1',
      parameters: Object.entries(variables).map(([name, variable]) => ({ name, variable })),
      members,
      connections,
      hardware,
      materials: [
        {
          roles: ['left-side', 'right-side'],
          kind: 'plywood',
          grain: 'profile-y',
          stock: options.measuredStock ? 'measured' : 'nominal',
          stockVariable: variables.board!,
          service: 'conditioned-dry-interior',
        },
        {
          roles: [...crossRoles, 'seat'],
          kind: 'plywood',
          grain: 'profile-x',
          stock: options.measuredStock ? 'measured' : 'nominal',
          stockVariable: variables.board!,
          service: 'conditioned-dry-interior',
        },
      ],
      adhesive: {
        kind: 'PVA-wood-glue',
        roles: ['left-side', 'right-side', ...crossRoles],
        preparation:
          'Dry-fit every joint first. Glue freshly machined, clean faces at the adhesive maker’s stated moisture content and open time; coat both tenon cheeks and mortise walls.',
        clampingAndCure:
          'Clamp the frame square across both sides at the adhesive maker’s stated pressure; leave clamped for its full stated cure before loading or attaching the seat.',
      },
      assembly: [
        {
          action: 'insert-crosspieces',
          roles: ['left-side', ...crossRoles],
          moving: crossRoles,
          hardwareIds: [],
          axis: '-x',
        },
        {
          action: 'fit-second-side',
          roles: ['right-side', ...crossRoles],
          moving: ['right-side'],
          hardwareIds: [],
          axis: '-x',
        },
        {
          action: 'square-and-cure',
          roles: ['left-side', 'right-side', ...crossRoles],
          hardwareIds: [],
          axis: '+z',
        },
        {
          action: 'attach-seat',
          roles: ['seat'],
          moving: ['seat'],
          hardwareIds: [],
          axis: '-z',
        },
        {
          action: 'install-hardware',
          roles: [...cleatRoles, 'seat'],
          hardwareIds: hardware.map(h => h.id),
          axis: '+z',
        },
      ],
    });
  };
}
