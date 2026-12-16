// node --test scripts/qualification/tor-recovery/scenarios.journal.test.mjs
//
// Recovery scenarios for the encrypted payment-attempt journal, driven through the real built offline reader
// (tools/payment-journal-reader, PR #1004) opened from file:// in Chromium inside a network-less namespace.
// Fixtures are synthetic and come from the application's own exporter. NOTHING here ran in Tor Browser: each scenario
// names the Tor event it stands for and what the emulation does and does not show.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CLASS, record } from './lib/evidence.mjs';
import { fixtureSet } from './lib/context.mjs';
import { FORBIDDEN_CLAIMS, MESSAGES, SCOPE_NOTE, viewFromDom, viewFromPlaintext } from './lib/journal-view.mjs';
import { JOURNAL_DOMAIN, oracleOpen } from './lib/journal-oracle.mjs';
import { runReader } from './lib/reader-driver.mjs';
import { makeSandbox } from './lib/sandbox.mjs';

const fx = await fixtureSet();
const pass = fx.journal.passphrase;
const boxes = [];
const newBox = () => {
  const box = makeSandbox();
  boxes.push(box);
  return box;
};
after(() => boxes.forEach((b) => b.cleanup()));
const open = (label, file, passphrase = pass) => ({ type: 'open', label, file, passphrase });
const expected = {
  newer: viewFromPlaintext(await oracleOpen(fx.journal.files.newer, pass)),
  older: viewFromPlaintext(await oracleOpen(fx.journal.files.older, pass)),
  empty: viewFromPlaintext(await oracleOpen(fx.journal.files.empty, pass)),
};

/** The assertions every successful open must satisfy, whatever event preceded it. */
function assertOpenedExactly(state, view, label) {
  assert.equal(state.status, MESSAGES.opened, `${label}: status`);
  assert.deepEqual(viewFromDom(state), view, `${label}: the page must show exactly the authenticated plaintext`);
  assert.equal(state.passphraseValue, '', `${label}: the passphrase field must be cleared`);
}

function assertNoLocalDependency(result, label) {
  assert.deepEqual(result.probe, [], `${label}: storage, network, clipboard or download API touched: ${result.probe}`);
  assert.deepEqual(result.pageErrors, [], `${label}: page errors`);
  assert.deepEqual(result.storage, { localStorageKeys: 0, sessionStorageKeys: 0, databases: [] }, `${label}: the reader wrote browser storage`);
  assert.deepEqual(result.requests.filter((u) => !u.startsWith('file://')), [], `${label}: a non-file request was issued`);
}

const events = [
  {
    id: 'SC-01', name: 'complete browser storage loss',
    emulates: 'all browser state is gone; only the exported file and the passphrase survive',
    between: (box, first) => rmSync(first.profileDir, { recursive: true, force: true }),
  },
  {
    id: 'SC-02', name: 'browser restart',
    emulates: 'Tor Browser is closed and started again on the same profile directory',
    between: () => undefined,
  },
  {
    id: 'SC-03', name: 'New Identity',
    emulates: 'all tabs closed and every origin\'s storage and cookies cleared, then a new window; circuits are not modelled',
    between: (box, first) => {
      for (const entry of ['Default', 'Local State', 'Singleton', 'SingletonLock', 'SingletonCookie']) rmSync(join(first.profileDir, entry), { recursive: true, force: true });
    },
  },
  {
    id: 'SC-04', name: 'new browser installation',
    emulates: 'a different profile in a different home directory, and the reader file copied to a different path',
    between: (box, first, state) => {
      const copy = join(box.root, 'moved');
      mkdirSync(copy);
      cpSync(fx.reader.path, join(copy, 'reader-copy.html'));
      state.html = join(copy, 'reader-copy.html');
      state.profile = 'profile-new-install';
    },
  },
];

for (const event of events) {
  test(`${event.id} ${event.name}: the saved export opens again from the file and the passphrase alone`, async () => {
    const box = newBox();
    const state = { html: fx.reader.path, profile: 'profile-a' };
    const first = await runReader(box, { html: state.html, profile: state.profile, actions: [open('before event', fx.journal.paths.newer)] });
    assert.equal(first.run.status, 0, first.run.stderr.toString());
    assert.equal(first.run.method.netns, true, 'the run must be inside the network-less namespace');
    assertOpenedExactly(first.result.results[0], expected.newer, 'before event');

    event.between(box, first, state);
    if (event.id !== 'SC-04') state.profile = event.id === 'SC-01' ? 'profile-b' : 'profile-a';

    const second = await runReader(box, { html: state.html, profile: state.profile, actions: [{ type: 'read', label: 'cold start' }, open('after event', fx.journal.paths.newer)] });
    assert.equal(second.run.status, 0, second.run.stderr.toString());
    const [cold, after] = second.result.results;
    assert.deepEqual([cold.status, cold.articles.length, cold.passphraseValue, cold.fileCount], ['', 0, '', 0], 'a restarted reader must start empty: nothing is remembered');
    assertOpenedExactly(after, expected.newer, 'after event');
    assertNoLocalDependency(second.result, event.id);
    record(event.id, {
      scenario: event.name, emulates: event.emulates, classification: CLASS.chromium, networkDenied: second.run.method.netns,
      browserVersion: second.result.browserVersion, readerSha256: fx.reader.sha256, recordsShown: after.articles.length,
      openMs: after.ms, outcome: 'evidence from the file displayed in full; browser storage untouched',
      notShown: 'Tor Browser behaviour; whether New Identity or restart deletes the file (it lives outside the browser); duplicate-payment protection is NOT restored by the reader',
    });
  });
}

test('SC-05 missing local wallet records: the reader shows only what the file holds and never claims more', async () => {
  const box = newBox();
  const { result } = await runReader(box, {
    html: fx.reader.path,
    actions: [open('empty export', fx.journal.paths.empty), open('older export', fx.journal.paths.older), open('newer export', fx.journal.paths.newer)],
  });
  const [empty, older, newer] = result.results;
  assertOpenedExactly(empty, expected.empty, 'empty');
  assert.deepEqual(empty.headings, ['Active attempts (0)', 'Dismissed payments (0)']);
  assertOpenedExactly(older, expected.older, 'older');
  assertOpenedExactly(newer, expected.newer, 'newer');
  // An unresolved attempt is displayed as unknown, never as failed or cancelled.
  assert.ok(newer.articles.some((a) => a.title === 'payment · unknown'));
  assert.ok(!newer.articles.some((a) => /fail|cancel|reject/i.test(a.title)));
  // Wording: every state the page can be in is free of completeness, freshness, safety and anonymity claims.
  for (const state of [empty, older, newer]) {
    assert.doesNotMatch(`${state.status}\n${state.evidenceText}`, FORBIDDEN_CLAIMS);
  }
  assert.doesNotMatch(result.environment.bodyText, FORBIDDEN_CLAIMS);
  assert.match(result.environment.bodyText, /Confirm the outcome independently before considering another payment/);
  assert.match(newer.status, /Chain outcomes require separate verification/);
  record('SC-05', {
    scenario: 'missing local wallet records', classification: CLASS.chromium,
    outcome: 'file content displayed exactly; empty export opens with 0 and 0 records and the same neutral message; no completeness wording',
    pinnedMessages: { opened: MESSAGES.opened, refused: MESSAGES.refused, precheck: MESSAGES.precheck },
  });
});

test('SC-05b the opened view says, in one fixed sentence, that the file shows only what it contained when it was saved', async () => {
  const box = newBox();
  const { result } = await runReader(box, {
    html: fx.reader.path,
    actions: [{ type: 'read', label: 'before opening' }, open('empty export', fx.journal.paths.empty), open('older export', fx.journal.paths.older), open('newer export', fx.journal.paths.newer), open('wrong passphrase', fx.journal.paths.newer, `${pass}-x`)],
  });
  const [before, empty, older, newer, refused] = result.results;
  for (const state of [empty, older, newer]) {
    assert.equal(state.evidenceText.split(SCOPE_NOTE).length - 1, 1, `${state.label}: the note appears exactly once above the records`);
    assert.equal(state.evidenceText.indexOf(SCOPE_NOTE), 0, `${state.label}: the note comes before the first heading`);
  }
  for (const state of [before, refused]) assert.ok(!state.evidenceText.includes('contained when it was saved'), `${state.label}: the note belongs to an opened view only`);
  assert.ok(!result.environment.bodyText.includes('contained when it was saved'), 'the page does not show the note after a refusal');
  // Wording rule: it limits the claim; it must not claim completeness, freshness or safety, and it carries no per-file information.
  assert.doesNotMatch(SCOPE_NOTE, FORBIDDEN_CLAIMS);
  assert.doesNotMatch(SCOPE_NOTE, /\b(stale|outdated|old(?:er)?|newer|current|latest|fresh|revision|version|exported at)\b/i);
  assert.deepEqual(SCOPE_NOTE.match(/[.;]/g), [';', '.'], 'one sentence: a single semicolon and the final full stop');
  assert.ok(SCOPE_NOTE.endsWith('.'));
  record('SC-05b', {
    scenario: 'the reader says an export may not show everything', classification: CLASS.chromium,
    outcome: 'the same sentence heads the records of an empty, an older and a newer export and is absent after a refusal and before an open; it passes the no-completeness-claim check and carries no per-file information',
    note: SCOPE_NOTE,
  });
});

test('SC-06 outdated export: an authentic older file opens normally and nothing on the page can reveal that it is older', async () => {
  const box = newBox();
  const { result } = await runReader(box, { html: fx.reader.path, actions: [open('older', fx.journal.paths.older), open('newer', fx.journal.paths.newer)] });
  const [older, newer] = result.results;
  assertOpenedExactly(older, expected.older, 'older');
  assertOpenedExactly(newer, expected.newer, 'newer');
  assert.equal(older.status, newer.status, 'the status line is identical for a stale and a current export');
  const ids = (view) => view.map((r) => r['Attempt ID']);
  assert.ok(ids(expected.older).every((id) => ids(expected.newer).includes(id)), 'the older file is a subset of the newer state');
  assert.ok(ids(expected.newer).length > ids(expected.older).length, 'the newer state holds attempts the older file lacks');
  const newest = (view) => Math.max(...view.map((r) => Number(r['Created (Unix milliseconds)'])));
  assert.ok(newest(expected.older) < newest(expected.newer));
  assert.doesNotMatch(`${older.status}${older.evidenceText}${result.environment.bodyText}`, /\b(stale|outdated|old(?:er)?|newer|current|latest|fresh|revision|version|exported at)\b/i,
    'the page carries no freshness information of any kind');
  record('SC-06', {
    scenario: 'outdated export', classification: CLASS.chromium,
    outcome: 'older authentic export accepted with the same message as the current one; only per-record createdAt is visible',
    olderRecords: ids(expected.older).length, newerRecords: ids(expected.newer).length,
    detectableBy: 'the user comparing the newest displayed createdAt (Unix ms) with their own memory of their last payment; nothing in the file or page proves freshness',
  });
});

/** A benign re-save of the export: every one of these must open and show exactly the authenticated plaintext. */
const BOM = '\uFEFF';
const hexTail = (text) => text.slice(JOURNAL_DOMAIN.length);
const resaved = (base) => ({
  'trailing LF': `${base}\n`,
  'trailing CRLF': `${base}\r\n`,
  'leading space': ` ${base}`,
  'upper-case hex': base.slice(0, JOURNAL_DOMAIN.length) + hexTail(base).toUpperCase(),
  'UTF-8 BOM': `${BOM}${base}`,
  'tab, CR and LF on both ends': `\t\r\n${base}\n\r\t `,
  'BOM, CRLF and upper-case hex together': `${BOM}\r\n${base.slice(0, JOURNAL_DOMAIN.length)}${hexTail(base).toUpperCase()}\r\n`,
});

function writeVariants(box, variants) {
  const actions = [];
  for (const [name, text] of Object.entries(variants)) {
    const file = join(box.root, `${name.replace(/\W+/g, '-')}.txt`);
    writeFileSync(file, text);
    actions.push(open(name, file));
  }
  return actions;
}

test('SC-D1 a saved copy with a trailing newline, a leading space, a byte-order mark or upper-case hex opens and shows exactly the authenticated plaintext', async () => {
  const box = newBox();
  const variants = resaved(fx.journal.files.older);
  const { result } = await runReader(box, { html: fx.reader.path, actions: writeVariants(box, variants) });
  assert.equal(result.results.length, Object.keys(variants).length);
  for (const state of result.results) assertOpenedExactly(state, expected.older, state.label);
  assertNoLocalDependency(result, 'SC-D1');
  record('SC-D1', {
    scenario: 'benign re-save of the export file', classification: CLASS.chromium, severity: 'medium (availability of recovery, not confidentiality); was defect D1',
    outcome: `${result.results.length} re-saved variants (trailing LF, trailing CRLF, leading space, upper-case hex, UTF-8 BOM, tab/CR/LF padding on both ends, and a combination) open and show exactly the authenticated plaintext`,
    fix: 'tools/payment-journal-reader/normalize.ts: strip one leading U+FEFF, trim ASCII whitespace, lower-case only the hex after the last dot; belongs to the #1004 owner',
    variants: Object.keys(variants),
  });
});

test('SC-D1b what the tolerance does not widen to: interior whitespace, non-hex, truncation, a changed prefix and non-ASCII whitespace are still refused with the one generic message', async () => {
  const box = newBox();
  const base = fx.journal.files.older;
  const at = JOURNAL_DOMAIN.length + 40;
  const flip = (c) => (c === '0' ? '1' : '0');
  const refused = {
    'interior space': `${base.slice(0, at)} ${base.slice(at)}`,
    'interior LF (a wrapped line)': `${base.slice(0, at)}\n${base.slice(at)}`,
    'interior tab': `${base.slice(0, at)}\t${base.slice(at)}`,
    'non-hex letter in the body': `${base.slice(0, at)}g${base.slice(at + 1)}`,
    'body wrapped in quotes': `"${base}"`,
    '0x before the body': `${base.slice(0, JOURNAL_DOMAIN.length)}0x${hexTail(base)}`,
    'truncated by one character': base.slice(0, -1),
    'truncated by two characters': base.slice(0, -2),
    'truncated to the prefix': base.slice(0, JOURNAL_DOMAIN.length),
    'upper-case prefix': base.slice(0, JOURNAL_DOMAIN.length).toUpperCase() + hexTail(base),
    'no-break space before': `\u00a0${base}`,
    'em space after': `${base}\u2003`,
    'only whitespace': '\r\n \t\n',
    'tampered last digit, upper-case': base.slice(0, JOURNAL_DOMAIN.length) + (hexTail(base).slice(0, -1) + flip(base.at(-1))).toUpperCase(),
  };
  const actions = writeVariants(box, refused);
  actions.push(open('padded file, wrong passphrase', writeVariants(box, { 'padded wrong': `${base}\r\n` })[0].file, `${pass}-x`));
  const { result } = await runReader(box, { html: fx.reader.path, actions });
  const byLabel = Object.fromEntries(result.results.map((s) => [s.label, s]));
  for (const name of [...Object.keys(refused), 'padded file, wrong passphrase']) {
    assert.equal(byLabel[name].status, MESSAGES.refused, `${name}: must be refused with the one generic message`);
    assert.equal(byLabel[name].articles.length, 0, `${name}: no record may be shown`);
    assert.equal(byLabel[name].evidenceText, '', `${name}: nothing may be shown`);
  }
  assertNoLocalDependency(result, 'SC-D1b');
  record('SC-D1b', {
    scenario: 'tolerance of a re-saved export does not accept damaged or altered files', classification: CLASS.chromium,
    outcome: `${Object.keys(refused).length + 1} altered files refused with the one generic message and no record shown; authenticated decryption still decides integrity (a tampered upper-case copy and a padded copy with the wrong passphrase are refused)`,
    refusedVariants: [...Object.keys(refused), 'padded file, wrong passphrase'],
    notAccepted: 'non-ASCII whitespace (e.g. no-break space, em space) is outside the tolerance by design; the app preflight (journalBackup/classify.ts on the W2 branch) uses String.trim and is wider',
  });
});

test('SC-D1c the size precheck leaves room for a byte-order mark and padding, and is still bounded', async () => {
  const box = newBox();
  // MAX_FILE_BYTES in reader.ts is the size of the largest valid journal; a re-saved copy of that file is a few bytes longer.
  const prefixAndHex = JOURNAL_DOMAIN.length + 2 * (16 + 12 + (2 * 100_000 + 3) + 16);
  const garbage = (extra) => `${JOURNAL_DOMAIN}${'0'.repeat(prefixAndHex - JOURNAL_DOMAIN.length)}${' '.repeat(extra)}`;
  const { result } = await runReader(box, {
    html: fx.reader.path,
    actions: writeVariants(box, { 'largest size plus 16 bytes of padding': garbage(16), 'largest size plus 1024 bytes': garbage(1024), 'largest size plus 1025 bytes': garbage(1025) }),
  });
  const [padded, edge, over] = result.results;
  assert.equal(padded.status, MESSAGES.refused, 'a padded file of that size reaches the journal check (not the size precheck)');
  assert.equal(edge.status, MESSAGES.refused, 'the slack is exactly 1024 bytes');
  assert.equal(over.status, MESSAGES.precheck, 'a file more than 1024 bytes over the largest valid journal is stopped before it is read');
  record('SC-D1c', {
    scenario: 'size precheck slack for a re-saved maximum-size export', classification: CLASS.chromium,
    outcome: 'padding up to 1024 bytes passes the precheck and is refused by the journal check (synthetic non-journal bytes); 1025 bytes over is stopped by the precheck',
  });
});
