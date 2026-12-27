/// <reference types="@vitest/browser/providers/playwright" />
import { opencvStaticPlugin } from '@wbcnc/load-opencv/vite';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  plugins: [opencvStaticPlugin()],
  test: {
    globals: false,
    // Vitest's default reporters, plus Mergify's.
    reporters: ['default', ...(process.env.GITHUB_ACTIONS === 'true' ? ['github-actions'] : []), '@mergifyio/vitest'],
    // OpenCV work is CPU-bound and shares CI's small runner with the other packages' suites.
    testTimeout: 60_000,
    // environment: 'jsdom',
    // opencv tests don't seem to work with jsdom as setup right now.
    browser: {
      screenshotFailures: false,
      enabled: true,
      headless: true,
      provider: 'playwright',
      // Mock keychain: otherwise macOS asks for "Chromium Safe Storage" access on every run.
      instances: [{ browser: 'chromium', launch: { args: ['--use-mock-keychain', '--password-store=basic'] } }],
    },
  },
  // Pre-bundled up front: optimizing these on the fly reloads the test page mid-run (flaky CI timeouts).
  optimizeDeps: {
    include: [
      '@wbcnc/video-worker-utils > three',
      '@wbcnc/video-worker-utils > react-device-detect',
      'react',
      'react/jsx-dev-runtime',
      'react-dom/client',
      'lucide-react',
      'uuid',
      'zustand',
      '@zip.js/zip.js',
      '@wbcnc/ui > sonner',
      '@wbcnc/ui > @radix-ui/react-slot',
      '@wbcnc/ui > @radix-ui/react-dialog',
      '@wbcnc/ui > class-variance-authority',
      '@wbcnc/ui > clsx',
      '@wbcnc/ui > tailwind-merge',
    ],
  },
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
});
