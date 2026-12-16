#!/usr/bin/env node
// READ-ONLY Sepolia verification for GP-RAILGUN-01. Uses only eth_call / eth_getCode / eth_getStorageAt /
// eth_getLogs / eth_blockNumber / eth_getBlockByNumber via `cast`. It never signs or sends a transaction.
// Usage: node verify.mjs [--artifacts-dir DIR] [--shapes-file artifacts.json] [--skip-download]
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pexec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const RPC = process.env.SEPOLIA_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com';
const CAST = process.env.CAST ?? '/home/user/tools/cast';
const SCRATCH = '/tmp/claude-0/s/075276588083/scratchpad';
const ART_DIR = opt('--artifacts-dir', join(SCRATCH, 'rg-artifacts'));
const NPM_DIR = opt('--npm-dir', join(SCRATCH, 'npm/x'));
const PATHS = JSON.parse(readFileSync('/home/user/ghostpay/.integration-fixtures/paths.json', 'utf8'));
const SKIP_DL = argv.includes('--skip-download');
const IPFS = 'https://ipfs-lb.com/ipfs/';
const IPFS_ROOT = 'QmUsmnK4PFc7zDp2cmC4wBZxYLjNyRgWfs5GNcJJ2uLcpU'; // wallet 11.3.5 artifact-util.js MASTER_IPFS_HASH_ARTIFACTS
const IPFS_ROOT_POI = 'QmZ2MyM6TKxffkv6stuo2hFwmUfs3q4xgMYN164Sje8new'; // IPFS_HASH_ARTIFACTS_POI
const PROXY = '0xeCFCf3b4eC647c4Ca6D49108b311b7a7C9543fea';
const RELAY = '0x7e3d929EbD5bDC84d02Bd3205c777578f33A214D';
const USDC = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';
const WETH = '0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14';
const ZERO = '0x0000000000000000000000000000000000000000';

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
// Heuristic only: counts local external selectors that appear as PUSH4 immediates in the deployed code.
function selectorOverlap(onchain, ids) {
  const entries = Object.entries(ids ?? {});
  const present = entries.filter(([, sel]) => onchain.includes('63' + sel));
  return { localSelectors: entries.length, presentOnchain: present.length, missingOnchain: entries.filter(([, sel]) => !onchain.includes('63' + sel)).map(([n]) => n) };
}

function stripMetadata(hex) {
  const b = hex.startsWith('0x') ? hex.slice(2) : hex;
  const n = parseInt(b.slice(-4), 16);
  if (!(n > 0 && n * 2 + 4 < b.length)) return { body: b, meta: '' };
  return { body: b.slice(0, b.length - 4 - n * 2), meta: b.slice(b.length - 4 - n * 2) };
}

// Compare deployed runtime bytecode with local foundry build (link placeholders masked).
function compareBytecode(onchainHex, artifact) {
  const local = artifact.deployedBytecode;
  let localHex = local.object.replace(/^0x/, '');
  const onchain = onchainHex.replace(/^0x/, '');
  const maskedLocal = localHex.split('');
  const linkRanges = [];
  for (const file of Object.values(local.linkReferences ?? {})) for (const [lib, refs] of Object.entries(file)) for (const r of refs) {
    linkRanges.push({ lib, start: r.start, length: r.length });
    for (let k = r.start * 2; k < (r.start + r.length) * 2; k++) maskedLocal[k] = '0';
  }
  const mLocal = maskedLocal.join('');
  const mChain = onchain.split('');
  for (const r of linkRanges) {
    for (let k = r.start * 2; k < (r.start + r.length) * 2; k++) mChain[k] = '0';
  }
  const chainMasked = mChain.join('');
  const a = stripMetadata(mLocal), b = stripMetadata(chainMasked);
  let diffBytes = 0;
  const lenCommon = Math.min(mLocal.length, chainMasked.length);
  for (let k = 0; k < lenCommon; k += 2) if (mLocal.slice(k, k + 2) !== chainMasked.slice(k, k + 2)) diffBytes++;
  return {
    localLengthBytes: localHex.length / 2, onchainLengthBytes: onchain.length / 2,
    exactFull: localHex.toLowerCase() === onchain.toLowerCase(),
    exactAfterLinkMask: mLocal.toLowerCase() === chainMasked.toLowerCase(),
    exactAfterLinkMaskAndMetadataStrip: a.body.toLowerCase() === b.body.toLowerCase(),
    bodyLengthBytes: { local: a.body.length / 2, onchain: b.body.length / 2 },
    differingBytesInCommonPrefix: diffBytes,
    linkReferences: linkRanges,
    solcOnchain: solcFromMetadata(onchain), solcLocal: solcFromMetadata(localHex) ?? artifact.metadata?.compiler?.version ?? null,
    selectorHeuristic: selectorOverlap(onchain, artifact.methodIdentifiers),
    immutableReferencesLocal: local.immutableReferences ?? {},
    compilerLocal: artifact.metadata?.compiler?.version, optimizerLocal: artifact.metadata?.settings?.optimizer,
    localMetadataTail: a.meta.slice(-80), onchainMetadataTail: b.meta.slice(-80),
  };
}

async function contractReport(addr, label) {
  const code = await getCode(addr);
  const r = { label, address: addr, codePresent: code !== '0x', codeBytes: (code.length - 2) / 2, runtimeKeccak256: code === '0x' ? null : await keccakHex(code), _code: code };
  return r;
}

async function main() {
  const t0 = new Date().toISOString();
  BLOCK = Number(await cast(['block-number', '--rpc-url', RPC]));
  const blk = await rpc('eth_getBlockByNumber', '0x' + BLOCK.toString(16), 'false');
  const chainId = Number(await cast(['chain-id', '--rpc-url', RPC]));
  const out = {
    schema: 'gp-railgun-01/sepolia-verification/v1', readOnly: true,
    note: 'Only eth_call/eth_getCode/eth_getStorageAt/eth_getLogs/eth_blockNumber/eth_getBlockByNumber/eth_chainId. No transactions.',
    rpc: RPC, chainId, pinnedBlock: BLOCK, blockTimestamp: Number(blk.timestamp), blockTimestampIso: new Date(Number(blk.timestamp) * 1000).toISOString(),
    runStartedAt: t0, foundry: await cast(['--version']).then((s) => s.split('\n')[0]),
    sources: {
      contractsFixtureRevision: '36bcf5ed7cf94bfafb6e1a303e1832c769c16780 (https://github.com/Railgun-Privacy/contract)',
      wallet: '@railgun-community/wallet@11.3.5', sharedModels: '@railgun-community/shared-models@8.2.3',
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
  const art = JSON.parse(readFileSync(join(PATHS.RG_CONTRACTS_OUT, 'RailgunSmartWallet.sol/RailgunSmartWallet.json'), 'utf8'));
  implRep.compareToLocalBuild36bcf5ed = compareBytecode(implRep._code, art);
  implRep.verdict = implRep.compareToLocalBuild36bcf5ed.exactFull ? 'EXACT' : implRep.compareToLocalBuild36bcf5ed.exactAfterLinkMaskAndMetadataStrip ? 'EXACT_MODULO_LINKS_AND_METADATA' : 'NO_MATCH_OR_PARTIAL';
  const relay = await contractReport(RELAY, 'RelayAdapt (Sepolia, wallet 11.3.5 relayAdaptContract)');
  relay.note = 'RelayAdapt is not built in the local 36bcf5ed fixture (only contracts/logic is built); no bytecode comparison possible [UNVERIFIED parity].';
  const relayCalls = {};
  for (const [n, s] of [['railgun', 'railgun()(address)'], ['wBase', 'wBase()(address)']]) relayCalls[n] = await tryCall(() => call(RELAY, s));
  relay.views = relayCalls;
  for (const r of [proxy, implRep, relay]) delete r._code;
  out.deployment = { proxy, implementation: implRep, relayAdapt: relay };
  out.deployment.eventsSignatures = null;

  // ---- (2) verifier parity
  const shapesPath = opt('--shapes-file', join(NPM_DIR, 'railgun-community-shared-models-8.2.3/package/dist/json/artifacts.json'));
  const hashesPath = join(NPM_DIR, 'railgun-community-wallet-11.3.5/package/dist/services/artifacts/json/artifact-v2-hashes.json');
  const shapes = JSON.parse(readFileSync(shapesPath, 'utf8')).map((a) => [a.nullifiers, a.commitments]);
  const hashes = JSON.parse(readFileSync(hashesPath, 'utf8'));
  mkdirSync(join(ART_DIR, 'circuits'), { recursive: true });
  const vkSig = 'getVerificationKey(uint256,uint256)((string,(uint256,uint256),(uint256[2],uint256[2]),(uint256[2],uint256[2]),(uint256[2],uint256[2]),(uint256,uint256)[]))';
  const curl = async (url, file) => { await pexec('curl', ['-sS', '-f', '-m', '300', '-o', file, url]); };
  const verifier = { shapeSource: 'shared-models@8.2.3 dist/json/artifacts.json', artifactRoot: IPFS_ROOT, poiArtifactRoot: IPFS_ROOT_POI, shapes: {}, summary: {} };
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
    artifactHashChecksPassed: all.filter((r) => r.artifactHashCheck).every((r) => Object.values(r.artifactHashCheck).every((x) => x.match)) };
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
  const abi = art.abi.filter((x) => x.type === 'event');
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
  out.liveness = { fromBlock: from, toBlock: BLOCK, spanBlocks: SPAN, chunkBlocks: CHUNK, eventSignaturesFromLocalAbi36bcf5ed: evSig, counts, lastSeenBlock: lastSeen, errors,
    complete: errors.length === 0, lastEventBlockOnContract: v.lastEventBlock, note: 'Event signatures are from the 36bcf5ed ABI; if the deployed implementation differs, counts could under-report.' };

  // ---- (5) POI config (static, from shared-models) + one documented-endpoint health probe (no user data)
  const nc = (await import('node:module')).createRequire(import.meta.url)(join(NPM_DIR, 'railgun-community-shared-models-8.2.3/package/dist/models/network-config.js')).NETWORK_CONFIG;
  const sep = nc.Ethereum_Sepolia;
  const POI_DOC_URL = 'https://ppoi-agg.horsewithsixlegs.xyz';
  let probe;
  try {
    const body = await pexec('curl', ['-sS', '-m', '30', '-w', '\nHTTP %{http_code}', '-H', 'content-type: application/json', '-d', JSON.stringify({ jsonrpc: '2.0', method: 'ppoi_health', params: {}, id: 1 }), POI_DOC_URL]);
    probe = { reachable: true, response: body.stdout.slice(0, 500) };
  } catch (e) { probe = { reachable: false, error: String(e.stderr || e.message).trim().split('\n')[0].slice(0, 300) }; }
  out.poi = {
    source: 'shared-models@8.2.3 dist/models/network-config.js NETWORK_CONFIG.Ethereum_Sepolia',
    sepoliaPoiLaunchBlock: sep.poi?.launchBlock, sepoliaPoiLaunchTimestamp: sep.poi?.launchTimestamp, sepoliaSupportsV3: sep.supportsV3,
    deploymentBlock: sep.deploymentBlock, supportsV3ByNetwork: Object.fromEntries(Object.entries(nc).map(([k, v]) => [k, v.supportsV3])),
    poiNodeUrlDefaultsInSdk: 'NONE. wallet 11.3.5 startRailgunEngine(poiNodeURLs?: string[]) default undefined; shared-models 8.2.3 and engine 9.9.1 contain no POI node URL. Apps supply them.',
    documentedPublicAggregator: { url: POI_DOC_URL, source: 'https://docs.railgun.org/developer-guide/wallet/getting-started/5.-start-the-railgun-privacy-engine (docs: public aggregator for testing, not production)', probeMethod: 'ppoi_health (JSON-RPC POST, empty params, no user data)', probe },
  };

  out.runFinishedAt = new Date().toISOString();
  const p = join(HERE, 'evidence', 'sepolia-verification.json');
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(out, null, 2) + '\n');
  console.log(`wrote ${p} block=${BLOCK} shapes=${verifier.summary.matched}/${verifier.summary.shapesChecked} impl=${implRep.verdict}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
