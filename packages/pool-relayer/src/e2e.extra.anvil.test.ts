/**
 * Extended Anvil E2E (Native ETH pool + encrypted backup recovery + native SP-PAY + on-chain guards + SP-RQ).
 * Separated from `e2e.anvil.test.ts` to preserve committed `browser-proof-pins.sha256` content pins.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { checkAnnouncement, encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { prove, terminateProver, type ProverArtifacts } from '@ghostpay/pool-prover';
import {
  PoolRelayerClient,
  assertRootMatches,
  assertSignals,
  buildSpPayAnnounce,
  encodeRagequitCall,
  exportSeedEncrypted,
  importSeedEncrypted,
  planDeposit,
  poolAbi,
  prepareRagequit,
  prepareWithdrawal,
  recoverNotes,
  syncPool,
  toCalldataProof,
  validateSpPayAnnounce,
  viemPoolRpc,
  type Note,
  type Withdrawal,
} from '@ghostpay/pool-sdk';
import { createPublicClient, createWalletClient, getAddress, http, parseAbiItem, zeroAddress, type Abi, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createViemChainPort } from './chain.js';
import { buildConfig } from './config.js';
import { PoolRelayerHttpServer } from './server.js';
import { PoolRelayerService } from './service.js';

const here = dirname(fileURLToPath(import.meta.url));
const PKGS = resolve(here, '../..');
const OUT = join(PKGS, 'pool-contracts/out');
const CIRC = join(PKGS, 'pool-circuits');
const ANVIL = process.env['ANVIL_BIN'] ?? 'anvil';
const SOLC = process.env['SOLC_BIN'] ?? '/home/user/tools/solc';

const files = {
  wWasm: join(CIRC, 'build/withdraw32_js/withdraw32.wasm'),
  wZkey: join(CIRC, 'build/withdraw32_final.zkey'),
  wVkey: join(CIRC, 'vkeys/withdraw32.vkey.json'),
  cWasm: join(CIRC, 'build/commitment_js/commitment.wasm'),
  cZkey: join(CIRC, 'build/commitment_final.zkey'),
};
const need = [
  ...Object.values(files),
  join(OUT, 'GhostPayShieldedPoolNative.sol/GhostPayShieldedPoolNative.json'),
  join(OUT, 'PoseidonT3.sol/PoseidonT3.json'),
  join(OUT, 'ERC5564Announcer.sol/ERC5564Announcer.json'),
];
const anvilOk = spawnSync(ANVIL, ['--version']).status === 0;
const verifierSrc = (n: string): string => join(CIRC, 'verifiers', `${n}.sol`);
const verifierOut = (n: string): string => join(OUT, `${n}.sol/${n}.json`);
const missing = [...need.filter((f) => !existsSync(f)), ...(['WithdrawVerifier', 'RagequitVerifier'].filter((n) => !existsSync(verifierOut(n)) && !existsSync(verifierSrc(n))))];
const ready = anvilOk && missing.length === 0 && (existsSync(SOLC) || ['WithdrawVerifier', 'RagequitVerifier'].every((n) => existsSync(verifierOut(n))));
if (!ready && process.env['REQUIRE_POOL_E2E'] === '1') throw new Error('REQUIRE_POOL_E2E=1 but prerequisites are missing');
if (!ready) console.warn(`[pool-relayer extra e2e] SKIPPED: anvil=${String(anvilOk)} missing=${missing.map((m) => m.replace(PKGS, '')).join(',')}`);

interface Artifact {
  abi: Abi;
  bytecode: Hex;
}
function loadArtifact(path: string): Artifact {
  const j = JSON.parse(readFileSync(path, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: j.abi, bytecode: j.bytecode.object };
}
function compileVerifier(name: string): Artifact {
  if (existsSync(verifierOut(name))) return loadArtifact(verifierOut(name));
  const r = spawnSync(SOLC, ['--combined-json', 'abi,bin', '--optimize', verifierSrc(name)], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`solc failed: ${r.stderr}`);
  const out = JSON.parse(r.stdout) as { contracts: Record<string, { abi: Abi; bin: string }> };
  const key = Object.keys(out.contracts).find((k) => k.endsWith(`:${name}`));
  const c = key === undefined ? undefined : out.contracts[key];
  if (c === undefined) throw new Error('verifier not found');
  return { abi: c.abi, bytecode: `0x${c.bin}` };
}
const sha = (p: string): string => bytesToHex(sha256(readFileSync(p)));
const wArt = (): ProverArtifacts => ({ wasmUrl: files.wWasm, zkeyUrl: files.wZkey, sha256: { wasm: sha(files.wWasm), zkey: sha(files.wZkey) }, label: 'INSECURE-LOCAL' });
const cArt = (): ProverArtifacts => ({ wasmUrl: files.cWasm, zkeyUrl: files.cZkey, sha256: { wasm: sha(files.cWasm), zkey: sha(files.cZkey) }, label: 'INSECURE-LOCAL' });

const KEYS = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
  '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
] as const;
const deployer = privateKeyToAccount(KEYS[0]);
const s1 = privateKeyToAccount(KEYS[1]);
const relayerAcc = privateKeyToAccount(KEYS[2]);
const feeToAcc = privateKeyToAccount(KEYS[3]);
const dest1 = privateKeyToAccount(KEYS[4]);
// Self-submitter not linked to any deposit: the SDK refuses the depositor as SP-EXIT self-submitter (GPZK-10).
const s2 = privateKeyToAccount(KEYS[5]);

const describeE2e = ready ? describe : describe.skip;

describeE2e('anvil extended E2E (Native ETH pool + encrypted backup recovery + on-chain guards)', () => {
  let anvil: ChildProcess;
  let rpc = '';
  let server: PoolRelayerHttpServer;
  let relayerUrl = '';
  const seed = new Uint8Array(32).map((_, i) => (i * 11 + 5) & 0xff);
  const withSeed = <T,>(f: (s: Uint8Array) => T): T => f(seed.slice());
  const pub = () => createPublicClient({ chain: foundry, transport: http(rpc) });
  const wallet = (a: ReturnType<typeof privateKeyToAccount>) => createWalletClient({ chain: foundry, transport: http(rpc), account: a });
  let pool: Address;
  let announcer: Address;
  let fullAbi: Abi;
  const ONE = 10n ** 18n;

  async function deploy(a: Artifact, args: unknown[] = []): Promise<Address> {
    const hash = await wallet(deployer).deployContract({ abi: a.abi, bytecode: a.bytecode, args });
    const rc = await pub().waitForTransactionReceipt({ hash });
    if (rc.contractAddress == null) throw new Error('deploy failed');
    return getAddress(rc.contractAddress);
  }
  async function sendTx(from: ReturnType<typeof privateKeyToAccount>, to: Address, data: Hex, value = 0n) {
    const hash = await wallet(from).sendTransaction({ to, data, value });
    const rc = await pub().waitForTransactionReceipt({ hash });
    if (rc.status !== 'success') throw new Error('tx reverted');
    return rc;
  }
  async function syncAndNotes(useSeed = withSeed) {
    const client = viemPoolRpc(pub());
    const st = await syncPool(client, pool, 0n);
    await assertRootMatches(client, st);
    return { st, rec: recoverNotes(useSeed, st, 20) };
  }
  const relayerClient = (): PoolRelayerClient => new PoolRelayerClient(relayerUrl);
  async function freePort(): Promise<number> {
    return new Promise<number>((resolvePort, rejectPort) => {
      const srv = createServer();
      srv.once('error', rejectPort);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (addr === null || typeof addr === 'string') {
          srv.close(() => rejectPort(new Error('failed to bind ephemeral port')));
          return;
        }
        const { port } = addr;
        srv.close((err) => (err ? rejectPort(err) : resolvePort(port)));
      });
    });
  }

  beforeAll(async () => {
    const port = await freePort();
    rpc = `http://127.0.0.1:${String(port)}`;
    anvil = spawn(ANVIL, ['--port', String(port), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
      try {
        await pub().getChainId();
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const t3 = await deploy(loadArtifact(join(OUT, 'PoseidonT3.sol/PoseidonT3.json')));
    const t4 = await deploy(loadArtifact(join(OUT, 'PoseidonT4.sol/PoseidonT4.json')));
    announcer = await deploy(loadArtifact(join(OUT, 'ERC5564Announcer.sol/ERC5564Announcer.json')));
    const registry = await deploy(loadArtifact(join(OUT, 'GhostPayAssociationSetRegistry.sol/GhostPayAssociationSetRegistry.json')));
    const wv = await deploy(compileVerifier('WithdrawVerifier'));
    const rv = await deploy(compileVerifier('RagequitVerifier'));
    const nativePool = loadArtifact(join(OUT, 'GhostPayShieldedPoolNative.sol/GhostPayShieldedPoolNative.json'));
    fullAbi = nativePool.abi;
    pool = await deploy(nativePool, [
      { asset: zeroAddress, announcer, registry, withdrawVerifier: wv, ragequitVerifier: rv, poseidonT3: t3, poseidonT4: t4, denomination: 0n, maxDeposit: 10n ** 30n, maxRelayerFeeBps: 1000n, aspGraceSeconds: 600n },
    ]);

    const cfg = buildConfig({ pools: [{ chainId: 31337, pool, rate: { num: 1n, den: 1n } }], feeTo: feeToAcc.address, port: 0, gasEstimate: 700_000n });
    const port0 = createViemChainPort({ chainId: 31337, rpcUrl: rpc, account: relayerAcc });
    await port0.verifyChain();
    const vkey = JSON.parse(readFileSync(files.wVkey, 'utf8')) as unknown;
    const service = new PoolRelayerService({ config: cfg, chains: new Map([[31337, port0]]), vkey });
    server = new PoolRelayerHttpServer({ config: cfg, service });
    relayerUrl = `http://127.0.0.1:${String((await server.listen()).port)}`;
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    anvil?.kill();
    await terminateProver();
  });

  let savedBackup = '';
  let lastUsedWithdrawal: Withdrawal | undefined;
  let lastUsedCalldata: ReturnType<typeof toCalldataProof> | undefined;

  it('Native ETH deposit -> partial SP-EXIT through relayer -> exact native balance deltas', async () => {
    const plan = planDeposit(withSeed, 31337, pool, 0, 10n * ONE);
    await sendTx(s1, pool, plan.data, 10n * ONE);
    expect(await pub().getBalance({ address: pool })).toBe(10n * ONE);

    const { st, rec } = await syncAndNotes();
    const note = rec.notes[0] as Note;
    const scope = await pub().readContract({ address: pool, abi: poolAbi, functionName: 'SCOPE' });
    const rc = relayerClient();
    const quote = await rc.quote(31337, pool, 4n * ONE);
    const ts = (await pub().getBlock()).timestamp;

    const prepared = prepareWithdrawal({
      option: 'SP-EXIT',
      withSeed,
      synced: st,
      note,
      scope,
      withdrawnValue: 4n * ONE,
      recipient: dest1.address,
      submitter: { kind: 'relayer', relayer: quote.relayer, feeTo: quote.feeTo, fee: quote.relayerFee },
      asp: { kind: 'none' },
      deadline: ts + 3600n,
      newIndex: rec.nextIndex,
      minCrowd: 0,
      crowdConfirmed: true,
    });
    const { proof, publicSignals } = await prove({
      kind: 'withdraw',
      chainId: 31337,
      inputs: { ...prepared.inputs },
      artifacts: wArt(),
      expectedSignals: prepared.expectedSignals.map(String),
    });
    const calldata = toCalldataProof(proof, publicSignals, 9);
    assertSignals(prepared.expectedSignals, calldata);

    const destBefore = await pub().getBalance({ address: dest1.address });
    const feeToBefore = await pub().getBalance({ address: feeToAcc.address });
    const hash = await rc.relay(31337, pool, prepared.withdrawal, calldata);
    await pub().waitForTransactionReceipt({ hash });

    expect(await pub().getBalance({ address: pool })).toBe(6n * ONE);
    expect(await pub().getBalance({ address: dest1.address })).toBe(destBefore + 4n * ONE - quote.relayerFee);
    expect(await pub().getBalance({ address: feeToAcc.address })).toBe(feeToBefore + quote.relayerFee);

    savedBackup = await exportSeedEncrypted(withSeed, 'zk14-native-passphrase', { logN: 10 });
    lastUsedWithdrawal = prepared.withdrawal;
    lastUsedCalldata = calldata;
  });

  it('Fresh-browser seed backup recovery -> spend recovered change note via native SP-PAY', async () => {
    const recoveredBox = await importSeedEncrypted(savedBackup, 'zk14-native-passphrase');
    try {
      const { st, rec } = await syncAndNotes((fn) => recoveredBox.use(fn));
      const liveChange = rec.notes.find((n) => n.spent !== true);
      expect(liveChange?.value).toBe(6n * ONE);
      const note = liveChange as Note;

      const seller = generateKeySet();
      const other = generateKeySet();
      const scope = await pub().readContract({ address: pool, abi: poolAbi, functionName: 'SCOPE' });
      const rc = relayerClient();
      const quote = await rc.quote(31337, pool, 3n * ONE);
      const net = 3n * ONE - quote.relayerFee;
      const { recipient, announce } = buildSpPayAnnounce(encodeMetaAddress(seller), undefined, zeroAddress, net);
      const parsed = validateSpPayAnnounce(announce, net, zeroAddress);
      expect(parsed.marker).toBe('0xeeeeeeee');

      const ts = (await pub().getBlock()).timestamp;
      const prepared = prepareWithdrawal({
        option: 'SP-PAY',
        withSeed: (fn) => recoveredBox.use(fn),
        synced: st,
        note,
        scope,
        withdrawnValue: 3n * ONE,
        recipient,
        announce,
        submitter: { kind: 'relayer', relayer: quote.relayer, feeTo: quote.feeTo, fee: quote.relayerFee },
        asp: { kind: 'none' },
        deadline: ts + 3600n,
        newIndex: rec.nextIndex,
        minCrowd: 0,
        crowdConfirmed: true,
      });
      const { proof, publicSignals } = await prove({
        kind: 'withdraw',
        chainId: 31337,
        inputs: { ...prepared.inputs },
        artifacts: wArt(),
        expectedSignals: prepared.expectedSignals.map(String),
      });
      const calldata = toCalldataProof(proof, publicSignals, 9);
      const hash = await rc.relay(31337, pool, prepared.withdrawal, calldata);
      await pub().waitForTransactionReceipt({ hash });

      expect(await pub().getBalance({ address: recipient })).toBe(net);
      expect(await pub().getBalance({ address: pool })).toBe(3n * ONE);

      const logs = await pub().getLogs({
        address: announcer,
        event: parseAbiItem('event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)'),
        fromBlock: 0n,
      });
      expect(logs.length).toBe(1);
      const log = logs[0];
      expect(getAddress(log?.args.caller as Address)).toBe(pool);
      expect(
        checkAnnouncement(
          { schemeId: 1n, stealthAddress: log?.args.stealthAddress as string, ephemeralPublicKey: log?.args.ephemeralPubKey as string, metadata: log?.args.metadata as string },
          seller.viewingSecret,
          seller.spendingPublicKey,
        ).matches,
      ).toBe(true);
      expect(
        checkAnnouncement(
          { schemeId: 1n, stealthAddress: log?.args.stealthAddress as string, ephemeralPublicKey: log?.args.ephemeralPubKey as string, metadata: log?.args.metadata as string },
          other.viewingSecret,
          seller.spendingPublicKey,
        ).matches,
      ).toBe(false);
    } finally {
      recoveredBox.dispose();
    }
  });

  it('On-chain guards reject replay, expired deadline, excessive fee, and zero feeTo', async () => {
    const w = lastUsedWithdrawal as Withdrawal;
    const c = lastUsedCalldata as ReturnType<typeof toCalldataProof>;
    await expect(pub().simulateContract({ address: pool, abi: fullAbi, functionName: 'withdraw', args: [w as never, c as never], account: relayerAcc.address })).rejects.toThrow(/NullifierSpent/);

    const ts = (await pub().getBlock()).timestamp;
    const { st, rec } = await syncAndNotes();
    const note = rec.notes.find((n) => n.spent !== true) as Note;
    const scope = await pub().readContract({ address: pool, abi: poolAbi, functionName: 'SCOPE' });

    const expiredPrep = prepareWithdrawal({
      option: 'SP-EXIT',
      withSeed,
      synced: st,
      note,
      scope,
      withdrawnValue: 1n * ONE,
      recipient: dest1.address,
      submitter: { kind: 'self', submitter: s2.address },
      asp: { kind: 'none' },
      deadline: ts - 1n,
      newIndex: rec.nextIndex,
      minCrowd: 0,
      crowdConfirmed: true,
    });
    const expCalldata = toCalldataProof({ pi_a: ['1', '2'], pi_b: [['3', '4'], ['5', '6']], pi_c: ['7', '8'] }, expiredPrep.expectedSignals.map(String), 9);
    await expect(pub().simulateContract({ address: pool, abi: fullAbi, functionName: 'withdraw', args: [expiredPrep.withdrawal as never, expCalldata as never], account: s2.address })).rejects.toThrow(/Expired/);

    const badFeeW: Withdrawal = { ...expiredPrep.withdrawal, deadline: ts + 3600n, relayerFee: (1n * ONE * 1001n) / 10_000n, feeTo: feeToAcc.address };
    await expect(pub().simulateContract({ address: pool, abi: fullAbi, functionName: 'withdraw', args: [badFeeW as never, expCalldata as never], account: s2.address })).rejects.toThrow(/FeeTooHigh/);

    const zeroFeeToW: Withdrawal = { ...expiredPrep.withdrawal, deadline: ts + 3600n, relayerFee: 1n, feeTo: zeroAddress };
    await expect(pub().simulateContract({ address: pool, abi: fullAbi, functionName: 'withdraw', args: [zeroFeeToW as never, expCalldata as never], account: s2.address })).rejects.toThrow(/InvalidRecipient/);
  });

  it('Native SP-RQ ragequit returns full remaining deposit to depositor and burns nullifier', async () => {
    const plan = planDeposit(withSeed, 31337, pool, 9, 1n * ONE);
    await sendTx(s1, pool, plan.data, 1n * ONE);
    const { rec } = await syncAndNotes();
    const note = rec.notes.find((n) => n.index === 9) as Note;

    const poolBefore = await pub().getBalance({ address: pool });
    const s1Before = await pub().getBalance({ address: s1.address });
    const rq = prepareRagequit(note);
    const { proof, publicSignals } = await prove({
      kind: 'commitment',
      chainId: 31337,
      inputs: { ...rq.inputs },
      artifacts: cArt(),
      expectedSignals: rq.expectedSignals.map(String),
    });
    const rc = await sendTx(s1, pool, encodeRagequitCall(toCalldataProof(proof, publicSignals, 4)));
    const gasCost = rc.gasUsed * rc.effectiveGasPrice;

    expect(await pub().getBalance({ address: pool })).toBe(poolBefore - 1n * ONE);
    expect(await pub().getBalance({ address: s1.address })).toBe(s1Before + 1n * ONE - gasCost);
    expect(await pub().readContract({ address: pool, abi: poolAbi, functionName: 'nullifierSpent', args: [rq.expectedSignals[1] as bigint] })).toBe(true);
  });
}, 600_000);
