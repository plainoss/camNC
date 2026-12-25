import { carvingOperations, type BoardCarving } from '@wbcnc/cam';
import { prepareCarvingGeometry, type PrepareCarvingGeometryInput } from './prepareGeometry';

export type CamWorkerRequest =
  | { kind: 'prepare'; input: PrepareCarvingGeometryInput }
  | { kind?: undefined; carving: BoardCarving; thickness: number };

self.onmessage = (event: MessageEvent<CamWorkerRequest>) => {
  try {
    if (event.data.kind === 'prepare') {
      self.postMessage({ result: prepareCarvingGeometry(event.data.input) });
      return;
    }
    self.postMessage({ operations: carvingOperations(event.data.carving, event.data.thickness) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'CAM check failed.' });
  }
};
