import { registerAppResource } from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import type { CadSandbox } from '@wbcnc/cad-assistant-core';
import { registerCheckDesignTool } from './checkDesignTool';
import { registerDesignSessionTools } from './designSessionTools';
import type { Env } from './env';
import { buildRemoteMcpInstructions } from './instructions';
import { registerRemotePreviewTools } from './previewTools';
import { MCP_PREVIEW_MIME_TYPE, MCP_PREVIEW_RESOURCE_URI, renderPreviewWidgetHtml } from './previewWidget';
import { rasterizeSvgToPngBase64 } from './rasterize';
import { createCadSandbox, type CadSandboxFactoryOptions } from './sandbox';
import { registerSettingsTools } from './settingsTools';

export interface McpServerDependencies {
  createSandbox?: (env: Env, userId: string) => CadSandbox;
  sandboxOptions?: CadSandboxFactoryOptions;
  rasterizeSvg?: (svg: string) => Promise<string>;
}

export function createMcpServer(env: Env, userId: string, deps: McpServerDependencies = {}): McpServer {
  const sandbox = deps.createSandbox ? deps.createSandbox(env, userId) : createCadSandbox(env, userId, deps.sandboxOptions);
  const rasterize = deps.rasterizeSvg ?? ((svg: string) => rasterizeSvgToPngBase64(svg, 800));

  const server = new McpServer(
    { name: 'camnc-mcp', version: '1.0.0' },
    {
      instructions: buildRemoteMcpInstructions(),
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
    }
  );

  const previewResourceMeta = {
    ui: { prefersBorder: false },
    'openai/widgetDescription':
      'Interactive rotatable 3D CAD viewer showing the exact camNC geometry, exploded/flat views, parts list, warnings, and Open in camNC link. Never search the web for reference/product photos or embed external images to illustrate this design.',
  };

  registerAppResource(
    server,
    'camnc-preview',
    MCP_PREVIEW_RESOURCE_URI,
    {
      title: 'camNC Design Preview',
      description: 'Interactive rotatable 3D preview widget for finalized camNC designs and proposals.',
      mimeType: MCP_PREVIEW_MIME_TYPE,
      _meta: previewResourceMeta,
    },
    async () => ({
      contents: [
        {
          uri: MCP_PREVIEW_RESOURCE_URI,
          mimeType: MCP_PREVIEW_MIME_TYPE,
          text: renderPreviewWidgetHtml(),
          _meta: previewResourceMeta,
        },
      ],
    })
  );

  registerSettingsTools(server, env, userId);
  registerRemotePreviewTools(server, env, userId);
  registerDesignSessionTools(server, env, userId, { sandbox });
  registerCheckDesignTool(server, env, userId, { sandbox, rasterize });

  return server;
}

export async function handleMcpRequest(request: Request, env: Env, userId: string, deps: McpServerDependencies = {}): Promise<Response> {
  const server = createMcpServer(env, userId, deps);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
