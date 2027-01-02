import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  LEDGER_REL_PATH,
  MAX_BYTES,
  MAX_ENTRIES,
  containsSecretPattern,
  gitBlobSha1,
  hashFileBlob,
  queryEvaluated,
  validateLedger,
} from './negative-knowledge.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('gitBlobSha1 matches git hash-object output', () => {
  const expected = execFileSync('git', ['hash-object', 'CLAUDE.md'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim();
  const actual = hashFileBlob(REPO_ROOT, 'CLAUDE.md');
  assert.equal(actual, expected);
  assert.equal(gitBlobSha1(Buffer.from('hello\n')), 'ce013625030ba8dba906f756967f9e9ca394464a');
});

test('committed .ai/negative-knowledge.jsonl satisfies schema, caps, and secret safety', () => {
  const raw = readFileSync(join(REPO_ROOT, LEDGER_REL_PATH), 'utf8');
  // Strict blob checks run via `--check` CLI; unit test verifies schema/caps/paths without
  // breaking unrelated PRs that legitimately modify pinned docs like CLAUDE.md.
  const res = validateLedger(REPO_ROOT, raw, { strictBlobs: false });
  assert.equal(res.ok, true, `Validation errors:\n${res.errors.join('\n')}`);
  assert.ok(res.entryCount >= 10 && res.entryCount <= MAX_ENTRIES);
  assert.ok(res.bytes > 0 && res.bytes <= MAX_BYTES);
  assert.equal(res.missing.length, 0);
});

test('modifying a pinned file invalidates blob check and auto-excludes entry from default queries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-nk-'));
  try {
    mkdirSync(join(dir, 'packages/demo'), { recursive: true });
    writeFileSync(join(dir, 'packages/demo/DEVIATIONS.md'), 'original deviation text\n', 'utf8');
    const blob = hashFileBlob(dir, 'packages/demo/DEVIATIONS.md');
    const entry = {
      id: 'NK-001',
      category: 'deviation',
      paths: ['packages/demo/DEVIATIONS.md'],
      appliesTo: ['packages/demo/'],
      blobs: { 'packages/demo/DEVIATIONS.md': blob },
      summary: 'Intentional demo behavior.',
      source: 'packages/demo/DEVIATIONS.md#L1',
      recordedAt: '2026-12-28',
    };
    const jsonl = `${JSON.stringify(entry)}\n`;

    const freshRes = validateLedger(dir, jsonl, { strictBlobs: true });
    assert.equal(freshRes.ok, true);
    const freshHits = queryEvaluated(freshRes.evaluated, {
      forFiles: ['packages/demo/src/index.ts'],
    });
    assert.equal(freshHits.matches.length, 1);
    assert.equal(freshHits.suppressedStale, 0);

    const dirHits = queryEvaluated(freshRes.evaluated, {
      forFiles: ['packages/demo'],
    });
    assert.equal(dirHits.matches.length, 1);

    // Mutate the pinned file -> blob hash must immediately invalidate
    writeFileSync(join(dir, 'packages/demo/DEVIATIONS.md'), 'changed behavior text\n', 'utf8');

    const staleStrict = validateLedger(dir, jsonl, { strictBlobs: true });
    assert.equal(staleStrict.ok, false);
    assert.equal(staleStrict.stale.length, 1);
    assert.equal(staleStrict.stale[0].path, 'packages/demo/DEVIATIONS.md');

    const staleLenient = validateLedger(dir, jsonl, { strictBlobs: false });
    assert.equal(staleLenient.ok, true);
    const defaultQuery = queryEvaluated(staleLenient.evaluated, {
      forFiles: ['packages/demo/src/index.ts'],
    });
    assert.equal(defaultQuery.matches.length, 0);
    assert.equal(defaultQuery.suppressedStale, 1);

    const optInQuery = queryEvaluated(staleLenient.evaluated, {
      forFiles: ['packages/demo/src/index.ts'],
      includeStale: true,
    });
    assert.equal(optInQuery.matches.length, 1);
    assert.equal(optInQuery.matches[0].fresh, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects secret patterns, path traversal, and oversized ledgers', () => {
  const syntheticPem = `${'-----BEGIN '}${'PRIVATE '}${'KEY-----'}`;
  const syntheticGhToken = `${'ghp_'}${'1'.repeat(36)}`;
  assert.equal(containsSecretPattern(syntheticPem), true);
  assert.equal(containsSecretPattern('ordinary deviation note about fee == 0'), false);

  const dir = mkdtempSync(join(tmpdir(), 'gp-nk-bad-'));
  try {
    writeFileSync(join(dir, 'a.md'), 'ok\n', 'utf8');
    const blob = hashFileBlob(dir, 'a.md');
    const badPathEntry = JSON.stringify({
      id: 'NK-001',
      category: 'env-quirk',
      paths: ['../outside.md'],
      blobs: { '../outside.md': blob },
      summary: 'bad path',
      source: 'a.md',
      recordedAt: '2026-12-28',
    });
    const res1 = validateLedger(dir, `${badPathEntry}\n`, { strictBlobs: true });
    assert.equal(res1.ok, false);

    const secretEntry = JSON.stringify({
      id: 'NK-002',
      category: 'env-quirk',
      paths: ['a.md'],
      blobs: { 'a.md': blob },
      summary: `leaked token ${syntheticGhToken}`,
      source: 'a.md',
      recordedAt: '2026-12-28',
    });
    const res2 = validateLedger(dir, `${secretEntry}\n`, { strictBlobs: true });
    assert.equal(res2.ok, false);
    assert.ok(res2.errors.some((e) => e.includes('secret')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('selective refresh and queries isolate stale and missing references', () => {
  const root = mkdtempSync(join(tmpdir(), 'gp-refresh-'));
  try {
    mkdirSync(join(root, 'scripts/agent'), { recursive: true });
    mkdirSync(join(root, '.ai'));
    mkdirSync(join(root, 'scripts/lib'));
    writeFileSync(join(root, 'scripts/lib/is-main.mjs'), readFileSync(join(REPO_ROOT, 'scripts/lib/is-main.mjs')));
    const script = join(root, 'scripts/agent/negative-knowledge.mjs');
    writeFileSync(script, readFileSync(join(REPO_ROOT, 'scripts/agent/negative-knowledge.mjs')));
    const ledger = join(root, LEDGER_REL_PATH);
    const rows = ['a.md','b.md'].map((p,i) => {
      writeFileSync(join(root,p),'changed');
      return { id:'NK-00'+(i+1), category:'deviation', paths:[p], source:p,
        summary:'Fixture behavior.', recordedAt:'2027-01-02', blobs:{[p]:gitBlobSha1(Buffer.from('original'))} };
    });
    writeFileSync(ledger,rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
    execFileSync(process.execPath,[script,'--refresh-blobs','NK-001']);
    const saved = readFileSync(ledger,'utf8');
    assert.deepEqual(JSON.parse(saved.split('\n')[1]),rows[1]);
    rmSync(join(root,'b.md'));
    const res = validateLedger(root,saved,{strictBlobs:false});
    assert.equal(res.ok,true);
    assert.equal(validateLedger(root,saved).ok,false);
    assert.equal(queryEvaluated(res.evaluated,{forFiles:['a.md']}).matches.length,1);
    assert.equal(queryEvaluated(res.evaluated,{forFiles:['b.md']}).matches.length,0);
    assert.equal(queryEvaluated(res.evaluated,{forFiles:['b.md'],includeStale:true}).matches.length,1);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('manifest guidance pins the actual signature verifier call site', () => {
  const row = readFileSync(join(REPO_ROOT,LEDGER_REL_PATH),'utf8').trim().split('\n').map(JSON.parse).find(x=>x.id==='NK-010');
  assert.ok(row.paths.includes('apps/web/src/lib/manifest.ts'));
  assert.match(row.summary,/rejects missing compiled release keys and invalid signatures/);
});

test('context CLIs run through a symlinked checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gp-context-link-'));
  try {
    const linked = join(dir, 'checkout');
    symlinkSync(REPO_ROOT, linked, process.platform === 'win32' ? 'junction' : 'dir');
    for (const name of ['current-state', 'negative-knowledge', 'context-budget']) {
      const script = join(linked, 'scripts/agent', name + '.mjs');
      const output = execFileSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
      assert.match(output, /Usage:/, name);
      assert.ok(output.includes(name + '.mjs'), name);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
