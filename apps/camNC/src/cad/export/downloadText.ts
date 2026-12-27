/** A file name the browser and every OS accept, from a part or design name. */
export function exportFileName(name: string, extension: string) {
  const base = name
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/^[.\s-]+|[.\s-]+$/g, '');
  return `${base || 'export'}.${extension}`;
}

/** Hand text to the browser as a download. */
export function downloadText(text: string, fileName: string, type: string) {
  downloadBlob(new Blob([text], { type }), fileName);
}

/** Hand binary bytes to the browser as a download. */
export function downloadBinary(bytes: Uint8Array, fileName: string, type: string) {
  downloadBlob(new Blob([new Uint8Array(bytes)], { type }), fileName);
}

function downloadBlob(blob: Blob, fileName: string) {
  const a = window.document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  a.click();
  // Revoke after the download has been triggered.
  setTimeout(() => URL.revokeObjectURL(a.href));
}
