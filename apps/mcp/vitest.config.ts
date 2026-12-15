import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';
import { buildSandboxAssets } from './scripts/build-sandbox.mjs';

export default defineWorkersConfig(async () => {
  await buildSandboxAssets();
  return {
    test: {
      reporters: ['default', ...(process.env.GITHUB_ACTIONS === 'true' ? ['github-actions'] : []), 'junit'],
      outputFile: { junit: 'test-results/junit/worker.xml' },
      setupFiles: ['test/apply-migrations.ts'],
      poolOptions: {
        workers: {
          // Open WebSockets keep Durable Objects alive past a test; tests use distinct userIds/rooms.
          isolatedStorage: false,
          singleWorker: true,
          wrangler: { configPath: './wrangler.jsonc' },
          miniflare: {
            compatibilityDate: '2026-03-01',
            d1Databases: ['DB'],
            bindings: {
              CAMNC_APP_URL: 'https://run.camnc.app',
              MCP_RESOURCE_URL: 'https://mcp.test/mcp',
              CLERK_ISSUER_URL: 'https://clerk.camnc.app',
              ALLOWED_ORIGINS: 'https://run.camnc.app,https://*.workers.dev',
            },
          },
        },
      },
    },
  };
});
