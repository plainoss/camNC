export type { BodyMesh, CamPartInfo, ModelImport, Outline2D } from '@wbcnc/cad-mesh';

/** Index-buffer range occupied by the new cut surface, after the retained original surfaces. */
export interface SectionCapRange {
  start: number;
  count: number;
}

type Vec = [number, number, number];
export interface StudioCameraState {
  center: Vec;
  back: Vec;
  up: Vec;
  height: number;
  /** Width over height of the view, so its width is known too. */
  aspect?: number;
  key?: string;
  seq?: number;
}
export interface StudioCameraRef {
  current: StudioCameraState | null;
}
