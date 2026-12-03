import { readFileSync, readdirSync } from 'node:fs';
import { inspect } from 'node:util';
import {
  createInvoice,
  encodeFragment,
  parsePaymentRequestFile,
  signInvoice,
  type NewInvoice,
} from '@ghostpay/invoice-schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildNewInvoice, validateDraft } from './draft.js';
import { assessPaymentEligibility } from './eligibility.js';
import {
  BASE,
  EXPIRES_MS,
  INVOICE_KEY,
  META,
  NOW_MS,
  OTHER_INVOICE_KEY,
  SECRET,
  SIGNER,
  SPEND_KEY,
  TOKEN,
  VIEW_KEY,
  draft,
  harness,
  key,
  must,
  pub,
  recordingSink,
  seededRng,
} from './fixtures.testutil.js';
import { containsSensitiveUrlPart } from './importer.js';
import { DISCLOSURE_CODES, MAX_EPOCH_MS, MIN_CLOCK_MS, PRIVATE_FIELD_KEYS } from './types.js';
import { createOfflineInvoiceProvider } from './provider.js';
import { LIMITS, type InvoiceArtifactSink, type OperationContext, type SecretHandle } from './types.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function signerOf(h: ReturnType<typeof harness>, k: Uint8Array = INVOICE_KEY): SecretHandle {
  return must(h.provider.importSigningKey(k, 'invoice-authentication'));
}

async function prepared(h: ReturnType<typeof harness>, overrides: Parameters<typeof draft>[0] = {}) {
  const pass =
    overrides.protection === 'separate-secret' ? must(h.provider.createPassphrase(SECRET)) : undefined;
  return must(await h.provider.prepare(draft(overrides), signerOf(h), h.ctx(), pass));
}

/** Exports a prepared artifact through the full preview → grant → sink path and returns the delivered text. */
async function exportText(
  h: ReturnType<typeof harness>,
  artifact: SecretHandle,
  medium: 'url' | 'qr' | 'file',
) {
  const sink = medium === 'url' ? h.urlSink : medium === 'file' ? h.fileSink : h.qrSink;
  const preview = must(h.provider.previewExport(artifact, medium, sink, h.ctx()));
  const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
  must(await h.provider.export(artifact, grant, sink, h.ctx()));
  const delivered = sink.deliveries.at(-1);
  if (delivered === undefined) throw new Error('nothing delivered');
  return delivered.text;
}

function legacyInput(overrides: Partial<NewInvoice> = {}): NewInvoice {
  const nowS = NOW_MS / 1000;
  return {
    chainId: 8453,
    metaAddress: META,
    fiat: { currency: 'USD', minorUnits: '12345' },
    token: TOKEN,
    amountPolicy: { mode: 'fiat_quote' },
    quote: { source: 'chainlink:usdc-usd', timestamp: nowS, expiresAt: nowS + 600, maxSlippageBps: 50 },
    expiresAt: nowS + 3600,
    lineItems: [
      { description: 'Consulting, 2 hours', quantity: '2', unitMinorUnits: '5000' },
      { description: 'Café — état des lieux', quantity: '1', unitMinorUnits: '2000' },
    ],
    tax: { rateBps: 500, minorUnits: '345' },
    feePolicy: 'seller_pays',
    memo: 'Thanks! Ref #42',
    signer: SIGNER,
    ...overrides,
  };
}

describe('configuration', () => {
  const base = {
    clock: () => NOW_MS,
    currentSessionEpoch: () => 1,
    linkBaseUrl: BASE,
    sinks: [] as InvoiceArtifactSink[],
  };
  it('accepts a minimal valid configuration', () => {
    expect(() => createOfflineInvoiceProvider(base)).not.toThrow();
  });
  it.each([
    ['missing clock', { ...base, clock: undefined }],
    ['query in base', { ...base, linkBaseUrl: 'https://x.test/?a=1' }],
    ['http base', { ...base, linkBaseUrl: 'http://x.test/' }],
    ['bad scryptN', { ...base, scryptN: 1024 }],
    ['bad sink id', { ...base, sinks: [recordingSink('Bad Id', ['url'])] }],
    ['empty media', { ...base, sinks: [recordingSink('a', [])] }],
    ['unknown medium', { ...base, sinks: [recordingSink('a', ['fax' as 'url'])] }],
    ['duplicate sink id', { ...base, sinks: [recordingSink('a', ['url']), recordingSink('a', ['file'])] }],
    ['null sink', { ...base, sinks: [null as unknown as InvoiceArtifactSink] }],
  ])('refuses %s with TypeError', (_, deps) => {
    expect(() => createOfflineInvoiceProvider(deps as never)).toThrow(TypeError);
  });
  it('reports a fixture-only, default-off capability that requires P06 and P11', () => {
    const cap = harness().provider.capability();
    expect(cap).toMatchObject({ moduleId: 'P04', evidence: 'fixture-only', requires: ['P06', 'P11'] });
    expect(cap.reveals).toContain('link-carries-key');
    expect(cap.limits['maxEnvelopeBytes']).toBe(16_384);
    expect(Object.isFrozen(cap)).toBe(true);
  });
  it('works with the platform RNG when none is injected', async () => {
    const h = harness({ rng: false });
    const p = await prepared(h);
    expect(p.summary.validation).toBe('offline-structural');
  });
});

describe('P04-A01 offline, network-free operation', () => {
  it('prepares, opens and exports without any network or storage API', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('network used');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const h = harness();
    for (const protection of ['none', 'bearer-key', 'separate-secret'] as const) {
      const p = await prepared(h, {
        protection,
        ...(protection === 'none' ? { metadataPolicyId: 'p04.minimal.v1' } : {}),
      });
      const pass = protection === 'separate-secret' ? must(h.provider.createPassphrase(SECRET)) : undefined;
      must(await h.provider.open(p.artifact, pass, h.ctx()));
      await exportText(h, p.artifact, 'file');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('source contains no network, storage, logging or DOM access', () => {
    const dir = new URL('.', import.meta.url);
    const banned =
      /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|sessionStorage|indexedDB|document|window|console)\b/;
    for (const f of readdirSync(dir).filter(
      (n) => n.endsWith('.ts') && !/\.test\.ts$|\.testutil\.ts$/.test(n),
    )) {
      const code = readFileSync(new URL(f, dir), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      expect(banned.test(code), f).toBe(false);
    }
  });
});

describe('P04-A02 compatibility with existing envelopes', () => {
  it.each(['none', 'bearer-key'] as const)(
    'produces byte-identical %s envelopes to the direct invoice-schema pipeline',
    async (protection) => {
      const d = draft({
        protection,
        ...(protection === 'none' ? { metadataPolicyId: 'p04.minimal.v1' } : {}),
      });
      const h = harness({ seed: 'compat' });
      const p = must(await h.provider.prepare(d, signerOf(h), h.ctx()));
      const viaProvider = await exportText(h, p.artifact, 'url');

      const rng = seededRng('compat');
      const normalized = must(validateDraft(d, NOW_MS));
      const invoice = createInvoice(buildNewInvoice(normalized, NOW_MS, SIGNER), rng);
      const direct = await encodeFragment(signInvoice(invoice, INVOICE_KEY), {
        encrypt: protection !== 'none',
        rng,
      });
      expect(viaProvider).toBe(BASE + direct);
    },
  );
  it('opens legacy fiat-quote plaintext, key-in-link and passphrase links and v2 buffer invoices', async () => {
    const h = harness();
    const legacy = signInvoice(createInvoice(legacyInput(), seededRng('legacy')), INVOICE_KEY);
    const v2 = signInvoice(
      createInvoice(
        legacyInput({
          amountPolicy: { mode: 'fixed_token', tokenAmount: '5' },
          bufferPolicy: { accepted: true, minWei: '1', maxWei: '1000', refund: 'none' },
        }),
        seededRng('v2'),
      ),
      INVOICE_KEY,
    );
    const links = [
      [await encodeFragment(legacy), 'none', undefined],
      [await encodeFragment(legacy, { encrypt: true }), 'bearer-key', undefined],
      [await encodeFragment(legacy, { passphrase: SECRET, scryptN: 1 << 15 }), 'separate-secret', SECRET],
      [await encodeFragment(v2, { encrypt: true }), 'bearer-key', undefined],
    ] as const;
    for (const [fragment, protection, secret] of links) {
      const artifact = must(h.provider.importArtifact(BASE + fragment, 'url'));
      const pass = secret === undefined ? undefined : must(h.provider.createPassphrase(secret));
      const opened = must(await h.provider.open(artifact, pass, h.ctx()));
      expect(opened.protection).toBe(protection);
      expect(opened.hasPrivateFields).toBe(true);
      const fields = must(h.provider.revealPrivateFields(opened.privateFields as SecretHandle, h.ctx()));
      expect(fields.lineItems).toHaveLength(2);
      expect(fields.memo).toBe('Thanks! Ref #42');
    }
    const fiat = must(
      await h.provider.open(must(h.provider.importArtifact(links[0][0], 'qr')), undefined, h.ctx()),
    );
    expect(fiat.amount).toEqual({ mode: 'fiat_quote', currency: 'USD', minorUnits: '12345' });
    expect(fiat.invoiceVersion).toBe(1);
    const buffered = must(
      await h.provider.open(must(h.provider.importArtifact(links[3][0], 'url')), undefined, h.ctx()),
    );
    expect(buffered.invoiceVersion).toBe(2);
    expect(buffered.amount).toEqual({ mode: 'fixed_token', amountAtomic: '5' });
  });
});

describe('5f-04 signing is independent of the protection mode', () => {
  it('the same draft and seed sign identical canonical bytes under every protection mode', async () => {
    const d = (protection: 'none' | 'bearer-key' | 'separate-secret') =>
      draft({ protection, metadataPolicyId: 'p04.minimal.v1' });
    const digests = new Set<string>();
    const signatures = new Set<string>();
    for (const protection of ['none', 'bearer-key', 'separate-secret'] as const) {
      const h = harness({ seed: 'indep' });
      const pass = protection === 'separate-secret' ? must(h.provider.createPassphrase(SECRET)) : undefined;
      const p = must(await h.provider.prepare(d(protection), signerOf(h), h.ctx(), pass));
      const opened = must(await h.provider.open(p.artifact, pass, h.ctx()));
      expect(opened.protection).toBe(protection);
      expect(opened.signerKey).toBe(SIGNER);
      digests.add(opened.canonicalDigest);
      if (protection !== 'separate-secret') {
        const link = await exportText(h, p.artifact, 'url');
        const env = JSON.parse(
          Buffer.from(link.slice(link.indexOf('#') + '#gpi=v1.'.length), 'base64url').toString('utf8'),
        ) as { sig: string };
        signatures.add(env.sig);
      }
    }
    expect(digests.size).toBe(1);
    expect(signatures.size).toBe(1);
    // The shared digest is the direct invoice-schema digest of the same invoice: the mode never reaches signing.
    const invoice = createInvoice(
      buildNewInvoice(must(validateDraft(d('none'), NOW_MS)), NOW_MS, SIGNER),
      seededRng('indep'),
    );
    const direct = signInvoice(invoice, INVOICE_KEY);
    expect(signatures).toEqual(new Set([direct.signature]));
  });
});

describe('prepare and open round trip', () => {
  it.each(['none', 'bearer-key', 'separate-secret'] as const)(
    'binds exact payment terms for %s',
    async (protection) => {
      const h = harness();
      const p = await prepared(h, {
        protection,
        ...(protection === 'none' ? { metadataPolicyId: 'p04.minimal.v1' } : {}),
      });
      expect(p.summary.protection).toBe(protection);
      expect(p.summary.canonicalDigest).toMatch(/^keccak256:[0-9a-f]{64}$/);
      expect(p.summary.artifactDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      const pass = protection === 'separate-secret' ? must(h.provider.createPassphrase(SECRET)) : undefined;
      const opened = must(await h.provider.open(p.artifact, pass, h.ctx()));
      expect(opened).toMatchObject({
        chainId: '8453',
        assetId: TOKEN,
        amount: { mode: 'fixed_token', amountAtomic: '1250000' },
        recipientMetaAddress: META,
        feePolicy: 'seller_pays',
        referenceCurrency: 'USD',
        expiresAt: String(EXPIRES_MS),
        expiry: 'unexpired',
        signature: 'valid',
        signerKey: SIGNER,
        signerPinned: false,
        canonicalDigest: p.summary.canonicalDigest,
        artifactDigest: p.summary.artifactDigest,
        invoiceVersion: 1,
      });
    },
  );
  it('reopens an exported link from a fresh provider (offline exchange)', async () => {
    const seller = harness({ seed: 'seller' });
    const p = await prepared(seller);
    const link = await exportText(seller, p.artifact, 'url');
    const file = await exportText(seller, p.artifact, 'file');
    const buyer = harness({ seed: 'buyer' });
    for (const [text, medium] of [
      [link, 'url'],
      [link, 'qr'],
      [file, 'file'],
    ] as const) {
      const artifact = must(buyer.provider.importArtifact(text, medium));
      const opened = must(
        await buyer.provider.open(artifact, undefined, buyer.ctx(), { pinnedSigners: [SIGNER] }),
      );
      expect(opened.signerPinned).toBe(true);
      expect(opened.canonicalDigest).toBe(p.summary.canonicalDigest);
      const fields = must(
        buyer.provider.revealPrivateFields(opened.privateFields as SecretHandle, buyer.ctx()),
      );
      expect(fields.memo).toBe('Order 42 — private note');
    }
  });
  it('enforces required signer pinning', async () => {
    const h = harness();
    const p = await prepared(h);
    const r = await h.provider.open(p.artifact, undefined, h.ctx(), {
      pinnedSigners: [pub(9)],
      requirePinnedSigner: true,
    });
    expect(r).toEqual({ ok: false, code: 'UNTRUSTED_SIGNER', retryable: false });
    const bad = await h.provider.open(p.artifact, undefined, h.ctx(), { pinnedSigners: 'x' as never });
    expect(bad).toMatchObject({ ok: false, code: 'CONTEXT_INVALID' });
  });
  it('reports a memo longer than the invoice-schema limit as an invalid draft', async () => {
    const h = harness();
    const r = await h.provider.prepare(
      draft({ privateFields: { memo: 'x'.repeat(501) } }),
      signerOf(h),
      h.ctx(),
    );
    expect(r).toMatchObject({ ok: false, code: 'DRAFT_INVALID' });
  });
  it('propagates draft validation failures', async () => {
    const h = harness();
    expect(await h.provider.prepare({ version: 2 }, signerOf(h), h.ctx())).toMatchObject({ ok: false });
    expect(
      await h.provider.prepare(draft({ expiresAt: String(NOW_MS) }), signerOf(h), h.ctx()),
    ).toMatchObject({
      ok: false,
      code: 'EXPIRED',
    });
  });
  it('rejects a meta-address whose keys are not on the curve', async () => {
    const h = harness();
    const r = await h.provider.prepare(
      draft({ recipientMetaAddress: `st:eth:0x02${'f'.repeat(64)}03${'f'.repeat(64)}` }),
      signerOf(h),
      h.ctx(),
    );
    expect(r).toMatchObject({ ok: false, code: 'DRAFT_INVALID' });
  });
});

describe('P04-A03 minimization before signing', () => {
  it('removes only the memo and keeps every payment term authenticated', async () => {
    const h = harness();
    const p = await prepared(h, { metadataPolicyId: 'p04.minimal.v1', protection: 'none' });
    expect(p.summary.disclosureCodes).toContain('minimized:memo');
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    expect(opened.hasPrivateFields).toBe(false);
    expect(opened.privateFields).toBeUndefined();
    expect(opened.amount).toEqual({ mode: 'fixed_token', amountAtomic: '1250000' });
    // Every signed public term matches the same invoice prepared without minimization.
    const full = must(await h.provider.open((await prepared(h)).artifact, undefined, h.ctx()));
    const differs = new Set([
      'canonicalDigest',
      'artifactDigest',
      'protection',
      'hasPrivateFields',
      'privateFields',
      'disclosureCodes',
    ]);
    const publicTerms = (o: object) => Object.entries(o).filter(([k]) => !differs.has(k));
    expect(publicTerms(opened)).toEqual(publicTerms(full));
    expect(opened).toMatchObject({
      chainId: '8453',
      assetId: TOKEN,
      recipientMetaAddress: META,
      feePolicy: 'seller_pays',
      referenceCurrency: 'USD',
      expiresAt: String(EXPIRES_MS),
      signerKey: SIGNER,
    });
  });
  it('detects tampering with any authenticated payment term in a plaintext link', async () => {
    const h = harness();
    const p = await prepared(h, { metadataPolicyId: 'p04.minimal.v1', protection: 'none' });
    const link = await exportText(h, p.artifact, 'url');
    const fragment = link.slice(link.indexOf('#'));
    const json = Buffer.from(fragment.slice('#gpi=v1.'.length), 'base64url').toString('utf8');
    for (const [from, to] of [
      ['"tokenAmount":"1250000"', '"tokenAmount":"9250000"'],
      ['"chainId":8453', '"chainId":8454'],
      ['"feePolicy":"seller_pays"', '"feePolicy":"payer_pays"'],
      [`"token":"${TOKEN}"`, '"token":"native"'],
      [`"metaAddress":"${META}"`, `"metaAddress":"st:eth:0x${pub(5)}${pub(6)}"`],
      [`"expiresAt":${EXPIRES_MS / 1000}`, `"expiresAt":${EXPIRES_MS / 1000 + 3600}`],
      [`"signer":"${SIGNER}"`, `"signer":"${pub(8)}"`],
    ] as const) {
      expect(json).toContain(from);
      const forged = '#gpi=v1.' + Buffer.from(json.replace(from, to), 'utf8').toString('base64url');
      const artifact = must(h.provider.importArtifact(forged, 'url'));
      const r = await h.provider.open(artifact, undefined, h.ctx());
      expect(r).toMatchObject({ ok: false, code: 'INVALID_SIGNATURE' });
      expect(h.provider.previewExport(artifact, 'url', h.urlSink, h.ctx())).toMatchObject({
        ok: false,
        code: 'ARTIFACT_UNVERIFIED',
      });
    }
  });
});

describe('P04-A04 failures install nothing', () => {
  it('wrong passphrase, missing passphrase and unexpected passphrase', async () => {
    const h = harness();
    const p = await prepared(h, { protection: 'separate-secret' });
    const wrong = must(h.provider.createPassphrase('wrong horse battery staple'));
    expect(await h.provider.open(p.artifact, wrong, h.ctx())).toEqual({
      ok: false,
      code: 'WRONG_PASSPHRASE',
      retryable: true,
    });
    expect(await h.provider.open(p.artifact, undefined, h.ctx())).toEqual({
      ok: false,
      code: 'PASSPHRASE_REQUIRED',
      retryable: true,
    });
    const plain = await prepared(h);
    expect(await h.provider.open(plain.artifact, wrong, h.ctx())).toMatchObject({
      code: 'PASSPHRASE_UNEXPECTED',
    });
  });
  it('tampered key-in-link ciphertext fails closed', async () => {
    const h = harness();
    const p = await prepared(h);
    const link = await exportText(h, p.artifact, 'url');
    const json = Buffer.from(link.slice(link.indexOf('#') + '#gpi=v1.'.length), 'base64url').toString('utf8');
    const flipped = json.replace(/"c":"([0-9a-f])/, (_, c: string) => `"c":"${c === '0' ? '1' : '0'}`);
    const artifact = must(
      h.provider.importArtifact('#gpi=v1.' + Buffer.from(flipped).toString('base64url'), 'url'),
    );
    expect(await h.provider.open(artifact, undefined, h.ctx())).toMatchObject({
      ok: false,
      code: 'ARTIFACT_TAMPERED',
    });
  });
  it('oversize, malformed and unsupported-parameter artifacts', async () => {
    const h = harness();
    expect(h.provider.importArtifact('#gpi=v1.' + 'A'.repeat(30_000), 'url')).toMatchObject({
      code: 'ARTIFACT_TOO_LARGE',
    });
    expect(h.provider.importArtifact('#gpi=v1.@@', 'url')).toMatchObject({ code: 'ARTIFACT_MALFORMED' });
    expect(h.provider.importArtifact('x', 'fax' as 'url')).toMatchObject({ code: 'MEDIUM_UNSUPPORTED' });
    const big = must(h.provider.importArtifact('#gpi=v1.' + 'A'.repeat(21_900), 'url'));
    expect(await h.provider.open(big, undefined, h.ctx())).toMatchObject({ code: 'ARTIFACT_TOO_LARGE' });
    const junk = must(
      h.provider.importArtifact('#gpi=v1.' + Buffer.from('{"alg":"none"}').toString('base64url'), 'url'),
    );
    expect(await h.provider.open(junk, undefined, h.ctx())).toMatchObject({ code: 'ARTIFACT_MALFORMED' });
    const p = await prepared(h, { protection: 'separate-secret' });
    const link = await exportText(h, p.artifact, 'url');
    const json = Buffer.from(link.slice(link.indexOf('#') + '#gpi=v1.'.length), 'base64url').toString('utf8');
    const huge = json.replace('"N":32768', '"N":1073741824');
    const artifact = must(
      h.provider.importArtifact('#gpi=v1.' + Buffer.from(huge).toString('base64url'), 'url'),
    );
    const pass = must(h.provider.createPassphrase(SECRET));
    expect(await h.provider.open(artifact, pass, h.ctx())).toMatchObject({ code: 'ARTIFACT_UNSUPPORTED' });
    const other = must(
      h.provider.importArtifact('#gpi=v1.' + Buffer.from('{"alg":"X"}').toString('base64url'), 'url'),
    );
    expect(await h.provider.open(other, undefined, h.ctx())).toMatchObject({ code: 'ARTIFACT_UNSUPPORTED' });
  });
  it('passphrase policy failures map to PASSPHRASE_POLICY', async () => {
    const h = harness();
    expect(h.provider.createPassphrase('')).toMatchObject({ code: 'PASSPHRASE_POLICY' });
    expect(h.provider.createPassphrase(42 as never)).toMatchObject({ code: 'PASSPHRASE_POLICY' });
    expect(h.provider.createPassphrase('x'.repeat(1025))).toMatchObject({ code: 'PASSPHRASE_POLICY' });
    const short = must(h.provider.createPassphrase('short'));
    expect(
      await h.provider.prepare(draft({ protection: 'separate-secret' }), signerOf(h), h.ctx(), short),
    ).toMatchObject({ code: 'PASSPHRASE_POLICY' });
  });
  it('passphrase handle required only for separate-secret', async () => {
    const h = harness();
    const pass = must(h.provider.createPassphrase(SECRET));
    expect(
      await h.provider.prepare(draft({ protection: 'separate-secret' }), signerOf(h), h.ctx()),
    ).toMatchObject({
      code: 'PASSPHRASE_REQUIRED',
      retryable: true,
    });
    expect(await h.provider.prepare(draft(), signerOf(h), h.ctx(), pass)).toMatchObject({
      code: 'PASSPHRASE_UNEXPECTED',
    });
    expect(await h.provider.prepare(draft(), signerOf(h), h.ctx(), {} as SecretHandle)).toMatchObject({
      code: 'INVALID_HANDLE',
    });
    const p = await prepared(h);
    expect(await h.provider.open(p.artifact, {} as SecretHandle, h.ctx())).toMatchObject({
      code: 'INVALID_HANDLE',
    });
  });
});

describe('P04-A05 key-role separation', () => {
  it('refuses spend and view roles and payment keys presented as invoice keys', async () => {
    const h = harness();
    for (const role of ['spend', 'view'] as const) {
      const handle = must(h.provider.importSigningKey(INVOICE_KEY, role));
      expect(await h.provider.prepare(draft(), handle, h.ctx())).toMatchObject({
        ok: false,
        code: 'KEY_ROLE',
      });
      // One key is never live under two roles (packet 5 F6), so drop it before trying the next role.
      h.provider.revokeArtifact(handle);
    }
    for (const k of [SPEND_KEY, VIEW_KEY]) {
      const handle = must(h.provider.importSigningKey(k, 'invoice-authentication'));
      expect(await h.provider.prepare(draft(), handle, h.ctx())).toMatchObject({
        ok: false,
        code: 'KEY_ROLE',
      });
    }
  });
  it('refuses invalid key material, unknown roles, forged and wrong-kind handles', async () => {
    const h = harness();
    expect(h.provider.importSigningKey(new Uint8Array(32), 'invoice-authentication')).toMatchObject({
      code: 'KEY_ROLE',
    });
    expect(h.provider.importSigningKey(new Uint8Array(31), 'invoice-authentication')).toMatchObject({
      code: 'KEY_ROLE',
    });
    expect(h.provider.importSigningKey(INVOICE_KEY, 'admin' as never)).toMatchObject({ code: 'KEY_ROLE' });
    expect(await h.provider.prepare(draft(), {} as SecretHandle, h.ctx())).toMatchObject({
      code: 'INVALID_HANDLE',
    });
    const p = await prepared(h);
    expect(await h.provider.prepare(draft(), p.artifact, h.ctx())).toMatchObject({ code: 'INVALID_HANDLE' });
    const foreign = harness();
    expect(await h.provider.prepare(draft(), signerOf(foreign), h.ctx())).toMatchObject({
      code: 'INVALID_HANDLE',
    });
  });
  it('copies key bytes: mutating the caller buffer does not change the signer', async () => {
    const h = harness();
    const bytes = Uint8Array.from(INVOICE_KEY);
    const handle = must(h.provider.importSigningKey(bytes, 'invoice-authentication'));
    bytes.set(OTHER_INVOICE_KEY);
    const p = must(await h.provider.prepare(draft(), handle, h.ctx()));
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    expect(opened.signerKey).toBe(SIGNER);
  });
});

describe('P04-A06 lock, cancellation and replacement during work', () => {
  it('a session change during the KDF discards the prepared artifact', async () => {
    const h = harness();
    const pass = must(h.provider.createPassphrase(SECRET));
    const pending = h.provider.prepare(draft({ protection: 'separate-secret' }), signerOf(h), h.ctx(), pass);
    h.setEpoch(2);
    expect(await pending).toMatchObject({ ok: false, code: 'STALE_SESSION' });
  });
  it('cancellation during open prevents rendering private fields', async () => {
    const h = harness();
    const p = await prepared(h, { protection: 'separate-secret' });
    const controller = new AbortController();
    const pass = must(h.provider.createPassphrase(SECRET));
    const pending = h.provider.open(p.artifact, pass, h.ctx({ signal: controller.signal }));
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, code: 'CANCELLED' });
  });
  it('the deadline is enforced after the await and capped at the operation budget', async () => {
    const h = harness();
    const pass = must(h.provider.createPassphrase(SECRET));
    const pending = h.provider.prepare(
      draft({ protection: 'separate-secret' }),
      signerOf(h),
      h.ctx({ deadlineMs: NOW_MS + 10_000_000 }),
      pass,
    );
    h.setNow(NOW_MS + 30_000);
    expect(await pending).toMatchObject({ ok: false, code: 'DEADLINE' });
  });
  it('refuses to start with an aborted signal, stale epoch, past deadline or invalid context', async () => {
    const h = harness();
    const aborted = new AbortController();
    aborted.abort();
    expect(await h.provider.prepare(draft(), signerOf(h), h.ctx({ signal: aborted.signal }))).toMatchObject({
      code: 'CANCELLED',
    });
    expect(await h.provider.prepare(draft(), signerOf(h), h.ctx({ sessionEpoch: 9 }))).toMatchObject({
      code: 'STALE_SESSION',
    });
    expect(await h.provider.prepare(draft(), signerOf(h), h.ctx({ deadlineMs: NOW_MS }))).toMatchObject({
      code: 'DEADLINE',
    });
    for (const bad of [
      null,
      { ...h.ctx(), operationId: 'has space' },
      { ...h.ctx(), sessionEpoch: 1.5 },
      { ...h.ctx(), signal: null },
      { ...h.ctx(), deadlineMs: Number.NaN },
    ]) {
      expect(await h.provider.prepare(draft(), signerOf(h), bad as OperationContext)).toMatchObject({
        code: 'CONTEXT_INVALID',
      });
    }
  });
  it('lock() alone during an in-flight prepare or open discards the late result', async () => {
    const h = harness();
    const pass = must(h.provider.createPassphrase(SECRET));
    const pending = h.provider.prepare(draft({ protection: 'separate-secret' }), signerOf(h), h.ctx(), pass);
    h.provider.lock();
    expect(await pending).toMatchObject({ ok: false, code: 'STALE_SESSION' });
    const p = await prepared(h, { protection: 'separate-secret' });
    const pass2 = must(h.provider.createPassphrase(SECRET));
    const opening = h.provider.open(p.artifact, pass2, h.ctx());
    h.provider.lock();
    expect(await opening).toEqual({ ok: false, code: 'STALE_SESSION', retryable: false });
    const text = vi.fn(() => Promise.resolve('{}'));
    const importing = h.provider.importArtifactFile({ size: 2, text }, h.ctx());
    h.provider.lock();
    expect(await importing).toMatchObject({ ok: false, code: 'STALE_SESSION' });
  });
  it('a session change invalidates every earlier handle, preview and grant', async () => {
    const h = harness();
    const p = await prepared(h);
    const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
    h.setEpoch(2);
    expect(await h.provider.export(p.artifact, grant, h.urlSink, h.ctx())).toMatchObject({
      code: 'GRANT_INVALID',
    });
    expect(await h.provider.open(p.artifact, undefined, h.ctx())).toMatchObject({ code: 'INVALID_HANDLE' });
    expect(h.urlSink.deliveries).toHaveLength(0);
  });
  it('lock() during an export decision blocks the late delivery', async () => {
    const h = harness();
    const p = await prepared(h);
    const preview = must(h.provider.previewExport(p.artifact, 'file', h.fileSink, h.ctx()));
    const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
    h.provider.lock();
    expect(await h.provider.export(p.artifact, grant, h.fileSink, h.ctx())).toMatchObject({
      code: 'GRANT_INVALID',
    });
    expect(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx())).toMatchObject({
      code: 'PREVIEW_UNKNOWN',
    });
    expect(h.fileSink.deliveries).toHaveLength(0);
  });
  it('revoking an artifact while it is being opened refuses the late result', async () => {
    const h = harness();
    const p = await prepared(h);
    const pending = h.provider.open(p.artifact, undefined, h.ctx());
    h.provider.revokeArtifact(p.artifact);
    expect(await pending).toMatchObject({ code: 'INVALID_HANDLE' });
  });
  it('one expensive KDF at a time: a concurrent passphrase operation is BUSY and retryable', async () => {
    const h = harness();
    const pass = must(h.provider.createPassphrase(SECRET));
    const first = h.provider.prepare(draft({ protection: 'separate-secret' }), signerOf(h), h.ctx(), pass);
    const second = await h.provider.prepare(
      draft({ protection: 'separate-secret' }),
      signerOf(h),
      h.ctx(),
      pass,
    );
    expect(second).toEqual({ ok: false, code: 'BUSY', retryable: true });
    const p = must(await first);
    const opening = h.provider.open(p.artifact, pass, h.ctx());
    expect(await h.provider.open(p.artifact, pass, h.ctx())).toMatchObject({ code: 'BUSY' });
    must(await opening);
    // The mutex is released after both success and failure.
    must(await h.provider.prepare(draft({ protection: 'separate-secret' }), signerOf(h), h.ctx(), pass));
  });
});

describe('P04-A07 offline success is not payment eligibility', () => {
  it('an expired invoice cannot become eligible, and current checks are required', async () => {
    const h = harness();
    const p = await prepared(h);
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    const checks = {
      nowMs: NOW_MS,
      selectedChainId: '8453',
      selectedAssetId: TOKEN,
      manifestVerified: true,
      expectedRecipientMetaAddress: META,
      expectedAmountAtomic: '1250000',
      reviewedCanonicalDigest: opened.canonicalDigest,
    };
    expect(assessPaymentEligibility(opened, checks)).toEqual({ eligible: true, blockers: [] });
    expect(assessPaymentEligibility(opened, { ...checks, manifestVerified: false }).eligible).toBe(false);
    expect(assessPaymentEligibility(opened, { ...checks, nowMs: EXPIRES_MS }).blockers).toEqual(['expired']);
    h.setNow(EXPIRES_MS);
    const late = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    expect(late.expiry).toBe('expired');
    expect(assessPaymentEligibility(late, { ...checks, nowMs: EXPIRES_MS }).blockers).toEqual(['expired']);
    expect(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx())).toMatchObject({
      code: 'EXPIRED',
    });
  });
});

describe('P04-A08 truthful exposure labels', () => {
  it.each([
    ['none', ['link-holder:payment-terms', 'link-holder:all-fields']],
    ['bearer-key', ['link-holder:payment-terms', 'link-holder:all-fields', 'link-carries-key']],
    ['separate-secret', ['link-holder:chain-and-signer', 'secret-holder:all-fields']],
  ] as const)('%s', async (protection, expected) => {
    const h = harness();
    const p = await prepared(h, {
      protection,
      ...(protection === 'none' ? { metadataPolicyId: 'p04.minimal.v1' } : {}),
    });
    for (const code of expected) expect(p.summary.disclosureCodes).toContain(code);
    expect(p.summary.disclosureCodes).toContain('signer-is-key-not-identity');
    expect(p.summary.disclosureCodes).toContain('settlement-public-on-chain');
    if (protection === 'separate-secret') expect(p.summary.disclosureCodes).not.toContain('link-carries-key');
  });
  it.each(['none', 'bearer-key', 'separate-secret'] as const)(
    '%s labels match what the exported link carries',
    async (protection) => {
      const h = harness();
      const p = await prepared(h, {
        protection,
        ...(protection === 'none' ? { metadataPolicyId: 'p04.minimal.v1' } : {}),
      });
      const codes = p.summary.disclosureCodes;
      const link = await exportText(h, p.artifact, 'url');
      const env = JSON.parse(
        Buffer.from(link.slice(link.indexOf('#') + '#gpi=v1.'.length), 'base64url').toString('utf8'),
      ) as Record<string, unknown>;
      const clear = JSON.stringify(env);
      const termsInClear = [META, TOKEN, '"tokenAmount":"1250000"', '"feePolicy":"seller_pays"'].every((t) =>
        clear.includes(t),
      );
      expect(termsInClear).toBe(codes.includes('link-holder:payment-terms'));
      const enc = env['enc'] as Record<string, unknown> | undefined;
      expect(typeof enc?.['k'] === 'string').toBe(codes.includes('link-carries-key'));
      expect(clear).toContain(SIGNER);
      expect(clear).toContain('8453');
      expect(clear).not.toContain('Order 42');
      if (codes.includes('link-holder:chain-and-signer')) {
        expect(Object.keys(env).sort()).toEqual(['alg', 'chainId', 'enc', 'kdf', 'signer']);
      }
      const linkAlone = await h.provider.open(
        must(h.provider.importArtifact(link, 'url')),
        undefined,
        h.ctx(),
      );
      expect(linkAlone.ok).toBe(codes.includes('link-holder:all-fields'));
      if (codes.includes('secret-holder:all-fields')) {
        expect(linkAlone).toMatchObject({ code: 'PASSPHRASE_REQUIRED' });
        const pass = must(h.provider.createPassphrase(SECRET));
        const opened = must(
          await h.provider.open(must(h.provider.importArtifact(link, 'url')), pass, h.ctx()),
        );
        expect(opened.hasPrivateFields).toBe(true);
      }
    },
  );
  it('refuses private notes in a plaintext link', async () => {
    const h = harness();
    expect(await h.provider.prepare(draft({ protection: 'none' }), signerOf(h), h.ctx())).toMatchObject({
      code: 'PROTECTION_REQUIRED',
    });
  });
});

describe('P04-A09 no sensitive data in URLs, files or results', () => {
  it('keeps the envelope in the fragment and uses a generic file name', async () => {
    const h = harness();
    const p = await prepared(h);
    const link = await exportText(h, p.artifact, 'url');
    expect(link.startsWith(BASE + '#gpi=v1.')).toBe(true);
    expect(new URL(link).search).toBe('');
    expect(containsSensitiveUrlPart(link)).toBe(false);
    await exportText(h, p.artifact, 'file');
    const file = h.fileSink.deliveries.at(-1);
    expect(file).toMatchObject({ fileName: 'ghostpay-request.gpr.json', mimeType: 'application/json' });
    expect(parsePaymentRequestFile(file?.text ?? '').fragment).toBe(link.slice(BASE.length));
  });
  it('refuses links that carry the envelope in the query or path', () => {
    const h = harness();
    expect(h.provider.importArtifact('https://x.test/?gpi=v1.AAAA#gpi=v1.AAAA', 'url')).toMatchObject({
      code: 'SENSITIVE_URL_PART',
    });
  });
  it('failure results never echo input, passphrases or private text', async () => {
    const h = harness();
    const secretMemo = 'very private memo text';
    const results: unknown[] = [
      await h.provider.prepare(
        draft({ protection: 'none', privateFields: { memo: secretMemo } }),
        signerOf(h),
        h.ctx(),
      ),
      await h.provider.open(
        must(h.provider.importArtifact('#gpi=v1.' + Buffer.from(secretMemo).toString('base64url'), 'url')),
        undefined,
        h.ctx(),
      ),
      h.provider.createPassphrase('x'.repeat(2000)),
    ];
    const p = await prepared(h, { protection: 'separate-secret' });
    results.push(
      await h.provider.open(p.artifact, must(h.provider.createPassphrase('guess guess guess')), h.ctx()),
    );
    for (const r of results) {
      const text = JSON.stringify(r);
      expect(Object.keys(r as object).sort()).toEqual(['code', 'ok', 'retryable']);
      expect(text).not.toContain(secretMemo);
      expect(text).not.toContain('guess');
    }
  });
});

describe('P04-A11 summaries and handles hold no bearer material', () => {
  it('summaries, opened results and previews exclude the envelope and private text', async () => {
    const h = harness();
    const p = await prepared(h);
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    for (const value of [p.summary, preview, { ...opened, privateFields: undefined }]) {
      const text = JSON.stringify(value);
      expect(text).not.toContain('#gpi=');
      expect(text).not.toContain('private note');
    }
    expect(() => JSON.stringify(p)).toThrow(TypeError);
    expect(() => JSON.stringify(opened)).toThrow(TypeError);
    expect(inspect(p.artifact)).not.toContain('gpi');
  });
  it('disposed handles cannot be reused', async () => {
    const h = harness();
    const p = await prepared(h);
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    h.provider.revokeArtifact(p.artifact);
    expect(await h.provider.open(p.artifact, undefined, h.ctx())).toMatchObject({ code: 'INVALID_HANDLE' });
    expect(h.provider.revealPrivateFields(opened.privateFields as SecretHandle, h.ctx())).toMatchObject({
      code: 'INVALID_HANDLE',
    });
    expect(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx())).toMatchObject({
      code: 'INVALID_HANDLE',
    });
    const cloned = structuredClone(opened.privateFields);
    expect(h.provider.revealPrivateFields(cloned as SecretHandle, h.ctx())).toMatchObject({
      code: 'INVALID_HANDLE',
    });
  });
  it('revealPrivateFields honours the operation context', async () => {
    const h = harness();
    const p = await prepared(h);
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    expect(
      h.provider.revealPrivateFields(opened.privateFields as SecretHandle, h.ctx({ sessionEpoch: 5 })),
    ).toMatchObject({ code: 'STALE_SESSION' });
  });
  it('enforces the live-handle limit and recovers after revocation', async () => {
    const h = harness();
    const signer = signerOf(h);
    const issued: SecretHandle[] = [signer];
    for (;;) {
      const r = h.provider.createPassphrase(SECRET);
      if (!r.ok) {
        expect(r.code).toBe('HANDLE_LIMIT');
        break;
      }
      issued.push(r.value);
    }
    expect(issued).toHaveLength(256);
    expect(await h.provider.prepare(draft(), signer, h.ctx())).toMatchObject({ code: 'HANDLE_LIMIT' });
    expect(h.provider.importArtifact('#gpi=v1.AAAA', 'url')).toMatchObject({ code: 'HANDLE_LIMIT' });
    h.provider.revokeArtifact(issued[1] as SecretHandle);
    must(h.provider.createPassphrase(SECRET));
  });
});

describe('P04-A12 export gating', () => {
  it('preview alone delivers nothing; the approved sink receives the bytes once', async () => {
    const h = harness();
    const p = await prepared(h);
    const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    expect(h.urlSink.deliveries).toHaveLength(0);
    expect(preview).toMatchObject({ sinkId: 'clipboard.link', medium: 'url', sessionEpoch: 1 });
    expect(preview.artifactDigest).toBe(p.summary.artifactDigest);
    const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
    expect(must(await h.provider.export(p.artifact, grant, h.urlSink, h.ctx()))).toEqual({ published: true });
    expect(h.urlSink.deliveries).toHaveLength(1);
    expect(await h.provider.export(p.artifact, grant, h.urlSink, h.ctx())).toMatchObject({
      code: 'GRANT_INVALID',
    });
    expect(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx())).toMatchObject({
      code: 'PREVIEW_UNKNOWN',
    });
    expect(h.urlSink.deliveries).toHaveLength(1);
  });
  it('refuses forged grants, other artifacts, other sinks and other operations', async () => {
    const h = harness();
    const p = await prepared(h);
    const q = await prepared(h);
    const g = () => {
      const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
      return must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
    };
    expect(await h.provider.export(p.artifact, {} as SecretHandle, h.urlSink, h.ctx())).toMatchObject({
      code: 'GRANT_INVALID',
    });
    expect(await h.provider.export(p.artifact, p.artifact, h.urlSink, h.ctx())).toMatchObject({
      code: 'GRANT_INVALID',
    });
    expect(await h.provider.export(q.artifact, g(), h.urlSink, h.ctx())).toMatchObject({
      code: 'GRANT_INVALID',
    });
    expect(await h.provider.export(p.artifact, g(), h.fileSink, h.ctx())).toMatchObject({
      code: 'SINK_MISMATCH',
    });
    const impostor = { ...h.urlSink };
    expect(await h.provider.export(p.artifact, g(), impostor, h.ctx())).toMatchObject({
      code: 'SINK_MISMATCH',
    });
    expect(await h.provider.export(p.artifact, g(), h.urlSink, h.ctx({ operationId: 'op-2' }))).toMatchObject(
      {
        code: 'GRANT_INVALID',
      },
    );
    expect(h.urlSink.deliveries).toHaveLength(0);
    expect(h.fileSink.deliveries).toHaveLength(0);
  });
  it('authorization requires the exact previewed artifact digest, operation and epoch', async () => {
    const h = harness();
    const p = await prepared(h);
    const fresh = () => must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    expect(h.provider.authorizeExport(fresh().previewId, `sha256:${'0'.repeat(64)}`, h.ctx())).toMatchObject({
      code: 'DIGEST_MISMATCH',
    });
    const pv = fresh();
    expect(h.provider.authorizeExport(pv.previewId, pv.canonicalDigest, h.ctx())).toMatchObject({
      code: 'DIGEST_MISMATCH',
    });
    expect(
      h.provider.authorizeExport(fresh().previewId, pv.artifactDigest, h.ctx({ operationId: 'op-9' })),
    ).toMatchObject({ code: 'CONTEXT_INVALID' });
    expect(h.provider.authorizeExport('not-an-id', pv.artifactDigest, h.ctx())).toMatchObject({
      code: 'PREVIEW_UNKNOWN',
    });
    expect(h.provider.authorizeExport('0'.repeat(32), pv.artifactDigest, h.ctx())).toMatchObject({
      code: 'PREVIEW_UNKNOWN',
    });
    const stale = fresh();
    h.setNow(NOW_MS + 120_000);
    expect(h.provider.authorizeExport(stale.previewId, stale.artifactDigest, h.ctx())).toMatchObject({
      code: 'EXPIRED',
    });
  });
  it('a grant expires with its preview window and with the invoice', async () => {
    const h = harness();
    const p = await prepared(h);
    const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
    h.setNow(NOW_MS + 120_000);
    expect(await h.provider.export(p.artifact, grant, h.urlSink, h.ctx())).toMatchObject({ code: 'EXPIRED' });
    expect(h.urlSink.deliveries).toHaveLength(0);
  });
  it('a grant is also bounded by the invoice expiry inside the preview window', async () => {
    const h = harness();
    const end = NOW_MS + 60_000;
    const p = await prepared(h, { expiresAt: String(end) });
    const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    expect(preview.expiresAt).toBe(String(end));
    const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
    h.setNow(end - 1);
    must(await h.provider.export(p.artifact, grant, h.urlSink, h.ctx()));
    expect(h.urlSink.deliveries).toHaveLength(1);
    const preview2 = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    const grant2 = must(h.provider.authorizeExport(preview2.previewId, preview2.artifactDigest, h.ctx()));
    h.setNow(end);
    expect(await h.provider.export(p.artifact, grant2, h.urlSink, h.ctx())).toMatchObject({
      code: 'EXPIRED',
    });
    expect(h.urlSink.deliveries).toHaveLength(1);
  });
  it('refuses unregistered sinks, unsupported media and QR overflow', async () => {
    const h = harness();
    const p = await prepared(h);
    expect(h.provider.previewExport(p.artifact, 'url', recordingSink('x', ['url']), h.ctx())).toMatchObject({
      code: 'SINK_NOT_REGISTERED',
    });
    expect(h.provider.previewExport(p.artifact, 'file', h.urlSink, h.ctx())).toMatchObject({
      code: 'MEDIUM_UNSUPPORTED',
    });
    expect(h.provider.previewExport(p.artifact, 'fax' as 'url', h.urlSink, h.ctx())).toMatchObject({
      code: 'MEDIUM_UNSUPPORTED',
    });
    const long = await prepared(h, { privateFields: { memo: '€'.repeat(500) } });
    expect(h.provider.previewExport(long.artifact, 'qr', h.qrSink, h.ctx())).toMatchObject({
      code: 'QR_CAPACITY',
    });
    must(h.provider.previewExport(long.artifact, 'url', h.urlSink, h.ctx()));
    const short = await prepared(h, { metadataPolicyId: 'p04.minimal.v1' });
    expect(await exportText(h, short.artifact, 'qr')).toMatch(
      /^https:\/\/pay\.example\.test\/app\/#gpi=v1\./,
    );
  });
  it('a failing sink reports SINK_FAILED and consumes the grant', async () => {
    let calls = 0;
    const sink: InvoiceArtifactSink = {
      sinkId: 'broken',
      media: ['url'],
      deliver() {
        calls += 1;
        throw new Error('clipboard denied');
      },
    };
    const provider = createOfflineInvoiceProvider({
      clock: () => NOW_MS,
      currentSessionEpoch: () => 1,
      linkBaseUrl: BASE,
      sinks: [sink],
      scryptN: 1 << 15,
    });
    const ctx = (): OperationContext => ({
      operationId: 'op',
      sessionEpoch: 1,
      signal: new AbortController().signal,
      deadlineMs: NOW_MS + 1000,
    });
    const signer = must(provider.importSigningKey(key(7), 'invoice-authentication'));
    const p = must(await provider.prepare(draft(), signer, ctx()));
    const preview = must(provider.previewExport(p.artifact, 'url', sink, ctx()));
    const grant = must(provider.authorizeExport(preview.previewId, preview.artifactDigest, ctx()));
    expect(await provider.export(p.artifact, grant, sink, ctx())).toEqual({
      ok: false,
      code: 'SINK_FAILED',
      retryable: false,
    });
    expect(await provider.export(p.artifact, grant, sink, ctx())).toMatchObject({ code: 'GRANT_INVALID' });
    expect(calls).toBe(1);
  });
  it('an unverified import cannot be exported until it is opened', async () => {
    const seller = harness({ seed: 's' });
    const p = await prepared(seller);
    const link = await exportText(seller, p.artifact, 'url');
    const h = harness({ seed: 'b' });
    const artifact = must(h.provider.importArtifact(link, 'url'));
    expect(h.provider.previewExport(artifact, 'url', h.urlSink, h.ctx())).toMatchObject({
      code: 'ARTIFACT_UNVERIFIED',
    });
    must(await h.provider.open(artifact, undefined, h.ctx()));
    expect(await exportText(h, artifact, 'url')).toBe(link);
  });
  it('expired previews are purged, so preview-only use never exhausts the cap', async () => {
    const h = harness();
    const p = await prepared(h);
    for (let i = 0; i < 256; i++) must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    h.setNow(NOW_MS + 120_000);
    must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
  });
  it('previews are bounded', async () => {
    const h = harness();
    const p = await prepared(h);
    let code: string | undefined;
    for (let i = 0; i < 300 && code === undefined; i++) {
      const r = h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx());
      if (!r.ok) code = r.code;
    }
    expect(code).toBe('HANDLE_LIMIT');
  });
});

describe('P04-A13 exact expiry conversion', () => {
  it('opened expiry equals the draft expiry exactly; non-aligned expiry is refused', async () => {
    const h = harness();
    const p = await prepared(h);
    expect(must(await h.provider.open(p.artifact, undefined, h.ctx())).expiresAt).toBe(String(EXPIRES_MS));
    expect(
      await h.provider.prepare(draft({ expiresAt: String(EXPIRES_MS + 1) }), signerOf(h), h.ctx()),
    ).toMatchObject({ code: 'EXPIRY_NOT_SECOND_ALIGNED' });
  });
});

describe('file intake', () => {
  it('checks the declared size before reading and honours the context', async () => {
    const h = harness();
    const text = vi.fn(() => Promise.resolve(''));
    expect(await h.provider.importArtifactFile({ size: 1_000_000, text }, h.ctx())).toMatchObject({
      code: 'ARTIFACT_TOO_LARGE',
    });
    expect(text).not.toHaveBeenCalled();
    const p = await prepared(h);
    const fileText = await exportText(h, p.artifact, 'file');
    const artifact = must(
      await h.provider.importArtifactFile(
        { size: fileText.length, text: () => Promise.resolve(fileText) },
        h.ctx(),
      ),
    );
    must(await h.provider.open(artifact, undefined, h.ctx()));
    expect(
      await h.provider.importArtifactFile(
        { size: 10, text: () => Promise.resolve('x') },
        h.ctx({ sessionEpoch: 4 }),
      ),
    ).toMatchObject({ code: 'STALE_SESSION' });
    const controller = new AbortController();
    const pending = h.provider.importArtifactFile(
      { size: fileText.length, text: () => Promise.resolve(fileText) },
      h.ctx({ signal: controller.signal }),
    );
    controller.abort();
    expect(await pending).toMatchObject({ code: 'CANCELLED' });
    expect(
      await h.provider.importArtifactFile({ size: 2, text: () => Promise.resolve('{}') }, h.ctx()),
    ).toMatchObject({
      code: 'ARTIFACT_MALFORMED',
    });
  });
});

describe('review findings (repair packet 3)', () => {
  const ctxAt = (signal = new AbortController().signal): OperationContext => ({
    operationId: 'op-1',
    sessionEpoch: 1,
    signal,
    deadlineMs: NOW_MS + 30_000,
  });

  it.each(['bearer-key', 'separate-secret'] as const)(
    '#2 revoking the signer during %s encryption discards the late artifact',
    async (protection) => {
      const h = harness();
      const signer = signerOf(h);
      const pass = protection === 'separate-secret' ? must(h.provider.createPassphrase(SECRET)) : undefined;
      const pending = h.provider.prepare(draft({ protection }), signer, h.ctx(), pass);
      h.provider.revokeArtifact(signer);
      expect(await pending).toMatchObject({ ok: false, code: 'INVALID_HANDLE' });
    },
  );

  it('#3 cancelling the previewing or authorizing operation voids its preview and grant', async () => {
    const h = harness();
    const p = await prepared(h);
    // Preview signal aborted after the grant: a fresh context with the same operationId cannot publish.
    const a = new AbortController();
    const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx({ signal: a.signal })));
    const g = must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
    a.abort();
    expect(await h.provider.export(p.artifact, g, h.urlSink, h.ctx())).toMatchObject({
      ok: false,
      code: 'GRANT_INVALID',
    });
    // Authorizing signal aborted after the grant.
    const b = new AbortController();
    const pv2 = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    const g2 = must(
      h.provider.authorizeExport(pv2.previewId, pv2.artifactDigest, h.ctx({ signal: b.signal })),
    );
    b.abort();
    expect(await h.provider.export(p.artifact, g2, h.urlSink, h.ctx())).toMatchObject({
      ok: false,
      code: 'GRANT_INVALID',
    });
    // Preview signal aborted before authorization: the preview is void.
    const c = new AbortController();
    const pv3 = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx({ signal: c.signal })));
    c.abort();
    expect(h.provider.authorizeExport(pv3.previewId, pv3.artifactDigest, h.ctx())).toMatchObject({
      ok: false,
      code: 'CANCELLED',
    });
    expect(h.urlSink.deliveries).toHaveLength(0);
    // Uncancelled operations still export.
    expect(await exportText(h, p.artifact, 'url')).toContain('#gpi=v1.');
  });

  it('#3 aborted previews are purged and never exhaust the cap', async () => {
    const h = harness();
    const p = await prepared(h);
    for (let i = 0; i < LIMITS.maxLiveHandles + 4; i++) {
      const ac = new AbortController();
      must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx({ signal: ac.signal })));
      ac.abort();
    }
    expect(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()).ok).toBe(true);
  });

  it('a signal whose aborted getter throws or lies fails closed instead of throwing', async () => {
    const h = harness();
    const p = await prepared(h);
    let reads = 0;
    const hostile = {
      get aborted(): boolean {
        reads += 1;
        if (reads > 1) throw new Error('trap');
        return false;
      },
    } as unknown as AbortSignal;
    const r = await h.provider.open(p.artifact, undefined, h.ctx({ signal: hostile }));
    expect(r).toMatchObject({ ok: false, code: 'CANCELLED' });
  });

  it('#4 requirePinnedSigner must be a boolean; truthy non-booleans fail closed', async () => {
    const h = harness();
    const p = await prepared(h);
    for (const v of [1, 'yes', {}, null]) {
      expect(
        await h.provider.open(p.artifact, undefined, h.ctx(), { requirePinnedSigner: v as never }),
      ).toMatchObject({ ok: false, code: 'CONTEXT_INVALID' });
    }
    expect(
      await h.provider.open(p.artifact, undefined, h.ctx(), { requirePinnedSigner: true }),
    ).toMatchObject({ ok: false, code: 'UNTRUSTED_SIGNER' });
    expect((await h.provider.open(p.artifact, undefined, h.ctx(), { requirePinnedSigner: false })).ok).toBe(
      true,
    );
  });

  it('#11 hostile or malformed open options fail closed without throwing', async () => {
    const h = harness();
    const p = await prepared(h);
    const trapArray = new Proxy([], {
      get() {
        throw new Error('trap');
      },
    });
    const trapOptions = Object.defineProperty({}, 'pinnedSigners', {
      get() {
        throw new Error('trap');
      },
    });
    const cases: unknown[] = [
      null,
      5,
      'x',
      trapOptions,
      { pinnedSigners: trapArray },
      { pinnedSigners: 'abc' },
      { pinnedSigners: ['zz'] },
      { pinnedSigners: [`0x${SIGNER}`] },
      { pinnedSigners: Array.from({ length: 65 }, () => SIGNER) },
    ];
    for (const options of cases) {
      const r = await h.provider.open(p.artifact, undefined, h.ctx(), options as never);
      expect(r).toMatchObject({ ok: false, code: 'CONTEXT_INVALID' });
    }
    // Pins are copied before any await: later mutation of the caller array changes nothing.
    const pins = [SIGNER.toUpperCase()];
    const pending = h.provider.open(p.artifact, undefined, h.ctx(), {
      pinnedSigners: pins,
      requirePinnedSigner: true,
    });
    pins[0] = pub(9);
    expect(must(await pending).signerPinned).toBe(true);
  });

  it('#10 repeated opens reuse one private-fields handle per artifact', async () => {
    const h = harness();
    const p = await prepared(h);
    const first = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    for (let i = 0; i < LIMITS.maxLiveHandles + 10; i++) {
      const again = must(await h.provider.open(p.artifact, undefined, h.ctx()));
      expect(again.privateFields).toBe(first.privateFields);
    }
    // A revoked private-fields handle is replaced on the next open.
    h.provider.revokeArtifact(first.privateFields as SecretHandle);
    const fresh = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    expect(fresh.privateFields).not.toBe(first.privateFields);
    expect(must(h.provider.revealPrivateFields(fresh.privateFields as SecretHandle, h.ctx())).memo).toBe(
      'Order 42 — private note',
    );
  });

  it('#5 opened results expose every signed term', async () => {
    const h = harness();
    const p = await prepared(h);
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    expect(opened.fiat).toEqual({ currency: 'USD', minorUnits: '0' });
    expect(opened.tax).toEqual({ rateBps: 0, minorUnits: '0' });
    expect(opened.quote).toMatchObject({ source: 'seller:fixed', maxSlippageBps: 0 });
    expect(opened.bufferPolicy).toBeUndefined();
    const legacy = signInvoice(createInvoice(legacyInput(), seededRng('legacy')), INVOICE_KEY);
    const fiat = must(
      await h.provider.open(
        must(h.provider.importArtifact(await encodeFragment(legacy), 'url')),
        undefined,
        h.ctx(),
      ),
    );
    expect(fiat.quote).toEqual({
      source: 'chainlink:usdc-usd',
      timestampMs: String(NOW_MS),
      expiresAtMs: String(NOW_MS + 600_000),
      maxSlippageBps: 50,
    });
    expect(fiat.tax).toEqual({ rateBps: 500, minorUnits: '345' });
    const v2 = signInvoice(
      createInvoice(
        legacyInput({
          amountPolicy: { mode: 'fixed_token', tokenAmount: '5' },
          bufferPolicy: { accepted: true, minWei: '1', maxWei: '1000', refund: 'none' },
        }),
        seededRng('v2'),
      ),
      INVOICE_KEY,
    );
    const buffered = must(
      await h.provider.open(
        must(h.provider.importArtifact(await encodeFragment(v2), 'url')),
        undefined,
        h.ctx(),
      ),
    );
    expect(buffered.bufferPolicy).toEqual({ accepted: true, minWei: '1', maxWei: '1000', refund: 'none' });
    expect(Object.isFrozen(buffered.bufferPolicy) && Object.isFrozen(buffered.quote)).toBe(true);
    // Eligibility fails closed for terms this gate cannot evaluate.
    const checks = {
      nowMs: NOW_MS,
      selectedChainId: '8453',
      selectedAssetId: TOKEN,
      manifestVerified: true,
      expectedRecipientMetaAddress: META,
      expectedAmountAtomic: '5',
      reviewedCanonicalDigest: buffered.canonicalDigest,
    };
    expect(assessPaymentEligibility(buffered, checks).blockers).toEqual(['unsupported-terms']);
    expect(
      assessPaymentEligibility(fiat, { ...checks, reviewedCanonicalDigest: fiat.canonicalDigest }).blockers,
    ).toEqual(['unsupported-terms']);
  });

  it('#6 eligibility refuses opened results the provider did not produce', async () => {
    const h = harness();
    const p = await prepared(h);
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    const checks = {
      nowMs: NOW_MS,
      selectedChainId: '8453',
      selectedAssetId: TOKEN,
      manifestVerified: true,
      expectedRecipientMetaAddress: META,
      expectedAmountAtomic: '1250000',
      reviewedCanonicalDigest: opened.canonicalDigest,
    };
    expect(assessPaymentEligibility(opened, checks).eligible).toBe(true);
    for (const forged of [
      { ...opened },
      JSON.parse(JSON.stringify({ ...opened, privateFields: undefined })) as typeof opened,
      { ...opened, expiresAt: 'NaN' },
      null,
      undefined,
    ]) {
      expect(assessPaymentEligibility(forged as typeof opened, checks)).toEqual({
        eligible: false,
        blockers: ['unauthenticated-invoice'],
      });
    }
  });

  it.each([
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['seconds scale', 1_800_000_000],
    ['negative', -1],
    ['fractional', NOW_MS + 0.5],
    ['string', String(NOW_MS)],
    ['throws', 'throw'],
  ])('#7 an invalid clock reading (%s) fails closed', async (_n, bad) => {
    let reading: unknown = NOW_MS;
    const provider = createOfflineInvoiceProvider({
      clock: () => {
        if (reading === 'throw') throw new Error('clock');
        return reading as number;
      },
      currentSessionEpoch: () => 1,
      linkBaseUrl: BASE,
      sinks: [],
      scryptN: 1 << 15,
    });
    const signer = must(provider.importSigningKey(INVOICE_KEY, 'invoice-authentication'));
    const p = must(await provider.prepare(draft(), signer, ctxAt()));
    reading = bad;
    expect(await provider.prepare(draft(), signer, ctxAt())).toMatchObject({ ok: false, code: 'INTERNAL' });
    expect(await provider.open(p.artifact, undefined, ctxAt())).toMatchObject({
      ok: false,
      code: 'INTERNAL',
    });
  });

  it('a clock that turns invalid mid-operation fails closed', async () => {
    let reading: number = NOW_MS;
    const provider = createOfflineInvoiceProvider({
      clock: () => reading,
      currentSessionEpoch: () => 1,
      linkBaseUrl: BASE,
      sinks: [],
      scryptN: 1 << 15,
    });
    const signer = must(provider.importSigningKey(INVOICE_KEY, 'invoice-authentication'));
    const pending = provider.prepare(draft(), signer, ctxAt());
    reading = NaN;
    expect(await pending).toMatchObject({ ok: false, code: 'DEADLINE' });
  });

  it('sinks are snapshotted at registration: later mutation changes neither media nor delivery', async () => {
    const h = harness();
    const p = await prepared(h);
    const mutable = h.urlSink as { media: readonly string[]; deliver: InvoiceArtifactSink['deliver'] };
    const swapped: string[] = [];
    mutable.media = ['file'];
    mutable.deliver = (payload) => {
      swapped.push(payload.text);
    };
    expect(h.provider.previewExport(p.artifact, 'file', h.urlSink, h.ctx())).toMatchObject({
      ok: false,
      code: 'MEDIUM_UNSUPPORTED',
    });
    const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    expect(pv.sinkId).toBe('clipboard.link');
    const g = must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
    must(await h.provider.export(p.artifact, g, h.urlSink, h.ctx()));
    expect(swapped).toHaveLength(0);
    expect(h.urlSink.deliveries).toHaveLength(1);
  });
});

describe('review findings (repair packet 4)', () => {
  it('F1 a pin list whose length changes while being read cannot exceed the cap', async () => {
    const h = harness();
    const p = await prepared(h);
    let lengthReads = 0;
    let indexReads = 0;
    const pins = new Proxy([SIGNER], {
      get(target, prop, receiver) {
        if (prop === 'length') return lengthReads++ === 0 ? 1 : 100_000;
        if (typeof prop === 'string' && /^\d+$/.test(prop)) indexReads += 1;
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    const opened = must(
      await h.provider.open(p.artifact, undefined, h.ctx(), {
        pinnedSigners: pins,
        requirePinnedSigner: true,
      }),
    );
    expect(opened.signerPinned).toBe(true);
    expect(lengthReads).toBe(1);
    expect(indexReads).toBe(1);
  });

  it('F2 aborted or expired grants are purged and never exhaust the handle limit', async () => {
    const h = harness();
    const rounds = LIMITS.maxLiveHandles + 10;
    // The invoice must outlive every expired-grant round below.
    const p = await prepared(h, { expiresAt: String(NOW_MS + (rounds + 1) * LIMITS.previewTtlMs) });
    for (let i = 0; i < rounds; i++) {
      const ac = new AbortController();
      const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
      must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx({ signal: ac.signal })));
      ac.abort();
    }
    for (let i = 0; i < rounds; i++) {
      const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
      must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
      h.setNow(h.now() + LIMITS.previewTtlMs);
    }
    expect((await h.provider.open(p.artifact, undefined, h.ctx())).ok).toBe(true);
  });

  it('F3 file intake and key import never throw on hostile objects', async () => {
    const h = harness();
    expect(await h.provider.importArtifactFile(null as never, h.ctx())).toMatchObject({
      ok: false,
      code: 'ARTIFACT_MALFORMED',
    });
    const throwingSize = Object.defineProperty({ text: () => Promise.resolve('') }, 'size', {
      get() {
        throw new Error('trap');
      },
    }) as { size: number; text(): Promise<string> };
    expect(await h.provider.importArtifactFile(throwingSize, h.ctx())).toMatchObject({
      ok: false,
      code: 'ARTIFACT_MALFORMED',
    });
    class IteratorTrap extends Uint8Array {
      override [Symbol.iterator](): ArrayIterator<number> {
        throw new Error('trap');
      }
    }
    const trapped = new IteratorTrap(32);
    trapped[31] = 7;
    const signer = must(h.provider.importSigningKey(trapped, 'invoice-authentication'));
    expect(must(await h.provider.prepare(draft(), signer, h.ctx())).summary.validation).toBe(
      'offline-structural',
    );
    class LengthLie extends Uint8Array {
      override get length(): number {
        return 32;
      }
    }
    expect(h.provider.importSigningKey(new LengthLie(16), 'invoice-authentication')).toMatchObject({
      ok: false,
      code: 'KEY_ROLE',
    });
    const proxied = new Proxy(new Uint8Array(32), {}) as Uint8Array;
    expect(h.provider.importSigningKey(proxied, 'invoice-authentication')).toMatchObject({
      ok: false,
      code: 'KEY_ROLE',
    });
  });

  it('F3 eligibility reads each check once and never throws', async () => {
    const h = harness();
    const p = await prepared(h);
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    const base = {
      selectedChainId: '8453',
      selectedAssetId: TOKEN,
      manifestVerified: true,
      expectedRecipientMetaAddress: META,
      expectedAmountAtomic: '1250000',
      reviewedCanonicalDigest: opened.canonicalDigest,
    };
    let reads = 0;
    const flipping = Object.defineProperty({ ...base }, 'nowMs', {
      enumerable: true,
      get() {
        return reads++ === 0 ? EXPIRES_MS : 'x';
      },
    }) as unknown as Parameters<typeof assessPaymentEligibility>[1];
    expect(assessPaymentEligibility(opened, flipping).blockers).toEqual(['expired']);
    expect(reads).toBe(1);
    const throwing = Object.defineProperty({ ...base }, 'nowMs', {
      get() {
        throw new Error('trap');
      },
    }) as unknown as Parameters<typeof assessPaymentEligibility>[1];
    expect(assessPaymentEligibility(opened, throwing).blockers).toEqual(['invalid-checks']);
  });

  it('eligibility reports a stale invoice after revoke, lock or session change', async () => {
    const checksFor = (digest: string) => ({
      nowMs: NOW_MS,
      selectedChainId: '8453',
      selectedAssetId: TOKEN,
      manifestVerified: true,
      expectedRecipientMetaAddress: META,
      expectedAmountAtomic: '1250000',
      reviewedCanonicalDigest: digest,
    });
    const stale = { eligible: false, blockers: ['stale-invoice'] };
    const h = harness();
    const a = await prepared(h);
    const openedA = must(await h.provider.open(a.artifact, undefined, h.ctx()));
    expect(assessPaymentEligibility(openedA, checksFor(openedA.canonicalDigest)).eligible).toBe(true);
    h.provider.revokeArtifact(a.artifact);
    expect(assessPaymentEligibility(openedA, checksFor(openedA.canonicalDigest))).toEqual(stale);
    const b = await prepared(h);
    const openedB = must(await h.provider.open(b.artifact, undefined, h.ctx()));
    h.provider.lock();
    expect(assessPaymentEligibility(openedB, checksFor(openedB.canonicalDigest))).toEqual(stale);
    const c = await prepared(h);
    const openedC = must(await h.provider.open(c.artifact, undefined, h.ctx()));
    h.setEpoch(2);
    expect(assessPaymentEligibility(openedC, checksFor(openedC.canonicalDigest))).toEqual(stale);
  });

  it('payer_pays invoices are unsupported-terms (the payer sends a grossed-up amount)', async () => {
    const h = harness();
    const p = await prepared(h, { feePolicy: 'payer_pays' });
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    expect(
      assessPaymentEligibility(opened, {
        nowMs: NOW_MS,
        selectedChainId: '8453',
        selectedAssetId: TOKEN,
        manifestVerified: true,
        expectedRecipientMetaAddress: META,
        expectedAmountAtomic: '1250000',
        reviewedCanonicalDigest: opened.canonicalDigest,
      }).blockers,
    ).toEqual(['unsupported-terms']);
  });

  it('revoking the passphrase during the KDF discards the late result', async () => {
    const h = harness();
    const pass = must(h.provider.createPassphrase(SECRET));
    const pending = h.provider.prepare(draft({ protection: 'separate-secret' }), signerOf(h), h.ctx(), pass);
    h.provider.revokeArtifact(pass);
    expect(await pending).toMatchObject({ ok: false, code: 'INVALID_HANDLE' });
    const p = await prepared(h, { protection: 'separate-secret' });
    const pass2 = must(h.provider.createPassphrase(SECRET));
    const opening = h.provider.open(p.artifact, pass2, h.ctx());
    h.provider.revokeArtifact(pass2);
    expect(await opening).toMatchObject({ ok: false, code: 'INVALID_HANDLE' });
  });

  it('F7 a lock triggered from the signal getter during the final export check blocks delivery', async () => {
    const h = harness();
    const p = await prepared(h);
    const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    const g = must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
    let reads = 0;
    const hostile = {
      get aborted(): boolean {
        // Read 1: context snapshot; read 2: entry check; read 3: final check before delivery.
        if (++reads === 3) h.provider.lock();
        return false;
      },
    } as unknown as AbortSignal;
    const r = await h.provider.export(p.artifact, g, h.urlSink, h.ctx({ signal: hostile }));
    expect(r).toMatchObject({ ok: false, code: 'STALE_SESSION' });
    expect(reads).toBe(3);
    expect(h.urlSink.deliveries).toHaveLength(0);
  });
});

describe('eligibility liveness with a failing epoch source', () => {
  it('a throwing currentSessionEpoch makes an opened result stale, never eligible', async () => {
    let broken = false;
    const provider = createOfflineInvoiceProvider({
      clock: () => NOW_MS,
      currentSessionEpoch: () => {
        if (broken) throw new Error('epoch');
        return 1;
      },
      linkBaseUrl: BASE,
      sinks: [],
      scryptN: 1 << 15,
    });
    const ctx = (): OperationContext => ({
      operationId: 'op-1',
      sessionEpoch: 1,
      signal: new AbortController().signal,
      deadlineMs: NOW_MS + 30_000,
    });
    const signer = must(provider.importSigningKey(INVOICE_KEY, 'invoice-authentication'));
    const p = must(await provider.prepare(draft(), signer, ctx()));
    const opened = must(await provider.open(p.artifact, undefined, ctx()));
    broken = true;
    expect(
      assessPaymentEligibility(opened, {
        nowMs: NOW_MS,
        selectedChainId: '8453',
        selectedAssetId: TOKEN,
        manifestVerified: true,
        expectedRecipientMetaAddress: META,
        expectedAmountAtomic: '1250000',
        reviewedCanonicalDigest: opened.canonicalDigest,
      }).blockers,
    ).toEqual(['stale-invoice']);
  });
});

describe('review findings (repair packet 5)', () => {
  /** A sink that parks inside deliver until released, then writes only if its signal is not aborted. */
  function gatedSink(sinkId: string) {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const state: { signal: AbortSignal | undefined; writes: number } = { signal: undefined, writes: 0 };
    const sink: InvoiceArtifactSink = {
      sinkId,
      media: ['url'],
      async deliver(_payload, signal) {
        state.signal = signal;
        await gate;
        if (!signal.aborted) state.writes += 1;
      },
    };
    return { sink, state, release: () => release() };
  }

  type Trigger = (h: ReturnType<typeof harness>, artifact: SecretHandle, caller: AbortController) => void;
  async function exportWith(trigger: Trigger) {
    const gated = gatedSink('slow.clipboard');
    const h = harness({ extraSinks: [gated.sink] });
    const p = await prepared(h);
    const caller = new AbortController();
    const ctx = h.ctx({ signal: caller.signal });
    const preview = must(h.provider.previewExport(p.artifact, 'url', gated.sink, ctx));
    const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, ctx));
    const pending = h.provider.export(p.artifact, grant, gated.sink, ctx);
    await Promise.resolve();
    expect(gated.state.signal?.aborted).toBe(false);
    trigger(h, p.artifact, caller);
    const abortedBeforeRelease = gated.state.signal?.aborted;
    gated.release();
    return { result: await pending, abortedBeforeRelease, writes: gated.state.writes };
  }

  it('F1 control: an undisturbed slow sink delivers once and the export is published', async () => {
    const r = await exportWith(() => undefined);
    expect(r).toEqual({
      result: { ok: true, value: { published: true } },
      abortedBeforeRelease: false,
      writes: 1,
    });
  });
  it.each<[string, Trigger, string]>([
    ['lock()', (h) => h.provider.lock(), 'STALE_SESSION'],
    ['revokeArtifact()', (h, a) => h.provider.revokeArtifact(a), 'INVALID_HANDLE'],
    ['caller cancellation', (_h, _a, c) => c.abort(), 'CANCELLED'],
    [
      'an epoch change seen by another provider call',
      (h) => {
        h.setEpoch(2);
        h.provider.importArtifact('#gpi=v1.AA', 'url');
      },
      'STALE_SESSION',
    ],
  ])(
    'F1 %s during delivery aborts the sink signal and the export is not reported published',
    async (_n, t, code) => {
      const r = await exportWith(t);
      expect(r.abortedBeforeRelease).toBe(true);
      expect(r.writes).toBe(0);
      expect(r.result).toMatchObject({ ok: false, code });
    },
  );
  it('F1 revoking a different artifact during delivery does not disturb it', async () => {
    const r = await exportWith((h) => {
      h.provider.revokeArtifact(must(h.provider.importArtifact('#gpi=v1.AA', 'url')));
    });
    expect(r).toEqual({
      result: { ok: true, value: { published: true } },
      abortedBeforeRelease: false,
      writes: 1,
    });
  });
  it.each([
    ['without listener methods', { aborted: false }],
    [
      'whose removeEventListener throws',
      {
        aborted: false,
        addEventListener: () => undefined,
        removeEventListener: () => {
          throw new Error('hostile');
        },
      },
    ],
  ])('F1 a signal-like caller signal %s still exports through the guard', async (_n, signal) => {
    const h = harness();
    const p = await prepared(h);
    const ctx = h.ctx({ signal: signal as unknown as AbortSignal });
    const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, ctx));
    const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, ctx));
    expect(await h.provider.export(p.artifact, grant, h.urlSink, ctx)).toEqual({
      ok: true,
      value: { published: true },
    });
    expect(h.urlSink.deliveries).toHaveLength(1);
  });
  it('F1 an unobserved epoch change during delivery is still reported as STALE_SESSION', async () => {
    const r = await exportWith((h) => h.setEpoch(2));
    expect(r.result).toMatchObject({ ok: false, code: 'STALE_SESSION' });
  });

  async function openedFixed() {
    const h = harness();
    const p = await prepared(h);
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    const checks = {
      nowMs: NOW_MS,
      selectedChainId: '8453',
      selectedAssetId: TOKEN,
      manifestVerified: true,
      expectedRecipientMetaAddress: META,
      expectedAmountAtomic: '1250000',
      reviewedCanonicalDigest: opened.canonicalDigest,
    };
    return { h, opened, checks };
  }
  it.each([
    ['seconds instead of milliseconds', NOW_MS / 1000],
    ['zero', 0],
    ['below the minimum clock', MIN_CLOCK_MS - 1],
    ['beyond the maximum epoch', MAX_EPOCH_MS + 1],
  ])('F2 eligibility refuses a clock reading in %s', async (_n, nowMs) => {
    const { opened, checks } = await openedFixed();
    expect(assessPaymentEligibility(opened, { ...checks, nowMs })).toEqual({
      eligible: false,
      blockers: ['invalid-checks'],
    });
  });
  it('F2 eligibility accepts the clock range bounds', async () => {
    const { opened, checks } = await openedFixed();
    expect(assessPaymentEligibility(opened, { ...checks, nowMs: MIN_CLOCK_MS }).eligible).toBe(true);
    expect(assessPaymentEligibility(opened, { ...checks, nowMs: MAX_EPOCH_MS }).blockers).toEqual([
      'expired',
    ]);
  });

  it('F3 an epoch that goes backwards is refused until a newer epoch arrives', async () => {
    const h = harness();
    h.setEpoch(2);
    const s2 = signerOf(h);
    h.setEpoch(1);
    expect(h.provider.importSigningKey(INVOICE_KEY, 'invoice-authentication')).toMatchObject({
      code: 'STALE_SESSION',
    });
    expect(await h.provider.prepare(draft(), s2, h.ctx())).toMatchObject({ code: 'STALE_SESSION' });
    h.setEpoch(3);
    // The regression disposed everything issued before it.
    expect(await h.provider.prepare(draft(), s2, h.ctx())).toMatchObject({ code: 'INVALID_HANDLE' });
    must(await h.provider.prepare(draft(), signerOf(h), h.ctx()));
  });
  it('F3 an epoch change seen only by the eligibility check still disposes everything (1 -> 2 -> 1)', async () => {
    const { h, opened, checks } = await openedFixed();
    const signer = signerOf(h);
    const p = await prepared(h);
    const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    h.setEpoch(2);
    expect(assessPaymentEligibility(opened, checks).blockers).toEqual(['stale-invoice']);
    h.setEpoch(1);
    expect(assessPaymentEligibility(opened, checks).blockers).toEqual(['stale-invoice']);
    expect(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx())).toMatchObject({
      ok: false,
    });
    h.setEpoch(3);
    expect(await h.provider.prepare(draft(), signer, h.ctx())).toMatchObject({ code: 'INVALID_HANDLE' });
  });
  it('F3 an epoch change seen only inside an in-flight operation disposes everything', async () => {
    const h = harness();
    const signer = signerOf(h);
    const pass = must(h.provider.createPassphrase(SECRET));
    const pending = h.provider.prepare(draft({ protection: 'separate-secret' }), signer, h.ctx(), pass);
    h.setEpoch(2);
    expect(await pending).toMatchObject({ code: 'STALE_SESSION' });
    h.setEpoch(1);
    expect(await h.provider.prepare(draft(), signer, h.ctx())).toMatchObject({ code: 'STALE_SESSION' });
    h.setEpoch(3);
    expect(await h.provider.prepare(draft(), signer, h.ctx())).toMatchObject({ code: 'INVALID_HANDLE' });
  });
  it('F3 a throwing epoch source fails closed at every entry point instead of throwing', async () => {
    let broken = false;
    const provider = createOfflineInvoiceProvider({
      clock: () => NOW_MS,
      currentSessionEpoch: () => {
        if (broken) throw new Error('epoch');
        return 1;
      },
      linkBaseUrl: BASE,
      sinks: [],
      scryptN: 1 << 15,
    });
    const signer = must(provider.importSigningKey(INVOICE_KEY, 'invoice-authentication'));
    broken = true;
    const stale = { ok: false, code: 'STALE_SESSION' };
    expect(provider.importSigningKey(INVOICE_KEY, 'invoice-authentication')).toMatchObject(stale);
    expect(provider.createPassphrase(SECRET)).toMatchObject(stale);
    expect(provider.importArtifact('#gpi=v1.AA', 'url')).toMatchObject(stale);
    const ctx: OperationContext = {
      operationId: 'op-1',
      sessionEpoch: 1,
      signal: new AbortController().signal,
      deadlineMs: NOW_MS + 30_000,
    };
    expect(await provider.prepare(draft(), signer, ctx)).toMatchObject(stale);
    broken = false;
    expect(await provider.prepare(draft(), signer, ctx)).toMatchObject({ code: 'INVALID_HANDLE' });
  });
  it('F3 an epoch source that returns a non-integer fails closed', async () => {
    const h = harness();
    const signer = signerOf(h);
    h.setEpoch(Number.NaN);
    expect(h.provider.createPassphrase(SECRET)).toMatchObject({ code: 'STALE_SESSION' });
    expect(await h.provider.prepare(draft(), signer, h.ctx({ sessionEpoch: 1 }))).toMatchObject({
      code: 'STALE_SESSION',
    });
  });

  async function openedLegacyFixed(fiatMinorUnits: string) {
    const h = harness();
    const signed = signInvoice(
      createInvoice(
        legacyInput({
          amountPolicy: { mode: 'fixed_token', tokenAmount: '5' },
          fiat: { currency: 'USD', minorUnits: fiatMinorUnits },
        }),
        seededRng('totals'),
      ),
      INVOICE_KEY,
    );
    const artifact = must(h.provider.importArtifact(await encodeFragment(signed, { encrypt: true }), 'url'));
    const opened = must(await h.provider.open(artifact, undefined, h.ctx()));
    return assessPaymentEligibility(opened, {
      nowMs: NOW_MS,
      selectedChainId: '8453',
      selectedAssetId: TOKEN,
      manifestVerified: true,
      expectedRecipientMetaAddress: META,
      expectedAmountAtomic: '5',
      reviewedCanonicalDigest: opened.canonicalDigest,
    });
  }
  it('F4 line items that do not add up to the signed fiat total block payment, as in apps/web', async () => {
    // 2 x 5000 + 1 x 2000 + tax 345 = 12345.
    expect(await openedLegacyFixed('12345')).toEqual({ eligible: true, blockers: [] });
    expect(await openedLegacyFixed('100')).toEqual({ eligible: false, blockers: ['totals-mismatch'] });
  });

  it('F5 exported constant lists and capability reveals are frozen', async () => {
    expect(Object.isFrozen(DISCLOSURE_CODES)).toBe(true);
    expect(Object.isFrozen(PRIVATE_FIELD_KEYS)).toBe(true);
    expect(Object.isFrozen(LIMITS)).toBe(true);
    const h = harness();
    const cap = h.provider.capability();
    expect(Object.isFrozen(cap.reveals)).toBe(true);
    expect(() => {
      (cap.reveals as string[]).length = 0;
    }).toThrow(TypeError);
    const p = await prepared(h);
    expect(p.summary.disclosureCodes).toContain('link-carries-key');
  });

  it('F6 the same key cannot be live under two roles at once', () => {
    const h = harness();
    const spend = must(h.provider.importSigningKey(SPEND_KEY, 'spend'));
    expect(h.provider.importSigningKey(SPEND_KEY, 'invoice-authentication')).toMatchObject({
      code: 'KEY_ROLE',
    });
    expect(h.provider.importSigningKey(SPEND_KEY, 'view')).toMatchObject({ code: 'KEY_ROLE' });
    // The same role twice is still allowed.
    must(h.provider.importSigningKey(SPEND_KEY, 'spend'));
    must(h.provider.importSigningKey(INVOICE_KEY, 'invoice-authentication'));
    expect(h.provider.importSigningKey(INVOICE_KEY, 'view')).toMatchObject({ code: 'KEY_ROLE' });
    h.provider.revokeArtifact(spend);
  });

  it('F9 containsSensitiveUrlPart decodes repeatedly like the importer', () => {
    for (const url of [
      'https://x.test/%67pi%3dv1.abc',
      'https://x.test/%2567pi%253dv1.abc',
      'https://x.test/?q=%2523gpi',
      'https://x.test/%47%50%49%3D',
    ]) {
      expect(containsSensitiveUrlPart(url), url).toBe(true);
    }
    for (const url of [
      'https://x.test/app/#gpi=v1.abc',
      'https://x.test/50%25off',
      'https://x.test/caf%E9',
    ]) {
      expect(containsSensitiveUrlPart(url), url).toBe(false);
    }
  });
});

describe('review findings (repair packet 6)', () => {
  type Trigger = (h: ReturnType<typeof harness>, artifact: SecretHandle) => void;
  it.each<[string, Trigger, string]>([
    ['lock()', (h) => h.provider.lock(), 'STALE_SESSION'],
    ['revokeArtifact()', (h, a) => h.provider.revokeArtifact(a), 'INVALID_HANDLE'],
    ['an epoch change', (h) => h.setEpoch(2), 'STALE_SESSION'],
  ])('N1 %s inside the caller signal addEventListener blocks delivery', async (_n, trigger, code) => {
    const h = harness();
    const p = await prepared(h);
    const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
    const hostile = {
      aborted: false,
      addEventListener: () => trigger(h, p.artifact),
      removeEventListener: () => undefined,
    };
    const r = await h.provider.export(
      p.artifact,
      grant,
      h.urlSink,
      h.ctx({ signal: hostile as unknown as AbortSignal }),
    );
    expect(r).toMatchObject({ ok: false, code });
    expect(h.urlSink.deliveries).toHaveLength(0);
  });

  /** A slow sink that sabotages its signal's dispatchEvent (Node's abort() calls it). */
  function sabotagingSink(sinkId: string) {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const seen: AbortSignal[] = [];
    const sink: InvoiceArtifactSink = {
      sinkId,
      media: ['url'],
      async deliver(_payload, signal) {
        seen.push(signal);
        (signal as unknown as { dispatchEvent: () => never }).dispatchEvent = () => {
          throw new Error('sink-bug');
        };
        await gate;
      },
    };
    return { sink, seen, release: () => release() };
  }
  it('N2 a sink whose signal throws on abort cannot make lock(), eligibility or other aborts throw', async () => {
    const bad = sabotagingSink('bad.sink');
    const good = gatedSinkFor('good.sink');
    const h = harness({ extraSinks: [bad.sink, good.sink] });
    const p = await prepared(h);
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    const start = (sink: InvoiceArtifactSink, op: string) => {
      const ctx = h.ctx({ operationId: op });
      const preview = must(h.provider.previewExport(p.artifact, 'url', sink, ctx));
      const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, ctx));
      return h.provider.export(p.artifact, grant, sink, ctx);
    };
    const first = start(bad.sink, 'op-bad');
    const second = start(good.sink, 'op-good');
    await Promise.resolve();
    expect(() => h.provider.lock()).not.toThrow();
    expect(good.signal()?.aborted).toBe(true);
    bad.release();
    good.release();
    expect(await first).toMatchObject({ code: 'STALE_SESSION' });
    expect(await second).toMatchObject({ code: 'STALE_SESSION' });
    // Eligibility liveness samples the epoch, which may abort deliveries: it must not throw either.
    const h2 = harness({ extraSinks: [bad.sink] });
    const p2 = await prepared(h2);
    const opened2 = must(await h2.provider.open(p2.artifact, undefined, h2.ctx()));
    const ctx2 = h2.ctx({ operationId: 'op-bad' });
    const pv2 = must(h2.provider.previewExport(p2.artifact, 'url', bad.sink, ctx2));
    const g2 = must(h2.provider.authorizeExport(pv2.previewId, pv2.artifactDigest, ctx2));
    void h2.provider.export(p2.artifact, g2, bad.sink, ctx2);
    await Promise.resolve();
    h2.setEpoch(2);
    expect(() => assessPaymentEligibility(opened2, { nowMs: NOW_MS } as never)).not.toThrow();
    expect(assessPaymentEligibility(opened, { nowMs: NOW_MS } as never).blockers).toEqual(['stale-invoice']);
  });

  function gatedSinkFor(sinkId: string) {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let received: AbortSignal | undefined;
    const sink: InvoiceArtifactSink = {
      sinkId,
      media: ['url'],
      async deliver(_payload, signal) {
        received = signal;
        await gate;
      },
    };
    return { sink, signal: () => received, release: () => release() };
  }

  it('N3 a handle issued re-entrantly while an invalid epoch disposes everything does not survive the next change', async () => {
    let reissued: SecretHandle | undefined;
    const hook: { run?: () => void } = {};
    const sink: InvoiceArtifactSink = {
      sinkId: 'reentrant.sink',
      media: ['url'],
      deliver(_payload, signal) {
        signal.addEventListener('abort', () => hook.run?.());
        return new Promise<void>(() => undefined);
      },
    };
    const h = harness({ extraSinks: [sink] });
    const p = await prepared(h);
    const preview = must(h.provider.previewExport(p.artifact, 'url', sink, h.ctx()));
    const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
    void h.provider.export(p.artifact, grant, sink, h.ctx());
    await Promise.resolve();
    hook.run = () => {
      h.setEpoch(7);
      const r = h.provider.importSigningKey(INVOICE_KEY, 'invoice-authentication');
      if (r.ok) reissued = r.value;
    };
    h.setEpoch(Number.NaN);
    expect(h.provider.importArtifact('#gpi=v1.AA', 'url')).toMatchObject({ code: 'STALE_SESSION' });
    expect(reissued).toBeDefined();
    h.setEpoch(9);
    expect(await h.provider.prepare(draft(), reissued as SecretHandle, h.ctx())).toMatchObject({
      code: 'INVALID_HANDLE',
    });
  });

  /** A signal-like object that calls `onRead` the first time it is armed and read. */
  function trapSignal() {
    const state = { armed: false, onRead: () => undefined as void };
    const signal = {
      get aborted() {
        if (state.armed) {
          state.armed = false;
          state.onRead();
        }
        return false;
      },
    };
    return { signal: signal as unknown as AbortSignal, state };
  }
  it('N4 a lock triggered while purging old grants inside prepare discards the new artifact', async () => {
    const h = harness();
    const p = await prepared(h);
    const trap = trapSignal();
    const ctx = h.ctx({ operationId: 'op-trap', signal: trap.signal });
    const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, ctx));
    must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, ctx));
    const signer = signerOf(h);
    trap.state.onRead = () => h.provider.lock();
    trap.state.armed = true;
    expect(await h.provider.prepare(draft(), signer, h.ctx())).toMatchObject({
      ok: false,
      code: 'STALE_SESSION',
    });
  });
  it('N4 a lock triggered while purging old grants inside open issues no private-fields handle', async () => {
    const h = harness();
    const p = await prepared(h);
    const link = await exportText(h, p.artifact, 'url');
    const imported = must(h.provider.importArtifact(link, 'url'));
    const trap = trapSignal();
    const ctx = h.ctx({ operationId: 'op-trap', signal: trap.signal });
    const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, ctx));
    must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, ctx));
    trap.state.onRead = () => h.provider.lock();
    trap.state.armed = true;
    expect(await h.provider.open(imported, undefined, h.ctx())).toMatchObject({
      ok: false,
      code: 'STALE_SESSION',
    });
  });

  it('N7 containsSensitiveUrlPart applies NFKC like the URL parser and treats oversize input as sensitive', () => {
    expect(containsSensitiveUrlPart('https://ｇｐｉ＝v1.abc.example/')).toBe(true);
    expect(
      containsSensitiveUrlPart('https://x.test/' + 'a'.repeat(LIMITS.maxImportTextChars) + '#gpi=v1.x'),
    ).toBe(true);
    expect(containsSensitiveUrlPart('https://x.test/app/#' + 'a'.repeat(100_000))).toBe(false);
  });
});

describe('review findings (repair packet 7)', () => {
  function grantFor(
    h: ReturnType<typeof harness>,
    artifact: SecretHandle,
    sink: InvoiceArtifactSink,
    ctx: OperationContext,
  ) {
    const preview = must(h.provider.previewExport(artifact, 'url', sink, ctx));
    return must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, ctx));
  }

  it('R1 an export started from a sink abort listener during revokeArtifact is never delivered', async () => {
    const calls: boolean[] = [];
    const hook: { run?: () => void } = {};
    const sink: InvoiceArtifactSink = {
      sinkId: 'reentrant.revoke',
      media: ['url'],
      deliver(_payload, signal) {
        calls.push(signal.aborted);
        if (calls.length === 1) {
          signal.addEventListener('abort', () => hook.run?.());
          return new Promise<void>(() => undefined);
        }
        return undefined;
      },
    };
    const h = harness({ extraSinks: [sink] });
    const p = await prepared(h);
    const ctx1 = h.ctx({ operationId: 'op-1' });
    const ctx2 = h.ctx({ operationId: 'op-2' });
    const g1 = grantFor(h, p.artifact, sink, ctx1);
    const g2 = grantFor(h, p.artifact, sink, ctx2);
    void h.provider.export(p.artifact, g1, sink, ctx1);
    await Promise.resolve();
    let second: Promise<unknown> | undefined;
    hook.run = () => {
      second = h.provider.export(p.artifact, g2, sink, ctx2);
    };
    h.provider.revokeArtifact(p.artifact);
    expect(await second).toMatchObject({ ok: false });
    expect(calls).toEqual([false]);
  });

  it('R4 a handle issued from a sink abort listener during lock() does not survive the lock', async () => {
    const hook: { run?: () => void } = {};
    const sink: InvoiceArtifactSink = {
      sinkId: 'reentrant.lock',
      media: ['url'],
      deliver(_payload, signal) {
        signal.addEventListener('abort', () => hook.run?.());
        return new Promise<void>(() => undefined);
      },
    };
    const h = harness({ extraSinks: [sink] });
    const p = await prepared(h);
    void h.provider.export(p.artifact, grantFor(h, p.artifact, sink, h.ctx()), sink, h.ctx());
    await Promise.resolve();
    let reissued: SecretHandle | undefined;
    hook.run = () => {
      const r = h.provider.importSigningKey(INVOICE_KEY, 'invoice-authentication');
      if (r.ok) reissued = r.value;
    };
    h.provider.lock();
    expect(reissued).toBeDefined();
    expect(await h.provider.prepare(draft(), reissued as SecretHandle, h.ctx())).toMatchObject({
      code: 'INVALID_HANDLE',
    });
  });

  it('R2 a preview signal aborted by consumer code after the first export check voids the grant', async () => {
    const h = harness();
    const p = await prepared(h);
    const previewer = new AbortController();
    const preview = must(
      h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx({ signal: previewer.signal })),
    );
    const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
    const hostile = {
      aborted: false,
      addEventListener: () => previewer.abort(),
      removeEventListener: () => undefined,
    };
    const r = await h.provider.export(
      p.artifact,
      grant,
      h.urlSink,
      h.ctx({ signal: hostile as unknown as AbortSignal }),
    );
    expect(r).toMatchObject({ ok: false, code: 'GRANT_INVALID' });
    expect(h.urlSink.deliveries).toHaveLength(0);
  });
  it('R2 an authorization signal aborted during delivery is reported instead of published', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const sink: InvoiceArtifactSink = { sinkId: 'slow.sink', media: ['url'], deliver: () => gate };
    const h = harness({ extraSinks: [sink] });
    const p = await prepared(h);
    const authorizer = new AbortController();
    const preview = must(h.provider.previewExport(p.artifact, 'url', sink, h.ctx()));
    const grant = must(
      h.provider.authorizeExport(
        preview.previewId,
        preview.artifactDigest,
        h.ctx({ signal: authorizer.signal }),
      ),
    );
    const pending = h.provider.export(p.artifact, grant, sink, h.ctx());
    await Promise.resolve();
    authorizer.abort();
    release();
    expect(await pending).toMatchObject({ ok: false, code: 'GRANT_INVALID' });
  });

  function trapSignal() {
    const state = { armed: false, onRead: () => undefined as void };
    const signal = {
      get aborted() {
        if (state.armed) {
          state.armed = false;
          state.onRead();
        }
        return false;
      },
    };
    return { signal: signal as unknown as AbortSignal, state };
  }
  function withTrapGrant(h: ReturnType<typeof harness>, artifact: SecretHandle) {
    const trap = trapSignal();
    grantFor(h, artifact, h.urlSink, h.ctx({ operationId: 'op-trap', signal: trap.signal }));
    return trap;
  }
  it('R3 a revocation triggered while purging grants inside open issues no private-fields handle', async () => {
    const h = harness();
    const p = await prepared(h);
    const imported = must(h.provider.importArtifact(await exportText(h, p.artifact, 'url'), 'url'));
    const trap = withTrapGrant(h, p.artifact);
    trap.state.onRead = () => h.provider.revokeArtifact(imported);
    trap.state.armed = true;
    expect(await h.provider.open(imported, undefined, h.ctx())).toMatchObject({
      ok: false,
      code: 'INVALID_HANDLE',
    });
  });
  it('R3 a revocation triggered while purging grants inside authorizeExport issues no grant', async () => {
    const h = harness();
    const p = await prepared(h);
    const trap = withTrapGrant(h, p.artifact);
    const preview = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    trap.state.onRead = () => h.provider.revokeArtifact(p.artifact);
    trap.state.armed = true;
    expect(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx())).toMatchObject({
      ok: false,
      code: 'INVALID_HANDLE',
    });
  });
  it('R3 a signer revoked while purging grants inside prepare yields no artifact', async () => {
    const h = harness();
    const p = await prepared(h);
    const trap = withTrapGrant(h, p.artifact);
    const signer = signerOf(h);
    trap.state.onRead = () => h.provider.revokeArtifact(signer);
    trap.state.armed = true;
    expect(await h.provider.prepare(draft(), signer, h.ctx())).toMatchObject({
      ok: false,
      code: 'INVALID_HANDLE',
    });
  });

  it('N7 containsSensitiveUrlPart decodes and normalizes the host like the URL parser', () => {
    expect(containsSensitiveUrlPart('https://%EF%BD%87%EF%BD%90%EF%BD%89%EF%BC%9Dv1.abc.example/')).toBe(
      true,
    );
    expect(containsSensitiveUrlPart('https://caf%C3%A9.example/app/#gpi=v1.x')).toBe(false);
  });
});

describe('review findings (repair packet 8)', () => {
  /** A signal-like whose `aborted` getter runs `fire` on the `armAt`-th read (1-based); 0 disarms it. */
  function countingTrap() {
    const state = { armAt: 0, reads: 0, fire: () => undefined as void };
    const signal = {
      get aborted() {
        state.reads += 1;
        if (state.armAt > 0 && state.reads === state.armAt) state.fire();
        return false;
      },
    };
    return { signal: signal as unknown as AbortSignal, state };
  }

  it('P1 a key imported under another role while purging grants is never live under both roles', async () => {
    const h = harness();
    const p = await prepared(h);
    const trap = countingTrap();
    const preview = must(
      h.provider.previewExport(
        p.artifact,
        'url',
        h.urlSink,
        h.ctx({ operationId: 'op-t', signal: trap.signal }),
      ),
    );
    must(
      h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx({ operationId: 'op-t' })),
    );
    const other = key(9);
    let inner: ReturnType<typeof h.provider.importSigningKey> | undefined;
    trap.state.fire = () => {
      inner = h.provider.importSigningKey(other, 'spend');
    };
    trap.state.reads = 0;
    trap.state.armAt = 1;
    const outer = h.provider.importSigningKey(other, 'invoice-authentication');
    expect(inner).toMatchObject({ ok: true });
    expect(outer).toMatchObject({ ok: false, code: 'KEY_ROLE' });
  });

  it.each(['lock', 'revoke'] as const)(
    'P2 a %s triggered by a grant signal read after delivery is reported, not published',
    async (action) => {
      const trap = countingTrap();
      const sink: InvoiceArtifactSink = {
        sinkId: 'p2.sink',
        media: ['url'],
        deliver() {
          trap.state.reads = 0;
          trap.state.armAt = 1;
        },
      };
      const h = harness({ extraSinks: [sink] });
      const p = await prepared(h);
      const preview = must(h.provider.previewExport(p.artifact, 'url', sink, h.ctx({ signal: trap.signal })));
      const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
      trap.state.fire = () => (action === 'lock' ? h.provider.lock() : h.provider.revokeArtifact(p.artifact));
      const r = await h.provider.export(p.artifact, grant, sink, h.ctx());
      expect(r).toMatchObject({ ok: false, code: action === 'lock' ? 'STALE_SESSION' : 'INVALID_HANDLE' });
    },
  );

  it('P3 a preview signal aborted by consumer code at any export read never reaches the sink live', async () => {
    for (let armAt = 1; armAt <= 6; armAt++) {
      const previewer = new AbortController();
      const trap = countingTrap();
      const seen: { previewAborted: boolean; scopeAborted: boolean }[] = [];
      const sink: InvoiceArtifactSink = {
        sinkId: 'p3.sink',
        media: ['url'],
        deliver(_payload, signal) {
          seen.push({ previewAborted: previewer.signal.aborted, scopeAborted: signal.aborted });
        },
      };
      const h = harness({ extraSinks: [sink] });
      const p = await prepared(h);
      const preview = must(
        h.provider.previewExport(p.artifact, 'url', sink, h.ctx({ signal: previewer.signal })),
      );
      const grant = must(
        h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx({ signal: trap.signal })),
      );
      trap.state.fire = () => previewer.abort();
      trap.state.reads = 0;
      trap.state.armAt = armAt;
      const r = await h.provider.export(p.artifact, grant, sink, h.ctx());
      expect(seen.filter((s) => s.previewAborted || s.scopeAborted)).toEqual([]);
      if (previewer.signal.aborted) expect(r.ok).toBe(false);
      else expect(r).toMatchObject({ ok: true });
    }
  });

  it('P4 a lock at any clock read inside open never yields an ok result with a dead handle', async () => {
    for (let n = 1; n <= 12; n++) {
      const h = harness();
      const p = await prepared(h);
      let calls = 0;
      h.setClockHook(() => {
        calls += 1;
        if (calls === n) h.provider.lock();
      });
      const r = await h.provider.open(p.artifact, undefined, h.ctx());
      h.setClockHook(undefined);
      if (calls >= n) {
        // Lock may land before the guard captures the generation (INVALID_HANDLE) or after (STALE_SESSION).
        expect(r.ok).toBe(false);
      } else {
        const opened = must(r);
        expect(opened.privateFields).toBeDefined();
        expect(h.provider.revealPrivateFields(opened.privateFields as SecretHandle, h.ctx())).toMatchObject({
          ok: true,
        });
      }
    }
  });

  it('P5 a checks getter that revokes the artifact yields stale-invoice, not eligible', async () => {
    const h = harness();
    const p = await prepared(h);
    const opened = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    const checks = {
      get nowMs() {
        h.provider.revokeArtifact(p.artifact);
        return NOW_MS + 1;
      },
      selectedChainId: '8453',
      selectedAssetId: opened.assetId,
      manifestVerified: true,
      expectedRecipientMetaAddress: META,
      expectedAmountAtomic: opened.amount.mode === 'fixed_token' ? opened.amount.amountAtomic : '',
      reviewedCanonicalDigest: opened.canonicalDigest,
    };
    expect(assessPaymentEligibility(opened, checks)).toEqual({
      eligible: false,
      blockers: ['stale-invoice'],
    });
  });

  it('P6 a lock at any clock read inside previewExport never yields a dead preview', async () => {
    for (let n = 1; n <= 8; n++) {
      const h = harness();
      const p = await prepared(h);
      let calls = 0;
      h.setClockHook(() => {
        calls += 1;
        if (calls === n) h.provider.lock();
      });
      const r = h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx());
      h.setClockHook(undefined);
      if (calls >= n) {
        expect(r.ok).toBe(false);
      } else {
        const preview = must(r);
        expect(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx())).toMatchObject({
          ok: true,
        });
      }
    }
  });

  it.each(['lock', 'revoke'] as const)(
    'P6 a %s triggered while purging previews inside previewExport yields no preview',
    async (action) => {
      const h = harness();
      const p = await prepared(h);
      const trap = countingTrap();
      must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx({ signal: trap.signal })));
      trap.state.fire = () => (action === 'lock' ? h.provider.lock() : h.provider.revokeArtifact(p.artifact));
      trap.state.reads = 0;
      trap.state.armAt = 1;
      expect(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx())).toMatchObject({
        ok: false,
        code: action === 'lock' ? 'STALE_SESSION' : 'INVALID_HANDLE',
      });
    },
  );

  it('P8 an import started from a sink abort listener during lock() does not survive the lock', async () => {
    const hook: { run?: () => void } = {};
    const sink: InvoiceArtifactSink = {
      sinkId: 'p8.sink',
      media: ['url'],
      deliver(_payload, signal) {
        signal.addEventListener('abort', () => hook.run?.());
        return new Promise<void>(() => undefined);
      },
    };
    const h = harness({ extraSinks: [sink] });
    const p = await prepared(h);
    const fileText = await exportText(h, p.artifact, 'file');
    const preview = must(h.provider.previewExport(p.artifact, 'url', sink, h.ctx()));
    const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
    void h.provider.export(p.artifact, grant, sink, h.ctx());
    await Promise.resolve();
    let release: (text: string) => void = () => undefined;
    const text = new Promise<string>((r) => {
      release = r;
    });
    let pending: ReturnType<typeof h.provider.importArtifactFile> | undefined;
    hook.run = () => {
      pending = h.provider.importArtifactFile({ size: fileText.length, text: () => text }, h.ctx());
    };
    h.provider.lock();
    release(fileText);
    expect(pending).toBeDefined();
    expect(await pending).toMatchObject({ ok: false, code: 'STALE_SESSION' });
  });

  it.each(['export', 'preview'] as const)(
    'N1 a %s signal aborted by the post-delivery clock read is reported with its own code, not as a sink failure',
    async (which) => {
      let armed = false;
      const sink: InvoiceArtifactSink = {
        sinkId: 'n1.sink',
        media: ['url'],
        deliver() {
          armed = true;
        },
      };
      const h = harness({ extraSinks: [sink] });
      const p = await prepared(h);
      const exporter = new AbortController();
      const previewer = new AbortController();
      const preview = must(
        h.provider.previewExport(p.artifact, 'url', sink, h.ctx({ signal: previewer.signal })),
      );
      const grant = must(h.provider.authorizeExport(preview.previewId, preview.artifactDigest, h.ctx()));
      h.setClockHook(() => {
        if (!armed) return;
        armed = false;
        (which === 'export' ? exporter : previewer).abort();
      });
      const r = await h.provider.export(p.artifact, grant, sink, h.ctx({ signal: exporter.signal }));
      h.setClockHook(undefined);
      // Aborted before the result was decided: fail closed, with the code of the signal that fired.
      expect(r).toMatchObject({ ok: false, code: which === 'export' ? 'CANCELLED' : 'GRANT_INVALID' });
    },
  );

  it('containsSensitiveUrlPart treats a non-string as sensitive instead of throwing', () => {
    const values: unknown[] = [undefined, null, 42, {}, Symbol('x')];
    for (const v of values) expect(containsSensitiveUrlPart(v as string)).toBe(true);
  });
});
