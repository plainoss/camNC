export interface DynamicWorkerModuleSpec {
  wasm?: ArrayBuffer;
  text?: string;
  data?: ArrayBuffer;
}

export interface DynamicWorkerCode {
  compatibilityDate: string;
  mainModule: string;
  modules: Record<string, string | DynamicWorkerModuleSpec>;
  globalOutbound?: null | Fetcher;
  env?: Record<string, unknown>;
}

export interface DynamicWorkerStub {
  getEntrypoint(): Fetcher;
}

export interface WorkerLoader {
  get(id: string | null, factory: () => DynamicWorkerCode | Promise<DynamicWorkerCode>): DynamicWorkerStub;
}

export interface Env {
  DB: D1Database;
  DESIGN_BRIDGE: DurableObjectNamespace;
  MCP_LIMITER?: RateLimit;
  LOADER?: WorkerLoader;
  CAMNC_APP_URL: string;
  MCP_RESOURCE_URL: string;
  CLERK_ISSUER_URL: string;
  ALLOWED_ORIGINS: string;
  CLERK_SECRET_KEY?: string;
  CLERK_PUBLISHABLE_KEY?: string;
  CLERK_JWT_KEY?: string;
}
