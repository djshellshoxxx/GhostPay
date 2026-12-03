// P04 browser qualification harness entry (offline; no network). Exposes window.runP04(opts).
// Synthetic keys only (scalars 3, 4, 7). Not product code; never imported by any application.
import { createOfflineInvoiceProvider } from '@ghostpay/encrypted-offline-invoices';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const BASE = 'https://p04.harness.test/app/';
const SECRET = 'correct horse battery staple';
const WRONG = 'incorrect horse battery staple';
const BUDGET_MS = 30_000;
const key = (n) => {
  const k = new Uint8Array(32);
  k[31] = n;
  return k;
};
const pub = (n) => bytesToHex(secp256k1.getPublicKey(key(n), true));
const META = `st:eth:0x${pub(3)}${pub(4)}`;
const TOKEN = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
const MEMO = 'Order 42 — private note é中';

function makeHarness(scryptN) {
  let epoch = 1;
  const mk = (id, media) => {
    const deliveries = [];
    return { sinkId: id, media, deliveries, deliver: (p) => void deliveries.push(p) };
  };
  const urlSink = mk('clipboard.link', ['url']);
  const fileSink = mk('download.file', ['file']);
  const qrSink = mk('render.qr', ['qr']);
  const provider = createOfflineInvoiceProvider({
    clock: Date.now,
    currentSessionEpoch: () => epoch,
    linkBaseUrl: BASE,
    sinks: [urlSink, fileSink, qrSink],
    ...(scryptN === undefined ? {} : { scryptN }),
  });
  let n = 0;
  return {
    provider,
    urlSink,
    fileSink,
    qrSink,
    setEpoch: (e) => {
      epoch = e;
    },
    ctx: () => ({
      operationId: `op-${++n}`,
      sessionEpoch: epoch,
      signal: new AbortController().signal,
      deadlineMs: Date.now() + BUDGET_MS,
    }),
    // exports/authorize bind a preview to one operationId
    ctxWith: (operationId) => ({
      operationId,
      sessionEpoch: epoch,
      signal: new AbortController().signal,
      deadlineMs: Date.now() + BUDGET_MS,
    }),
  };
}

function draftFor(protection, withMemo = true) {
  const expiresAt = String(Math.floor(Date.now() / 1000) * 1000 + 3_600_000);
  const minimal = protection === 'none';
  return {
    version: 1,
    chainId: '8453',
    assetId: TOKEN,
    amountAtomic: '1250000',
    expiresAt,
    recipientMetaAddress: META,
    metadataPolicyId: minimal ? 'p04.minimal.v1' : 'p04.private-notes.v1',
    feePolicy: 'seller_pays',
    referenceCurrency: 'USD',
    protection,
    ...(minimal || !withMemo ? {} : { privateFields: { memo: MEMO } }),
  };
}

const unwrap = (r, what) => {
  if (!r.ok) throw new Error(`${what}: ${r.code}`);
  return r.value;
};
const heap = () => (performance.memory ? performance.memory.usedJSHeapSize : null);

/** One full round trip. Returns timings and observations; throws only on harness-level bugs. */
async function roundTrip(h, protection, { withMemo = true } = {}) {
  const out = { protection, steps: {} };
  const { provider } = h;
  const signer = unwrap(provider.importSigningKey(key(7), 'invoice-authentication'), 'importSigningKey');
  const pass =
    protection === 'separate-secret'
      ? unwrap(provider.createPassphrase(SECRET), 'createPassphrase')
      : undefined;
  let t = performance.now();
  const prep = await provider.prepare(draftFor(protection, withMemo), signer, h.ctx(), pass);
  out.steps.prepareMs = performance.now() - t;
  if (!prep.ok) {
    out.prepareCode = prep.code;
    return out;
  }
  const prepared = prep.value;
  out.prepared = prepared.summary;
  const sinkOf = { url: h.urlSink, file: h.fileSink, qr: h.qrSink };
  const delivered = {};
  for (const medium of ['url', 'file', 'qr']) {
    const sink = sinkOf[medium];
    const opId = `export-${medium}-${Math.random().toString(36).slice(2, 10)}`;
    const pv = provider.previewExport(prepared.artifact, medium, sink, h.ctxWith(opId));
    if (!pv.ok) {
      out[`${medium}PreviewCode`] = pv.code;
      continue;
    }
    const gr = provider.authorizeExport(pv.value.previewId, prepared.summary.artifactDigest, h.ctxWith(opId));
    if (!gr.ok) {
      out[`${medium}AuthCode`] = gr.code;
      continue;
    }
    const ex = await provider.export(prepared.artifact, gr.value, sink, h.ctxWith(opId));
    if (!ex.ok) {
      out[`${medium}ExportCode`] = ex.code;
      continue;
    }
    const payload = sink.deliveries[sink.deliveries.length - 1];
    delivered[medium] = payload.text;
    // preview payloadDigest must equal sha256 of delivered text
    const dig = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload.text));
    out[`${medium}PayloadDigestMatches`] =
      `sha256:${bytesToHex(new Uint8Array(dig))}` === pv.value.payloadDigest;
  }
  out.delivered = delivered;
  // import the delivered URL text, open
  const imp = provider.importArtifact(delivered.url ?? '', 'url');
  if (!imp.ok) {
    out.importCode = imp.code;
    return out;
  }
  const pass2 =
    protection === 'separate-secret'
      ? unwrap(provider.createPassphrase(SECRET), 'createPassphrase')
      : undefined;
  t = performance.now();
  const op = await provider.open(imp.value, pass2, h.ctx());
  out.steps.openMs = performance.now() - t;
  if (!op.ok) {
    out.openCode = op.code;
    return out;
  }
  const o = op.value;
  out.opened = {
    canonicalDigest: o.canonicalDigest,
    protection: o.protection,
    hasPrivateFields: o.hasPrivateFields,
    amount: o.amount,
    invoiceVersion: o.invoiceVersion,
    expiry: o.expiry,
  };
  if (o.privateFields) {
    const rv = provider.revealPrivateFields(o.privateFields, h.ctx());
    out.revealCode = rv.ok ? 'ok' : rv.code;
    out.memo = rv.ok ? (rv.value.memo ?? null) : null;
  }
  // file import also opens
  if (delivered.file) {
    const imf = provider.importArtifact(delivered.file, 'file');
    if (imf.ok) {
      const opf = await provider.open(
        imf.value,
        protection === 'separate-secret' ? unwrap(provider.createPassphrase(SECRET), 'p') : undefined,
        h.ctx(),
      );
      out.fileOpenDigest = opf.ok ? opf.value.canonicalDigest : `ERR:${opf.code}`;
    }
  }
  return out;
}

function flipChar(text) {
  // flip one base64url char well inside the fragment (after prefix), keep alphabet
  const i = text.indexOf('#gpi=v1.');
  const start = i + 8;
  const pos = start + Math.floor((text.length - start) * 0.6);
  const c = text[pos];
  const repl = c === 'A' ? 'B' : 'A';
  return text.slice(0, pos) + repl + text.slice(pos + 1);
}

async function medianTimings(protection, scryptN, reps) {
  const prep = [],
    open = [];
  const heapBefore = heap();
  let heapPeak = heapBefore ?? 0;
  for (let i = 0; i < reps; i++) {
    const h = makeHarness(scryptN);
    const r = await roundTrip(h, protection);
    if (r.prepareCode || r.openCode || r.importCode)
      return {
        protection,
        scryptN: scryptN ?? null,
        reps,
        error: r.prepareCode ?? r.openCode ?? r.importCode,
      };
    prep.push(r.steps.prepareMs);
    open.push(r.steps.openMs);
    const hp = heap();
    if (hp !== null && hp > heapPeak) heapPeak = hp;
  }
  const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  return {
    protection,
    scryptN: scryptN ?? null,
    reps,
    prepareMedianMs: Math.round(med(prep)),
    openMedianMs: Math.round(med(open)),
    prepareMaxMs: Math.round(Math.max(...prep)),
    openMaxMs: Math.round(Math.max(...open)),
    heapBeforeBytes: heapBefore,
    heapPeakBytes: hp0(heapPeak),
  };
}
const hp0 = (v) => (performance.memory ? v : null);

window.runP04 = async function runP04(opts = {}) {
  const reps = opts.reps ?? 3;
  const checks = [];
  const add = (id, pass, detail) => checks.push({ id, pass: !!pass, detail: detail ?? null });
  const hrefBefore = location.href;
  const histBefore = history.length;
  const report = {
    hrefBefore,
    userAgent: navigator.userAgent,
    hasPerformanceMemory: !!performance.memory,
    checks,
    timings: [],
    interop: [],
    legacy: [],
  };

  // ---- functional matrix at scrypt N = 2^15 ----
  for (const protection of ['none', 'bearer-key', 'separate-secret']) {
    const h = makeHarness(1 << 15);
    const r = await roundTrip(h, protection);
    const tag = protection;
    add(`${tag}:prepare`, !r.prepareCode, r.prepareCode ?? `${Math.round(r.steps.prepareMs)}ms`);
    if (r.prepareCode) continue;
    add(
      `${tag}:export-url/file/qr`,
      r.delivered.url && r.delivered.file && r.delivered.qr,
      JSON.stringify({
        u: r.urlExportCode ?? r.urlPreviewCode,
        f: r.fileExportCode ?? r.filePreviewCode,
        q: r.qrExportCode ?? r.qrPreviewCode,
      }),
    );
    add(
      `${tag}:payload-digest-matches-preview`,
      r.urlPayloadDigestMatches && r.filePayloadDigestMatches && r.qrPayloadDigestMatches,
    );
    add(
      `${tag}:open`,
      !r.openCode && !r.importCode,
      r.openCode ?? r.importCode ?? `${Math.round(r.steps.openMs)}ms`,
    );
    add(
      `${tag}:canonicalDigest-equal`,
      r.opened && r.opened.canonicalDigest === r.prepared.canonicalDigest,
      r.opened ? null : 'not opened',
    );
    add(
      `${tag}:file-import-open-same-digest`,
      r.fileOpenDigest === r.prepared.canonicalDigest,
      r.fileOpenDigest,
    );
    add(`${tag}:protection-reported`, r.opened && r.opened.protection === protection);
    if (protection === 'none') {
      add(`${tag}:no-private-fields`, r.opened && r.opened.hasPrivateFields === false);
    } else {
      add(`${tag}:memo-round-trip`, r.memo === MEMO, r.revealCode);
    }
    add(
      `${tag}:within-30s-budget`,
      r.steps.prepareMs < BUDGET_MS && r.steps.openMs < BUDGET_MS,
      `${Math.round(r.steps.prepareMs)}/${Math.round(r.steps.openMs)}ms`,
    );
    if (protection !== 'none') {
      add(
        `${tag}:fragment-not-plaintext-memo`,
        !r.delivered.url.includes(encodeURIComponent(MEMO)) && !r.delivered.url.includes('private note'),
      );
    }
    report.interop.push({
      protection,
      text: r.delivered.url,
      passphrase: protection === 'separate-secret' ? SECRET : null,
      canonicalDigest: r.prepared.canonicalDigest,
      memo: protection === 'none' ? null : MEMO,
    });

    // tamper
    {
      const hh = makeHarness(1 << 15);
      const imp = hh.provider.importArtifact(flipChar(r.delivered.url), 'url');
      if (!imp.ok) add(`${tag}:tamper-rejected`, true, `import:${imp.code}`);
      else {
        const pp =
          protection === 'separate-secret' ? unwrap(hh.provider.createPassphrase(SECRET), 'p') : undefined;
        const o = await hh.provider.open(imp.value, pp, hh.ctx());
        add(`${tag}:tamper-rejected`, !o.ok, o.ok ? 'OPENED' : o.code);
      }
    }
    // wrong passphrase
    if (protection === 'separate-secret') {
      const hh = makeHarness(1 << 15);
      const imp = unwrap(hh.provider.importArtifact(r.delivered.url, 'url'), 'import');
      const bad = unwrap(hh.provider.createPassphrase(WRONG), 'p');
      const o = await hh.provider.open(imp, bad, hh.ctx());
      add(`${tag}:wrong-passphrase`, !o.ok && o.code === 'WRONG_PASSPHRASE', o.ok ? 'OPENED' : o.code);
      const o2 = await hh.provider.open(imp, undefined, hh.ctx());
      add(
        `${tag}:missing-passphrase`,
        !o2.ok && o2.code === 'PASSPHRASE_REQUIRED',
        o2.ok ? 'OPENED' : o2.code,
      );
    }
  }

  // ---- lock during passphrase prepare ----
  {
    const h = makeHarness(1 << 15);
    const signer = unwrap(h.provider.importSigningKey(key(7), 'invoice-authentication'), 's');
    const pass = unwrap(h.provider.createPassphrase(SECRET), 'p');
    const pr = h.provider.prepare(draftFor('separate-secret'), signer, h.ctx(), pass);
    h.setEpoch(2); // consumer lock / seller replacement changes the epoch while scrypt runs
    h.provider.lock();
    const res = await pr;
    add(
      'lock-epoch-bump-during-prepare:STALE_SESSION',
      !res.ok && res.code === 'STALE_SESSION',
      res.ok ? 'ARTIFACT ISSUED' : res.code,
    );
  }
  {
    // lock() alone, no epoch change (contract says consumers change the epoch; recorded as stricter check)
    const h = makeHarness(1 << 15);
    const signer = unwrap(h.provider.importSigningKey(key(7), 'invoice-authentication'), 's');
    const pass = unwrap(h.provider.createPassphrase(SECRET), 'p');
    const pr = h.provider.prepare(draftFor('separate-secret'), signer, h.ctx(), pass);
    h.provider.lock();
    const res = await pr;
    add(
      'lock-only-no-epoch-change-during-prepare:no-artifact',
      !res.ok,
      res.ok ? 'ARTIFACT HANDLE ISSUED AFTER lock()' : res.code,
    );
  }
  {
    // cancellation during prepare
    const h = makeHarness(1 << 15);
    const signer = unwrap(h.provider.importSigningKey(key(7), 'invoice-authentication'), 's');
    const pass = unwrap(h.provider.createPassphrase(SECRET), 'p');
    const ac = new AbortController();
    const ctx = {
      operationId: 'cancel-1',
      sessionEpoch: 1,
      signal: ac.signal,
      deadlineMs: Date.now() + BUDGET_MS,
    };
    const pr = h.provider.prepare(draftFor('separate-secret'), signer, ctx, pass);
    ac.abort();
    const res = await pr;
    add(
      'abort-during-prepare:CANCELLED',
      !res.ok && res.code === 'CANCELLED',
      res.ok ? 'ARTIFACT ISSUED' : res.code,
    );
  }

  // ---- legacy envelopes made in Node ----
  for (const l of opts.legacy ?? []) {
    const h = makeHarness();
    const imp = h.provider.importArtifact(l.text, 'url');
    if (!imp.ok) {
      add(`legacy:${l.label}:import`, false, imp.code);
      continue;
    }
    const pp = l.passphrase ? unwrap(h.provider.createPassphrase(l.passphrase), 'p') : undefined;
    const t0 = performance.now();
    const o = await h.provider.open(imp.value, pp, h.ctx());
    const ms = Math.round(performance.now() - t0);
    if (!o.ok) {
      add(`legacy:${l.label}:open`, false, o.code);
      continue;
    }
    let memoOk = true;
    if (o.value.privateFields) {
      const rv = h.provider.revealPrivateFields(o.value.privateFields, h.ctx());
      memoOk = rv.ok && rv.value.memo === l.memo;
    }
    add(
      `legacy:${l.label}:digest-equals-node`,
      o.value.canonicalDigest === l.canonicalDigest,
      `${o.value.canonicalDigest.slice(0, 20)}.. ${ms}ms`,
    );
    add(
      `legacy:${l.label}:fiat_quote+memo`,
      o.value.amount.mode === 'fiat_quote' && memoOk,
      o.value.amount.mode,
    );
    report.legacy.push({ label: l.label, openMs: ms });
  }

  // ---- timings ----
  if (opts.timings !== false) {
    report.timings.push(await medianTimings('none', undefined, reps));
    report.timings.push(await medianTimings('bearer-key', undefined, reps));
    for (const n of [1 << 15, 1 << 17]) report.timings.push(await medianTimings('separate-secret', n, reps));
    for (const t of report.timings)
      add(
        `timing:${t.protection}:${t.scryptN ?? 'na'}:ok-within-30s`,
        !t.error && t.prepareMaxMs < BUDGET_MS && t.openMaxMs < BUDGET_MS,
        t.error ?? `max ${t.prepareMaxMs}/${t.openMaxMs}ms`,
      );
  }

  report.hrefAfter = location.href;
  add(
    'no-navigation:href-unchanged',
    location.href === hrefBefore && !location.href.includes('gpi='),
    location.href,
  );
  add(
    'no-navigation:history-length-unchanged',
    history.length === histBefore,
    `${histBefore}->${history.length}`,
  );
  add('no-navigation:hash-empty', location.hash === '');
  report.heapUsedBytes = heap();
  report.heapTotalBytes = performance.memory ? performance.memory.totalJSHeapSize : null;
  report.pass = checks.every((c) => c.pass);
  return JSON.parse(JSON.stringify(report));
};
window.__p04ready = true;
