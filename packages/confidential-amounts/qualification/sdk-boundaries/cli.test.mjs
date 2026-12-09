import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const runner = fileURLToPath(new URL('./run.mjs', import.meta.url));

test('qualification CLI refuses missing output path without starting a campaign', () => {
  const result = spawnSync(process.execPath, [runner], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage:/);
  assert.equal(result.stdout.includes('Local TFHE'), false);
});

test('qualification CLI refuses existing output directory, preserving prior receipts byte-for-byte', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghostpay-sdk-existing-'));
  const content = '{"status":"previous-campaign-marker"}\n';
  try {
    const path = join(dir, 'sdk-boundaries.json');
    writeFileSync(path, content);
    const result = spawnSync(process.execPath, [runner, dir], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 2);
    assert.equal(result.stdout.includes('Local TFHE'), false);
    assert.equal(readFileSync(path, 'utf8'), content);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
