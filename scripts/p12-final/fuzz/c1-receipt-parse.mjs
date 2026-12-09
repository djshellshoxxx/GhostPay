#!/usr/bin/env node
// C1 receipt-parse: structure-aware fuzzing of signed receipts (invoice-schema receipts API).
// node scripts/p12-final/fuzz/c1-receipt-parse.mjs --seed 20261209 --runs 40000
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { distPath, importDist, runCampaign } from '../lib/harness.mjs';
import { clone, mutateTree, mutateText, raw, stringifyWithRaw } from '../lib/jsonmut.mjs';
import { nastyNumber, nastyString, syntheticKey } from '../lib/prng.mjs';

const INVARIANTS = [
  'I1 every mutation of a signed field (value substitution, key swap, type confusion) is rejected by verifyReceipt and parseVerifiedReceipt',
  'I2 high-s twin (s -> n - s) of a valid signature is never accepted',
  'I3 parseVerifiedReceipt/receiptJson/signReceipt/bindReceiptToInvoice throw only SignedReceiptError or InvoiceError; verifyReceipt never throws',
  'I4 canonical round trip: parseVerifiedReceipt(receiptJson(r)) deep-equals r and receiptJson is idempotent',
  'I5 any accepted mutated text/object deep-equals the original signed receipt (no forged or semantically different accept)',
  'I6 unknown, duplicate, missing, renamed or __proto__ keys are rejected',
  'I7 text over MAX_RECEIPT_JSON_BYTES is rejected with FILE_LARGE before parsing',
  'I8 random JSON documents (fast-check jsonValue) are never accepted and only raise typed errors',
];

const N = secp256k1.Point.CURVE().n;
const mod = await importDist(process.env.P12F_INVOICE_DIST ?? distPath('packages/invoice-schema/dist/index.js'));
const { signReceipt, verifyReceipt, parseVerifiedReceipt, receiptJson, bindReceiptToInvoice, SignedReceiptError, InvoiceError, MAX_RECEIPT_JSON_BYTES, parseStrictJson, canonicalize, signerPublicKeyHex } = mod;

const typed = (e) => e instanceof SignedReceiptError || e instanceof InvoiceError;
const deepEq = (a, b) => canonicalizeSafe(a) === canonicalizeSafe(b);
function canonicalizeSafe(v) { try { return canonicalize(v); } catch { return `UNCANON:${JSON.stringify(v)}`; } }
const sigHexFlipS = (sig) => { const s = BigInt(`0x${sig.slice(64)}`); return sig.slice(0, 64) + (N - s).toString(16).padStart(64, '0'); };

await runCampaign({
  campaign: 'c1-receipt-parse',
  invariants: INVARIANTS,
  defaults: { runs: 40000, maxMs: 8 * 60 * 1000 },
  async body(ctx) {
    const rng = ctx.rng('main');
    const keys = Array.from({ length: 8 }, (_, i) => syntheticKey(ctx.seed, `c1-key-${i}`));
    const pubs = keys.map((k) => signerPublicKeyHex(k));
    const mkPayload = (r) => ({
      invoiceDigest: `0x${r.hex(32)}`,
      chainId: r.pick([1, 10, 137, 8453, 11155111, 84532, r.range(1, 2 ** 31)]),
      txHash: `0x${r.hex(32)}`,
      stealthAddress: `0x${r.hex(20)}`,
      asset: r.chance(0.4) ? 'native' : `0x${r.hex(20)}`,
      amountMinorUnits: String(BigInt(`0x${r.hex(r.range(1, 32))}`) || 1n),
      issuedAt: r.range(1, 4_000_000_000),
    });
    const mkReceipt = (r) => { const ki = r.int(keys.length); return { receipt: signReceipt(mkPayload(r), keys[ki]), ki }; };

    // Pool of valid receipts (signing cost amortised); refreshed periodically.
    const pool = [];
    for (let i = 0; i < 64; i++) pool.push(mkReceipt(rng.child(`pool${i}`)));

    const guard = (id, caseIndex, input, fn) => {
      try { return fn(); } catch (e) {
        ctx.fail(id, `unexpected ${e?.name}: ${e?.message}`, input, caseIndex);
        return undefined;
      }
    };

    // Evaluate one mutated artifact. mutatedValue: object or undefined, text: string or undefined.
    const evaluate = (caseIndex, original, { value, text, mustReject, label }) => {
      // object path
      if (value !== undefined) {
        let ok;
        try { ok = verifyReceipt(value); } catch (e) { ctx.fail('I3', `verifyReceipt threw ${e?.name}: ${e?.message}`, label, caseIndex); return; }
        if (ok === true) {
          if (!deepEq(value, original)) ctx.fail(mustReject ? 'I1' : 'I5', `verifyReceipt accepted mutated object (${label})`, value, caseIndex);
          else if (mustReject) ctx.fail('I1', `mutation was a no-op but flagged mustReject (${label})`, value, caseIndex);
        }
        try { bindReceiptToInvoice(value, { invoiceDigest: original.invoiceDigest, chainId: original.chainId, asset: original.asset, amountMinorUnits: original.amountMinorUnits, invoiceSignerPublicKey: original.signerPublicKey, invoiceSignatureValid: true }); }
        catch (e) { if (!typed(e)) ctx.fail('I3', `bindReceiptToInvoice threw untyped ${e?.name}: ${e?.message}`, label, caseIndex); }
      }
      if (text !== undefined) {
        let parsed;
        try { parsed = parseVerifiedReceipt(text); } catch (e) {
          if (!typed(e)) ctx.fail('I3', `parseVerifiedReceipt threw untyped ${e?.name}: ${e?.message}`, `${label}: ${text.slice(0, 300)}`, caseIndex);
          ctx.count(`reject:${e?.code ?? e?.name}`);
          return;
        }
        ctx.count('text-accepted');
        if (!deepEq(parsed, original)) ctx.fail(mustReject ? 'I1' : 'I5', `parseVerifiedReceipt accepted semantically different text (${label})`, text, caseIndex);
        else { ctx.count('text-accepted-equal-to-original'); if (mustReject) ctx.fail('I1', `no-op mutation flagged mustReject accepted (${label})`, text, caseIndex); }
      }
    };

    const PAYLOAD_FIELDS = ['invoiceDigest', 'chainId', 'txHash', 'stealthAddress', 'asset', 'amountMinorUnits', 'issuedAt', 'signerPublicKey', 'version'];
    const substitute = (r, field, orig) => {
      const other = mkPayload(r);
      switch (field) {
        case 'signerPublicKey': { let p; do { p = pubs[r.int(pubs.length)]; } while (p === orig); return p; }
        case 'version': return r.pick([2, 0, 1.5 /* serialises as 1.5 */, '1', null]);
        case 'chainId': { let v; do { v = r.chance(0.5) ? other.chainId : r.range(1, 1000); } while (v === orig); return v; }
        case 'issuedAt': { let v; do { v = other.issuedAt; } while (v === orig); return v; }
        case 'asset': { const v = orig === 'native' ? `0x${r.hex(20)}` : r.chance(0.5) ? 'native' : `0x${r.hex(20)}`; return v; }
        case 'amountMinorUnits': return String(BigInt(orig) + BigInt(r.range(1, 1000)));
        default: return other[field];
      }
    };

    let i = 0;
    const total = ctx.runs;
    for (; i < total; i++) {
      if ((i & 255) === 0 && ctx.timeUp()) break;
      if ((i & 4095) === 0 && i > 0) { const k = i / 4096; pool[k % pool.length] = mkReceipt(rng.child(`refresh${k}`)); }
      const r = rng.child(`case${i}`);
      const { receipt: orig, ki } = pool[r.int(pool.length)];
      const origText = receiptJson(orig);
      const kind = r.weighted([[16, 'field-sub'], [8, 'sig-mut'], [5, 'highs'], [10, 'tree'], [14, 'text'], [8, 'typeconf'], [4, 'oversize'], [4, 'trunc'], [8, 'roundtrip'], [8, 'randjson'], [3, 'proto'], [2, 'objkeys']]);
      ctx.tick();
      ctx.count(kind);
      switch (kind) {
        case 'field-sub': {
          const field = r.pick(PAYLOAD_FIELDS);
          const m = clone(orig);
          m[field] = substitute(r, field, orig[field]);
          const text = stringifyWithRaw(m);
          evaluate(i, orig, { value: m, text, mustReject: true, label: `substitute ${field}` });
          // asset/chainId/txHash/invoiceDigest/signerPublicKey swap between two valid receipts keeping signature
          break;
        }
        case 'sig-mut': {
          const m = clone(orig);
          const op = r.int(6);
          if (op === 0) { const p = r.int(128); const c = '0123456789abcdef'; let ch; do { ch = c[r.int(16)]; } while (ch === orig.signature[p]); m.signature = orig.signature.slice(0, p) + ch + orig.signature.slice(p + 1); }
          else if (op === 1) m.signature = orig.signature.toUpperCase();
          else if (op === 2) m.signature = orig.signature.slice(0, 126);
          else if (op === 3) m.signature = `${orig.signature}00`;
          else if (op === 4) m.signature = r.pick(['0'.repeat(128), 'f'.repeat(128), N.toString(16).padStart(64, '0') + orig.signature.slice(64), orig.signature.slice(0, 64) + N.toString(16).padStart(64, '0'), orig.signature.slice(0, 64) + '0'.repeat(64), '0'.repeat(64) + orig.signature.slice(64)]);
          else { const others = pool.filter((p) => p.receipt.signature !== orig.signature); m.signature = others[r.int(others.length)].receipt.signature; }
          evaluate(i, orig, { value: m, text: stringifyWithRaw(m), mustReject: true, label: `signature op${op}` });
          break;
        }
        case 'highs': {
          const m = clone(orig);
          m.signature = sigHexFlipS(orig.signature);
          // Sanity: the twin is a mathematically valid ECDSA signature (non-lowS verify must accept it) so rejection is due to the lowS rule.
          const { signature: _sig, ...payloadOnly } = orig;
          const digest = mod.receiptDigest(payloadOnly);
          if (digest) {
            const twinOk = secp256k1.verify(hexToBytes(m.signature), digest, hexToBytes(orig.signerPublicKey), { prehash: false, lowS: false });
            if (!twinOk) ctx.fail('HARNESS', 'high-s twin is not a valid non-lowS signature (harness bug)', m, i);
            ctx.count('highs-twin-valid-under-lowS-false');
          }
          if (verifyReceipt(m)) ctx.fail('I2', 'verifyReceipt accepted a high-s twin', m, i);
          evaluate(i, orig, { value: m, text: stringifyWithRaw(m), mustReject: true, label: 'high-s twin' });
          // a signing round trip always yields low-s
          if (BigInt(`0x${orig.signature.slice(64)}`) > N / 2n) ctx.fail('I2', 'signReceipt produced a high-s signature', orig, i);
          break;
        }
        case 'tree': {
          const { text, kind: mk, changed } = mutateTree(r, orig);
          ctx.count(`tree:${mk}`); ctx.count(changed ? 'tree-mutation-effective' : 'tree-mutation-unchanged');
          let parsedOk = true; let obj;
          try { obj = JSON.parse(text.replace(/\bNaN\b|\bInfinity\b/g, 'null')); } catch { parsedOk = false; }
          evaluate(i, orig, { text, value: parsedOk ? obj : undefined, mustReject: false, label: `tree ${mk}` });
          break;
        }
        case 'text': {
          let t = origText; const rounds = r.range(1, 3);
          for (let k = 0; k < rounds; k++) t = mutateText(r, t).text;
          evaluate(i, orig, { text: t, mustReject: false, label: 'text mutation' });
          break;
        }
        case 'typeconf': {
          const m = clone(orig);
          const f = r.pick(PAYLOAD_FIELDS.concat(['signature']));
          const confs = [() => nastyString(r), () => nastyNumber(r), () => null, () => [orig[f]], () => ({ v: orig[f] }), () => true, () => raw(r.pick(['1.0', '01', '1e5', '-0', '9007199254740993'])), () => (typeof orig[f] === 'number' ? String(orig[f]) : Number.parseInt(String(orig[f]).slice(2, 8), 16) || 0)];
          m[f] = r.pick(confs)();
          if (JSON.stringify(m[f]) === JSON.stringify(orig[f])) { m[f] = [null]; }
          const text = stringifyWithRaw(m, undefined).replace(/\bNaN\b/g, 'null');
          // Object-level too (values JSON cannot express)
          const objectLevel = { ...orig, [f]: r.pick([undefined, NaN, Infinity, -0, 10n, Symbol('x'), () => 1, new Date(0), new Uint8Array(3), Object.create(null)]) };
          evaluate(i, orig, { value: objectLevel, mustReject: true, label: `object-level type confusion ${f}` });
          let obj; try { obj = JSON.parse(text); } catch { obj = undefined; }
          evaluate(i, orig, { text, value: obj, mustReject: obj !== undefined && JSON.stringify(obj[f]) !== JSON.stringify(orig[f]), label: `type confusion ${f}` });
          break;
        }
        case 'oversize': {
          const m = clone(orig);
          const f = r.pick(['asset', 'amountMinorUnits', 'txHash', 'signature', 'extra']);
          const big = 'a'.repeat(r.pick([100, 70, 5000, MAX_RECEIPT_JSON_BYTES, MAX_RECEIPT_JSON_BYTES + 1, 300000]));
          m[f] = r.chance(0.5) ? big : `0x${big}`;
          const text = JSON.stringify(m);
          if (text.length > MAX_RECEIPT_JSON_BYTES) {
            try { parseVerifiedReceipt(text); ctx.fail('I7', 'oversize receipt accepted', text.slice(0, 100), i); } catch (e) { if (!(e instanceof SignedReceiptError) || e.code !== 'FILE_LARGE') ctx.fail('I7', `oversize text raised ${e?.name}/${e?.code}, expected FILE_LARGE`, text.slice(0, 100), i); }
          } else evaluate(i, orig, { text, value: m, mustReject: true, label: `oversize ${f}` });
          // multibyte padding: byte length > char length
          const mb = `${origText.slice(0, -1)},"pad":"${'\u00e9'.repeat(Math.ceil(MAX_RECEIPT_JSON_BYTES / 2))}"}`;
          try { parseVerifiedReceipt(mb); ctx.fail('I7', 'multibyte-oversize accepted', undefined, i); } catch (e) { if (!(e instanceof SignedReceiptError) || e.code !== 'FILE_LARGE') ctx.fail('I7', `multibyte oversize raised ${e?.name}/${e?.code}`, undefined, i); }
          break;
        }
        case 'trunc': {
          const cut = r.int(origText.length);
          const t = r.chance(0.5) ? origText.slice(0, cut) : origText.slice(cut);
          evaluate(i, orig, { text: t, mustReject: false, label: `truncation@${cut}` });
          break;
        }
        case 'roundtrip': {
          // fresh sign/verify/export/parse cycle with a new payload and key
          const rr = r.child('rt'); const fresh = signReceipt(mkPayload(rr), keys[rr.int(keys.length)]);
          guard('I4', i, fresh, () => {
            if (!verifyReceipt(fresh)) ctx.fail('I4', 'freshly signed receipt does not verify', fresh, i);
            const t = receiptJson(fresh);
            const back = parseVerifiedReceipt(t);
            if (!deepEq(back, fresh)) ctx.fail('I4', 'parse(receiptJson(r)) != r', t, i);
            if (receiptJson(back) !== t) ctx.fail('I4', 'receiptJson not idempotent', t, i);
            if (t !== canonicalize(parseStrictJson(t))) ctx.fail('I4', 'export is not canonical', t, i);
            // whitespace/pretty form must also verify and map to the same value
            const pretty = JSON.stringify(fresh, null, 2);
            if (!deepEq(parseVerifiedReceipt(pretty), fresh)) ctx.fail('I4', 'pretty-printed form changed value', pretty, i);
          });
          break;
        }
        case 'randjson': {
          const doc = fc.sample(fc.jsonValue({ maxDepth: 4 }), { seed: r.int(2 ** 31), numRuns: 1 })[0];
          const text = JSON.stringify(doc);
          const dec = r.chance(0.3) ? JSON.stringify(r.pick(['', 'null', '[]', '{}', '0', '"x"'])) : text;
          const ok = (() => { try { parseVerifiedReceipt(dec); return true; } catch (e) { if (!typed(e)) ctx.fail('I3', `random json raised untyped ${e?.name}: ${e?.message}`, dec, i); return false; } })();
          if (ok) ctx.fail('I8', 'random JSON accepted as verified receipt', dec, i);
          if (verifyReceipt(doc)) ctx.fail('I8', 'verifyReceipt accepted random JSON', dec, i);
          // random raw strings
          const junk = String.fromCharCode(...Array.from({ length: r.range(0, 40) }, () => r.int(0x2fff)));
          try { parseVerifiedReceipt(junk); ctx.fail('I8', 'random string accepted', junk, i); } catch (e) { if (!typed(e)) ctx.fail('I3', `random string raised untyped ${e?.name}`, junk, i); }
          break;
        }
        case 'proto': {
          const t = r.pick([
            `{"__proto__":{"x":1},${origText.slice(1)}`, `{"constructor":1,${origText.slice(1)}`, `{"prototype":1,${origText.slice(1)}`,
            origText.replace('"version":1', '"__proto__":1,"version":1'),
          ]);
          try { parseVerifiedReceipt(t); ctx.fail('I6', 'prototype-key text accepted', t.slice(0, 200), i); } catch (e) { if (!typed(e)) ctx.fail('I3', `proto text raised untyped ${e?.name}`, t.slice(0, 200), i); }
          const o = JSON.parse(JSON.stringify(orig)); Object.defineProperty(o, '__proto__', { value: 1, enumerable: true, configurable: true, writable: true });
          if (verifyReceipt(o)) ctx.fail('I6', 'object with own __proto__ key accepted', undefined, i);
          break;
        }
        case 'objkeys': {
          const variant = r.int(6);
          let o = clone(orig);
          if (variant === 0) o[`x${r.int(9)}`] = 1;
          else if (variant === 1) delete o[r.pick([...PAYLOAD_FIELDS, 'signature'])];
          else if (variant === 2) { o = { ...o, [Symbol('s')]: 1 }; }
          else if (variant === 3) { o = Object.assign(Object.create({ inherited: 1 }), o); }
          else if (variant === 4) { o = new (class Foo { constructor(v) { Object.assign(this, v); } })(o); }
          else { o = [o]; }
          if (verifyReceipt(o)) ctx.fail('I6', `object variant ${variant} accepted`, undefined, i);
          // getter that throws must not escape verifyReceipt
          const g = clone(orig); Object.defineProperty(g, 'txHash', { enumerable: true, get() { throw new Error('boom'); } });
          try { if (verifyReceipt(g)) ctx.fail('I6', 'throwing getter accepted', undefined, i); } catch { ctx.fail('I3', 'verifyReceipt let a getter exception escape', undefined, i); }
          break;
        }
        default: break;
      }
    }
    // Duplicate-key text case, deterministic sweep over every key (one case per key: 9 payload fields + signature = 10; executed and counted in runs_executed)
    const base = pool[0].receipt; const bt = receiptJson(base);
    for (const k of [...PAYLOAD_FIELDS, 'signature']) {
      const entry = `${JSON.stringify(k)}:${JSON.stringify(base[k])}`; const at = bt.indexOf(entry);
      const dup = `${bt.slice(0, at)}${entry},${entry}${bt.slice(at + entry.length)}`;
      ctx.tick(); ctx.count('dupkey-sweep');
      try { parseVerifiedReceipt(dup); ctx.fail('I6', `duplicate key ${k} accepted`, dup.slice(0, 200)); } catch (e) { if (!typed(e)) ctx.fail('I3', `dup key raised untyped ${e?.name}`, dup.slice(0, 200)); }
    }
    return { receipts_in_pool: pool.length, signer_keys: keys.length };
  },
});
