#!/usr/bin/env node
// Rehearses the first deployment on a LOCAL anvil fork of an enabled testnet: Deploy.s.sol -> make-manifest.mjs ->
// verifyDeployment -> pay (native, and every configured token through its real permit) -> scan -> claim verification
// -> sweep (direct, and through the sweep relayer contract). The fork carries the real canonical announcer, the real
// Circle tokens and the real chain id, which the devnet and `deploy.sh rehearse` do not.
//
// Every key is generated for this run and dropped with it. Transactions go to the loopback anvil only; the public
// endpoint is used by anvil for reads. Nothing is written to deployments/ or to the forge broadcast directory.
//
// Usage: node scripts/testnet/rehearse-fork.mjs --chain ID [--fork-url https://...] [--port 18560] [--gas-multiplier PERCENT]
//   (after `npm run build:libs`, and `forge build` in packages/contracts; anvil and forge on PATH)
// Exit codes: 0 every step passed, 1 a step failed or the arguments are wrong, 129, 130 or 143 stopped by SIGHUP, SIGINT or SIGTERM.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BaseError, ContractFunctionRevertedError, TransactionReceiptNotFoundError, createPublicClient, createWalletClient, defineChain, encodeAbiParameters, getAddress, http, keccak256, pad, parseAbi, parseEther, serializeTransaction, toHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { checkAnnouncement, deriveStealthPayment, deriveStealthSecret, encodeMetaAddress, generateKeySet, parseMetadata, unsafeRevealSecret } from '@ghostpay/core-crypto';
import {
  CHAINS, TOKENS, addressOfSecret, assertPreviewMatchesCalldata, buildPaymentTx, buildPermitTypedData, buildSweepTypedData, createClient,
  fetchAnnouncements, ghostPaySweepRelayerAbi, loadDeployment, routerSplit, signPermit, signSweep, verifyClaimedPayment, verifyDeployment,
} from '@ghostpay/chain-adapters';
import { loadSources } from './evidence.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CONTRACTS = join(ROOT, 'packages/contracts');
const USAGE = 'usage: rehearse-fork.mjs --chain ID [--fork-url https://...] [--port N] [--gas-multiplier PERCENT]';
const run = promisify(execFile);
const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function name() view returns (string)', 'function version() view returns (string)',
  'function nonces(address) view returns (uint256)', 'function DOMAIN_SEPARATOR() view returns (bytes32)', 'function transfer(address,uint256) returns (bool)',
]);
const OP_STACK_GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F';
const GAS_PRICE_ORACLE = parseAbi(['function getL1Fee(bytes) view returns (uint256)', 'function getOperatorFee(uint256) view returns (uint256)']);
/** FiatTokenV2_2 keeps balances, with the blacklist flag in the top bit, in the mapping at slot 9. */
const FIAT_TOKEN_BALANCE_SLOT = 9n;
/** All that anvil, forge and make-manifest see of the caller's environment: forge takes keystores and passwords from other variables. */
const PASSED_ON = [
  'PATH', 'HOME', 'TMPDIR', 'XDG_DATA_HOME', 'FOUNDRY_SOLC', // the last two: where forge finds solc if not in HOME/.svm
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
];

function parse(argv) {
  const options = { port: '18560', 'gas-multiplier': '130' };
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || !['chain', 'fork-url', 'port', 'gas-multiplier'].includes(name) || argv[i + 1] === undefined) throw new Error(USAGE);
    options[name] = argv[i + 1];
  }
  if (options.chain === undefined || !/^[1-9][0-9]{3,4}$/.test(options.port) || !/^[1-9][0-9]{2,3}$/.test(options['gas-multiplier'])) throw new Error(USAGE);
  const chain = CHAINS.find((c) => String(c.chainId) === options.chain && c.testnet && c.enabled);
  if (chain === undefined) throw new Error(`${options.chain} is not an enabled testnet`);
  if (options['fork-url'] !== undefined && !(options['fork-url'].startsWith('https://') && URL.canParse(options['fork-url']))) throw new Error('--fork-url must be https');
  return { chain, port: Number(options.port), forkUrl: options['fork-url'], gasMultiplier: options['gas-multiplier'] };
}

/** Refuses a taken port: whatever answers there is not the node of this run. */
const requireFreePort = (port) => new Promise((done, refuse) => {
  const probe = createServer();
  probe.once('error', ({ code }) => refuse(new Error(`port ${port} on 127.0.0.1 ${code === 'EADDRINUSE' ? 'is already in use; stop what runs there or pass another --port' : `cannot be used (${code})`}`)));
  probe.listen(port, '127.0.0.1', () => probe.close(() => done()));
});

/** Ends a child process and waits until it is gone, so that nothing writes to the temp directory any more. */
async function stop(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((done) => child.once('exit', done));
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 3000);
  await gone;
  clearTimeout(force);
}

/**
 * Removes the upstream endpoint from a text: a provider key can be in its path, query or login, and a server can repeat
 * it decoded. The longest part goes first, because one part can be the start of another.
 */
function redact(text, upstream) {
  const { href, hostname, pathname, search } = new URL(upstream);
  const whole = [upstream, href, pathname + search, pathname, search].filter((part) => part.length > 1);
  const parts = `${upstream}/${href}`.split(/[/?#&=@:]/).filter((part) => part.length > 5 && part !== hostname);
  const decoded = parts.flatMap((part) => { try { return [decodeURIComponent(part), decodeURIComponent(part.replaceAll('+', ' '))]; } catch { return []; } });
  return [...new Set([...whole, ...parts, ...decoded])].sort((a, b) => b.length - a.length).reduce((rest, part) => rest.replaceAll(part, '<upstream>'), text);
}

/** eth_estimateGas on the real network. viem puts the whole URL into its error, so that error goes no further. */
export async function estimateOnUpstream(upstream, params) {
  try {
    return BigInt(await createPublicClient({ transport: http(upstream) }).request({ method: 'eth_estimateGas', params }));
  } catch {
    throw new Error(`eth_estimateGas failed on ${new URL(upstream).hostname}`);
  }
}

/** Asks until the receipt is there. viem's waitForTransactionReceipt asks again only after a new block, and anvil makes none until the next transaction. */
export async function receiptOf(client, hash, timeout) {
  for (const end = Date.now() + timeout; ; await new Promise((r) => setTimeout(r, 50))) {
    try {
      return await client.getTransactionReceipt({ hash });
    } catch (error) {
      if (!(error instanceof TransactionReceiptNotFoundError) || Date.now() > end) throw error;
    }
  }
}

/** Passes only if the simulated call reverted with NonceAlreadyUsed: any other failure says nothing about replays. */
export const requireReplayRefused = (replay) => assert.rejects(replay, (error) => {
  const name = error instanceof BaseError ? error.walk((e) => e instanceof ContractFunctionRevertedError)?.data?.errorName : undefined;
  assert.equal(name, 'NonceAlreadyUsed', `a replayed sweep must stop at the used nonce, not at ${name ?? 'another failure'}`);
  return true;
}, 'a replayed sweep must stop at the used nonce');

async function rehearse({ chain, port, forkUrl, gasMultiplier }, cleanup) {
  await requireFreePort(port);
  // forge reads this file itself, so the short list of variables below would not keep a keystore in it out.
  if (existsSync(join(CONTRACTS, '.env'))) throw new Error('packages/contracts/.env exists and forge would read it; move it away for the rehearsal');
  const [source] = loadSources(JSON.parse(await readFile(join(ROOT, 'packages/chain-adapters/config/evidence-sources.json'), 'utf8')), CHAINS)
    .filter((s) => s.chain.chainId === chain.chainId);
  const upstream = forkUrl ?? source.providers[0].url;
  const step = (name, detail = '') => console.log(`PASS ${name}${detail === '' ? '' : ` | ${detail}`}`);
  // Created and registered in one go: a signal in between would leave the directory behind.
  const tmp = mkdtempSync(join(tmpdir(), 'ghostpay-fork-'));
  cleanup.push(() => rm(tmp, { recursive: true, force: true }));
  const passedOn = Object.fromEntries(PASSED_ON.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  const runChild = (file, args, options) => {
    const running = run(file, args, options);
    cleanup.push(() => stop(running.child));
    return running;
  };

  // Random accounts, written to a file in the private directory: only the node of this run can answer with them.
  const nodeConfig = join(tmp, 'anvil.json');
  const anvil = spawn('anvil', ['--host', '127.0.0.1', '--port', String(port), '--fork-url', upstream, '--chain-id', String(chain.chainId), '--no-storage-caching', '--retries', '8', '--silent', '--mnemonic-random', '--config-out', nodeConfig],
    { stdio: 'ignore', cwd: tmp, env: passedOn });
  let exited = false;
  anvil.on('error', () => { exited = true; });
  anvil.on('exit', () => { exited = true; });
  cleanup.push(() => stop(anvil));
  const requireOwnNode = () => { if (exited) throw new Error('the anvil started by this run has ended'); };

  const rpc = `http://127.0.0.1:${port}`;
  const local = defineChain({ id: chain.chainId, name: `${chain.name} fork`, nativeCurrency: { name: chain.nativeSymbol, symbol: chain.nativeSymbol, decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const pub = createPublicClient({ chain: local, transport: http(rpc, { timeout: 60_000 }), pollingInterval: 50 });
  let expectedAccounts;
  for (let i = 0; expectedAccounts === undefined; i++) {
    if (exited || i > 150) throw new Error('anvil did not start; is it on PATH and the port free?');
    try { if (await pub.getChainId() === chain.chainId) expectedAccounts = JSON.parse(await readFile(nodeConfig, 'utf8')).available_accounts; } catch { /* still starting */ }
    if (expectedAccounts === undefined) await new Promise((r) => setTimeout(r, 200));
  }
  const accounts = await pub.request({ method: 'eth_accounts' });
  assert.ok(expectedAccounts.length > 0, 'anvil wrote no accounts');
  assert.deepEqual(accounts.map((a) => a.toLowerCase()), expectedAccounts.map((a) => a.toLowerCase()), 'the local node is not the one started by this run');
  requireOwnNode();
  const info = await pub.request({ method: 'anvil_nodeInfo', params: [] });
  assert.equal(info.forkConfig?.forkUrl?.replace(/\/$/, ''), upstream.replace(/\/$/, ''), 'the local node is not the fork started by this run');
  step('fork', `${chain.name} at block ${info.forkConfig.forkBlockNumber}`);

  const code = await pub.getCode({ address: '0x55649E01B5Df198D18D95b5cc5051630cfD45564' });
  if (code === undefined) throw new Error(`no canonical announcer on ${chain.name}: Deploy.s.sol must refuse, nothing to rehearse`);
  assert.equal(keccak256(code), source.expected.announcer, 'announcer code hash');

  // Fresh accounts: the well-known anvil accounts carry unrelated code and balances on public testnets.
  const newAccount = () => privateKeyToAccount(generatePrivateKey());
  const deployerKey = generatePrivateKey();
  const [payer, sweepSender] = [newAccount(), newAccount()];
  const [feeRecipient, seller, relayerFeeTo] = [newAccount().address, newAccount().address, newAccount().address];
  for (const { address } of [privateKeyToAccount(deployerKey), payer, sweepSender]) await pub.request({ method: 'anvil_setBalance', params: [address, toHex(parseEther('10'))] });
  const wallet = (account) => createWalletClient({ account, chain: local, transport: http(rpc, { timeout: 60_000 }) });
  const gasUsed = new Map();
  const mined = async (label, hash) => {
    const receipt = await receiptOf(pub, await hash, 60_000);
    assert.equal(receipt.status, 'success', `${label} reverted`);
    gasUsed.set(label, receipt.gasUsed);
    return receipt;
  };

  // forge keeps broadcast and recovery records per chain id. A rehearsal must not mix with those of a real deployment, so
  // both directories are private to this run; the copied build cache only saves a recompilation. Without the last variable
  // forge would keep the state of the local node in ~/.foundry/cache as that of the public chain.
  await mkdir(join(tmp, 'cache'));
  await copyFile(join(CONTRACTS, 'cache/solidity-files-cache.json'), join(tmp, 'cache/solidity-files-cache.json'));
  const env = { ...passedOn, FEE_RECIPIENT: feeRecipient, EXPECTED_ANNOUNCER_CODEHASH: source.expected.announcer, FOUNDRY_BROADCAST: join(tmp, 'broadcast'), FOUNDRY_CACHE_PATH: join(tmp, 'cache'), FOUNDRY_NO_STORAGE_CACHING: 'true' };
  await runChild('forge', ['script', 'script/Deploy.s.sol', '--rpc-url', rpc, '--broadcast', '--slow', '--private-key', deployerKey, '--gas-estimate-multiplier', gasMultiplier], { cwd: CONTRACTS, env, maxBuffer: 16 * 1024 * 1024 });
  step('deploy', `Deploy.s.sol with the canonical announcer code hash pinned, forge gas multiplier ${gasMultiplier}`);

  const broadcast = JSON.parse(await readFile(join(tmp, 'broadcast/Deploy.s.sol', String(chain.chainId), 'run-latest.json'), 'utf8'));
  broadcast.receipts.forEach((r, i) => gasUsed.set(`deploy ${broadcast.transactions[i].contractName}`, BigInt(r.gasUsed)));
  const manifestPath = join(tmp, `${chain.chainId}.json`);
  await runChild(process.execPath, [join(ROOT, 'scripts/testnet/make-manifest.mjs'), '--rpc', rpc, '--broadcast', join(tmp, 'broadcast/Deploy.s.sol', String(chain.chainId), 'run-latest.json'), '--out', manifestPath], { env: passedOn });
  const manifest = loadDeployment(await readFile(manifestPath, 'utf8'), chain.chainId);
  assert.equal(manifest.feeRecipient, feeRecipient);
  step('manifest', `router=${manifest.router} sweepRelayer=${manifest.sweepRelayer}`);

  const client = await createClient(chain, rpc, { allowInsecureLocalhost: true, timeoutMs: 60_000 });
  const verified = await verifyDeployment(manifest, client);
  assert.equal(verified.router, manifest.router);
  await assert.rejects(verifyDeployment({ ...manifest, bytecodeHashes: { ...manifest.bytecodeHashes, router: keccak256('0x00') } }, client), /DEPLOYMENT_UNVERIFIED/);
  await assert.rejects(verifyDeployment({ ...manifest, feeRecipient: seller }, client), /DEPLOYMENT_UNVERIFIED/);
  await assert.rejects(verifyDeployment(manifest, client, { requireSecondary: true }), /DEPLOYMENT_UNVERIFIED/);
  step('verify', 'read-back matches; a wrong code hash, a wrong fee recipient and a missing second provider are refused');

  const keys = generateKeySet();
  const meta = encodeMetaAddress(keys);
  const reader = {
    name: (t) => pub.readContract({ address: t, abi: ERC20, functionName: 'name' }), version: (t) => pub.readContract({ address: t, abi: ERC20, functionName: 'version' }),
    nonce: (t, o) => pub.readContract({ address: t, abi: ERC20, functionName: 'nonces', args: [o] }), domainSeparator: (t) => pub.readContract({ address: t, abi: ERC20, functionName: 'DOMAIN_SEPARATOR' }),
  };
  const balance = (token, account) => (token === 'native' ? pub.getBalance({ address: account }) : pub.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [account] }));
  const setTokenBalance = async (token, account, amount) => {
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [account, FIAT_TOKEN_BALANCE_SLOT]));
    await pub.request({ method: 'anvil_setStorageAt', params: [token, slot, pad(toHex(amount))] });
    assert.equal(await balance(token, account), amount, 'test balance');
  };
  const firstBlock = await pub.getBlockNumber();
  const deadline = (await pub.getBlock()).timestamp + 3000n;
  const plan = [{ symbol: chain.nativeSymbol, token: 'native', gross: parseEther('0.01') }, ...TOKENS.filter((t) => t.chainId === chain.chainId).map((t) => ({ symbol: t.symbol, token: t.address, gross: 25_000_000n }))];
  const paid = new Map();
  for (const { symbol, token, gross } of plan) {
    const payment = deriveStealthPayment(meta);
    let permitSignature;
    if (token !== 'native') {
      await setTokenBalance(token, payer.address, gross);
      const { domain, types, primaryType, message } = await buildPermitTypedData({ chainId: chain.chainId, token, owner: payer.address, spender: manifest.router, value: gross, deadline, reader });
      permitSignature = await payer.signTypedData({ domain, types, primaryType, message });
    }
    const built = buildPaymentTx({ chain, deployment: manifest, invoice: { chainId: chain.chainId, token: token === 'native' ? token : token.toLowerCase() }, payment, grossAmount: gross, deadline, ...(permitSignature === undefined ? {} : { permitSignature }) });
    assertPreviewMatchesCalldata(built.preview, built.tx, chain.chainId);
    const split = routerSplit(gross);
    const feesBefore = await balance(token, feeRecipient);
    await mined(`pay ${symbol}`, wallet(payer).sendTransaction({ to: built.tx.to, data: built.tx.data, value: built.tx.value }));
    assert.equal(await balance(token, payment.stealthAddress), split.net);
    assert.equal(await balance(token, feeRecipient) - feesBefore, split.fee);
    paid.set(getAddress(payment.stealthAddress), { symbol, token, split });
  }
  step('pay', plan.map((p) => p.symbol).join(', '));

  const scan = await fetchAnnouncements({ chain, client, announcer: manifest.announcer, cursor: { nextBlock: firstBlock } });
  const mine = scan.announcements.filter((a) => checkAnnouncement(a, keys.viewingSecret, keys.spendingPublicKey).matches);
  assert.equal(mine.length, plan.length, 'every payment is found');
  const consumedTransfers = new Set();
  const verify = (a, metadata, consumed) => verifyClaimedPayment({
    chain, client, router: manifest.router, announcer: manifest.announcer, consumedTransfers: consumed,
    claim: { stealthAddress: getAddress(a.stealthAddress), announcement: a, metadata, viaRouter: a.caller.toLowerCase() === manifest.router.toLowerCase() },
  });
  for (const a of mine) {
    const metadata = parseMetadata(a.metadata);
    const expected = paid.get(getAddress(a.stealthAddress));
    assert.equal(metadata.netAmount, expected.split.net);
    const result = await verify(a, metadata, consumedTransfers);
    assert.equal(result.status, 'received', `${expected.symbol}: ${result.reason ?? ''}`);
    assert.notEqual((await verify(a, { ...metadata, netAmount: metadata.netAmount + 1n }, new Set())).status, 'received');
  }
  step('scan', `${mine.length} found from block ${firstBlock}, each traced to a real transfer; an inflated claim is refused`);

  for (const a of mine) {
    const secret = deriveStealthSecret(a, keys);
    const owner = getAddress(a.stealthAddress);
    assert.equal(addressOfSecret(secret), owner);
    const { symbol, token, split: { net } } = paid.get(owner);
    const stealth = privateKeyToAccount(toHex(unsafeRevealSecret(secret)));
    if (token === 'native') {
      // Same gas and fees as apps/web prepareDirectSweep and sweepFeeReserve. An OP Stack chain also charges an L1 data fee and an
      // operator fee outside gas * price, and drops a transaction that leaves nothing for them.
      const gasPrice = await pub.getGasPrice();
      // Asked of the real network, with the balance as a state override: anvil 1.8.5 answers 21000 for a transfer that
      // creates an account, which is not enough under the state gas rules live on Ethereum Sepolia.
      const estimate = await estimateOnUpstream(upstream, [{ from: owner, to: seller, value: toHex(net / 2n) }, 'latest', { [owner]: { balance: toHex(net) } }]);
      const tx = { type: 'eip1559', chainId: chain.chainId, nonce: 0, to: seller, data: '0x', gas: estimate <= 21_000n ? 21_000n : (estimate * 12n) / 10n, maxFeePerGas: gasPrice * 2n, maxPriorityFeePerGas: gasPrice / 10n };
      let reserve = 0n;
      if (chain.opStack === true) {
        const oracle = (functionName, arg) => pub.readContract({ address: OP_STACK_GAS_PRICE_ORACLE, abi: GAS_PRICE_ORACLE, functionName, args: [arg] });
        reserve = (await oracle('getL1Fee', serializeTransaction({ ...tx, value: net })) + await oracle('getOperatorFee', tx.gas)) * 2n;
        assert.ok(reserve > 0n, 'an OP Stack chain must price an L1 data fee');
      }
      const value = net - tx.gas * tx.maxFeePerGas - reserve;
      const before = await balance(token, seller);
      await mined('direct sweep', wallet(stealth).sendTransaction({ ...tx, value }));
      assert.equal(await balance(token, seller) - before, value);
      step(`sweep ${symbol}`, `direct, signed by the stealth key, gas limit ${tx.gas}${chain.opStack === true ? '; L1 data and operator fee reserve from the real GasPriceOracle' : ''}`);
      continue;
    }
    const fee = net / 100n;
    // A new permit for every call, so that only the nonce of the sweep order can stop a repeated one.
    const sweepCall = async (nonce) => {
      const order = { token, owner, destination: seller, feeTo: relayerFeeTo, amount: net, fee, deadline, nonce };
      const sweepSignature = (await signSweep(buildSweepTypedData(chain.chainId, manifest.sweepRelayer, order), secret)).signature;
      const permit = await signPermit(await buildPermitTypedData({ chainId: chain.chainId, token, owner, spender: manifest.sweepRelayer, value: net, deadline, reader }), secret);
      return { account: sweepSender, address: manifest.sweepRelayer, abi: ghostPaySweepRelayerAbi, functionName: 'sweepWithPermit', args: [order, sweepSignature, { value: net, deadline, v: permit.v, r: permit.r, s: permit.s }] };
    };
    const [sellerBefore, feeBefore] = [await balance(token, seller), await balance(token, relayerFeeTo)];
    await mined(`relayed sweep ${symbol}`, wallet(sweepSender).writeContract(await sweepCall(1n)));
    assert.equal(await balance(token, seller) - sellerBefore, net - fee);
    assert.equal(await balance(token, relayerFeeTo) - feeBefore, fee);
    assert.equal(await balance(token, owner), 0n);
    assert.equal(await pub.getBalance({ address: owner }), 0n, 'the stealth address never held gas');
    assert.equal(await pub.readContract({ address: manifest.sweepRelayer, abi: ghostPaySweepRelayerAbi, functionName: 'nonceUsed', args: [owner, 1n] }), true, 'the sweep nonce is used');
    await setTokenBalance(token, owner, net);
    await requireReplayRefused(pub.simulateContract(await sweepCall(1n)));
    await pub.simulateContract(await sweepCall(2n)); // the same sweep with an unused nonce would go through
    step(`sweep ${symbol}`, 'sweepWithPermit through the relayer contract; the stealth address never held gas; replay refused');
  }
  requireOwnNode();
  console.log(`gas used: ${[...gasUsed].map(([label, gas]) => `${label} ${gas}`).join(', ')}`);
}

async function main() {
  const cleanup = [];
  let finishing;
  // One pass for all callers. It also ends a child that is started while it runs.
  const finish = () => (finishing ??= (async () => { while (cleanup.length > 0) await cleanup.pop()(); })());
  // A closed terminal or pipe must not end the script before the cleanup.
  for (const output of [process.stdout, process.stderr]) output.on('error', () => {});
  let stopped = false;
  for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(signal, () => {
      stopped = true;
      void finish().finally(() => { console.error(`FORK REHEARSAL FAILED: stopped by ${signal}`); process.exit(exitCode); });
    });
  }
  let forkUrl;
  try {
    const options = parse(process.argv.slice(2));
    forkUrl = options.forkUrl;
    await rehearse(options, cleanup);
    console.log(`FORK REHEARSAL OK for ${options.chain.name} (${options.chain.chainId}). Local only: nothing was broadcast or kept.`);
  } catch (error) {
    if (stopped) return; // the step failed because its process was ended
    // forge puts its whole command line, the throw-away key included, into its error message.
    const child = error?.stderr !== undefined;
    const text = child ? String(error.stderr) : error instanceof Error ? error.message : 'failed';
    // Before the cut, which could otherwise leave the end of a key. The built-in endpoints are public.
    const safe = forkUrl === undefined ? text : redact(text, forkUrl);
    console.error(`FORK REHEARSAL FAILED: ${child ? `a child process failed:\n${safe.slice(-2000)}` : safe}`);
    process.exitCode = 1;
  } finally {
    await finish();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
