import type { BodyMesh, CamPartInfo } from './types';

export interface SerializedPreviewMesh {
  name: string;
  partId: string;
  copyId?: string;
  /** Base64-encoded little-endian Float32Array (x, y, z triplets in mm). */
  positionsBase64: string;
  /** Base64-encoded little-endian Uint32Array triangle indices. */
  indicesBase64: string;
  /** Column-major 4x4 flat matrix (16 numbers). */
  flat: number[];
  size: [number, number, number];
  thickness: number;
}

export interface SerializedAssemblyPreview {
  name: string;
  units: string;
  meshes: SerializedPreviewMesh[];
  clashes: { partIds: string[] }[];
  problems: { partId: string; name: string; message: string }[];
}

export interface DecodedAssemblyPreview {
  name: string;
  units: string;
  meshes: BodyMesh[];
  parts: Pick<CamPartInfo, 'id' | 'name' | 'size' | 'thickness'>[];
  copyIds: (string | undefined)[];
  clashes: { partIds: string[] }[];
  problems: { partId: string; name: string; message: string }[];
}

const kChunkSize = 0x8000;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += kChunkSize) {
    const chunk = bytes.subarray(offset, offset + kChunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function encodeFloat32Base64(values: Float32Array): string {
  const copy = new Uint8Array(values.byteLength);
  const view = new DataView(copy.buffer);
  for (let i = 0; i < values.length; i++) view.setFloat32(i * 4, values[i]!, true);
  return bytesToBase64(copy);
}

export function decodeFloat32Base64(encoded: string): Float32Array {
  const bytes = base64ToBytes(encoded);
  if (bytes.byteLength % 4 !== 0) throw new Error('Invalid Float32Array base64 byte length.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(bytes.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

export function encodeUint32Base64(values: Uint32Array): string {
  const copy = new Uint8Array(values.byteLength);
  const view = new DataView(copy.buffer);
  for (let i = 0; i < values.length; i++) view.setUint32(i * 4, values[i]!, true);
  return bytesToBase64(copy);
}

export function decodeUint32Base64(encoded: string): Uint32Array {
  const bytes = base64ToBytes(encoded);
  if (bytes.byteLength % 4 !== 0) throw new Error('Invalid Uint32Array base64 byte length.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Uint32Array(bytes.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = view.getUint32(i * 4, true);
  return out;
}

/** Decode a SerializedAssemblyPreview back into BodyMesh[] and part metadata ready for Three.js rendering. */
export function deserializeAssemblyPreview(payload: SerializedAssemblyPreview): DecodedAssemblyPreview {
  const meshes: BodyMesh[] = [];
  const copyIds: (string | undefined)[] = [];
  const partsById = new Map<string, Pick<CamPartInfo, 'id' | 'name' | 'size' | 'thickness'>>();
  for (const item of payload.meshes) {
    meshes.push({
      name: item.name,
      partId: item.partId,
      positions: decodeFloat32Base64(item.positionsBase64),
      indices: decodeUint32Base64(item.indicesBase64),
      flat: item.flat,
    });
    copyIds.push(item.copyId);
    if (!partsById.has(item.partId)) {
      partsById.set(item.partId, {
        id: item.partId,
        name: item.name,
        size: item.size,
        thickness: item.thickness,
      });
    }
  }
  return {
    name: payload.name,
    units: payload.units,
    meshes,
    parts: [...partsById.values()],
    copyIds,
    clashes: payload.clashes,
    problems: payload.problems,
  };
}
