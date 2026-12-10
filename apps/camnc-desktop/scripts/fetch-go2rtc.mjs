#!/usr/bin/env node
// Downloads the pinned go2rtc release into src-tauri/binaries/, named the way Tauri expects sidecars:
// `go2rtc-<target triple>[.exe]`. Usage: `node scripts/fetch-go2rtc.mjs [target triple]` (default: this machine's).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const kVersion = 'v1.9.14';
const kBinaries = join(dirname(fileURLToPath(import.meta.url)), '..', 'src-tauri', 'binaries');

/** Release asset and pinned SHA-256 checksum per Rust target triple. Zipped assets contain a single `go2rtc[.exe]`. */
export const kAssets = {
  'x86_64-unknown-linux-gnu': {
    file: 'go2rtc_linux_amd64',
    sha256: '32d616af226bd731678ffde328b94cfb94e30339bfefc469cfb76323144615a6',
  },
  'aarch64-unknown-linux-gnu': {
    file: 'go2rtc_linux_arm64',
    sha256: '359fabade8a7a51e81a55fe6df6b0ef81764a5e1d63179577534eaaa71904b50',
  },
  'x86_64-apple-darwin': {
    file: 'go2rtc_mac_amd64.zip',
    sha256: '9b0b9a27a4dc3a5b8b93376e7e8fc2787c6af624a512842622be84aec0171c7a',
  },
  'aarch64-apple-darwin': {
    file: 'go2rtc_mac_arm64.zip',
    sha256: '919b78adc759d6b3883d1e1b2ac915ac0985bb903ff1897b4d228527bd64690c',
  },
  'x86_64-pc-windows-msvc': {
    file: 'go2rtc_win64.zip',
    sha256: 'dd4167d75cb04abe618855b7c71f8658bd009f60c1a71835d134d2c11c939907',
  },
  'aarch64-pc-windows-msvc': {
    file: 'go2rtc_win_arm64.zip',
    sha256: '814be0f6d8669025c7bccdd1f026ffaf613abae5352239f4ec84de543b94594a',
  },
};

export function verifySha256(bytes, expectedSha256, label) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  const expected = expectedSha256.toLowerCase();
  if (actual !== expected) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${expected}, got ${actual}`);
  }
  return actual;
}

function hostTriple() {
  const out = execFileSync('rustc', ['-vV'], { encoding: 'utf8' });
  return /^host: (.+)$/m.exec(out)[1].trim();
}

export async function download(asset, dest, fetchImpl = fetch) {
  const url = `https://github.com/AlexxIT/go2rtc/releases/download/${kVersion}/${asset.file}`;
  const resp = await fetchImpl(url);
  if (!resp.ok) throw new Error(`${url}: HTTP ${resp.status}`);
  const bytes = Buffer.from(await resp.arrayBuffer());
  verifySha256(bytes, asset.sha256, asset.file);
  if (!asset.file.endsWith('.zip')) {
    writeFileSync(dest, bytes);
  } else {
    const tmp = mkdtempSync(join(tmpdir(), 'go2rtc-'));
    try {
      const zip = join(tmp, asset.file);
      writeFileSync(zip, bytes);
      // bsdtar (macOS, Windows 10+) reads zip files. On Windows it is named by path, because Git Bash's GNU tar may come
      // first on the PATH, and it neither reads zip files nor takes `C:` paths.
      const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
      execFileSync(tar, ['-xf', zip, '-C', tmp]);
      // Copied, because the temp folder can be on another drive (Windows runners).
      copyFileSync(join(tmp, asset.file.includes('win') ? 'go2rtc.exe' : 'go2rtc'), dest);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  chmodSync(dest, 0o755);
}

async function main() {
  const triple = process.argv[2] ?? hostTriple();
  const dest = join(kBinaries, `go2rtc-${triple}${triple.includes('windows') ? '.exe' : ''}`);
  const stamp = `${dest}.version`;
  if (existsSync(dest) && existsSync(stamp) && readFileSync(stamp, 'utf8') === kVersion) return;
  mkdirSync(kBinaries, { recursive: true });

  if (triple === 'universal-apple-darwin') {
    const parts = ['aarch64-apple-darwin', 'x86_64-apple-darwin'].map(t => join(kBinaries, `go2rtc-${t}.part`));
    await download(kAssets['aarch64-apple-darwin'], parts[0]);
    await download(kAssets['x86_64-apple-darwin'], parts[1]);
    execFileSync('lipo', ['-create', '-output', dest, ...parts]);
    parts.forEach(p => rmSync(p));
  } else {
    const asset = kAssets[triple];
    if (!asset) throw new Error(`No go2rtc build for ${triple}`);
    await download(asset, dest);
  }
  writeFileSync(stamp, kVersion);
  console.log(`go2rtc ${kVersion} -> ${dest}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
