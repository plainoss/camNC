import { describe, expect, it } from 'vitest';
import { carvingPngFromImage, imageFromTransfer } from './externalImage';

const kExpectedSvgMessage =
  'Drop a PNG, JPEG, WebP, or GIF image here — to carve an SVG file directly, import it in Quick Carve instead of the reference-image assistant.';

const svgMarkup = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20"/></svg>';

function makeTransfer(files: File[]) {
  const data = new DataTransfer();
  for (const file of files) data.items.add(file);
  return data;
}

async function makePngFile(name = 'art.png', type = 'image/png') {
  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 16;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(4, 4, 8, 8);
  const blob = await new Promise<Blob>(resolve => canvas.toBlob(b => resolve(b!), 'image/png'));
  return new File([blob], name, { type });
}

describe('imageFromTransfer', () => {
  it('picks up SVG files with image/svg+xml or empty MIME types, as well as raster images', () => {
    expect(imageFromTransfer(null)).toBeNull();

    const svgWithMime = new File([svgMarkup], 'logo.svg', { type: 'image/svg+xml' });
    expect(imageFromTransfer(makeTransfer([svgWithMime]))).toBe(svgWithMime);

    const svgEmptyMime = new File([svgMarkup], 'logo.svg', { type: '' });
    expect(imageFromTransfer(makeTransfer([svgEmptyMime]))).toBe(svgEmptyMime);

    const svgzEmptyMime = new File([svgMarkup], 'logo.SVGZ', { type: '' });
    expect(imageFromTransfer(makeTransfer([svgzEmptyMime]))).toBe(svgzEmptyMime);

    const pngEmptyMime = new File(['png'], 'photo.png', { type: '' });
    expect(imageFromTransfer(makeTransfer([pngEmptyMime]))).toBe(pngEmptyMime);

    const textFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    expect(imageFromTransfer(makeTransfer([textFile]))).toBeNull();
    expect(imageFromTransfer(makeTransfer([textFile, svgEmptyMime]))).toBe(svgEmptyMime);
  });

  it('falls back to DataTransfer.files when items is empty', () => {
    const svgFile = new File([svgMarkup], 'fallback.svg', { type: '' });
    const textFile = new File(['hello'], 'readme.md', { type: 'text/markdown' });
    const mockTransfer = {
      items: [] as unknown as DataTransferItemList,
      files: [textFile, svgFile] as unknown as FileList,
    } as DataTransfer;
    expect(imageFromTransfer(mockTransfer)).toBe(svgFile);
  });
});

describe('carvingPngFromImage', () => {
  it('rejects SVG files by MIME type, filename extension, or content sniff with Quick Carve guidance', async () => {
    const xmlSvg = `<?xml version="1.0" encoding="UTF-8"?>\n${svgMarkup}`;
    const svgCases = [
      new File([svgMarkup], 'icon.svg', { type: 'image/svg+xml' }),
      new File([svgMarkup], 'icon.svg', { type: '' }),
      new File([svgMarkup], 'icon.svgz', { type: '' }),
      new File([svgMarkup], 'unnamed', { type: '' }),
      new File([svgMarkup], 'pasted.txt', { type: 'text/plain' }),
      new File([xmlSvg], 'vector.xml', { type: 'application/xml' }),
    ];

    for (const file of svgCases) {
      await expect(carvingPngFromImage(file)).rejects.toThrow(kExpectedSvgMessage);
    }
  });

  it('rejects non-SVG unsupported files and unreadable raster blobs cleanly', async () => {
    await expect(carvingPngFromImage(new File(['not an svg'], 'notes.txt', { type: 'text/plain' }))).rejects.toThrow(
      'Drop or paste an image: PNG, JPEG, WebP or GIF.'
    );
    await expect(carvingPngFromImage(new File(['corrupt'], 'bad.png', { type: 'image/png' }))).rejects.toThrow(
      'This file could not be read as an image.'
    );
  });

  it('returns small PNG files directly', async () => {
    const png = await makePngFile();
    await expect(carvingPngFromImage(png)).resolves.toBe(png);
  });
});
