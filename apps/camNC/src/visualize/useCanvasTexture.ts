import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CanvasTexture, LinearFilter } from 'three';

export interface CanvasTextureHandle {
  texture: CanvasTexture;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
}

const disposedTextures = new WeakSet<CanvasTexture>();

function disposeTextureOnce(texture: CanvasTexture | null | undefined) {
  if (!texture || disposedTextures.has(texture)) return;
  disposedTextures.add(texture);
  texture.dispose();
}

function createCanvasTexture(width: number, height: number): CanvasTextureHandle {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const texture = new CanvasTexture(canvas);
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = false;
  const ctx = canvas.getContext('2d')!;
  return { texture, canvas, ctx };
}

/**
 * useCanvasTexture manages a CanvasTexture whose size is driven by the
 * `width` / `height` parameters. Whenever the requested dimensions change, the
 * hook disposes the old GPU texture and allocates a new one; the caller is
 * responsible for drawing onto the returned 2-D context.
 */
export function useCanvasTexture(width: number, height: number): CanvasTextureHandle {
  const [texture, setTexture] = useState(() => createCanvasTexture(width, height).texture);
  const canvasRef = useRef<HTMLCanvasElement>(texture.image as HTMLCanvasElement);
  const ctxRef = useRef<CanvasRenderingContext2D>(canvasRef.current.getContext('2d')!);
  const textureRef = useRef<CanvasTexture | null>(texture);

  useLayoutEffect(() => {
    if (canvasRef.current.width === width && canvasRef.current.height === height) return;

    // Dispose old GPU texture to free memory
    disposeTextureOnce(texture);

    const next = createCanvasTexture(width, height);
    canvasRef.current = next.canvas;
    ctxRef.current = next.ctx;
    textureRef.current = next.texture;
    setTexture(next.texture);
  }, [width, height, texture]);

  useEffect(
    () => () => {
      disposeTextureOnce(textureRef.current);
      textureRef.current = null;
    },
    []
  );

  return {
    texture,
    canvas: canvasRef.current,
    ctx: ctxRef.current,
  };
}
