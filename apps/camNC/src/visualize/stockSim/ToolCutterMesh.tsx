import { useMemo } from 'react';
import type { ToolShape } from './toolShapes';

/**
 * Pure R3F 3D cutter silhouette standing at local origin `(0, 0, 0)` (the cutter tip) and extending along `+Z`:
 * flat cylinder, ball hemisphere + shank, V-bit cone + shank, or 4-band quarter-round roundover + shank.
 */
export function ToolCutterMesh({
  shape,
  length,
  color = '#f4f4f5',
  opacity = 0.55,
}: {
  shape: ToolShape;
  length: number;
  color?: string;
  opacity?: number;
}) {
  const radius = Math.max(0.01, Number.isFinite(shape.radius) ? shape.radius : 0.01);
  const shankLength = Math.max(0.01, Number.isFinite(length) ? length : 0.01);
  const halfAngle = Math.max(0.1, Math.min(89.9, Number.isFinite(shape.halfAngle) ? shape.halfAngle! : 45));
  const roundTipRadius = shape.kind === 'roundover' ? Math.max(0, Math.min(radius, shape.tipRadius ?? 0)) : 0;
  const roundRadius = shape.kind === 'roundover' ? Math.max(0, Math.min(radius - roundTipRadius, shape.roundoverRadius ?? 0)) : 0;
  const tip =
    shape.kind === 'ball'
      ? radius
      : shape.kind === 'vbit'
        ? radius / Math.tan((halfAngle * Math.PI) / 180)
        : shape.kind === 'roundover'
          ? roundRadius
          : 0;

  const roundBands = useMemo(() => {
    if (shape.kind !== 'roundover' || roundRadius <= 0) return [];
    return Array.from({ length: 4 }, (_, k) => {
      const z0 = (k / 4) * roundRadius;
      const z1 = ((k + 1) / 4) * roundRadius;
      const r0 = roundTipRadius + roundRadius - Math.sqrt(Math.max(0, roundRadius * roundRadius - z0 * z0));
      const r1 = roundTipRadius + roundRadius - Math.sqrt(Math.max(0, roundRadius * roundRadius - z1 * z1));
      return { zMid: (z0 + z1) / 2, height: z1 - z0, r0, r1 };
    });
  }, [shape.kind, roundRadius, roundTipRadius]);

  const material = <meshBasicMaterial color={color} transparent opacity={opacity} depthTest={false} />;

  return (
    <>
      <mesh position={[0, 0, tip + shankLength / 2]} rotation={[Math.PI / 2, 0, 0]} renderOrder={4} raycast={() => null}>
        <cylinderGeometry args={[radius, radius, shankLength, 24]} />
        {material}
      </mesh>
      {shape.kind === 'ball' && (
        // The lower half of a sphere; three.js spheres stand on Y, the view on Z.
        <mesh position={[0, 0, radius]} rotation={[Math.PI / 2, 0, 0]} renderOrder={4} raycast={() => null}>
          <sphereGeometry args={[radius, 24, 12, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2]} />
          {material}
        </mesh>
      )}
      {shape.kind === 'vbit' && (
        // A cone with its point at the cut.
        <mesh position={[0, 0, tip / 2]} rotation={[-Math.PI / 2, 0, 0]} renderOrder={4} raycast={() => null}>
          <coneGeometry args={[radius, tip, 24]} />
          {material}
        </mesh>
      )}
      {roundBands.map((band, k) =>
        band.r0 <= 0 ? (
          <mesh key={k} position={[0, 0, band.zMid]} rotation={[-Math.PI / 2, 0, 0]} renderOrder={4} raycast={() => null}>
            <coneGeometry args={[band.r1, band.height, 24]} />
            {material}
          </mesh>
        ) : (
          <mesh key={k} position={[0, 0, band.zMid]} rotation={[Math.PI / 2, 0, 0]} renderOrder={4} raycast={() => null}>
            <cylinderGeometry args={[band.r1, band.r0, band.height, 24]} />
            {material}
          </mesh>
        )
      )}
    </>
  );
}
