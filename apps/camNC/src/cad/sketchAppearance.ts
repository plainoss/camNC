import { tessellateCurve, type CadEntity, type CadNurbsEntity, type CadPoint, type CadSketchSolveStatus } from '@wbcnc/cad';
import { useLayoutEffect, useState, type RefObject } from 'react';

type SketchPoint = Extract<CadEntity, { type: 'point' }>;
type SketchArc = Extract<CadEntity, { type: 'arc' }>;

/** Approximate reference styling, expressed in CSS pixels rather than sketch millimeters. */
export const SKETCH_APPEARANCE = {
  normalStroke: 1.5,
  selectedStroke: 2,
  previewStroke: 1.5,
  curveHitStroke: 12,
  pointRadius: 2.5,
  selectedPointRadius: 3,
  pointHitRadius: 8,
  hoverRadius: 5.5,
  constructionDash: '6 4',
  freeColor: '#0000ff',
  constrainedColor: '#000000',
  /** Selected strokes: ≥3:1 on white, the canvas #f8fafc and the face fill #eef1f3. */
  selectedColor: '#d27000',
  /** Selected dimension values: text, so ≥4.5:1 on their white label box. */
  selectedTextColor: '#b35c00',
  /** A distinct slate blue, so dashed construction reads apart from the grey face edges and dimmed pattern sources. */
  constructionColor: '#4f7a8a',
  /** The edges of the face a part is drawn on, as the face outline is drawn. */
  faceEdgeColor: '#7f8c96',
  /** The source geometry, dimmed while a pattern, transform or corner preview is shown. */
  dimmedColor: '#858d96',
  fixedPointColor: '#000000',
  /** Rubber-band geometry while drawing: ≥3:1 on the canvas and face fill. */
  previewColor: '#3a8aa5',
  /** Live length and angle labels while drawing: the preview hue at ≥4.5:1 on the canvas and face fill. */
  previewTextColor: '#2a7690',
  gridDotColor: '#b4c0cd',
} as const;

export function sketchStrokeColor(status: CadSketchSolveStatus | undefined, current: boolean): string {
  return status?.status === 'conflict'
    ? '#c73535'
    : current && status?.status === 'solved' && status.dof === 0
      ? SKETCH_APPEARANCE.constrainedColor
      : SKETCH_APPEARANCE.freeColor;
}

/** Read after viewBox commit: a render-time CTM still describes the previous camera. */
export function useSvgPixelScale(svgRef: RefObject<SVGSVGElement | null>, camera: unknown): number {
  const [scale, setScale] = useState(1);
  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const measure = () => {
      const matrix = svg.getScreenCTM();
      if (!matrix) return;
      const next = Math.hypot(matrix.a, matrix.b);
      if (Number.isFinite(next) && next > 0) setScale(previous => (previous === next ? previous : next));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(svg);
    return () => observer.disconnect();
  }, [svgRef, camera]);
  return scale;
}

export function sketchArcPath(entity: SketchArc, points: ReadonlyMap<string, SketchPoint>): string {
  const start = points.get(entity.startId),
    end = points.get(entity.endId);
  if (!start || !end) return '';
  const sweep = (((entity.endAngle - entity.startAngle) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  return `M ${start.x} ${-start.y} A ${entity.radius} ${entity.radius} 0 ${sweep > Math.PI ? 1 : 0} 0 ${end.x} ${-end.y}`;
}

/** The source remains analytic; only the SVG display path is adaptively approximated. */
export function sketchCurvePath(entity: CadNurbsEntity, points: ReadonlyMap<string, CadPoint>, pixelScale = 1): string {
  try {
    return tessellateCurve(entity, points, 0.2 / Math.max(0.001, pixelScale))
      .map((p, i) => `${i ? 'L' : 'M'} ${p.x} ${-p.y}`)
      .join(' ');
  } catch {
    return '';
  }
}
