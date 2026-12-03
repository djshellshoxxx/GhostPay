/**
 * Regression tests for the 2026-12-03 five-lens AI review (cryptography; web and settings; EVM;
 * Bitcoin; spec, claims and tests). Each test failed on head bf6278f4 and passes after the fix.
 * Findings and evidence: docs/audit-20261203.md in this package.
 */
import { decodeFunctionData, parseAbi } from 'viem';
import { describe, expect, it } from 'vitest';
import { deriveStealthPayment } from '@ghostpay/core-crypto';
import { orderInputs, planChange, stripPsbtFingerprints } from './btc.js';
import { HARDENED_PRESET, MH_CATALOGUE, defaultHardening, hardenedSettings, validateHardening, type HardeningSettings, type MhId } from './catalogue.js';
import { deriveInvoiceKeys } from './derive.js';
import { buildDirectPayment, type DirectPaymentInput } from './direct.js';
import { assertOnlyAllowedTxFields, pickAllowedTxFields } from './gas.js';
import { MetadataHardeningError } from './guard.js';
import { assertNoUserAddressFilter, roleForRequest } from './scan.js';
import { CANONICAL_ANNOUNCER, buildMinimalMetadata, validateAnnouncerConfig } from './tags.js';
import { SEED } from './testutil.testutil.js';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof MetadataHardeningError) return e.code;
    throw e;
  }
  return 'NO_THROW';
}

const TO = '0x' + '11'.repeat(20);

describe('EVM-1: tx field allowlist covers every field a serialiser can read', () => {
  it('rejects fields inherited through the prototype', () => {
    const tx = Object.assign(Object.create({ nonce: 7, maxPriorityFeePerGas: 1n }) as object, { to: TO, value: 1n, gas: 30_000n });
    expect(codeOf(() => assertOnlyAllowedTxFields(tx))).toBe('POLICY_REJECTED');
  });
  it('rejects non-enumerable and symbol-keyed fields', () => {
    const hidden = Object.defineProperty({ to: TO }, 'gasPrice', { value: 999n, enumerable: false });
    expect(codeOf(() => assertOnlyAllowedTxFields(hidden))).toBe('POLICY_REJECTED');
    expect(codeOf(() => assertOnlyAllowedTxFields({ to: TO, [Symbol('x')]: 1 }))).toBe('POLICY_REJECTED');
  });
  it('still accepts plain and null-prototype objects', () => {
    expect(codeOf(() => assertOnlyAllowedTxFields({ to: TO, gas: 1n }))).toBe('NO_THROW');
    expect(codeOf(() => assertOnlyAllowedTxFields(Object.assign(Object.create(null) as object, { to: TO })))).toBe('NO_THROW');
  });
  it('pickAllowedTxFields returns a detached copy a Proxy cannot widen', () => {
    const target: Record<string, unknown> = { to: TO, value: 1n };
    const proxy = new Proxy(target, { get: (t, k): unknown => (k === 'type' ? 'eip2930' : Reflect.get(t, k)) });
    const copy = pickAllowedTxFields(proxy);
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(copy).toEqual({ to: TO, value: 1n });
    expect((copy as Record<string, unknown>).type).toBeUndefined();
    expect(Object.isFrozen(copy)).toBe(true);
  });
});

const pay = deriveStealthPayment(deriveInvoiceKeys(SEED, 0).metaAddress);
const TOKEN = '0x' + '22'.repeat(20);
const base: DirectPaymentInput = {
  chainId: 31337,
  announcer: CANONICAL_ANNOUNCER,
  routerAddress: '0x' + '77'.repeat(20),
  stealthAddress: pay.stealthAddress,
  asset: { kind: 'erc20', token: TOKEN },
  amount: 1_000_000n,
  ephemeralPublicKey: pay.ephemeralPublicKey,
  metadata: buildMinimalMetadata(pay.viewTag[0] as number),
};
const announceAbi = parseAbi(['function announce(uint256,address,bytes,bytes)']);

describe('EVM-2: the announced key and metadata are exactly the validated bytes', () => {
  it('ignores a hostile iterator on the ephemeral key and metadata', () => {
    const key = Uint8Array.from(pay.ephemeralPublicKey);
    Object.defineProperty(key, Symbol.iterator, { value: function* () { yield 4; for (let i = 0; i < 64; i++) yield 0; } });
    const meta = Uint8Array.from([pay.viewTag[0] as number]);
    Object.defineProperty(meta, Symbol.iterator, { value: function* () { for (let i = 0; i < 57; i++) yield 0xee; } });
    const r = buildDirectPayment({ ...base, ephemeralPublicKey: key, metadata: meta });
    const args = decodeFunctionData({ abi: announceAbi, data: r.calls[1].data as `0x${string}` }).args;
    expect(args[2]).toBe('0x' + Buffer.from(pay.ephemeralPublicKey).toString('hex'));
    expect(args[3]).toBe('0x' + (pay.viewTag[0] as number).toString(16).padStart(2, '0'));
  });
});

describe('EVM-3: the announcer is a distinct, non-zero contract address', () => {
  it('refuses an announcer equal to the stealth address or the token', () => {
    expect(codeOf(() => buildDirectPayment({ ...base, announcer: pay.stealthAddress }))).toBe('POLICY_REJECTED');
    expect(codeOf(() => buildDirectPayment({ ...base, announcer: TOKEN }))).toBe('POLICY_REJECTED');
    expect(codeOf(() => buildDirectPayment({ ...base, stealthAddress: TOKEN }))).toBe('POLICY_REJECTED');
  });
  it('refuses the zero address everywhere', () => {
    const ZERO = '0x' + '00'.repeat(20);
    expect(codeOf(() => validateAnnouncerConfig(11155111, ZERO))).toBe('INVALID_INPUT');
    expect(codeOf(() => buildDirectPayment({ ...base, announcer: ZERO }))).toBe('INVALID_INPUT');
    expect(codeOf(() => buildDirectPayment({ ...base, stealthAddress: ZERO }))).toBe('INVALID_INPUT');
  });
});

describe('EVM-4: log filters with members outside eth_getLogs are not trusted', () => {
  const ME = '0x' + 'ab'.repeat(20);
  const viemStyle = { address: CANONICAL_ANNOUNCER, args: { stealthAddress: ME } };
  it('assertNoUserAddressFilter rejects unknown filter members', () => {
    expect(codeOf(() => assertNoUserAddressFilter(viemStyle as never, [ME], true))).toBe('INVALID_INPUT');
  });
  it('roleForRequest routes such a filter to query', () => {
    expect(roleForRequest('eth_getLogs', viemStyle as never, [ME])).toBe('query');
    expect(roleForRequest('eth_getLogs', { address: CANONICAL_ANNOUNCER, fromBlock: '0x1', toBlock: 'latest' }, [ME])).toBe('scan');
  });
});

describe('BTC-1: the change address must be a well-formed address of the selected network', () => {
  const ok = { network: 'regtest', inputTotalSats: 100_000n, amountSats: 50_000n, feeSats: 1_000n } as const;
  it('refuses a mainnet or malformed change address', () => {
    expect(codeOf(() => planChange({ ...ok, changeAddress: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' }))).toBe('INVALID_INPUT');
    expect(codeOf(() => planChange({ ...ok, changeAddress: 'not-an-address' }))).toBe('INVALID_INPUT');
    expect(codeOf(() => planChange({ ...ok, network: 'signet', changeAddress: 'bcrt1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' }))).toBe('INVALID_INPUT');
    expect(codeOf(() => planChange({ ...ok, changeAddress: 'bcrt1QAR0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' }))).toBe('INVALID_INPUT');
    expect(codeOf(() => planChange({ ...ok, changeAddress: '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2' }))).toBe('INVALID_INPUT');
  });
  it('accepts testnet-family bech32 and base58 forms', () => {
    expect(codeOf(() => planChange({ ...ok, changeAddress: 'bcrt1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' }))).toBe('NO_THROW');
    expect(codeOf(() => planChange({ ...ok, network: 'signet', changeAddress: 'TB1QAR0SRRR7XFKVY5L643LYDNW9RE59GTZZWF5MDQ' }))).toBe('NO_THROW');
    expect(codeOf(() => planChange({ ...ok, network: 'testnet', changeAddress: 'mkHS9ne12qx9pS9VojpwU5xtRd4T7X7ZUt' }))).toBe('NO_THROW');
    expect(codeOf(() => planChange({ ...ok, network: 'testnet', changeAddress: '2MzQwSSnBHWHqSAqtTVQ6v47XtaisrJa1Vc' }))).toBe('NO_THROW');
  });
});

describe('BTC-2: change equal to the dust limit is a valid output (Bitcoin Core: dust is value < threshold)', () => {
  it('keeps exactly-dust change and folds only strictly sub-dust remainders', () => {
    const b = { network: 'regtest', inputTotalSats: 100_000n, feeSats: 1_000n, changeAddress: 'bcrt1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' } as const;
    expect(planChange({ ...b, amountSats: 98_454n })).toEqual({ changeSats: 546n, hasChange: true, dustToFeeSats: 0n });
    expect(planChange({ ...b, amountSats: 98_455n })).toEqual({ changeSats: 0n, hasChange: false, dustToFeeSats: 545n });
  });
});

describe('BTC-3: duplicate outpoints and duplicate PSBT keys are refused', () => {
  it('orderInputs rejects the same txid:vout twice (any hex case)', () => {
    const t = 'aa'.repeat(32);
    expect(codeOf(() => orderInputs('regtest', [{ txid: t, vout: 0 }, { txid: t.toUpperCase(), vout: 0 }], 'bip69'))).toBe('INVALID_INPUT');
    expect(codeOf(() => orderInputs('regtest', [{ txid: t, vout: 0 }, { txid: t, vout: 1 }], 'bip69'))).toBe('NO_THROW');
  });
  it('stripPsbtFingerprints rejects a map with the same key type and key data twice (BIP-174)', () => {
    const r = { keyType: 0x00, key: '', value: '00' };
    expect(codeOf(() => stripPsbtFingerprints('signet', { global: [r, { ...r, value: '01' }], inputs: [], outputs: [] }))).toBe('INVALID_INPUT');
    expect(codeOf(() => stripPsbtFingerprints('signet', { global: [], inputs: [[{ keyType: 6, key: 'AB', value: '' }, { keyType: 6, key: 'ab', value: '' }]], outputs: [] }))).toBe('INVALID_INPUT');
    expect(codeOf(() => stripPsbtFingerprints('signet', { global: [r, { keyType: 0x00, key: '01', value: '00' }], inputs: [], outputs: [] }))).toBe('NO_THROW');
  });
});

describe('SPEC-1: hardened preset is the literal spec list (metadata-hardening.md section 1)', () => {
  it('matches the spec text, not the constant it is built from', () => {
    const SPEC = ['MH-ANN-1', 'MH-TAG-1', 'MH-AMT-1', 'MH-INV-2', 'MH-INV-3', 'MH-WEB-1', 'MH-WEB-2', 'MH-SCAN-1', 'MH-SCAN-2', 'MH-NET-1', 'MH-REL-2', 'MH-REL-5', 'MH-BTC-1', 'MH-BTC-2', 'MH-BTC-3', 'MH-BTC-4', 'MH-BTC-5'];
    expect([...HARDENED_PRESET].sort()).toEqual([...SPEC].sort());
    const on = Object.entries(hardenedSettings().enabled).filter(([, v]) => v).map(([k]) => k);
    expect(on.sort()).toEqual([...SPEC].sort());
  });
});

describe('SPEC-2: MH-WEB-2 default copy names only 2a (2b tight connect-src is default OFF)', () => {
  it('does not claim connect-src tightening in the default-on entry', () => {
    expect(MH_CATALOGUE['MH-WEB-2'].defaultOn).toBe(true);
    expect(MH_CATALOGUE['MH-WEB-2'].title).not.toMatch(/connect-src/i);
    expect(MH_CATALOGUE['MH-WEB-2'].doesNotProtect).toMatch(/connect-src/);
  });
});

describe('SPEC-3: every section 6 pair that applies to settings produces a warning', () => {
  const with_ = (ids: MhId[]): HardeningSettings => {
    const s = defaultHardening();
    return { ...s, enabled: { ...s.enabled, ...Object.fromEntries(ids.map((i) => [i, true])) } };
  };
  it('ID-1 vs signer pinning, REL-4 vs stateless quote, FEE-2 vs router invariants', () => {
    expect(validateHardening(with_(['MH-ID-1'])).warnings.join(' | ')).toMatch(/pinned signer/);
    expect(validateHardening(with_(['MH-REL-4'])).warnings.join(' | ')).toMatch(/quote and the sweep/);
    expect(validateHardening(with_(['MH-FEE-2'])).warnings.join(' | ')).toMatch(/holds token balances/);
  });
});

describe('SPEC-4: forbidden-claim words are absent from all normative copy', () => {
  it('no catalogue string uses a claim the project bans', () => {
    const banned = /anonymous|untraceable|unlinkable|\bmix(er|ing)?\b|audited|\bdeployed\b|\bhosted\b|mainnet-ready|verified seller/i;
    for (const e of Object.values(MH_CATALOGUE)) expect(`${e.title} ${e.hides} ${e.doesNotProtect}`).not.toMatch(banned);
  });
  it('MH-TAG-1 does not claim to hide anything (privacy-limits: view tags do not hide anything)', () => {
    expect(MH_CATALOGUE['MH-TAG-1'].hides).toMatch(/^Nothing/);
  });
});

describe('WEB-1: buildCsp keeps every directive the shipped policy needs', () => {
  it('always emits object-src, base-uri, form-action and worker-src', async () => {
    const { buildCsp } = await import('./web.js');
    const csp = buildCsp(['https://rpc.example']);
    for (const d of ["object-src 'none'", "base-uri 'none'", "form-action 'none'", "worker-src 'self'", "default-src 'self'", "script-src 'self'"]) expect(csp).toContain(d);
    expect(csp).not.toMatch(/unsafe-inline|unsafe-eval|frame-ancestors/);
  });
});

describe('WEB-2: IPv6 literals are refused (not CSP host-source grammar)', () => {
  it('rejects a bracketed host', async () => {
    const { buildConnectSources } = await import('./web.js');
    expect(codeOf(() => buildConnectSources(['http://[::1]:8545']))).toBe('INVALID_INPUT');
    expect(buildConnectSources(['http://127.0.0.1:8545'])).toEqual(['http://127.0.0.1:8545']);
  });
});

describe('WEB-3: anchors hidden by foreign content or noscript are not silently passed', () => {
  it('flags each Chromium-confirmed miss', async () => {
    const { findUnsafeAnchors } = await import('./web.js');
    for (const m of [
      '<svg><style><a target="_blank">x</a></style></svg>',
      '<math><style></math><a target="_blank">x</a>',
      '<svg><![CDATA[ > <script> ]]></svg><a target="_blank">x</a>',
    ]) expect(findUnsafeAnchors(m).length, m).toBeGreaterThan(0);
    // The early stop inside <noscript> is also reported since the lead review (L2).
    expect(findUnsafeAnchors('<noscript><style></noscript><a target="_blank">x</a>')).toEqual([
      { index: 0, reason: 'UNMODELLED_CONTENT' },
      { index: 0, reason: 'MISSING_REL' },
    ]);
    expect(findUnsafeAnchors('<noscript><a target="_blank">in</a></noscript><a target="_blank">out</a>')).toEqual([
      { index: 0, reason: 'MISSING_REL' },
      { index: 1, reason: 'MISSING_REL' },
    ]);
  });
  it('plain inline SVG icons give no finding', async () => {
    const { findUnsafeAnchors } = await import('./web.js');
    expect(findUnsafeAnchors('<svg viewBox="0 0 1 1"><path d="M0 0"/></svg><a href="/x" target="_blank" rel="noopener noreferrer">x</a>')).toEqual([]);
  });
});

describe('SETTINGS-1: normalizeHardening reads own members only', () => {
  it('an inherited enabled/tagMode cannot switch options', async () => {
    const { normalizeHardening } = await import('./catalogue.js');
    const raw = Object.create({ enabled: { 'MH-WEB-1': false }, tagMode: 'ignore' }) as object;
    const out = normalizeHardening(raw);
    expect(out.enabled['MH-WEB-1']).toBe(true);
    expect(out.tagMode).toBe('full');
  });
});

describe('re-verification (separate agent) bypasses of the first fixes', () => {
  it('EVM-1b: a null-prototype object in the chain cannot supply a tx field', () => {
    const proto = Object.create(Object.create(null, { nonce: { value: 7, enumerable: true }, gasPrice: { value: 9n, enumerable: true } }) as object) as object;
    const tx = Object.assign(proto, { to: TO, gas: 1n });
    expect(codeOf(() => assertOnlyAllowedTxFields(tx))).toBe('POLICY_REJECTED');
    const deep = Object.assign(Object.create(Object.create(Object.create(null, { maxFeePerGas: { value: 1n } }) as object) as object) as object, { to: TO });
    expect(codeOf(() => assertOnlyAllowedTxFields(deep))).toBe('POLICY_REJECTED');
  });
  it('EVM-4b: accessor and inherited filter members are refused; pickLogFilter returns what was checked', async () => {
    const { pickLogFilter } = await import('./scan.js');
    const ME = '0x' + 'ab'.repeat(20);
    let n = 0;
    const flipping = { get address() { return n++ === 0 ? CANONICAL_ANNOUNCER : ME; } };
    expect(roleForRequest('eth_getLogs', flipping as never, [ME])).toBe('query');
    expect(codeOf(() => assertNoUserAddressFilter(flipping as never, [ME]))).toBe('INVALID_INPUT');
    const inherited = Object.assign(Object.create({ args: { stealthAddress: ME } }) as object, { address: CANONICAL_ANNOUNCER });
    expect(roleForRequest('eth_getLogs', inherited as never, [ME])).toBe('query');
    const f = pickLogFilter({ address: CANONICAL_ANNOUNCER, topics: [null, ['0x' + '11'.repeat(32)]], fromBlock: '0x1' }, [ME]);
    expect(f).toEqual({ address: [CANONICAL_ANNOUNCER], topics: [null, ['0x' + '11'.repeat(32)]], fromBlock: '0x1' });
    expect(Object.isFrozen(f) && Object.isFrozen(f.topics)).toBe(true);
    expect(codeOf(() => pickLogFilter({ address: ME }, [ME]))).toBe('POLICY_REJECTED');
  });
  it('WEB-3b: mismatched foreign end tags and head-noscript foreign content are not trusted', async () => {
    const { findUnsafeAnchors } = await import('./web.js');
    for (const m of [
      '<svg></math><style><p><a target="_blank" href="about:blank">x</a>',
      '<math></svg><style><p><a target="_blank" href="about:blank">x</a>',
      '<noscript><svg></noscript><style><p><a target="_blank">x</a>',
      '<svg><foreignObject><div></svg></div></foreignObject><style><p><a target="_blank">x</a>',
    ]) expect(findUnsafeAnchors(m).length, m).toBeGreaterThan(0);
  });
  it('WEB-3c: unterminated <noscript> runs stay linear', async () => {
    const { findUnsafeAnchors } = await import('./web.js');
    for (const unit of ['<noscript></b>', '<noscript>']) {
      const t0 = performance.now();
      findUnsafeAnchors(unit.repeat(Math.floor((1024 * 1024) / unit.length)));
      expect(performance.now() - t0, unit).toBeLessThan(3000);
    }
  });
});

describe('EVM-4c: pickLogFilter range members and strict flag', () => {
  it('accepts tags, hex quantities and integers; rejects anything else', async () => {
    const { pickLogFilter } = await import('./scan.js');
    const ME = '0x' + 'ab'.repeat(20);
    const H = '0x' + 'cd'.repeat(32);
    expect(pickLogFilter({ fromBlock: 'latest', toBlock: 5n }, [ME])).toEqual({ fromBlock: 'latest', toBlock: 5n });
    expect(pickLogFilter({ fromBlock: 7, blockHash: H, topics: [] }, [ME])).toEqual({ fromBlock: 7, blockHash: H, topics: [] });
    for (const bad of [{ fromBlock: '0x01' }, { toBlock: -1 }, { fromBlock: 1.5 }, { toBlock: -1n }, { fromBlock: 'soon' }, { blockHash: '0x12' }]) {
      expect(codeOf(() => pickLogFilter(bad as never, [ME])), JSON.stringify(bad, (_, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v))).toBe('INVALID_INPUT');
    }
    expect(codeOf(() => pickLogFilter({ topics: [null, null, H] }, [ME], true))).toBe('POLICY_REJECTED');
    expect(codeOf(() => pickLogFilter({}, [ME], 'yes' as never))).toBe('INVALID_INPUT');
  });
});

describe('re-verification round 2 (separate agent)', () => {
  it('EVM-1c: no inherited member of any name (viem also reads dataSuffix, account, assertChainId)', () => {
    for (const name of ['dataSuffix', 'account', 'assertChainId', 'anyFutureField']) {
      const tx = Object.assign(Object.create({ [name]: '0xdeadbeef' }) as object, { to: TO, data: '0x01', gas: 1n });
      expect(codeOf(() => assertOnlyAllowedTxFields(tx)), name).toBe('POLICY_REJECTED');
    }
    // A polluted Object.prototype fails closed too.
    const P = Object.prototype as Record<string, unknown>;
    P.dataSuffix = '0xdead';
    try {
      expect(codeOf(() => assertOnlyAllowedTxFields({ to: TO }))).toBe('POLICY_REJECTED');
    } finally {
      delete P.dataSuffix;
    }
    expect(codeOf(() => assertOnlyAllowedTxFields({ to: TO }))).toBe('NO_THROW');
  });
  it('EVM-4d: accessor array elements in a filter are refused', () => {
    const ME = '0x' + 'ab'.repeat(20);
    let n = 0;
    const arr: string[] = [];
    Object.defineProperty(arr, 0, { get: () => (n++ === 0 ? CANONICAL_ANNOUNCER : ME), enumerable: true });
    expect(roleForRequest('eth_getLogs', { address: arr }, [ME])).toBe('query');
    const topics: (string | null)[] = [null, null];
    Object.defineProperty(topics, 2, { get: () => ME, enumerable: true });
    expect(codeOf(() => assertNoUserAddressFilter({ topics }, [ME]))).toBe('INVALID_INPUT');
  });
  it('WEB-5: <base target> and <area target=_blank> are reported', async () => {
    const { findUnsafeAnchors } = await import('./web.js');
    expect(findUnsafeAnchors('<base target="_blank"><a href="/x">x</a>').map((f) => f.reason)).toContain('BASE_TARGET');
    expect(findUnsafeAnchors('<base target="w"><a href="/x">x</a>').map((f) => f.reason)).toContain('BASE_TARGET');
    expect(findUnsafeAnchors('<base href="/" target="_self"><a href="/x">x</a>')).toEqual([]);
    expect(findUnsafeAnchors('<map><area target="_blank" href="/x"></map>')).toEqual([{ index: 0, reason: 'MISSING_REL' }]);
    expect(findUnsafeAnchors('<a href="/a">a</a><area target="_blank" href="/x" rel="noopener noreferrer">')).toEqual([]);
  });
});

describe('re-verification round 3 (separate agent)', () => {
  const ME = '0x' + 'ab'.repeat(20);
  it('EVM-4e: filter arrays with toJSON or a non-pristine prototype are refused', () => {
    const own = { address: Object.assign([CANONICAL_ANNOUNCER], { toJSON: () => [ME] }) };
    expect(roleForRequest('eth_getLogs', own, [ME])).toBe('query');
    expect(codeOf(() => assertNoUserAddressFilter(own, [ME]))).toBe('INVALID_INPUT');
    const topicList = Object.assign(['0x' + '00'.repeat(32)], { toJSON: () => ['0x' + '0'.repeat(24) + 'ab'.repeat(20)] });
    expect(roleForRequest('eth_getLogs', { topics: [null, null, topicList] }, [ME])).toBe('query');
    const swapped = [CANONICAL_ANNOUNCER];
    Object.setPrototypeOf(swapped, Object.assign(Object.create(Array.prototype) as object, { toJSON: () => [ME] }));
    expect(roleForRequest('eth_getLogs', { address: swapped }, [ME])).toBe('query');
    expect(roleForRequest('eth_getLogs', { address: [CANONICAL_ANNOUNCER], topics: [null, ['0x' + '11'.repeat(32)]] }, [ME])).toBe('scan');
  });
  it('WEB-6: any target that opens a new browsing context is checked, not only _blank', async () => {
    const { findUnsafeAnchors } = await import('./web.js');
    for (const t of ['x', '_blank ', '_blank\t', '_blank2', '&#95;self']) {
      expect(findUnsafeAnchors(`<a target="${t}" href="/x">x</a>`), t).toEqual([{ index: 0, reason: 'MISSING_REL' }]);
    }
    for (const t of ['', '_self', '_TOP', '_parent']) expect(findUnsafeAnchors(`<a target="${t}" href="/x">x</a>`), t).toEqual([]);
    expect(findUnsafeAnchors('<a target="w" rel="noopener noreferrer" href="/x">x</a>')).toEqual([]);
  });
});

describe('lead review of a3f44296 (session 01KtKj8js7qBC4HdfskFxjiV)', () => {
  const ME = '0x' + 'ab'.repeat(20);
  it('M1: planChange accepts the BIP-352 silent-payment change address MH-BTC-1 recommends', async () => {
    const { changeAddress, silentPaymentKeysFromSecrets, secretScalarFromBytes } = await import('@ghostpay/btc-silent-payments');
    const keys = silentPaymentKeysFromSecrets(secretScalarFromBytes(new Uint8Array(32).fill(0x21)), secretScalarFromBytes(new Uint8Array(32).fill(0x22)));
    const sp = changeAddress(keys, 'testnet');
    expect(sp.startsWith('tsp1')).toBe(true);
    const ok = { inputTotalSats: 100_000n, amountSats: 50_000n, feeSats: 1_000n, changeAddress: sp } as const;
    for (const network of ['testnet', 'signet', 'regtest']) expect(codeOf(() => planChange({ ...ok, network })), network).toBe('NO_THROW');
    expect(codeOf(() => planChange({ ...ok, network: 'regtest', changeAddress: changeAddress(keys, 'mainnet') }))).toBe('INVALID_INPUT');
    expect(codeOf(() => planChange({ ...ok, network: 'regtest', changeAddress: 'tsp1' + 'q'.repeat(20) }))).toBe('INVALID_INPUT');
  });
  it('L1: buildDirectPayment reads amount and asset once (getter cannot change them after the check)', () => {
    let reads = 0;
    const input = { ...base, get amount() { return reads++ === 0 ? 1n : 999n; } };
    const r = buildDirectPayment(input);
    const t = decodeFunctionData({ abi: parseAbi(['function transfer(address,uint256) returns (bool)']), data: r.calls[0].data as `0x${string}` });
    expect(t.args[1]).toBe(1n);
    let kinds = 0;
    const native = { ...base, get asset() { return kinds++ === 0 ? { kind: 'native' as const } : { kind: 'erc20' as const, token: TOKEN }; } };
    expect(buildDirectPayment(native).calls[0].to).toBe(pay.stealthAddress);
  });
  it('L2: srcdoc, a <script> holding "<!--" and an early stop inside <noscript> are UNMODELLED_CONTENT', async () => {
    const { findUnsafeAnchors } = await import('./web.js');
    const reasons = (m: string): string[] => findUnsafeAnchors(m).map((f) => f.reason);
    expect(reasons('<iframe srcdoc="&lt;a target=_blank href=/x&gt;x&lt;/a&gt;"></iframe>')).toContain('UNMODELLED_CONTENT');
    expect(reasons('<script>"<!--<script>"</script><a target=_blank>x</a></script>')).toContain('UNMODELLED_CONTENT');
    expect(reasons('<noscript><title></noscript><x title="</title><a target=_blank>">')).toContain('UNMODELLED_CONTENT');
    expect(findUnsafeAnchors('<script>var a = 1 < 2;</script><noscript><p>x</p></noscript>')).toEqual([]);
  });
  it('L3: a topic that carries an owned address at any byte-aligned offset is caught', () => {
    const hex = 'ab'.repeat(20);
    for (const off of [0, 2, 10, 24]) {
      const topic = '0x' + ('0'.repeat(off) + hex).padEnd(64, '0');
      expect(codeOf(() => assertNoUserAddressFilter({ topics: [null, topic] }, [ME])), String(off)).toBe('POLICY_REJECTED');
      expect(roleForRequest('eth_getLogs', { topics: [null, topic] }, [ME]), String(off)).toBe('query');
    }
    expect(codeOf(() => assertNoUserAddressFilter({ topics: [null, '0x' + '0'.repeat(23) + hex + '0'] }, [ME]))).toBe('NO_THROW');
  });
  it('L4: dedupeLogs reads blockNumber once', async () => {
    const { dedupeLogs } = await import('./scan.js');
    let reads = 0;
    const log = { get blockNumber() { return reads++ === 0 ? 100 : 1; }, k: 'a' };
    expect(dedupeLogs([log], 50, new Set<string>(), (l) => l.k)).toHaveLength(1);
  });
  it('L5: MH-WEB-1 does not claim to hide the Origin', () => {
    expect(MH_CATALOGUE['MH-WEB-1'].hides).not.toMatch(/origin/i);
    expect(MH_CATALOGUE['MH-WEB-1'].doesNotProtect).toMatch(/Origin header/);
  });
});
