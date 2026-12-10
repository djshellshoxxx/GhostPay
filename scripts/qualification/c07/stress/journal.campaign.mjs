import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'vitest';
import * as journal from '../../../../apps/web/src/lib/duplicateAttemptJournal';
import { createTestLocks } from '../../../../apps/web/src/test/locks';
import { memoryIndexedDb } from '../../../../apps/web/src/test/memoryIndexedDb';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const sourcePaths = [
  'apps/web/src/lib/duplicateAttemptJournal.ts',
  'apps/web/src/lib/attemptJournalStorage.ts',
  'apps/web/src/test/locks.ts',
  'apps/web/src/test/memoryIndexedDb.ts',
  'package-lock.json',
  'scripts/qualification/c07/stress/journal.campaign.mjs',
  'scripts/qualification/c07/stress/vitest.config.mjs',
];
const measureCooldown = process.env.GP_C07_COOLDOWN === '1';
const seed = 2026121017;
const quick = process.env.GP_C07_SMOKE === '1';
const windows = new AsyncLocalStorage();
const key = journal.ATTEMPT_JOURNAL_KEY;
const duplicate = (error) => error?.translation?.key === journal.DUPLICATE_ATTEMPT_MESSAGE;
const storageUnavailable = (error) =>
  error?.translation?.key ===
  'error.duplicateAttemptJournal.theWalletAttemptJournalIsUnavailableOrInvalidNoNew';
const full = (error) =>
  error?.translation?.key ===
  'error.duplicateAttemptJournal.theWalletAttemptJournalReachedItsSafetyLimitReviewAnd';
const hash = (v) => '0x' + v.toString(16).padStart(64, '0');
const account = (v) => '0x' + ((v % 4) + 1).toString(16).repeat(40);
function input(v) {
  return {
    key: hash(v),
    chainId: v % 2 === 0 ? 84532 : 11155111,
    account: account(v),
    kind: 'payment',
    txDigest: hash(1000000 + v),
  };
}
function storage() {
  let raw = null;
  return {
    failWrites: false,
    writeCount: 0,
    getItem: (k) => (k === key ? raw : null),
    setItem(k, value) {
      assert.equal(k, key);
      if (this.failWrites) throw new DOMException('quota', 'QuotaExceededError');
      raw = value;
      this.writeCount++;
    },
    removeItem(k) {
      if (k === key) raw = null;
    },
  };
}
function tab(db, locks) {
  return {
    db,
    locks,
    localStorage: storage(),
    sessionStorage: storage(),
    dispatchEvent() {
      return true;
    },
    addEventListener() {},
    removeEventListener() {},
  };
}
function pair() {
  const db = memoryIndexedDb(),
    locks = createTestLocks();
  return [tab(db, locks), tab(db, locks)];
}
const asTab = (t, run) => windows.run(t, run);
const locked = (t, run) => asTab(t, () => journal.withAttemptJournal(run));
function admitWithCallback(t, payment, afterCommit) {
  return asTab(t, () =>
    journal.withAttemptJournal(
      (store) => journal.beginAttempt(payment, store),
      {},
      (draft) => {
        // Observe the wallet dispatch boundary while the committing tab still owns the lock.
        afterCommit();
        assert.ok(t.locks.isHeld(journal.ATTEMPT_JOURNAL_LOCK));
        const saved = journal.readAttempts(t.localStorage).filter((record) => record.id === draft.id);
        assert.equal(saved.length, 1);
        assert.equal(saved[0].key, payment.key);
        assert.equal(saved[0].status, 'unknown');
      },
    ),
  );
}
function safeSnapshot(t, payment, expectedStatus, expectedHash) {
  return locked(t, (store) => {
    const records = journal.readAttempts(store);
    if (expectedStatus === 'empty') {
      assert.equal(records.length, 0);
      return 'empty';
    }
    assert.equal(records.length, 1);
    const [record] = records;
    for (const [field, value] of Object.entries(payment)) assert.equal(record[field], value);
    assert.equal(record.status, expectedStatus);
    assert.equal(record.hash, expectedHash);
    return record.status;
  });
}
function random() {
  let state = seed;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}
const randomInt = random();
const stats = {
  seed,
  smoke: quick,
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  method:
    'Production journal and storage adapter. In-process lock and IndexedDB fixtures. Independent expected field and call-count checks. Zero-delay IDB model tasks use setImmediate. No browser, wallet, chain, finality, RPC or physical crash evidence.',
  lifecycle: { admissions: 0, hashes: 0, nonces: 0, replacements: 0 },
  recovery: {
    lostResponse: 0,
    afterMirrorFailure: 0,
    submittedAfterStaleRead: 0,
    deniedBeforeIDBOpen: 0,
    withdrawnBeforeWallet: 0,
    retainedHashRetry: 0,
  },
  contention: {
    sameScope: 0,
    independentKeys: 0,
    winnersA: 0,
    winnersB: 0,
    expectedCalls: 0,
    actualCalls: 0,
  },
  recoveryDispatch: { commitCallbacks: 0, expectedCalls: 0, actualCalls: 0 },
  unresolvedAfterInterruption: 0,
  capacity: {},
  memory: [],
};

const recoveryLatencies = [];
function sample(phase) {
  const { rss, heapUsed } = process.memoryUsage();
  stats.memory.push({ phase, rssBytes: rss, heapUsedBytes: heapUsed });
}
async function lifecycles() {
  const count = quick ? 5 : 25000;
  for (let i = 1; i <= count; i++) {
    const store = storage(),
      payment = input(i),
      tx = hash(250000 + i),
      replacement = hash(500000 + i);
    const draft = journal.beginAttempt(payment, store);
    assert.equal(journal.readAttempts(store)[0].status, 'unknown');
    stats.lifecycle.admissions++;
    journal.finishAttempt(draft, tx, store);
    assert.equal(journal.readAttempts(store)[0].hash, tx);
    stats.lifecycle.hashes++;
    const nonce = randomInt() % 1000000;
    await journal.recordAttemptNonce(tx, nonce, payment, { storage: store, lockManager: createTestLocks() });
    assert.equal(journal.readAttempts(store)[0].nonce, nonce);
    stats.lifecycle.nonces++;
    journal.addReplacement(draft.id, tx, nonce, replacement, store);
    const records = journal.readAttempts(store);
    assert.equal(records.length, 1);
    assert.deepEqual(records[0].replacements, [replacement]);
    assert.equal(records[0].hash, tx);
    assert.equal(store.writeCount, 4);
    stats.lifecycle.replacements++;
    if (i % 5000 === 0) sample('lifecycles ' + i);
  }
}
async function recoveryCampaign() {
  const count = quick ? 40 : 10000;
  for (let i = 1; i <= count; i++) {
    const [first, restarted] = pair(),
      payment = input(i),
      tx = hash(i + 2000000);
    const mode = randomInt() % 6;
    let calls = 0,
      expectedCalls = 0,
      status = 'unknown';
    let callbacks = 0;
    const admit = (t, authorized = true) =>
      admitWithCallback(t, payment, () => {
        callbacks++;
        if (authorized) calls++;
      });
    let draft;
    switch (mode) {
      case 0:
        await admit(first);
        expectedCalls = 1;
        stats.recovery.lostResponse++;
        break;
      case 1:
        first.localStorage.failWrites = true;
        await assert.rejects(admit(first), storageUnavailable);
        stats.recovery.afterMirrorFailure++;
        break;
      case 2:
        draft = await admit(first);
        expectedCalls = 1;
        await locked(first, (store) => journal.finishAttempt(draft, tx, store));
        status = 'submitted';
        stats.recovery.submittedAfterStaleRead++;
        break;
      case 3:
        first.db = {
          open() {
            throw new Error('IDB unavailable');
          },
        };
        await assert.rejects(admit(first), storageUnavailable);
        status = 'empty';
        stats.recovery.deniedBeforeIDBOpen++;
        break;
      case 4:
        draft = await admit(first, false);
        await locked(first, (store) => journal.removeUnsentAttempt(draft, store));
        status = 'empty';
        stats.recovery.withdrawnBeforeWallet++;
        break;
      case 5:
        draft = await admit(first);
        expectedCalls = 1;
        first.localStorage.failWrites = true;
        await assert.rejects(
          asTab(first, () => journal.finishReturnedAttempt(draft, tx)),
          storageUnavailable,
        );
        assert.equal(asTab(first, () => journal.readReturnedAttempts())[0].hash, tx);
        first.localStorage.failWrites = false;
        await asTab(first, () => journal.retryReturnedAttempts());
        assert.equal(asTab(first, () => journal.readReturnedAttempts()).length, 0);
        status = 'submitted';
        stats.recovery.retainedHashRetry++;
        break;
    }
    // A quota failure can leave an IDB record; either failure must suppress dispatch.
    const expectedCallbacks = expectedCalls + (mode === 4 ? 1 : 0);
    assert.equal(callbacks, expectedCallbacks);
    assert.equal(calls, expectedCalls);
    assert.equal(restarted.localStorage.getItem(key), null);
    const before = performance.now();
    const observed = await safeSnapshot(restarted, payment, status, status === 'submitted' ? tx : undefined);
    recoveryLatencies.push(performance.now() - before);
    if (status === 'empty') {
      await admit(restarted);
      expectedCalls++;
      assert.equal(callbacks, expectedCallbacks + 1);
      await safeSnapshot(restarted, payment, 'unknown');
    } else {
      await assert.rejects(admit(restarted), duplicate);
      assert.equal(callbacks, expectedCallbacks);
    }
    assert.equal(calls, expectedCalls);
    stats.recoveryDispatch.commitCallbacks += callbacks;
    stats.recoveryDispatch.actualCalls += calls;
    stats.recoveryDispatch.expectedCalls += expectedCalls;
    if (observed === 'unknown') stats.unresolvedAfterInterruption++;
    if (i % 2000 === 0) sample('recovery ' + i);
  }
}
async function contentions() {
  const count = quick ? 20 : 1000;
  for (let i = 1; i <= count; i++) {
    const [a, b] = pair(),
      p = input(i),
      independent = i % 5 === 0,
      reverse = (randomInt() & 1) === 1;
    const q = independent ? input(i + 900000) : p;
    const calls = [0, 0],
      actors = [
        [a, p, 0],
        [b, q, 1],
      ];
    if (reverse) actors.reverse();
    const outcomes = await Promise.allSettled(
      actors.map(([t, payment, idx]) =>
        admitWithCallback(t, payment, () => {
          calls[idx]++;
        }),
      ),
    );
    const successful = outcomes.filter((v) => v.status === 'fulfilled').length;
    assert.equal(successful, independent ? 2 : 1);
    for (const [order, outcome] of outcomes.entries()) {
      if (outcome.status === 'rejected') assert.ok(duplicate(outcome.reason));
      assert.equal(calls[actors[order][2]], outcome.status === 'fulfilled' ? 1 : 0);
    }
    const expected = independent ? 2 : 1;
    assert.equal(calls[0] + calls[1], expected);
    assert.equal(await locked(a, (store) => journal.readAttempts(store).length), expected);
    if (independent) stats.contention.independentKeys++;
    else {
      stats.contention.sameScope++;
      stats.contention[calls[0] ? 'winnersA' : 'winnersB']++;
    }
    stats.contention.actualCalls += calls[0] + calls[1];
    stats.contention.expectedCalls += expected;
  }
}
async function capacity() {
  const store = storage(),
    attempts = [];
  for (let i = 0; i < 128; i++) attempts.push(journal.beginAttempt(input(i + 1), store));
  const rounds = quick ? 2 : 256;
  let peakChars = store.getItem(key).length;
  for (let i = 0; i < rounds; i++) {
    assert.throws(() => journal.beginAttempt(input(200000 + i), store), full);
    const idx = i % attempts.length;
    journal.removeUnsentAttempt(attempts[idx], store);
    attempts[idx] = journal.beginAttempt(input(i + 300000), store);
    peakChars = Math.max(peakChars, store.getItem(key).length);
  }
  for (let i = 0; i < attempts.length; i++) journal.finishAttempt(attempts[i], hash(400000 + i), store);
  const records = journal.readAttempts(store);
  assert.equal(records.length, 128);
  assert.equal(new Set(records.map((r) => r.key)).size, 128);
  assert.ok(records.every((record) => record.status === 'submitted'));
  stats.capacity = {
    highWaterRecords: 128,
    deniedWhileFull: rounds,
    definiteUnsentSlotsReused: rounds,
    outstandingHashesRecorded: 128,
    peakSerializedChars: Math.max(peakChars, store.getItem(key).length),
  };
}
test('C07 supplemental production journal model campaign', async () => {
  const properties = ['window', 'indexedDB'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  const oldLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
  const oldTimeout = globalThis.setTimeout;
  Object.defineProperty(globalThis, 'window', { configurable: true, get: () => windows.getStore() });
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, get: () => windows.getStore()?.db });
  Object.defineProperty(navigator, 'locks', { configurable: true, get: () => windows.getStore()?.locks });
  globalThis.setTimeout = (callback, delay, ...args) =>
    delay === 0 ? setImmediate(callback, ...args) : oldTimeout(callback, delay, ...args);
  const started = performance.now();
  try {
    if (measureCooldown) {
      assert.equal(typeof globalThis.gc, 'function', 'Use the supplied config to enable GC observation.');
      globalThis.gc();
    }
    sample('baseline');
    for (const [name, campaign] of Object.entries({ lifecycles, recoveryCampaign, contentions, capacity })) {
      const start = performance.now();
      await campaign();
      stats[name + 'Ms'] = performance.now() - start;
      sample(name + ' complete');
    }
    recoveryLatencies.sort((a, b) => a - b);
    const percentile = (p) => recoveryLatencies[Math.max(0, Math.ceil(p * recoveryLatencies.length) - 1)];
    stats.recoveryModelMs = { p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
    stats.totalMs = performance.now() - started;
    if (measureCooldown) {
      globalThis.gc();
      sample('load end after GC');
      await sleep(journal.LOCK_WAIT_MS + 2000);
      globalThis.gc();
      await sleep(40);
      globalThis.gc();
      sample('cooldown after GC');
    }
    stats.sourceDigests = Object.fromEntries(
      sourcePaths.map((path) => [
        path,
        createHash('sha256')
          .update(readFileSync(join(root, path)))
          .digest('hex'),
      ]),
    );
    const report = JSON.stringify(stats, null, 2) + '\n';
    if (process.env.GP_C07_RESULT) writeFileSync(process.env.GP_C07_RESULT, report, { flag: 'wx' });
    else console.log(report);
  } finally {
    globalThis.setTimeout = oldTimeout;
    for (const [name, descriptor] of properties) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
    if (oldLocks) Object.defineProperty(navigator, 'locks', oldLocks);
    else delete navigator.locks;
  }
});
