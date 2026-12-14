import { serializeCamncProjectFile, type CadDocument } from '@wbcnc/cad';
import { activeStudioOf, type CamJobV1, type ProjectDesignV1 } from './jobDb';

/**
 * A design as a file: the whole document, with every part's features, sketches, variables and planes. It opens again
 * as a new project (Projects → Open, or dropped on the page), and specs and scripts load it the same way.
 */
export function designFileText(document: CadDocument): string {
  return `${JSON.stringify(document, null, 1)}\n`;
}

/** The design's name, kept to characters every file system takes, as a `.json` file. */
export function designFileName(document: Pick<CadDocument, 'name'>): string {
  const name = document.name
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '');
  return `${name || 'design'}.json`;
}

/** Pretty-printed multi-studio project envelope JSON. */
export function projectFileText(name: string, design: ProjectDesignV1, activeOverride?: CadDocument): string {
  const studios = design.studios.map(studio => (activeOverride && studio.id === design.activeStudioId ? activeOverride : studio.draft));
  const envelope = serializeCamncProjectFile({
    name,
    studios,
    activeStudioId: design.activeStudioId,
  });
  return `${JSON.stringify(envelope, null, 1)}\n`;
}

/** Hand the design to the browser as a download. */
export function downloadDesignFile(document: CadDocument) {
  const a = window.document.createElement('a');
  a.href = URL.createObjectURL(new Blob([designFileText(document)], { type: 'application/json' }));
  a.download = designFileName(document);
  a.click();
  // Revoke after the download has been triggered.
  setTimeout(() => URL.revokeObjectURL(a.href));
}

/** Export a single-studio job as a `CadDocument` `.json` or a multi-studio job as a `camnc-project` `.json`. */
export function downloadProjectDesignFile(job: CamJobV1, activeOverride?: CadDocument) {
  if (!job.design) return;
  if (job.design.studios.length <= 1) {
    downloadDesignFile(activeOverride ?? activeStudioOf(job.design).draft);
    return;
  }
  const text = projectFileText(job.name, job.design, activeOverride);
  const a = window.document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = designFileName({ name: job.name || 'project' });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href));
}
