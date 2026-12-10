import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RESOURCE_MIME_TYPE, RESOURCE_URI_META_KEY } from '@modelcontextprotocol/ext-apps/server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { deserializeAssemblyPreview, type SerializedAssemblyPreview } from '@wbcnc/cad-mesh/previewCodec';
import { build as buildVite } from 'vite';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { runCheckCli } from './cliRun';
import { createCadScriptServer, type CadCheckRunner } from './mcp';
import { PREVIEW_RESOURCE_URI } from './mcpPreview';

const packageDir = fileURLToPath(new URL('../', import.meta.url));
let dir: string;
let appOutDir: string;
let previewHtmlPath: string;
let client: Client;
let closeServer: (() => Promise<void>) | undefined;

const inProcessCheck: CadCheckRunner = async (file, out, svg, viewArgs = []) => {
  try {
    const { code, stdout } = await runCheckCli([file, '--out', out, '--svg', svg, ...viewArgs], {
      cwd: packageDir,
      toolpaths: false,
    });
    const report = JSON.parse(stdout) as { ok?: unknown };
    return { report: stdout, ok: report.ok === true && code === 0 };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`The design checked out, but writing it failed: ${message}`);
  }
};

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'cad-script-mcp-'));
  appOutDir = await mkdtemp(path.join(tmpdir(), 'cad-script-mcp-app-'));
  await buildVite({
    configFile: path.join(packageDir, 'vite.mcp-app.config.ts'),
    logLevel: 'silent',
    build: { outDir: appOutDir, emptyOutDir: true },
  });
  previewHtmlPath = path.join(appOutDir, 'mcp-app.html');
  const server = createCadScriptServer(dir, { runCheck: inProcessCheck, toolpaths: false, previewHtmlPath });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  client = new Client({ name: 'test', version: '0.0.1' });
  await client.connect(clientTransport);
  closeServer = () => server.close();
}, 30_000);

afterAll(async () => {
  await client?.close();
  await closeServer?.();
  await rm(dir, { recursive: true, force: true });
  await rm(appOutDir, { recursive: true, force: true });
});

const texts = (result: Awaited<ReturnType<Client['callTool']>>) =>
  (result.content as { type: string; text: string }[]).map(item => item.text);

it('offers the guide, the examples, the check, and MCP App 3D preview metadata', async () => {
  const { tools } = await client.listTools();
  expect(tools.map(tool => tool.name).sort()).toEqual([
    'cad_script_example',
    'cad_script_guide',
    'check_design',
    'insert_cupboard',
    'preview_design',
    'read_design',
    'read_design_preview',
  ]);
  for (const name of ['check_design', 'insert_cupboard', 'preview_design']) {
    const tool = tools.find(entry => entry.name === name);
    expect(tool?._meta).toMatchObject({
      ui: { resourceUri: PREVIEW_RESOURCE_URI },
      [RESOURCE_URI_META_KEY]: PREVIEW_RESOURCE_URI,
    });
  }
  const previewTool = tools.find(entry => entry.name === 'preview_design');
  expect(previewTool?._meta?.['com.google.antigravity/ui']).toMatchObject({
    entrypoints: [{ type: 'aux_pane', title: 'camNC 3D Preview' }],
  });
  const readPreviewTool = tools.find(entry => entry.name === 'read_design_preview');
  expect(readPreviewTool?._meta).toMatchObject({ ui: { visibility: ['app'] } });

  const { resources } = await client.listResources();
  expect(resources).toEqual(expect.arrayContaining([expect.objectContaining({ uri: PREVIEW_RESOURCE_URI, mimeType: RESOURCE_MIME_TYPE })]));
  const resource = await client.readResource({ uri: PREVIEW_RESOURCE_URI });
  const html = (resource.contents[0] as { mimeType?: string; text?: string }).text ?? '';
  expect(resource.contents[0]?.mimeType).toBe(RESOURCE_MIME_TYPE);
  expect(html).toContain('<!doctype html>');
  expect(html).toContain('<canvas id="canvas">');
  // Single-file bundle must not rely on external network scripts or stylesheets.
  expect(html).not.toMatch(/<script[^>]+src=/i);
  expect(html).not.toMatch(/<link[^>]+rel="stylesheet"[^>]+href=/i);

  const [guide] = texts(await client.callTool({ name: 'cad_script_guide', arguments: {} }));
  expect(guide).toContain('d.subtract');
  expect(guide).toMatch(/Examples, readable with cad_script_example: .*cupboard/);
  const [cupboard] = texts(await client.callTool({ name: 'cad_script_example', arguments: { name: 'cupboard' } }));
  expect(cupboard).toContain("from '@wbcnc/cad-script'");
});

it('checks a design and writes it for CAM, then removes it when an edit breaks it', async () => {
  const plate = await readFile(path.join(packageDir, 'examples/plate.cad.ts'), 'utf8');
  const passed = await client.callTool({ name: 'check_design', arguments: { name: 'plate', source: plate } });
  expect(passed.isError).toBe(false);
  expect(JSON.parse(texts(passed)[0]!)).toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(path.join(dir, 'plate.json'), 'utf8'))).toHaveProperty('parts');
  expect(await readFile(path.join(dir, 'plate.svg'), 'utf8')).toMatch(/^<svg /);
  expect(texts(await client.callTool({ name: 'read_design', arguments: { name: 'plate' } }))[0]).toBe(plate);

  const broken = await client.callTool({
    name: 'check_design',
    arguments: { name: 'plate', source: "export default () => { const value: number = 'invalid'; };" },
  });
  expect(broken.isError).toBe(true);
  expect(JSON.parse(texts(broken)[0]!)).toMatchObject({ ok: false, typeErrors: [expect.stringMatching(/^line 1:/)] });
  await expect(access(path.join(dir, 'plate.json'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 60_000);

const simplePlate = `import { design } from '@wbcnc/cad-script';
export default design(d => {
  d.newPart('Plate', { thickness: 18 }).profile.rect({ at: [0, 0], w: 100, h: 80 });
});
`;

it('removes the last revision when a script throws before it runs', async () => {
  expect((await client.callTool({ name: 'check_design', arguments: { name: 'thrown', source: simplePlate } })).isError).toBe(false);
  const result = await client.callTool({
    name: 'check_design',
    arguments: { name: 'thrown', source: "throw new Error('top-level bug');\nexport default () => {};\n" },
  });
  expect(result.isError).toBe(true);
  expect(texts(result).join('\n')).toContain('top-level bug');
  await expect(access(path.join(dir, 'thrown.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(access(path.join(dir, 'thrown.svg'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 60_000);

it("says so when a design checks out but can't be written", async () => {
  await mkdir(path.join(dir, 'blocked.json'));
  const result = await client.callTool({ name: 'check_design', arguments: { name: 'blocked', source: simplePlate } });
  expect(result.isError).toBe(true);
  expect(texts(result).join('\n')).toMatch(/EISDIR/);
}, 60_000);

it('refuses a name that would reach outside its folder', async () => {
  const result = await client.callTool({ name: 'read_design', arguments: { name: '../secrets' } });
  expect(result.isError).toBe(true);
});

it('inserts two independent cupboards through the same builder as the studio', async () => {
  const first = await client.callTool({ name: 'insert_cupboard', arguments: { name: 'first-cupboard', width: 600, shelves: 3 } });
  expect(first.isError).toBe(false);
  expect(first.structuredContent).toMatchObject({ name: 'first-cupboard', ok: true });
  const original = await readFile(path.join(dir, 'first-cupboard.json'), 'utf8');
  const second = await client.callTool({
    name: 'insert_cupboard',
    arguments: { name: 'two-cupboards', from: 'first-cupboard', width: 400, shelves: 2 },
  });
  expect(second.isError).toBe(false);
  expect(second.structuredContent).toMatchObject({ name: 'two-cupboards', ok: true });
  const start = JSON.parse(original),
    inserted = JSON.parse(await readFile(path.join(dir, 'two-cupboards.json'), 'utf8'));
  expect(inserted.folders).toHaveLength(2);
  expect(inserted.parts.slice(0, start.parts.length)).toEqual(start.parts);
  expect(
    inserted.variables
      .filter((variable: { name: string }) => /^width(?:_\d+)?$/.test(variable.name))
      .map((variable: { expression: string }) => variable.expression)
  ).toEqual(['600mm', '400mm']);
  expect(await readFile(path.join(dir, 'first-cupboard.json'), 'utf8')).toBe(original);
  await expect(access(path.join(dir, 'two-cupboards.cad.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(JSON.parse(texts(second)[0]!).ok).toBe(true);
  const refused = await client.callTool({ name: 'insert_cupboard', arguments: { name: 'not-written', from: '../private' } });
  expect(refused.isError).toBe(true);
  await expect(access(path.join(dir, 'not-written.json'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 120_000);

it('returns requested evaluated views as SVG resources, not just files hidden from the model', async () => {
  const output = await client.callTool({ name: 'check_design', arguments: { name: 'viewed-plate', source: simplePlate, views: true } });
  expect(output.isError).toBe(false);
  const drawings = (output.content as { type: string; resource?: { mimeType: string; text: string; uri: string } }[]).filter(
    item => item.type === 'resource'
  );
  expect(drawings).toHaveLength(3);
  expect(
    drawings.every(drawing => drawing.resource?.mimeType === 'image/svg+xml' && drawing.resource.text.includes('class="outline"'))
  ).toBe(true);
}, 60_000);

it('serves compact 3D preview meshes for checked designs via preview_design and read_design_preview', async () => {
  const checked = await client.callTool({ name: 'check_design', arguments: { name: 'preview-plate', source: simplePlate } });
  expect(checked.isError).toBe(false);
  expect(checked.structuredContent).toMatchObject({ name: 'preview-plate', ok: true, partCount: 1 });

  const opened = await client.callTool({ name: 'preview_design', arguments: {} });
  expect(opened.isError).toBe(false);
  expect(opened.structuredContent).toMatchObject({ ok: true, available: expect.arrayContaining(['preview-plate']) });

  const previewResult = await client.callTool({ name: 'read_design_preview', arguments: { name: 'preview-plate' } });
  expect(previewResult.isError).toBe(false);
  const { preview, available } = previewResult.structuredContent as {
    preview: SerializedAssemblyPreview;
    available: string[];
  };
  expect(available).toContain('preview-plate');
  const decoded = deserializeAssemblyPreview(preview);
  expect(decoded.name).toBe('preview-plate');
  expect(decoded.meshes).toHaveLength(1);
  expect(decoded.meshes[0]!.positions.length).toBeGreaterThan(0);
  expect(decoded.meshes[0]!.indices.length).toBeGreaterThan(0);
  expect(decoded.parts[0]!.size[0]).toBeCloseTo(100, 2);
  expect(decoded.parts[0]!.size[1]).toBeCloseTo(80, 2);
  expect(decoded.parts[0]!.thickness).toBeCloseTo(18, 2);

  const missing = await client.callTool({ name: 'read_design_preview', arguments: { name: 'does-not-exist' } });
  expect(missing.isError).toBe(true);
  const traversal = await client.callTool({ name: 'read_design_preview', arguments: { name: '../secrets' } });
  expect(traversal.isError).toBe(true);

  const missingPreview = await client.callTool({ name: 'preview_design', arguments: { name: 'does-not-exist' } });
  expect(missingPreview.isError).toBe(true);
  expect(missingPreview.structuredContent).toMatchObject({ name: 'does-not-exist', ok: false });
  const traversalPreview = await client.callTool({ name: 'preview_design', arguments: { name: '../secrets' } });
  expect(traversalPreview.isError).toBe(true);

  // Empty directory reports a clean error instead of throwing.
  const emptyDir = await mkdtemp(path.join(tmpdir(), 'cad-script-mcp-empty-'));
  const emptyServer = createCadScriptServer(emptyDir, { runCheck: inProcessCheck, toolpaths: false, previewHtmlPath });
  const [emptyClientTransport, emptyServerTransport] = InMemoryTransport.createLinkedPair();
  await emptyServer.connect(emptyServerTransport);
  const emptyClient = new Client({ name: 'empty-test', version: '0.0.1' });
  await emptyClient.connect(emptyClientTransport);
  onTestFinished(async () => {
    await emptyClient.close();
    await emptyServer.close();
    await rm(emptyDir, { recursive: true, force: true });
  });
  const emptyPreview = await emptyClient.callTool({ name: 'preview_design', arguments: {} });
  expect(emptyPreview.isError).toBe(true);
  expect(emptyPreview.structuredContent).toMatchObject({ ok: false, available: [] });
}, 60_000);

it('wires the real stdio MCP server and subprocess check_design entrypoint end to end', async () => {
  const stdioDir = await mkdtemp(path.join(tmpdir(), 'cad-script-mcp-stdio-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['node_modules/vite-node/vite-node.mjs', '--config', 'vite.config.ts', 'src/mcpMain.ts', '--dir', stdioDir],
    cwd: packageDir,
    stderr: 'ignore',
  });
  const stdioClient = new Client({ name: 'stdio-smoke', version: '0.0.1' });
  onTestFinished(async () => {
    await stdioClient.close();
    await rm(stdioDir, { recursive: true, force: true });
  });
  await stdioClient.connect(transport);
  const { tools } = await stdioClient.listTools();
  expect(tools.map(tool => tool.name)).toContain('check_design');
  const checked = await stdioClient.callTool({ name: 'check_design', arguments: { name: 'smoke', source: simplePlate } });
  expect(checked.isError).toBe(false);
  expect(JSON.parse(texts(checked)[0]!)).toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(path.join(stdioDir, 'smoke.json'), 'utf8'))).toHaveProperty('parts');
  expect(await readFile(path.join(stdioDir, 'smoke.svg'), 'utf8')).toMatch(/^<svg /);
  expect(texts(await stdioClient.callTool({ name: 'read_design', arguments: { name: 'smoke' } }))[0]).toBe(simplePlate);
}, 60_000);
