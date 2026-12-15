import type { Texture } from 'three';
import { create } from 'zustand';

interface DepthTexturesState {
  maskTexture: Texture | null;
  bgTexture: Texture | null;
  setMaskTexture: (texture: Texture | null) => void;
  setBgTexture: (texture: Texture | null) => void;
}

/**
 * Ephemeral GPU textures produced by the depth blend worker.
 * Kept in a plain (non-Immer) store so Three.js Texture instances are never proxied or serialized.
 */
export const useDepthTexturesStore = create<DepthTexturesState>(set => ({
  maskTexture: null,
  bgTexture: null,
  setMaskTexture: maskTexture => set({ maskTexture }),
  setBgTexture: bgTexture => set({ bgTexture }),
}));

export const useMaskTexture = () => useDepthTexturesStore(state => state.maskTexture);
export const useBgTexture = () => useDepthTexturesStore(state => state.bgTexture);
export const useSetMaskTexture = () => useDepthTexturesStore(state => state.setMaskTexture);
export const useSetBgTexture = () => useDepthTexturesStore(state => state.setBgTexture);
