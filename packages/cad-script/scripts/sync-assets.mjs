import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(path.join(packageDir, 'README.md'), 'utf8');
const examplesDir = path.join(packageDir, 'examples');
const examples = Object.fromEntries(
  readdirSync(examplesDir)
    .filter(file => file.endsWith('.cad.ts'))
    .sort()
    .map(file => [file.replace(/\.cad\.ts$/, ''), readFileSync(path.join(examplesDir, file), 'utf8')])
);

const output = `// Generated from README.md and examples/*.cad.ts by scripts/sync-assets.mjs. Do not edit by hand.
export const cadScriptReference: string = ${JSON.stringify(readme)};

export const cadScriptExamples: Record<string, string> = ${JSON.stringify(examples, null, 2)};
`;

writeFileSync(path.join(packageDir, 'src/assets.ts'), output);
