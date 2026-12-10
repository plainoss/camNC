import { cadScriptReference } from '@wbcnc/cad-script';

function between(start: string, end: string): string {
  const from = cadScriptReference.indexOf(start);
  const to = cadScriptReference.indexOf(end, from + start.length);
  if (from < 0 || to < 0) throw new Error(`Assistant guide section is missing: ${start}`);
  return cadScriptReference.slice(from, to).trim();
}

/** Detailed help comes from the same API reference as the CLI, without its setup and replay instructions. */
export const guideSections: Record<string, string> = {
  geometry: between('## Writing a script', '## Changing an open design'),
  editing: between('## Changing an open design', '### Browser checks'),
  variables: between('## Variables', '## Folder scopes and cupboards'),
  folders: between('## Folder scopes and cupboards', '## Building a piece in the studio'),
  assembly: between('## Building a piece in the studio', '## Joint steps'),
  joints: between('## Joint steps', '## The toolpath summary'),
  reports: between('## The full report', '## Golden reports'),
};

export const assistantGuide = `CAD script quick reference (plain JS; lengths in mm).
Use d => { ... } or import { design, cupboard, stepStool, panelChair, frameStool } from '@wbcnc/cad-script'; export default design(d => { ... });
Checks start from the original open design; report handles apply only to that revision.
Existing identities: d.part(nameOrHandle), d.existingCopy(nameOrHandle), d.step(handleOrExactLabel).set(settings).
d.part never creates; d.newPart(name, { thickness: 'board' }) creates; d.removePart(name) removes.
d.variable('board', '18mm') sets variables; expressions ('width - 2*board') stay editable; d.value(expr) evaluates now. Expressions allow + - * / and floor/round/min/max/sqrt (use ';' in min/max), NO sin/cos (precompute decimal trig constants for tilts).
d.folder('Stool', f => { ... }) groups a piece; d.existingFolder(nameOrHandle, f => { ... }) edits it. Folders cannot nest.
Geometry: const p = d.newPart('Plate', { thickness: 'board' }); const r = p.profile.rect({ at: [0, 0], w: 400, h: 300 });
p.profile.circle({ at: [30, 30], d: 8 }) makes a through-hole. Sketch coords are local, Y up.
rect/polygon/path.close() return { edges, corners } (e.g. r.corners; no p.profile.corners or corners.find()). Use path(...).close({ straight: true }) when closing with a straight line (avoids close-straight warning).
fillet(corners, r) needs two straight lines (2*r < adjacentEdgeLen); use arcTo (clockwise matches travel direction, e.g. true for right-to-left top notches) or cubicTo/quadTo for curves.
Curves: sketch.bezier({points:[[0,0],[40,80],[100,0]]}), sketch.spline({points:[[0,0],[50,30],[100,0]],closed:false}), sketch.ellipse({at:[50,40],rx:50,ry:40,angle:0}); coords/radii accept expressions.
sketch.offset(items,{distance:'wall',wholeLoop:true}) offsets line/circle/arc loops. sketch.fitBounds(items,{w:'width',h:'height',at:[0,0],preserveAspect:true}) fits curve bounds.
const top = p.sketchOn('top'); top.circle({ at: [100, 80], d: 20 }); p.cut(top.regionAt(d.value('x'), 80), { depth: 6 }); regionAt(x, y) needs numbers (use d.value(expr)).
depth: 'through' cuts through (cannot touch part edge; edit profile for notches). sketchOn('underside') flips local X (u=-x, v=+y).
const s = d.existingCopy('Shelf 2'); const f = s.sketchOn('top'); f.circle({ at: [100, 80], d: 60 }); s.cut(f.regionAt(100, 80), { depth: 'through' }); edits one copy.
p.thickness(24); p.existingCut(handle).depth(6); p.profile.fillet([p.profile.find(cornerHandle)], 12) edit existing geometry.
d.step(handle).set edits thickness, depth, tools/targets/clearance, Joint style/count/width/shoulder, pattern count/spacing/axis, fillet radius, suppression.
Studio axes: X right, Y back, Z up. Draw profile BEFORE drawOn(plane, { offset, inward? }): 'top' (Z=offset, +Z), 'front' (Y=-offset, -Y or +Y with inward:true), 'right' (X=offset, +X or -X with inward:true).
p.drawOn(other.face('+x'), { offset: 0 }) attaches to a face: face('+z')/'top' is studio-aligned (u=+X, v=+Y, +Z); face('underside') flips V (u=+X, v=-Y, -Z); edge faces run CCW so face('+y') has u=-X (prefer drawOn('front', { offset: '-y', inward: true }) for u=+X).
p.pattern({ axis: 'z', count: 3, spacing: '100mm' }) returns copies excluding p; p.copy({ at, x, y, mirrored?, name? }) adds a copy.
p.rotate({ about: [x, y, z], axis: 'x'|'y'|'z', degrees }) tilts roofs/stands; p.move({ by: [dx, dy, dz], turn }) turns then moves. Never float parts with a 0.05mm gap; seat flush (0mm) with joinery.
d.subtract(target, { with: [tools], clearance: 'fit', cornerRelief: { dogbone: 'cutter' } }) houses overlapping tools (0mm touch = no-op; angled = preview-only).
d.joint(tenons, mortises, { style: 'tabs'|'tenon'|'flush'|'housed', count, width, shoulder, fit, cornerRelief }) makes tenons & mortises; inset >= 1.5*board from outer edges (edge - 2*shoulder >= 3*cutter, board >= 4mm for 3.175mm bit). 'half' laps crosses; 'fingers' (count >= 3) at flush corners.
sketch.pattern(items, { count, step: [dx, dy], rows? }) repeats holes/curves; cutting seed region cuts all. Counts/steps accept expressions.
d.detachCopy('Shelf 2', 'Cable shelf') detaches a copy (see editing help before detaching mirrored copies or deleting).
cupboard({ name?, width?, height?, depth?, board?, shelves?, at? })(d) inserts an editable cupboard (expression strings, shelves number, at XYZ mm).
stepStool({ name?, width?, depth?, height?, board?, cutter?, fit?, at? })(d): low step stool (160-350mm tall).
frameStool({ name?, width?, depth?, height?, overhang?, board?, legLayer?, seatBoard?, cutter?, fit?, at? })(d): glued leg-and-rail stool (>=360mm tall).
panelChair({ name?, width?, depth?, seatWidth?, seatDepth?, height?, seatHeight?, board?, cutter?, fit?, at? })(d): sheet-stock chair (width = seatWidth + 6*board, height - seatHeight >= 330mm).
Seating patterns save a construction plan; on errors adjust options, don't redraw joints (editing d.part('Seat').profile.clear() to fillet corners keeps the plan & underside pilot holes).
p.expect({ size: [400, 300], thickness: 18, holes: 1, pockets: 1, depths: [6], freedom: 0 }) checks geometry facts (not hole positions/diameters).
Inspect report cuts, placements, diagnostics, and lost-cut/joint costs; a passing check alone does not prove visual match or machining.
Retrieve cad_script_guide with section: ${Object.keys(guideSections).join(', ')}. Read examples (interlocking-frame, slotted-box, pitched-dollhouse, angled-stand) before complex builds. Do not invent API methods.`;

export function readAssistantGuide(section?: string): string {
  if (!section) return assistantGuide;
  return Object.hasOwn(guideSections, section)
    ? guideSections[section]!
    : `Unknown guide section. Available: ${Object.keys(guideSections).join(', ')}`;
}
