import { createPlateDocument } from '@wbcnc/cad';
import { describe, expect, it } from 'vitest';
import {
  assemblyModel,
  buildAssemblyPreview,
  centerAssembled,
  deserializeAssemblyPreview,
  explodeAssembled,
  interpolateExplosion,
  layoutFlat,
  modelGeometry,
} from './index';
import { decodeFloat32Base64, decodeUint32Base64 } from './previewCodec';

describe('@wbcnc/cad-mesh preview serialization', () => {
  it('round-trips a plate mesh and builds Three.js layouts and creased geometry in Node', () => {
    const doc = createPlateDocument({ width: 240, height: 120, thickness: 18 });
    doc.parts[0]!.placement = { position: [10, 20, 0], rotation: [0, 0, 0, 1] };

    const model = assemblyModel(doc);
    expect(model.meshes).toHaveLength(1);

    const serialized = buildAssemblyPreview(doc, 'test-plate');
    expect(serialized.name).toBe('test-plate');
    expect(serialized.units).toBe('mm');
    expect(serialized.meshes).toHaveLength(1);
    expect(serialized.clashes).toEqual([]);
    expect(serialized.problems).toEqual([]);

    const decoded = deserializeAssemblyPreview(serialized);
    expect(decoded.meshes).toHaveLength(1);
    expect(decoded.meshes[0]!.positions).toEqual(model.meshes[0]!.positions);
    expect(decoded.meshes[0]!.indices).toEqual(model.meshes[0]!.indices);
    expect(decoded.meshes[0]!.flat).toEqual(model.meshes[0]!.flat);
    expect(decoded.parts[0]!.thickness).toBeCloseTo(18, 3);
    expect(decoded.parts[0]!.size[0]).toBeCloseTo(240, 3);
    expect(decoded.parts[0]!.size[1]).toBeCloseTo(120, 3);

    const assembled = centerAssembled(decoded.meshes);
    const exploded = explodeAssembled(decoded.meshes, assembled);
    const half = interpolateExplosion(assembled, exploded, 0.5);
    const flat = layoutFlat(decoded.meshes, decoded.parts);
    expect(exploded).toHaveLength(1);
    expect(half).toHaveLength(1);
    expect(flat).toHaveLength(1);

    const geometry = modelGeometry(decoded.meshes[0]!);
    expect(geometry.getAttribute('position').count).toBeGreaterThan(0);
    expect(geometry.getAttribute('color').count).toBe(geometry.getAttribute('position').count);
    expect(geometry.getAttribute('normal').count).toBe(geometry.getAttribute('position').count);
    geometry.dispose();
  });

  it('rejects malformed base64 buffers whose byte length is not a multiple of 4', () => {
    expect(() => decodeFloat32Base64(btoa('abc'))).toThrow(/Invalid Float32Array/);
    expect(() => decodeUint32Base64(btoa('ab'))).toThrow(/Invalid Uint32Array/);
  });
});
