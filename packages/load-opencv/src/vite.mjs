import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute path to the canonical `opencv_js.js` asset inside `@wbcnc/load-opencv`. */
export const OPENCV_JS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'opencv_js.js');

function serveOpenCvMiddleware(req, res, next) {
  const pathname = req.url?.split('?')[0];
  if (pathname !== '/opencv_js.js') return next();
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.end(readFileSync(OPENCV_JS_PATH));
}

/**
 * Serves `/opencv_js.js` in Vite/Vitest dev & preview servers and emits `opencv_js.js`
 * into the production build output directory.
 */
export function opencvStaticPlugin() {
  return {
    name: 'wbcnc-opencv-static',
    configureServer(server) {
      server.middlewares.use(serveOpenCvMiddleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(serveOpenCvMiddleware);
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'opencv_js.js',
        source: readFileSync(OPENCV_JS_PATH),
      });
    },
  };
}
