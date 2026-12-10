import { activeDesign, assemblyReport, evaluateCadDocument, isCadBody, type CadDocument } from '@wbcnc/cad';
import { assemblyModel, type AssemblyModel } from './assemblyModel';
import {
  deserializeAssemblyPreview,
  encodeFloat32Base64,
  encodeUint32Base64,
  type DecodedAssemblyPreview,
  type SerializedAssemblyPreview,
  type SerializedPreviewMesh,
} from './previewCodec';
import { studioGeometry } from './studioGeometry';

export { deserializeAssemblyPreview, type DecodedAssemblyPreview, type SerializedAssemblyPreview, type SerializedPreviewMesh };

/** Build a compact, JSON-serializable 3D preview payload directly from a solved/saved CadDocument. */
export function buildAssemblyPreview(document: CadDocument, name = document.name): SerializedAssemblyPreview {
  const model = assemblyModel(document);
  const physical = studioGeometry(document);
  const sketches = new Set(document.parts.filter(part => !isCadBody(document, part)).map(part => part.id));
  const built = physical.parts ? physical.document : activeDesign(document);
  const evaluatedParts = (physical.parts ?? evaluateCadDocument(built).parts).filter(part => !sketches.has(part.partId));
  const clashes = (assemblyReport(built, evaluatedParts)?.collisions ?? []).map(clash => ({ partIds: [...clash.partIds] }));
  return serializeAssemblyPreview(name, document.lengthUnit ?? 'mm', model, clashes);
}

/** Serialize an AssemblyModel's meshes and metadata into compact base64 typed-array buffers. */
export function serializeAssemblyPreview(
  name: string,
  units: string,
  model: AssemblyModel,
  clashes: { partIds: string[] }[] = []
): SerializedAssemblyPreview {
  const partById = new Map(model.parts.map(part => [part.id, part]));
  return {
    name,
    units,
    meshes: model.meshes.map((mesh, index) => {
      const instance = model.instances[index];
      const info = partById.get(mesh.partId);
      return {
        name: mesh.name,
        partId: mesh.partId,
        ...(instance?.copyId && { copyId: instance.copyId }),
        positionsBase64: encodeFloat32Base64(mesh.positions),
        indicesBase64: encodeUint32Base64(mesh.indices),
        flat: mesh.flat,
        size: info?.size ?? [0, 0, 0],
        thickness: info?.thickness ?? 0,
      };
    }),
    clashes,
    problems: model.problems.map(problem => ({ ...problem })),
  };
}
