import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { download, kAssets, verifySha256 } from './fetch-go2rtc.mjs';

describe('fetch-go2rtc checksum verification', () => {
  it('pins valid 64-char sha256 digests for every supported target', () => {
    for (const [triple, asset] of Object.entries(kAssets)) {
      assert.match(asset.sha256, /^[0-9a-f]{64}$/, `invalid sha256 for ${triple}`);
      assert.ok(asset.file.length > 0);
    }
  });

  it('accepts matching bytes and rejects mismatched digests', () => {
    const payload = Buffer.from('go2rtc-binary-payload');
    const digest = createHash('sha256').update(payload).digest('hex');
    assert.equal(verifySha256(payload, digest, 'test-asset'), digest);
    assert.throws(() => verifySha256(payload, '0'.repeat(64), 'test-asset'), /SHA-256 mismatch for test-asset/);
  });

  it('fails before writing destination binary when downloaded bytes do not match pinned sha256', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'go2rtc-test-'));
    try {
      const dest = join(dir, 'go2rtc-x86_64-unknown-linux-gnu');
      const fakeFetch = async () => new Response(Buffer.from('tampered-binary'), { status: 200 });
      await assert.rejects(
        () => download({ file: 'go2rtc_linux_amd64', sha256: 'f'.repeat(64) }, dest, fakeFetch),
        /SHA-256 mismatch for go2rtc_linux_amd64/
      );
      assert.equal(existsSync(dest), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes destination binary when downloaded bytes match pinned sha256', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'go2rtc-test-'));
    try {
      const payload = Buffer.from('verified-binary');
      const sha256 = createHash('sha256').update(payload).digest('hex');
      const dest = join(dir, 'go2rtc-x86_64-unknown-linux-gnu');
      const fakeFetch = async () => new Response(payload, { status: 200 });
      await download({ file: 'go2rtc_linux_amd64', sha256 }, dest, fakeFetch);
      assert.equal(existsSync(dest), true);
      assert.deepEqual(readFileSync(dest), payload);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
