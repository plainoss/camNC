import { cadLengthUnitMm, formatExportNumber, isJoinedBody, type CadDocument, type CadLengthUnit } from '@wbcnc/cad';
import { Matrix4 } from 'three';
import { assemblyModel, instanceKey, type AssemblyInstance } from '../assemblyModel';
import { isBlankDesign } from '../studioParts';

export interface StudioPart2dResult {
  text: string;
  parts: string[];
  problems: { name: string; message: string }[];
}

type Pt = { x: number; y: number };
type Part2dLayers = {
  outlines: Pt[][];
  holes: Pt[][];
  pockets: Pt[][];
  undersidePockets: Pt[][];
};

const insUnits: Record<CadLengthUnit, number> = { mm: 4, cm: 5, m: 6, in: 1, ft: 2 };
const svgSize: Record<CadLengthUnit, { unit: string; factor: number }> = {
  mm: { unit: 'mm', factor: 1 },
  cm: { unit: 'cm', factor: 1 },
  m: { unit: 'cm', factor: 100 },
  in: { unit: 'in', factor: 1 },
  ft: { unit: 'in', factor: 12 },
};
const STROKE = 0.25;

/**
 * Evaluated 2D cut contours (outer outline, through-holes, pockets, underside pockets) for one flat part or copy in
 * its laid-flat cut plane, as DXF or SVG. Refuses slanted, revolved, solid-kernel, or non-coplanar joined parts.
 */
export function studioPart2d(
  document: CadDocument,
  options: {
    only: Pick<AssemblyInstance, 'partId' | 'copyId'>;
    format: 'dxf' | 'svg';
    unit?: CadLengthUnit;
    includePockets?: boolean;
  }
): StudioPart2dResult {
  const model = assemblyModel(document);
  const blank = isBlankDesign(document);
  const byId = new Map(document.parts.map(part => [part.id, part]));
  const owner = (instance: AssemblyInstance) => {
    let part = byId.get(instance.partId);
    for (let guard = 0; part && isJoinedBody(document, part) && guard < document.parts.length; guard++) part = byId.get(part.addTo!);
    return { partId: part?.id ?? instance.partId, copyId: instance.copyId };
  };
  const problems: StudioPart2dResult['problems'] = model.problems
    .filter(() => !blank)
    .filter(problem => owner({ partId: problem.partId, name: problem.name }).partId === options.only.partId)
    .map(({ name, message }) => ({ name, message }));

  const targetKey = instanceKey(options.only);
  const matching: number[] = [];
  model.instances.forEach((instance, i) => {
    if (instanceKey(owner(instance)) === targetKey) matching.push(i);
  });
  if (!matching.length) return { text: '', parts: [], problems };

  for (const i of matching) {
    const { entry } = model.solids[i]!;
    if (entry.slant || entry.solid || entry.features.slopedArea > 0 || !entry.features.outlines.length) {
      problems.push({
        name: model.instances[i]!.name,
        message: 'Slanted or revolved parts can’t be exported as a 2D cut profile. Choose STEP or STL instead.',
      });
      return { text: '', parts: [], problems };
    }
  }

  const primaryIdx = matching.find(i => instanceKey(model.instances[i]!) === targetKey) ?? matching[0]!;
  const primaryName = model.instances[primaryIdx]!.name;
  const primaryThickness = model.solids[primaryIdx]!.entry.part.thickness;
  const toAssembly = (i: number) => {
    const { flat } = model.solids[i]!;
    const own = flat ? new Matrix4().fromArray(flat).invert() : new Matrix4();
    return new Matrix4().fromArray(model.meshes[i]!.flat!).invert().multiply(own);
  };
  const fromAssemblyToPrimary = toAssembly(primaryIdx).clone().invert();
  const includePockets = options.includePockets ?? true;
  const layers: Part2dLayers = { outlines: [], holes: [], pockets: [], undersidePockets: [] };

  for (const i of matching) {
    const { entry, below } = model.solids[i]!;
    const rel = i === primaryIdx ? new Matrix4() : fromAssemblyToPrimary.clone().multiply(toAssembly(i));
    if (i !== primaryIdx) {
      const nz = rel.elements[10]!;
      const z0 = rel.elements[14]!;
      const z1 = z0 + nz * entry.part.thickness;
      if (Math.abs(nz) < 1 - 1e-4 || Math.abs(Math.min(z0, z1)) > 1e-2 || Math.abs(Math.max(z0, z1) - primaryThickness) > 1e-2) {
        problems.push({
          name: model.instances[i]!.name,
          message: 'Parts with joined geometry out of the cut plane can’t be exported as a 2D cut profile. Choose STEP or STL instead.',
        });
        return { text: '', parts: [], problems };
      }
    }
    const mapPoint = (p: Pt): Pt =>
      i === primaryIdx
        ? p
        : {
            x: rel.elements[0]! * p.x + rel.elements[4]! * p.y + rel.elements[12]!,
            y: rel.elements[1]! * p.x + rel.elements[5]! * p.y + rel.elements[13]!,
          };
    const mapLoops = (loops: readonly (readonly Pt[])[]) => loops.map(loop => loop.map(mapPoint));
    layers.outlines.push(...mapLoops(entry.features.outlines));
    layers.holes.push(...mapLoops(entry.features.throughHoles));
    if (includePockets) {
      const flipped = i !== primaryIdx && rel.elements[10]! < 0;
      const topPockets = entry.features.pockets.flatMap(pocket => mapLoops(pocket.strictRegion));
      const botPockets = (below?.pockets ?? []).flatMap(pocket => mapLoops(pocket.strictRegion));
      layers.pockets.push(...(flipped ? botPockets : topPockets));
      layers.undersidePockets.push(...(flipped ? topPockets : botPockets));
    }
  }

  const unit = options.unit ?? 'mm';
  const text = options.format === 'dxf' ? part2dToDxf(layers, unit) : part2dToSvg(layers, unit);
  return { text, parts: [primaryName], problems };
}

function stripClosingPoint(loop: readonly Pt[]): readonly Pt[] {
  if (loop.length < 3) return loop;
  const first = loop[0]!,
    last = loop.at(-1)!;
  return Math.hypot(first.x - last.x, first.y - last.y) < 1e-9 ? loop.slice(0, -1) : loop;
}

function part2dToDxf(layers: Part2dLayers, unit: CadLengthUnit): string {
  const scale = 1 / cadLengthUnitMm[unit];
  const length = (value: number) => formatExportNumber(value * scale);
  let nextHandle = 1;
  const handle = () => (nextHandle++).toString(16).toUpperCase();
  const h = {
    vportTable: handle(),
    vport: handle(),
    ltypeTable: handle(),
    byBlock: handle(),
    byLayer: handle(),
    continuous: handle(),
    layerTable: handle(),
    layer0: handle(),
    outlineLayer: handle(),
    holesLayer: handle(),
    pocketsLayer: handle(),
    undersideLayer: handle(),
    styleTable: handle(),
    style: handle(),
    viewTable: handle(),
    ucsTable: handle(),
    appidTable: handle(),
    appid: handle(),
    dimstyleTable: handle(),
    dimstyle: handle(),
    blockRecordTable: handle(),
    modelRecord: handle(),
    paperRecord: handle(),
    modelBlock: handle(),
    modelBlockEnd: handle(),
    paperBlock: handle(),
    paperBlockEnd: handle(),
    rootDictionary: handle(),
    groupDictionary: handle(),
  };

  const entities: string[] = [];
  for (const [layer, loops] of [
    ['OUTLINE', layers.outlines],
    ['HOLES', layers.holes],
    ['POCKETS', layers.pockets],
    ['UNDERSIDE_POCKETS', layers.undersidePockets],
  ] as const) {
    for (const raw of loops) {
      const list = stripClosingPoint(raw);
      if (list.length < 3) continue;
      entities.push(
        `0\nLWPOLYLINE\n5\n${handle()}\n330\n${h.modelRecord}\n100\nAcDbEntity\n8\n${layer}\n100\nAcDbPolyline\n90\n${list.length}\n70\n1\n43\n0`,
        ...list.map(p => `10\n${length(p.x)}\n20\n${length(p.y)}`)
      );
    }
  }

  const table = (name: string, own: string, count: number, body: string, subclass?: string) =>
    `0\nTABLE\n2\n${name}\n5\n${own}\n330\n0\n100\nAcDbSymbolTable\n70\n${count}${subclass ? `\n100\n${subclass}` : ''}${body ? `\n${body}` : ''}\n0\nENDTAB`;
  const rec = (type: string, own: string, owner: string, sub: string, name: string) =>
    `0\n${type}\n5\n${own}\n330\n${owner}\n100\nAcDbSymbolTableRecord\n100\n${sub}\n2\n${name}\n70\n0`;
  const ltypes = [
    [h.byBlock, 'ByBlock', ''],
    [h.byLayer, 'ByLayer', ''],
    [h.continuous, 'Continuous', 'Solid line'],
  ]
    .map(([own, name, desc]) => `${rec('LTYPE', own, h.ltypeTable, 'AcDbLinetypeTableRecord', name)}\n3\n${desc}\n72\n65\n73\n0\n40\n0`)
    .join('\n');
  const layerRecs = (
    [
      [h.layer0, '0', 7],
      [h.outlineLayer, 'OUTLINE', 7],
      [h.holesLayer, 'HOLES', 4],
      [h.pocketsLayer, 'POCKETS', 2],
      [h.undersideLayer, 'UNDERSIDE_POCKETS', 6],
    ] as const
  )
    .map(([own, name, color]) => `${rec('LAYER', own, h.layerTable, 'AcDbLayerTableRecord', name)}\n62\n${color}\n6\nContinuous`)
    .join('\n');
  const blockRecs = [
    [h.modelRecord, '*Model_Space'],
    [h.paperRecord, '*Paper_Space'],
  ]
    .map(
      ([own, name]) =>
        `0\nBLOCK_RECORD\n5\n${own}\n330\n${h.blockRecordTable}\n100\nAcDbSymbolTableRecord\n100\nAcDbBlockTableRecord\n2\n${name}`
    )
    .join('\n');
  const blocks = [
    [h.modelBlock, h.modelBlockEnd, h.modelRecord, '*Model_Space'],
    [h.paperBlock, h.paperBlockEnd, h.paperRecord, '*Paper_Space'],
  ]
    .map(
      ([begin, end, own, name]) =>
        `0\nBLOCK\n5\n${begin}\n330\n${own}\n100\nAcDbEntity\n8\n0\n100\nAcDbBlockBegin\n2\n${name}\n70\n0\n10\n0\n20\n0\n30\n0\n3\n${name}\n1\n\n` +
        `0\nENDBLK\n5\n${end}\n330\n${own}\n100\nAcDbEntity\n8\n0\n100\nAcDbBlockEnd`
    )
    .join('\n');

  const seed = nextHandle.toString(16).toUpperCase();
  const sections = [
    `0\nSECTION\n2\nHEADER\n9\n$ACADVER\n1\nAC1015\n9\n$HANDSEED\n5\n${seed}\n9\n$INSUNITS\n70\n${insUnits[unit]}\n9\n$MEASUREMENT\n70\n${unit === 'in' || unit === 'ft' ? 0 : 1}\n0\nENDSEC`,
    `0\nSECTION\n2\nCLASSES\n0\nENDSEC`,
    [
      `0\nSECTION\n2\nTABLES`,
      table(
        'VPORT',
        h.vportTable,
        1,
        `${rec('VPORT', h.vport, h.vportTable, 'AcDbViewportTableRecord', '*Active')}\n10\n0\n20\n0\n11\n1\n21\n1\n12\n0\n22\n0\n40\n1000\n41\n1`
      ),
      table('LTYPE', h.ltypeTable, 3, ltypes),
      table('LAYER', h.layerTable, 5, layerRecs),
      table(
        'STYLE',
        h.styleTable,
        1,
        `${rec('STYLE', h.style, h.styleTable, 'AcDbTextStyleTableRecord', 'Standard')}\n40\n0\n41\n1\n50\n0\n71\n0\n42\n2.5\n3\ntxt\n4\n`
      ),
      table('VIEW', h.viewTable, 0, ''),
      table('UCS', h.ucsTable, 0, ''),
      table('APPID', h.appidTable, 1, rec('APPID', h.appid, h.appidTable, 'AcDbRegAppTableRecord', 'ACAD')),
      table(
        'DIMSTYLE',
        h.dimstyleTable,
        1,
        `0\nDIMSTYLE\n105\n${h.dimstyle}\n330\n${h.dimstyleTable}\n100\nAcDbSymbolTableRecord\n100\nAcDbDimStyleTableRecord\n2\nStandard\n70\n0`,
        'AcDbDimStyleTable'
      ),
      table('BLOCK_RECORD', h.blockRecordTable, 2, blockRecs),
      `0\nENDSEC`,
    ].join('\n'),
    `0\nSECTION\n2\nBLOCKS\n${blocks}\n0\nENDSEC`,
    [`0\nSECTION\n2\nENTITIES`, ...entities, `0\nENDSEC`].join('\n'),
    `0\nSECTION\n2\nOBJECTS\n0\nDICTIONARY\n5\n${h.rootDictionary}\n330\n0\n100\nAcDbDictionary\n281\n1\n3\nACAD_GROUP\n350\n${h.groupDictionary}\n0\nDICTIONARY\n5\n${h.groupDictionary}\n330\n${h.rootDictionary}\n100\nAcDbDictionary\n281\n1\n0\nENDSEC\n0\nEOF`,
  ];
  return sections.join('\n') + '\n';
}

function part2dToSvg(layers: Part2dLayers, unit: CadLengthUnit): string {
  const scale = 1 / cadLengthUnitMm[unit];
  const n = (value: number) => formatExportNumber(value, 6);
  const at = (p: Pt) => `${n(p.x * scale)} ${n(-p.y * scale)}`;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (const loops of [layers.outlines, layers.holes, layers.pockets, layers.undersidePockets])
    for (const loop of loops)
      for (const p of loop) {
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x);
        maxY = Math.max(maxY, p.y);
      }
  const pad = STROKE / 2;
  const [vx0, vx1, vy0, vy1] = Number.isFinite(minX)
    ? [(minX - pad) * scale, (maxX + pad) * scale, -(maxY + pad) * scale, -(minY - pad) * scale]
    : [0, 0, 0, 0];
  const width = vx1 - vx0,
    height = vy1 - vy0;
  const strokeWidth = n(STROKE * scale);
  const group = (id: string, style: string, loops: Pt[][]) => {
    const paths = loops
      .map(stripClosingPoint)
      .filter(list => list.length >= 3)
      .map(
        list =>
          `    <path d="M ${at(list[0]!)} ${list
            .slice(1)
            .map(p => `L ${at(p)}`)
            .join(' ')} Z"/>`
      );
    return paths.length ? `  <g id="${id}" ${style}>\n${paths.join('\n')}\n  </g>\n` : '';
  };
  const size = svgSize[unit];
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n(width * size.factor)}${size.unit}" height="${n(height * size.factor)}${size.unit}" ` +
    `viewBox="${n(vx0)} ${n(vy0)} ${n(width)} ${n(height)}">\n` +
    group('outline', `fill="none" stroke="#000" stroke-width="${strokeWidth}"`, layers.outlines) +
    group('holes', `fill="none" stroke="#000" stroke-width="${strokeWidth}"`, layers.holes) +
    group('pockets', `fill="none" stroke="#b45309" stroke-width="${strokeWidth}"`, layers.pockets) +
    group(
      'underside-pockets',
      `fill="none" stroke="#9333ea" stroke-width="${strokeWidth}" stroke-dasharray="${n(2 * scale)} ${n(scale)}"`,
      layers.undersidePockets
    ) +
    '</svg>\n'
  );
}
