import { cadLengthUnitMm, isJoinedBody, type CadDocument, type CadLengthUnit } from '@wbcnc/cad';
import { assemblyModel, instanceKey, type AssemblyInstance } from '../assemblyModel';
import { isBlankDesign } from '../studioParts';

export interface StudioStlResult {
  bytes: Uint8Array;
  triangleCount: number;
  /** The parts in the file, by name. */
  parts: string[];
  /** Parts left out, and why. */
  problems: { name: string; message: string }[];
}

/**
 * The studio's parts as a Binary STL mesh, each where the 3D view shows it. Hidden parts and sketches not yet
 * extruded are left out; a copy is a part of its own; joined bodies are included with the part or copy they join.
 * `only` limits it to one part or copy, by its assembly key.
 */
export function studioStl(
  document: CadDocument,
  options: {
    hidden?: ReadonlySet<string>;
    only?: Pick<AssemblyInstance, 'partId' | 'copyId'>;
    unit?: CadLengthUnit;
    headerName?: string;
  } = {}
): StudioStlResult {
  const model = assemblyModel(document, options.hidden);
  // A new design's untouched Part 1 isn't listed as a part yet, so it has nothing wrong with it to report either.
  const blank = isBlankDesign(document);
  const byId = new Map(document.parts.map(part => [part.id, part]));
  /** The part, or copy, a piece belongs to: a joined body's is the one it's joined to, through any chain of Adds. */
  const owner = (instance: AssemblyInstance) => {
    let part = byId.get(instance.partId);
    for (let guard = 0; part && isJoinedBody(document, part) && guard < document.parts.length; guard++) part = byId.get(part.addTo!);
    return { partId: part?.id ?? instance.partId, copyId: instance.copyId };
  };
  const problems: StudioStlResult['problems'] = model.problems
    .filter(() => !blank)
    .filter(problem => !options.only || owner({ partId: problem.partId, name: problem.name }).partId === options.only.partId)
    .filter(problem => options.only || !options.hidden?.has(problem.partId))
    .map(({ name, message }) => ({ name, message }));

  const parts: string[] = [];
  const seenParts = new Set<string>();
  const meshes: { positions: ArrayLike<number>; indices: ArrayLike<number> }[] = [];
  let triangleCount = 0;

  model.instances.forEach((instance, i) => {
    const belongs = owner(instance),
      key = instanceKey(belongs);
    if (options.only && key !== instanceKey(options.only)) return;
    const mesh = model.meshes[i];
    if (!mesh || mesh.indices.length < 3) return;
    const count = Math.floor(mesh.indices.length / 3);
    if (!count) return;
    meshes.push(mesh);
    triangleCount += count;
    if (!seenParts.has(key)) {
      seenParts.add(key);
      const name = model.instances.find(candidate => instanceKey(candidate) === key)?.name ?? instance.name;
      parts.push(name);
    }
  });

  const bytes = new Uint8Array(84 + triangleCount * 50);
  const rawHeader = (options.headerName ?? '').trim();
  // Binary STL readers treat files beginning with "solid " as ASCII STL; ensure the 80-byte header never starts with it.
  const safeHeader =
    !rawHeader || /^solid(?:\s|$)/i.test(rawHeader) ? (rawHeader ? `camNC Binary STL: ${rawHeader}` : 'camNC Binary STL') : rawHeader;
  bytes.set(new TextEncoder().encode(safeHeader).subarray(0, 80), 0);

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(80, triangleCount, true);

  const scale = 1 / cadLengthUnitMm[options.unit ?? 'mm'];
  let offset = 84;
  for (const { positions, indices } of meshes) {
    const count = Math.floor(indices.length / 3);
    for (let t = 0; t < count; t++) {
      const i0 = indices[t * 3]! * 3;
      const i1 = indices[t * 3 + 1]! * 3;
      const i2 = indices[t * 3 + 2]! * 3;
      const ax = positions[i0]! * scale,
        ay = positions[i0 + 1]! * scale,
        az = positions[i0 + 2]! * scale;
      const bx = positions[i1]! * scale,
        by = positions[i1 + 1]! * scale,
        bz = positions[i1 + 2]! * scale;
      const cx = positions[i2]! * scale,
        cy = positions[i2 + 1]! * scale,
        cz = positions[i2 + 2]! * scale;
      const abx = bx - ax,
        aby = by - ay,
        abz = bz - az;
      const acx = cx - ax,
        acy = cy - ay,
        acz = cz - az;
      const nx = aby * acz - abz * acy;
      const ny = abz * acx - abx * acz;
      const nz = abx * acy - aby * acx;
      const len = Math.hypot(nx, ny, nz);
      const inv = len > 0 && Number.isFinite(len) ? 1 / len : 0;
      view.setFloat32(offset, inv ? nx * inv : 0, true);
      view.setFloat32(offset + 4, inv ? ny * inv : 0, true);
      view.setFloat32(offset + 8, inv ? nz * inv : 0, true);
      view.setFloat32(offset + 12, ax, true);
      view.setFloat32(offset + 16, ay, true);
      view.setFloat32(offset + 20, az, true);
      view.setFloat32(offset + 24, bx, true);
      view.setFloat32(offset + 28, by, true);
      view.setFloat32(offset + 32, bz, true);
      view.setFloat32(offset + 36, cx, true);
      view.setFloat32(offset + 40, cy, true);
      view.setFloat32(offset + 44, cz, true);
      view.setUint16(offset + 48, 0, true);
      offset += 50;
    }
  }

  return { bytes, triangleCount, parts, problems };
}
