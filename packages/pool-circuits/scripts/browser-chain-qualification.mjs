// Test-only local Anvil transport. No browser secret or witness is accepted by this host.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, getAddress, http, parseTransaction, recoverTransactionAddress, zeroAddress } from 'viem';
import { foundry } from 'viem/chains';
import { poolAbi, viemPoolRpc, syncPool, assertRootMatches, contextOf, encodeWithdrawCall, toCalldataProof } from '@ghostpay/pool-sdk';
import { verifyBrowserProofAcceptance } from './browser-proof-acceptance.mjs';

const recipient = '0x0000000000000000000000000000000000000055';
const gas = 3_000_000n;
function requireEnvelope(tx, expected) {
  assert.equal(tx.type, 'legacy');
  assert.equal(tx.chainId, 31337);
  assert.equal(getAddress(tx.to), getAddress(expected.to));
  assert.equal(tx.nonce, expected.nonce);
  assert.equal(tx.gas, gas);
  assert.equal(tx.gasPrice, expected.gasPrice);
  assert.equal(tx.value ?? 0n, 0n);
  assert.equal(tx.data, expected.data);
}
async function checkSigned(raw, signer, expected) {
  requireEnvelope(parseTransaction(raw), expected);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: raw }), signer);
}
async function freePort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise((resolve, reject) => socket.close(e => e ? reject(e) : resolve()));
  return port;
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function qualifyBrowserChain({ root, browser, origin, fixtures, requests, violations }) {
  assert(process.env.ANVIL_BIN, 'Explicit pinned Anvil executable required');
  const port = await freePort();
  const rpc = 'http://127.0.0.1:' + port;
  const child = spawn(process.env.ANVIL_BIN, ['--host', '127.0.0.1', '--port', String(port), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
  let childError;
  child.on('error', error => { childError = error; });
  const exited = new Promise(resolve => { child.once('close', resolve); });
  const pub = createPublicClient({ chain: foundry, transport: http(rpc, { retryCount: 0, timeout: 5_000 }) });
  const out = join(root, 'packages/pool-contracts/out');
  const artifact = name => {
    const a = JSON.parse(readFileSync(join(out, name + '.sol', name + '.json'), 'utf8'));
    return { abi: a.abi, bytecode: a.bytecode.object };
  };
  async function freshPage() {
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    try {
      await ctx.route('**/*', async route => {
        if (new URL(route.request().url()).origin !== origin) { violations.push('external local-chain browser request'); await route.abort(); }
        else await route.continue();
      });
      const p = await ctx.newPage();
      p.on('pageerror', () => violations.push('local-chain page error'));
      p.on('console', msg => { if (msg.type() === 'error' && /content security policy/i.test(msg.text())) violations.push('local-chain CSP violation'); });
      await p.goto(origin);
      await p.waitForFunction(() => typeof window.startChainQualification === 'function');
      return { ctx, p };
    } catch (error) { await ctx.close(); throw error; }
  }
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if (childError || child.exitCode !== null) throw new Error('Local Anvil process failed');
      try { ready = (await pub.getChainId()) === 31337; } catch { /* startup */ }
      if (ready) break;
      await delay(100);
    }
    assert(ready && child.exitCode === null && !childError, 'Local Anvil not ready');
    // Require the existing deterministic test deployer, not a remote wallet or provider.
    const wallet = createWalletClient({ chain: foundry, transport: http(rpc), account: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' });
    assert((await wallet.getAddresses()).some(a => getAddress(a) === wallet.account.address));
    const receipt = async hash => {
      const result = await pub.waitForTransactionReceipt({ hash, timeout: 30_000 });
      assert.equal(result.status, 'success');
      return result;
    };
    const deploy = async (name, args = []) => {
      const result = await receipt(await wallet.deployContract({ ...artifact(name), args }));
      assert(result.contractAddress);
      return getAddress(result.contractAddress);
    };
    const token = await deploy('MockERC20', ['Test', 'TST', 18]);
    const t3 = await deploy('PoseidonT3');
    const t4 = await deploy('PoseidonT4');
    const announcer = await deploy('ERC5564Announcer');
    const registry = await deploy('GhostPayAssociationSetRegistry');
    const wv = await deploy('WithdrawVerifier');
    const rv = await deploy('RagequitVerifier');
    const pool = await deploy('GhostPayShieldedPoolERC20', [{ asset: token, announcer, registry, withdrawVerifier: wv, ragequitVerifier: rv, poseidonT3: t3, poseidonT4: t4, denomination: 0n, maxDeposit: 10n ** 30n, maxRelayerFeeBps: 1000n, aspGraceSeconds: 600n }]);
    const bal = who => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] });
    const snapshot = async () => {
      const client = viemPoolRpc(pub);
      const mirror = await syncPool(client, pool, 0n);
      await assertRootMatches(client, mirror);
      return { events: mirror.events, head: mirror.lastBlock, root: mirror.tree.root() };
    };
    const send = async (raw, signer, expected) => {
      await checkSigned(raw, signer, expected);
      const hash = await pub.sendRawTransaction({ serializedTransaction: raw });
      const result = await receipt(hash);
      assert.equal(getAddress(result.from), signer);
      assert.equal(getAddress(result.to), getAddress(expected.to));
      return result;
    };
    const txFields = async signer => ({ nonce: await pub.getTransactionCount({ address: signer, blockTag: 'pending' }), gasPrice: await pub.getGasPrice() });
    const source = await freshPage();
    let seed, signer;
    const before = requests.length;
    try {
      const p = source.p;
      let workers = 0, closed = 0;
      p.on('worker', w => { workers++; w.on('close', () => closed++); });
      // Wrong chain is refused before a key or transaction is generated.
      await assert.rejects(p.evaluate(payload => window.startChainQualification(payload), { chainId: 1, pool, token }), /local chain only/);
      const localScope = { chainId: 31337, pool, token };
      const overlapping = await p.evaluate(async payload => {
        const results = await Promise.allSettled([window.startChainQualification(payload), window.startChainQualification(payload)]);
        return results.map(result => result.status);
      }, localScope);
      assert.deepEqual(overlapping, ['fulfilled', 'rejected']);
      // End a disposable session while preparation is pending. It must return no signed bytes.
      await assert.rejects(p.evaluate(() => {
        const pending = window.signChainDeposit({ nonce: 0, gasPrice: 1n });
        window.dispatchEvent(new Event('pagehide'));
        return pending;
      }), /abort|journal|snapshot/i);
      signer = getAddress(await p.evaluate(payload => window.startChainQualification(payload), localScope));
      assert.notEqual(signer, wallet.account.address);
      assert.notEqual(signer, recipient);
      await receipt(await wallet.sendTransaction({ to: signer, value: 10n ** 18n }));
      await receipt(await wallet.writeContract({ address: token, abi: artifact('MockERC20').abi, functionName: 'mint', args: [signer, 55n] }));
      assert.equal(await bal(signer), 55n);
      assert.equal(await bal(pool), 0n);
      assert.equal(await bal(recipient), 0n);
      const fields = await txFields(signer);
      const deposit = await p.evaluate(x => window.signChainDeposit(x), fields);
      assert.deepEqual(Object.keys(deposit).sort(), ['approval', 'precommitment', 'signed']);
      const approvalData = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [pool, 55n] });
      const depositData = encodeFunctionData({ abi: poolAbi, functionName: 'deposit', args: [55n, deposit.precommitment] });
      await send(deposit.approval, signer, { ...fields, to: token, data: approvalData });
      await send(deposit.signed, signer, { ...fields, nonce: fields.nonce + 1, to: pool, data: depositData });
      assert.equal(await bal(signer), 0n);
      assert.equal(await bal(pool), 55n);
      const beforeExit = await snapshot();
      assert.equal(beforeExit.events.length, 1);
      assert.equal(beforeExit.events[0].precommitment, deposit.precommitment);
      assert.equal(beforeExit.events[0].depositor, signer);
      const scope = await pub.readContract({ address: pool, abi: poolAbi, functionName: 'SCOPE' });
      const deadline = (await pub.getBlock()).timestamp + 3600n;
      const fields2 = await txFields(signer);
      const fixture = fixtures.find(f => f.kind === 'withdraw');
      assert(fixture);
      const artifacts = { wasmUrl: '/artifacts/withdraw/wasm', zkeyUrl: '/artifacts/withdraw/zkey', sha256: { wasm: fixture.wasm.sha256, zkey: fixture.zkey.sha256 }, label: fixture.label };
      const result = await p.evaluate(x => window.signChainWithdrawal(x), { ...beforeExit, ...fields2, scope, deadline, artifacts });
      assert.deepEqual(Object.keys(result).sort(), ['expected', 'proof', 'seed', 'signed']);
      assert.equal(typeof result.seed, 'string');
      const w = { recipient, relayer: signer, relayerFee: 0n, feeTo: zeroAddress, deadline, aspPublisher: zeroAddress, announce: '0x' };
      assert.equal(result.expected[2], '21');
      assert.equal(result.expected[3], beforeExit.root.toString());
      assert.equal(result.expected[8], contextOf(w, scope).toString());
      await verifyBrowserProofAcceptance({ ...fixture, expectedSignals: result.expected }, result.proof);
      const data = encodeWithdrawCall(w, toCalldataProof(result.proof.proof, result.proof.publicSignals, 9));
      // The same valid signature must fail independent checks with altered intent.
      await assert.rejects(checkSigned(result.signed, signer, { ...fields2, to: token, data }));
      await assert.rejects(checkSigned(result.signed, recipient, { ...fields2, to: pool, data }));
      await assert.rejects(checkSigned(result.signed, signer, { ...fields2, to: pool, data: '0x' }));
      await send(result.signed, signer, { ...fields2, to: pool, data });
      assert.equal(await bal(recipient), 21n);
      assert.equal(await bal(pool), 34n);
      assert.equal(await pub.readContract({ address: pool, abi: poolAbi, functionName: 'nullifierSpent', args: [BigInt(result.expected[1])] }), true);
      const after = await snapshot();
      assert.equal(after.events.length, 2);
      assert.equal(after.events[1].kind, 'withdraw');
      assert.equal(after.events[1].newCommitment.toString(), result.expected[0]);
      assert.equal(after.events[1].spentNullifier.toString(), result.expected[1]);
      assert.equal(after.events[1].recipient, recipient);
      assert.equal(after.events[1].relayerFee, 0n);
      for (let i = 0; i < 100 && closed !== 1; i++) await delay(50);
      assert.equal(workers, 1);
      assert.equal(closed, 1);
      assert.equal(await p.evaluate(() => localStorage.getItem('local-chain-recovery-canary')), 'source');
      assert.deepEqual(requests.slice(before).sort(), ['/artifacts/withdraw/wasm', '/artifacts/withdraw/zkey']);
      assert.deepEqual(violations, []);
      seed = result.seed;
    } finally { await source.ctx.close(); }
    const restored = await freshPage();
    try {
      let workers = 0;
      restored.p.on('worker', () => workers++);
      const recovered = await restored.p.evaluate(x => window.restoreChainQualification(x), { pool, ...(await snapshot()), seed });
      assert.deepEqual(recovered, { originalSpent: true, changeValue: '34', nextIndex: 2 });
      assert.equal(workers, 0);
      assert.deepEqual(requests.slice(before).sort(), ['/artifacts/withdraw/wasm', '/artifacts/withdraw/zkey']);
      assert.deepEqual(violations, []);
    } finally { await restored.ctx.close(); }
    console.log('Local-chain browser self-signing: independently checked signed approval/deposit/withdrawal, actual Worker proof, local receipts, balances, nullifier and fresh encrypted recovery passed; host forwards raw transactions only.');
  } finally {
    if (!childError && child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
}
