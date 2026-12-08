import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(root, '../..');
const repoRoot = path.resolve(appDir, '../..');

/** A port nothing is using, so runs from different worktrees don't collide. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Prefer an explicit `--url`, else `SPEC_BASE_URL` so CI shard 1 can share one preview server across commands. */
export function resolveServerUrl(explicitUrl = null) {
  return explicitUrl || process.env.SPEC_BASE_URL || null;
}

/** True when `dist/` exists and was built with `VITE_SPEC_HOOKS=1` so `__camncSpecHooks` and `__camncSettled` are present. */
export function hasSpecHooksBuild(dir = appDir) {
  const indexHtml = path.join(dir, 'dist', 'index.html');
  const assetsDir = path.join(dir, 'dist', 'assets');
  if (!existsSync(indexHtml) || !existsSync(assetsDir)) return false;
  const jsFiles = readdirSync(assetsDir).filter(name => name.endsWith('.js'));
  // Check likely hook/entry chunks first so a valid build is recognized on the first read.
  jsFiles.sort((a, b) => Number(/specHooks|index/i.test(b)) - Number(/specHooks|index/i.test(a)));
  let hasHooks = false;
  let hasSettled = false;
  for (const name of jsFiles) {
    const source = readFileSync(path.join(assetsDir, name), 'utf8');
    if (source.includes('__camncSpecHooks')) hasHooks = true;
    if (source.includes('__camncSettled')) hasSettled = true;
    if (hasHooks && hasSettled) return true;
  }
  return false;
}

function newestMtime(target, cutoff) {
  let info;
  try {
    info = statSync(target);
  } catch {
    return 0;
  }
  if (!info.isDirectory()) return info.mtimeMs;
  let newest = 0;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'test-results') continue;
    const mtime = newestMtime(path.join(target, entry.name), cutoff);
    if (mtime > newest) newest = mtime;
    if (cutoff && newest > cutoff) return newest;
  }
  return newest;
}

/** True when any app or workspace-package source file is newer than `dist/index.html`. */
export function isBuildStale(dir = appDir) {
  const indexHtml = path.join(dir, 'dist', 'index.html');
  if (!existsSync(indexHtml)) return true;
  const distMtime = statSync(indexHtml).mtimeMs;
  const watched = [
    path.join(dir, 'index.html'),
    path.join(dir, 'vite.config.ts'),
    path.join(dir, 'src'),
  ];
  const packagesDir = path.join(repoRoot, 'packages');
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) watched.push(path.join(packagesDir, entry.name, 'src'));
    }
  }
  return watched.some(target => newestMtime(target, distMtime) > distMtime);
}

/** Build `apps/camNC/dist/` with `VITE_SPEC_HOOKS=1`. Stdout is silenced so callers that emit JSON stay clean. */
export async function buildSpecPreview(dir = appDir) {
  await new Promise((resolve, reject) => {
    const child = spawn('pnpm', ['exec', 'vite', 'build'], {
      cwd: dir,
      env: { ...process.env, VITE_SPEC_HOOKS: '1', CAMNC_SKIP_TYPECHECK: '1', CAMNC_SPEC_SERVER: '1' },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    child.once('error', reject);
    child.once('exit', code => (code === 0 ? resolve() : reject(new Error(`vite build exited with code ${code}`))));
  });
}

async function spawnServer(args, { cwd, env, label, pollMs }) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const server = spawn('pnpm', [...args, '--port', String(port), '--host', '127.0.0.1', '--strictPort'], {
    cwd,
    env,
    stdio: 'ignore',
    detached: true,
  });
  let exited = null;
  server.once('exit', code => (exited = code ?? 1));
  // The server runs in its own process group: stop it however this run ends, so no server outlives it and keeps
  // watching the checkout.
  const stop = () => {
    try {
      process.kill(-server.pid);
    } catch {
      /* Already stopped. */
    }
  };
  process.once('exit', stop);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => (stop(), process.exit(130)));
  const started = Date.now();
  for (;;) {
    assert(exited === null, `The ${label} exited early (code ${exited})`);
    const ready = await fetch(url).then(response => response.ok).catch(() => false);
    if (ready) break;
    assert(Date.now() - started < 120_000, `The ${label} did not start`);
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  return { url, stop };
}

/** Own a Vite dev server, for interactive workflows or explicit dev-server fallback. */
export async function startDevServer() {
  const server = await spawnServer(['vite'], {
    cwd: appDir,
    env: { ...process.env, CAMNC_SKIP_TYPECHECK: '1', CAMNC_SPEC_SERVER: '1' },
    label: 'dev server',
    pollMs: 250,
  });
  return { ...server, kind: 'dev' };
}

/** Serve the prebuilt `dist/` bundle via `vite preview`, building with `VITE_SPEC_HOOKS=1` first when needed. */
export async function startPreviewServer({ trustExisting = false } = {}) {
  if (!hasSpecHooksBuild(appDir) || (!trustExisting && isBuildStale(appDir))) {
    await buildSpecPreview(appDir);
  }
  const server = await spawnServer(['vite', 'preview'], {
    cwd: appDir,
    env: { ...process.env, CAMNC_SKIP_TYPECHECK: '1', CAMNC_SPEC_SERVER: '1' },
    label: 'preview server',
    pollMs: 100,
  });
  return { ...server, kind: 'preview' };
}

/**
 * Start a local server for specs or sessions.
 * - `SPEC_USE_PREVIEW=0` forces Vite dev server.
 * - `SPEC_USE_PREVIEW=1` serves prebuilt `dist/` via `vite preview` (trusting an existing spec-hooks build).
 * - Otherwise `mode: 'preview'` builds-if-needed and serves `vite preview`, while `mode: 'auto'` uses a fresh
 *   prebuilt `dist/` when present and falls back to the Vite dev server for local interactive editing.
 */
export async function startSpecServer({ mode = 'preview' } = {}) {
  const env = process.env.SPEC_USE_PREVIEW;
  if (env === '0' || env === 'false') return startDevServer();
  if (env === '1' || env === 'true') return startPreviewServer({ trustExisting: true });
  if (mode === 'preview') return startPreviewServer({ trustExisting: Boolean(process.env.CI) });
  if (hasSpecHooksBuild(appDir) && (process.env.CI || !isBuildStale(appDir))) {
    return startPreviewServer({ trustExisting: true });
  }
  return startDevServer();
}

/** Runs in each page before its own scripts. */
export function keepResourceEntries() {
  performance.setResourceTimingBufferSize(100_000);
}

/** One reusable browser context per worker so HTTP and V8 bytecode caches stay warm across scenarios. */
export async function createSpecContext(browser, viewport = { width: 1440, height: 1000 }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, locale: 'en-US' });
  // Adapters find the app's own modules (its saved designs, the 3D view's library) by their loaded URLs in dev mode.
  // The browser keeps only 250 resource entries by default, and a dev server loads more than that before the 3D view's library.
  await context.addInitScript(keepResourceEntries);
  return context;
}

/** Clear all origin storage (IndexedDB, localStorage, cookies, SW, Cache Storage) without touching HTTP or V8 caches. */
export async function clearOriginState(context, page, url) {
  const origin = new URL(url).origin;
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send('Storage.clearDataForOrigin', {
      origin,
      storageTypes: 'cookies,local_storage,indexeddb,websql,cache_storage,service_workers',
    });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** Open a fresh page inside an existing context, optionally clearing origin storage first, with runtime errors collected. */
export async function openPageInContext(context, { url = null, clear = false } = {}) {
  const page = await context.newPage();
  if (clear && url) await clearOriginState(context, page, url);
  // A cold Vite server can still compile lazy editor modules after DOMContentLoaded.
  page.setDefaultTimeout(45000);
  const runtime = [];
  page.on('pageerror', error => runtime.push(`page error: ${error.message}`));
  page.on('console', message => {
    if (message.type() === 'error') runtime.push(`console error: ${message.text()}`);
  });
  return { context, page, runtime };
}

/** A fresh browser context and page, so nothing saved carries over, with its runtime errors collected. */
export async function openPage(browser, viewport = { width: 1440, height: 1000 }) {
  const context = await createSpecContext(browser, viewport);
  return openPageInContext(context);
}
