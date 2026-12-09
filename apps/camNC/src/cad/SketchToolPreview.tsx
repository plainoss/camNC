import { useDesignUnits } from './designUnits';
import {
  inscribedPolygonFromPoints,
  circumscribedPolygonFromPoints,
  centerPointArcFromPoints,
  ellipseFromPoints,
  circleThroughThreePoints,
  alignedRectangleFromPoints,
} from '@wbcnc/cad';
import { arcPreviewPath } from '@wbcnc/cad-editor/arcPreviewGeometry';
import { ArcPreview } from './ArcPreview';
import { SketchPreview } from './SketchGeometry';
import { SKETCH_APPEARANCE } from './sketchAppearance';
import { sketchPreviewFeedback, type SketchToolPreviewInput } from './sketchPreviewFeedback';

export type SketchToolPreviewProps = SketchToolPreviewInput;

/** One rendering boundary for primitive, arc and rational previews; no document/history mutations. */
export function SketchToolPreview(props: SketchToolPreviewProps) {
  const { lengthUnit } = useDesignUnits();
  const { tool, pending, cursor, curvePreview, tangent, pixelScale, construction } = props,
    start = pending[0];
  if (!start) return null;
  const scale = Number.isFinite(pixelScale) && pixelScale > 0 ? pixelScale : 1;
  const feedback = sketchPreviewFeedback({ ...props, lengthUnit });
  const ellipse = tool === 'ellipse' && pending[1] ? ellipseFromPoints(start, pending[1], cursor) : null;
  const threePointCircle = tool === 'threePointCircle' && pending[1] ? circleThroughThreePoints(start, pending[1], cursor) : null;
  const aligned = tool === 'alignedRectangle' && pending[1] ? alignedRectangleFromPoints(start, pending[1], cursor) : null;
  const centerArc = tool === 'centerPointArc' && pending[1] ? centerPointArcFromPoints(start, pending[1], cursor, props.sweepIntent) : null;
  const polygon =
    tool === 'inscribedPolygon' || tool === 'circumscribedPolygon'
      ? (tool === 'inscribedPolygon' ? inscribedPolygonFromPoints : circumscribedPolygonFromPoints)(
          start,
          pending[1] ?? cursor,
          props.polygonSides ?? 6
        )
      : null;
  return (
    <g data-sketch-tool-preview={tool} pointerEvents="none">
      {curvePreview ? (
        <SketchPreview construction={construction}>
          <g>
            <polyline data-curve-preview={tool} points={curvePreview.map(point => `${point.x},${-point.y}`).join(' ')} />
            {(tool === 'bezier' || tool === 'conic') && (
              <polyline
                data-control-preview={tool}
                points={(tool === 'conic' && pending[1] ? [start, cursor, pending[1]] : [...pending, cursor])
                  .map(point => `${point.x},${-point.y}`)
                  .join(' ')}
                strokeDasharray="3 4"
                opacity=".55"
              />
            )}
          </g>
        </SketchPreview>
      ) : tool === 'arc' || tool === 'tangentArc' ? (
        <ArcPreview
          mode={tool === 'arc' ? 'threePoint' : 'tangent'}
          pending={pending}
          cursor={cursor}
          tangent={tangent}
          pixelScale={scale}
          construction={construction}
          showInstruction={false}
        />
      ) : (
        <SketchPreview construction={construction}>
          {polygon ? (
            <g>
              <circle cx={start.x} cy={-start.y} r={tool === 'inscribedPolygon' ? polygon.apothem : polygon.radius} strokeDasharray="4 4" />
              <polygon points={polygon.corners.map(p => `${p.x},${-p.y}`).join(' ')} />
            </g>
          ) : centerArc ? (
            <path data-center-arc-preview d={arcPreviewPath(centerArc)} />
          ) : aligned ? (
            <polygon points={aligned.corners.map(p => `${p.x},${-p.y}`).join(' ')} />
          ) : tool === 'rectangle' || tool === 'centerRectangle' ? (
            <rect
              x={tool === 'centerRectangle' ? start.x - Math.abs(cursor.x - start.x) : Math.min(start.x, cursor.x)}
              y={tool === 'centerRectangle' ? -start.y - Math.abs(cursor.y - start.y) : -Math.max(start.y, cursor.y)}
              width={Math.abs(cursor.x - start.x) * (tool === 'centerRectangle' ? 2 : 1)}
              height={Math.abs(cursor.y - start.y) * (tool === 'centerRectangle' ? 2 : 1)}
            />
          ) : ellipse ? (
            <ellipse
              cx={start.x}
              cy={-start.y}
              rx={ellipse.primary}
              ry={ellipse.secondary}
              transform={`rotate(${(-ellipse.angle * 180) / Math.PI} ${start.x} ${-start.y})`}
            />
          ) : threePointCircle ? (
            <circle cx={threePointCircle.x} cy={-threePointCircle.y} r={threePointCircle.radius} />
          ) : tool === 'circle' ? (
            <circle cx={start.x} cy={-start.y} r={Math.hypot(cursor.x - start.x, cursor.y - start.y)} />
          ) : (
            <line x1={start.x} y1={-start.y} x2={cursor.x} y2={-cursor.y} />
          )}
        </SketchPreview>
      )}
      {feedback.markers.map((point, index) => (
        <circle
          key={index}
          data-preview-point={index}
          cx={point.x}
          cy={-point.y}
          r={SKETCH_APPEARANCE.pointRadius / scale}
          fill={tool === 'spline' ? SKETCH_APPEARANCE.freeColor : SKETCH_APPEARANCE.previewColor}
          stroke="none"
          vectorEffect="non-scaling-stroke"
        />
      ))}
      {feedback.values.map(value => (
        <text
          key={value.kind}
          data-preview-measurement={value.kind}
          x={value.at.x}
          y={-value.at.y}
          dominantBaseline="middle"
          textAnchor="middle"
          fontSize={13 / scale}
          fontWeight={500}
          fill={SKETCH_APPEARANCE.previewTextColor}
          stroke="none">
          {value.text}
        </text>
      ))}
    </g>
  );
}
