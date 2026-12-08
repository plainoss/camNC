import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import TimingReporter from '../../scripts/test-timings.mjs';

export default defineConfig({
  resolve: { alias: { '@wbcnc/cad-script': fileURLToPath(new URL('./src/index.ts', import.meta.url)) } },
  test: {
    environment: 'node',
    setupFiles: ['src/testSetup.ts'],
    // Use all cores on CI (4 vCPU) while capping worker memory and RPC contention locally.
    maxWorkers: Math.min(availableParallelism(), 4),
    // Checks solve designs and plan their toolpaths, which takes seconds when the machine is busy.
    testTimeout: 30_000,
    reporters: ['default', new TimingReporter({ suite: 'cad-script' }), '@mergifyio/vitest'],
  },
});
