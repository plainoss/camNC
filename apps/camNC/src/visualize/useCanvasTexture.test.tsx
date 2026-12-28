import { cleanup, render } from '@testing-library/react';
import { CanvasTexture, LinearFilter } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CanvasTextureHandle, useCanvasTexture } from './useCanvasTexture';

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

describe('useCanvasTexture', () => {
  it('disposes replaced textures once on resize and disposes the final active texture once on unmount', () => {
    const handles: CanvasTextureHandle[] = [];

    function Harness({ width, height }: { width: number; height: number }) {
      const handle = useCanvasTexture(width, height);
      handles.push(handle);
      return null;
    }

    const { rerender, unmount } = render(<Harness width={64} height={48} />);

    const tex1 = handles.at(-1)!.texture;
    expect(tex1).toBeInstanceOf(CanvasTexture);
    expect(handles.at(-1)!.canvas.width).toBe(64);
    expect(handles.at(-1)!.canvas.height).toBe(48);
    expect(tex1.minFilter).toBe(LinearFilter);
    expect(tex1.magFilter).toBe(LinearFilter);
    expect(tex1.generateMipmaps).toBe(false);

    const disposeSpy1 = vi.spyOn(tex1, 'dispose');

    // Re-rendering with the same dimensions keeps the active texture untouched.
    rerender(<Harness width={64} height={48} />);
    expect(handles.at(-1)!.texture).toBe(tex1);
    expect(disposeSpy1).not.toHaveBeenCalled();

    // Resizing disposes tex1 exactly once and creates tex2.
    rerender(<Harness width={128} height={96} />);
    const tex2 = handles.at(-1)!.texture;
    expect(tex2).not.toBe(tex1);
    expect(handles.at(-1)!.canvas.width).toBe(128);
    expect(handles.at(-1)!.canvas.height).toBe(96);
    expect(disposeSpy1).toHaveBeenCalledTimes(1);

    const disposeSpy2 = vi.spyOn(tex2, 'dispose');

    // A second resize disposes tex2 once and never double-disposes tex1.
    rerender(<Harness width={256} height={128} />);
    const tex3 = handles.at(-1)!.texture;
    expect(tex3).not.toBe(tex2);
    expect(handles.at(-1)!.canvas.width).toBe(256);
    expect(handles.at(-1)!.canvas.height).toBe(128);
    expect(disposeSpy1).toHaveBeenCalledTimes(1);
    expect(disposeSpy2).toHaveBeenCalledTimes(1);

    const disposeSpy3 = vi.spyOn(tex3, 'dispose');

    // Unmount disposes the final active texture once without touching previously disposed textures.
    unmount();
    expect(disposeSpy1).toHaveBeenCalledTimes(1);
    expect(disposeSpy2).toHaveBeenCalledTimes(1);
    expect(disposeSpy3).toHaveBeenCalledTimes(1);
  });
});
