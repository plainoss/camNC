import type { PartEdge, PiercingEdge } from './partEdges';
import { partVertices } from './partVertices';

function arcPath(cx: number, cy: number, r: number, startAngle: number, endAngle: number): string {
  const sweep = (((endAngle - startAngle) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const sx = cx + r * Math.cos(startAngle),
    sy = cy + r * Math.sin(startAngle);
  const ex = cx + r * Math.cos(endAngle),
    ey = cy + r * Math.sin(endAngle);
  return `M ${sx} ${-sy} A ${r} ${r} 0 ${sweep > Math.PI ? 1 : 0} 0 ${ex} ${-ey}`;
}

/** Vertices follow edges in paint order so a corner can be picked without selecting its incident edge. */
export function PartReferenceGeometry({
  edges,
  piercingEdges,
  picked,
  pendingPierceKey,
  pixelScale,
}: {
  edges: PartEdge[];
  piercingEdges?: PiercingEdge[];
  picked: string[];
  pendingPierceKey?: string | null;
  pixelScale: number;
}) {
  return (
    <g className="cad-part-edges" aria-label="Edges and vertices of the parts behind the sketch">
      {edges.map(edge => {
        const common = {
          'data-part-edge': edge.key,
          'data-part-source': edge.partId,
          'data-part-copy': edge.copyId,
          'data-part-ambiguous': edge.ambiguous ? '' : undefined,
          className: picked.includes(edge.key) ? 'cad-part-edge is-picked' : 'cad-part-edge',
          vectorEffect: 'non-scaling-stroke' as const,
        };
        if (edge.curve?.kind === 'circle') {
          return <circle key={edge.key} {...common} cx={edge.curve.cx} cy={-edge.curve.cy} r={edge.curve.r} fill="none" />;
        }
        if (edge.curve?.kind === 'arc') {
          const { cx, cy, r, startAngle, endAngle } = edge.curve;
          return <path key={edge.key} {...common} d={arcPath(cx, cy, r, startAngle, endAngle)} fill="none" />;
        }
        return <line key={edge.key} {...common} x1={edge.x1} y1={-edge.y1} x2={edge.x2} y2={-edge.y2} />;
      })}
      {partVertices(edges).map(vertex => (
        <circle
          key={vertex.key}
          data-part-edge={vertex.key}
          data-part-vertex={vertex.key}
          data-part-source={vertex.partId}
          data-part-copy={vertex.copyId}
          data-part-ambiguous={vertex.ambiguous ? '' : undefined}
          className={picked.includes(vertex.key) ? 'cad-part-vertex is-picked' : 'cad-part-vertex'}
          cx={vertex.x}
          cy={-vertex.y}
          r={6 / pixelScale}
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {piercingEdges?.map(pierce => {
        const active = pendingPierceKey === pierce.key;
        const r = 6 / pixelScale;
        const arm = 9 / pixelScale;
        const stroke = active ? '#1d4ed8' : 'rgb(47 128 237 / 0.85)';
        return (
          <g
            key={pierce.key}
            data-part-pierce-edge={pierce.key}
            data-part-source={pierce.partId}
            data-part-copy={pierce.copyId}
            data-part-ambiguous={pierce.ambiguous ? '' : undefined}
            style={{ pointerEvents: 'all', cursor: 'pointer' }}>
            <circle cx={pierce.x} cy={-pierce.y} r={arm} fill="transparent" stroke="none" pointerEvents="all" />
            <circle
              cx={pierce.x}
              cy={-pierce.y}
              r={r}
              fill={active ? 'rgb(47 128 237 / 0.24)' : 'rgb(47 128 237 / 0.1)'}
              stroke={stroke}
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
              pointerEvents="all"
            />
            <line
              x1={pierce.x - arm}
              y1={-pierce.y}
              x2={pierce.x + arm}
              y2={-pierce.y}
              stroke={stroke}
              strokeWidth={1.25}
              vectorEffect="non-scaling-stroke"
              pointerEvents="none"
            />
            <line
              x1={pierce.x}
              y1={-pierce.y - arm}
              x2={pierce.x}
              y2={-pierce.y + arm}
              stroke={stroke}
              strokeWidth={1.25}
              vectorEffect="non-scaling-stroke"
              pointerEvents="none"
            />
          </g>
        );
      })}
    </g>
  );
}
