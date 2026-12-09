import { createClerkClient } from '@clerk/backend';
import type { Env } from './env';

export interface McpAuthResult {
  userId: string;
  scopes?: string[];
  clientId?: string;
}

export interface McpAuth {
  authenticate(request: Request, env: Env): Promise<McpAuthResult | null>;
}

const PRM_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
};

export const PRM_PATHS = new Set(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']);

export function handleProtectedResourceMetadata(request: Request, env: Env): Response {
  const pathname = new URL(request.url).pathname;
  if (request.method === 'OPTIONS') {
    console.info('[mcp:prm]', { method: request.method, pathname, status: 204 });
    return new Response(null, { status: 204, headers: PRM_CORS_HEADERS });
  }
  if (request.method !== 'GET') {
    console.info('[mcp:prm]', { method: request.method, pathname, status: 405 });
    return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { ...PRM_CORS_HEADERS, Allow: 'GET, OPTIONS' } });
  }
  console.info('[mcp:prm]', { method: request.method, pathname, status: 200 });
  return Response.json(
    {
      resource: env.MCP_RESOURCE_URL,
      authorization_servers: [env.CLERK_ISSUER_URL],
      scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
      bearer_methods_supported: ['header'],
    },
    {
      status: 200,
      headers: {
        ...PRM_CORS_HEADERS,
        'Cache-Control': 'public, max-age=300',
      },
    }
  );
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get('Authorization');
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token ? token : null;
}

export function unauthorizedMcpResponse(request: Request): Response {
  const origin = new URL(request.url).origin;
  return Response.json(
    { error: 'unauthorized' },
    {
      status: 401,
      headers: {
        'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      },
    }
  );
}

export const clerkMcpAuth: McpAuth = {
  async authenticate(request, env) {
    const pathname = new URL(request.url).pathname;
    if (!extractBearerToken(request)) {
      console.info('[mcp:auth]', { method: request.method, pathname, status: 401, hasAuthHeader: false, reason: 'missing_bearer_token' });
      return null;
    }
    const clerk = createClerkClient({
      secretKey: env.CLERK_SECRET_KEY,
      publishableKey: env.CLERK_PUBLISHABLE_KEY,
      jwtKey: env.CLERK_JWT_KEY,
    });
    try {
      const state = await clerk.authenticateRequest(request, {
        acceptsToken: 'oauth_token',
        audience: env.MCP_RESOURCE_URL,
        jwtKey: env.CLERK_JWT_KEY,
      });
      if (!state.isAuthenticated) {
        console.info('[mcp:auth]', {
          method: request.method,
          pathname,
          status: 401,
          hasAuthHeader: true,
          reason: typeof state.reason === 'string' ? state.reason : 'unauthenticated',
        });
        return null;
      }
      const auth = state.toAuth();
      if (auth.tokenType !== 'oauth_token' || typeof auth.userId !== 'string' || !auth.userId) {
        console.info('[mcp:auth]', { method: request.method, pathname, status: 401, hasAuthHeader: true, reason: 'invalid_token_claims' });
        return null;
      }
      return {
        userId: auth.userId,
        scopes: auth.scopes,
        clientId: auth.clientId ?? undefined,
      };
    } catch (error) {
      console.info('[mcp:auth]', {
        method: request.method,
        pathname,
        status: 401,
        hasAuthHeader: true,
        reason: error instanceof Error ? error.message : 'clerk_authenticate_error',
      });
      return null;
    }
  },
};
