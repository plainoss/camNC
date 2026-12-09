import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { cadScriptExamples, cadScriptReference } from './assets';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

it('keeps generated runtime-agnostic assets in sync with README.md and examples/*.cad.ts', () => {
  expect(cadScriptReference).toBe(readFileSync(path.join(packageDir, 'README.md'), 'utf8'));
  const examplesDir = path.join(packageDir, 'examples');
  const expected = Object.fromEntries(
    readdirSync(examplesDir)
      .filter(file => file.endsWith('.cad.ts'))
      .sort()
      .map(file => [file.replace(/\.cad\.ts$/, ''), readFileSync(path.join(examplesDir, file), 'utf8')])
  );
  expect(cadScriptExamples).toEqual(expected);
});
