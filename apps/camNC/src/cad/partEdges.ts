import {
  activeDesign,
  arcKey,
  cadCurveSources,
  circleKey,
  resolveDatumPlanes,
  resolveDrawnPlacements,
  type CadAnalyticCurve2D,
  type CadDocument,
  type CadPlacement,
} from '@wbcnc/cad';
import * as THREE from 'three';
import type { BodyMesh } from '@/viewport/modelTypes';
import { partEdgeSourceKey, partWorldEdges, type PartEdgeSource } from './partWorldEdges';
import { studioGeometry } from './studioGeometry';

type Vec3 = [number, number, number];

export type PartEdgeCurve =
  | { kind: 'circle'; cx: number; cy: number; r: number }
  | { kind: 'arc'; cx: number; cy: number; r: number; startAngle: number; endAngle: number };

/** An edge of a part behind an open sketch, laid onto the sketch's plane in its own mm, y up. */
export interface PartEdge extends PartEdgeSource {
  key: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Whether the edge lies in the sketch's plane, rather than being seen through it. */
  onPlane: boolean;
  /** Equally eligible projected segments from different physical sources cannot be distinguished by a click. */
  ambiguous?: boolean;
  /** Analytic circle or circular arc in the sketch's plane, replacing faceted mesh chords. */
  curve?: PartEdgeCurve;
}

/** How far an edge may be off the plane and still be in it, in mm. */
const kOnPlane = 1e-3;

const round = (value: number) => Math.round(value * 1000) / 1000 || 0;
const instanceKey = ({ partId, copyId }: PartEdgeSource) => (copyId ? `${partId}/${copyId}` : partId);
const ccwSweep = (from: number, to: number) => (((to - from) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);

function segmentOnAnalyticCurve(x1: number, y1: number, x2: number, y2: number, curve: CadAnalyticCurve2D): boolean {
  const endTol = Math.max(0.03, curve.r * 1e-3);
  const d1 = Math.hypot(x1 - curve.cx, y1 - curve.cy);
  const d2 = Math.hypot(x2 - curve.cx, y2 - curve.cy);
  if (Math.abs(d1 - curve.r) > endTol || Math.abs(d2 - curve.r) > endTol) return false;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const dm = Math.hypot(mx - curve.cx, my - curve.cy);
  const chordTol = Math.max(0.05, curve.r * 0.025);
  if (dm < curve.r - chordTol || dm > curve.r + endTol) return false;
  if (curve.kind === 'arc') {
    const sweep = ccwSweep(curve.startAngle, curve.endAngle);
    const angTol = Math.max(0.05, 0.02 / Math.max(1, curve.r));
    const a1 = Math.atan2(y1 - curve.cy, x1 - curve.cx);
    const a2 = Math.atan2(y2 - curve.cy, x2 - curve.cx);
    const am = Math.atan2(my - curve.cy, mx - curve.cx);
    const inArc = (a: number) => {
      const rel = ccwSweep(curve.startAngle, a);
      return rel <= sweep + angTol || Math.PI * 2 - rel <= angTol;
    };
    if (!inArc(am) || !inArc(a1) || !inArc(a2)) return false;
  }
  return true;
}

function documentWithPlacements(
  document: CadDocument,
  placements?: ReadonlyMap<string, CadPlacement>
): { doc: CadDocument; parts?: ReturnType<typeof studioGeometry>['parts'] } {
  const geometry = studioGeometry(document);
  const base = geometry.parts ? geometry.document : resolveDrawnPlacements(resolveDatumPlanes(activeDesign(geometry.document))).document;
  if (!placements?.size) return { doc: base, parts: geometry.parts };
  return {
    parts: geometry.parts,
    doc: {
      ...base,
      parts: base.parts.map(part => {
        const seedPlacement = part.placement ?? placements.get(instanceKey({ partId: part.id }));
        const copies = part.copies?.map(copy => {
          const cp = copy.placement ?? placements.get(instanceKey({ partId: part.id, copyId: copy.id }));
          return cp && cp !== copy.placement ? { ...copy, placement: cp } : copy;
        });
        if (seedPlacement === part.placement && !copies?.some((c, i) => c !== part.copies?.[i])) return part;
        return { ...part, ...(seedPlacement && { placement: seedPlacement }), ...(copies && { copies }) };
      }),
    },
  };
}

export interface PiercingEdge extends PartEdgeSource {
  key: string;
  x: number;
  y: number;
  a: Vec3;
  b: Vec3;
  ambiguous?: boolean;
}

const piercingEdgesMap = new WeakMap<readonly PartEdge[], PiercingEdge[]>();

export function attachPiercingEdges(edges: PartEdge[], piercing: PiercingEdge[]): PartEdge[] {
  piercingEdgesMap.set(edges, piercing);
  return edges;
}

export function getPiercingEdges(edges: readonly PartEdge[]): PiercingEdge[] {
  return piercingEdgesMap.get(edges) ?? [];
}

/** Edges of parts in 3D that cross (or touch end-on) the sketch plane, including upright perpendicular edges. */
export function piercingEdgesOnPlane(
  meshes: BodyMesh[],
  frame: { origin: Vec3; x: Vec3; y: Vec3; normal: Vec3 },
  instances?: readonly PartEdgeSource[]
): PiercingEdge[] {
  const origin = new THREE.Vector3(...frame.origin),
    x = new THREE.Vector3(...frame.x),
    y = new THREE.Vector3(...frame.y),
    normal = new THREE.Vector3(...frame.normal);
  const hits = new Map<string, Map<string, PiercingEdge>>();
  const a = new THREE.Vector3(),
    b = new THREE.Vector3();
  const sameSegment = (p: PiercingEdge, q: readonly [Vec3, Vec3]) => {
    const close = (u: Vec3, v: Vec3) => Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]) < 1e-2;
    return (close(p.a, q[0]) && close(p.b, q[1])) || (close(p.a, q[1]) && close(p.b, q[0]));
  };
  for (const edge of partWorldEdges(meshes, instances)) {
    a.fromArray(edge.a).sub(origin);
    b.fromArray(edge.b).sub(origin);
    const az = a.dot(normal),
      bz = b.dot(normal);
    if (
      (Math.abs(az) < kOnPlane && Math.abs(bz) < kOnPlane) ||
      Math.abs(az - bz) <= kOnPlane ||
      !(az * bz <= kOnPlane * kOnPlane || Math.abs(az) <= kOnPlane || Math.abs(bz) <= kOnPlane)
    )
      continue;
    const t = Math.max(0, Math.min(1, -az / (bz - az)));
    const ax = a.dot(x),
      ay = a.dot(y),
      bx = b.dot(x),
      by = b.dot(y);
    const px = round(ax + t * (bx - ax)),
      py = round(ay + t * (by - ay));
    const posKey = `pierce:${px},${py}`;
    let sources = hits.get(posKey);
    if (!sources) hits.set(posKey, (sources = new Map()));
    const sourceKey = partEdgeSourceKey(edge);
    const existing = sources.get(sourceKey);
    if (!existing) {
      sources.set(sourceKey, {
        key: posKey,
        partId: edge.partId,
        ...(edge.copyId && { copyId: edge.copyId }),
        x: px,
        y: py,
        a: edge.a,
        b: edge.b,
      });
    } else if (!sameSegment(existing, [edge.a, edge.b])) {
      existing.ambiguous = true;
    }
  }
  return [...hits.entries()].map(([posKey, sources]) => {
    const first = sources.values().next().value!;
    return {
      ...first,
      key: JSON.stringify([posKey, ...[...sources.keys()].sort()]),
      ...((sources.size > 1 || first.ambiguous) && { ambiguous: true }),
    };
  });
}

/**
 * The parts' edges as a sketch on a plane sees them: each laid straight onto the plane, as the reference's Use takes
 * them. Edges seen end-on, which land on a point, are left out.
 */
export function partEdgesOnPlane(
  meshes: BodyMesh[],
  frame: { origin: Vec3; x: Vec3; y: Vec3; normal: Vec3 },
  instances?: readonly PartEdgeSource[],
  document?: CadDocument,
  placements?: ReadonlyMap<string, CadPlacement>
): PartEdge[] {
  const origin = new THREE.Vector3(...frame.origin),
    x = new THREE.Vector3(...frame.x),
    y = new THREE.Vector3(...frame.y),
    normal = new THREE.Vector3(...frame.normal);
  const edges = new Map<string, Map<string, PartEdge>>();
  const analyticBySource = new Map<string, CadAnalyticCurve2D[]>();

  if (document) {
    const visibleInstances: readonly PartEdgeSource[] = instances ?? [
      ...new Map(meshes.map(mesh => [partEdgeSourceKey({ partId: mesh.partId }), { partId: mesh.partId }])).values(),
    ];
    const { doc, parts } = documentWithPlacements(document, placements);
    for (const inst of visibleInstances) {
      const sourceKey = partEdgeSourceKey(inst);
      if (analyticBySource.has(sourceKey)) continue;
      const curves = [...cadCurveSources(doc, frame, undefined, inst, parts).values()];
      analyticBySource.set(sourceKey, curves);
      for (const curve of curves) {
        const key =
          curve.kind === 'circle'
            ? circleKey(curve.cx, curve.cy, curve.r)
            : arcKey(curve.cx, curve.cy, curve.r, curve.startAngle, curve.endAngle);
        let known = edges.get(key);
        const previous = known?.values().next().value;
        if (previous?.onPlane && !curve.onPlane) continue;
        if (!known || (curve.onPlane && !previous?.onPlane)) edges.set(key, (known = new Map()));
        const payload: PartEdgeCurve =
          curve.kind === 'circle'
            ? { kind: 'circle', cx: round(curve.cx), cy: round(curve.cy), r: round(curve.r) }
            : {
                kind: 'arc',
                cx: round(curve.cx),
                cy: round(curve.cy),
                r: round(curve.r),
                startAngle: curve.startAngle,
                endAngle: curve.endAngle,
              };
        const [x1, y1, x2, y2] =
          curve.kind === 'circle'
            ? [round(curve.cx + curve.r), round(curve.cy), round(curve.cx + curve.r), round(curve.cy)]
            : [round(curve.x1), round(curve.y1), round(curve.x2), round(curve.y2)];
        known.set(sourceKey, {
          key,
          partId: inst.partId,
          ...(inst.copyId && { copyId: inst.copyId }),
          x1,
          y1,
          x2,
          y2,
          onPlane: curve.onPlane,
          curve: payload,
        });
      }
    }
  }

  const a = new THREE.Vector3(),
    b = new THREE.Vector3();
  for (const edge of partWorldEdges(meshes, instances)) {
    a.fromArray(edge.a).sub(origin);
    b.fromArray(edge.b).sub(origin);
    const ax = a.dot(x),
      ay = a.dot(y),
      bx = b.dot(x),
      by = b.dot(y);
    const [x1, y1, x2, y2] = [ax, ay, bx, by].map(round) as [number, number, number, number];
    if (x1 === x2 && y1 === y2) continue;
    const onPlane = Math.abs(a.dot(normal)) < kOnPlane && Math.abs(b.dot(normal)) < kOnPlane;
    const sourceKey = partEdgeSourceKey(edge);
    const analytic = analyticBySource.get(sourceKey);
    if (
      analytic?.some(
        curve => (onPlane ? curve.onPlane : !curve.onPlane || !!curve.offPlane) && segmentOnAnalyticCurve(ax, ay, bx, by, curve)
      )
    )
      continue;
    // Preserve in-plane priority. Equally eligible top/underside duplicates may merge within one physical owner;
    // another owner requires an explicit ambiguous-source refusal rather than an arbitrary association.
    const ends = [`${x1},${y1}`, `${x2},${y2}`].sort();
    const key = `${ends[0]} ${ends[1]}`;
    let known = edges.get(key);
    const previous = known?.values().next().value;
    if (previous?.onPlane && !onPlane) continue;
    if (!known || (onPlane && !previous?.onPlane)) edges.set(key, (known = new Map()));
    known.set(sourceKey, { key, partId: edge.partId, ...(edge.copyId && { copyId: edge.copyId }), x1, y1, x2, y2, onPlane });
  }
  return [...edges.entries()].map(([key, sources]) => ({
    ...sources.values().next().value!,
    key: JSON.stringify([key, ...[...sources.keys()].sort()]),
    ...(sources.size > 1 && { ambiguous: true }),
  }));
}
