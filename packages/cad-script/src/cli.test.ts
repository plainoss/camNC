import { execFile } from 'node:child_process';
import { access, copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { runCheckCli } from './cliRun';

const packageDir = fileURLToPath(new URL('../', import.meta.url));
const simplePlate = `import { design } from '@wbcnc/cad-script';
export default design(d => {
  d.newPart('Plate', { thickness: 18 }).profile.rect({ at: [0, 0], w: 100, h: 80 });
});
`;

function spawnCli(args: string[]) {
  return new Promise<{ code: number; stdout: string }>((resolve, reject) => {
    execFile(
      process.execPath,
      ['node_modules/vite-node/vite-node.mjs', '--config', 'vite.config.ts', 'src/cli.ts', ...args],
      { cwd: packageDir },
      (error, stdout) => {
        const code = error?.code ?? 0;
        if (typeof code !== 'number') return reject(error);
        resolve({ code, stdout });
      }
    );
  });
}

async function check(file: string, out: string, svg: string) {
  const { code, stdout } = await runCheckCli([file, '--out', out, '--svg', svg], { cwd: packageDir, toolpaths: false });
  return { code, report: JSON.parse(stdout) as { ok: boolean; typeErrors?: string[]; scriptError?: string } };
}

let seedDir: string;
let seedOut: string;
let seedSvg: string;
beforeAll(async () => {
  seedDir = await mkdtemp(path.join(tmpdir(), 'cad-script-cli-seed-'));
  seedOut = path.join(seedDir, 'document.json');
  seedSvg = path.join(seedDir, 'drawing.svg');
  const passing = path.join(packageDir, 'examples/plate.cad.ts');
  expect(await check(passing, seedOut, seedSvg)).toEqual({ code: 0, report: expect.objectContaining({ ok: true }) });
  expect(JSON.parse(await readFile(seedOut, 'utf8'))).toHaveProperty('parts');
  expect(await readFile(seedSvg, 'utf8')).toMatch(/^<svg /);
}, 60_000);

afterAll(async () => {
  await rm(seedDir, { recursive: true, force: true });
});

async function outputs() {
  const dir = await mkdtemp(path.join(tmpdir(), 'cad-script-cli-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'document.json');
  const svg = path.join(dir, 'drawing.svg');
  await Promise.all([copyFile(seedOut, out), copyFile(seedSvg, svg)]);
  return { dir, out, svg };
}

it('wires the real vite-node CLI entrypoint for passing and failing exit codes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cad-script-cli-smoke-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const good = path.join(dir, 'plate.cad.ts');
  await writeFile(good, simplePlate);
  const out = path.join(dir, 'plate.json');
  const svg = path.join(dir, 'plate.svg');
  const passing = await spawnCli([good, '--out', out, '--svg', svg]);
  expect(passing.code).toBe(0);
  expect(JSON.parse(passing.stdout)).toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(out, 'utf8'))).toHaveProperty('parts');
  expect(await readFile(svg, 'utf8')).toMatch(/^<svg /);

  const bad = path.join(dir, 'bad.cad.ts');
  await writeFile(bad, "export default () => { const value: number = 'invalid'; };");
  const failing = await spawnCli([bad, '--out', out, '--svg', svg]);
  expect(failing.code).toBe(1);
  expect(JSON.parse(failing.stdout)).toMatchObject({ ok: false, typeErrors: expect.any(Array) });
  await expect(access(out)).rejects.toMatchObject({ code: 'ENOENT' });
}, 60_000);

it.each([
  ['typeErrors', "export default () => { const value: number = 'invalid'; };"],
  ['scriptError', "export default () => { throw new Error('script bug'); };"],
  ['scriptError', "throw new Error('top-level bug');\nexport default () => {};"],
])(
  'removes stale outputs after a %s failure and tolerates missing outputs',
  async (field, source) => {
    const { dir, out, svg } = await outputs();
    const file = path.join(dir, 'bad.cad.ts');
    const neighbor = path.join(dir, 'keep.json');
    await writeFile(file, source);
    await writeFile(neighbor, 'keep');

    for (let run = 0; run < 2; run++) {
      const { code, report } = await check(file, out, svg);
      expect(code).toBe(1);
      expect(report.ok).toBe(false);
      expect(report[field as 'typeErrors' | 'scriptError']).toBeTruthy();
      await expect(access(out)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(access(svg)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(neighbor, 'utf8')).toBe('keep');
    }
  },
  60000
);

it('removes the stale document but keeps a newly rendered SVG when expectations fail', async () => {
  const { dir, out, svg } = await outputs();
  const previousSvg = await readFile(svg, 'utf8');
  const file = path.join(dir, 'wrong-size.cad.ts');
  await writeFile(
    file,
    `import { design } from '@wbcnc/cad-script';
export default design(d => {
  const part = d.newPart('Small');
  part.profile.rect({ at: [0, 0], w: 40, h: 30 });
  part.expect({ size: [100, 80] });
});
`
  );

  const { code, report } = await check(file, out, svg);
  expect(code).toBe(1);
  expect(report.ok).toBe(false);
  await expect(access(out)).rejects.toMatchObject({ code: 'ENOENT' });
  const currentSvg = await readFile(svg, 'utf8');
  expect(currentSvg).toMatch(/^<svg /);
  expect(currentSvg).toContain('Small');
  expect(currentSvg).not.toBe(previousSvg);
}, 60000);

it('prints the full report of a saved design, as its golden report has it', async () => {
  const design = path.join(packageDir, 'fixtures/designs/tray.json');
  const { code, stdout } = await runCheckCli(['--from', design, '--report', 'full'], { cwd: packageDir });
  expect(code).toBe(0);
  expect(stdout).toBe(await readFile(design.replace(/\.json$/, '.report.json'), 'utf8'));
}, 60000);

it('says in the full report why a script editing a saved design stopped', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cad-script-cli-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'bad.cad.ts');
  await writeFile(
    file,
    `import { design } from '@wbcnc/cad-script';
export default design(d => {
  d.newPart('Bad', { thickness: -1 });
});
`
  );
  const design = path.join(packageDir, 'fixtures/designs/tray.json');
  const { code, stdout } = await runCheckCli([file, '--from', design, '--report', 'full'], {
    cwd: packageDir,
    toolpaths: false,
    boards: false,
  });
  expect(code).toBe(1);
  const report = JSON.parse(stdout);
  expect(report).toMatchObject({ ok: false, status: 'solved', scriptError: expect.stringMatching(/thickness/i) });
  // The design is reported as it was before the script.
  expect(report.design.name).toBe('tray');
}, 60000);

it('keeps a failed script false when the unchanged starting design passes its check', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cad-script-status-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'missing-part.cad.ts');
  await writeFile(file, "import { design } from '@wbcnc/cad-script'; export default design(d=>{d.part('Missing');});");
  const from = path.join(packageDir, 'fixtures/designs/tray.json');
  const result = await runCheckCli([file, '--from', from], { cwd: packageDir, toolpaths: false });
  expect(result.code).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, scriptError: expect.stringMatching(/no part/) });
}, 60_000);

it('exports a saved design’s sketch as DXF or SVG in the unit asked for', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cad-script-export-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const design = path.join(packageDir, 'fixtures/designs/tray.json');
  const run = async (file: string, ...extra: string[]) => {
    const result = await runCheckCli(['--from', design, '--export-sketch', 'Tray', '--export', file, ...extra], {
      cwd: packageDir,
      toolpaths: false,
    });
    expect(result.code).toBe(0);
    return result.stdout;
  };
  const dxf = path.join(dir, 'tray.dxf'),
    svg = path.join(dir, 'tray.svg');
  expect(JSON.parse(await run(dxf, '--export-unit', 'in')).drawings).toEqual({ export: dxf });
  const text = await readFile(dxf, 'utf8');
  expect(text).toMatch(/\$INSUNITS\n70\n1\n/);
  expect(text).toMatch(/\nENTITIES\n(?:.|\n)*\nLINE\n/);
  await run(svg);
  expect(await readFile(svg, 'utf8')).toMatch(/<svg [^>]*width="[\d.]+mm"/);
}, 60_000);

it('fails a sketch export of a missing sketch before writing anything, and prefers sketch names to part names', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cad-script-export-name-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const source = JSON.parse(await readFile(path.join(packageDir, 'fixtures/designs/extrude-three-profiles.json'), 'utf8'));
  // Part 2's sketch is named as Part 1 is: the sketch's name wins, and only Part 2 has arcs.
  source.parts[1].sketchName = 'Part 1';
  const design = path.join(dir, 'two.json');
  await writeFile(design, JSON.stringify(source));
  const run = (...extra: string[]) => runCheckCli(['--from', design, ...extra], { cwd: packageDir, toolpaths: false, boards: false });
  const out = path.join(dir, 'out.json'),
    dxf = path.join(dir, 'a.dxf');
  const missing = await run('--out', out, '--export-sketch', 'Nope', '--export', dxf);
  expect(missing.code).toBe(1);
  expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, exportError: 'No sketch named Nope.' });
  await expect(access(out)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(access(dxf)).rejects.toMatchObject({ code: 'ENOENT' });
  // The full report says so too.
  const full = await run('--report', 'full', '--out', out, '--export-sketch', 'Nope', '--export', dxf);
  expect(full.code).toBe(1);
  expect(JSON.parse(full.stdout)).toMatchObject({ ok: false, exportError: 'No sketch named Nope.' });
  await expect(access(out)).rejects.toMatchObject({ code: 'ENOENT' });

  const named = await run('--export-sketch', 'Part 1', '--export', dxf);
  expect(named.code).toBe(0);
  expect(await readFile(dxf, 'utf8')).toMatch(/\n(ARC|CIRCLE)\n/);
}, 60_000);
