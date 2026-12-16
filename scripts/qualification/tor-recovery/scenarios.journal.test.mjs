// node --test scripts/qualification/tor-recovery/scenarios.journal.test.mjs
//
// Recovery scenarios for the encrypted payment-attempt journal, driven through the real built offline reader
// (tools/payment-journal-reader, PR #1004) opened from file:// in Chromium inside a network-less namespace.
// Fixtures are synthetic and come from the application's own exporter. NOTHING here ran in Tor Browser: each scenario
// names the Tor event it stands for and what the emulation does and does not show.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { CLASS, record } from './lib/evidence.mjs';
import { fixtureSet } from './lib/context.mjs';
import { FORBIDDEN_CLAIMS, MESSAGES, viewFromDom, viewFromPlaintext } from './lib/journal-view.mjs';
import { oracleOpen } from './lib/journal-oracle.mjs';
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

test('SC-05b gap G1: the page itself does not say that an export may be older or incomplete', { todo: 'owner #1004 decision: add one sentence to the page; README already says "A backup covers only activity captured at export time"' }, async () => {
  const box = newBox();
  const { result } = await runReader(box, { html: fx.reader.path, actions: [open('empty export', fx.journal.paths.empty)] });
  const shown = `${result.environment.bodyText}\n${result.results[0].status}`;
  assert.match(shown, /(older|incomplete|not complete|may not include|only (?:the )?(?:activity|attempts) (?:captured|saved) (?:at|when))/i);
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

test('SC-D1 defect: a saved copy with a trailing newline, a leading space or upper-case hex is refused with the generic message', { todo: 'D1 owner #908/#1004: trim ASCII whitespace and accept upper-case hex before the shape check in openJournalBackup' }, async () => {
  const box = newBox();
  const base = fx.journal.files.older;
  const variants = { 'trailing LF': `${base}\n`, 'trailing CRLF': `${base}\r\n`, 'leading space': ` ${base}`, 'upper-case hex': base.slice(0, 58) + base.slice(58).toUpperCase() };
  const actions = [];
  for (const [name, text] of Object.entries(variants)) {
    const file = join(box.root, `${name.replace(/\W+/g, '-')}.txt`);
    writeFileSync(file, text);
    actions.push(open(name, file));
  }
  const { result } = await runReader(box, { html: fx.reader.path, actions });
  for (const state of result.results) assert.equal(state.status, MESSAGES.opened, `${state.label} was refused`);
});

test('SC-D1b the same four copies are refused today, with the generic message and no hint (pins current behaviour for the report)', async () => {
  const box = newBox();
  const base = fx.journal.files.older;
  const variants = { 'trailing LF': `${base}\n`, 'trailing CRLF': `${base}\r\n`, 'leading space': ` ${base}`, 'upper-case hex': base.slice(0, 58) + base.slice(58).toUpperCase(), 'UTF-8 BOM': `﻿${base}` };
  const actions = [];
  for (const [name, text] of Object.entries(variants)) {
    const file = join(box.root, `${name.replace(/\W+/g, '-')}.txt`);
    writeFileSync(file, text);
    actions.push(open(name, file));
  }
  const { result } = await runReader(box, { html: fx.reader.path, actions });
  const byLabel = Object.fromEntries(result.results.map((s) => [s.label, s.status]));
  assert.deepEqual(byLabel, {
    'trailing LF': MESSAGES.refused, 'trailing CRLF': MESSAGES.refused, 'leading space': MESSAGES.refused, 'upper-case hex': MESSAGES.refused,
    'UTF-8 BOM': MESSAGES.opened,
  });
  record('SC-D1', {
    scenario: 'benign re-save of the export file', classification: CLASS.chromium, severity: 'medium (availability of recovery, not confidentiality)',
    outcome: 'trailing LF, trailing CRLF, leading space and upper-case hex are refused with the generic message; a UTF-8 BOM is tolerated',
    fix: 'trim ASCII whitespace and lower-case the body before the shape check (owner #908 attemptJournalPortable.ts / #1004)',
  });
  assert.ok(existsSync(fx.reader.path));
});
