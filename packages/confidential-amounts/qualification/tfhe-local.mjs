// P13-07 representative bounded REAL crypto workload (local only, no network, no provider).
//
// What it is: the TFHE WASM module that @fhevm/sdk 0.13.2 bundles (pinned by size and sha256), used directly to
// generate a LOCAL key, a LOCAL small PKE CRS, encrypt a u64 with a ZK proof of encryption bound to fhEVM-style
// metadata (contract | user | acl | chainId), verify, expand and decrypt it. With --browser the encrypt+prove step runs
// in Chromium (Playwright) from the same pinned WASM, and Node verifies and decrypts the browser's output.
//
// What it is NOT: Zama's network key, the Sepolia CRS (capacity 2048), the relayer input-proof service, the KMS or any
// chain. It cannot satisfy P13-07-A01. Numbers are single-threaded and environment dependent.
//
// Usage: node qualification/tfhe-local.mjs <outDir> [--browser] [--runs N] [--crs-bits B]
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromiumLaunchOptions } from './chromium-path.mjs';
import { assertTfheQualification } from './tfhe-result.mjs';

const PIN = { version: '1.5.3', size: 4_997_890, sha256: 'dd349c2e34834527890a80e1b70bf5ee57a02aabb7f65e32a1bca654db9201ec' };
const LIMIT = 1n << 32n;

const args = process.argv.slice(2);
const outDir = args[0];
if (!outDir) throw new Error('usage: tfhe-local.mjs <outDir> [--browser] [--runs N] [--crs-bits B]');
const opt = (k, d) => {
  const i = args.indexOf(k);
  return i < 0 ? d : Number(args[i + 1]);
};
const RUNS = opt('--runs', 3);
const CRS_BITS = opt('--crs-bits', 64);
const BROWSER = args.includes('--browser');
mkdirSync(outDir, { recursive: true });

const require = createRequire(import.meta.url);
const tfheDir = join(dirname(require.resolve('@fhevm/sdk/package.json')), 'wasm', 'tfhe', `v${PIN.version}`);
const wasm = readFileSync(join(tfheDir, 'tfhe_bg.wasm'));
const digest = createHash('sha256').update(wasm).digest('hex');
if (wasm.length !== PIN.size || digest !== PIN.sha256) throw new Error('pinned TFHE WASM mismatch: refusing to load');

const ms = (t) => Number((performance.now() - t).toFixed(1));
const rec = {
  kind: 'representative-bounded-real-crypto (local key, local CRS); NOT the approved network configuration',
  node: process.version,
  platform: `${process.platform}-${process.arch}`,
  wasm: { file: `@fhevm/sdk/wasm/tfhe/v${PIN.version}/tfhe_bg.wasm`, size: wasm.length, sha256: digest },
  crsBits: CRS_BITS,
  runs: RUNS,
  timingsMs: {},
  negative: {},
};

let t = performance.now();
const tfhe = await import(pathToFileURL(join(tfheDir, 'tfhe.js')).href);
tfhe.initSync({ module: wasm });
rec.timingsMs.wasmInit = ms(t);

const pke = new tfhe.ShortintCompactPublicKeyEncryptionParameters(
  tfhe.ShortintCompactPublicKeyEncryptionParametersName.PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128,
);
const config = tfhe.TfheConfigBuilder.default().use_dedicated_compact_public_key_parameters(pke).build();
t = performance.now();
const ck = tfhe.TfheClientKey.generate(config);
const pk = tfhe.TfheCompactPublicKey.new(ck);
rec.timingsMs.localKeygen = ms(t);
// Verifier side (plays the coprocessor role locally): expansion casts the PKE ciphertext with the server key.
t = performance.now();
tfhe.set_server_key(tfhe.TfheServerKey.new(ck));
rec.timingsMs.localServerKey = ms(t);

const crsFile = join(outDir, `crs-${CRS_BITS}.bin`);
let crs;
t = performance.now();
if (existsSync(crsFile)) {
  crs = tfhe.CompactPkeCrs.safe_deserialize(readFileSync(crsFile), LIMIT * 4n);
  rec.timingsMs.crsLoad = ms(t);
} else {
  crs = tfhe.CompactPkeCrs.from_config(config, CRS_BITS);
  rec.timingsMs.crsGenerate = ms(t);
  writeFileSync(crsFile, crs.safe_serialize(LIMIT * 4n));
}
const pkBytes = pk.safe_serialize(LIMIT);
writeFileSync(join(outDir, 'pk.bin'), pkBytes);
rec.sizes = { publicKey: pkBytes.length, crs: readFileSync(crsFile).length };

/** fhEVM-style input metadata: contract(20) | user(20) | acl(20) | chainId(32, big-endian). */
function metadata(contract, user, acl, chainId) {
  const m = new Uint8Array(92);
  m.set(contract, 0);
  m.set(user, 20);
  m.set(acl, 40);
  const c = BigInt(chainId);
  for (let i = 0; i < 32; i++) m[91 - i] = Number((c >> BigInt(8 * i)) & 0xffn);
  return m;
}
const CONTRACT = randomBytes(20);
const USER = randomBytes(20);
const ACL = randomBytes(20);
const META = metadata(CONTRACT, USER, ACL, 11155111);

function verifyDecrypt(provenBytes, meta) {
  const list = tfhe.ProvenCompactCiphertextList.safe_deserialize(provenBytes, LIMIT);
  if (list.len() !== 1) throw new Error('unexpected list length');
  const exp = list.verify_and_expand(crs, pk, meta);
  return exp.get_uint64(0).decrypt(ck);
}

const encTimes = [];
const verTimes = [];
let proofBytes;
let rssPeak = process.memoryUsage().rss;
for (let i = 0; i < RUNS; i++) {
  const value = BigInt(1 + i) * 1_000_000n + 7n;
  t = performance.now();
  const b = tfhe.ProvenCompactCiphertextList.builder(pk);
  b.push_u64(value);
  const proven = b.build_with_proof_packed(crs, META, tfhe.ZkComputeLoad.Verify);
  encTimes.push(ms(t));
  proofBytes = proven.safe_serialize(LIMIT);
  t = performance.now();
  const out = verifyDecrypt(proofBytes, META);
  verTimes.push(ms(t));
  if (out !== value) throw new Error('decrypt mismatch');
  rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
}
rec.timingsMs.encryptProveU64 = encTimes;
rec.timingsMs.verifyExpandDecrypt = verTimes;
rec.nodeVerifiedAndDecrypted = true;
rec.sizes.provenList = proofBytes.length;
rec.nodeRssPeakMB = Number((rssPeak / 1e6).toFixed(0));

// Real negative cases: the proof binds the metadata, so another sender/contract/chain fails verification.
const refused = (fn) => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};
rec.negative.wrongUser = refused(() => verifyDecrypt(proofBytes, metadata(CONTRACT, randomBytes(20), ACL, 11155111)));
rec.negative.wrongContract = refused(() => verifyDecrypt(proofBytes, metadata(randomBytes(20), USER, ACL, 11155111)));
rec.negative.wrongChain = refused(() => verifyDecrypt(proofBytes, metadata(CONTRACT, USER, ACL, 1)));
const tampered = Uint8Array.from(proofBytes);
tampered[tampered.length - 40] ^= 0x01;
rec.negative.tamperedProof = refused(() => verifyDecrypt(tampered, META));
rec.negative.truncated = refused(() => verifyDecrypt(proofBytes.slice(0, proofBytes.length - 1), META));
const otherCk = tfhe.TfheClientKey.generate(config);
const otherPk = tfhe.TfheCompactPublicKey.new(otherCk);
rec.negative.wrongPublicKey = refused(() => {
  const l = tfhe.ProvenCompactCiphertextList.safe_deserialize(proofBytes, LIMIT);
  l.verify_and_expand(crs, otherPk, META);
});
rec.negative.kindIsUint64 = tfhe.ProvenCompactCiphertextList.safe_deserialize(proofBytes, LIMIT).get_kind_of(0) === tfhe.FheTypes.Uint64;

if (BROWSER) rec.browser = await browserRun();

writeFileSync(join(outDir, 'tfhe-local.json'), `${JSON.stringify(rec, null, 2)}\n`);
console.log(JSON.stringify(rec, null, 2));
// Preserve failed evidence, but never return a successful process status for a failed or missing required check.
assertTfheQualification(rec, { browserRequired: BROWSER });

async function browserRun() {
  const { chromium } = require('playwright');
  const files = {
    '/tfhe.js': [readFileSync(join(tfheDir, 'tfhe.js')), 'text/javascript'],
    '/tfhe_bg.wasm': [wasm, 'application/wasm'],
    '/startWorkers.js': [readFileSync(join(tfheDir, 'startWorkers.js')), 'text/javascript'],
    '/tfhe-worker.mjs': [readFileSync(join(tfheDir, 'tfhe-worker.mjs')), 'text/javascript'],
    '/pk.bin': [pkBytes, 'application/octet-stream'],
    '/crs.bin': [readFileSync(crsFile), 'application/octet-stream'],
    '/meta.bin': [Buffer.from(META), 'application/octet-stream'],
    '/': ['<!doctype html><meta charset="utf-8"><title>p13-07</title>', 'text/html'],
  };
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    const f = files[req.url ?? ''];
    if (!f) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': f[1], 'cache-control': 'no-store' }).end(f[0]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  // Set P13_CHROMIUM or GHOSTPAY_CHROMIUM (same as browser/run.mjs) when the Playwright pin differs from the installed browser.
  const browser = await chromium.launch(chromiumLaunchOptions(process.env));
  const egress = [];
  try {
    const page = await browser.newPage();
    page.on('request', (r) => egress.push(new URL(r.url()).origin));
    await page.goto(`${origin}/`);
    const out = await page.evaluate(
      async ({ pin, value }) => {
        const get = async (p) => new Uint8Array(await (await fetch(p, { cache: 'no-store' })).arrayBuffer());
        const t0 = performance.now();
        const w = await get('/tfhe_bg.wasm');
        const d = new Uint8Array(await crypto.subtle.digest('SHA-256', w));
        const hex = [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
        if (w.length !== pin.size || hex !== pin.sha256) throw new Error('pinned WASM mismatch');
        const m = await import('/tfhe.js');
        m.initSync({ module: w });
        const tInit = performance.now() - t0;
        const lim = 1n << 32n;
        const pkB = m.TfheCompactPublicKey.safe_deserialize(await get('/pk.bin'), lim);
        const crsB = m.CompactPkeCrs.safe_deserialize(await get('/crs.bin'), lim * 4n);
        const meta = await get('/meta.bin');
        const t1 = performance.now();
        const b = m.ProvenCompactCiphertextList.builder(pkB);
        b.push_u64(BigInt(value));
        const proven = b.build_with_proof_packed(crsB, meta, m.ZkComputeLoad.Verify);
        const tEnc = performance.now() - t1;
        return {
          initMs: Math.round(tInit),
          encryptProveMs: Math.round(tEnc),
          bytes: Array.from(proven.safe_serialize(lim)),
          crossOriginIsolated: self.crossOriginIsolated,
          ua: navigator.userAgent,
        };
      },
      { pin: PIN, value: '123456789' },
    );
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Performance.enable');
    const metrics = await cdp.send('Performance.getMetrics').catch(() => undefined);
    const decrypted = verifyDecrypt(Uint8Array.from(out.bytes), META);
    return {
      chromium: browser.version(),
      userAgent: out.ua,
      crossOriginIsolated: out.crossOriginIsolated,
      wasmFetchVerifyInitMs: out.initMs,
      encryptProveU64Ms: out.encryptProveMs,
      provenListBytes: out.bytes.length,
      nodeVerifiedAndDecrypted: decrypted === 123456789n,
      jsHeapUsedMB: metrics?.metrics?.find((x) => x.name === 'JSHeapUsedSize')
        ? Number((metrics.metrics.find((x) => x.name === 'JSHeapUsedSize').value / 1e6).toFixed(1))
        : null,
      egressOrigins: [...new Set(egress)],
      servedPaths: [...new Set(requests)],
    };
  } finally {
    await browser.close();
    server.close();
  }
}
