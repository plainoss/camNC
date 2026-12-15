import type { CadDocument, CadPart } from '@wbcnc/cad';
import { loadSolidKernel, solidKernel } from '@wbcnc/cam';
import manifoldWasm from 'manifold-3d/manifold.wasm?url';
import { useEffect, useState } from 'react';
import { trackPending } from '@/lib/settled';

/** Whether any part or cut in `document` requires the Manifold solid kernel to evaluate its 3D mesh. */
export function documentNeedsSolidKernel(document: CadDocument): boolean {
  return (
    !!document.partCuts?.length ||
    document.parts.some(
      part =>
        !!(
          part.revolve ||
          part.slant ||
          part.direction ||
          part.drafts?.length ||
          part.addTo ||
          part.mergeAll ||
          part.intersect ||
          part.remove ||
          part.mirrorJoins?.length
        )
    )
  );
}

/** Whether `part` (and its owning `document`, if present) may require the Manifold solid kernel. */
export function partNeedsSolidKernel(part: CadPart, document?: CadDocument): boolean {
  if (document) return documentNeedsSolidKernel(document);
  return !!(
    part.revolve ||
    part.slant ||
    part.direction ||
    part.drafts?.length ||
    part.addTo ||
    part.mergeAll ||
    part.intersect ||
    part.remove ||
    part.mirrorJoins?.length
  );
}

/**
 * Lazily loads Manifold WASM on the main thread when `needed` is true and a Part Studio 3D view mounts, returning
 * whether the solid kernel is ready so components re-evaluate solid-backed parts once loaded.
 */
export function useSolidKernel(needed = true): boolean {
  const [ready, setReady] = useState(() => solidKernel() !== null);

  useEffect(() => {
    if (!needed) return;
    if (ready || solidKernel() !== null) {
      if (!ready) setReady(true);
      return;
    }
    let active = true;
    void trackPending('solve', loadSolidKernel(manifoldWasm)).then(
      () => {
        if (active) setReady(true);
      },
      () => {
        // Leave ready=false; affected parts already report that the solid kernel isn't loaded yet.
      }
    );
    return () => {
      active = false;
    };
  }, [needed, ready]);

  return ready;
}
