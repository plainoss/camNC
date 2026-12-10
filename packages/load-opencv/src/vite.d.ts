export declare const OPENCV_JS_PATH: string;

export interface OpenCvStaticPlugin {
  name: string;
  configureServer(server: { middlewares: { use: (handler: (req: any, res: any, next: () => void) => void) => void } }): void;
  configurePreviewServer(server: { middlewares: { use: (handler: (req: any, res: any, next: () => void) => void) => void } }): void;
  generateBundle(this: { emitFile: (file: { type: 'asset'; fileName: string; source: Uint8Array }) => void }): void;
}

export declare function opencvStaticPlugin(): OpenCvStaticPlugin;
