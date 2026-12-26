import { useStore } from '@/store/store';
import { useThree } from '@react-three/fiber';
import { useEffect, useLayoutEffect, useMemo } from 'react';
import { InstancedInterleavedBuffer, InterleavedBufferAttribute } from 'three';
import { Line2, LineGeometry, LineMaterial } from 'three/addons';
import { kJobDoneColor } from './jobProgress';
import { useJobProgressSplit } from './useJobProgressSplit';

const kProgressZ = 25;

/** Draws the part of the loaded toolpath that the running camNC job has already done, up to the tool. */
export function JobProgressPath() {
  'use no memo';
  const toolpath = useStore(s => s.toolpath);
  const offset = useStore(s => s.toolpathOffset);
  const progress = useJobProgressSplit(toolpath);
  const size = useThree(s => s.size);
  const invalidate = useThree(s => s.invalidate);

  const material = useMemo(() => {
    const mat = new LineMaterial({
      linewidth: 3,
      transparent: true,
      opacity: 0.8,
      depthTest: false,
      worldUnits: false,
    });
    // LineMaterial assigns `color` directly to `uniforms.diffuse.value`, so mutate the existing THREE.Color instead of passing a CSS string.
    mat.color.set(kJobDoneColor);
    return mat;
  }, []);

  useEffect(() => {
    material.resolution.set(size.width, size.height);
  }, [material, size.width, size.height]);

  const prefixGeometry = useMemo(() => {
    if (!toolpath || toolpath.pathPoints.length < 2) return null;
    const points = toolpath.pathPoints;
    const positions = new Float32Array(points.length * 3);
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!;
      positions[i * 3] = p.x;
      positions[i * 3 + 1] = p.y;
      positions[i * 3 + 2] = kProgressZ;
    }
    const geometry = new LineGeometry();
    geometry.setPositions(positions);
    geometry.instanceCount = 0;
    return geometry;
  }, [toolpath]);

  const tipGeometry = useMemo(() => {
    const geometry = new LineGeometry();
    geometry.setPositions([0, 0, kProgressZ, 0, 0, kProgressZ]);
    return geometry;
  }, []);

  const prefixLine = useMemo(() => (prefixGeometry ? new Line2(prefixGeometry, material) : null), [prefixGeometry, material]);
  const tipLine = useMemo(() => new Line2(tipGeometry, material), [tipGeometry, material]);

  useEffect(() => () => prefixGeometry?.dispose(), [prefixGeometry]);
  useEffect(
    () => () => {
      tipGeometry.dispose();
      material.dispose();
    },
    [tipGeometry, material]
  );

  const totalSegments = toolpath ? Math.max(0, toolpath.pathPoints.length - 1) : 0;
  const prefixCount = progress ? Math.max(0, Math.min(progress.index - 1, totalSegments)) : 0;
  const tipStart =
    toolpath && progress && progress.index >= 1
      ? toolpath.pathPoints[Math.min(progress.index - 1, toolpath.pathPoints.length - 1)]
      : undefined;
  const hasTip = Boolean(progress && tipStart && (tipStart.x !== progress.point.x || tipStart.y !== progress.point.y));
  const tipStartX = tipStart?.x ?? 0;
  const tipStartY = tipStart?.y ?? 0;
  const tipEndX = progress?.point.x ?? 0;
  const tipEndY = progress?.point.y ?? 0;

  useLayoutEffect(() => {
    if (!prefixGeometry) return;
    prefixGeometry.instanceCount = prefixCount;
    invalidate();
  }, [prefixGeometry, prefixCount, invalidate]);

  useLayoutEffect(() => {
    if (!hasTip) return;
    const startAttr = tipGeometry.attributes.instanceStart as InterleavedBufferAttribute | undefined;
    const buffer = startAttr?.data as InstancedInterleavedBuffer | undefined;
    if (!buffer) return;
    const array = buffer.array as Float32Array;
    array[0] = tipStartX;
    array[1] = tipStartY;
    array[2] = kProgressZ;
    array[3] = tipEndX;
    array[4] = tipEndY;
    array[5] = kProgressZ;
    buffer.needsUpdate = true;
    invalidate();
  }, [tipGeometry, hasTip, tipStartX, tipStartY, tipEndX, tipEndY, invalidate]);

  if (!prefixLine) return null;

  return (
    <group position={[offset.x, offset.y, 0]}>
      <primitive object={prefixLine} frustumCulled={false} renderOrder={900} visible={prefixCount > 0} />
      <primitive object={tipLine} frustumCulled={false} renderOrder={900} visible={hasTip} />
    </group>
  );
}
