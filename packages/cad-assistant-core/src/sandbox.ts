import type { CadDocument, EvaluatedCadPart } from '@wbcnc/cad';
import type { CadDrawing, CadEditResult, CadViewSelection } from '@wbcnc/cad-script';

export interface CadSandboxCheckOptions {
  views?: CadViewSelection;
  bit?: number;
  toolpaths?: boolean;
  signal?: AbortSignal;
}

export interface CadSandboxFinalizeOptions {
  bit?: number;
  signal?: AbortSignal;
}

export interface CadSandboxRenderViewsOptions {
  views?: CadViewSelection;
  signal?: AbortSignal;
}

/** Execution boundary for running untrusted design scripts, final verification, and orthographic view rendering. */
export interface CadSandbox {
  check(source: string, base: CadDocument, options?: CadSandboxCheckOptions): Promise<CadEditResult>;
  finalize(checked: CadEditResult, options?: CadSandboxFinalizeOptions): Promise<CadEditResult>;
  renderViews(
    document: CadDocument,
    parts: readonly EvaluatedCadPart[],
    options?: CadSandboxRenderViewsOptions
  ): Promise<CadDrawing[]> | CadDrawing[];
}
