import type { Env } from '../src/env';

declare module 'cloudflare:test' {
  // oxlint-disable-next-line typescript/no-empty-object-type
  interface ProvidedEnv extends Env {}
}
