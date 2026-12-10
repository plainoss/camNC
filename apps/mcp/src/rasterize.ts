import { initWasm, Resvg } from '@resvg/resvg-wasm';
import resvgWasm from './generated/resvg.wasm';

let initialized: Promise<void> | undefined;

async function ensureResvgInitialized(): Promise<void> {
  if (!initialized) {
    initialized = initWasm(resvgWasm).catch(error => {
      if (error instanceof Error && error.message.includes('Already initialized')) return;
      initialized = undefined;
      throw error;
    });
  }
  await initialized;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Rasterizes a CAD view SVG into a base64 PNG (capped at 800 px width) using `@resvg/resvg-wasm`. */
export async function rasterizeSvgToPngBase64(svg: string, maxWidth = 800): Promise<string> {
  await ensureResvgInitialized();
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: maxWidth },
    background: 'white',
  });
  try {
    const rendered = resvg.render();
    try {
      return bytesToBase64(rendered.asPng());
    } finally {
      rendered.free();
    }
  } finally {
    resvg.free();
  }
}
