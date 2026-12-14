import { useEffect, useRef } from 'react';
import { releaseSvgAssets } from './svgAssets';

interface SvgAssetSession {
  owners: number;
  generation: number;
}
const sessions = new Map<string, SvgAssetSession>();

/** Own imported source for the document editor, independently of whether its
 * assistant dock is open. Multiple views of the same document share ownership.
 */
function retainSvgAssetSession(documentId: string): () => void {
  let session = sessions.get(documentId);
  if (!session) {
    session = { owners: 0, generation: 0 };
    sessions.set(documentId, session);
  }
  session.owners++;
  session.generation++;
  let retained = true;
  return () => {
    if (!retained) return;
    retained = false;
    session.owners--;
    if (session.owners) return;
    const generation = ++session.generation;
    // StrictMode replays effects synchronously. Wait for a possible reacquisition
    // before clearing source, while still releasing departed documents promptly.
    queueMicrotask(() => {
      if (session.owners || session.generation !== generation) return;
      sessions.delete(documentId);
      releaseSvgAssets(documentId);
    });
  };
}

export function useSvgAssetSession(documentId: string): void {
  useEffect(() => retainSvgAssetSession(documentId), [documentId]);
}

/** Retains imported SVG sources for all Part Studio tabs in a project without releasing other tabs on switch. */
export function useProjectSvgAssetSessions(studioIds: readonly string[]): void {
  const heldRef = useRef(new Map<string, () => void>());

  useEffect(() => {
    const held = heldRef.current;
    const wanted = new Set(studioIds);
    for (const [id, release] of held) {
      if (!wanted.has(id)) {
        held.delete(id);
        release();
      }
    }
    for (const id of studioIds) {
      if (!held.has(id)) {
        held.set(id, retainSvgAssetSession(id));
      }
    }
  }, [studioIds]);

  useEffect(() => {
    const held = heldRef.current;
    return () => {
      for (const release of held.values()) release();
      held.clear();
    };
  }, []);
}
