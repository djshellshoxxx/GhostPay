import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkBrowserProofAcceptance } from './browser-proof-acceptance.mjs';

function fixture(kind = 'commitment') {
  const nPublic = kind === 'commitment' ? 4 : 9;
  return { kind, chainId: 31337, label: 'INSECURE-LOCAL', expectedSignals: Array(nPublic).fill('1'), verificationKey: { nPublic, protocol: 'groth16', curve: 'bn128' } };
}
const result = (f) => ({ proof: { synthetic: true }, publicSignals: [...f.expectedSignals] });

for (const kind of ['commitment', 'withdraw']) {
  test(`${kind}: checks exact positive and changed-signal negative inputs independently`, async () => {
    const f = fixture(kind);
    const r = result(f);
    const calls = [];
    await checkBrowserProofAcceptance(f, r, (key, signals, proof) => {
      calls.push({ key: structuredClone(key), signals: [...signals], proof: structuredClone(proof) });
      const answer = signals[0] === '1';
      key.nPublic = 0; signals.fill('0'); proof.synthetic = false;
      return Promise.resolve(answer);
    });
    assert.deepEqual(calls, [{ key: f.verificationKey, signals: f.expectedSignals, proof: r.proof }, { key: f.verificationKey, signals: ['2', ...f.expectedSignals.slice(1)], proof: r.proof }]);
    assert.deepEqual(r, result(f));
    assert.equal(f.verificationKey.nPublic, kind === 'commitment' ? 4 : 9);
  });
}

test('rejects nonlocal and wrong-key fixtures before verifier call', async () => {
  for (const change of [{ chainId: 1 }, { label: 'TESTNET-CEREMONY' }, { kind: 'toString' }, { verificationKey: { nPublic: 9 } }]) {
    const f = { ...fixture(), ...change };
    await assert.rejects(checkBrowserProofAcceptance(f, result(f), () => assert.fail('must not call verifier')), /Invalid local proof fixture/);
  }
});

test('rejects wrong, noncanonical, sparse or missing public signals before verification', async () => {
  const f = fixture();
  for (const signals of [undefined, [], ['2', '1', '1', '1'], ['01', '1', '1', '1'], ['1\n', '1', '1', '1'], Array(4)]) {
    await assert.rejects(checkBrowserProofAcceptance(f, { ...result(f), publicSignals: signals }, () => assert.fail('must not call verifier')), /public signals differ/);
  }
});

test('rejects a missing proof before verification', async () => {
  const f = fixture();
  await assert.rejects(checkBrowserProofAcceptance(f, { ...result(f), proof: null }, () => assert.fail('must not call verifier')), /Missing browser proof/);
});

for (const answer of [false, undefined, 1, 'true']) {
  test(`positive verifier must return boolean true, not ${String(answer)}`, async () => {
    const f = fixture();
    let calls = 0;
    await assert.rejects(checkBrowserProofAcceptance(f, result(f), () => { calls++; return Promise.resolve(answer); }), /did not independently verify/);
    assert.equal(calls, 1);
  });
}

for (const answer of [true, undefined, 0, 'false']) {
  test(`negative verifier must return boolean false, not ${String(answer)}`, async () => {
    const f = fixture();
    let calls = 0;
    await assert.rejects(checkBrowserProofAcceptance(f, result(f), () => Promise.resolve(++calls === 1 ? true : answer)), /negative control did not reject/);
    assert.equal(calls, 2);
  });
}

test('verifier exception is a failed qualification, not a negative-control pass', async () => {
  const f = fixture();
  let calls = 0;
  await assert.rejects(checkBrowserProofAcceptance(f, result(f), () => ++calls === 1 ? Promise.resolve(true) : Promise.reject(new Error('verifier error'))), /verifier error/);
});

test('changed-signal control stays canonical at upper field boundary', async () => {
  const f = fixture();
  f.expectedSignals[0] = '21888242871839275222246405745257275088548364400416034343698204186575808495616';
  const seen = [];
  await checkBrowserProofAcceptance(f, result(f), (_key, signals) => { seen.push(signals[0]); return Promise.resolve(seen.length === 1); });
  assert.deepEqual(seen, [f.expectedSignals[0], '0']);
});
