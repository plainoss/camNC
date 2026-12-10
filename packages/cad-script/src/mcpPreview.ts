import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { parseCadDocument } from '@wbcnc/cad';
import { buildAssemblyPreview } from '@wbcnc/cad-mesh';
import { z } from 'zod';

const packageDir = fileURLToPath(new URL('../', import.meta.url));

export const PREVIEW_RESOURCE_URI = 'ui://camnc/preview.html';

export const PREVIEW_TOOL_META = {
  ui: { resourceUri: PREVIEW_RESOURCE_URI },
} as const;

export const PREVIEW_PANE_META = {
  ui: { resourceUri: PREVIEW_RESOURCE_URI },
  'com.google.antigravity/ui': {
    entrypoints: [{ type: 'aux_pane', title: 'camNC 3D Preview' }],
  },
} as const;

const designNamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const designNameSchema = z
  .string()
  .regex(designNamePattern, 'Letters, digits, - and _ only, such as "bookshelf".')
  .describe('The design\'s file name without extension, such as "bookshelf".');

/** Saved `.json` design names in `dir`, newest first. */
export async function listSavedDesigns(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const dated = await Promise.all(
    entries
      .filter(entry => entry.endsWith('.json'))
      .map(entry => entry.slice(0, -'.json'.length))
      .filter(name => designNamePattern.test(name))
      .map(async name => {
        try {
          const info = await stat(path.join(dir, `${name}.json`));
          return info.isFile() ? { name, mtimeMs: info.mtimeMs } : null;
        } catch {
          return null;
        }
      })
  );
  return dated
    .filter((entry): entry is { name: string; mtimeMs: number } => entry !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
    .map(entry => entry.name);
}

/** Lightweight summary returned in `structuredContent` so tool results stay well under the 1 MiB trajectory cap. */
export function summarizeCheckPayload(name: string, ok: boolean, reportJson: string): Record<string, unknown> {
  const errors: string[] = [];
  let partCount: number | undefined;
  let warningsCount: number | undefined;
  try {
    const parsed = JSON.parse(reportJson) as {
      parts?: unknown[];
      warnings?: unknown[];
      errors?: ({ message?: string } | string)[];
      typeErrors?: string[];
      scriptError?: string;
    };
    if (Array.isArray(parsed.parts)) partCount = parsed.parts.length;
    if (Array.isArray(parsed.warnings)) warningsCount = parsed.warnings.length;
    if (typeof parsed.scriptError === 'string' && parsed.scriptError) errors.push(parsed.scriptError);
    if (Array.isArray(parsed.typeErrors)) errors.push(...parsed.typeErrors.slice(0, 10));
    if (Array.isArray(parsed.errors)) {
      for (const item of parsed.errors.slice(0, 10)) {
        if (typeof item === 'string') errors.push(item);
        else if (item && typeof item.message === 'string') errors.push(item.message);
      }
    }
  } catch {
    if (!ok) errors.push(reportJson.slice(0, 400));
  }
  return {
    name,
    ok,
    revision: Date.now(),
    ...(partCount !== undefined && { partCount }),
    ...(warningsCount !== undefined && { warningsCount }),
    ...(errors.length > 0 && { errors }),
  };
}

export interface PreviewAppOptions {
  /** Override the bundled `dist/mcp-app.html` path (used in dev or tests). */
  htmlPath?: string;
}

/** Registers the `ui://camnc/preview.html` resource, the `preview_design` tool, and the app-only `read_design_preview` tool. */
export function registerPreviewApp(server: McpServer, dir: string, options: PreviewAppOptions = {}): void {
  const resolveHtmlPath = () => options.htmlPath ?? process.env.CAMNC_MCP_APP_HTML ?? path.join(packageDir, 'dist', 'mcp-app.html');

  registerAppResource(
    server,
    'camNC 3D Preview',
    PREVIEW_RESOURCE_URI,
    {
      description: 'Interactive rotatable 3D preview of a checked camNC design.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      const htmlPath = resolveHtmlPath();
      let html: string;
      try {
        html = await readFile(htmlPath, 'utf8');
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`MCP 3D preview bundle not found at ${htmlPath}. Run "pnpm --filter @wbcnc/cad-script build" first. (${reason})`);
      }
      return {
        contents: [
          {
            uri: PREVIEW_RESOURCE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      };
    }
  );

  registerAppTool(
    server,
    'preview_design',
    {
      title: 'Preview 3D Design',
      description:
        'Open an interactive rotatable 3D preview of a previously checked design in this folder. Omit `name` to preview the most recently saved design.',
      inputSchema: {
        name: designNameSchema.optional(),
      },
      _meta: PREVIEW_PANE_META,
      annotations: { title: 'Preview 3D design', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const available = await listSavedDesigns(dir);
      const target = name ?? available[0];
      if (!target) {
        return {
          content: [{ type: 'text' as const, text: `No checked designs found in ${dir}. Run check_design or insert_cupboard first.` }],
          structuredContent: { ok: false, errors: [`No checked designs found in ${dir}.`], available },
          isError: true,
        };
      }
      const file = path.join(dir, `${target}.json`);
      try {
        const doc = parseCadDocument(JSON.parse(await readFile(file, 'utf8')));
        return {
          content: [{ type: 'text' as const, text: `Previewing ${target} (${doc.parts.length} parts) from ${file}.` }],
          structuredContent: { name: target, ok: true, revision: Date.now(), partCount: doc.parts.length, available },
          isError: false,
        };
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        return {
          content: [{ type: 'text' as const, text: `Could not open ${target}.json: ${message}` }],
          structuredContent: { name: target, ok: false, errors: [message], available },
          isError: true,
        };
      }
    }
  );

  registerAppTool(
    server,
    'read_design_preview',
    {
      title: 'Read 3D Preview Meshes',
      description: 'App-only tool returning compact base64 triangle meshes for the 3D preview iframe.',
      inputSchema: {
        name: designNameSchema.optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
      annotations: {
        title: 'Read 3D preview meshes',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const available = await listSavedDesigns(dir);
      const target = name ?? available[0];
      if (!target) {
        return {
          content: [{ type: 'text' as const, text: `No checked designs found in ${dir}.` }],
          structuredContent: { error: `No checked designs found in ${dir}.`, available },
          isError: true,
        };
      }
      const file = path.join(dir, `${target}.json`);
      try {
        const doc = parseCadDocument(JSON.parse(await readFile(file, 'utf8')));
        const preview = buildAssemblyPreview(doc, target);
        return {
          content: [{ type: 'text' as const, text: `Loaded 3D preview for ${target} (${preview.meshes.length} bodies).` }],
          structuredContent: { preview, available },
          isError: false,
        };
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        return {
          content: [{ type: 'text' as const, text: `Could not build 3D preview for ${target}: ${message}` }],
          structuredContent: { error: message, available },
          isError: true,
        };
      }
    }
  );
}
