// Regression tests for the shared-core privacy retention gate (owner clarification, AGENTS.md 2026-11-25).
// The four required negative fixtures (missing id, dangling path, vanished test title, verified without evidence) and
// the schema rules each fail; the real manifest passes the static check.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  REQUIRED_IDS, checkManifest, findOverclaims, hasTitleLiteral, judgeTitles, playwrightTestPassed, playwrightReportResults, vitestReportResults, runnerFor, safeRepoPath, titleMatcher, verifyCorePrivacyRetention,
} from '../release/verify-core-privacy-retention.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI = fileURLToPath(new URL('../release/verify-core-privacy-retention.mjs', import.meta.url));
const MANIFEST = join(ROOT, 'docs', 'privacy', 'core-privacy-retention.json');
const AGENTS = 'Protect stealth destinations/local discovery and masking. Preserve exact amount parsing.';

/** A synthetic repository with one source, one vitest file, one spec and one doc per required id. */
function fixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'gp-retention-'));
  for (const d of ['apps/web/src/lib', 'apps/web/e2e', 'docs/user']) mkdirSync(join(root, ...d.split('/')), { recursive: true });
  writeFileSync(join(root, 'AGENTS.md'), AGENTS);
  writeFileSync(join(root, 'apps/web/src/lib/core.ts'), 'export const core = 1;\n');
  writeFileSync(join(root, 'apps/web/src/lib/core.test.ts'), "it('keeps the core mechanism', () => {});\nit(\"masks the amount\", () => {});\n");
  writeFileSync(join(root, 'apps/web/e2e/core.spec.ts'), "test('core journey keeps it', async () => {});\n");
  writeFileSync(join(root, 'docs/user/privacy-limits.md'), '# limits\n');
  return root;
}

function row(id, extra = {}) {
  return {
    id, agentsPhrase: 'masking', status: 'verified',
    sources: ['apps/web/src/lib/core.ts'],
    tests: [{ file: 'apps/web/src/lib/core.test.ts', title: 'keeps the core mechanism' }],
    browserSpecs: [{ file: 'apps/web/e2e/core.spec.ts', title: 'core journey keeps it' }],
    userDocs: ['docs/user/privacy-limits.md'],
    evidence: '(cd apps/web && npx vitest run src/lib/core.test.ts --coverage=false)',
    limits: 'Unit and browser checks only. No anonymity claim.',
    ...extra,
  };
}

function manifest(rows = REQUIRED_IDS.map((id) => row(id))) {
  return {
    format: 'ghostpay-core-privacy-retention/1', clause: 'AGENTS.md', baseSha: 'a'.repeat(40), reviewed: '2026-12-02',
    review: 'AI-assisted; not an audit.', profile: 'lean', mechanisms: rows,
  };
}

function check(m, root) {
  return checkManifest(m, root, readFileSync(join(root, 'AGENTS.md'), 'utf8'));
}

function withRepo(fn) {
  const root = fixtureRepo();
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a complete synthetic manifest passes', () => {
  withRepo((root) => {
    const r = check(manifest(), root);
    assert.deepEqual(r.problems, []);
    assert.equal(r.counts.verified, REQUIRED_IDS.length);
  });
});

test('NEGATIVE missing id: dropping any required mechanism fails', () => {
  withRepo((root) => {
    for (const missing of ['masking', 'rpc-provider-disclosure-p14', 'independent-recovery']) {
      const r = check(manifest(REQUIRED_IDS.filter((id) => id !== missing).map((id) => row(id))), root);
      assert.deepEqual(r.problems, [`required mechanism missing from the manifest: ${missing}`]);
    }
    const dup = manifest([...REQUIRED_IDS.map((id) => row(id)), row('masking')]);
    assert.match(check(dup, root).problems.join('\n'), /masking: duplicate id/);
  });
});

test('NEGATIVE dangling path: a source, test, spec or doc that does not exist fails', () => {
  withRepo((root) => {
    const cases = [
      { sources: ['apps/web/src/lib/gone.ts'] },
      { tests: [{ file: 'apps/web/src/lib/gone.test.ts', title: 'keeps the core mechanism' }] },
      { browserSpecs: [{ file: 'apps/web/e2e/gone.spec.ts', title: 'x' }] },
      { userDocs: ['docs/user/gone.md'] },
    ];
    for (const extra of cases) {
      const r = check(manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, extra) : row(id)))), root);
      assert.match(r.problems.join('\n'), /masking .*referenced path does not exist: .*gone/, JSON.stringify(extra));
    }
    // Paths escaping the repository or absolute paths are refused before any read.
    for (const bad of ['../outside.ts', '/etc/passwd', 'apps\\web\\x.ts', 'apps/web/./src/lib/core.ts']) {
      const r = check(manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, { sources: [bad] }) : row(id)))), root);
      assert.match(r.problems.join('\n'), /not a safe repository-relative path/, bad);
    }
  });
});

test('NEGATIVE vanished test title: a cited title no longer in its file fails', () => {
  withRepo((root) => {
    const m = manifest();
    assert.deepEqual(check(m, root).problems, []);
    writeFileSync(join(root, 'apps/web/src/lib/core.test.ts'), "it('renamed test', () => {});\n");
    const r = check(m, root);
    assert.equal(r.problems.length, REQUIRED_IDS.length);
    assert.match(r.problems[0], /test title not found in apps\/web\/src\/lib\/core\.test\.ts: "keeps the core mechanism"/);
    writeFileSync(join(root, 'apps/web/src/lib/core.test.ts'), "it('keeps the core mechanism', () => {});\n");
    writeFileSync(join(root, 'apps/web/e2e/core.spec.ts'), '// spec emptied\n');
    assert.match(check(m, root).problems.join('\n'), /browserSpecs\[0\]: test title not found/);
    // A prefix or substring of a longer title is not the cited title.
    writeFileSync(join(root, 'apps/web/e2e/core.spec.ts'), "test('core journey keeps it and more', async () => {});\n");
    assert.match(check(m, root).problems.join('\n'), /browserSpecs\[0\]: test title not found/);
  });
});

test('NEGATIVE verified without evidence: a verified row with no test and no spec, or with an open gap, fails', () => {
  withRepo((root) => {
    const bare = manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, { tests: [], browserSpecs: [] }) : row(id))));
    assert.match(check(bare, root).problems.join('\n'), /masking: status verified without a test or browser spec/);
    const vanished = manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, { tests: [{ file: 'apps/web/src/lib/core.test.ts', title: 'nope' }], browserSpecs: [] }) : row(id))));
    assert.match(check(vanished, root).problems.join('\n'), /masking: status verified without a test or browser spec/);
    const withGap = manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, { gap: 'x' }) : row(id))));
    assert.match(check(withGap, root).problems.join('\n'), /verified must not carry an open gap/);
  });
});

test('partial and gap rows need a precise gap and a separately scoped follow-up, never an archived branch', () => {
  withRepo((root) => {
    for (const status of ['partial', 'gap']) {
      const none = manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, { status }) : row(id))));
      const text = check(none, root).problems.join('\n');
      assert.match(text, new RegExp(`status ${status} needs a precise gap`));
      assert.match(text, new RegExp(`status ${status} needs a separately scoped follow-up`));
      const archived = manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, { status, gap: 'g', followUp: 'finish on archive/owner-stop-20261125/f08' }) : row(id))));
      assert.match(check(archived, root).problems.join('\n'), /never an archived product branch/);
      const ok = manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, { status, gap: 'g', followUp: 'separate core work' }) : row(id))));
      assert.deepEqual(check(ok, root).problems, []);
    }
  });
});

test('schema: format, status, phrase quoted from AGENTS.md, unknown fields, runner, spec location and stopped-product sources', () => {
  withRepo((root) => {
    const swap = (extra) => manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, extra) : row(id))));
    assert.match(check({ ...manifest(), format: 'x' }, root).problems.join(), /format must be/);
    assert.match(check({ ...manifest(), extra: 1 }, root).problems.join(), /unknown field extra/);
    assert.match(check(swap({ status: 'done' }), root).problems.join(), /status must be one of/);
    assert.match(check(swap({ agentsPhrase: 'anonymous payments' }), root).problems.join(), /not quoted from AGENTS\.md/);
    // A fragment that is a substring of any AGENTS.md text names no mechanism.
    assert.match(check(swap({ agentsPhrase: 'a' }), root).problems.join(), /agentsPhrase is too short/);
    assert.match(check(swap({ agentsPhrase: '  s  ' }), root).problems.join(), /agentsPhrase is too short/);
    assert.match(check(swap({ owner: 'x' }), root).problems.join(), /unknown field owner/);
    assert.match(check(swap({ id: 'Masking_Row' }), root).problems.join(), /kebab-case/);
    assert.match(check(swap({ browserSpecs: [{ file: 'apps/web/src/lib/core.test.ts', title: 'keeps the core mechanism' }] }), root).problems.join(), /browser spec must be apps\/web\/e2e/);
    assert.match(check(swap({ tests: [{ file: 'docs/user/privacy-limits.md', title: 'x' }] }), root).problems.join(), /no known test runner/);
    mkdirSync(join(root, 'apps/web/src/features/future/ghostid'), { recursive: true });
    writeFileSync(join(root, 'apps/web/src/features/future/ghostid/Review.tsx'), 'x');
    assert.match(check(swap({ sources: ['apps/web/src/features/future/ghostid/Review.tsx'] }), root).problems.join(), /stopped-product module \(F08 GhostID\)/);
    assert.match(check(swap({ limits: 'Payments are unlinkable.' }), root).problems.join(), /anonymity or audit claim/);
    assert.match(checkManifest([], root, AGENTS).problems.join(), /not an object/);
    assert.match(checkManifest({ ...manifest(), mechanisms: {} }, root, AGENTS).problems.join(), /not a list/);
  });
});

test('NEGATIVE over-claim wording: anonymity, unlinkability, untraceable and audit claims fail; each negated limit passes', () => {
  const positive = [
    'Provides anonymity for all payments.', 'Payments are untraceable.', 'Sends are unlinkable. Not audited.', 'Payments are untraceable and unlinkability is achieved.',
    'Offers full anonymity and fully private payments.', 'This design is audited.', 'No anonymity claim, but payments are fully private.', 'It is not audited, but payments are unlinkable.',
    'Anonymity is guaranteed.', 'Not anonymous in general; however payments are untraceable.', 'Payments are not traceable and unlinkability is achieved.',
    'Payments are not only unlinkable but anonymous.', 'GhostPay guarantees privacy.', 'Sender and receiver stay undetectable.', 'Completely private transfers.',
    'No anonymity claim.\nPayments are unlinkable.', 'Unlinkable. No anonymity claim.',
    // A negation idiom is not a cue: it denies nothing about the claim that follows.
    'It is no secret that payments are anonymous.', 'No doubt payments are untraceable.', 'No wonder payments are unlinkable.', 'Without doubt payments are anonymous.',
    'Not just private: payments are anonymous.', 'Not only private, payments are unlinkable.', 'Not merely private, they are untraceable.', 'Nothing less than anonymous payments.',
    // A cue governs only a short stretch of the same clause: a colon or comma starts a new one, and a long gap breaks the link.
    'Does not require an account: payments are anonymous.', 'Does not require trust: payments are unlinkable.', 'Does not require trust, so payments are untraceable.',
    'Does not require a wallet since payments are anonymous.', 'Does not require any setup and payments are unlinkable.', 'Never mind the cost since payments are untraceable.',
    // A conjunction or comma joins claims only between two claim terms.
    'No anonymity, payments are unlinkable.', 'No anonymity or payments are unlinkable.', 'No anonymity and payments are fully private.',
    // Guarantee forms.
    'Payments are guaranteed private.', 'It guarantees private payments.', 'Privacy is guaranteed.', 'Guaranteed-private payments.', 'GhostPay guarantees security.', 'Guarantees the privacy of every payment.',
    'It is guaranteed to be private.',
  ];
  const negated = [
    'No anonymity claim.', 'It makes no anonymity or unlinkability claim.', 'Not an anonymity guarantee.', 'Does not provide anonymity or unlinkability.', 'GhostPay is not audited.',
    'Has not been audited.', 'Not anonymous.', 'There is no anonymity, unlinkability or audit claim.', 'Does not prove the payer stays anonymous.',
    'No anonymity or unlinkability claim (see docs/user/privacy-limits.md).', 'Neither anonymity nor unlinkability is claimed.', 'It never offers unlinkability.',
    'Reduces address reuse only. No anonymity claim. Not audited.', 'It has not yet been audited.', 'Not yet independently audited.',
    'Does not guarantee privacy.', 'Not guaranteed private.', 'Does not guarantee private payments.', 'Does not guarantee the privacy of any payment.',
    'It is not just a hash; it makes no anonymity claim.', 'No anonymity: payments stay linkable.', 'It is not audited, and no anonymity is claimed.',
    'No anonymity, unlinkability or audit claim is made.', 'Makes no anonymity claim, no unlinkability claim and no audit claim.', 'It does not promise anonymity, and it does not promise unlinkability.',
  ];
  for (const text of positive) assert.ok(findOverclaims(text).length >= 1, `must flag: ${text}`);
  for (const text of negated) assert.deepEqual(findOverclaims(text), [], `must pass: ${text}`);
  assert.deepEqual(findOverclaims(undefined), []);
  withRepo((root) => {
    const swap = (extra) => manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, extra) : row(id))));
    for (const text of positive) {
      assert.match(check(swap({ limits: text }), root).problems.join('\n'), /masking: limits uses an anonymity or audit claim/, text);
      assert.match(check(swap({ status: 'partial', gap: text, followUp: 'separate core work' }), root).problems.join('\n'), /masking: gap uses an anonymity or audit claim/, text);
      assert.match(check(swap({ status: 'partial', gap: 'g', followUp: text }), root).problems.join('\n'), /masking: followUp uses an anonymity or audit claim/, text);
      assert.match(check({ ...manifest(), review: text }, root).problems.join('\n'), /manifest review uses an anonymity or audit claim/, text);
    }
    for (const text of negated) {
      assert.deepEqual(check(swap({ limits: text }), root).problems, [], text);
      assert.deepEqual(check({ ...manifest(), review: text }, root).problems, [], text);
    }
    // A negation in one field never exempts a claim in another.
    assert.match(check(swap({ limits: 'No anonymity claim.', status: 'partial', gap: 'Payments are unlinkable.', followUp: 'separate core work' }), root).problems.join('\n'), /masking: gap uses/);
  });
});

test('the real manifest review, limits, gaps and the prose of CORE_PRIVACY_RETENTION.md carry no un-negated anonymity or audit claim', () => {
  const m = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  assert.deepEqual(findOverclaims(m.review), []);
  for (const r of m.mechanisms) for (const field of ['limits', 'gap', 'followUp']) assert.deepEqual(findOverclaims(r[field]), [], `${r.id} ${field}`);
  // The matrix rows quote cited test titles and file names verbatim ("two audited call sites"); the prose around them is the claim surface.
  const md = readFileSync(join(ROOT, 'docs', 'privacy', 'CORE_PRIVACY_RETENTION.md'), 'utf8');
  assert.deepEqual(findOverclaims(md.split('\n').filter((l) => !l.startsWith('|')).join('\n')), []);
  for (const f of readdirSync(join(ROOT, 'docs', 'privacy')).filter((n) => n.endsWith('.md'))) {
    const prose = readFileSync(join(ROOT, 'docs', 'privacy', f), 'utf8').split('\n').filter((l) => !l.startsWith('|')).join('\n');
    assert.deepEqual(findOverclaims(prose), [], f);
  }
});

test('NEGATIVE stopped-product citation: a cited test, browser spec or user doc of a stopped product fails like a source does', () => {
  withRepo((root) => {
    const files = {
      'packages/ux-links/src/tip.test.ts': "it('computes model with exact goal math', () => {});\n",
      'packages/ux-links/src/tip.sparse.test.ts': "it('keeps sparse presets', () => {});\n",
      'packages/ux-links/src/amount.test.ts': "it('parses exact amounts', () => {});\n",
      'apps/web/src/features/future/ghostid/OfflineProfileReview.test.tsx': "it('reviews a profile offline', () => {});\n",
      'apps/web/e2e/pos-terminal.spec.ts': "test('terminal opens', async () => {});\n",
      'examples/pos-terminal/README.md': '# terminal\n',
      'docs/user/ghost-store/guide.md': '# store\n',
    };
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(root, ...rel.split('/').slice(0, -1)), { recursive: true });
      writeFileSync(join(root, ...rel.split('/')), text);
    }
    const swap = (extra) => manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, extra) : row(id))));
    const cases = [
      [{ tests: [{ file: 'packages/ux-links/src/tip.test.ts', title: 'computes model with exact goal math' }] }, /masking tests\[0\]: .*stopped-product module \(F01 GhostTips\).*tip\.test\.ts/],
      [{ tests: [{ file: 'packages/ux-links/src/tip.sparse.test.ts', title: 'keeps sparse presets' }] }, /masking tests\[0\]: .*stopped-product module \(F01 GhostTips\)/],
      [{ tests: [{ file: 'apps/web/src/features/future/ghostid/OfflineProfileReview.test.tsx', title: 'reviews a profile offline' }] }, /masking tests\[0\]: .*stopped-product module \(F08 GhostID\)/],
      [{ browserSpecs: [{ file: 'apps/web/e2e/pos-terminal.spec.ts', title: 'terminal opens' }] }, /masking browserSpecs\[0\]: .*stopped-product module \(F09 GhostPOS\)/],
      [{ userDocs: ['examples/pos-terminal/README.md'] }, /masking userDocs\[0\]: .*stopped-product module \(F09 GhostPOS\)/],
      [{ userDocs: ['docs/user/ghost-store/guide.md'] }, /masking userDocs\[0\]: .*stopped-product module \(F02 GhostStore\)/],
    ];
    for (const [extra, expected] of cases) assert.match(check(swap(extra), root).problems.join('\n'), expected, JSON.stringify(extra));
    // A core test next to the stopped module is not flagged.
    assert.deepEqual(check(swap({ tests: [{ file: 'packages/ux-links/src/amount.test.ts', title: 'parses exact amounts' }] }), root).problems, []);
  });
});

test('the real manifest cites every protected mechanism the owner clause names, including minimal metadata, secure invoice exchange and ordinary private QR', () => {
  const agents = readFileSync(join(ROOT, 'AGENTS.md'), 'utf8');
  const m = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  for (const phrase of ['minimal metadata', 'secure invoice exchange', 'ordinary private QR']) {
    assert.ok(agents.includes(phrase), `AGENTS.md no longer says ${phrase}`);
    const rows = m.mechanisms.filter((r) => r.agentsPhrase === phrase);
    assert.equal(rows.length, 1, phrase);
    assert.ok(REQUIRED_IDS.includes(rows[0].id), `${phrase}: ${rows[0].id} is not a required id`);
  }
});

test('title helpers: exact literals, it.each templates, runners and safe paths', () => {
  assert.ok(hasTitleLiteral("it('a b', f)", 'a b'));
  assert.ok(hasTitleLiteral("it.each([\n  [1],\n])('a b', f)", 'a b'));
  assert.ok(hasTitleLiteral('it("it\'s", f)', "it's"));
  assert.ok(hasTitleLiteral("it('it\\'s', f)", "it's"));
  assert.ok(!hasTitleLiteral("it('a b c', f)", 'a b'));
  assert.ok(titleMatcher('confirms %s')('confirms tor'));
  assert.ok(!titleMatcher('confirms %s')('rejects tor'));
  assert.ok(titleMatcher('plain (title)')('plain (title)'));
  assert.equal(runnerFor('apps/web/src/lib/x.test.ts'), 'apps/web');
  assert.equal(runnerFor('packages/core-crypto/test/a.test.ts'), 'packages/core-crypto');
  assert.equal(runnerFor('scripts/recovery/a.test.mjs'), 'node');
  assert.equal(runnerFor('docs/a.md'), undefined);
  assert.ok(safeRepoPath('apps/web/src/x.ts') && !safeRepoPath('a//b') && !safeRepoPath(''));
});

test('--run judging: a skipped, failed or absent cited title is a problem; only passed counts', () => {
  const cited = [{ row: 'masking', kind: 'test', file: 'f', title: 't' }];
  assert.deepEqual(judgeTitles(cited, [{ file: 'f', title: 't', status: 'passed' }]), { problems: [], passed: 1 });
  for (const status of ['skipped', 'pending', 'failed', 'todo']) {
    assert.match(judgeTitles(cited, [{ file: 'f', title: 't', status }]).problems.join(), /did not pass/, status);
  }
  assert.match(judgeTitles(cited, []).problems.join(), /did not run/);
  assert.match(judgeTitles(cited, [{ file: 'other', title: 't', status: 'passed' }]).problems.join(), /did not run/);
  // One expanded it.each case failing fails the whole cited template.
  const each = [{ row: 'r', kind: 'test', file: 'f', title: 'confirms %s' }];
  assert.match(judgeTitles(each, [{ file: 'f', title: 'confirms a', status: 'passed' }, { file: 'f', title: 'confirms b', status: 'failed' }]).problems.join(), /did not pass/);
});

test('the real manifest passes the static gate and covers every required id', () => {
  const r = verifyCorePrivacyRetention(MANIFEST, ROOT);
  assert.deepEqual(r.problems, []);
  assert.equal(r.rows, REQUIRED_IDS.length);
  assert.deepEqual(r.manifest.mechanisms.map((m) => m.id).sort(), [...REQUIRED_IDS].sort());
  // Statuses are earned: every non-verified row names its gap.
  for (const m of r.manifest.mechanisms) if (m.status !== 'verified') assert.ok(m.gap && m.followUp, m.id);
});

test('CLI: exit 0 on the real manifest, 1 on a broken one, 2 on bad usage', () => {
  const ok = spawnSync(process.execPath, [CLI], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Core privacy retention verified \(static\): 29 mechanisms \(27 verified, 2 partial, 0 gap\)/);
  withRepo((root) => {
    const path = join(root, 'm.json');
    writeFileSync(path, JSON.stringify(manifest(REQUIRED_IDS.slice(1).map((id) => row(id)))));
    const bad = spawnSync(process.execPath, [CLI, '--manifest', path, '--root', root], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /required mechanism missing from the manifest: stealth-destinations-local-discovery/);
    writeFileSync(path, '{not json');
    assert.equal(spawnSync(process.execPath, [CLI, '--manifest', path, '--root', root], { encoding: 'utf8' }).status, 1);
  });
  assert.equal(spawnSync(process.execPath, [CLI, '--bogus'], { encoding: 'utf8' }).status, 2);
});

test('NEGATIVE static title: a title only in a comment, string, describe or skipped/todo/fixme/fails call is not a runnable test', () => {
  for (const text of ["// it('t', f)\nconst x = 't';", "/* it('t', f) */", "/*\n * test('t', f)\n */", "it.skip('t', f)", "it.todo('t')",
    "test.fixme('t', f)", "it.fails('t', f)", "describe('t', () => {})", "test.describe('t', () => {})", "expect(x).toBe('t')",
    "it.skip.each([1])('t', f)", "it.each([1])('a', f); foo()('t')"]) {
    assert.equal(hasTitleLiteral(text, 't'), false, text);
  }
  for (const text of ["it('t', f)", "test(\"t\", f)", 'it.only(`t`, f)', "test.concurrent('t', f)", "it.each([1, 2])('t', f)",
    "page.route('**/*', r);\ntest('t', f)", "const u = 'http://x'; it('t', f)"]) {
    assert.equal(hasTitleLiteral(text, 't'), true, text);
  }
  withRepo((root) => {
    writeFileSync(join(root, 'apps/web/src/lib/core.test.ts'), "it.skip('keeps the core mechanism', () => {});\n");
    assert.match(check(manifest(), root).problems.join('\n'), /test title not found in apps\/web\/src\/lib\/core\.test\.ts/);
  });
});

test('NEGATIVE symlinked parent directory: a referenced path resolving outside the repository fails', () => {
  withRepo((root) => {
    const outside = mkdtempSync(join(tmpdir(), 'gp-retention-outside-'));
    try {
      writeFileSync(join(outside, 'leak.md'), 'x');
      symlinkSync(outside, join(root, 'docs', 'linked'));
      const m = manifest(REQUIRED_IDS.map((id) => (id === 'masking' ? row(id, { userDocs: ['docs/linked/leak.md'] }) : row(id))));
      assert.match(check(m, root).problems.join('\n'), /resolves outside the repository: docs\/linked\/leak\.md/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

test('NEGATIVE Playwright outcome: test.fail(), skipped, fixme, flaky or a failed last attempt never counts as passed', () => {
  const pass = { status: 'expected', expectedStatus: 'passed', annotations: [], results: [{ status: 'passed' }] };
  assert.equal(playwrightTestPassed(pass), true);
  assert.equal(playwrightTestPassed({ ...pass, expectedStatus: 'failed', results: [{ status: 'failed' }], annotations: [{ type: 'fail' }] }), false);
  assert.equal(playwrightTestPassed({ ...pass, status: 'skipped', expectedStatus: 'skipped', results: [{ status: 'skipped' }] }), false);
  assert.equal(playwrightTestPassed({ ...pass, annotations: [{ type: 'fixme' }] }), false);
  assert.equal(playwrightTestPassed({ ...pass, status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] }), false);
  assert.equal(playwrightTestPassed({ ...pass, results: [{ status: 'failed' }] }), false);
  assert.equal(playwrightTestPassed({ ...pass, results: [] }), false);
});

test('report adapters never credit a rejected Playwright outcome or unsuccessful runner exit', () => {
  const file = 'apps/web/e2e/retention.spec.ts';
  const cited = [{ row: 'masking', kind: 'browser spec', file, title: 'retains evidence' }];
  const pass = { status: 'expected', expectedStatus: 'passed', annotations: [], results: [{ status: 'passed' }] };
  const report = (entry) => ({ suites: [{ specs: [{ file: 'retention.spec.ts', title: 'retains evidence', tests: [entry] }] }] });
  const judge = (entry, exit = 0) => judgeTitles(cited, playwrightReportResults(report(entry), exit).results);
  assert.equal(judge(pass).passed, 1);
  for (const entry of [
    { ...pass, status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] },
    { ...pass, status: 'unexpected', expectedStatus: 'failed' },
    { ...pass, expectedStatus: undefined },
    { ...pass, annotations: [{ type: 'fail' }] },
  ]) {
    assert.equal(judge(entry).passed, 0);
    assert.match(judge(entry).problems.join(), /did not pass/);
  }
  for (const exit of [1, null]) {
    const result = playwrightReportResults(report(pass), exit);
    assert.match(result.problems.join(), /exited/);
    assert.equal(judge(pass, exit).passed, 0);
  }
  const unit = { testResults: [{ name: '/repo/apps/web/src/retention.test.ts', assertionResults: [{ title: 'retains evidence', status: 'passed' }] }] };
  const unitCited = [{ row: 'masking', kind: 'test', file: 'apps/web/src/retention.test.ts', title: 'retains evidence' }];
  assert.equal(judgeTitles(unitCited, vitestReportResults(unit, '/repo', 'apps/web', 0).results).passed, 1);
  for (const exit of [1, null]) {
    const result = vitestReportResults(unit, '/repo', 'apps/web', exit);
    assert.match(result.problems.join(), /exited/);
    assert.equal(judgeTitles(unitCited, result.results).passed, 0);
  }
});

// Non-executable examples must not satisfy the static gate; keep real literal and each controls.
test('static title recognizer ignores literal examples and inline comments', () => {
  for (const [source, expected] of [
    [
      "it('t', f)",
      true
    ],
    [
      "// it('t', f)",
      false
    ],
    [
      "it.skip('t', f)",
      false
    ],
    [
      "const ex = \"it('t', f)\";",
      false
    ],
    [
      "const ex = `it('t', f)`;",
      false
    ],
    [
      "x(); /* it('t', f) */",
      false
    ],
    [
      "const ex = `outer ${`it('t', f)`}`;",
      false
    ],
    [
      "const ex = /it('t', f)/;",
      false
    ],
    [
      "it.each([[')'], ['(']])('t', f)",
      true
    ],
    [
      "it('t' + suffix, f)",
      false
    ],
    [
      "const x = 'http://x'; it('t', f)",
      true
    ],
    [
      "page.route('**/*', r); test('t', f)",
      true
    ],
    [
      "test.concurrent('t', f)",
      true
    ],
    [
      "it.only(`t`, f)",
      true
    ],
    [
      "obj.test('t', f)",
      false
    ],
    [
      "it.skip.each([1])('t', f)",
      false
    ],
    [
      "it.each([1])('a', f); foo()('t')",
      false
    ],
    [
      "it(/* comment */ 't', f)",
      true
    ],
    [
      "/* example */ it('t', f)",
      true
    ],
    [
      "const x = `example ${foo({a: `nested`})}`; it('t', f)",
      true
    ],
    [
      "it('t', f); /* unfinished",
      true
    ],
    [
      "it('t",
      false
    ]
  ]) {
    assert.equal(hasTitleLiteral(source, 't'), expected, source);
  }
});
