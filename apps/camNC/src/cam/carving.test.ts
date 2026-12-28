import { describe, expect, it, vi } from 'vitest';
import { addLine, sketchToSvg, type CadSketch } from '@wbcnc/cad';
import lobsterUrl from './testdata/lobster-oil.ttf?url';
import { resetWebFontsForTests } from './webFonts';
import { boardRequest, edgeNote, nestBoard, reconcileBoards } from './boards';
import {
  boardCarving,
  carvingProblem,
  carvingRegion,
  flipOutlineLocal,
  itemName,
  placeItem,
  withItems,
  hasWork,
  kDefaultVBit,
  kVBits,
  newCutout,
  withCarving,
  type CarvingItemV1,
  type CarvingV1,
} from './carving';
import { inkMask, maskOutline, outlineArt } from './carvingOutline';
import { normalizeSvgForOutline } from './svgNormalize';
import { camWorker } from './camQueries';
import { createCarvingJob, modelKey } from './jobDb';
import { firstStage } from './openModelFile';
import { kDefaultPlan, toCamSettings } from './planSettings';

type Loop = { x: number; y: number }[];
const area = (loop: Loop) => loop.reduce((s, p, i) => s + p.x * loop[(i + 1) % loop.length].y - loop[(i + 1) % loop.length].x * p.y, 0) / 2;
const box = (region: Loop[]) => {
  const pts = region.flat();
  return {
    w: Math.max(...pts.map(p => p.x)) - Math.min(...pts.map(p => p.x)),
    h: Math.max(...pts.map(p => p.y)) - Math.min(...pts.map(p => p.y)),
  };
};

describe('carving outlines', () => {
  it('turn a pixel mask into a few straight lines, mm, centred, Y up', () => {
    // A 20 × 10 px block in a 40 × 20 px image, at 10 px/mm: 2 × 1 mm, its top left a quarter in.
    const w = 40,
      h = 20;
    const ink = new Uint8Array(w * h);
    for (let y = 5; y < 15; y++) for (let x = 10; x < 30; x++) ink[y * w + x] = 1;
    const [loop, ...rest] = maskOutline(ink, w, h, 10);
    expect(rest).toEqual([]);
    expect(loop).toHaveLength(4);
    expect(Math.abs(area(loop))).toBeCloseTo(2);
    expect(box([loop])).toEqual({ w: 2, h: 1 });
  });

  it('draw lettering at the height asked for, with the hole of an O as a hole', async () => {
    const { region, height } = await outlineArt({ kind: 'text', text: 'O', font: 'sans' }, 40);
    expect(height).toBe(40);
    expect(box(region).h).toBeGreaterThan(39.5);
    expect(box(region).h).toBeLessThan(40.5);
    expect(region).toHaveLength(2);
    // One loop each way round: the inside of the O stays uncut.
    expect(Math.sign(area(region[0]))).not.toBe(Math.sign(area(region[1])));
  });

  it('draws the loaded web face at the requested height, with its own glyph proportions', async () => {
    const data = await (await fetch(lobsterUrl)).arrayBuffer();
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async input =>
          new Response(
            String(input).includes('googleapis')
              ? '/* latin */ @font-face { src: url(https://fonts.gstatic.com/lobster.ttf); unicode-range: U+0000-00FF; }'
              : data
          )
      );
    try {
      const web = await outlineArt({ kind: 'text', text: 'O', font: { family: 'Lobster', weight: 400 } }, 40);
      const sans = await outlineArt({ kind: 'text', text: 'O', font: 'sans' }, 40);
      // Lobster’s O has an open gap: its white centre connects to the outside.
      expect(web.region).toHaveLength(1);
      // Canvas bounds are rasterized at 100px and vary slightly between platforms.
      const expectedWidth = (40 * 640) / 756;
      expect(Math.abs(web.width - expectedWidth) / expectedWidth).toBeLessThan(0.03);
      expect(box(web.region).h).toBeGreaterThan(39.5);
      expect(box(web.region).h).toBeLessThan(40.5);
      expect(Math.abs(box(web.region).w - box(sans.region).w)).toBeGreaterThan(1);
    } finally {
      fetcher.mockRestore();
      resetWebFontsForTests();
    }
  });

  it('draw an SVG’s filled shapes at its own proportions', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10" viewBox="0 0 20 10"><rect width="20" height="10"/></svg>';
    const { region, width } = await outlineArt({ kind: 'svg', svg, fileName: 'bar.svg' }, 10);
    expect(width).toBeCloseTo(20);
    expect(Math.abs(region.reduce((s, l) => s + area(l), 0))).toBeCloseTo(200, -1);
  });

  it.each([
    ['viewBox only', 'viewBox="0 0 200 100"', 100],
    ['physical units', 'width="50mm" height="25mm" viewBox="0 0 50 25"', 25],
    ['percentage units', 'width="100%" height="100%" viewBox="0 0 200 100"', 100],
    ['numeric dimensions', 'width="200" height="100"', 100],
    ['only width and a viewBox', 'width="300" viewBox="0 0 200 100"', 100],
    ['only height and a viewBox', 'height="300" viewBox="0 0 200 100"', 100],
  ])('draws a half-filled SVG with %s at the requested proportions', async (_, attributes, size) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}><rect width="${size}" height="${size}"/></svg>`;
    const { region, width, height } = await outlineArt({ kind: 'svg', svg, fileName: 'half.svg' }, 20);
    expect(width).toBeCloseTo(40);
    expect(height).toBe(20);
    expect(region).toHaveLength(1);
    expect(box(region).w).toBeCloseTo(20, 1);
    expect(box(region).h).toBeCloseTo(20, 1);
  });

  it.each([
    ['50mm', '25mm', (25 * 96) / 25.4],
    ['5cm', '2.5cm', (25 * 96) / 25.4],
    ['2in', '1in', 96],
    ['144pt', '72pt', 96],
    ['12pc', '6pc', 96],
    ['200Q', '100Q', (25 * 96) / 25.4],
    ['192px', '96px', 96],
  ])('keeps user coordinates in pixels for an SVG sized %s by %s without a viewBox', async (sourceWidth, sourceHeight, sourceHeightPx) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${sourceWidth}" height="${sourceHeight}"><rect x="100" y="20" width="50" height="50"/></svg>`;
    const { region, width, height } = await outlineArt({ kind: 'svg', svg, fileName: 'physical.svg' }, 20);
    expect(width).toBeCloseTo(40);
    expect(height).toBe(20);
    expect(region).toHaveLength(1);
    const expectedSize = (50 / sourceHeightPx) * 20;
    expect(box(region).w).toBeCloseTo(expectedSize, 0);
    expect(box(region).h).toBeCloseTo(expectedSize, 0);
  });

  it('preserves an explicit viewport that stretches a viewBox circle into an ellipse', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 100 100" preserveAspectRatio="none"><circle cx="50" cy="50" r="40"/></svg>';
    const { region, width } = await outlineArt({ kind: 'svg', svg, fileName: 'ellipse.svg' }, 20);
    expect(width).toBeCloseTo(40);
    expect(region).toHaveLength(1);
    expect(box(region).w).toBeCloseTo(32, 1);
    expect(box(region).h).toBeCloseTo(16, 1);
  });

  it.each([
    'width="100%" height="50%"',
    'width="200"',
    'width="20em" height="10em"',
    'width="20pxjunk" height="10px"',
    'width="0" height="10"',
  ])('rejects an SVG without a usable viewport or viewBox: %s', async attributes => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}><rect width="10" height="10"/></svg>`;
    await expect(outlineArt({ kind: 'svg', svg, fileName: 'invalid-size.svg' }, 10)).rejects.toThrow(/could not be read/);
  });

  it('rejects a file whose root is not SVG', async () => {
    await expect(outlineArt({ kind: 'svg', svg: '<html/>', fileName: 'x.svg' }, 10)).rejects.toThrow(/not an SVG/);
  });

  it('say why an SVG cannot be read', async () => {
    await expect(outlineArt({ kind: 'svg', svg: '<not svg', fileName: 'x.svg' }, 10)).rejects.toThrow(/could not be read/);
  });

  it('matches grayscale ink thresholds and captures saturated colors in inkMask', () => {
    const rgba = (...pixels: [number, number, number, number][]) => new Uint8ClampedArray(pixels.flat());
    // Grayscale parity: dark gray (100) is ink, light gray (200) and faint paper (240) are background; 127 vs 128 boundary.
    const gray = inkMask(
      rgba([100, 100, 100, 255], [200, 200, 200, 255], [240, 240, 240, 255], [127, 127, 127, 255], [128, 128, 128, 255], [0, 0, 0, 120]),
      6,
      1
    );
    expect(Array.from(gray)).toEqual([1, 0, 0, 1, 0, 0]);

    // Saturated colors (#ffff00 yellow, #00ffff cyan, #ff6600 orange, #ff0000 red) all score ink, white does not.
    const colored = inkMask(rgba([255, 255, 0, 255], [0, 255, 255, 255], [255, 102, 0, 255], [255, 0, 0, 255], [255, 255, 255, 255]), 5, 1);
    expect(Array.from(colored)).toEqual([1, 1, 1, 1, 0]);
  });

  it('recovers light-on-transparent silhouettes only when allowAlphaFallback is set and transparent pixels exist', () => {
    const rgba = (...pixels: [number, number, number, number][]) => new Uint8ClampedArray(pixels.flat());
    const whiteOnTransparent = rgba([255, 255, 255, 0], [255, 255, 255, 255], [250, 250, 250, 255], [0, 0, 0, 0]);
    expect(Array.from(inkMask(whiteOnTransparent, 4, 1))).toEqual([0, 0, 0, 0]);
    expect(Array.from(inkMask(whiteOnTransparent, 4, 1, { allowAlphaFallback: true }))).toEqual([0, 1, 1, 0]);

    // Solid opaque white canvas has no transparent pixels, so alpha fallback must leave it empty.
    const solidWhite = rgba([255, 255, 255, 255], [255, 255, 255, 255], [250, 250, 250, 255], [245, 245, 245, 255]);
    expect(Array.from(inkMask(solidWhite, 4, 1, { allowAlphaFallback: true }))).toEqual([0, 0, 0, 0]);
  });

  it('traces saturated colored SVGs and white-on-transparent SVGs while leaving solid white SVGs empty', async () => {
    const cyan =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="20" y="20" width="60" height="60" fill="#00e5ff"/></svg>';
    const cyanOutline = await outlineArt({ kind: 'svg', svg: cyan, fileName: 'cyan.svg' }, 20);
    expect(cyanOutline.width).toBeCloseTo(20);
    expect(cyanOutline.height).toBe(20);
    expect(cyanOutline.region).toHaveLength(1);
    expect(box(cyanOutline.region).w).toBeCloseTo(12, 1);
    expect(box(cyanOutline.region).h).toBeCloseTo(12, 1);

    const yellow =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="10" y="10" width="80" height="40" fill="#ffff00"/></svg>';
    const yellowOutline = await outlineArt({ kind: 'svg', svg: yellow, fileName: 'yellow.svg' }, 20);
    expect(yellowOutline.region).toHaveLength(1);
    expect(box(yellowOutline.region).w).toBeCloseTo(16, 1);
    expect(box(yellowOutline.region).h).toBeCloseTo(8, 1);

    const whiteOnTransparent =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="20" y="20" width="60" height="60" fill="#ffffff"/></svg>';
    const whiteOutline = await outlineArt({ kind: 'svg', svg: whiteOnTransparent, fileName: 'white.svg' }, 20);
    expect(whiteOutline.region).toHaveLength(1);
    expect(box(whiteOutline.region).w).toBeCloseTo(12, 1);
    expect(box(whiteOutline.region).h).toBeCloseTo(12, 1);

    const solidWhite = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#fff"/></svg>';
    const emptyOutline = await outlineArt({ kind: 'svg', svg: solidWhite, fileName: 'blank.svg' }, 20);
    expect(emptyOutline).toEqual({ region: [], width: 20, height: 20 });
  });

  it('traces camNC sketchToSvg round-trip exports with 0.25mm strokes', async () => {
    let sketch: CadSketch = { id: 's', entities: [], constraints: [] };
    sketch = addLine(sketch, { x1: 0, y1: 0, x2: 150, y2: 0 });
    sketch = addLine(sketch, { x1: 150, y1: 0, x2: 150, y2: 100 });
    sketch = addLine(sketch, { x1: 150, y1: 100, x2: 0, y2: 100 });
    sketch = addLine(sketch, { x1: 0, y1: 100, x2: 0, y2: 0 });
    const svg = sketchToSvg(sketch);
    expect(svg).toContain('stroke-width="0.25"');

    const outlined = await outlineArt({ kind: 'svg', svg, fileName: 'sketch.svg' }, 40);
    expect(outlined.height).toBe(40);
    expect(outlined.width).toBeCloseTo(60, 0);
    expect(outlined.region).toHaveLength(2);
    expect(box(outlined.region).w).toBeCloseTo(60, 0);
    expect(box(outlined.region).h).toBeCloseTo(40, 0);
  });

  it.each([
    [
      'hairline 0.1',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="10" y="10" width="80" height="80" fill="none" stroke="#000" stroke-width="0.1"/></svg>',
    ],
    [
      'vector-effect non-scaling-stroke attribute & style',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="10" y="10" width="80" height="80" fill="none" stroke="#000" stroke-width="0.2" vector-effect="non-scaling-stroke"/></svg>',
    ],
    [
      'style tag rule without trailing semicolon',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><style>.line{fill:none;stroke:#000;stroke-width:0.2}</style><rect class="line" x="10" y="10" width="80" height="80"/></svg>',
    ],
    [
      'style tag with comments and missing stroke-width without trailing semicolon',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><style>/* .ignored{stroke-width:0.01} */ .line{fill:none;stroke:#000}</style><rect class="line" x="100" y="100" width="800" height="800"/></svg>',
    ],
    [
      'default stroke-width on large viewBox 2000x2000',
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 2000"><rect x="200" y="200" width="1600" height="1600" fill="none" stroke="#000"/></svg>',
    ],
  ])('traces thin-stroke SVGs (%s) into continuous closed regions', async (_, svg) => {
    const outlined = await outlineArt({ kind: 'svg', svg, fileName: 'hairline.svg' }, 30);
    expect(outlined.height).toBe(30);
    expect(outlined.width).toBeCloseTo(30, 1);
    expect(outlined.region).toHaveLength(2);
    expect(box(outlined.region).w).toBeCloseTo(24, 0);
    expect(box(outlined.region).h).toBeCloseTo(24, 0);
  });

  it('strips root inline CSS sizing so requested outline height wins while preserving non-sizing styles', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" style="width: 12px; height: 12px; max-width: 100%; fill: #000">' +
      '<rect x="10" y="10" width="80" height="80"/></svg>';
    const outlined = await outlineArt({ kind: 'svg', svg, fileName: 'styled-root.svg' }, 40);
    expect(outlined.width).toBeCloseTo(40, 1);
    expect(outlined.height).toBe(40);
    expect(outlined.region).toHaveLength(1);
    expect(box(outlined.region).w).toBeCloseTo(32, 0);
    expect(box(outlined.region).h).toBeCloseTo(32, 0);
  });

  it('leaves thick strokes, percentage widths, zero/invisible strokes, and filled shapes invariant', async () => {
    const thick =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect x="20" y="20" width="60" height="60" fill="none" stroke="#000" stroke-width="10"/></svg>';
    const thickOutline = await outlineArt({ kind: 'svg', svg: thick, fileName: 'thick.svg' }, 20);
    expect(thickOutline.region).toHaveLength(2);
    expect(box(thickOutline.region).w).toBeCloseTo(14, 1);
    expect(box(thickOutline.region).h).toBeCloseTo(14, 1);

    const invisible =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000">' +
      '<rect x="100" y="100" width="200" height="200" fill="none" stroke="#000" stroke-opacity="0"/>' +
      '<rect x="400" y="100" width="200" height="200" fill="none" stroke="rgba(0, 0, 0, 0)"/>' +
      '<rect x="700" y="100" width="200" height="200" fill="none" stroke="rgb(0 0 0 / 0)"/>' +
      '</svg>';
    const invisibleOutline = await outlineArt({ kind: 'svg', svg: invisible, fileName: 'invisible.svg' }, 30);
    expect(invisibleOutline.region).toEqual([]);

    const doc = new DOMParser().parseFromString(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2000 2000" style="width:12px;max-height:50%;color:#111">' +
        '<style>/* .c{stroke-width:0.1} */ .a{stroke:#000} .b{stroke:hsla(0,0%,0%,0)} .pct{stroke:#000;stroke-width:5%}</style>' +
        '<path id="thick" stroke="#000" stroke-width="20" d="M0 0H100"/>' +
        '<path id="pct" stroke="#000" stroke-width="2%" d="M0 0H100"/>' +
        '<path id="zero" stroke="#000" stroke-width="0" d="M0 0H100"/>' +
        '<path id="mm" stroke="#000" stroke-width="0.1mm" d="M0 0H100"/>' +
        '<path id="ve" style="stroke:#000;vector-effect:non-scaling-stroke" d="M0 0H100"/>' +
        '</svg>',
      'image/svg+xml'
    );
    const root = doc.documentElement;
    normalizeSvgForOutline(root, 200, 200, 2000, 2000);
    expect(root.getAttribute('style')).toBe('color:#111');
    expect(root.querySelector('#thick')?.getAttribute('stroke-width')).toBe('20');
    expect(root.querySelector('#pct')?.getAttribute('stroke-width')).toBe('2%');
    expect(root.querySelector('#zero')?.getAttribute('stroke-width')).toBe('0');
    expect(Number(root.querySelector('#mm')?.getAttribute('stroke-width'))).toBeCloseTo(16, 4);
    expect(root.querySelector('#ve')?.getAttribute('style')).toBe('stroke:#000');
    expect(Number(root.querySelector('#ve')?.getAttribute('stroke-width'))).toBeCloseTo(16, 4);
    const css = root.querySelector('style')?.textContent ?? '';
    expect(css).toContain('.a{stroke:#000;stroke-width:16px;}');
    expect(css).toContain('.b{stroke:hsla(0,0%,0%,0)}');
    expect(css).toContain('.pct{stroke:#000;stroke-width:5%}');
    expect(css).not.toContain('.c{stroke-width:16px');
  });
});

describe('a carving job', () => {
  it('offers 60° and 90° V-bits at ⌀4, ⌀6 and ⌀8 with stable tool numbers', () => {
    expect(kVBits.map(({ number, angle, diameter, feed, plungeFeed }) => [number, angle, diameter, feed, plungeFeed])).toEqual([
      [16, 60, 4, 800, 200],
      [14, 60, 6, 1000, 250],
      [13, 60, 8, 1000, 250],
      [15, 90, 4, 1000, 250],
      [11, 90, 6, 1200, 300],
      [12, 90, 8, 1200, 300],
    ]);
    for (const bit of kVBits) {
      expect(bit).toMatchObject({ shape: 'v', rpm: 18000, name: `${bit.angle}° V-bit ⌀${bit.diameter}` });
    }
  });

  it('starts with lettering on a fixed board, opens on Carve, and has no model file', async () => {
    const job = await createCarvingJob(undefined, { lettering: 'Welcome' });
    expect(job.carving?.region.length).toBeGreaterThan(0);
    expect(job.carving?.vBit).toEqual(kDefaultVBit);
    expect(kDefaultVBit).toMatchObject({ number: 14, shape: 'v', angle: 60, diameter: 6 });
    expect(job.boards?.[0].size).toEqual({ fit: false, w: 300, h: 140 });
    expect(modelKey(job)).toBe(`${job.id}:carving`);
    expect(firstStage(job)).toBe('/cam/$jobId/carve');
  });

  it('says what keeps it from being planned', () => {
    const carving = { items: [{ art: { kind: 'text', text: ' ', font: 'sans' } }], region: [] } as unknown as CarvingV1;
    expect(carvingProblem({ ...carving, items: [] }, { thickness: 18 })).toBe('Add text or an SVG to carve.');
    expect(carvingProblem(carving, { thickness: 18 })).toMatch(/Type something/);
    expect(
      carvingProblem({ ...carving, items: [{ ...carving.items[0], art: { kind: 'text', text: 'A', font: 'sans' } }] }, { thickness: 18 })
    ).toMatch(/no filled shapes/);
  });

  it('clears flat bottoms with the job’s flat bit only when asked', async () => {
    const job = await createCarvingJob(undefined, { lettering: 'Welcome' });
    expect(boardCarving(job.carving!, kDefaultPlan).clearTool).toEqual(kDefaultPlan.bit);
    expect(boardCarving({ ...job.carving!, clearWithFlat: false }, kDefaultPlan).clearTool).toBeUndefined();
  });

  it('plans its board in the worker: V-carving, with nothing unsafe', async () => {
    const job = await createCarvingJob(undefined, { lettering: 'Welcome' });
    const [board] = reconcileBoards(job.boards, [], 'oak');
    const nest = nestBoard(board, [], kDefaultPlan.bit.diameter);
    const request = withCarving(boardRequest(board, nest, []), job);
    expect(request.parts).toEqual([]);
    expect(hasWork(request)).toBe(true);
    expect(hasWork(boardRequest(board, nest, []))).toBe(false);
    const plan = await camWorker().generateBoard(modelKey(job), request, toCamSettings(kDefaultPlan, 'oak'), { perPart: false });
    expect(plan.safety).toEqual([]);
    expect(plan.ops.some(op => op.kind === 'vcarve' && op.tool.shape === 'v')).toBe(true);
    expect(plan.programs.at(-1)).toMatchObject({ tool: kDefaultVBit.number, name: kDefaultVBit.name });
    expect(plan.gcode).toMatch(/TAPER=30deg/);
    // Its board has no outlines: no note about cuts past its edge.
    expect(edgeNote(board, nest, kDefaultPlan.bit.diameter)).toBeNull();
  }, 60_000);
});

const rectangle = (x0: number, y0: number, x1: number, y1: number): Loop => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];
const item = (over: Partial<CarvingItemV1> = {}): CarvingItemV1 => ({
  id: 'text',
  art: { kind: 'text', text: 'Hi', font: 'serif' },
  height: 10,
  x: 20,
  y: 30,
  rotation: 0,
  outline: [rectangle(-10, -5, 10, 5)],
  ...over,
});

describe('carving items', () => {
  it('rotates about the origin before placing, without changing the saved outline', () => {
    const original = item({ rotation: 90 });
    const placed = placeItem(original);
    expect(placed[0][0].x).toBeCloseTo(25);
    expect(placed[0][0].y).toBeCloseTo(20);
    expect(box(placed)).toEqual({ w: 10, h: 20 });
    expect(original.outline).toEqual([rectangle(-10, -5, 10, 5)]);
    expect(itemName(original)).toBe('"Hi"');
    expect(itemName(item({ art: { kind: 'svg', svg: '', fileName: 'logo.svg' } }))).toBe('logo.svg');
  });

  it('mirrors local outlines with flipOutlineLocal while preserving CCW/CW winding across odd and even flips', () => {
    // Asymmetric L-shape outer loop (CCW, positive area) with a CW hole (negative area).
    const outer: Loop = [
      { x: -10, y: -5 },
      { x: 10, y: -5 },
      { x: 10, y: 0 },
      { x: 0, y: 0 },
      { x: 0, y: 15 },
      { x: -10, y: 15 },
    ];
    const hole: Loop = [
      { x: -8, y: -3 },
      { x: -8, y: 3 },
      { x: -2, y: 3 },
      { x: -2, y: -3 },
    ];
    expect(area(outer)).toBeGreaterThan(0);
    expect(area(hole)).toBeLessThan(0);

    for (const [fx, fy] of [
      [false, false],
      [true, false],
      [false, true],
      [true, true],
    ] as const) {
      const flipped = flipOutlineLocal([outer, hole], fx, fy);
      expect(area(flipped[0])).toBeCloseTo(area(outer));
      expect(area(flipped[1])).toBeCloseTo(area(hole));
      const b = box(flipped);
      expect(b.w).toBeCloseTo(20);
      expect(b.h).toBeCloseTo(20);
    }

    // Odd flip mirrors coordinates before rotation and translation in placeItem.
    const placed = placeItem(item({ x: 50, y: 60, rotation: 0, flipX: true, outline: [outer, hole] }));
    const xs = placed[0].map(p => p.x);
    expect(Math.min(...xs)).toBeCloseTo(40);
    expect(Math.max(...xs)).toBeCloseTo(60);
    // The tall stem (originally x in [-10, 0]) is now on the right (x in [50, 60]).
    const topPts = placed[0].filter(p => p.y > 65);
    expect(topPts.every(p => p.x >= 50 - 1e-6)).toBe(true);
    expect(carvingRegion([item({ x: 50, y: 60, flipX: true, outline: [outer, hole] })])).toHaveLength(2);
  });

  it('merges overlaps with NonZero winding and preserves holes', () => {
    const ring = item({ x: 0, y: 0, outline: [rectangle(-10, -10, 10, 10), rectangle(-5, -5, 5, 5).reverse()] });
    expect(carvingRegion([ring])).toHaveLength(2);
    expect(carvingRegion([ring]).reduce((sum, loop) => sum + area(loop), 0)).toBeCloseTo(300);
    const union = carvingRegion([item(), item({ id: 'svg', x: 30 })]);
    expect(union).toHaveLength(1);
    expect(union.reduce((sum, loop) => sum + area(loop), 0)).toBeCloseTo(300);
    expect(carvingRegion([])).toEqual([]);
  });

  it('plans text and SVG together as one carving with their union', async () => {
    const job = await createCarvingJob(undefined, { lettering: 'Welcome' });
    const items = [item(), item({ id: 'svg', x: 100, art: { kind: 'svg', svg: '', fileName: 'logo.svg' } })];
    const carving = withItems(job.carving!, items);
    const [board] = job.boards!;
    const request = withCarving(boardRequest(board, nestBoard(board, [], kDefaultPlan.bit.diameter), []), { ...job, carving });
    expect(carving.region).toEqual(carvingRegion(items));
    expect(carving.region).toHaveLength(2);
    expect(request.carvings).toEqual([{ ...boardCarving(carving, kDefaultPlan), name: '2 items', region: carving.region }]);
    expect(boardCarving(withItems(carving, [items[0]]), kDefaultPlan).name).toBe('"Hi"');
  });
});

describe('a carving cut out of its board', () => {
  it('plans the silhouette as cutouts, held as asked, with each placed tab on its own piece', async () => {
    const job = await createCarvingJob(undefined, { lettering: 'Welcome' });
    // Two pieces too far apart to join.
    const items = [item({ x: 40, y: 70 }), item({ id: 'far', x: 220, y: 70 })];
    const [board] = job.boards!;
    const request = (cutout: CarvingV1['cutout']) =>
      withCarving(boardRequest(board, nestBoard(board, [], kDefaultPlan.bit.diameter), []), {
        ...job,
        carving: { ...withItems(job.carving!, items), cutout },
      });
    expect(request(undefined).cutouts).toBeUndefined();
    expect(newCutout(true).hold).toBe('skin');
    expect(newCutout(false).hold).toBe('tabs');
    const skin = request(newCutout(true));
    expect(skin.holdDown).toBe(board.taped ? 'fixture-tape' : 'skin');
    expect(skin.cutouts?.map(c => c.name)).toEqual(['Cutout 1', 'Cutout 2']);
    const tabs = request({
      ...newCutout(false),
      tabsAt: [
        { x: 24, y: 70 },
        { x: 236, y: 70 },
        { x: 236, y: 60 },
      ],
    });
    expect(tabs.holdDown).toBe('tabs');
    expect(tabs.cutouts?.map(c => c.tabsAt?.length).sort()).toEqual([1, 2]);
  });

  it('carries placed tabs with the piece they are on when it is moved, turned or sized', async () => {
    const job = await createCarvingJob(undefined, { lettering: 'Welcome' });
    const near = item({ x: 40, y: 70 }),
      far = item({ id: 'far', x: 220, y: 70 });
    // A tab 6 mm right of each piece, and one above the near one.
    const tabsAt = [
      { x: 56, y: 70 },
      { x: 40, y: 81 },
      { x: 236, y: 70 },
    ];
    const carving = { ...withItems(job.carving!, [near, far]), cutout: { ...newCutout(false), tabsAt } };
    // Moved: its two tabs move with it, the other piece's stays.
    expect(withItems(carving, [{ ...near, x: 60, y: 50 }, far]).cutout?.tabsAt).toEqual([
      { x: 76, y: 50 },
      { x: 60, y: 61 },
      { x: 236, y: 70 },
    ]);
    // Turned a quarter about its centre, and doubled in size.
    const turned = withItems(carving, [
      { ...near, rotation: 90, height: 20, outline: near.outline.map(l => l.map(p => ({ x: p.x * 2, y: p.y * 2 }))) },
      far,
    ]);
    const [right, above] = turned.cutout!.tabsAt!;
    expect(right.x).toBeCloseTo(40);
    expect(right.y).toBeCloseTo(102);
    expect(above.x).toBeCloseTo(18);
    expect(above.y).toBeCloseTo(70);
    // Changes that don't move the artwork keep the tabs as they are.
    expect(withItems(carving, [near, far, item({ id: 'new', x: 150 })]).cutout?.tabsAt).toBe(tabsAt);
    expect(withItems(carving, [far]).cutout?.tabsAt).toBe(tabsAt);
  });
});
