// Offline unit tests for the port glue (no anvil, no network, no engine). Always run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { Mnemonic, randomBytes } from 'ethers';
import { createWalletHandle } from '../src/port-engine.mjs';
import { RELAYED_SUBMISSION, faultyChainReader } from '../src/port.mjs';
import { RG, testSealer } from '../src/port-testkit.mjs';
import { compareRuntime } from '../src/provenance.mjs';

const synthetic = () => Mnemonic.fromEntropy(randomBytes(16)).phrase; // SYNTHETIC, in-memory only

test('wallet handle never serialises or prints its secrets', () => {
  const mnemonic = synthetic();
  const h = createWalletHandle({ mnemonic, password: 'synthetic-pass' });
  const shown = JSON.stringify({ h }) + inspect(h, { depth: 5, showHidden: true });
  for (const word of mnemonic.split(' ')) assert.ok(!shown.includes(` ${word} `) && !shown.includes(mnemonic), 'mnemonic leaked');
  assert.ok(!shown.includes('synthetic-pass'), 'password leaked');
});

test('offline derivation: deterministic, and the BIP39 password and the index change the 0zk address', async () => {
  const mnemonic = synthetic();
  const a = await createWalletHandle({ mnemonic }).deriveAddressOffline();
  const b = await createWalletHandle({ mnemonic }).deriveAddressOffline();
  const pw = await createWalletHandle({ mnemonic, password: 'x' }).deriveAddressOffline();
  const idx = await createWalletHandle({ mnemonic, index: 1 }).deriveAddressOffline();
  assert.match(a, /^0zk1[02-9ac-hj-np-z]{123}$/);
  assert.equal(a, b);
  assert.notEqual(a, pw);
  assert.notEqual(a, idx);
  const fa = await RG.railgunWalletFingerprint(a);
  assert.match(fa, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(fa, await RG.railgunWalletFingerprint(pw));
});

test('relayed submission is explicitly unsupported', () => {
  assert.equal(RELAYED_SUBMISSION.supported, false);
});

test('faultyChainReader fails only the selected calls', async () => {
  const base = { getChainId: async () => 31337, getBlockNumber: async () => 1n, getCode: async () => '0x00', getStorageAt: async () => '0x', call: async () => '0x01', getTransactionReceipt: async () => null };
  const r = faultyChainReader(base, (name) => name === 'getCode');
  assert.equal(await r.getChainId(), 31337);
  await assert.rejects(() => r.getCode('0x0000000000000000000000000000000000000001'), /injected RPC failure/);
});

test('test sealer round-trips and is NOT encryption (plaintext stays visible)', async () => {
  const s = testSealer();
  const plain = new TextEncoder().encode('{"v":1}');
  const sealed = await s.seal(plain);
  assert.deepEqual(await s.open(sealed), plain);
  assert.ok(new TextDecoder().decode(sealed).includes('{"v":1}'));
  await assert.rejects(() => s.open(plain));
});

test('provenance comparison: link placeholders and CBOR tail are normalised, code bytes are not', () => {
  const lib = 'aa'.repeat(20);
  const tail = (h) => `a2646970667358221220${h.repeat(32)}64736f6c63430008110033`;
  const code = (fill) => `6080604052${fill}5b00`;
  const build = `0x${code('5f'.repeat(20))}${tail('11')}`; // placeholder bytes at the link offset
  const chain = `0x${code(lib)}${tail('22')}`;
  const deployed = { linkReferences: { 'x.sol': { PoseidonT3: [{ start: 5, length: 20 }] } }, immutableReferences: {} };
  const ok = compareRuntime(build, chain, deployed);
  assert.equal(ok.verdict, 'MATCH MODULO LINKS+METADATA');
  assert.deepEqual(ok.linkedLibraries.PoseidonT3, [`0x${lib}`]);
  const exact = compareRuntime(chain, chain, deployed);
  assert.equal(exact.verdict, 'EXACT MATCH');
  const bad = compareRuntime(build.replace('6080604052', '6080604053'), chain, deployed);
  assert.equal(bad.verdict, 'MISMATCH');
  assert.equal(bad.differingCodeBytes, 1);
  assert.equal(bad.firstDifferenceOffset, 4);
});
