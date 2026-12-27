import type { CadAssemblyReport, CadDocument, CadEvaluation, CadStepReportEntry, EvaluatedCadPart } from '@wbcnc/cad';
import type { OutlineNotches } from '@wbcnc/cam';
import type { CadCornerReach } from './cornerReach';
import type { nativeCurveReport, sketchCurveDetails } from './curveReport';
import type { CadSpatialReport } from './spatialReport';

export interface CadExpectation {
  /** Width and height of the outline, in mm. */
  size?: readonly [number | string, number | string];
  thickness?: number | string;
  /** Profile through-holes and explicit through cuts, each pattern copy counted once. */
  holes?: number;
  /** Through cuts that touch or cross the part outline. */
  notches?: number;
  /** Cuts that stop short of going through, each counted on its own however CAM groups them. */
  pockets?: number;
  /** Every cut's floor, in mm below the top or underside, in feature order. */
  depths?: readonly (number | string)[];
  /** Free movement left across all this part's sketches. Use 0 for a fully constrained part. */
  freedom?: number;
  /** mm, default 0.01. */
  tolerance?: number;
}

export interface CadReportIssue {
  code: string;
  message: string;
  part?: string;
  /** Handles of what's involved. */
  entities?: string[];
  /** Where on the part, in its sketch's millimetres, e.g. each corner left square. */
  at?: number[][];
}

export type CadReportEntity =
  | { ref: string; type: 'line'; a: number[]; b: number[]; ends: string[]; construction?: true }
  | { ref: string; type: 'circle'; at: number[]; d: number; construction?: true }
  | { ref: string; type: 'arc'; at: number[]; r: number; a: number[]; b: number[]; ends: string[]; construction?: true }
  | ({ ref: string; type: string; construction?: true } & Partial<ReturnType<typeof nativeCurveReport>>);

export interface CadReportPart {
  name: string;
  /** V4 generation record: whether this source body remains available in the physical output. */
  available?: boolean;
  thickness: number;
  /** Absent when the outline isn't a valid closed profile. */
  outline?: { at: number[]; size: number[] };
  holes?: number;
  /** Through cuts that touch or cross the part outline. */
  notches?: number;
  /** A cut's box as drawn; `relieved` is its size with the bones in its corners, when they make it bigger. */
  cuts: {
    ref: string;
    side: 'top' | 'underside';
    from: number;
    to: number;
    through: boolean;
    at: number[];
    size: number[];
    relieved?: number[];
  }[];
  sketches: {
    ref: string;
    on: 'profile' | 'top' | 'underside' | { floorOf: string };
    freedom: number | null;
    status: string;
    entities: CadReportEntity[];
    constraints: number;
    patterns?: { ref: string; copies: number }[];
    offsets?: ReturnType<typeof sketchCurveDetails>['offsets'];
    fitting?: ReturnType<typeof sketchCurveDetails>['fitting'];
  }[];
  /** Copy-specific material, in the family's local frame; ordinary copies continue sharing their source. */
  copyFeatures?: { ref: string; name: string; cuts: CadReportPart['cuts'] }[];
  /** This source material's CAM profile. V4 final output membership is reported separately under spatial. */
  cam?: { pockets: number; throughHoles: number; undersidePockets?: number };
  /** Pieces CAM cuts when the part has copies, by name. Mirrored copies are cut as their own shape. */
  pieces?: { names: string[]; mirrored: string[] };
  /**
   * The part planned alone on a board, as the app plans it, with the default bit and settings and tabs holding it. A
   * summary for checking the design: no program comes out of it, and nothing here says one is safe to run.
   */
  toolpaths?: CadToolpathSummary;
}

export interface CadToolpathSummary {
  bit: number;
  minutes: number;
  operations: { label: string; depth: number; steps: number }[];
  warnings: string[];
  /** What would stop the job in the app: broken safety rules, or something coming loose. */
  blocked: string[];
  /** Openings Subtract and Joint steps make from the top or through, and whether the bit reaches the corners of the tool fitting each. */
  cornerReach?: CadCornerReach[];
  /** Notches and sharp corners the outline and hole paths can't reach, side A's, in the planner's part coordinates. */
  uncut?: Omit<OutlineNotches, 'part'>[];
}

export interface CadReport {
  ok: boolean;
  status: string;
  errors: CadReportIssue[];
  warnings: CadReportIssue[];
  parts: CadReportPart[];
  /** Present when any part is placed. */
  assembly?: CadAssemblyReport;
  /**
   * What each step relating parts refers to and what it came to, in design order: the face a part is drawn on, with that
   * face's frame in words, part patterns, and the openings each Subtract or Joint step makes.
   */
  steps?: (CadStepReportEntry & { frameInWords?: string })[];
  /** V4-only ordered history and physical state. Generation remains separate from this after-generation stream. */
  spatial?: CadSpatialReport;
}

export interface CadInspection {
  document: CadDocument;
  report: CadReport;
  parts: EvaluatedCadPart[];
  /** Derived state only; never substitute its read-only projection for document when editing or saving. */
  evaluation?: CadEvaluation;
}
