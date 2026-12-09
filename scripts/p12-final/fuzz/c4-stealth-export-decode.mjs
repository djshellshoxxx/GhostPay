#!/usr/bin/env node
// C4 stealth-export-decode: mutated stealth export files (public record, keypair single/selected archive, master backup).
// ~97% of cases exercise header/structure parsing (no KDF); ~3% run the real scrypt KDF + AES-GCM at the cheapest legal
// cost (N=2^14, the committed test vectors' own parameters) on mutants that survive structural validation.
// node scripts/p12-final/fuzz/c4-stealth-export-decode.mjs --seed 20261209 --runs 20000
import { readFileSync } from 'node:fs';
import { bytesToHex } from '@noble/hashes/utils.js';
import { distPath, importDist, REPO_ROOT, runCampaign } from '../lib/harness.mjs';
import { clone, mutateText, mutateTree } from '../lib/jsonmut.mjs';

const INVARIANTS = [
  'I1 detectStealthExportFormat never throws; every parser/inspector/decryptor throws only PortableVaultError (never TypeError/RangeError/SyntaxError/foreign Error)',
  'I2 header-only inspect (inspectPaymentKeys/inspectMasterBackup/parsePublicRecord) never reveals key material: result JSON and error payloads contain neither any secret scalar hex nor the passphrase',
  'I3 a header accepted by inspect always satisfies the pre-KDF bounds (scrypt N power of two in [2^14,2^18], r<=8, p<=2, dkLen 32, IV 12 bytes, tagLength 128, count<=1024)',
  'I4 a mutated authenticated body/header that decrypts is accepted only if its parsed header is identical to the original and the recovered keys are identical (else rejected as wrongPassphraseOrModified or another typed refusal)',
  'I5 wrong passphrase, wrong expectedChainId and non-string passphrase are rejected (wrong chain before any KDF)',
  'I6 PortableVaultError payloads are fixed diagnostics: the translation holds only an error.* key and short values, never an echo of the input text',
];

const dist = await importDist(process.env.P12F_VAULT_DIST ?? distPath('packages/ux-vault/dist/portable.js'));
const api = dist.createStealthExportApi();
const { PortableVaultError } = dist;
const V = JSON.parse(readFileSync(`${REPO_ROOT}/test-vectors/stealth-export.json`, 'utf8'));
const FILES = { public: V.files.public.text, single: V.files.single.text, archive: V.files.archive.text, master: V.files.master.text };

const ALL_FORMATS = new Set(['public', 'keypair', 'master', undefined]);
const canonJson = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
const hexSecretRe = (secrets) => new RegExp(secrets.map((s) => s.replace(/^0x/, '')).join('|'), 'i');

await runCampaign({
  campaign: 'c4-stealth-export-decode',
  invariants: INVARIANTS,
  defaults: { runs: 20000, maxMs: 8 * 60 * 1000 },
  async body(ctx) {
    const rng = ctx.rng('main');
    // Ground truth from the unmutated vectors.
    const pass = V.passphrase;
    const single = await api.decryptPaymentKeys(FILES.single, pass);
    const archive = await api.decryptPaymentKeys(FILES.archive, pass);
    const master = await api.decryptMasterBackup(FILES.master, pass);
    const { unsafeRevealSecret } = await importDist(distPath('packages/core-crypto/dist/index.js'));
    const reveal = (s) => `0x${bytesToHex(unsafeRevealSecret(s))}`;
    const secrets = [...single.payments, ...archive.payments].map((p) => reveal(p.secret)).concat([reveal(master.spendingSecret), reveal(master.viewingSecret)]);
    const leak = hexSecretRe(secrets);
    const truth = {
      single: { header: canonJson(single.header), keys: single.payments.map((p) => reveal(p.secret)).join() },
      archive: { header: canonJson(archive.header), keys: archive.payments.map((p) => reveal(p.secret)).join() },
      master: { header: canonJson(master.header), keys: `${reveal(master.spendingSecret)},${reveal(master.viewingSecret)}` },
    };
    const parsedOrig = { public: JSON.parse(FILES.public), single: JSON.parse(FILES.single), archive: JSON.parse(FILES.archive), master: JSON.parse(FILES.master) };

    const typed = (e) => e instanceof PortableVaultError;
    const checkErr = (e, label, i, input) => {
      if (!typed(e)) { ctx.fail('I1', `untyped ${e?.name}: ${String(e?.message).slice(0, 120)}`, `${label}: ${String(input).slice(0, 200)}`, i); return; }
      const t = JSON.stringify(e.translation) + e.message + e.code;
      if (!/^error\./.test(e.code) || t.length > 300) ctx.fail('I6', 'translation not a short fixed diagnostic', t.slice(0, 200), i);
      if (leak.test(t) || t.includes(pass)) ctx.fail('I2', 'error payload contains secret/passphrase', label, i);
      const probe = String(input);
      // echo check: no 12+ char slice of a mutated input (excluding the fixed key prefix) appears in the payload
      for (let k = 0; k + 24 < probe.length && k < 400; k += 40) { const piece = probe.slice(k, k + 24); if (/[0-9a-f]{20}/.test(piece) && t.includes(piece)) { ctx.fail('I6', 'error payload echoes input', piece, i); break; } }
    };
    const checkHeader = (h, label, i) => {
      const bounds = (kdf, cipher) => {
        const okN = Number.isInteger(kdf.N) && kdf.N >= 16384 && kdf.N <= 262144 && (kdf.N & (kdf.N - 1)) === 0;
        const ok = kdf.name === 'scrypt' && okN && kdf.r >= 1 && kdf.r <= 8 && kdf.p >= 1 && kdf.p <= 2 && kdf.dkLen === 32 && /^0x[0-9a-f]{32,128}$/.test(kdf.salt) && /^0x[0-9a-f]{24}$/.test(cipher.iv) && cipher.tagLength === 128;
        if (!ok) ctx.fail('I3', 'accepted header violates pre-KDF bounds', { kdf, cipher }, i);
      };
      bounds(h.kdf, h.cipher);
      if (h.count !== undefined && (h.count < 1 || h.count > 1024)) ctx.fail('I3', 'count out of bounds', h.count, i);
      const s = JSON.stringify(h, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
      if (leak.test(s) || s.includes(pass)) ctx.fail('I2', `header result reveals key material (${label})`, undefined, i);
    };

    function parseAll(text, i, label) {
      let fmt;
      try { fmt = api.detectStealthExportFormat(text); } catch (e) { ctx.fail('I1', `detectStealthExportFormat threw ${e?.name}`, text.slice(0, 200), i); return {}; }
      if (!ALL_FORMATS.has(fmt)) ctx.fail('I1', `unexpected format ${String(fmt)}`, undefined, i);
      const out = { fmt, accepted: {} };
      for (const [name, fn] of [['public', api.parsePublicRecord], ['keypair', api.inspectPaymentKeys], ['master', api.inspectMasterBackup]]) {
        try {
          const v = fn(text);
          out.accepted[name] = v;
          ctx.count(`accept:${name}`);
          if (name !== 'public') checkHeader(v, name, i);
          else { const s = JSON.stringify(v); if (leak.test(s)) ctx.fail('I2', 'public record contains key material', undefined, i); }
          if (fmt !== { public: 'public', keypair: 'keypair', master: 'master' }[name]) ctx.fail('I1', `${name} parser accepted text that detect classifies as ${String(fmt)}`, text.slice(0, 200), i);
        } catch (e) { checkErr(e, `${label}/${name}`, i, text); }
      }
      return out;
    }

    // Mutation sources: (file, how)
    const names = ['public', 'single', 'archive', 'master'];
    let decryptCases = 0; let skippedExpensive = 0;
    const decryptBudget = Math.max(60, Math.floor(ctx.runs * 0.03));

    for (let i = 0; i < ctx.runs; i++) {
      if ((i & 127) === 0 && ctx.timeUp()) break;
      const r = rng.child(`case${i}`);
      const name = r.pick(names);
      const base = FILES[name];
      const wantDecrypt = decryptCases < decryptBudget && name !== 'public' && r.chance(0.04);
      ctx.tick(); ctx.count('files');
      let text; let how;
      const mode = r.weighted([[30, 'text'], [30, 'tree'], [10, 'cipher'], [8, 'header-field'], [8, 'cross'], [6, 'oversize'], [5, 'ascii'], [3, 'random']]);
      ctx.count(`mode:${mode}`);
      switch (mode) {
        case 'text': { text = base; for (let k = r.range(1, 3); k > 0; k--) text = mutateText(r, text).text; how = 'text'; break; }
        case 'tree': { const m = mutateTree(r, parsedOrig[name]); text = m.text; how = `tree:${m.kind}`; ctx.count(m.changed ? 'tree-mutation-effective' : 'tree-mutation-unchanged'); break; }
        case 'cipher': { const o = clone(parsedOrig[name]); if (typeof o.ciphertext === 'string') { const p = 2 + r.int(o.ciphertext.length - 2); const c = '0123456789abcdef'; let ch; do { ch = c[r.int(16)]; } while (ch === o.ciphertext[p]); o.ciphertext = o.ciphertext.slice(0, p) + ch + o.ciphertext.slice(p + 1); } text = JSON.stringify(o, null, 2); how = 'cipher-nibble'; break; }
        case 'header-field': { const o = clone(parsedOrig[name]); const paths = name === 'master' ? ['exportedAt', 'kdf.salt', 'cipher.iv', 'derivation', 'schemeId'] : name === 'public' ? ['exportedAt', 'viewTag', 'announcement.logIndex', 'chainId', 'schemeId'] : ['chainId', 'kdf.salt', 'cipher.iv', 'scope', 'payments.0.viewTag', 'payments.0.exportedAt', 'payments.0.announcement.logIndex']; const path = r.pick(paths).split('.'); let node = o; for (const seg of path.slice(0, -1)) node = node?.[seg]; const last = path.at(-1); if (node && last in node) { const v = node[last]; node[last] = typeof v === 'string' ? (v.startsWith('0x') ? `0x${v.slice(2, -1)}${v.slice(-1) === '0' ? '1' : '0'}` : v.replace(/.$/, (c) => (c === '1' ? '2' : '1'))) : typeof v === 'number' ? v + 1 : v; } text = JSON.stringify(o, null, 2); how = `header-field:${path.join('.')}`; break; }
        case 'cross': { const o = clone(parsedOrig[name]); const other = clone(parsedOrig[r.pick(names.filter((n) => n !== name))]); const key = r.pick(Object.keys(other)); o[key] = other[key]; text = JSON.stringify(o, null, 2); how = `cross:${key}`; break; }
        case 'oversize': { const lim = r.pick([4096, 8192, 1_048_576]); text = base.slice(0, -2) + ' '.repeat(r.pick([lim - base.length + 5, lim + 1, 2_000_000])) + '}'; how = `oversize-${lim}`; break; }
        case 'ascii': { const pos = r.int(base.length); text = base.slice(0, pos) + r.pick(['\u00e9', '\u2028', '\ufeff', '\u0000', '\u200b', '\u{1f600}']) + base.slice(pos); how = 'non-ascii'; break; }
        default: { text = r.pick([String.fromCharCode(...Array.from({ length: r.range(0, 60) }, () => r.int(0x3000))), '{}', '[]', 'null', '', '{"format":"ghostpay-stealth-keypair-v1"}', '{"format":"ghostpay-stealth-master-v1"}', '{"format":"ghostpay-stealth-public-v1"}']); how = 'random'; break; }
      }
      const res = parseAll(text, i, how);

      if (wantDecrypt && res.accepted && (res.accepted.keypair || res.accepted.master)) {
        const kind = res.accepted.keypair ? 'keypair' : 'master';
        const h = res.accepted[kind];
        if (h.kdf.N > 16384 || h.kdf.p > 1 || h.kdf.r > 8) { skippedExpensive++; ctx.count('decrypt-skipped-expensive-kdf'); }
        else {
          // The real-KDF decrypt runs on the SAME file case already counted above: it is a step of that case, not a second case.
          decryptCases++; ctx.count('decrypt_steps'); ctx.count(`decrypt:${kind}`);
          const orig = kind === 'master' ? truth.master : (name === 'single' ? truth.single : truth.archive);
          try {
            if (kind === 'keypair') { const out = await api.decryptPaymentKeys(text, pass); const got = { header: canonJson(out.header), keys: out.payments.map((p) => reveal(p.secret)).join() }; if (got.header !== orig.header || got.keys !== orig.keys) ctx.fail('I4', `mutated keypair file decrypted to different content (${how})`, text.slice(0, 300), i); else ctx.count('decrypt-accepted-identical'); }
            else { const out = await api.decryptMasterBackup(text, pass); const got = { header: canonJson(out.header), keys: `${reveal(out.spendingSecret)},${reveal(out.viewingSecret)}` }; if (got.header !== orig.header || got.keys !== orig.keys) ctx.fail('I4', `mutated master file decrypted to different content (${how})`, text.slice(0, 300), i); else ctx.count('decrypt-accepted-identical'); }
          } catch (e) { checkErr(e, `decrypt/${how}`, i, text); ctx.count(`decrypt-reject:${e?.code}`); }
        }
      }
    }

    // Deterministic KDF-bearing cases (counted): wrong passphrase variants, wrong expected chain, non-string passphrase.
    const extra = [];
    for (let k = 0; k < 30 && !ctx.timeUp(); k++) {
      const r = rng.child(`pass${k}`);
      const bad = r.pick([`${pass}x`, pass.slice(1), pass.toUpperCase(), '', ' ', pass + '\u0000', 'wrong-passphrase-for-vectors', 123, null, undefined, {}, [pass]]);
      extra.push(bad);
    }
    for (const bad of extra) {
      ctx.tick(); ctx.count('wrong-passphrase'); ctx.count('fixed_kdf_cases');
      for (const [fn, file] of [[api.decryptPaymentKeys, FILES.archive], [api.decryptMasterBackup, FILES.master]]) {
        if (bad === pass) continue;
        // PBKDF2-HMAC zero-pads the HMAC key, so a passphrase plus trailing NUL(s) derives the same key. Inherent to the KDF; recorded as an observation, not a defect.
        if (typeof bad === 'string' && bad.replace(/\u0000+$/, '') === pass) { try { await fn(file, bad); ctx.count('observation:trailing-nul-passphrase-accepted'); } catch { ctx.count('observation:trailing-nul-passphrase-rejected'); } continue; }
        try { await fn(file, bad); ctx.fail('I5', `decrypt accepted wrong passphrase ${JSON.stringify(bad)}`, undefined); } catch (e) { checkErr(e, 'wrong-pass', 0, ''); }
      }
    }
    for (const chain of [1, 2, 8453, 0, -1, 1.5, '84532', NaN, null]) {
      ctx.tick(); ctx.count('expected-chain'); ctx.count('fixed_kdf_cases');
      const t0 = Date.now();
      try { const out = await api.decryptPaymentKeys(FILES.archive, pass, { expectedChainId: chain }); if (chain !== archive.header.chainId) ctx.fail('I5', `accepted file for another expected chain ${String(chain)}`, undefined); else void out; }
      catch (e) { checkErr(e, 'expected-chain', 0, ''); if (chain !== archive.header.chainId && Date.now() - t0 > 40) ctx.fail('I5', `wrong-chain refusal ran the KDF (${Date.now() - t0}ms)`, String(chain)); }
    }
    return { vector_file: 'test-vectors/stealth-export.json', kdf: 'scrypt N=16384 r=8 p=1 (cheapest legal; vectors own parameters)', files: ctx.counters.files ?? 0, decrypt_steps: decryptCases, fixed_kdf_cases: ctx.counters.fixed_kdf_cases ?? 0, files_with_real_kdf_decrypt: decryptCases, files_parse_only: (ctx.counters.files ?? 0) - decryptCases, skipped_expensive_kdf: skippedExpensive, counting_note: 'runs_executed = distinct executed cases = files + fixed_kdf_cases; a real-KDF decrypt is a step (decrypt_steps) of an already-counted file, not an additional case' };
  },
});
