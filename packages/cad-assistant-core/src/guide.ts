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
  joints: between('## Joint steps', '## Multiple Part Studios per project'),
  studios: between('## Multiple Part Studios per project', '## The toolpath summary'),
  reports: between('## The full report', '## Golden reports'),
};

export const assistantGuide = `CAD script quick reference (plain JS; lengths in mm).
Use d => { ... } or import { design, project, cupboard, stepStool, panelChair, frameStool } from '@wbcnc/cad-script'; export default design(d => { ... });
Multi-studio sets (separate objects on one sheet): export default project('Name', p => { p.studio('A', d => { ... }); p.studio('B', d => { ... }); }); (follow-ups: p.existingStudio('A', d => ...), p.removeStudio('B')). Joined assemblies stay in design(...).
Checks start from the open design; report handles apply only to that revision.
Existing: d.part(nameOrHandle), d.sketch(nameOrHandle), d.existingCopy(nameOrHandle), d.step(handleOrLabel).set(settings).
d.part never creates (also finds sketches by sketchName); d.newPart(name, { thickness: 'board' }) creates; d.removePart(name) removes.
d.variable('board', '18mm') sets variables; expressions ('width - 2*board') stay editable; d.value(expr) evaluates now. Allows + - * / floor/round/min/max/sqrt (';' in min/max), NO sin/cos (precompute decimal trig constants).
d.folder('Stool', f => { ... }) / d.existingFolder(nameOrHandle, f => { ... }) group pieces (no nesting).
Geometry: const p = d.newPart('Plate', { thickness: 'board' }); const r = p.profile.rect({ at: [0, 0], w: 400, h: 300 }); p.profile.circle({ at: [30, 30], d: 8 }) makes a through-hole. Local coords, Y up.
rect/polygon/path.close() return { edges, corners } (use r.corners; no p.profile.corners). Use path(...).close({ straight: true }) to avoid close-straight warning.
fillet(corners, r) needs two straight lines (2*r < adjacentEdgeLen); use arcTo (clockwise matches travel, e.g. true for right-to-left top notches) or cubicTo/quadTo for curves.
Curves: bezier({points}), spline({points,closed}), ellipse({at,rx,ry,angle}); offset(items,{distance,wholeLoop}); fitBounds(items,{w,h,at,preserveAspect}).
const top = p.sketchOn('top'); top.circle({ at: [100, 80], d: 20 }); p.cut(top.regionAt(d.value('x'), 80), { depth: 6 }); depth: 'through' cannot touch part edge. sketchOn('underside') flips local X (u=-x, v=+y).
const c = d.existingCopy('Shelf 2'); c.sketchOn('top') + c.cut(...) edits one copy.
Edit sketches: s = d.sketch('foo'|'Sketch 1'|handle); s.remove(items) deletes curves/points keeping shared vertices & cuts; l = s.replaceWithLine(handle) swaps spline/bezier/arc for a line (then s.fillet([l.start, l.end], r)); s.line(p1, p2) joins point refs or coords.
Extrude: p.extrude({ thickness: '2cm', addTo?, inward?, regions? }) extrudes unextruded sketches (extrude:false->true) or updates extrudes; d.extrude(p.face('top'|'+x') | sketch.regionAt(x, y), { thickness, addTo?, inward?, name? }) extrudes faces/regions as boss (addTo: p) or new part.
p.thickness(24); p.existingCut(h).depth(6); d.step(h).set edits thickness, depth, tools/targets/clearance, Joint style/count/width/shoulder, pattern count/spacing/axis, fillet radius, suppression.
Studio axes: X right, Y back, Z up. Draw profile BEFORE drawOn(plane, { offset, inward? }): 'top' (Z=offset, +Z), 'front' (Y=-offset, -Y or +Y with inward:true), 'right' (X=offset, +X or -X with inward:true).
p.drawOn(other.face('+x'), { offset: 0 }): face('+z')/'top' is studio-aligned (u=+X, v=+Y, +Z); face('underside') flips V (u=+X, v=-Y, -Z); edge faces run CCW so face('+y') has u=-X (prefer drawOn('front', { offset: '-y', inward: true })).
p.pattern({ axis: 'z', count: 3, spacing: '100mm' }) returns copies; p.copy({ at, x, y, mirrored?, name? }) adds a copy; d.detachCopy('Shelf 2', 'Cable shelf') detaches.
p.rotate({ about: [x, y, z], axis: 'x'|'y'|'z', degrees }); p.move({ by: [dx, dy, dz], turn }). Seat flush (0mm) with joinery; no 0.05mm gaps.
d.subtract(target, { with: [tools], clearance: 'fit', cornerRelief: { dogbone: 'cutter' } }) houses overlaps (0mm touch = no-op; angled = preview-only).
d.joint(tenons, mortises, { style: 'tabs'|'tenon'|'flush'|'housed', count, width, shoulder, fit, cornerRelief }) inset >= 1.5*board (edge - 2*shoulder >= 3*cutter, board >= 4mm for 3.175mm bit). 'half' laps crosses; 'fingers' (count >= 3) at flush corners.
sketch.pattern(items, { count, step: [dx, dy], rows? }) repeats curves; cutting seed region cuts all.
Recipes: cupboard({name?,width?,height?,depth?,board?,shelves?,at?})(d); stepStool (160-350mm); frameStool (>=360mm); panelChair (sheet-stock, height-seatHeight>=330mm). Seating saves a construction plan; adjust options (editing d.part('Seat').profile.clear() to fillet corners keeps plan & pilot holes).
p.expect({ size: [400, 300], thickness: 18, holes: 1, pockets: 1, depths: [6], freedom: 0 }). Inspect report cuts, placements, diagnostics & lost-cut costs.
Guide sections: ${Object.keys(guideSections).join(', ')}. Examples: interlocking-frame, slotted-box, cross-slotted, pitched-dollhouse, angled-stand, multi-studio. Do not invent API methods.`;

export function readAssistantGuide(section?: string): string {
  if (!section) return assistantGuide;
  return Object.hasOwn(guideSections, section)
    ? guideSections[section]!
    : `Unknown guide section. Available: ${Object.keys(guideSections).join(', ')}`;
}
