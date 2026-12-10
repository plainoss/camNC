import { clerkMcpAuth, handleProtectedResourceMetadata, PRM_PATHS, unauthorizedMcpResponse, type McpAuth } from './auth';
import { decodeBridgeTicket } from './bridge';
import type { Env } from './env';
import { handleMcpRequest, type McpServerDependencies } from './mcpServer';
import { isOriginAllowed } from './origin';

export { DesignBridge } from './bridge';

const MCP_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
};

function withCorsHeaders(response: Response, headers: Record<string, string>): Response {
  const next = new Headers(response.headers);
  for (const [key, value] of Object.entries(headers)) {
    next.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: next,
  });
}

export interface McpWorkerDependencies extends McpServerDependencies {
  auth?: McpAuth;
}

export function createHandler(deps: McpWorkerDependencies = {}): ExportedHandler<Env> {
  const auth = deps.auth ?? clerkMcpAuth;

  return {
    async fetch(request, env) {
      const url = new URL(request.url);

      if (PRM_PATHS.has(url.pathname)) {
        return handleProtectedResourceMetadata(request, env);
      }

      if (url.pathname === '/bridge') {
        if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
          return new Response('Expected WebSocket upgrade', { status: 426 });
        }
        if (!isOriginAllowed(request.headers.get('Origin'), env.ALLOWED_ORIGINS)) {
          return new Response('Origin not allowed', { status: 403 });
        }
        const decoded = decodeBridgeTicket(url.searchParams.get('ticket'));
        if (!decoded) {
          return Response.json({ error: 'invalid_ticket' }, { status: 401 });
        }
        const stub = env.DESIGN_BRIDGE.get(env.DESIGN_BRIDGE.idFromName(decoded.userId));
        return stub.fetch(request);
      }

      if (url.pathname === '/mcp') {
        if (request.method === 'OPTIONS') {
          return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
        }
        const authResult = await auth.authenticate(request, env);
        if (!authResult) {
          console.info('[mcp:request]', {
            method: request.method,
            pathname: url.pathname,
            status: 401,
            hasAuthHeader: request.headers.has('authorization'),
            reason: 'unauthorized',
          });
          return withCorsHeaders(unauthorizedMcpResponse(request), MCP_CORS_HEADERS);
        }
        if (env.MCP_LIMITER) {
          const { success } = await env.MCP_LIMITER.limit({ key: authResult.userId });
          if (!success) {
            return withCorsHeaders(Response.json({ error: 'rate_limited' }, { status: 429 }), MCP_CORS_HEADERS);
          }
        }
        const mcpResponse = await handleMcpRequest(request, env, authResult.userId, deps);
        return withCorsHeaders(mcpResponse, MCP_CORS_HEADERS);
      }

      if (url.pathname.startsWith('/.well-known/')) {
        console.info('[mcp:well-known]', { method: request.method, pathname: url.pathname, status: 404 });
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    },
  };
}

export default createHandler();
