#!/usr/bin/env node
// C5 sd-envelope: selective-disclosure envelopes/presentations (all three statements) + durable registry interleavings.
// Imports the BUILT package from P12F_SD_DIST (default .p12f-wt/831/packages/selective-disclosure/dist).
// node scripts/p12-final/fuzz/c5-sd-envelope.mjs --seed 20261209 --runs 30000 [--verify-runs 1500] [--registry-runs 10000]
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { REPO_ROOT, distInfo, distPath, gitHead, importDist, runCampaign } from '../lib/harness.mjs';
import { clone, mutateText, mutateTree, slots, stringifyWithRaw } from '../lib/jsonmut.mjs';
import { seededRandomSource, syntheticKey } from '../lib/prng.mjs';

const INVARIANTS = [
  'I1 parseEnvelope/verify never throw: every outcome is a typed result {status,reason}; issuer-side APIs throw only SelectiveDisclosureError',
  'I2 verify never returns valid for a mutated artifact: valid only if the text is byte-identical to the original canonical envelope',
  'I3 unsupported versions / unknown statements / method mismatch are rejected (never ok, never valid)',
  'I4 parseEnvelope accepts only canonical text (accepted => canonicalize(parse(text)) === text) and fixed statement/version/method triple',
  'I5 high-s / flipped-v signature twins in S1/S2/S3 artifacts are never valid',
  'I6 registry: for one (namespace,address) a key is never both issued and export-reserved (never `recorded` for both kinds), across two instances, reloads, faults, lost acks and lying stores',
  'I7 registry: a granted mark is persisted exactly as that kind; refusals only when the opposite kind is persisted; stored values are only the two v1 labels',
  'I8 createStealthReceipt vs reserveStealthKeyExport racing on a durable registry: at most one of them succeeds per address',
  'I1-liveness issuer-side calls given inputs this harness knows to be valid (FIX.kp + FIX.context; FIX.created + FIX.holder + select [memo]; acknowledged receipt with a fresh ephemeral registry and unmodified input) must succeed',
  'I7-liveness registry, fault-free sequences (no injected store faults): every markIssued/markExported resolves (never throws), and resolves `recorded` exactly when the persisted value is of the requested kind, otherwise the opposite-kind refusal',
  'I8-liveness receipt-vs-export race, fault-free: exactly one of them wins and the other is refused with RECEIPT_BLOCKED / EXPORT_BLOCKED (never neither, never another error)',
];

const SD_DIST = resolve(process.env.P12F_SD_DIST ?? `${REPO_ROOT}/.p12f-wt/831/packages/selective-disclosure/dist`);
if (!existsSync(`${SD_DIST}/index.js`)) throw new Error(`selective-disclosure dist not found at ${SD_DIST} (set P12F_SD_DIST)`);
const SD_REPO = resolve(SD_DIST, '../../..');
const sd = await importDist(`${SD_DIST}/index.js`);
const stealthMod = await importDist(`${SD_DIST}/statements/stealthReceipt.js`);
const invMod = await importDist(`${SD_DIST}/statements/invoiceFields.js`);
const { DEFAULT_STATEMENTS, createVerifier, parseEnvelope, SelectiveDisclosureError, STATEMENT_IDS, createKeyPossession, presentInvoiceFields, DurableReceiptIssuanceRegistry, reserveStealthKeyExport, createStealthReceipt } = sd;
const { buildStealthReceiptWithAux } = stealthMod;
const { createInvoiceFieldAttestationWithRng } = invMod;
const { SecretBox } = await importDist(distPath('packages/secret-box/dist/index.js'));
const core = await importDist(distPath('packages/core-crypto/dist/index.js'));
const inv = await importDist(distPath('packages/invoice-schema/dist/index.js'));
const { canonicalize } = inv;

const NOW = 1_800_000_000;
const AUDIENCE = 'verifier.example';
const CHALLENGE = `0x${'ab'.repeat(32)}`;
const N = secp256k1.Point.CURVE().n;
const modules = new Map(DEFAULT_STATEMENTS.map((m) => [m.id, m]));
const verify = createVerifier(DEFAULT_STATEMENTS);
const hex = (b) => `0x${bytesToHex(b)}`;
const key32 = (n) => { const k = new Uint8Array(32); k[31] = n; return k; };
const pub = (n) => bytesToHex(secp256k1.getPublicKey(key32(n), true));

function makeFixtures(seed) {
  const rng = seededRandomSource(`c5-${seed}`);
  const context = { audience: AUDIENCE, challenge: CHALLENGE, issuedAt: NOW - 10, expiresAt: NOW + 600 };
  // S1: ERC-5564 scheme-1 payment
  const keys = core.generateKeySet(rng);
  const meta = core.encodeMetaAddress(keys);
  const pay = core.deriveStealthPayment(meta, rng);
  const ephemeralPublicKey = hex(pay.ephemeralPublicKey);
  const metadata = hex(pay.metadataPrefix);
  const secretScalar = core.deriveStealthSecret({ schemeId: 1n, stealthAddress: pay.stealthAddress, ephemeralPublicKey, metadata }, keys);
  const stealthSecret = Uint8Array.from(core.unsafeRevealSecret(secretScalar));
  const viewingSecret = Uint8Array.from(core.unsafeRevealSecret(keys.viewingSecret));
  const s1Input = {
    viewingSecret: SecretBox.copyOf(viewingSecret, { label: 'view', wipeSource: false }),
    stealthSecret: SecretBox.copyOf(stealthSecret, { label: 'stealth', wipeSource: false }),
    spendingPublicKey: hex(keys.spendingPublicKey), viewingPublicKey: hex(keys.viewingPublicKey),
    chainId: 11155111, txHash: hex(sha256(utf8ToBytes(`${seed}:tx`))), logIndex: 3, ephemeralPublicKey, context,
  };
  const s1 = buildStealthReceiptWithAux(s1Input, sha256(utf8ToBytes(`${seed}:aux`)));
  // S2: invoice field attestation + presentation
  const invoice = inv.createInvoice({
    chainId: 8453, metaAddress: `st:eth:0x${pub(3)}${pub(4)}`, fiat: { currency: 'USD', minorUnits: '12345' }, token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    amountPolicy: { mode: 'fiat_quote' }, quote: { source: 'chainlink:usdc-usd', timestamp: NOW, expiresAt: NOW + 600, maxSlippageBps: 50 }, expiresAt: NOW + 3600,
    lineItems: [{ description: 'Consulting, 2 hours', quantity: '2', unitMinorUnits: '5000' }, { description: 'Caf\u00e9 \u2014 \u00e9tat des lieux', quantity: '1', unitMinorUnits: '2000' }],
    tax: { rateBps: 500, minorUnits: '345' }, feePolicy: 'seller_pays', memo: 'Thanks! Ref #42', signer: pub(7),
  }, seededRandomSource(`c5-inv-${seed}`));
  const issuer = SecretBox.copyOf(key32(21), { label: 'issuer' });
  const holder = SecretBox.copyOf(key32(22), { label: 'holder' });
  const created = createInvoiceFieldAttestationWithRng({ issuerSecret: issuer, holderPublicKey: `0x${pub(22)}`, invoice, issuedAt: NOW - 100, expiresAt: NOW + 86_400, rng: seededRandomSource(`c5-att-${seed}`) });
  const present = (select) => presentInvoiceFields({ attestation: created.attestation, openings: created.openings, select, holderSecret: holder, context });
  const s2 = present(['fiat.currency', 'chainId', 'lineItems[1].description']);
  const s2b = present(['memo']);
  // S3: key possession
  const kp = SecretBox.copyOf(Uint8Array.from(Buffer.from('4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318', 'hex')), { label: 'kp', wipeSource: false });
  const s3 = createKeyPossession(kp, context);
  return {
    context, s1, s1Input, stealthAddress: s1.stealthAddress, kp, issuer, holder, created, present,
    envelopes: { [STATEMENT_IDS[0]]: s1.envelope, [STATEMENT_IDS[1]]: s2, [STATEMENT_IDS[2]]: s3, 's2-memo': s2b },
    expect: {
      [STATEMENT_IDS[0]]: { chainId: 11155111, payee: { spendingPublicKey: s1Input.spendingPublicKey, viewingPublicKey: s1Input.viewingPublicKey }, evidence: { mode: 'crypto-only' } },
      [STATEMENT_IDS[1]]: { issuerPublicKey: `0x${pub(21)}` },
      [STATEMENT_IDS[2]]: {},
    },
  };
}
const verifyCtx = (statement, expectations) => ({ statement, audience: AUDIENCE, challenge: CHALLENGE, challengeIssuedAtSec: NOW - 60, nowSec: NOW, maxAgeSec: 3600, replay: { policy: 'reusable-evidence' }, expectations });
const stmtOf = (label) => (label === 's2-memo' ? STATEMENT_IDS[1] : label);

/** High-s / v-flip twin of a signature-looking hex leaf, or undefined. */
function twin(value) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]+$/.test(value)) return undefined;
  const h = value.slice(2);
  if (h.length === 130) { const s = BigInt(`0x${h.slice(64, 128)}`); const v = h.slice(128); return `0x${h.slice(0, 64)}${(N - s).toString(16).padStart(64, '0')}${v === '1b' ? '1c' : '1b'}`; }
  if (h.length === 128) { const s = BigInt(`0x${h.slice(64)}`); return `0x${h.slice(0, 64)}${(N - s).toString(16).padStart(64, '0')}`; }
  return undefined;
}

/** Mutates an envelope text; optionally re-canonicalises so deeper (post-NON_CANONICAL) layers are exercised. */
function mutateEnvelope(r, text, { recanon }) {
  const orig = JSON.parse(text);
  const choice = r.weighted([[60, 'tree'], [14, 'text'], [8, 'twin'], [8, 'envelope-field'], [10, 'swap-body']]);
  let out; let kind = choice;
  if (choice === 'text') { const m = mutateText(r, text); return { text: m.text, kind: `text:${m.kind}` }; }
  if (choice === 'twin') {
    const root = clone(orig); const sigs = slots(root).filter((s) => twin(s.value) !== undefined);
    if (sigs.length === 0) return { text, kind: 'twin-none' };
    const s = r.pick(sigs); s.parent[s.key] = twin(s.value); out = root; kind = 'twin';
  } else if (choice === 'envelope-field') {
    const root = clone(orig); const f = r.pick(['schema', 'statement', 'version', 'method', 'extra']);
    if (f === 'version') root.version = r.pick([0, 2, 3, 1.5, -1, '1', null, 2 ** 53, 255, [1], { v: 1 }]);
    else if (f === 'statement') root.statement = r.pick(['ghostpay.sd.stealth-receipt', 'ghostpay.sd.invoice-fields', 'ghostpay.sd.key-possession', 'ghostpay.sd.unknown', '', 5, null, 'GHOSTPAY.SD.KEY-POSSESSION']);
    else if (f === 'method') root.method = r.pick(['sigma-dleq+signature', 'salted-commitment+signature', 'signature', 'none', '', null]);
    else if (f === 'schema') root.schema = r.pick(['ghostpay.sd.envelope/v2', 'ghostpay.sd.envelope/v0', '', null]);
    else root[r.pick(['x', 'proof', '__proto__x'])] = r.pick([1, 'a', null, {}]);
    out = root; kind = `envelope-field:${f}`;
  } else if (choice === 'swap-body') {
    const root = clone(orig); const other = clone(JSON.parse(r.pick(Object.values(FIX.envelopes))));
    if (r.chance(0.5)) root.body = other.body; else { const k = r.pick(Object.keys(other.body)); root.body[k] = other.body[k]; }
    out = root; kind = 'swap-body';
  } else {
    const m = mutateTree(r, orig); if (!recanon) return { text: m.text, kind: `tree:${m.kind}` };
    try { out = JSON.parse(m.text.replace(/\bNaN\b|\bInfinity\b/g, 'null')); kind = `tree:${m.kind}`; } catch { return { text: m.text, kind: `tree:${m.kind}` }; }
  }
  if (recanon) { try { return { text: canonicalize(out), kind: `${kind}+canon` }; } catch { /* fall through */ } }
  return { text: stringifyWithRaw(out), kind };
}

let FIX;

await runCampaign({
  campaign: 'c5-sd-envelope',
  invariants: INVARIANTS,
  defaults: { runs: 30000, maxMs: 9 * 60 * 1000, extraArgs: ['--verify-runs', '--registry-runs', '--race-runs'] },
  async body(ctx) {
    FIX = makeFixtures(ctx.seed);
    const labels = [STATEMENT_IDS[0], STATEMENT_IDS[1], STATEMENT_IDS[2], 's2-memo'];
    const rng = ctx.rng('main');
    const arg = (name, def) => ctx.extra[name] ?? def;
    const verifyRuns = arg('--verify-runs', 1500);
    const registryRuns = arg('--registry-runs', 10000);
    const realRaceRuns = arg('--race-runs', 400);

    const KNOWN_VALID = new Map(); for (const l of labels) { const st = stmtOf(l); if (!KNOWN_VALID.has(st)) KNOWN_VALID.set(st, new Set()); KNOWN_VALID.get(st).add(FIX.envelopes[l]); }
    // Baseline sanity: originals verify as valid.
    for (const l of labels) {
      const res = await verify(FIX.envelopes[l], verifyCtx(stmtOf(l), FIX.expect[stmtOf(l)]));
      if (res.status !== 'valid') ctx.fail('HARNESS', `baseline ${l} not valid: ${res.status}/${res.reason}`);
      ctx.count('baseline-valid');
    }

    // ---------------------------------------------------------------- A: lightweight parse cases
    for (let i = 0; i < ctx.runs; i++) {
      if ((i & 255) === 0 && ctx.timeUp()) break;
      const r = rng.child(`parse${i}`);
      const label = r.pick(labels); const original = FIX.envelopes[label];
      const { text, kind } = mutateEnvelope(r, original, { recanon: r.chance(0.7) });
      ctx.tick(); ctx.count('parse'); ctx.count(text === original ? `parse-unchanged:${kind}` : 'parse-effective');
      let res;
      try { res = parseEnvelope(text, modules); } catch (e) { ctx.fail('I1', `parseEnvelope threw ${e?.name}: ${e?.message}`, `${kind}: ${text.slice(0, 200)}`, i); continue; }
      if (typeof res !== 'object' || res === null || typeof res.ok !== 'boolean') { ctx.fail('I1', 'parseEnvelope returned malformed result', undefined, i); continue; }
      if (!res.ok) { ctx.count(`parse-reject:${res.reason}`); if (!['invalid', 'unsupported'].includes(res.status)) ctx.fail('I1', `bad status ${res.status}`, undefined, i); }
      else {
        ctx.count('parse-accept');
        let canonOk = false; try { canonOk = canonicalize(JSON.parse(text)) === text; } catch { canonOk = false; }
        if (!canonOk) ctx.fail('I4', 'parseEnvelope accepted non-canonical text', text.slice(0, 200), i);
        const m = modules.get(res.env.statement);
        if (m === undefined || res.env.version !== m.version || res.env.method !== m.method) ctx.fail('I4', 'accepted envelope with wrong statement/version/method triple', { statement: res.env.statement, version: res.env.version }, i);
      }
      if (kind.startsWith('envelope-field:version') && res.ok) ctx.fail('I3', 'unsupported version accepted', text.slice(0, 200), i);
    }

    // ---------------------------------------------------------------- B: full verify cases
    let verified = 0;
    for (let i = 0; i < verifyRuns && !ctx.timeUp(); i++) {
      const r = rng.child(`verify${i}`);
      const label = r.pick(labels); const stmt = stmtOf(label); const original = FIX.envelopes[label];
      const { text, kind } = mutateEnvelope(r, original, { recanon: r.chance(0.8) });
      ctx.tick(); ctx.count('verify'); verified++; ctx.count(text === original ? `verify-unchanged:${kind}` : 'verify-effective');
      let res;
      try { res = await verify(text, verifyCtx(stmt, FIX.expect[stmt])); } catch (e) { ctx.fail('I1', `verify threw ${e?.name}: ${e?.message}`, `${kind}: ${text.slice(0, 200)}`, i); continue; }
      ctx.count(`verify-status:${res.status}`);
      if (res.status === 'valid' && text !== original && !(KNOWN_VALID.get(stmt) ?? new Set()).has(text)) ctx.fail(kind.startsWith('twin') ? 'I5' : 'I2', `mutated artifact verified valid (${kind})`, text.slice(0, 400), i);
      if (kind.startsWith('envelope-field:version') && !['unsupported', 'invalid'].includes(res.status)) ctx.fail('I3', `mutated version gave ${res.status}`, text.slice(0, 200), i);
      if (res.status === 'valid' && res.disclosed === undefined) ctx.fail('I1', 'valid result without disclosed values', undefined, i);
      if (res.status !== 'valid' && (res.established.length !== 0 || res.disclosed !== undefined)) ctx.fail('I2', 'non-valid result leaks established/disclosed', { status: res.status, established: res.established }, i);
    }
    // Wrong-statement routing: every envelope against every other statement's context must not be valid.
    for (const l of labels) for (const other of STATEMENT_IDS) {
      if (stmtOf(l) === other) continue; ctx.tick(); ctx.count('verify-cross-statement');
      const res = await verify(FIX.envelopes[l], verifyCtx(other, FIX.expect[other]));
      if (res.status === 'valid') ctx.fail('I2', `envelope ${l} valid under statement ${other}`, undefined);
    }

    // ---------------------------------------------------------------- C: issuer-side bad inputs (typed errors only)
    for (let i = 0; i < 600 && !ctx.timeUp(); i++) {
      const r = rng.child(`issuer${i}`); ctx.tick(); ctx.count('issuer-bad-input');
      const badCtx = r.pick([{}, null, { ...FIX.context, audience: '' }, { ...FIX.context, audience: 'a'.repeat(200) }, { ...FIX.context, challenge: '0x12' }, { ...FIX.context, issuedAt: -1 }, { ...FIX.context, expiresAt: FIX.context.issuedAt }, { ...FIX.context, expiresAt: 2 ** 53 }, { ...FIX.context, issuedAt: 1.5 }, { ...FIX.context, extra: 1 }, 'x', [], { ...FIX.context, audience: '\u00e9' }]);
      const secret = r.pick([FIX.kp, SecretBox.copyOf(new Uint8Array(32), { label: 'zero', wipeSource: false }), SecretBox.copyOf(new Uint8Array(31).fill(1), { label: 'short', wipeSource: false }), SecretBox.copyOf(Uint8Array.from(Buffer.from('ff'.repeat(32), 'hex')), { label: 'big', wipeSource: false }), {}, null, undefined, 'x']);
      const useCtx = r.chance(0.3) ? FIX.context : badCtx;
      // createKeyPossession: the only input known to be valid is FIX.kp with FIX.context.
      const kpValid = secret === FIX.kp && useCtx === FIX.context;
      try { const out = createKeyPossession(secret, useCtx); if (kpValid) { void out; ctx.count('keypossession-ok-valid-inputs'); } else { ctx.count('keypossession-ok-unknown-inputs'); ctx.fail('I1', 'createKeyPossession accepted bad input', { ctx: useCtx, secretKind: typeof secret }, i); } }
      catch (e) { if (!(e instanceof SelectiveDisclosureError)) ctx.fail('I1', `createKeyPossession threw ${e?.name}: ${e?.message}`, undefined, i); else if (kpValid) ctx.fail('I1-liveness', `createKeyPossession refused valid inputs (${e.code})`, undefined, i); }
      // presentInvoiceFields: valid only for the real attestation/openings, select ['memo'], the real holder key and the fixture context.
      const pAtt = r.pick([FIX.created.attestation, {}, null, { payload: {}, signature: '0x' }]);
      const pOpen = r.pick([FIX.created.openings, [], null, [{}]]);
      const pSel = r.pick([['memo'], [], ['nope'], ['memo', 'memo'], 'memo', null, Array(70).fill('memo')]);
      const pHold = r.pick([FIX.holder, FIX.kp, null]);
      const pCtx = r.pick([FIX.context, badCtx]);
      const presentValid = pAtt === FIX.created.attestation && pOpen === FIX.created.openings && Array.isArray(pSel) && pSel.length === 1 && pSel[0] === 'memo' && pHold === FIX.holder && pCtx === FIX.context;
      try { presentInvoiceFields({ attestation: pAtt, openings: pOpen, select: pSel, holderSecret: pHold, context: pCtx }); ctx.count(presentValid ? 'present-ok-valid-inputs' : 'present-ok-other-inputs'); }
      catch (e) { if (!(e instanceof SelectiveDisclosureError)) ctx.fail('I1', `presentInvoiceFields threw ${e?.name}: ${e?.message}`, undefined, i); else if (presentValid) ctx.fail('I1-liveness', `presentInvoiceFields refused valid inputs (${e.code})`, undefined, i); }
      // createStealthReceipt: valid only with acknowledge === true, a fresh ephemeral registry and no input override.
      const ack = r.pick([true, false, 'yes', undefined]);
      const regChoice = r.pick([new sd.EphemeralTestReceiptIssuanceRegistry(), null, {}, { markIssued: () => 'x' }, { markIssued: async () => { throw new Error('x'); } }]);
      const over = r.pick([{}, { aux: 1 }, { rng: 1 }, { chainId: 0 }, { logIndex: -1 }, { txHash: '0x1' }, { context: badCtx }]);
      const receiptValid = ack === true && regChoice instanceof sd.EphemeralTestReceiptIssuanceRegistry && Object.keys(over).length === 0;
      try { await createStealthReceipt({ ...FIX.s1Input, acknowledgeSpendKeyExposureRisk: ack, registry: regChoice, ...over }); ctx.count(receiptValid ? 'receipt-ok-valid-inputs' : 'receipt-ok-other-inputs'); }
      catch (e) { if (!(e instanceof SelectiveDisclosureError)) ctx.fail('I1', `createStealthReceipt threw ${e?.name}: ${e?.message}`, undefined, i); else if (receiptValid) ctx.fail('I1-liveness', `createStealthReceipt refused valid inputs (${e.code})`, undefined, i); }
    }

    // ---------------------------------------------------------------- D: durable registry interleavings
    const KEYS_LABEL = { issued: 'v1:issued', exported: 'v1:exported' };
    const ADDRS = ['0x1111111111111111111111111111111111111111', '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD', '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd', '0x00000000000000000000000000000000000000ff'];
    class AtomicStore {
      constructor(r) { this.data = new Map(); this.faults = []; this.r = r; }
      async tick() { for (let k = this.r.int(4); k > 0; k--) await Promise.resolve(); }
      async get(key) { const f = this.faults.shift() ?? 'none'; await this.tick(); if (f === 'throw-before' || f === 'throw-after') throw new Error('boom'); if (f === 'garbage-read') return 'v9:garbage'; return this.data.get(key) ?? null; }
      async compareAndSwap(key, expected, next) {
        const f = this.faults.shift() ?? 'none'; await this.tick();
        if (f === 'throw-before') throw new Error('quota'); if (f === 'bad-cas-type') return 'yes';
        const cur = this.data.get(key) ?? null; const won = cur === expected; // one synchronous step: atomic
        if (won && f !== 'drop-write') this.data.set(key, next);
        if (f === 'throw-after') throw new Error('lost ack');
        return won;
      }
    }
    const FAULTS = ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'throw-before', 'throw-after', 'drop-write', 'garbage-read', 'bad-cas-type'];
    let regOps = 0;
    for (let i = 0; i < registryRuns && !ctx.timeUp(); i++) {
      const r = rng.child(`reg${i}`); ctx.tick(); ctx.count('registry-sequence');
      const store = new AtomicStore(r); const ns = r.pick(['acct-a', 'vault-seed-1']);
      const faulty = r.chance(0.35);
      const mk = () => new DurableReceiptIssuanceRegistry(store, ns);
      let insts = [mk(), mk()];
      const keyOf = (a) => insts[0].storageKey(a);
      const granted = new Map();
      const waves = r.range(1, 5);
      for (let w = 0; w < waves; w++) {
        if (r.chance(0.15)) insts = [mk(), mk()]; // reload both tabs
        store.faults = faulty ? Array.from({ length: 8 }, () => r.pick(FAULTS)) : [];
        const calls = Array.from({ length: r.range(1, 4) }, () => {
          const a = r.pick(ADDRS); const kind = r.chance(0.5) ? 'issued' : 'exported'; const inst = r.pick(insts);
          regOps++;
          const p = (kind === 'issued' ? inst.markIssued(a) : inst.markExported(a)).catch((e) => (e instanceof SelectiveDisclosureError ? `threw:${e.code}` : `UNTYPED:${e?.name}`));
          return { a, kind, p };
        });
        const results = await Promise.all(calls.map((c) => c.p)); store.faults = [];
        calls.forEach((c, idx) => {
          const k = keyOf(c.a); const res = results[idx]; const other = c.kind === 'issued' ? 'exported' : 'issued';
          if (typeof res === 'string' && res.startsWith('UNTYPED')) { ctx.fail('I1', `registry threw untyped ${res}`, undefined, i); return; }
          if (!faulty) {
            // Fault-free sequence: no store fault is ever injected, so the registry must resolve, and the outcome is determined by the persisted value.
            const persisted = store.data.get(k); ctx.count('registry-faultfree-calls');
            if (typeof res === 'string' && res.startsWith('threw:')) ctx.fail('I7-liveness', `fault-free ${c.kind} mark threw ${res}`, { seq: i, addr: c.a }, i);
            else if (persisted === KEYS_LABEL[c.kind] && res !== 'recorded') ctx.fail('I7-liveness', `fault-free ${c.kind} mark resolved ${String(res)} although ${c.kind} is persisted`, { seq: i, addr: c.a }, i);
            else if (persisted === KEYS_LABEL[other] && res !== (c.kind === 'issued' ? 'already-exported' : 'already-issued')) ctx.fail('I7-liveness', `fault-free ${c.kind} mark resolved ${String(res)} although ${other} is persisted`, { seq: i, addr: c.a }, i);
            else if (persisted === undefined) ctx.fail('I7-liveness', `fault-free ${c.kind} mark resolved ${String(res)} but nothing is persisted`, { seq: i, addr: c.a }, i);
          }
          if (res === 'recorded') {
            const set = granted.get(k) ?? new Set(); set.add(c.kind); granted.set(k, set);
            if (set.size > 1) ctx.fail('I6', `both kinds recorded for ${k}`, { seq: i, addr: c.a }, i);
            if (store.data.get(k) !== KEYS_LABEL[c.kind]) ctx.fail('I7', `recorded ${c.kind} but store holds ${String(store.data.get(k))}`, undefined, i);
          } else if (res === 'already-exported' || res === 'already-issued') {
            const refusedKind = res === 'already-exported' ? 'exported' : 'issued';
            if (refusedKind !== other || store.data.get(k) !== KEYS_LABEL[other]) ctx.fail('I7', `refusal ${res} not backed by persisted ${other}`, undefined, i);
          } else if (!String(res).startsWith('threw:')) ctx.fail('I1', `unexpected registry result ${String(res)}`, undefined, i);
        });
        for (const [k, v] of store.data) {
          if (v !== KEYS_LABEL.issued && v !== KEYS_LABEL.exported) ctx.fail('I7', `foreign value ${String(v)} at ${k}`, undefined, i);
          if (!/^ghostpay\/sd\/receipt-registry\/v1\/[0-9a-f]{64}$/.test(k)) ctx.fail('I7', `unexpected store key ${k}`, undefined, i);
        }
        for (const [k, set] of granted) if (store.data.get(k) !== KEYS_LABEL[[...set][0]]) ctx.fail('I7', 'granted mark vanished or changed', k, i);
      }
    }
    ctx.count('registry-ops', regOps);

    // ---------------------------------------------------------------- E: real createStealthReceipt vs reserveStealthKeyExport race
    for (let i = 0; i < realRaceRuns && !ctx.timeUp(); i++) {
      const r = rng.child(`race${i}`); ctx.tick(); ctx.count('receipt-vs-export-race');
      const store = new AtomicStore(r); store.faults = r.chance(0.4) ? Array.from({ length: 6 }, () => r.pick(FAULTS)) : [];
      const faultFree = store.faults.every((f) => f === 'none'); ctx.count(faultFree ? 'race-faultfree' : 'race-faulted');
      const A = new DurableReceiptIssuanceRegistry(store, 'race-ns'); const B = new DurableReceiptIssuanceRegistry(store, 'race-ns');
      const addr = r.pick([FIX.stealthAddress, FIX.stealthAddress.toUpperCase().replace('0X', '0x')]);
      const ops = [
        createStealthReceipt({ ...FIX.s1Input, acknowledgeSpendKeyExposureRisk: true, registry: A }).then(() => 'receipt', (e) => (e instanceof SelectiveDisclosureError ? `rfail:${e.code}` : `UNTYPED:${e?.name}:${e?.message}`)),
        reserveStealthKeyExport(B, { stealthAddress: addr }).then(() => 'export', (e) => (e instanceof SelectiveDisclosureError ? `efail:${e.code}` : `UNTYPED:${e?.name}:${e?.message}`)),
      ];
      if (r.chance(0.5)) ops.reverse();
      const out = await Promise.all(ops); store.faults = [];
      for (const o of out) if (o.startsWith('UNTYPED')) ctx.fail('I1', `race raised untyped error ${o}`, undefined, i);
      ctx.count(`race:${out.filter((o) => o === 'receipt' || o === 'export').sort().join('+') || 'neither'}`);
      if (faultFree) {
        // Exactly one winner; the loser is refused with the *_BLOCKED code (never `neither`, never another error).
        const winners = out.filter((o) => o === 'receipt' || o === 'export');
        const loser = out.find((o) => o !== 'receipt' && o !== 'export');
        const okLoser = winners[0] === 'receipt' ? loser === 'efail:EXPORT_BLOCKED' : loser === 'rfail:RECEIPT_BLOCKED';
        if (winners.length !== 1 || !okLoser) ctx.fail('I8-liveness', `fault-free race did not produce exactly one winner with a *_BLOCKED loser: ${out.join(' | ')}`, { out }, i);
      }
      if (out.includes('receipt') && out.includes('export')) ctx.fail('I8', 'both a receipt was issued and the key export was reserved for one address', { out }, i);
      const stored = [...store.data.values()];
      if (out.includes('receipt') && !stored.includes('v1:issued')) ctx.fail('I8', 'receipt issued but registry holds no issued mark', { stored }, i);
      if (out.includes('export') && !stored.includes('v1:exported')) ctx.fail('I8', 'export reserved but registry holds no exported mark', { stored }, i);
    }
    const sdIndex = `${SD_DIST}/index.js`;
    return { sd_dist: SD_DIST.replace(REPO_ROOT, '<repo>'), sd_dist_repo_head_sha: gitHead(SD_REPO), sd_dist_build_mtime: statSync(sdIndex).mtime.toISOString(), sd_dist_index: distInfo(sdIndex), verify_cases: verified, registry_sequences_requested: registryRuns, registry_ops: regOps, fixtures: Object.keys(FIX.envelopes) };
  },
});
