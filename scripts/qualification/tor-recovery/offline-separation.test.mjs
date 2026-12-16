// node --test scripts/qualification/tor-recovery/offline-separation.test.mjs
//
// B3.4 separation of offline work from network work. Every step a person takes between "I have a backup" and "the
// funds moved" is listed with whether it needs the network. The offline steps are executed with all network denied and
// traced; the network steps are named, belong to no recovery tool in this repository, and are NOT exercised here (no
// transaction was broadcast, no RPC was queried). Node and Chromium on Linux; not Tor Browser.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureSet } from './lib/context.mjs';
import { CLASS, record } from './lib/evidence.mjs';
import { runReader } from './lib/reader-driver.mjs';
import { runRecover, SCRIPT } from './lib/recover-cli.mjs';
import { makeSandbox, repoRoot, runSandboxed } from './lib/sandbox.mjs';

const fx = await fixtureSet();
const boxes = [];
const newBox = () => {
  const box = makeSandbox();
  boxes.push(box);
  return box;
};
after(() => boxes.forEach((b) => b.cleanup()));
const signer = fileURLToPath(new URL('./lib/sign-offline.mjs', import.meta.url));
const vector = fx.vectorKeystore;
const first = fx.spec18.expected[0];

/** The whole path, in order. `network: true` steps are not performed by any tool tested here. */
export const STEPS = [
  { id: 'S1', step: 'Inspect a keystore or export header (who does this file claim to belong to)', tool: 'recovery script --inspect', network: false },
  { id: 'S2', step: 'Decrypt and verify a seller keystore or export (authentication, key-to-address checks)', tool: 'recovery script', network: false },
  { id: 'S3', step: 'Derive the one-time key of a payment from a supplied announcement (master pair or keystore)', tool: 'recovery script --scan-announcement', network: false },
  { id: 'S4', step: 'Open a payment-attempt journal and read its records', tool: 'offline journal reader', network: false },
  { id: 'S5', step: 'Prepare a spend: build and sign a transfer from a recovered one-time key', tool: 'viem signTransaction, harness only; no recovery tool signs', network: false },
  { id: 'S6', step: 'Find announcements of payments that are in no export (scan the chain)', tool: 'GhostPay Scan or a block explorer', network: true },
  { id: 'S7', step: 'Read nonce, fees and balance of the one-time address', tool: 'RPC provider or wallet', network: true },
  { id: 'S8', step: 'Broadcast the signed transaction', tool: 'RPC provider or wallet', network: true },
  { id: 'S9', step: 'Confirm inclusion and finality', tool: 'RPC provider or explorer', network: true },
];

const denied = (run) => {
  assert.equal(run.method.netns, true, 'the step must run inside the network-less namespace');
  assert.deepEqual(run.trace.external, [], 'no connection towards a non-local endpoint was attempted');
  assert.equal(run.trace.inetSockets, 0);
};

test('OFF-01 steps S1 to S5 complete with every network endpoint denied and traced; only S6 to S9 need a network', async () => {
  const done = {};
  const announce = fx.spec18.expected.flatMap((e) => ['--scan-announcement', JSON.stringify(e.announcement)]);

  const s1 = await runRecover(newBox(), { file: vector.path, args: ['--inspect'], strace: 'network' });
  assert.equal(s1.status, 0, s1.stderr.toString());
  denied(s1);
  assert.equal(JSON.parse(s1.stdout.toString()).header.metaAddress, vector.meta.metaAddress);
  done.S1 = { status: s1.status, ms: s1.elapsedMs };

  const s2 = await runRecover(newBox(), { file: vector.path, passphrase: vector.passphrase, args: ['--expected-meta-address', vector.meta.metaAddress], strace: 'network' });
  assert.equal(s2.status, 0, s2.stderr.toString());
  denied(s2);
  assert.match(JSON.parse(s2.stdout.toString()).verified, /all three seller keys decrypted/);
  done.S2 = { status: s2.status, ms: s2.elapsedMs };

  const s3 = await runRecover(newBox(), { file: vector.path, passphrase: vector.passphrase, args: [...announce, '--reveal-private-keys'], strace: 'network' });
  assert.equal(s3.status, 0, s3.stderr.toString());
  denied(s3);
  const derived = JSON.parse(s3.stdout.toString()).announcements;
  assert.equal(derived.length, 4);
  assert.ok(derived.every((a) => a.owned === true));
  done.S3 = { status: s3.status, ms: s3.elapsedMs, derived: derived.length };

  const s4 = await runReader(newBox(), { html: fx.reader.path, strace: 'network', actions: [{ type: 'open', label: 'newer', file: fx.journal.paths.newer, passphrase: fx.journal.passphrase }] });
  assert.equal(s4.run.status, 0, s4.run.stderr.toString());
  denied(s4.run);
  assert.match(s4.result.results[0].status, /^Journal opened\./);
  done.S4 = { status: s4.run.status, ms: s4.run.elapsedMs };

  // S5: the key printed by S3 signs a transfer with no network at all; the signer recovered from the bytes is the one-time address.
  const key = derived[0].privateKey;
  const request = { privateKey: key, chainId: fx.spec18.chainId, to: '0x000000000000000000000000000000000000dEaD', value: '1000', nonce: 0, maxFeePerGas: '2000000000', maxPriorityFeePerGas: '1000000000' };
  const s5 = await runSandboxed({ sandbox: newBox(), command: process.execPath, args: [signer], input: JSON.stringify(request), strace: 'network' });
  assert.equal(s5.status, 0, s5.stderr.toString());
  denied(s5);
  const signed = JSON.parse(s5.stdout.toString());
  assert.equal(signed.signer.toLowerCase(), first.stealthAddress.toLowerCase(), 'the transaction is signed by the recovered one-time address');
  assert.equal(signed.from.toLowerCase(), first.stealthAddress.toLowerCase());
  assert.match(signed.serialized, /^0x02[0-9a-f]+$/, 'a type 2 transaction ready to broadcast later');
  assert.ok(!s5.stdout.toString().includes(key.slice(2)), 'the signing step does not echo the key');
  done.S5 = { status: s5.status, ms: s5.elapsedMs, hash: signed.hash, bytes: (signed.serialized.length - 2) / 2 };

  assert.deepEqual(STEPS.filter((s) => !s.network).map((s) => s.id), Object.keys(done));
  record('OFF-01', {
    scenario: 'offline inspect, verify, derive and prepare', classification: CLASS.node, method: 'unshare -rn + strace -f -e trace=network',
    steps: STEPS.map((s) => ({ ...s, executed: s.id in done, result: done[s.id] })),
    outcome: 'S1 to S5 succeeded with zero non-local socket attempts; S6 to S9 were not executed',
    unverified: 'broadcast (S8) and chain queries (S6, S7, S9) were not performed by W3: no signed transaction was sent anywhere, and the signed transfer is unfunded synthetic',
    limitation: 'S5 uses viem inside the harness. No recovery tool shipped in this repository signs or broadcasts; the user imports the key into a wallet (docs/user/recover-stealth-payment-keys.md, Option C), which normally talks to an RPC provider on its own',
  });
});

test('OFF-02 no recovery tool in the repository can build, sign or send a transaction or open a connection', () => {
  const sources = [
    ['scripts/recovery/stealth-export-recover.mjs', readFileSync(SCRIPT, 'utf8')],
    ['tools/payment-journal-reader/reader.ts', readFileSync(join(repoRoot, 'tools/payment-journal-reader/reader.ts'), 'utf8')],
    ['tools/payment-journal-reader/template.html', readFileSync(join(repoRoot, 'tools/payment-journal-reader/template.html'), 'utf8')],
    ['built reader.html', fx.reader.html],
  ];
  const facilities = /eth_(?:sendRawTransaction|sendTransaction|call|getBalance|getTransactionCount|getLogs|blockNumber|chainId)|sendRawTransaction|sendTransaction|signTransaction|createWalletClient|createPublicClient|JsonRpcProvider|window\.ethereum|\bprovider\.request\b/;
  for (const sample of ['await client.sendTransaction(tx)', "method: 'eth_getLogs'", 'createPublicClient({ transport })', 'window.ethereum.request']) assert.match(sample, facilities, `control: ${sample}`);
  for (const [name, text] of sources) assert.doesNotMatch(text, facilities, `${name} names a transaction or RPC facility`);
  record('OFF-02', {
    scenario: 'no signing, RPC or broadcast capability in the recovery tools', classification: CLASS.static,
    scanned: sources.map(([name, text]) => ({ name, bytes: Buffer.byteLength(text) })),
    outcome: 'none of the transaction, RPC or injected-wallet identifiers is present; the tools stop at "here is the key"',
    consequence: 'a person who needs to move funds must use a second tool for S5 and S8; no GhostPay-provided offline sweep exists in this base (gap, owner decision)',
  });
});

test('OFF-03 the guide already tells the user to disconnect before supplying the passphrase and says the script makes no network request', () => {
  const guide = readFileSync(join(repoRoot, 'docs/user/recover-stealth-payment-keys.md'), 'utf8');
  assert.match(guide, /Disconnect\s+from the network before supplying the backup or passphrase/);
  assert.match(guide, /It makes no network\s+requests\./);
  assert.match(guide, /does not search the chain for announcements/i);
  record('OFF-03', { scenario: 'existing user guide separates offline recovery from network scanning', classification: CLASS.static, outcome: 'guide text present at this base; it says nothing about Tor Browser' });
});
