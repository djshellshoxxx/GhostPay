import { describe, expect, it } from 'vitest';
import { SettlementError } from '@ghostpay/settlement-provider';
import {
  INVENTORY_FORMAT_TAG,
  INVENTORY_VERSION,
  MAX_INVENTORY_BYTES,
  buildInventory,
  checkInventoryCompleteness,
  decodeInventory,
  encodeInventory,
  isVerifiedInventory,
  railgunWalletFingerprint,
} from './inventory.js';
import { ADDRESS_A, ADDRESS_B, baseInput, digestN, errReason, fingerprintOf, nodeSha256, txN } from './recovery.testutil.js';

const text = (b: Uint8Array): string => new TextDecoder().decode(b);
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

describe('wallet fingerprint', () => {
  it('is a domain-separated SHA-256 of the chain-agnostic 0zk address (checked against node:crypto)', async () => {
    expect(await railgunWalletFingerprint(ADDRESS_A)).toBe(fingerprintOf(ADDRESS_A));
    expect(await railgunWalletFingerprint(ADDRESS_A)).not.toBe(await railgunWalletFingerprint(ADDRESS_B));
    expect(fingerprintOf(ADDRESS_A)).not.toBe(nodeSha256(ADDRESS_A));
  });

  it('refuses anything that is not a lowercase 127-character 0zk string (never digests a seed phrase by mistake)', async () => {
    for (const bad of ['', 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about', ADDRESS_A.toUpperCase(),
      ADDRESS_A.slice(0, -1), `${ADDRESS_A}q`, ADDRESS_A.replace('0zk1', '0zk2'), `${ADDRESS_A.slice(0, -1)}b`, 42, null]) {
      expect(await errReason(() => railgunWalletFingerprint(bad as string))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    }
  });

  it('fails closed without WebCrypto', async () => {
    expect(await errReason(() => railgunWalletFingerprint(ADDRESS_A, null))).toBe('RUNTIME_UNSUPPORTED/DIGEST_UNAVAILABLE');
    expect(await errReason(() => railgunWalletFingerprint(ADDRESS_A, {} as never))).toBe('RUNTIME_UNSUPPORTED/DIGEST_UNAVAILABLE');
    const throwing = { digest: () => Promise.reject(new Error('boom')) };
    expect(await errReason(() => railgunWalletFingerprint(ADDRESS_A, throwing))).toBe('RUNTIME_UNSUPPORTED/DIGEST_UNAVAILABLE');
    const short = { digest: () => Promise.resolve(new ArrayBuffer(16)) };
    expect(await errReason(() => railgunWalletFingerprint(ADDRESS_A, short))).toBe('RUNTIME_UNSUPPORTED/DIGEST_UNAVAILABLE');
  });
});

describe('inventory build and canonical encoding', () => {
  it('round-trips through encode/decode and yields a verified, frozen record', async () => {
    const inv = buildInventory(baseInput());
    expect(isVerifiedInventory(inv)).toBe(false);
    const enc = await encodeInventory(inv);
    const dec = await decodeInventory(enc);
    expect(isVerifiedInventory(dec)).toBe(true);
    expect(dec).toEqual(inv);
    expect(dec.backupVersion).toBe(INVENTORY_VERSION);
    expect(Object.isFrozen(dec) && Object.isFrozen(dec.chains) && Object.isFrozen(dec.intents[0]!.nullifiers)).toBe(true);
    expect(await encodeInventory(dec)).toEqual(enc);
  });

  it('has a fixed, documented wire layout: tag/version line, digest line, canonical JSON body', async () => {
    // R1 fields at their defaults are not written: an inventory without them keeps its pre-R1 bytes exactly
    const preR1Chain = { chainId: 31337, creationBlock: 10, lastFullScanBlock: 120, lastFullScanAt: 1_800_000_000, lastActivityBlock: 100 };
    const enc = text(await encodeInventory(buildInventory(baseInput({ chains: [preR1Chain] }))));
    const [head, digest, body] = enc.split('\n');
    expect(head).toBe(`${INVENTORY_FORMAT_TAG}/v1`);
    expect(digest).toBe(nodeSha256(`${head!}\n${body!}`));
    expect(body).toBe(
      '{"walletFingerprint":"' + fingerprintOf(ADDRESS_A) + '","derivationIndex":0,"usesMnemonicPassword":false,"sequence":3,"journalCoverage":"complete",' +
      '"chains":[{"chainId":31337,"creationBlock":10,"lastFullScanBlock":120,"lastFullScanAt":1800000000,"lastActivityBlock":100}],' +
      '"intents":[{"intentDigest":"' + digestN(1) + '","chainId":31337,"state":"confirmed","everSubmitted":true,"txHash":"' + txN(1) + '",' +
      '"nullifiers":[{"treeNumber":0,"nullifier":"' + txN(11) + '"}],"includedBlock":100}]}',
    );
  });

  it('sorts chains, intents and nullifiers so equal content always encodes to equal bytes', async () => {
    const a = baseInput({
      chains: [
        { chainId: 11155111, creationBlock: 6_000_000, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null },
        { chainId: 31337, creationBlock: 10, lastFullScanBlock: 120, lastFullScanAt: 1_800_000_000, lastActivityBlock: 100 },
      ],
      intents: [
        { intentDigest: digestN(9), chainId: 31337, state: 'failed', everSubmitted: true, txHash: null, nullifiers: [{ treeNumber: 1, nullifier: txN(3) }, { treeNumber: 0, nullifier: txN(5) }], includedBlock: null },
        { intentDigest: digestN(2), chainId: 31337, state: 'abandoned', everSubmitted: false, txHash: null, nullifiers: [], includedBlock: null },
      ],
    });
    const b = { ...a, chains: [...a.chains].reverse(), intents: [...a.intents].reverse() };
    expect(await encodeInventory(buildInventory(a))).toEqual(await encodeInventory(buildInventory(b)));
    const inv = buildInventory(a);
    expect(inv.chains.map((c) => c.chainId)).toEqual([31337, 11155111]);
    expect(inv.intents.map((i) => i.intentDigest)).toEqual([digestN(2), digestN(9)]);
    expect(inv.intents[1]!.nullifiers.map((n) => n.treeNumber)).toEqual([0, 1]);
  });

  it('never stores secret material: the record has no seed, password, key or address field', async () => {
    const enc = text(await encodeInventory(buildInventory(baseInput())));
    expect(enc).not.toContain('0zk1');
    for (const k of ['mnemonic', 'password', 'encryptionKey', 'viewingKey', 'spendingKey', 'railgunAddress']) expect(enc).not.toContain(k);
    expect(await errReason(() => buildInventory({ ...baseInput(), mnemonic: 'x' } as never))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
  });

  it('rejects malformed fields with a fixed message (no input echoed)', async () => {
    const bad: Partial<Record<string, unknown>>[] = [
      { walletFingerprint: 'sha256:XYZ' }, { walletFingerprint: fingerprintOf(ADDRESS_A).toUpperCase() }, { derivationIndex: -1 },
      { derivationIndex: 2 ** 31 }, { derivationIndex: 1.5 }, { usesMnemonicPassword: 'no' }, { sequence: 0 }, { sequence: 2 ** 53 },
      { journalCoverage: 'partial' }, { chains: [] }, { chains: 'x' }, { intents: null },
      { chains: [{ chainId: 31337, creationBlock: -1, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }] },
      { chains: [{ chainId: 31337, creationBlock: 0, lastFullScanBlock: 5, lastFullScanAt: null, lastActivityBlock: null }] },
      { chains: [{ chainId: 31337, creationBlock: 0, lastFullScanBlock: null, lastFullScanAt: 5, lastActivityBlock: null }] },
      { chains: [{ chainId: 31337, creationBlock: 0, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null, extra: 1 }] },
      { chains: [{ chainId: 31337, creationBlock: 0, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null },
        { chainId: 31337, creationBlock: 0, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }] },
      { intents: [{ ...baseInput().intents[0]!, chainId: 11155111 }] },
      { intents: [{ ...baseInput().intents[0]!, state: 'pending' }] },
      { intents: [{ ...baseInput().intents[0]!, everSubmitted: false }] },
      { intents: [{ ...baseInput().intents[0]!, txHash: '0x1234' }] },
      { intents: [{ ...baseInput().intents[0]!, nullifiers: [{ treeNumber: 0, nullifier: txN(1) }, { treeNumber: 0, nullifier: txN(1) }] }] },
      { intents: [{ ...baseInput().intents[0]!, nullifiers: [{ treeNumber: 70000, nullifier: txN(1) }] }] },
      { intents: [{ ...baseInput().intents[0]!, everSubmitted: false, state: 'abandoned', includedBlock: 5 }] },
      { intents: [baseInput().intents[0]!, baseInput().intents[0]!] },
      // eslint-disable-next-line no-sparse-arrays
      { intents: [, baseInput().intents[0]!] },
    ];
    for (const over of bad) {
      const r = await errReason(() => buildInventory({ ...baseInput(), ...over }));
      expect(r, JSON.stringify(over)).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    }
    for (const notObject of [null, 1, 'x', [], undefined]) expect(await errReason(() => buildInventory(notObject as never))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
  });

  it('refuses mainnet and non-allowlisted chains (backups never widen chain scope)', async () => {
    const chain = (chainId: number) => ({ chains: [{ chainId, creationBlock: 0, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }], intents: [] });
    expect(await errReason(() => buildInventory(baseInput(chain(1))))).toBe('MAINNET_REFUSED');
    expect(await errReason(() => buildInventory(baseInput(chain(5))))).toBe('CHAIN_NOT_ALLOWED');
  });

  it('bounds hostile sizes', async () => {
    const many = Array.from({ length: 513 }, (_, i) => ({ intentDigest: digestN(i + 1), chainId: 31337, state: 'abandoned' as const, everSubmitted: false, txHash: null, nullifiers: [], includedBlock: null }));
    expect(await errReason(() => buildInventory(baseInput({ intents: many })))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    const nulls = Array.from({ length: 65 }, (_, i) => ({ treeNumber: 0, nullifier: txN(i + 1) }));
    expect(await errReason(() => buildInventory(baseInput({ intents: [{ ...baseInput().intents[0]!, nullifiers: nulls }] })))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    expect(await errReason(() => decodeInventory(new Uint8Array(MAX_INVENTORY_BYTES + 1)))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
  });
});

describe('inventory decoding fails closed', () => {
  const good = async (): Promise<string> => text(await encodeInventory(buildInventory(baseInput())));

  it('refuses an unknown future version without parsing the body, even when it is otherwise valid', async () => {
    const enc = await good();
    const v2 = enc.replace(`${INVENTORY_FORMAT_TAG}/v1\n`, `${INVENTORY_FORMAT_TAG}/v2\n`);
    expect(await errReason(() => decodeInventory(bytes(v2)))).toBe('INVALID_INPUT/INVENTORY_VERSION_UNSUPPORTED');
    // A v2 file whose body is not even JSON is refused the same way: the body is never touched.
    expect(await errReason(() => decodeInventory(bytes(`${INVENTORY_FORMAT_TAG}/v2\n\u0000binary`)))).toBe('INVALID_INPUT/INVENTORY_VERSION_UNSUPPORTED');
    expect(await errReason(() => decodeInventory(bytes(`${INVENTORY_FORMAT_TAG}/v999999\n`)))).toBe('INVALID_INPUT/INVENTORY_VERSION_UNSUPPORTED');
    for (const v of ['v0', 'v01', 'v', 'v1.0', 'v-1', 'V1', 'v1 ', 'v1000000']) {
      expect(await errReason(() => decodeInventory(bytes(enc.replace('/v1\n', `/${v}\n`))))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    }
  });

  it('detects any corruption of the body or digest (integrity)', async () => {
    const enc = await good();
    const [head, digest, body] = enc.split('\n') as [string, string, string];
    expect(await errReason(() => decodeInventory(bytes(`${head}\n${digest}\n${body.replace('"sequence":3', '"sequence":4')}`)))).toBe('INVALID_INPUT/INVENTORY_INTEGRITY');
    expect(await errReason(() => decodeInventory(bytes(`${head}\n${nodeSha256('other')}\n${body}`)))).toBe('INVALID_INPUT/INVENTORY_INTEGRITY');
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await errReason(() => decodeInventory(bytes(`${head}\n${digest}\n${body.slice(0, -1)}`)))).toBe('INVALID_INPUT/INVENTORY_INTEGRITY');
    expect(await errReason(() => decodeInventory(bytes(`${head}\n${digest}\n${body} `)))).toBe('INVALID_INPUT/INVENTORY_INTEGRITY');
  });

  it('refuses non-canonical bodies even when the digest was recomputed to match', async () => {
    const enc = await good();
    const [head, , body] = enc.split('\n') as [string, string, string];
    const reDigest = (b: string): Uint8Array => bytes(`${head}\n${nodeSha256(`${head}\n${b}`)}\n${b}`);
    const variants = [
      body.replace('{"walletFingerprint"', '{ "walletFingerprint"'),
      body.replace('"derivationIndex":0,', '"derivationIndex":0,"derivationIndex":0,'),
      body.replace('"derivationIndex":0,"usesMnemonicPassword":false', '"usesMnemonicPassword":false,"derivationIndex":0'),
      body.replace('"sequence":3', '"sequence":3.0'),
      body.replace('"sequence":3', '"sequence":"3"'),
      body.replace('}]}', '}],"note":"x"}'),
      JSON.stringify({ ...JSON.parse(body) as object, chains: (JSON.parse(body) as { chains: unknown[] }).chains }).replace('"chainId":31337', '"chainId":31337 '),
      '[]', 'null', '{}', '',
    ];
    for (const v of variants) expect(await errReason(() => decodeInventory(reDigest(v))), v.slice(0, 60)).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    // a digest-consistent body that names a mainnet chain is refused with the network policy code
    const mainnet = body.replace('"chainId":31337', '"chainId":1').replace('"chainId":31337', '"chainId":1');
    expect(await errReason(() => decodeInventory(reDigest(mainnet)))).toBe('MAINNET_REFUSED');
  });

  it('refuses wrong format tags, missing lines, invalid UTF-8 and non-bytes', async () => {
    const enc = await good();
    for (const s of [enc.replace(INVENTORY_FORMAT_TAG, 'ghostpay.railgun-recovery-inventorx'), enc.replace(/\n/g, '\r\n'), enc.split('\n').slice(0, 2).join('\n'),
      enc.replace('sha256:', 'sha512:'), 'x', '', `${INVENTORY_FORMAT_TAG}/v1`]) {
      expect(await errReason(() => decodeInventory(bytes(s)))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    }
    expect(await errReason(() => decodeInventory(new Uint8Array([0xff, 0xfe, 0x0a])))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
    for (const notBytes of ['text', null, [1, 2], new ArrayBuffer(4)]) expect(await errReason(() => decodeInventory(notBytes as never))).toBe('INVALID_INPUT/INVENTORY_MALFORMED');
  });

  it('a look-alike object never counts as verified', async () => {
    const forged = { ...(await decodeInventory(await encodeInventory(buildInventory(baseInput())))) };
    expect(isVerifiedInventory(forged)).toBe(false);
    expect(isVerifiedInventory(null)).toBe(false);
  });
});

describe('completeness', () => {
  it('a consistent inventory with a creation block is complete with no flags', () => {
    const c = checkInventoryCompleteness(buildInventory(baseInput()), { journal: [] });
    expect(c).toMatchObject({ complete: true, missingIntents: [], unreconcilable: [], flags: [] });
    expect(c.scanPlan).toEqual([{ chainId: 31337, startBlock: 10, source: 'creation-block', lastActivityBlock: 100 }]);
  });

  it('a missing creation block degrades to the deployment block scan and is flagged, not blocking', () => {
    const inv = buildInventory(baseInput({ chains: [{ chainId: 11155111, creationBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }], intents: [] }));
    const c = checkInventoryCompleteness(inv, { journal: [] });
    expect(c.complete).toBe(true);
    expect(c.scanPlan).toEqual([{ chainId: 11155111, startBlock: 5_784_866, source: 'deployment-block', lastActivityBlock: null }]);
    expect(c.flags).toEqual([{ chainId: 11155111, flag: 'creation-block-missing' }]);
  });

  it('a creation block after known activity would skip notes: it is ignored and the deployment block is used', () => {
    const inv = buildInventory(baseInput({ chains: [{ chainId: 31337, creationBlock: 150, lastFullScanBlock: 120, lastFullScanAt: 1_800_000_000, lastActivityBlock: 100 }] }));
    const c = checkInventoryCompleteness(inv, { journal: [] });
    expect(c.scanPlan[0]).toMatchObject({ startBlock: 0, source: 'deployment-block', lastActivityBlock: 100 });
    expect(c.flags).toEqual([{ chainId: 31337, flag: 'creation-block-after-activity' }]);
    // included blocks of journaled intents count as activity too
    const inv2 = buildInventory(baseInput({ chains: [{ chainId: 31337, creationBlock: 100, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }],
      intents: [{ ...baseInput().intents[0]!, includedBlock: 99 }] }));
    expect(checkInventoryCompleteness(inv2, { journal: [] }).flags).toEqual([{ chainId: 31337, flag: 'creation-block-after-activity' }]);
  });

  it('a chain without creation block and without a known deployment block is incomplete', () => {
    const inv = buildInventory(baseInput({ chains: [{ chainId: 84532, creationBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }], intents: [] }));
    const c = checkInventoryCompleteness(inv, { journal: [] });
    expect(c.complete).toBe(false);
    expect(c.flags).toEqual([{ chainId: 84532, flag: 'scan-start-unknown' }]);
    expect(checkInventoryCompleteness(inv, { journal: [], deploymentBlocks: { 84532: 7 } }).scanPlan[0]).toMatchObject({ startBlock: 7, source: 'deployment-block' });
  });

  it('a journal intent in submitted or included that the inventory lacks makes it incomplete', () => {
    const inv = buildInventory(baseInput());
    for (const state of ['submitted', 'included'] as const) {
      const c = checkInventoryCompleteness(inv, { journal: [{ intentDigest: digestN(7), state }] });
      expect(c.complete).toBe(false);
      expect(c.missingIntents).toEqual([digestN(7)]);
    }
    // an unknown journal state is treated as possibly on chain
    expect(checkInventoryCompleteness(inv, { journal: [{ intentDigest: digestN(7), state: 'weird' as never }] }).missingIntents).toEqual([digestN(7)]);
    // intents that never left the device do not need inventory coverage
    expect(checkInventoryCompleteness(inv, { journal: [{ intentDigest: digestN(7), state: 'proved' }] }).complete).toBe(true);
    // present in the inventory: covered
    expect(checkInventoryCompleteness(inv, { journal: [{ intentDigest: digestN(1), state: 'submitted' }] }).missingIntents).toEqual([]);
  });

  it('a submitted intent with neither tx hash nor nullifiers cannot be reconciled', () => {
    const inv = buildInventory(baseInput({ intents: [{ intentDigest: digestN(4), chainId: 31337, state: 'submitted', everSubmitted: true, txHash: null, nullifiers: [], includedBlock: null }] }));
    const c = checkInventoryCompleteness(inv, { journal: [] });
    expect(c).toMatchObject({ complete: false, unreconcilable: [digestN(4)] });
  });

  it('a lost journal (seed-only rebuild) is never complete', () => {
    const c = checkInventoryCompleteness(buildInventory(baseInput({ journalCoverage: 'lost', intents: [] })), { journal: [] });
    expect(c.complete).toBe(false);
    expect(c.journalLost).toBe(true);
  });

  it('rejects malformed journal listings and deployment tables', () => {
    const inv = buildInventory(baseInput());
    for (const j of [null, [null], [{ intentDigest: 'x', state: 'submitted' }], 'x']) {
      expect(() => checkInventoryCompleteness(inv, { journal: j as never })).toThrow(SettlementError);
    }
    expect(() => checkInventoryCompleteness(inv, { journal: [], deploymentBlocks: { 31337: -1 } })).toThrow(SettlementError);
    expect(() => checkInventoryCompleteness(null as never, { journal: [] })).toThrow(SettlementError);
  });
});
