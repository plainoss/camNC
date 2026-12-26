import type { PartEdge } from './partEdges';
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
export function PartReferenceGeometry({ edges, picked, pixelScale }: { edges: PartEdge[]; picked: string[]; pixelScale: number }) {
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
    </g>
  );
}
