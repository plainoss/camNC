import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

const packageDir = fileURLToPath(new URL('./', import.meta.url));

export default defineConfig({
  root: path.join(packageDir, 'mcp-app'),
  plugins: [viteSingleFile()],
  build: {
    outDir: path.join(packageDir, 'dist'),
    emptyOutDir: true,
    cssMinify: true,
    minify: true,
    rollupOptions: {
      input: path.join(packageDir, 'mcp-app', 'mcp-app.html'),
    },
  },
});
