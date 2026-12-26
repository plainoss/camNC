/* eslint-disable react-refresh/only-export-components -- Shared test stub for ModelViewport. */
import type { ComponentProps, ReactElement } from 'react';
import { vi } from 'vitest';
import type {
  FitCamera as RealFitCamera,
  ModelDisplay,
  ModelFacePick,
  ModelView,
  ModelViewport as RealModelViewport,
  SketchCamera as RealSketchCamera,
  SketchLine,
  SketchView,
  ViewPlane,
  ViewRegion,
  ViewRequest,
} from '@/viewport/ModelViewport';

export type ModelViewportProps = ComponentProps<typeof RealModelViewport>;
export type { ModelDisplay, ModelFacePick, ModelView, SketchLine, SketchView, ViewPlane, ViewRegion, ViewRequest };

export const ModelViewport = vi.fn<(props: ModelViewportProps) => ReactElement>(() => (
  <div data-testid="mock-model-viewport">
    <canvas />
  </div>
));

export const FitCamera = vi.fn<(props: ComponentProps<typeof RealFitCamera>) => null>(() => null);

export const SketchCamera = vi.fn<(props: ComponentProps<typeof RealSketchCamera>) => null>(() => null);
