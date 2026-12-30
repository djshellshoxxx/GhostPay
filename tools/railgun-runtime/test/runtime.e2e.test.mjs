// Full flow with the real SDK, real proofs, real contracts on anvil 31337 and real Chromium, through the message
// protocol only. Run in both header modes.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { HEADER_MODES, feeOf, newKey, newPayer, openPage, sendTx, startAll } from './browser.testutil.mjs';

let env;
before(async () => { env = await startAll(); });
after(async () => { await env?.close(); });

const ZERO = { Spendable: '0', ShieldPending: '0', ProofSubmitted: '0', MissingInternalPOI: '0', MissingExternalPOI: '0', ShieldBlocked: '0', Spent: '0' };
const C = { chainId: 31337 };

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
      const shape = { nullifiers: proved.value.nullifiers.length, commitments: 2 };
      const files = await from.ok(from === a ? 'a' : 'b', 'engine.artifacts', shape);
      const pin = env.stack.config.deployment.artifacts[`0${shape.nullifiers}x02`];
      assert.deepEqual([files.zkeySha256, files.wasmSha256], [pin.zkeySha256, pin.wasmSha256]);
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
