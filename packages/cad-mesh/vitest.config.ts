import { defineConfig } from 'vitest/config';
import TimingReporter from '../../scripts/test-timings.mjs';

export default defineConfig({
  test: {
    environment: 'node',
    reporters: ['default', new TimingReporter({ suite: 'cad-mesh' }), '@mergifyio/vitest'],
  },
});
