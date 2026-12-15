# @wbcnc/cad-script

Build and edit designs from TypeScript, without the app. Used by coding agents and
tests. A script produces an ordinary CAD document and isn't kept. See
[the plan](../../docs/CAD_AI_PLAN.md) for why.

```ts
import { design } from '@wbcnc/cad-script';

export default design(d => {
  const plate = d.newPart('Plate', { thickness: 18 });
  plate.profile.rect({ at: [0, 0], w: 400, h: 300 });
  plate.profile.circle({ at: [30, 30], d: 8 });
  const top = plate.sketchOn('top');
  top.rect({ at: [100, 75], w: 200, h: 150 });
  plate.cut(top.regionAt(200, 150), { depth: 6 });
  plate.expect({
    size: [400, 300],
    holes: 1,
    pockets: 1,
    depths: [6],
    freedom: 0,
  });
});
```

```sh
pnpm --silent --filter @wbcnc/cad-script check path/to/part.cad.ts --svg part.svg --out part.json
```

This type-checks the file, runs it, solves and prints a JSON report: errors, warnings,
each part's size, cuts, sketches with their free movement, what CAM received, and a
toolpath summary. Stdout is only the report; the solver's own messages go to stderr. It
exits non-zero if anything is wrong. Paths are relative to where you run it.

Options: `--from <document.json>` edits an existing design, or reports on it if no
script is given. `--out` writes the document, only if the check passed. Open that
file in camNC's CAM page to get it as a new job. `--svg` draws
the parts. A failed check removes any existing `--out` file and any existing `--svg`
file unless it writes a new SVG for that run. `--export-sketch <name> --export
<drawing.dxf|drawing.svg>` writes one sketch, named as the feature list names it,
as DXF or SVG at 1:1; add `--export-unit in` (mm, cm, m, in or ft) and
`--export-construction` to include construction geometry. See `examples/` for more.

## The full report

```sh
pnpm --silent --filter @wbcnc/cad-script check --from design.json --report full
```

`--report full` prints everything the design is and makes, instead of the check report,
so a Part Studio or CAM change can be checked from a saved design in seconds, without
the app:

- `features`: the feature list in the studio's order (variables, planes, then each part's
  sketch, extrude, transform, face sketches, cuts, copies, patterns and cut-parts steps),
  each with its `settings` (thickness, end conditions such as up to a face, Add and
  Remove, the plane or face it's drawn on, depths as typed and as worked out, counts,
  clearances) and its `result`, or an `error` saying why it couldn't be made.
- `sketches`: each sketch's free movement and solver status (`solved`, `conflict`,
  `invalid`, or `shared` when it's solved where another step draws it), constraints by
  kind, geometry, and its regions as `r1`, `r2`, … from the bottom left. Steps name
  regions by these.
- `bodies`: each part as made: size, thickness, holes, cuts, the faces another part can
  be drawn on, what CAM received and its toolpath summary, planned alone.
- `assembly`: each placed part's box, and collisions.
- `boards`: every piece to cut, nested on boards fitted to them, one set per thickness,
  with pieces cut from both sides on boards turned over. Each board is planned together
  as the app plans one, with the default bit, settings and tabs: placements, how each
  piece is held, time, operations, CAM warnings and what would block the job.

The JSON is canonical: keys in a fixed order, numbers rounded to 0.001, and the only IDs
are the document's own, so the same design always prints the same text and a diff of
two reports shows what changed. With a script it reports on the design the script made;
the exit code still follows the check.

Ordered documents additionally report `spatial`: the saved operation IDs,
settings and order, each operation's physical output at its own prefix, and the final
physical instances and CAM groups. Generation features and sketch frames stay before
this spatial stream; their report does not present later cut openings as earlier
results. Instance bounds describe the evaluated profile's world envelope; CAM volumes
integrate occupied material layers. Consumed and missing instances are absent from
the physical output, while the raw source and stable references remain saved.

This is a draft source contract for generation followed by ordered cuts and copy pose
operations. It does not provide a creation-stage binding for a new sketch or body
authored after a move. `--out`, workflow source snapshots and source hashes always use
the raw generation source, preserving its creation poses. Derived final poses are
used for inspection, placed drawings, flat CAM drawings and board membership.

#### Placed views and sections

```sh
pnpm --silent --filter @wbcnc/cad-script check --from design.json --views /tmp/design-views
pnpm --silent --filter @wbcnc/cad-script check --from design.json --views /tmp/design-views --section-part Shelf --section-cut 7b8b --section-axis x
```

`--views` writes `top.svg`, `front.svg` and `right.svg` from evaluated physical outlines,
through-holes, pockets and copy-specific cuts, in their placed positions. These are
transparent line drawings, with hidden contours still visible, rather than a shaded
occlusion view. A section also needs a physical part/copy name or full ID and an
unambiguous evaluated cut ID prefix; `--section-at` optionally chooses its coordinate
across the other local sketch axis. It writes `section.svg` through the cut's centre
by default, showing material left between its floors and both board surfaces.

The library exports `renderCadViews(document, parts)` and
`renderCadSection(document, parts, { part, cut, axis?, at? })`.
`fullCadReport(document, inspected?, { views: true, section? })` includes these drawings
when requested. MCP `check_design` accepts `views: true` and the same `section` object.
The assistant converts the SVG views into PNG images for image-capable models.

## Golden reports

`fixtures/designs/` holds saved designs, each with its full report next to it as
`<name>.report.json`. A test checks every design against its report:

```sh
pnpm --filter @wbcnc/cad-script exec vitest run designs
UPDATE_GOLDENS=1 pnpm --filter @wbcnc/cad-script exec vitest run designs   # rewrite them
```

To reproduce a bug from the app: save the design with Save to file (#351) in the design's top
bar, drop the `.json` in `fixtures/designs/`, run the update, and review the new report.
After a fix, run the update again and review the diff of the reports: it should change
only what the fix meant to. A design without a report fails with the command that makes
one. Scripts make designs for this folder too: `check examples/tray.cad.ts --out fixtures/designs/tray.json`.

## Complete Part Studio workflows

`pnpm --silent cad:iterate` from the repository root runs the cabinet edit sequence headlessly and writes named source checkpoints with a first-failure report. `pnpm --silent cad:iterate:ui` exercises the corresponding browser workflow. See [the iteration loop](../../docs/CAD_ITERATION.md) for commands, coverage and the agent procedure.

Use `pnpm --silent cad:iterate --workflow divided-tray` or `--workflow fitted-joints` from the repository root for the other complete eight-state source/material checks. `--list` lists available keys and incomplete diagnostic checkpoints. The package also exports `dividedTrayWorkflow()`, `fittedJointsWorkflow()` and `runCadWorkflow()`. Their [workflow contracts](src/iteration/WOODWORKING.md) describe independent expectations, exact identities and cumulative source exports; complete interface scenarios remain separate.

## From an MCP client

Agents without a shell, such as Claude Desktop, use the same check through an MCP
server over stdio. It keeps designs in one folder: `<name>.cad.ts` is the script,
`<name>.json` the document to open in camNC's CAM page, written only when the check
passes, and `<name>.svg` the drawing.

```sh
pnpm --filter @wbcnc/cad-script build
pnpm --silent --dir <camNC checkout> --filter @wbcnc/cad-script mcp --dir ~/designs
```

Use the second command as the server's command, for example in Claude Desktop's
`claude_desktop_config.json` under `mcpServers`, or with
`claude mcp add camnc-cad -- pnpm --silent --dir <camNC checkout> --filter @wbcnc/cad-script mcp --dir ~/designs`.
An app that starts it without your shell's `PATH` needs the full path to `pnpm`.
Its tools: `cad_script_guide` (this file and the list of examples),
`cad_script_example`, `check_design` (save a script under a name, check it, and get the
report), `insert_cupboard`, `preview_design` (open a saved design in the 3D viewer) and
`read_design`.

In MCP-App-capable chat hosts (Claude Desktop, ChatGPT, Antigravity, etc.),
`check_design`, `insert_cupboard` and `preview_design` also render an interactive,
rotatable 3D preview (`ui://camnc/preview.html`, built into `dist/mcp-app.html`) with
assembled, exploded and laid-flat views. Plain MCP clients continue to receive the text
report and SVG drawings.

## Writing a script

A design is for people to keep working on in the app, as they would a Part Studio:
change a variable or a dimension, or a step's settings. So:

- Name every size a person would change as a variable, and write lengths from them.
- Prefer a feature over geometry drawn to look like one: `rect` over a four-point path,
  `pattern` and `copy` over repeated parts, `subtract` over openings drawn into the
  part that receives them, `joint` over hand-drawn tenons, laps and fingers, and `relief`
  over hand-drawn dogbones.
- Draw a custom outline with `path` only when it is one, such as a leg with a tenon.

- All lengths are mm, Y up, in the part's own sketch coordinates. Arc angles are degrees.
- `rect`, `circle` and `polygon` come dimensioned and placed, so they're fully
  constrained. `line` and `arc` come free, for you to constrain with `relate`,
  `distance` and `place`.
- The profile's outer loop is the part's shape, and inner loops are through-holes
  unless a cut gives them a depth.
- Use `rect` for a rectangle: it's dimensioned by width and height, which is what a person
  edits later. `polygon` pins each vertex by its position, so `freedom: 0` doesn't make
  it regular. Both return `corners`, in vertex order, and `fillet(corners, r)` rounds
  them in any sketch. The radius can be an expression.
- `path([x, y]).lineTo([x, y]).arcTo([x, y], { r }).close()` draws any outline of lines
  and arcs. An arc with `r` turns counterclockwise unless `clockwise`, the short way
  round unless `large`. One with `tangent: true` carries on smoothly from the segment
  before it, which makes slots and wavy edges. Vertices can be expressions, such as
  `['board + 0.2mm', 'height/2']`, so joints follow the variables. The loop comes out
  fully constrained and dimensioned as a person would draw it: the start is placed, each
  edge along an axis is horizontal or vertical with its length, such as `board` for a
  tenon worked out from `legH` and `legH + board`, and every other corner is measured
  from the one before. Changing one length in the app moves what comes after it.
  `close()` warns with `close-straight` if it adds a line; use `close({ straight: true })` when intended.
- `d.newPart(name, { relief: 'bit' })`, or `part.relief(...)`, puts dogbones in the part's
  inside corners for a bit of that diameter, so mortises and finger joints close. Corners
  on the outline of a pocket that runs off the part stay square. The check warns with
  `relief-bit` when the bit it plans with is wider than the relief. The report gives a
  cut's size as drawn, and its size with the bones as `relieved` when they make it wider.
- `pattern(items, { count, step: [dx, dy], rows? })` repeats curves, or a whole `rect` or
  `path`, in linked copies, such as a row of shelf-pin holes. Cutting the first copy's region cuts them all, including
  copies the pattern gains later. `pattern-copies-missing` warns with the pattern handle
  and missing count when overlapping geometry changes copy regions. A count can be an
  expression, rounded down to say how many fit, and a step along one axis can be one too:
  `count: '(height - 2*margin)/pitch + 1', step: [0, 'pitch']`.
- `regionAt(x, y)` picks the innermost region at a point, as a click does (coordinates
  may be mm or expression strings like `'width / 2'`). It only sees that sketch's own
  lines, so a profile hole doesn't split a region on `top`.
- `cut(region, { depth })` takes mm, or `'through'` for a hole. A through cut can't reach
  the part's edge: change the profile instead.
- `relate` takes `coincident`, `horizontal`, `vertical`, `parallel`, `perpendicular`,
  `equal`, `tangent`, `midpoint`, `symmetric` or `concentric`. Ends drawn at the same
  coordinates are already joined.
- `expect` checks `size`, `thickness`, `holes` (holes in the profile and through cuts
  from either face or a pocket floor, each pattern copy counted), `notches` (through cuts
  touching or crossing the part outline, drawn separately in SVG), `pockets` (cuts that aren't through,
  each pattern copy counted), `depths` (each cut's floor below its face, in feature
  order, pattern copies included) and `freedom`, within `tolerance` (0.01 mm). It doesn't
  check diameters or positions: read those from the report's cuts. `size`, `thickness` and
  `depths` also take expressions evaluated with the design variables; invalid expressions
  fail the check. Sizes are measured to where curves reach, not to the chords they're drawn with.
- Cuts on `sketchOn({ floorOf: cut })` start at that pocket's floor.
- `sketchOn('underside')` is drawn as the face is seen from below, so X runs the other way: a point at `x` on the part is at `-x` in the sketch. Its cuts come from a second side, after turning the board over: the toolpath summary lists them as `Side B: …`.
- Handles in the report, such as `7b8b`, work with `find` and `sketch` on that same
  revision of the design. `redundant-constraint` names the involved entity handles.
- A script that stops with an error leaves the design as it was.
- A variable that can't be worked out (`invalid-variable`) and a value that can't follow
  its variables (`variable-value`, such as a thickness below 0.1 mm or a finger count that
  isn't a whole number of at least 2) are errors, and fail the check. The design keeps its
  last good value meanwhile, so its parts and report disagree with the variable until it's fixed.
- A Subtract or Joint step whose tool or target is deleted, suppressed or only a sketch (its Extrude
  deleted) cuts without it, and fails the check (`part-cut-input`) on the parts it joins,
  naming that tool or target.

### Native curves, offsets and measured fitting

`sketch.bezier({ points })` creates a native Bézier control polygon; `sketch.spline({ points, closed? })` interpolates fit points. Both return curve and point references. `sketch.ellipse({ at, rx, ry, angle? })` creates an ellipse with two radius drivers and an angle in degrees. Coordinates, radii and angles accept expressions in their corresponding units. A path can share endpoints with `.cubicTo(to, { control1, control2 })` and `.quadTo(to, { control })`.

`sketch.offset(items, { distance, wholeLoop? })` creates linked offsets for supported lines, circles and arcs. General curve offsets are explicitly unsupported. `sketch.fitBounds(items, { w, h, at?, preserveAspect })` measures true curve extrema before fitting. `preserveAspect: true` uniformly contains the selection within the target box; `false` explicitly distorts supported curves. The anchor is the lower-left of the measured bounds. Fitting replaces source coordinate expressions with target-derived drivers and returns `replacedExpressions` for review. Nonuniform circle/arc fits and selections with unsupported external dependencies are refused. Reports include native controls, fit points, curve bounds and fitting drivers.

Precision SVG geometry is available through [`@wbcnc/cad-script/svg`](src/svg/README.md). Import source once and reuse an asset handle; SVG artwork supplies curves, not inferred parametric design intent.

## Changing an open design

Use `d.part('Shelf')` to find an existing part by name or its report handle. A missing
or ambiguous name is an error; `d.newPart('Divider', { thickness: 'board' })` explicitly
creates one. Creation refuses a duplicate name. Existing scripts that used `part` to
create geometry should use `newPart` instead.

The check report's handles refer to the document being checked:

```ts
export default design(d => {
  const shelf = d.part('Shelf');
  const top = shelf.sketch('a13f'); // existing face sketch's report handle
  const corner = shelf.profile.find('c20e'); // existing corner or curve handle
  shelf.profile.fillet([corner], 12);
  shelf.existingCut('b217').depth(6); // also replaces a depth originally typed as a number
  d.step('91ad').set({ tools: [d.existingCopy('Shelf 2')] });
});
```

`d.existingCopy(nameOrHandle)` finds a copy, including a named pattern instance,
without creating an empty part. `d.step(handleOrExactLabel)` finds a feature-list step;
`set` accepts thickness on an extrude, depth on a cut, tools/targets/clearance on a
cut-parts step (and style/count/width/depth/shoulder/housing on a Joint, see
[Joint steps](#joint-steps)), cornerRelief on both, count/spacing/axis on a linear pattern, radius on a fillet, and suppression
on steps that support it. Unknown settings list the available ones. Removing a shelf
from a housing step can leave interfering material: read the check and preview's
cost before applying, and change the shelf's fit as well when necessary.

For an existing circular part pattern, `set` accepts count and suppression while
preserving its picked axis and angle. Edit its angle or axis in the Part Studio.
`part.pattern(...)` creates a linear pattern and refuses an existing circular one;
remove that pattern explicitly first when a conversion is intended.

Use `d.removePart(partOrName)`, `d.removeCopy(copyOrName)`,
`d.removePattern(partOrName)`, `d.removeStep(stepOrHandle)`, and
`d.removeVariable(nameOrHandle)` for explicit deletion. A variable still used by an
expression is refused. Deleting a part keeps dependent sketches as broken references
so their work can be repaired. A pattern copy cannot be removed independently until
it is detached; change the count or remove its pattern instead.

`regionAt` and `face` see the solved geometry after variable changes in the same
script, while keeping existing identities. The model-facing CLI/MCP check report
lists pattern seed geometry and a cut's `count` with its `lastAt`, instead of repeating
every copy. `compactCadReport(document, report)` provides the same form for browser
clients. The full report and evaluated geometry keep every instance for exact checks.

### A feature on one copy

```ts
const shelf = d.existingCopy('Shelf 2');
const top = shelf.sketchOn('top');
top.circle({ at: ['width/2', 80], d: 20 });
shelf.cut(top.regionAt(d.value('width/2'), 80), { depth: 'through' });
```

The sketch and cut belong to that copy. Other copies keep their source geometry and
CAM groups identical siblings together. A feature whose pattern position disappears
stays saved and reports `copy-feature-inactive`; restoring the count restores its IDs.
`d.detachCopy('Shelf 2', 'Cable shelf')` makes a separate part with its current sketch,
features and placement, and permanently skips that place in its pattern. The detached
part can be reshaped with the normal part API. A mirrored detach snapshots the reflected
evaluated outline and cuts as fixed polygon geometry at the evaluator’s chord tolerance;
normal detach keeps the authored symbolic sketches.

### Editing sketch entities and extruding sketches or faces

Use `d.sketch(nameOrHandle)` to look up any profile or face sketch directly by its sketch
name (such as `'foo'` or `'Sketch 1'`), its part's name, or its report handle. `d.part(name)`
also finds an unextruded sketch by its sketch name when no part shares that name.

- `sketch.remove(items)` deletes one or more curves/points (by `CadRef`, handle string, or
  `{ edges }` selection) while preserving shared vertices, remaining constraints, and
  downstream face sketches/cuts—prefer it over `sketch.clear()` when editing part of a sketch.
- `sketch.replaceWithLine(entity)` swaps an open curve (spline, Bézier, arc, or conic) for a
  straight line between its exact start and end points, keeping both endpoint IDs and their
  attached constraints intact so you can immediately fillet its corners:
  ```ts
  const s = d.sketch('foo');
  const line = s.replaceWithLine('a1b2'); // spline report handle
  s.fillet([line.start, line.end], 10);
  ```
- `sketch.line(from, to)` accepts either coordinates (`[x, y]` or expressions) or existing
  point references (`sketch.find(endHandle)`) so new segments join existing vertices exactly
  without coordinate rounding gaps.
- `part.extrude({ thickness?, addTo?, inward?, regions? })` extrudes an existing unextruded
  sketch (`extrude: false -> true`) or updates an existing extrude's thickness, merge scope
  (`addTo`), direction (`inward`), or selected profile `regions`:
  ```ts
  d.part('foo').extrude({ thickness: '2cm' });
  d.part('BossSketch').extrude({ thickness: 15, addTo: d.part('Base') });
  ```
- `d.extrude(target, { thickness, addTo?, inward?, name? })` extrudes either a part face
  (`base.face('top')`, `base.face('+x')`, ...) or a closed sketch region
  (`sketch.regionAt(x, y)` on a face sketch or profile sketch) outward as a joined boss
  (`addTo: base`) or as a separate new part (omit `addTo`), returning the new `PartEdit`:
  ```ts
  const plate = d.part('Plate');
  const top = plate.sketchOn('top');
  top.circle({ at: [60, 40], d: 24 });
  d.extrude(top.regionAt(60, 40), { thickness: 20, addTo: plate, name: 'Boss' });
  d.extrude(plate.face('+x'), { thickness: '2cm', name: 'Extension' });
  ```

### Browser checks

The in-app assistant runs plain JavaScript in an opaque, sandboxed frame's disposable
worker. The API and solver are bundled locally, including WASM; scripts have no network,
storage or application access. A private channel carries the result, and the app checks
a successful candidate independently before offering it. Stop and the time limit
terminate the worker. Runtime argument checks name an unknown method or option and list
supported ones, including inside folders and returned pattern copies.

Browser scripts may import `design` and `cupboard` from `@wbcnc/cad-script`. TypeScript
annotations require the Node CLI's type-checking pass. The browser package entry excludes
CLI tools and file writers, while the default Node entry keeps the headless tools.

## Variables

- `d.variable('board', '18mm')` adds a design variable, or changes the one with that
  name. A length can then be an expression: `w: 'width - 2*board'`, `thickness: 'board'`.
  The expression is saved, so the part keeps following the variable when someone changes
  it in the app. Scripts measure in mm whatever the design's unit: a plain number next to a
  variable is mm, so `'depth + 10'` is 10 mm more. In a design measured in another unit
  it's saved saying so, `'depth + 10 mm'`, because in the app a plain number is in the
  design's unit.
- Cut depths (`{ depth: 'board/2' }`), offsets, clearances, pattern counts and positions
  follow variables too. `d.value('board + margin')` works an expression out now, for a
  script's own loops. A count or ratio without units, such as
  `d.value('(height - 160)/pitch')`, comes back as a plain number.
- Expressions can call `floor`, `round`, `min`, `max` and `sqrt`: `'floor(width/40)'`
  fingers, `'min(depth; 600mm)'`, `'sqrt(w*w + h*h)'` for a diagonal. Separate `min` and
  `max` arguments with `;` or `, `. A cut whose depth works out to zero or less stops the
  script.

## Folder scopes and cupboards

```ts
import { cupboard, design } from '@wbcnc/cad-script';

export default design(d => {
  cupboard({ name: 'Wall cupboard', width: '800mm', shelves: 3 })(d);
  cupboard({
    name: 'Narrow cupboard',
    width: '450mm',
    shelves: 4,
    at: [1000, 0, 0],
  })(d);
});
```

`cupboard({ name?, width?, height?, depth?, board?, shelves?, at? })` returns a script.
Lengths are expression strings, `shelves` is a number, and `at` is an XYZ offset in mm.
Defaults make three shelves resting on pin rows. Each call inserts an independent
folder of ordinary boards, rebate cuts, a shelf pattern and variables; later edits
change those same steps and never rerun this builder.

For a custom piece, use `d.folder('Stool', scoped => { ... })` to build inside a new
folder. Repeated folder names get a suffix. `d.existingFolder('Stool', scoped => { ... })`
edits an existing folder by name or handle. Within the callback, `scoped.part` only
finds that folder's existing parts, and `scoped.newPart` explicitly adds one. Copies,
steps and variables are found within the same scope. Folders cannot be nested.

Variable names remain globally unique: another folder's `width` becomes `width_2`.
Inside a scope, expressions can use their local tokens (`'width - 2*board'`) or the
actual globally unique name returned by `scoped.variable(...)`. Only expression tokens
are substituted; entity IDs and names stay unchanged. Removing a folder's source through
script editing also trims its membership so the document can still be saved and reloaded.

## Building a piece in the studio

See `examples/cupboard.cad.ts` (and the `slotted-box` assistant example for finger-jointed
boards on `top`, `front`, and `right` planes). The studio's X runs left to right, Y front
to back and Z up. Build a piece the way it goes together: each part drawn where it sits,
and joints cut by the parts that fit them.

- `part.drawOn('top' | 'front' | 'right', { offset, inward? })` draws a part on a base
  plane (draw the profile before calling `drawOn`). The top plane's sketch x and y are X
  and Y (normal `+Z`); the front plane's are X and Z, looking `-Y`; the right plane's are
  Y and Z, looking `+X`. The thickness grows along the plane's normal, or the other way
  with `inward: true`, and `offset` moves the part along that normal. Because `'front'`
  has normal `-Y`, the plane sits at `Y = -offset` and extrudes along `-Y` (or `+Y` with
  `inward: true`): to place a front/back board spanning `Y ∈ [y, y + board]`, use
  `drawOn('front', { offset: '-y', inward: true })` (for example `offset: 0, inward: true`
  at the front and `offset: '-(depth - board)', inward: true` at the back).
- `part.drawOn(other.face('+x'), { offset })` draws it on another part's face, so it moves
  with that part. `face` takes `'top'`, `'underside'`, or the direction an edge face looks
  in the studio. If no face looks that way, the error lists the ones there are.
- The report's `steps` say where each face is in words: "Side's top (+x): sketch origin
  at 18, 0, 0, its x along +y, its y along +z, looking +x." Read them to check a part
  sits where you meant before reading anything else.
- `d.subtract(target, { with: [tools], clearance: 0.2 })` adds a Boolean › Subtract that
  cuts the tools out of the target wherever they reach in: rebates, dados, grooves and mortises that follow both
  parts. The clearance grows every side of an opening inside the target and deepens a
  blind one; sides that run off the target's edge stay open. Each opening is listed in
  `steps` with its width, length, depth and place. Parts have to be square to each other.
  Where a tool reaches in it has to be made of square-cornered, straight-sided blocks: a
  shouldered tenon cuts only its tenon, and a comb of fingers cuts one slot per finger
  into a plain board. A tool with `relief` has bones on its own shoulders, so it can't
  cut. The tools stay parts of their own; `keepTools: false` uses them up, leaving only
  the cut. Without clearance, a tool turned out of square with the target is taken out
  as the solid it is; with clearance it has to be square.
- `cornerRelief: { dogbone: 'cutter' }` on `d.subtract` puts bones for that cutter diameter
  in only that step's openings; `'off'` keeps them square even when the target has
  `relief`. Give the cutter you will mill with, and a fit clearance: a bone the bit's own
  size only touches the tenon corner, and the planned pass stops about 0.1 mm short.
- `d.joint(b, a, { style: 'half' })` makes a half-lap where two parts cross, each losing
  half its height, and `{ style: 'fingers', count: 5 }` a finger joint at a corner (see
  Joint steps below).
- `part.pattern({ axis: 'x', count: 'slats', spacing: '60mm' })` repeats a part in a row
  along a studio axis.
- `part.copy({ at, x, y, mirrored?, name? })` adds another of the part placed by hand. For
  a left and right pair that aren't alike, `mirrored: true` is the mirror image across the
  sketch's y axis. `name` gives it its own name, such as `'Right side'`. The report lists
  the pieces CAM cuts under each part's `pieces`.
- `copy()` returns that copy, and `pattern()` its copies (the part itself not among
  them), each with its `name`. A copy can be a `subtract` tool on its own: with three
  shelves, `d.subtract(side, { with: copies[0] })` houses only the middle one. With the
  part itself as the tool, the part and every copy cut.
- `part.place({ at, x: '+y', y: '+z' })` places a part by hand when it isn't drawn on a
  plane or face.
- `part.rotate({ about: [x, y, z], axis: 'x' | 'y' | 'z' | [nx, ny, nz], degrees })` tilts
  or turns a part in 3D about the line through `about` along `axis` (counterclockwise
  looking against `axis`), setting `part.moved.turn` so a part drawn with `drawOn` keeps
  following its plane or face. `part.move({ by?, turn? })` sets both a rotation (`turn`)
  and a translation (`by`, applied after turning). Both accept coordinate/angle expressions:
  ```ts
  const roof = d.newPart('Front roof', { thickness: 'board' });
  roof.profile.rect({ at: [0, 'eaveY'], w: 'width', h: 'roofLen' });
  roof.drawOn(frontWall.face('top'), { offset: 0 });
  roof.rotate({ about: [0, 'eaveY', 'eaveZ'], axis: 'x', degrees: 'pitchDeg' });
  ```
- The report's `assembly` lists each part's box, and an error `parts-collide` says where
  two parts need the same material. Openings count as empty.
- For mortise and tenon or tabs and slots, use a Joint step, `d.joint` (below), rather than
  tenons drawn into a profile and cut with `subtract`: the Joint draws the tenons too.

## Joint steps

`d.joint(tenons, mortises, options)` adds a Joint step, the studio's Joint feature: where a
tenon part's end meets a mortise part's top or underside, it draws tabs or a tenon into
the tenon part's outline and cuts the matching slots, mortises or housing into the mortise
part, with the fit and bone corners. Draw the tenon parts as plain boards that end on the
mortise part's face, or run into it: a part drawn running into the other is cut back to
its face first. Don't draw tenons into a profile, and don't add a `subtract` step for the
same meeting; the Joint makes both sides, and changing its settings or the boards' sizes
re-flows them.

**Edge-inset rule for mortise joints (`'tabs'`, `'tenon'`, `'flush'`, `'housed'`):** Never
place a tenon board flush with an outer edge of its mortise board — doing so breaks out the
mortise edge into an open C-notch so the part can slide or fall out. Always inset tenon
boards by at least `1.5 * board` from the mortise board's outer edges (and extend the mortise
board by at least `board` past the top/bottom of every slot) so each mortise stays 100%
enclosed with solid outer wood cheeks. For flush perimeter corners where two boards meet at
an outer edge, overlap the boards and use `style: 'fingers'` (`count >= 3`) instead.

```ts
// Inset rails by >= 1.5*board from outer edges of headboard & footboard so slots stay enclosed:
d.joint([leftRail, rightRail], [headboard, footboard], {
  style: 'tabs', // 'tabs' | 'tenon' | 'flush' | 'housed' | 'half' | 'fingers'
  count: 1, // tabs along each edge that meets
  shoulder: 2, // mm left at each end of the edge
  fit: 'fit', // clearance per side, a length or expression
  cornerRelief: { dogbone: 'cutter' }, // or 'off'
});
d.joint([leftRail, rightRail], platform, {
  count: 2,
  width: 10,
  fit: 'fit',
  cornerRelief: { dogbone: 'cutter' },
});
d.joint(legB, legA, { style: 'half', fit: 'fit' }); // a half lap where they cross
d.joint(front, side, { style: 'fingers', count: 'fingers', fit: 'fit' }); // a finger joint at a flush corner
```

- `'tabs'` (tabs and slots) goes through the mortise part: right for sheet goods and thin
  boards. `'tenon'` is one full-thickness tenon in a blind mortise, `'flush'` a tenon
  shouldered from the top face to half thickness, and `'housed'` a tenon whose whole rail
  end is also let in `housing` mm. Every style keeps each part cuttable from one face; a
  mortise part that would need blind cuts in both faces gets a `joint-two-faces` warning.
- `'half'` and `'fingers'` work differently: draw both parts as plain boards overlapping
  where they cross or meet at the corner, and the step cuts alternate segments out of
  both along the overlap (two for a half lap, `count` fingers, 5 by default, for a finger
  joint), with the fit. Both parts are kept. A strip sketched on a board's face and
  extruded across it can make the other board: fingers follow the longer in-plane
  overlap, and cuts stop at the overlap depth so the extruded board keeps its backbone.
  `width`, `depth`, `shoulder` and `housing` don't apply to them.
- Left out, `count` is 1 (2 or 3 tabs along a long edge), `width` fills the edge less its
  shoulders, `shoulder` is 10 mm (less on a short edge), `depth` goes through for tabs and
  two thirds of the mortise part otherwise, and `fit` is 0.1 mm. `width`, `depth`,
  `shoulder` and `housing` are plain numbers (mm); `count`, `fit` and the dogbone also
  take expressions such as `'fingers'`, `'fit'` and `'cutter'`, and follow their variables.
- One step can join several tenon parts to several mortise parts, but its settings apply
  to every meeting: use a step per kind of meeting, such as rails into end boards and
  rails into a platform. A tenon part is shaped with all its copies alike.
- The feature list names it `Joint 1`, `Joint 2`, …. The report's `steps` entry has its
  `joint` settings, its `tools` (the tenon parts), `targets` (the mortise parts) and each
  slot or mortise under `cuts`; the tenon part's own `outline` grows by its tabs. A
  `joint-narrow` warning says the tabs are under three times the bit, and
  `joint-unresolved` that a tenon part's end doesn't meet a mortise part's face.
- `d.step('Joint 1').set({ style, count, width, depth, shoulder, housing, clearance,
cornerRelief, tools, targets })` changes an existing Joint; `null` puts a number back to
  its default.

To turn a Subtract that houses hand-drawn tenons into a Joint, give it a style: its tools
become the tenon parts and its targets the mortise parts, and it keeps its place, fit,
bones and folder, and keeps its tools. Then redraw each tenon part's profile as a plain
board, since the Joint draws the tenons now:

```ts
d.step('Boolean 1').set({ style: 'tabs', count: 1, shoulder: 2 });
for (const name of ['Left rail', 'Right rail']) {
  const rail = d.part(name);
  rail.profile.clear(); // the hand-drawn tenons go; variables stay
  rail.profile.rect({ at: [0, 'railBottom'], w: 'bedLength', h: 'railHeight' });
}
```

`sketch.clear()` removes everything drawn in a sketch with its dimensions, keeping where
it's drawn. A Union or Intersect can't become a Joint.

## Multiple Part Studios per project

When a job has separate independent objects milled together on one sheet (such as ornaments,
coasters, or a desk organizer kit), put each assembly in its own Part Studio tab using
`project(name, p => ...)` instead of crowding them into folders inside one studio. A single
physically joined assembly still stays in one `design(d => ...)`.

```ts
import { project } from '@wbcnc/cad-script';

export default project('Ornaments', p => {
  p.studio('Tree', d => {
    /* independent 3D assembly */
  });
  p.studio('Gift Tag', d => {
    /* separate 2D/3D object */
  });
});
```

Up to 12 studios are supported per project (`p.name(title)` sets the project title). In
follow-up edits via `sessionId`, `baseDraftId`, or `get_open_design`, preserve untouched
tabs with delta ops:

- `p.existingStudio('Gift Tag', d => { ... })` edits an existing studio in place by ID or name while leaving other studios untouched.
- `p.studio('Bell', d => { ... })` adds a new studio tab (or replaces that named tab when paired with `existingStudio`/`removeStudio`).
- `p.removeStudio('Old Tab')` removes a studio tab.

Each studio is solved and inspected independently in CAM, and `Boards` automatically nests
all milled parts from every studio onto shared sheet stock as one job.

## The toolpath summary

Each part is planned alone on a board the way the app plans it, with the default 3.175 mm
bit and settings and tabs holding it: its operations, time, CAM warnings, and anything
that would block the job. CAM's own warnings, such as material left in corners, stay in
each part's `toolpaths.warnings`. Only a blocked job, or a cut no tool fits, adds a
top-level warning. Pass `{ toolpaths: false }` to `inspectCadDocument` to skip it, or
`{ bit: 6 }` to plan with a flat bit of that diameter.

For each opening a Subtract or Joint makes from the top or through the part, `toolpaths.cornerReach` says how many
corners of the tool fitting it lie inside the part and how many the planned bit's floor
pass misses, with `short` the worst miss in mm. A miss adds `corner-unreachable`, naming
the opening and the part: the tool's square corners wouldn't seat. Blind openings cut
from the underside, and openings only a copy has, aren't checked yet.

## Comparing two STEP exports

`fingerprint` reads a STEP file and prints each solid's volume, area, bounding box, genus
(through holes) and triangle count, meshed at a fixed 0.01 mm chord error. It compares
the same part exported from two programs without either one's own data:

```sh
pnpm --silent --filter @wbcnc/cad-script fingerprint plate.step
pnpm --silent --filter @wbcnc/cad-script fingerprint --compare expected.step actual.step
```

`--compare` pairs the solids by volume and checks each pair's volume (within 0.1 %), every
bounding box coordinate (0.01 mm), genus, and how far each surface lies from the other,
from 20 000 points sampled on each (0.05 mm). It prints `equal`, the measures of each pair
and a readable `failures` list, and exits 0 when the files match, 1 when they don't and 2
on bad input (`pnpm --filter` turns every failing exit into 1; run it with
`pnpm --silent -C packages/cad-script fingerprint` to keep 2 apart). `--volume-tol`, `--bbox-tol`, `--distance-tol` and `--samples` change the
limits. The expected side can be a saved fingerprint `.json` instead; it has no surface, so
only volume, bounding box and genus are checked then.

Both files are taken as they are, in millimetres with the Top plane as XY and Z up: nothing
is aligned, so a part that sits elsewhere, or a pocket that moved, is a difference. A file
in inches is read in millimetres. `toFingerprintFrame` in `src/fingerprint/stepFingerprint.ts`
is the one place a transform would go.

## What the report doesn't cover

It never writes or prints G-code, and it doesn't say a program is safe to run. The app
plans again with your bit, material and board, and that's the program that runs.

## Saved assistant tasks

`pnpm --filter @wbcnc/cad-script tasks --list` lists the nine original trial requests
verbatim, their starting designs and independent requested outcomes, plus a stool,
a shelf described in words and a shelf from a reference drawing.

`pnpm --filter @wbcnc/cad-script tasks --replay --out test-results/saved-tasks`
rechecks the historical attempts with today's API and an eight-check repair limit.
Select one with `--task A1`. A valid CAD check does not pass a task that removes its
housings or cuts all shelves when only one was requested. Results keep human visual
and construction reviews pending instead of counting them as passes.

The exported `runCadTask` accepts model and isolated execution adapters for headless
comparisons; every repair starts from the same saved design. `tasks --compare
first/tasks.json second/tasks.json` compares saved runs by model, checks and outcomes.
See [the task fixture guide](fixtures/tasks/README.md) for the recording format,
known historical failures and review requirements. Starting designs and golden reports
live in `fixtures/designs/task-start-*`; no private or `work/` files are needed.
