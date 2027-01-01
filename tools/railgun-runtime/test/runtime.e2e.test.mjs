// Full flow with the real SDK, real proofs, real contracts on anvil 31337 and real Chromium, through the message
// protocol only. Run in both header modes.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HEADER_MODES, RG, SP, feeOf, fromWire, newKey, newPayer, openPage, sendTx, startAll } from './browser.testutil.mjs';

let env;
before(async () => { env = await startAll(); });
after(async () => { await env?.close(); });

const ZERO = { Spendable: '0', ShieldPending: '0', ProofSubmitted: '0', MissingInternalPOI: '0', MissingExternalPOI: '0', ShieldBlocked: '0', Spent: '0' };
const C = { chainId: 31337 };
const mpk = (address) => RG.decodeRailgunAddress(address).masterPublicKey;

/** The checks of the adapter on a proved spend: calldata, recipient, amounts, output notes, shape and nullifiers. */
function checkSpend(kind, proved, { token, amount, recipient, sender }) {
  const { deployment } = env.stack.config;
  return RG.checkTransact(fromWire(proved.transaction), { nullifiers: proved.nullifiers, outputs: proved.outputs.map((o) => ({ ...fromWire(o) })) }, {
    kind, chainId: 31337, proxy: deployment.proxy, token, amount, minGasPrice: 0n, shapes: Object.keys(deployment.artifacts), senderMasterPublicKey: mpk(sender),
    ...(kind === 'transfer' ? { recipientMasterPublicKey: mpk(recipient) } : { unshieldTo: recipient }),
  });
}

for (const mode of HEADER_MODES) {
  test(`RT-W03 e2e (${mode} headers): create, deposit, sync, transfer to a second wallet, withdraw, restart`, async (t) => {
    const token = env.stack.config.assets[0].address;
    const payer = await newPayer(env, 10_000n);
    const [keyA, keyB] = [newKey(), newKey()];
    const a = await openPage(env, mode);
    const b = await openPage(env, mode);
    t.after(async () => { await a.close(); await b.close(); });

    const booted = await a.boot('a', keyA);
    assert.deepEqual({ ...booted, sdk: null }, { runtime: '0.1.0', sdk: null, store: 'empty', wallet: false, shapes: ['01x02', '02x02', '03x02'] });
    await b.boot('b', keyB);
    const creationBlock = await env.stack.provider.getBlockNumber();
    const walletA = await a.ok('a', 'wallet.create', { creationBlock });
    const walletB = await b.ok('b', 'wallet.create', { creationBlock });
    assert.equal(walletA.mnemonic.split(' ').length, 12);
    assert.notEqual(walletA.address, walletB.address);
    assert.deepEqual(await a.ok('a', 'wallet.derive', { mnemonic: { $text: walletA.mnemonic } }), { address: walletA.address });
    assert.deepEqual(await a.ok('a', 'engine.status'), { ready: true, chainId: 31337, proxy: env.stack.config.deployment.proxy, poiRequired: false });
    assert.deepEqual(await a.ok('a', 'engine.poiNodeStatus', C), { status: 'not-configured' });

    // Deposit 6000 and 1000.
    const deposits = [6000n, 1000n];
    for (const amount of deposits) {
      const quote = await a.ok('a', 'engine.estimateGas', { ...C, operation: 'shield', token, amount: String(amount), recipient: walletA.address, sendWithPublicWallet: true });
      assert.equal(quote.gasLimit, '1200000');
      const s = await a.ok('a', 'engine.populateShield', { ...C, token, amount: String(amount), recipient: walletA.address, from: payer.address.toLowerCase() });
      assert.equal(s.shield.gasLimit, quote.gasLimit);
      assert.equal(s.approval.to, token);
      RG.checkShieldTx(fromWire(s.shield), fromWire(s.approval), s.random, { chainId: 31337, proxy: env.stack.config.deployment.proxy, token, amount, recipientMasterPublicKey: mpk(walletA.address) });
      await sendTx(payer, s.approval);
      await sendTx(payer, s.shield);
    }
    const net = deposits.map((x) => x - feeOf(x));
    const synced = await a.call('a', 'engine.sync', C);
    assert.equal(synced.ok, true);
    assert.equal(synced.value.scannedToBlock, await env.stack.provider.getBlockNumber());
    assert.deepEqual([synced.events[0], synced.events.at(-1)], [0, 10_000]);
    assert.deepEqual(synced.events, [...synced.events].sort((x, y) => x - y));
    const afterDeposit = net[0] + net[1];
    assert.deepEqual(await a.ok('a', 'engine.balances', { ...C, token }), { ...ZERO, Spendable: String(afterDeposit) });

    // Private transfer of 2500 to the second wallet.
    const spend = async (from, op, prove, amount, recipient) => {
      const quote = await from.ok(from === a ? 'a' : 'b', 'engine.estimateGas', { ...C, operation: op, token, amount: String(amount), recipient, sendWithPublicWallet: true });
      const proved = await from.call(from === a ? 'a' : 'b', prove, { ...C, token, amount: String(amount), recipient, sendWithPublicWallet: true, gas: { maxFeePerGas: quote.maxFeePerGas, maxPriorityFeePerGas: quote.maxPriorityFeePerGas } });
      assert.equal(proved.ok, true, proved.code);
      assert.equal(proved.value.transaction.gasLimit, quote.gasLimit);
      t.diagnostic(`${mode} ${op}: proof answered in ${proved.ms} ms`);
      assert.deepEqual([proved.events.at(-1), proved.events.every((n, i) => i === 0 || n > proved.events[i - 1])], [10_000, true]);
      const checked = checkSpend(op, proved.value, { token, amount, recipient, sender: from === a ? walletA.address : walletB.address });
      const shape = { nullifiers: proved.value.nullifiers.length, commitments: 2 };
      const files = await from.ok(from === a ? 'a' : 'b', 'engine.artifacts', shape);
      const pin = env.stack.config.deployment.artifacts[`0${shape.nullifiers}x02`];
      assert.deepEqual([files.zkeySha256, files.wasmSha256], [pin.zkeySha256, pin.wasmSha256]);
      const verify = (publicSignals) => from.ok(from === a ? 'a' : 'b', 'prover.verify', { vkey: files.vkey, publicSignals, proof: JSON.stringify(checked.proof) });
      assert.deepEqual(await verify([...checked.publicSignals]), { valid: true });
      assert.deepEqual(await verify([...checked.publicSignals.slice(0, -1), '1']), { valid: false });
      // WP2-V07: snarkjs would start workers for another curve, and that would end the runtime.
      assert.deepEqual(await from.ok(from === a ? 'a' : 'b', 'prover.verify', { vkey: JSON.stringify({ ...JSON.parse(files.vkey), curve: 'bls12381' }), publicSignals: [...checked.publicSignals], proof: JSON.stringify(checked.proof) }), { valid: false });
      const receipt = await sendTx(payer, proved.value.transaction);
      for (const n of proved.value.nullifiers) assert.equal(await env.stack.railgun.nullifiers(0, n), true);
      return { proved: proved.value, receipt, files };
    };
    const transfer = await spend(a, 'transfer', 'engine.proveTransfer', 2500n, walletB.address);
    assert.deepEqual(transfer.proved.outputs.map((o) => [o.role, o.value]).sort(), [['change', String((transfer.proved.nullifiers.length === 1 ? net[0] : afterDeposit) - 2500n)], ['recipient', '2500']]);
    await a.ok('a', 'engine.sync', C);
    await b.ok('b', 'engine.sync', C);
    const afterTransfer = afterDeposit - 2500n;
    assert.equal((await a.ok('a', 'engine.balances', { ...C, token })).Spendable, String(afterTransfer));
    assert.equal((await b.ok('b', 'engine.balances', { ...C, token })).Spendable, '2500');

    // Withdrawal of 1500 from the second wallet to a public address.
    const target = (await newPayer(env)).address.toLowerCase();
    const withdrawal = await spend(b, 'unshield', 'engine.proveUnshield', 1500n, target);
    assert.deepEqual(withdrawal.proved.outputs.map((o) => [o.role, o.value]), [['change', '1000']]);
    assert.equal(await env.stack.token.balanceOf(target), 1500n - feeOf(1500n));
    await b.ok('b', 'engine.sync', C);
    assert.equal((await b.ok('b', 'engine.balances', { ...C, token })).Spendable, '1000');
    const activity = await b.ok('b', 'engine.activity', C);
    assert.deepEqual(activity, { firstBlock: transfer.receipt.blockNumber, lastBlock: withdrawal.receipt.blockNumber, scannedFromBlock: creationBlock });

    // End the worker and open the same store again: same wallet and balance before any scan.
    const ended = await a.rg('terminate', 'a');
    t.diagnostic(`${mode} terminate: ${ended.terminated} ms, lock free after ${ended.free} ms`);
    const again = await a.boot('a2', keyA);
    assert.deepEqual([again.store, again.wallet], ['opened', true]);
    assert.equal((await a.call('a2', 'engine.balances', { ...C, token })).code, 'wallet-missing');
    assert.equal((await a.call('a2', 'wallet.load', { expectedAddress: walletB.address })).code, 'wallet-mismatch');
    assert.deepEqual(await a.ok('a2', 'wallet.load', { expectedAddress: walletA.address }), { address: walletA.address });
    assert.equal((await a.ok('a2', 'engine.balances', { ...C, token })).Spendable, String(afterTransfer));
    const local = await a.ok('a2', 'restore.localState', C);
    assert.deepEqual([local.walletLoaded, local.address, local.scannedFromBlock, local.scannedToBlock], [true, walletA.address, creationBlock, transfer.receipt.blockNumber]);
    assert.ok(Math.abs(local.scannedAt - Date.now() / 1000) < 900);

    // Every request of the whole flow went to the own origin, and nothing was written to the console.
    for (const p of [a, b]) {
      const foreign = p.requests.filter((u) => !u.startsWith(`${p.url}/`) && !u.startsWith(`blob:${p.url}/`));
      assert.deepEqual(foreign.filter((u) => u !== 'https://ghostpay-csp-check.invalid/'), []);
      // The browser itself reports the refused probe, and one unknown name in the header file of the web app.
      assert.deepEqual(p.consoleText.filter((x) => !/ghostpay-csp-check\.invalid|Permissions-Policy header/.test(x)), []);
      assert.equal(p.workers(), p === a ? 2 : 1, 'one worker for each start');
    }
    assert.equal(env.trap.hits(), 0);
  });
}

test('e2e: each shipped circuit makes a proof that the contract accepts', async (t) => {
  const p = await openPage(env);
  t.after(() => p.close());
  const token = env.stack.config.assets[0].address;
  const payer = await newPayer(env, 5000n);
  await p.boot('r', newKey());
  const other = await p.ok('r', 'wallet.derive', { mnemonic: { $text: 'test test test test test test test test test test test junk' } });
  const { address } = await p.ok('r', 'wallet.create', { creationBlock: await env.stack.provider.getBlockNumber() });
  for (let i = 0; i < 5; i++) {
    const s = await p.ok('r', 'engine.populateShield', { ...C, token, amount: '1000', recipient: address, from: payer.address.toLowerCase() });
    await sendTx(payer, s.approval);
    await sendTx(payer, s.shield);
  }
  const each = 1000n - feeOf(1000n);
  let left = 5n * each;
  const self = { sendWithPublicWallet: true };
  // The SDK takes the smallest notes first: three deposits, then the change of 1 and one deposit. 01x02: the test above.
  for (const [amount, notes] of [[3n * each - 1n, 3], [500n, 2]]) {
    const quote = await p.ok('r', 'engine.estimateGas', { ...C, operation: 'transfer', token, amount: String(amount), recipient: other.address, ...self });
    const { gasLimit, ...gas } = quote;
    const proved = await p.ok('r', 'engine.proveTransfer', { ...C, token, amount: String(amount), recipient: other.address, ...self, gas });
    assert.equal(proved.transaction.gasLimit, gasLimit);
    assert.equal(proved.nullifiers.length, notes);
    checkSpend('transfer', proved, { token, amount, recipient: other.address, sender: address });
    await sendTx(payer, proved.transaction);
    await p.ok('r', 'engine.sync', C);
    left -= amount;
    assert.equal((await p.ok('r', 'engine.balances', { ...C, token })).Spendable, String(left));
  }
});

/**
 * Fills the note tree up to `leaves` with notes that nobody here can open. The contract hashes once more for each level of
 * the tree that two new notes complete, so the gas of a payment depends on the notes of other people.
 */
async function fillTree(payer, template, leaves) {
  const { railgun, token } = env.stack;
  const [request] = railgun.interface.decodeFunctionData('shield', template.shield.data)[0];
  const { npk: _npk, ...preimage } = request.preimage.toObject(true);
  await (await token.connect(payer).approve(railgun.target, 1n << 200n)).wait();
  for (let left = leaves - Number(await railgun.nextLeafIndex()); left > 0;) {
    const count = Math.min(left, 25);
    const strangers = Array.from({ length: count }, () => ({ preimage: { ...preimage, npk: `0x00${newKey().slice(2)}` }, ciphertext: request.ciphertext.toObject(true) }));
    assert.equal((await (await railgun.connect(payer).shield(strangers)).wait()).status, 1);
    left -= count;
  }
  assert.equal(Number(await railgun.nextLeafIndex()), leaves);
}

test('W5-LEADS-1: a quote is a new one when the notes of other people make the payment clearly more expensive', async (t) => {
  const p = await openPage(env);
  t.after(() => p.close());
  const token = env.stack.config.assets[0].address;
  const payer = await newPayer(env, 1_000_000n);
  await p.boot('r', newKey());
  const other = await p.ok('r', 'wallet.derive', { mnemonic: { $text: 'test test test test test test test test test test test junk' } });
  const { address } = await p.ok('r', 'wallet.create', { creationBlock: await env.stack.provider.getBlockNumber() });
  const deposit = await p.ok('r', 'engine.populateShield', { ...C, token, amount: '1000', recipient: address, from: payer.address.toLowerCase() });
  await sendTx(payer, deposit.approval);
  await sendTx(payer, deposit.shield);
  const payment = { ...C, token, amount: '500', recipient: other.address, sendWithPublicWallet: true };
  const quoteAt = async (leaves) => {
    await fillTree(payer, deposit, leaves);
    await p.ok('r', 'engine.sync', C);
    return p.ok('r', 'engine.estimateGas', { ...payment, operation: 'transfer' });
  };
  // 248 is 11111000 in binary: two new notes complete one level. After 255 (11111111) they complete eight.
  const reviewed = await quoteAt(248);
  const oneNoteLater = await quoteAt(249);
  assert.equal(oneNoteLater.gasLimit, reviewed.gasLimit, 'a small change keeps the limit that was reviewed');
  const { gasLimit, ...gas } = await quoteAt(255);
  const proved = await p.ok('r', 'engine.proveTransfer', { ...payment, gas });
  const { to, data } = proved.transaction;
  const needed = await env.stack.provider.estimateGas({ from: payer.address, to, data });
  t.diagnostic(`limit at 248 notes ${reviewed.gasLimit}, at 255 notes ${gasLimit}, needed ${needed}`);
  assert.ok(BigInt(reviewed.gasLimit) < needed, 'the first limit is too low by now');
  assert.ok(BigInt(gasLimit) >= needed, 'the new quote covers what the chain needs');
  assert.equal(proved.transaction.gasLimit, gasLimit);
  await sendTx(payer, proved.transaction);
});

test('local-stack: the config has the agreed form, a valid deployment and an approval that is bound to it', async () => {
  const { config } = env.stack;
  assert.deepEqual(Object.keys(config).sort(), ['approval', 'assets', 'chainId', 'deployment', 'deploymentBlock', 'format', 'rpcPath']);
  assert.deepEqual([config.format, config.chainId, config.rpcPath], ['ghostpay.railgun-local/v1', 31337, '/rpc']);
  assert.ok(Number.isSafeInteger(config.deploymentBlock) && config.deploymentBlock > 0);
  assert.equal(await env.stack.provider.getCode(config.deployment.proxy, config.deploymentBlock - 1), '0x');
  assert.equal(config.assets.length, 1);
  assert.deepEqual(Object.keys(config.assets[0]).sort(), ['address', 'decimals', 'symbol']);
  const read = JSON.parse(JSON.stringify(config));
  const deployment = RG.validateDeployment(read.deployment);
  assert.deepEqual([deployment.chainId, deployment.status, Object.keys(deployment.artifacts)], [31337, 'synthetic', ['01x02', '02x02', '03x02']]);
  const official = RG.officialArtifactPins();
  for (const shape of Object.keys(deployment.artifacts)) assert.deepEqual({ ...deployment.artifacts[shape] }, { ...official[shape] });
  const decision = await SP.evaluateBoundActivation(RG.railgunProviderDescriptor?.() ?? { id: RG.RAILGUN_PROVIDER_ID, version: RG.RAILGUN_PROVIDER_VERSION, chainIds: [31337], enabledByDefault: false, maturity: 'experimental' },
    31337, read.approval, Math.floor(Date.now() / 1000), { deploymentDigest: await RG.railgunDeploymentDigest(deployment), deploymentStatus: 'synthetic' });
  assert.equal(decision.enabled, true, decision.reason);
});

test('local-stack: the command writes the config file and stops its anvil at the end', async (t) => {
  const file = join(env.dir, 'cli.json');
  const holder = `0x${'42'.repeat(20)}`;
  const child = spawn(process.execPath, ['serve/local-stack.mjs', '--config', file, '--mint', `${holder}=12345`], { cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const closed = new Promise((r) => { child.on('exit', r); });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', () => { if (out.includes('stop with Ctrl-C')) resolve(); });
    child.on('exit', () => reject(new Error(`ended early: ${out}`)));
  });
  assert.ok(existsSync(file));
  const config = JSON.parse(readFileSync(file, 'utf8'));
  RG.validateDeployment(config.deployment);
  const url = /anvil (http:\/\/127\.0\.0\.1:\d+)/.exec(out)[1];
  const rpc = async (method, params) => (await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
  const balance = await rpc('eth_call', [{ to: config.assets[0].address, data: `0x70a08231${holder.slice(2).padStart(64, '0')}` }, 'latest']);
  assert.equal(BigInt(balance), 12345n);
  child.kill('SIGINT');
  await closed;
  await assert.rejects(rpc('eth_chainId', []), 'anvil is gone');
});
