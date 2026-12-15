import previewWidgetHtml from './generated/preview-widget.txt';

export const MCP_PREVIEW_RESOURCE_URI = 'ui://camnc/preview';
export const MCP_PREVIEW_MIME_TYPE = 'text/html;profile=mcp-app';

/**
 * Self-contained interactive 3D MCP App HTML widget for `ui://camnc/preview`.
 * Built from `preview-app/` via esbuild (`scripts/build-sandbox.mjs`) into `src/generated/preview-widget.txt`.
 */
export function renderPreviewWidgetHtml(): string {
  return previewWidgetHtml;
}
