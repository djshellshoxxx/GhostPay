// P12 final M8 step 3: in-browser harness for the dormant @ghostpay/selective-disclosure package (PR #831 build).
// The package dist location comes from env P12F_SD_DIST (default: <repo>/.p12f-wt/831/packages/selective-disclosure/dist),
// resolved by build.mjs through the vite alias 'p12f-sd-dist' (this file imports that alias, not a literal path).
// Dormancy guard note: this file stays in QA_EXEMPT_FILES of scripts/tests/p12-dormancy.test.mjs at the SAME path. Because the
// import is now an alias resolved from an env-derived path, the guard's static scan cannot see it (documented gap: env-derived
// paths are not detected), so the exemption is kept for clarity and in case the import is made literal again.
// Synthetic, seeded keys only. Exposes window.runSdScenarios(contextLabel) -> JSON-serialisable result object.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { deriveStealthPayment, deriveStealthSecret, encodeMetaAddress, generateKeySet, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { SecretBox } from '@ghostpay/secret-box';
import { canonicalize, createInvoice } from '@ghostpay/invoice-schema';
import {
  createInvoiceFieldAttestation, createKeyPossession, createStealthReceipt, EphemeralTestReceiptIssuanceRegistry,
  MemoryReplayStore, presentInvoiceFields, verifyStatement,
} from 'p12f-sd-dist';

const S1 = 'ghostpay.sd.stealth-receipt', S2 = 'ghostpay.sd.invoice-fields', S3 = 'ghostpay.sd.key-possession';
const NOW = 1_800_000_000, AUDIENCE = 'p12-browser.example', CHALLENGE = `0x${'12'.repeat(32)}`;
const hex = (b) => `0x${bytesToHex(b)}`;

function seededRng(seed) {
  let counter = 0;
  return { getRandomValues(array) {
    const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    let off = 0;
    while (off < view.length) {
      const block = sha256(utf8ToBytes(`${seed}:${counter++}`));
      const n = Math.min(block.length, view.length - off);
      view.set(block.subarray(0, n), off); off += n;
    }
    return array;
  } };
}
const secretKey = (n) => { const k = new Uint8Array(32); k[31] = n; return k; };
const secretBox = (n) => SecretBox.copyOf(secretKey(n), { label: `t${n}` });
const pubHex = (n) => hex(secp256k1.getPublicKey(secretKey(n), true));
const signedContext = () => ({ audience: AUDIENCE, challenge: CHALLENGE, issuedAt: NOW - 5, expiresAt: NOW + 600 });

function stealthFixture(seed) {
  const rng = seededRng(seed);
  const keys = generateKeySet(rng);
  const pay = deriveStealthPayment(encodeMetaAddress(keys), rng);
  const ephemeralPublicKey = hex(pay.ephemeralPublicKey);
  const scalar = deriveStealthSecret({ schemeId: 1n, stealthAddress: pay.stealthAddress, ephemeralPublicKey, metadata: hex(pay.metadataPrefix) }, keys);
  const stealthSecret = Uint8Array.from(unsafeRevealSecret(scalar));
  const viewingSecret = Uint8Array.from(unsafeRevealSecret(keys.viewingSecret));
  return {
    chainId: 11155111,
    payee: { spendingPublicKey: hex(keys.spendingPublicKey), viewingPublicKey: hex(keys.viewingPublicKey) },
    input: () => ({
      viewingSecret: SecretBox.copyOf(viewingSecret, { label: 'view', wipeSource: false }),
      stealthSecret: SecretBox.copyOf(stealthSecret, { label: 'stealth', wipeSource: false }),
      acknowledgeSpendKeyExposureRisk: true,
      spendingPublicKey: hex(keys.spendingPublicKey), viewingPublicKey: hex(keys.viewingPublicKey),
      chainId: 11155111, txHash: hex(sha256(utf8ToBytes(`${seed}:tx`))), logIndex: 3, ephemeralPublicKey,
      context: signedContext(),
    }),
  };
}

const vctx = (statement, expectations, replay = { policy: 'reusable-evidence' }, over = {}) => ({
  statement, audience: AUDIENCE, challenge: CHALLENGE, challengeIssuedAtSec: NOW - 10, nowSec: NOW,
  maxAgeSec: 600, clockSkewSec: 0, replay, expectations, ...over,
});

function issueAll(seed) {
  const fx = stealthFixture(seed);
  const invoice = createInvoice({
    chainId: 8453, metaAddress: `st:eth:0x${bytesToHex(secp256k1.getPublicKey(secretKey(3), true))}${bytesToHex(secp256k1.getPublicKey(secretKey(4), true))}`,
    fiat: { currency: 'USD', minorUnits: '12345' }, token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    amountPolicy: { mode: 'fiat_quote' },
    quote: { source: 'chainlink:usdc-usd', timestamp: NOW, expiresAt: NOW + 600, maxSlippageBps: 50 },
    expiresAt: NOW + 3600,
    lineItems: [{ description: 'Consulting, 2 hours', quantity: '2', unitMinorUnits: '5000' }],
    tax: { rateBps: 500, minorUnits: '345' }, feePolicy: 'seller_pays', memo: 'Synthetic memo', signer: bytesToHex(secp256k1.getPublicKey(secretKey(7), true)),
  }, seededRng(`${seed}:inv`));
  return { fx, invoice };
}

async function mkEnvelopes(seed) {
  const { fx, invoice } = issueAll(seed);
  const receipt = await createStealthReceipt({ ...fx.input(), registry: new EphemeralTestReceiptIssuanceRegistry() });
  const issuer = secretBox(7);
  const issued = { invoice, ...createInvoiceFieldAttestation({ invoice, issuerSecret: issuer, holderPublicKey: pubHex(9), issuedAt: NOW - 20, expiresAt: NOW + 1200 }) };
  issuer.dispose();
  const holder = secretBox(9);
  const invoicePresentation = presentInvoiceFields({ ...issued, select: ['feePolicy', 'token'], holderSecret: holder, context: signedContext() });
  holder.dispose();
  const key = secretBox(9);
  const possession = createKeyPossession(key, signedContext());
  key.dispose();
  const expectations = {
    [S1]: { chainId: fx.chainId, payee: fx.payee, evidence: { mode: 'crypto-only' } },
    [S2]: { issuerPublicKey: pubHex(7), requiredPaths: ['feePolicy', 'token'] },
    [S3]: {},
  };
  return { envelopes: { [S1]: receipt, [S2]: invoicePresentation, [S3]: possession }, expectations };
}

const slim = (r) => ({ status: r.status, reason: r.reason ?? null, established: r.established ?? [] });
const flipHex = (s) => s.replace(/[0-9a-f]/, (c) => (c === '0' ? '1' : '0')); // first hex digit flipped

// Re-canonicalise after mutation so refusal is for the semantic reason, not just NON_CANONICAL.
function mutate(text, fn) { const o = JSON.parse(text); fn(o); return canonicalize(o); }
function firstStringLeaf(o, test) {
  const stack = [[o, null, null]];
  while (stack.length) {
    const [v, parent, key] = stack.pop();
    if (typeof v === 'string' && test(v) && key !== 'schema' && key !== 'statement' && key !== 'method') return [parent, key];
    if (v && typeof v === 'object') for (const k of Object.keys(v)) stack.push([v[k], v, k]);
  }
  return null;
}

async function run(label, seed) {
  const out = { label, userAgent: navigator.userAgent, secureContext: window.isSecureContext, seed, cases: [] };
  const rec = (name, expect, actual, extra = {}) => out.cases.push({ name, expect, actual, pass: JSON.stringify(expect) === JSON.stringify(actual.status ?? actual), ...extra });
  const { envelopes, expectations } = await mkEnvelopes(seed);
  const stmts = [S1, S2, S3];
  const digest = {};
  for (const s of stmts) {
    digest[s] = bytesToHex(sha256(utf8ToBytes(envelopes[s]))).slice(0, 16);
    const r = await verifyStatement(envelopes[s], vctx(s, expectations[s]));
    rec(`${s}: issue+verify`, 'valid', slim(r), { envelopeSha256_16: digest[s], chars: envelopes[s].length });
    // wrong context
    for (const [nm, over] of [['wrong audience', { audience: 'evil.example' }], ['wrong challenge', { challenge: `0x${'99'.repeat(32)}` }]]) {
      const w = await verifyStatement(envelopes[s], vctx(s, expectations[s], undefined, over));
      rec(`${s}: ${nm}`, 'not-valid', { status: w.status === 'valid' ? 'valid' : 'not-valid', detail: slim(w) }, { established_empty: (w.established ?? []).length === 0 });
    }
    // expired (verifier clock past expiresAt)
    const late = await verifyStatement(envelopes[s], vctx(s, expectations[s], undefined, { nowSec: NOW + 100_000 }));
    rec(`${s}: expired/stale`, 'not-valid', { status: late.status === 'valid' ? 'valid' : 'not-valid', detail: slim(late) });
    // mutated field (semantic, re-canonicalised)
    const mut = mutate(envelopes[s], (o) => { const leaf = firstStringLeaf(o.body, (v) => /^0x[0-9a-f]{16,}$/.test(v)); if (!leaf) throw new Error('no hex leaf'); leaf[0][leaf[1]] = flipHex(leaf[0][leaf[1]].slice(2)).replace(/^/, '0x'); });
    const m = await verifyStatement(mut, vctx(s, expectations[s]));
    rec(`${s}: mutated body field`, 'not-valid', { status: m.status === 'valid' ? 'valid' : 'not-valid', detail: slim(m) }, { established_empty: (m.established ?? []).length === 0, no_disclosed: !('disclosed' in m) });
    // non-canonical (whitespace) raw mutation
    const nc = await verifyStatement(` ${envelopes[s]}`, vctx(s, expectations[s]));
    rec(`${s}: non-canonical text`, 'not-valid', { status: nc.status === 'valid' ? 'valid' : 'not-valid', detail: slim(nc) });
    // unsupported version
    const ver = await verifyStatement(mutate(envelopes[s], (o) => { o.version = 999; }), vctx(s, expectations[s]));
    rec(`${s}: unsupported version`, 'unsupported', slim(ver), { reasonIs: ver.reason });
    const unk = await verifyStatement(mutate(envelopes[s], (o) => { o.statement = 'ghostpay.sd.nope'; }), vctx(s, expectations[s]));
    rec(`${s}: unknown statement`, 'unsupported', slim(unk), { reasonIs: unk.reason });
    // statement/context confusion: verify under another statement's context
    const other = stmts.find((x) => x !== s);
    const conf = await verifyStatement(envelopes[s], vctx(other, expectations[other]));
    rec(`${s}: verified as ${other}`, 'not-valid', { status: conf.status === 'valid' ? 'valid' : 'not-valid', detail: slim(conf) });
    // replay with single-use store
    const store = new MemoryReplayStore(() => NOW);
    const replay = { policy: 'single-use', store };
    const first = await verifyStatement(envelopes[s], vctx(s, expectations[s], replay));
    const second = await verifyStatement(envelopes[s], vctx(s, expectations[s], replay));
    rec(`${s}: single-use first accepted`, 'valid', slim(first));
    rec(`${s}: replay refused`, 'invalid', slim(second), { reasonIs: second.reason, established_empty: (second.established ?? []).length === 0, reason_is_REPLAYED: second.reason === 'REPLAYED' });
  }
  out.pass = out.cases.every((c) => c.pass);
  out.counts = { total: out.cases.length, pass: out.cases.filter((c) => c.pass).length };
  return out;
}

window.runSdScenarios = (label, seed) => run(label, seed);
window.__sdReady = true;
