// Run from apps/web after building its workspace prerequisites. Only synthetic encrypted data leaves Node.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { build } from 'vite';
import { encodeMetaAddress, generateKeySet, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { signerPublicKeyHex } from '@ghostpay/invoice-schema';
import { createKeystoreApi } from '@ghostpay/ux-vault/portable';

const manifest = JSON.parse(readFileSync('e2e/fixtures/84532.json', 'utf8'));
const passphrase = 'synthetic-browser-restore-fixture-only';
async function encryptedFixture() {
  const keys = generateKeySet();
  const signer = generateKeySet().spendingSecret;
  return createKeystoreApi().encryptKeystore({
    spendingKey: unsafeRevealSecret(keys.spendingSecret),
    viewingKey: unsafeRevealSecret(keys.viewingSecret),
    signingKey: unsafeRevealSecret(signer),
  }, { metaAddress: encodeMetaAddress(keys), signer: signerPublicKeyHex(signer) }, passphrase, { N: 1 << 14 });
}

// Exercise the real coordinator without shipping a test entry point or exposing any development server.
const bundle = await build({
  configFile: false, logLevel: 'error',
  build: { write: false, lib: { entry: 'src/lib/recoveryCoordinator.ts', name: 'recovery', formats: ['iife'] } },
});
const code = [bundle].flat().flatMap((result) => result.output).find((part) => part.type === 'chunk' && part.isEntry).code;
const browser = await chromium.launch({ executablePath: process.env.GHOSTPAY_CHROMIUM ?? '/usr/bin/chromium' });
try {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  let unexpected = 0;
  const origin = 'https://restore.example/';
  await context.routeWebSocket('**/*', (socket) => { unexpected++; return socket.close(); });
  await context.route('**/*', (route) => {
    const req = route.request();
    if (req.url() === origin && req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Recovery fixture</title>' });
    unexpected++;
    return route.abort();
  });
  const tabs = await Promise.all([context.newPage(), context.newPage()]);
  const inputs = await Promise.all(tabs.map(async (tab) => {
    await tab.goto(origin);
    await tab.addScriptTag({ content: code });
    return tab.evaluate(({ manifest, keystoreText }) => {
      const deployments = [recovery.deploymentBindingFromManifest(manifest, 1000)];
      return recovery.exportPortableRecoveryBundle({ deployments, keystoreText }).bundleJson;
    }, { manifest, keystoreText: await encryptedFixture() });
  }));
  const restore = (index, password, json = inputs[index]) => tabs[index].evaluate(async ({ json, password }) => {
    const result = await recovery.restoreFromRecoveryBundle(json, { storage: localStorage, keystorePassphrase: password });
    const { status, requiresChainReconciliation, canSpendWithoutVerification } = result.receipt;
    return { status, verified: result.keystorePassphraseVerified, requiresChainReconciliation, canSpendWithoutVerification };
  }, { json, password });
  const read = (tab) => tab.evaluate(() => [
    localStorage.getItem(recovery.RECOVERY_SNAPSHOT_STORAGE_KEY),
    localStorage.getItem(recovery.RECOVERY_STAGING_STORAGE_KEY),
  ]);
  assert.equal((await restore(0, 'incorrect-credential')).status, 'refused-invalid');
  assert.deepEqual(await read(tabs[1]), [null, null]);
  const results = await Promise.all([restore(0, passphrase), restore(1, passphrase)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['published', 'refused-occupied']);
  const winner = results.findIndex((r) => r.status === 'published');
  assert.equal(results[winner].verified, true);
  assert.equal(results[1 - winner].verified, false);
  for (const tab of tabs) assert.deepEqual(await read(tab), [inputs[winner], null]);

  // A renderer can acquire Web Locks before its localStorage cache receives the prior tab's write.
  // Force that interleaving even on machines where the native race happened to serialize cleanly.
  const loser = tabs[1 - winner];
  const stale = await loser.evaluate(async (json) => {
    const original = Storage.prototype.getItem;
    let attemptedOverwrite = false;
    const put = Storage.prototype.setItem;
    Storage.prototype.getItem = function (key) {
      if (key === recovery.RECOVERY_SNAPSHOT_STORAGE_KEY && !attemptedOverwrite) return null;
      return original.call(this, key);
    };
    Storage.prototype.setItem = function (key, value) {
      if (key === recovery.RECOVERY_SNAPSHOT_STORAGE_KEY) attemptedOverwrite = true;
      return put.call(this, key, value);
    };
    try {
      const result = await recovery.restoreFromRecoveryBundle(json, { storage: localStorage });
      return { published: result.receipt.status === 'published', attemptedOverwrite };
    } finally {
      Storage.prototype.getItem = original;
      Storage.prototype.setItem = put;
    }
  }, inputs[1 - winner]);
  assert.deepEqual(stale, { published: false, attemptedOverwrite: false });
  assert.deepEqual(await read(loser), [inputs[winner], null]);

  // A surviving IndexedDB commitment must prevent substitution after localStorage loss.
  const lost = await tabs[winner].evaluate(async () => {
    localStorage.removeItem(recovery.RECOVERY_SNAPSHOT_STORAGE_KEY);
    return (await recovery.inspectRecoveryStorageState(localStorage)).state;
  });
  assert.equal(lost, 'storage-unavailable');
  assert.equal((await restore(winner, passphrase, inputs[1 - winner])).status, 'refused-occupied');
  assert.equal((await restore(winner, 'incorrect-credential')).status, 'refused-invalid');
  for (const tab of tabs) assert.deepEqual(await read(tab), [null, null]);
  assert.deepEqual(await restore(winner, passphrase), {
    status: 'published', verified: true, requiresChainReconciliation: true, canSpendWithoutVerification: false,
  });
  for (const tab of tabs) assert.deepEqual(await read(tab), [inputs[winner], null]);

  // A new tab must not erase a prior interrupted operation or authorize replacing the published copy.
  await tabs[0].evaluate(() => recovery.createStorageAtomicRestoreAdapter(localStorage).writeStaging('interrupted', 'synthetic'));
  await tabs[0].close();
  const dirty = await read(tabs[1]);
  assert.ok(dirty[1] && !dirty[1].includes('synthetic'));
  assert.equal((await restore(1, passphrase)).status, 'ambiguous-outcome');
  assert.deepEqual(await read(tabs[1]), dirty);
  const locked = await tabs[1].evaluate(async (json) => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    try {
      const { receipt } = await recovery.restoreFromRecoveryBundle(json, { storage: localStorage });
      const { cleared } = await recovery.discardInterruptedStaging(localStorage);
      return { reason: receipt.reason, cleared };
    } finally {
      delete navigator.locks;
    }
  }, inputs[1]);
  assert.deepEqual(locked, { reason: 'storage-lock-unavailable', cleared: false });
  assert.deepEqual(await read(tabs[1]), dirty);
  assert.equal(await tabs[1].evaluate(async () => (await recovery.discardInterruptedStaging(localStorage)).cleared), true);
  assert.deepEqual(await read(tabs[1]), [inputs[winner], null]);
  assert.equal(unexpected, 0);
  console.log('PASS', browser.version(), 'wrong passphrase, concurrent publication, stale cache, committed snapshot replay, missing locks, interrupted staging, explicit discard, zero unexpected requests');
} finally {
  await browser.close();
}
