#!/usr/bin/env node
// READ-ONLY Sepolia verification for GP-RAILGUN-01. It never signs or sends a transaction.
//
// Egress (complete list; nothing else is contacted):
//   1. Sepolia JSON-RPC https://ethereum-sepolia-rpc.publicnode.com (env SEPOLIA_RPC) through `cast`: eth_chainId,
//      eth_blockNumber, eth_getBlockByNumber, eth_getCode, eth_getStorageAt, eth_call, eth_getLogs. Read-only.
//   2. IPFS gateway https://ipfs-lb.com through `curl`: the circuit vkeys of every shape and the two POI vkeys, and the
//      brotli zkey/wasm artifacts of 3 sample shapes (cached files are reused with --skip-download).
//   3. Opt-in only, OFF by default: --poi-probe sends one JSON-RPC `ppoi_health` POST (no user data) through `curl` to
//      the public POI aggregator https://ppoi-agg.horsewithsixlegs.xyz. That host is not on the R1 egress allowlist:
//      do not pass --poi-probe where it is not allowed.
//
// Usage: NODE_USE_ENV_PROXY=1 node sepolia/verify.mjs [--out FILE] [--provenance FILE] [--artifacts-dir DIR]
//        [--shapes-file FILE] [--skip-download] [--poi-probe]
// The default output has the day of the run in its name. sepolia-verification.json is the read that the adapter and the
// documents cite with its block, so it is not written over (V3T-6).
// Inputs resolve from the harness (W6S-05), never from a session directory:
//   CAST (default `cast` on PATH), SEPOLIA_ARTIFACTS_DIR (default .cache/sepolia-artifacts), RG_BUILD_OUT (event ABI;
//   default .cache/rg-build/out, written by `npm run e2e`), node_modules/@railgun-community/{shared-models,wallet}
//   (artifact shapes, artifact hashes, network config), evidence/provenance-sepolia.json or --provenance (implementation
//   provenance, written by src/provenance.mjs; W6S-01).
// W6S-02: artifactHashChecksPassed is null when no artifact hash check ran (never a vacuous true).
// Importing this module runs nothing; only `node sepolia/verify.mjs` runs the verification.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { brotliDecompressSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { repoState } from '../src/repo-state.mjs';
import { isMain } from '../../../scripts/lib/is-main.mjs';

const pexec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const RG_MODULES = join(ROOT, 'node_modules', '@railgun-community');
export const POI_PROBE_DEFAULT = false;
const RPC = process.env.SEPOLIA_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com';
const IPFS = 'https://ipfs-lb.com/ipfs/';
const POI_DOC_URL = 'https://ppoi-agg.horsewithsixlegs.xyz';
const IPFS_ROOT = 'QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU'; // wallet 11.3.5 artifact-util.js MASTER_IPFS_HASH_ARTIFACTS
const IPFS_ROOT_POI = 'QmZ2MyM6TKxffkv6stuo2hFwmUfs3q4xgMYN164Sje8new'; // IPFS_HASH_ARTIFACTS_POI
const PROXY = '0xeCFCf3b4eC647c4Ca6D49108b311b7a7C9543fea';
const RELAY = '0x7e3d929EbD5bDC84d02Bd3205c777578f33A214D';
const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const WETH = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
const ACCEPTED_PROVENANCE = ['EXACT MATCH', 'MATCH MODULO LINKS+METADATA'];

/** Default input locations (W6S-05): harness-relative, env overrides only. */
export function defaultPaths(env = process.env) {
  return {
    sharedModelsArtifacts: join(RG_MODULES, 'shared-models', 'dist', 'json', 'artifacts.json'),
    sharedModelsNetworkConfig: join(RG_MODULES, 'shared-models', 'dist', 'models', 'network-config.js'),
    walletArtifactHashes: join(RG_MODULES, 'wallet', 'dist', 'services', 'artifacts', 'json', 'artifact-v2-hashes.json'),
    artifactsDir: env.SEPOLIA_ARTIFACTS_DIR ?? join(ROOT, '.cache', 'sepolia-artifacts'),
    cast: env.CAST ?? 'cast',
    eventAbi: join(env.RG_BUILD_OUT ?? join(ROOT, '.cache', 'rg-build', 'out'), 'RailgunSmartWallet.sol', 'RailgunSmartWallet.json'),
    provenance: join(ROOT, 'evidence', 'provenance-sepolia.json'),
    out: join(HERE, 'evidence', `sepolia-verification-${new Date().toISOString().slice(0, 10)}.json`),
  };
}

/**
 * W6S-02: summary of the artifact hash checks that RAN. Each zkey/wasm entry is one check; a download or decode error
 * is a failed check. With no check run, `artifactHashChecksPassed` is null, never a vacuous true.
 */
export function artifactHashSummary(shapes) {
  const checks = (shapes ?? []).flatMap((r) => (r && typeof r.artifactHashCheck === 'object' && r.artifactHashCheck !== null ? Object.values(r.artifactHashCheck) : []));
  if (checks.length === 0) return { artifactHashChecksRun: 0, artifactHashChecksPassed: null };
  return { artifactHashChecksRun: checks.length, artifactHashChecksPassed: checks.every((x) => x !== null && typeof x === 'object' && x.match === true) };
}

/**
 * W6S-01: the implementation verdict comes from src/provenance.mjs (evidence/provenance-sepolia.json), and holds only
 * while the live implementation is the one that file describes: same address, same runtime sha256, same CBOR solc.
 * Any difference, or a provenance verdict that is not a match, is PROVENANCE_MISMATCH (fail closed).
 */
export function implementationProvenance(live, prov, source = 'evidence/provenance-sepolia.json') {
  if (prov === null || typeof prov !== 'object') {
    return { verdict: 'PROVENANCE_MISSING', matchingCommit: null, compiler: null, source, sameRuntime: false, provenancePinnedBlock: null };
  }
  const lower = (x) => (typeof x === 'string' ? x.toLowerCase() : null);
  const sameAddress = lower(live?.address) !== null && lower(live?.address) === lower(prov.implementation);
  const sameRuntime = sameAddress && typeof live?.runtimeSha256 === 'string' && lower(live.runtimeSha256) === lower(prov.chainRuntime?.sha256);
  const solc = prov.compiler?.solc ?? null;
  const sameSolc = typeof live?.solcFromCbor === 'string' && live.solcFromCbor === prov.chainRuntime?.solcFromCbor && live.solcFromCbor === solc;
  const matched = ACCEPTED_PROVENANCE.includes(prov.verdict) && typeof prov.matchingCommit === 'string' && /^[0-9a-f]{40}$/.test(prov.matchingCommit);
  const ok = sameRuntime && sameSolc && matched;
  return {
    verdict: ok ? prov.verdict : 'PROVENANCE_MISMATCH', matchingCommit: ok ? prov.matchingCommit : null,
    compiler: solc === null ? null : `solc ${solc}, optimizer ${prov.compiler?.optimizerRuns} runs`, source, sameRuntime,
    provenancePinnedBlock: prov.pinnedBlock ?? null,
  };
}

let CAST = 'cast';
const cast = async (args) => (await pexec(CAST, args, { maxBuffer: 64 << 20 })).stdout.trim();
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const keccakHex = (hex) => cast(['keccak', hex]);
const sig = (s) => cast(['keccak', s]);
const tryCall = async (fn) => { try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, error: String(e.stderr || e.message).trim().split('\n')[0].slice(0, 300) }; } };

let BLOCK;
const call = (to, signature, ...a) => cast(['call', to, signature, ...a.map(String), '--rpc-url', RPC, '--block', String(BLOCK)]);
const callJson = async (to, signature, ...a) => JSON.parse(await cast(['call', to, signature, ...a.map(String), '--rpc-url', RPC, '--block', String(BLOCK), '--json']));
const getCode = (addr) => cast(['code', addr, '--rpc-url', RPC, '--block', String(BLOCK)]);
const slot = (addr, s) => cast(['storage', addr, s, '--rpc-url', RPC, '--block', String(BLOCK)]);
const rpc = async (method, ...p) => JSON.parse(await cast(['rpc', '--rpc-url', RPC, method, ...p]));
const hexToAddr = (h) => '0x' + h.slice(-40);
const eip1967 = async (name) => '0x' + (BigInt(await sig(`eip1967.proxy.${name}`)) - 1n).toString(16).padStart(64, '0');

function canonicalType(i) {
  if (i.type.startsWith('tuple')) return `(${i.components.map(canonicalType).join(',')})${i.type.slice(5)}`;
  return i.type;
}

function solcFromMetadata(hex) {
  const i = hex.lastIndexOf('736f6c6343');
  return i < 0 ? null : `${parseInt(hex.slice(i + 10, i + 12), 16)}.${parseInt(hex.slice(i + 12, i + 14), 16)}.${parseInt(hex.slice(i + 14, i + 16), 16)}`;
}
async function contractReport(addr, label) {
  const code = await getCode(addr);
  const r = { label, address: addr, codePresent: code !== '0x', codeBytes: (code.length - 2) / 2, runtimeKeccak256: code === '0x' ? null : await keccakHex(code), _code: code };
  return r;
}

async function main(argv = process.argv.slice(2)) {
  const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
  const paths = defaultPaths();
  paths.provenance = resolve(opt('--provenance', paths.provenance));
  CAST = paths.cast;
  const ART_DIR = resolve(opt('--artifacts-dir', paths.artifactsDir));
  const SKIP_DL = argv.includes('--skip-download');
  const POI_PROBE = argv.includes('--poi-probe') || POI_PROBE_DEFAULT;
  const OUT = resolve(opt('--out', paths.out));
  const pkgVersion = (name) => JSON.parse(readFileSync(join(RG_MODULES, name, 'package.json'), 'utf8')).version;
  const t0 = new Date().toISOString();
  BLOCK = Number(await cast(['block-number', '--rpc-url', RPC]));
  const blk = await rpc('eth_getBlockByNumber', '0x' + BLOCK.toString(16), 'false');
  const chainId = Number(await cast(['chain-id', '--rpc-url', RPC]));
  const out = {
    schema: 'gp-railgun-01/sepolia-verification/v1', readOnly: true,
    note: 'Only eth_call/eth_getCode/eth_getStorageAt/eth_getLogs/eth_blockNumber/eth_getBlockByNumber/eth_chainId. No transactions.',
    egress: { rpc: RPC, ipfsGateway: IPFS, poiProbe: POI_PROBE ? POI_DOC_URL : 'not run (opt-in --poi-probe)' },
    rpc: RPC, chainId, pinnedBlock: BLOCK, blockTimestamp: Number(blk.timestamp), blockTimestampIso: new Date(Number(blk.timestamp) * 1000).toISOString(),
    runStartedAt: t0, base: repoState(), foundry: await cast(['--version']).then((s) => s.split('\n')[0]),
    sources: {
      contractsFixtureRevision: '36bcf5ed7cf94bfafb6e1a303e1832c769c16780 (https://github.com/Railgun-Privacy/contract)',
      wallet: `@railgun-community/wallet@${pkgVersion('wallet')}`, sharedModels: `@railgun-community/shared-models@${pkgVersion('shared-models')}`,
      inputs: { sharedModelsArtifacts: rel(paths.sharedModelsArtifacts), walletArtifactHashes: rel(paths.walletArtifactHashes), eventAbi: rel(paths.eventAbi), provenance: rel(paths.provenance) },
    },
  };

  // ---- (1) proxy / relay adapt
  const adminSlot = await eip1967('admin'), implSlot = await eip1967('implementation'), pausedSlot = await eip1967('paused');
  const proxy = await contractReport(PROXY, 'RAILGUN proxy (PausableUpgradableProxy)');
  const adminRaw = await slot(PROXY, adminSlot), implRaw = await slot(PROXY, implSlot), pausedRaw = await slot(PROXY, pausedSlot);
  const impl = hexToAddr(implRaw), admin = hexToAddr(adminRaw);
  proxy.slots = { adminSlot, implementationSlot: implSlot, pausedSlot, adminRaw, implementationRaw: implRaw, pausedRaw };
  proxy.admin = admin; proxy.implementation = impl; proxy.pausedFlag = BigInt(pausedRaw) !== 0n;
  const adminCode = await getCode(admin);
  proxy.adminIsContract = adminCode !== '0x';
  proxy.adminCodeKeccak256 = adminCode === '0x' ? null : await keccakHex(adminCode);
  // Non-admin callers are forwarded to the implementation (delegatecall), so these read the PROXY storage.
  const v = {};
  for (const [name, s] of [['owner', 'owner()(address)'], ['treasury', 'treasury()(address)'], ['shieldFee', 'shieldFee()(uint120)'], ['unshieldFee', 'unshieldFee()(uint120)'], ['nftFee', 'nftFee()(uint256)'], ['lastEventBlock', 'lastEventBlock()(uint256)']])
    v[name] = await tryCall(() => call(PROXY, s));
  proxy.viaProxy = v;
  proxy.ownerSlotNote = 'owner() is OZ OwnableUpgradeable owner (governance), distinct from the EIP-1967 admin slot used by PausableUpgradableProxy.upgrade/pause.';
  const implRep = await contractReport(impl, 'RAILGUN implementation (expected RailgunSmartWallet)');
  // W6S-01: provenance from src/provenance.mjs (upstream commit builds with solc 0.8.17 / 200 runs), not a comparison
  // with the harness fixture build. The verdict holds only for the same implementation address and runtime bytes.
  const codeHex = implRep._code.replace(/^0x/, '');
  implRep.runtimeSha256 = sha256(Buffer.from(codeHex, 'hex'));
  implRep.solcFromCbor = solcFromMetadata(codeHex);
  const prov = existsSync(paths.provenance) ? JSON.parse(readFileSync(paths.provenance, 'utf8')) : null;
  implRep.provenance = implementationProvenance({ address: impl, runtimeSha256: implRep.runtimeSha256, solcFromCbor: implRep.solcFromCbor }, prov, rel(paths.provenance));
  implRep.verdict = implRep.provenance.verdict;
  const relay = await contractReport(RELAY, 'RelayAdapt (Sepolia, wallet 11.3.5 relayAdaptContract)');
  relay.note = 'RelayAdapt is not built in the local 36bcf5ed fixture (only contracts/logic is built); no bytecode comparison possible [UNVERIFIED parity].';
  const relayCalls = {};
  for (const [n, s] of [['railgun', 'railgun()(address)'], ['wBase', 'wBase()(address)']]) relayCalls[n] = await tryCall(() => call(RELAY, s));
  relay.views = relayCalls;
  for (const r of [proxy, implRep, relay]) delete r._code;
  out.deployment = { proxy, implementation: implRep, relayAdapt: relay };
  out.deployment.eventsSignatures = null;

  // ---- (2) verifier parity
  const shapesPath = resolve(opt('--shapes-file', paths.sharedModelsArtifacts));
  const hashesPath = paths.walletArtifactHashes;
  const shapes = JSON.parse(readFileSync(shapesPath, 'utf8')).map((a) => [a.nullifiers, a.commitments]);
  const hashes = JSON.parse(readFileSync(hashesPath, 'utf8'));
  mkdirSync(join(ART_DIR, 'circuits'), { recursive: true });
  const vkSig = 'getVerificationKey(uint256,uint256)((string,(uint256,uint256),(uint256[2],uint256[2]),(uint256[2],uint256[2]),(uint256[2],uint256[2]),(uint256,uint256)[]))';
  const curl = async (url, file) => { await pexec('curl', ['-sS', '-f', '-m', '300', '-o', file, url]); };
  const verifier = { shapeSource: `shared-models@${pkgVersion('shared-models')} dist/json/artifacts.json`, artifactRoot: IPFS_ROOT, poiArtifactRoot: IPFS_ROOT_POI, shapes: {}, summary: {} };
  const sample = new Set(['1x2', '2x2', '1x3']);
  for (const [n, c] of shapes) {
    const key = `${n}x${c}`, dir = `${String(n).padStart(2, '0')}x${String(c).padStart(2, '0')}`;
    const rec = { circuitDir: dir };
    try {
      const vkFile = join(ART_DIR, 'circuits', dir + '.vkey.json');
      if (!SKIP_DL || !existsSync(vkFile)) await curl(`${IPFS}${IPFS_ROOT}/circuits/${dir}/vkey.json`, vkFile);
      const vkBuf = readFileSync(vkFile); rec.vkeySha256 = sha256(vkBuf);
      const vk = JSON.parse(vkBuf.toString('utf8'));
      rec.vkeyCurve = vk.curve; rec.vkeyProtocol = vk.protocol; rec.nPublic = vk.nPublic;
      let raw = await callJson(PROXY, vkSig, n, c);
      if (raw.length === 1 && Array.isArray(raw[0])) raw = raw[0]; // cast wraps the returned struct in a 1-element array
      const [ipfsHash, a1, b2, g2, d2, ic] = raw;
      rec.onchainArtifactsIPFSHash = ipfsHash;
      const s = (x) => String(x);
      const g1eq = (p, q) => s(p[0]) === s(q[0]) && s(p[1]) === s(q[1]);
      const g2eq = (p, q, swap) => (swap ? [1, 0] : [0, 1]).every((k, i) => s(p[0][i]) === s(q[0][k]) && s(p[1][i]) === s(q[1][k]));
      const keyed = (swap) => g1eq(a1, vk.vk_alpha_1) && g2eq(b2, vk.vk_beta_2, swap) && g2eq(g2, vk.vk_gamma_2, swap) && g2eq(d2, vk.vk_delta_2, swap)
        && ic.length === vk.IC.length && ic.every((p, i) => g1eq(p, vk.IC[i]));
      rec.onchainKeySet = s(a1[0]) !== '0';
      rec.icLengthOnchain = ic.length; rec.icLengthVkey = vk.IC.length;
      rec.matchSnarkjsOrder = keyed(false); rec.matchSwappedG2Order = keyed(true);
      rec.match = rec.onchainKeySet && (rec.matchSwappedG2Order || rec.matchSnarkjsOrder);
      rec.g2CoordinateOrder = rec.matchSwappedG2Order ? 'onchain Fp2 = [c1,c0] vs snarkjs [c0,c1] (swapped)' : rec.matchSnarkjsOrder ? 'same as snarkjs' : null;
    } catch (e) { rec.error = String(e.stderr || e.message).slice(0, 300); rec.match = false; }
    if (sample.has(key) && !SKIP_DL) {
      rec.artifactHashCheck = {};
      for (const [kind, rel] of [['zkey', `circuits/${dir}/zkey.br`], ['wasm', `prover/snarkjs/${dir}.wasm.br`]]) {
        try {
          const f = join(ART_DIR, `${dir}.${kind}.br`);
          if (!existsSync(f)) await curl(`${IPFS}${IPFS_ROOT}/${rel}`, f);
          const raw = readFileSync(f), dec = brotliDecompressSync(raw);
          const got = sha256(dec), expected = hashes[dir]?.[kind];
          rec.artifactHashCheck[kind] = { compressedSha256: sha256(raw), compressedBytes: raw.length, decompressedSha256: got, decompressedBytes: dec.length, walletExpectedSha256: expected, match: got === expected };
        } catch (e) { rec.artifactHashCheck[kind] = { error: String(e.stderr || e.message).slice(0, 200) }; }
      }
    }
    verifier.shapes[key] = rec;
  }
  const all = Object.values(verifier.shapes);
  verifier.summary = { shapesChecked: all.length, matched: all.filter((r) => r.match).length, mismatched: all.filter((r) => !r.match).map((r) => r.circuitDir),
    curvesInVkeys: [...new Set(all.map((r) => r.vkeyCurve))], protocols: [...new Set(all.map((r) => r.vkeyProtocol))],
    walletHashesCoverShapes: shapes.every(([n, c]) => hashes[`${String(n).padStart(2, '0')}x${String(c).padStart(2, '0')}`]),
    ...artifactHashSummary(all),
    artifactHashChecksNote: SKIP_DL ? 'artifact hash checks not run (--skip-download): passed is null, not true' : `sample shapes ${[...sample].join(', ')}` };
  // POI circuits (vkey only)
  verifier.poi = {};
  for (const [name, dir] of [['POI_3x3', '03x03'], ['POI_13x13', '13x13']]) {
    try {
      const f = join(ART_DIR, 'circuits', `POI_${dir}.vkey.json`);
      if (!SKIP_DL || !existsSync(f)) await curl(`${IPFS}${IPFS_ROOT_POI}/circuits/${dir}/vkey.json`, f);
      const b = readFileSync(f); const vk = JSON.parse(b.toString('utf8'));
      verifier.poi[name] = { vkeySha256: sha256(b), curve: vk.curve, protocol: vk.protocol, nPublic: vk.nPublic, walletZkeyHash: hashes[name]?.zkey, note: 'Not deployed on the Sepolia proxy; off-chain/PPOI node verified.' };
    } catch (e) { verifier.poi[name] = { error: String(e.stderr || e.message).slice(0, 200) }; }
  }
  out.verifierParity = verifier;

  // ---- (3) token candidates
  const blocklist = async (t) => tryCall(() => call(PROXY, 'tokenBlocklist(address)(bool)', t));
  const tokens = [];
  for (const [t, why] of [[USDC, 'Circle USDC Sepolia (issuer-published address) -- candidate only'], [WETH, 'RAILGUN Sepolia wrapped base token (shared-models 8.2.3 BaseTokenWrappedAddress)']]) {
    const code = await getCode(t);
    const rec = { address: t, why, codePresent: code !== '0x', codeKeccak256: code === '0x' ? null : await keccakHex(code), codeBytes: (code.length - 2) / 2 };
    for (const [n, s] of [['name', 'name()(string)'], ['symbol', 'symbol()(string)'], ['decimals', 'decimals()(uint8)'], ['totalSupply', 'totalSupply()(uint256)']]) rec[n] = await tryCall(() => call(t, s));
    rec.impl = hexToAddr(await slot(t, implSlot)); // EIP-1967
    if (BigInt(rec.impl) === 0n) rec.impl = hexToAddr(await slot(t, '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3')); // zeppelinos (Circle FiatToken proxy)
    if (BigInt(rec.impl) !== 0n) { rec.implementationCodeKeccak256 = await keccakHex(await getCode(rec.impl)); rec.implementationName = await tryCall(() => call(rec.impl, 'name()(string)')); }
    rec.railgunTokenBlocklisted = await blocklist(t);
    rec.decision = 'NOT APPROVED. Candidate evidence for owner decision only.';
    tokens.push(rec);
  }
  out.tokens = { candidates: tokens, docsStablecoinForSepolia: 'None found: docs.railgun.org (via Context7 /websites/railgun queries) lists no Sepolia stablecoin; shared-models only names WETH9 for Sepolia. [UNVERIFIED beyond that search]' };

  // ---- (4) liveness
  const abi = JSON.parse(readFileSync(paths.eventAbi, 'utf8')).abi.filter((x) => x.type === 'event');
  const evSig = {};
  for (const e of abi) if (['Shield', 'Transact', 'Unshield', 'Nullified'].includes(e.name)) evSig[e.name] = { signature: `${e.name}(${e.inputs.map(canonicalType).join(',')})` };
  for (const k of Object.keys(evSig)) evSig[k].topic0 = await sig(evSig[k].signature);
  const SPAN = 50000, CHUNK = 10000;
  const from = BLOCK - SPAN + 1;
  const counts = Object.fromEntries(Object.keys(evSig).map((k) => [k, 0]));
  const lastSeen = {}; const errors = [];
  for (let s = from; s <= BLOCK; s += CHUNK) {
    const e = Math.min(s + CHUNK - 1, BLOCK);
    for (const [k, { topic0 }] of Object.entries(evSig)) {
      let r;
      for (let attempt = 0; attempt < 15; attempt++) { // public RPC load-balances over nodes with differing history pruning
        r = await tryCall(() => rpc('eth_getLogs', JSON.stringify({ address: PROXY, fromBlock: '0x' + s.toString(16), toBlock: '0x' + e.toString(16), topics: [topic0] })));
        if (r.ok) break;
        await new Promise((res) => setTimeout(res, 1500));
      }
      if (!r.ok) { errors.push({ k, s, e, error: r.error }); continue; }
      counts[k] += r.value.length;
      for (const l of r.value) lastSeen[k] = Math.max(lastSeen[k] ?? 0, Number(l.blockNumber));
    }
  }
  out.liveness = { fromBlock: from, toBlock: BLOCK, spanBlocks: SPAN, chunkBlocks: CHUNK, eventSignaturesFromHarnessBuild36bcf5ed: evSig, counts, lastSeenBlock: lastSeen, errors,
    complete: errors.length === 0, lastEventBlockOnContract: v.lastEventBlock,
    note: `Event signatures are from the harness build of 36bcf5ed (${rel(paths.eventAbi)}); the deployed implementation matches ${implRep.provenance.matchingCommit ?? 'no verified commit'} per provenance. A signature the deployment does not emit would count 0 here.` };

  // ---- (5) POI config (static, from the installed shared-models) + an OPT-IN documented-endpoint health probe
  const nc = createRequire(import.meta.url)(paths.sharedModelsNetworkConfig).NETWORK_CONFIG;
  const sep = nc.Ethereum_Sepolia;
  let probe = { run: false, reason: 'opt-in only (--poi-probe); the POI aggregator is not contacted by default' };
  if (POI_PROBE) {
    try {
      const body = await pexec('curl', ['-sS', '-m', '30', '-w', '\nHTTP %{http_code}', '-H', 'content-type: application/json', '-d', JSON.stringify({ jsonrpc: '2.0', method: 'ppoi_health', params: {}, id: 1 }), POI_DOC_URL]);
      probe = { run: true, reachable: true, response: body.stdout.slice(0, 500) };
    } catch (e) { probe = { run: true, reachable: false, error: String(e.stderr || e.message).trim().split('\n')[0].slice(0, 300) }; }
  }
  out.poi = {
    source: `shared-models@${pkgVersion('shared-models')} dist/models/network-config.js NETWORK_CONFIG.Ethereum_Sepolia`,
    sepoliaPoiLaunchBlock: sep.poi?.launchBlock, sepoliaPoiLaunchTimestamp: sep.poi?.launchTimestamp, sepoliaSupportsV3: sep.supportsV3,
    deploymentBlock: sep.deploymentBlock, supportsV3ByNetwork: Object.fromEntries(Object.entries(nc).map(([k, v]) => [k, v.supportsV3])),
    poiNodeUrlDefaultsInSdk: 'NONE. wallet 11.3.5 startRailgunEngine(poiNodeURLs?: string[]) default undefined; shared-models 8.2.3 and engine 9.9.1 contain no POI node URL. Apps supply them.',
    documentedPublicAggregator: { url: POI_DOC_URL, source: 'https://docs.railgun.org/developer-guide/wallet/getting-started/5.-start-the-railgun-privacy-engine (docs: public aggregator for testing, not production)', probeMethod: 'ppoi_health (JSON-RPC POST, empty params, no user data)', probe },
  };

  out.runFinishedAt = new Date().toISOString();
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log(`wrote ${OUT} block=${BLOCK} shapes=${verifier.summary.matched}/${verifier.summary.shapesChecked} artifactHashChecks=${verifier.summary.artifactHashChecksRun}/${verifier.summary.artifactHashChecksPassed} impl=${implRep.verdict}`);
}

const rel = (p) => (p.startsWith(`${ROOT}/`) ? p.slice(ROOT.length + 1) : p);

if (isMain(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
