import { describe, expect, it } from 'vitest';
import {
  assessAccount,
  classifyAccount,
  evaluateWait,
  pollPolicy,
  validateMatrix,
} from './compat.js';
import {
  formatUnits,
  parseSafePositiveChainId,
  parseStrictUint256,
  sanitizeDisplayText,
  validateObjectGraph,
} from './hex.js';
import {
  advance,
  classifyHwError,
  createSignSession,
  describeTx,
  describeTypedData,
  parseTypedData,
  validateTxRequest,
  type TxSignRequest,
  type TypedDataSignRequest,
} from './hwsigner.js';
import {
  acceptResponse,
  allowedMethods,
  buildProposal,
  buildRequest,
  CURRENT_DISCLOSURE_VERSION,
  emptyPending,
  isSessionExpired,
  parsePairingUri,
  redactPairingUri,
  relayGate,
  settleSession,
  sweepExpired,
  validateParams,
  type PendingTable,
  type RelaySettings,
  type Session,
} from './wcsession.js';
import { ADDR_A, ADDR_B, KEY, SIG, TOKEN, TOPIC } from './fixtures.testutil.js';

const tx = (over: Partial<TxSignRequest> = {}): TxSignRequest => ({
  kind: 'transaction',
  chainId: 1,
  to: ADDR_A,
  value: 0n,
  data: '0x',
  nonce: 1,
  gasLimit: 21_000n,
  maxFeePerGas: 20_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
  ...over,
});

const typed = (over: Record<string, unknown> = {}, chainId = 1): TypedDataSignRequest => ({
  kind: 'typedData',
  chainId,
  typedData: {
    domain: {
      name: 'TestToken',
      version: '1',
      chainId,
      verifyingContract: TOKEN,
    },
    primaryType: 'Permit',
    types: {
      Permit: [
        { name: 'owner', type: 'address' },
        { name: 'spender', type: 'address' },
        { name: 'value', type: 'uint256' },
      ],
    },
    message: { owner: ADDR_A, spender: ADDR_B, value: '100' },
    ...over,
  },
});

const ORIGIN = 'https://pay.example';
const CHAIN = 'eip155:1';
const NOW_SEC = 1_000_000;
const NOW_MS = NOW_SEC * 1000;

function makeSession(): Session {
  const prop = buildProposal(1);
  if (!prop.ok) throw new Error(prop.error);
  const res = settleSession({
    topic: TOPIC,
    origin: ORIGIN,
    requested: prop.value,
    settled: {
      eip155: {
        chains: [CHAIN],
        methods: [...allowedMethods],
        events: ['chainChanged'],
        accounts: [`${CHAIN}:${ADDR_A}`],
      },
    },
    peerUrl: 'https://wallet.example',
    nowSec: NOW_SEC,
    expirySec: NOW_SEC + 3600,
  });
  if (!res.ok) throw new Error(res.error.message);
  return res.value;
}

describe('hex hardening regressions', () => {
  it('formatUnits rejects non-bigint value at runtime with TypeError', () => {
    expect(() => formatUnits('100' as unknown as bigint, 6)).toThrow(TypeError);
    expect(() => formatUnits(100 as unknown as bigint, 6)).toThrow(TypeError);
  });

  it('sanitizeDisplayText, parseSafePositiveChainId, parseStrictUint256, and validateObjectGraph handle all boundaries', () => {
    expect(sanitizeDisplayText(123)).toBe('');
    expect(sanitizeDisplayText('abc\ndef', -5)).toBe('abc def');
    expect(parseSafePositiveChainId('1')).toBe(1);
    expect(parseSafePositiveChainId('9007199254740993')).toBeNull();
    expect(parseSafePositiveChainId('0x0')).toBeNull();
    expect(parseSafePositiveChainId('0x1fffffffffffff')).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseSafePositiveChainId('0x20000000000000')).toBeNull();
    expect(parseSafePositiveChainId({})).toBeNull();

    expect(parseStrictUint256(0n)).toBe(0n);
    expect(parseStrictUint256(-1n)).toBeNull();
    expect(parseStrictUint256(42)).toBe(42n);
    expect(parseStrictUint256(1.5)).toBeNull();
    expect(parseStrictUint256('0x10')).toBe(16n);
    expect(parseStrictUint256('9'.repeat(78))).toBeNull();
    expect(parseStrictUint256('bad')).toBeNull();
    expect(parseStrictUint256(null)).toBeNull();

    // Depth, node count, array, custom class prototype, null-prototype objects.
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 20; i++) deep = { next: deep };
    expect(validateObjectGraph(deep, 16, 2048)).toBe(false);
    expect(validateObjectGraph({ a: [1, 2, 3] }, 16, 2)).toBe(false);
    expect(validateObjectGraph({ d: new Date() }, 16, 2048)).toBe(false);
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto['ok'] = [1, 2];
    expect(validateObjectGraph(nullProto, 16, 2048)).toBe(true);
  });
});

describe('compat hardening regressions', () => {
  it('rejects oversized bytecode strings (> 256 KiB) as invalid', () => {
    const oversized = '0x' + '60'.repeat(256 * 1024 + 1);
    expect(classifyAccount(oversized)).toBe('invalid');
  });

  it('classifies EIP-7702 zero-address delegation as invalid (fail-closed)', () => {
    const zeroDelegation = '0xef0100' + '00'.repeat(20);
    expect(classifyAccount(zeroDelegation)).toBe('invalid');
  });

  it('rejects matrix with > 256 profiles or control/BiDi characters in wallet name', () => {
    const tooMany = Array.from({ length: 257 }, (_, i) => ({
      id: `wallet-${i}`,
      name: `Wallet ${i}`,
      kind: 'eoa',
      eip1271: false,
      eip4337: false,
      eip5792: false,
      typedDataV4: true,
      asyncConfirmation: false,
    }));
    expect(validateMatrix(tooMany).ok).toBe(false);

    const spoofingNames = [
      'Safe\nFake',
      'Safe\u202eEvil',
      'Safe\u0000Null',
      '   ',
      'Safe\u200bZeroWidth',
    ];
    for (const name of spoofingNames) {
      expect(
        validateMatrix([
          {
            id: 'spoof',
            name,
            kind: 'eoa',
            eip1271: false,
            eip4337: false,
            eip5792: false,
            typedDataV4: true,
            asyncConfirmation: false,
          },
        ]).ok,
        JSON.stringify(name),
      ).toBe(false);
    }

    expect(
      validateMatrix([
        {
          id: 'baddot',
          rdns: 'bad..rdns',
          name: 'Bad Dot',
          kind: 'eoa',
          eip1271: false,
          eip4337: false,
          eip5792: false,
          typedDataV4: true,
          asyncConfirmation: false,
        },
      ]).ok,
    ).toBe(false);
  });

  it('evaluateWait fails closed on NaN, negative, or non-finite elapsedMs for EOA timeout', () => {
    const eoa = pollPolicy(false, 1000);
    expect(evaluateWait(eoa, NaN, { receipt: 'none' })).toBe('timed-out');
    expect(evaluateWait(eoa, -1, { receipt: 'none' })).toBe('timed-out');
    expect(evaluateWait(eoa, -Infinity, { receipt: 'none' })).toBe('timed-out');
    expect(evaluateWait(eoa, Infinity, { receipt: 'none' })).toBe('timed-out');

    const contract = pollPolicy(true);
    expect(evaluateWait(contract, NaN, { receipt: 'none' })).toBe('awaiting-signers');
  });

  it('assessAccount handles non-string rdns at runtime without throwing', () => {
    const res = assessAccount({
      code: '0x',
      rdns: 12345 as unknown as string,
      matrix: [],
      token: { permit: true },
    });
    expect(res.warnings).toContain('unknown-wallet');
    expect(res.path).toBe('permit');
  });
});

describe('hwsigner hardening regressions', () => {
  it('validateTxRequest and describeTx fail closed on non-object input and bad tokenDecimals', () => {
    expect(validateTxRequest(null as unknown as TxSignRequest).ok).toBe(false);
    expect(describeTx(undefined as unknown as TxSignRequest).ok).toBe(false);
    expect(describeTx(tx(), { tokenDecimals: -1 }).ok).toBe(false);
    expect(describeTx(tx(), { tokenDecimals: 78 }).ok).toBe(false);
    expect(describeTx(tx(), { tokenDecimals: 1.5 }).ok).toBe(false);
    expect(describeTx(tx(), { tokenDecimals: NaN }).ok).toBe(false);
  });

  it('describeTx sanitizes newline and BiDi spoofing in nativeSymbol and tokenSymbol', () => {
    const transferData = '0xa9059cbb' + '0'.repeat(24) + ADDR_B.slice(2) + '1'.padStart(64, '0');
    const res = describeTx(tx({ to: TOKEN, data: transferData }), {
      nativeSymbol: 'ETH\nTo: 0x000000000000000000000000000000000000dead',
      tokenSymbol: 'USDC\u202eFAKE\r\nNonce: 999',
      tokenDecimals: 6,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    for (const line of res.value.lines) {
      expect(line.label).not.toMatch(/[\r\n\u202e]/);
      expect(line.value).not.toMatch(/[\r\n\u202e]/);
    }
  });

  it('parseTypedData rejects prototype primaryType, invalid request chainId, precision-loss chainId, oversized chainId, circular objects, and bad verifyingContract', () => {
    expect(parseTypedData(typed({ primaryType: 'toString' })).ok).toBe(false);
    expect(parseTypedData(typed({ primaryType: 'constructor' })).ok).toBe(false);
    expect(parseTypedData(typed({}, 0)).ok).toBe(false);
    expect(parseTypedData(typed({}, -1)).ok).toBe(false);
    expect(parseTypedData(typed({}, 1.5)).ok).toBe(false);

    // 9007199254740993 rounds to 9007199254740992 under Number(BigInt(...))
    expect(
      parseTypedData(typed({ domain: { chainId: '9007199254740993' } }, 9007199254740992)).ok,
    ).toBe(false);
    expect(
      parseTypedData(typed({ domain: { chainId: '0x' + '1'.repeat(1000) } }, 1)).ok,
    ).toBe(false);
    expect(
      parseTypedData(typed({ domain: { chainId: 1, verifyingContract: 'not-an-address' } }, 1)).ok,
    ).toBe(false);

    const circular: Record<string, unknown> = {
      domain: { chainId: 1 },
      primaryType: 'Permit',
      types: { Permit: [] },
      message: {},
    };
    (circular['message'] as Record<string, unknown>)['self'] = circular;
    expect(parseTypedData({ kind: 'typedData', chainId: 1, typedData: circular }).ok).toBe(false);

    const protoPolluted = JSON.parse(
      '{"domain":{"chainId":1},"primaryType":"Permit","types":{"Permit":[]},"message":{"__proto__":{"polluted":true}}}',
    ) as unknown;
    expect(parseTypedData({ kind: 'typedData', chainId: 1, typedData: protoPolluted }).ok).toBe(false);
  });

  it('describeTypedData sanitizes line/BiDi injection and flags hex and DAI unlimited permits', () => {
    const res = describeTypedData(
      typed({
        domain: { name: 'Token\nSpender: 0xtrusted\u202e', chainId: 1, verifyingContract: TOKEN },
        message: {
          owner: ADDR_A,
          spender: ADDR_B,
          value: '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
          'note\nfake': 'line1\nAmount: 0\u202e',
        },
      }),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.warnings).toContain('unlimited-approval');
    for (const line of res.value.lines) {
      expect(line.label).not.toMatch(/[\r\n\u202e]/);
      expect(line.value).not.toMatch(/[\r\n\u202e]/);
    }

    const dai = describeTypedData(
      typed({
        message: { holder: ADDR_A, spender: ADDR_B, nonce: 0, expiry: 0, allowed: true },
      }),
    );
    expect(dai.ok && dai.value.warnings).toContain('unlimited-approval');
  });

  it('advance fails closed on NaN/rolled-back clock and missing/invalid ev.from when expectedAddress is set', () => {
    const s = createSignSession({ id: 'sess1', request: tx(), nowMs: 10_000 });
    expect(s.ok).toBe(true);
    if (!s.ok) return;

    const nanTick = advance(s.value, { type: 'signature', signature: SIG, from: ADDR_A }, NaN, ADDR_A);
    expect(nanTick.status).toBe('expired');
    expect(nanTick.lateSignatureDiscarded).toBe(true);
    expect(nanTick.signature).toBeUndefined();

    const rollback = advance(s.value, { type: 'signature', signature: SIG, from: ADDR_A }, 9_999, ADDR_A);
    expect(rollback.status).toBe('expired');
    expect(rollback.lateSignatureDiscarded).toBe(true);

    const missingFrom = advance(s.value, { type: 'signature', signature: SIG }, 11_000, ADDR_A);
    expect(missingFrom.status).toBe('failed');
    expect(missingFrom.error?.code).toBe('wrong-account');

    const nonStringFrom = advance(
      s.value,
      { type: 'signature', signature: SIG, from: 42 as unknown as string },
      11_000,
      ADDR_A,
    );
    expect(nonStringFrom.status).toBe('failed');
    expect(nonStringFrom.error?.code).toBe('wrong-account');
  });

  it('createSignSession rejects negative clock and classifyHwError bounds huge messages', () => {
    expect(createSignSession({ id: 'neg', request: tx(), nowMs: -1 }).ok).toBe(false);
    expect(createSignSession({ id: 'ovf', request: tx(), nowMs: Number.MAX_SAFE_INTEGER }).ok).toBe(false);
    const huge = classifyHwError({ message: 'a'.repeat(50_000) + 'user rejected' });
    expect(huge.code).toBe('unknown');
  });
});

describe('wcsession hardening regressions', () => {
  it('settleSession rejects NaN/negative nowSec and deduplicates/caps namespaces', () => {
    const prop = buildProposal(1);
    if (!prop.ok) throw new Error(prop.error);
    expect(
      settleSession({
        topic: TOPIC,
        origin: ORIGIN,
        requested: prop.value,
        settled: {
          eip155: { chains: [CHAIN], methods: [...allowedMethods], events: [], accounts: [`${CHAIN}:${ADDR_A}`] },
        },
        nowSec: NaN,
        expirySec: NOW_SEC + 60,
      }).ok,
    ).toBe(false);

    const dup = settleSession({
      topic: TOPIC,
      origin: ORIGIN,
      requested: prop.value,
      settled: {
        eip155: {
          chains: [CHAIN, CHAIN],
          methods: [...allowedMethods, 'eth_chainId'],
          events: [],
          accounts: [`${CHAIN}:${ADDR_A}`, `${CHAIN}:${ADDR_A.toUpperCase().replace('0X', '0x')}`],
        },
      },
      nowSec: NOW_SEC,
      expirySec: NOW_SEC + 60,
    });
    expect(dup.ok).toBe(true);
    if (dup.ok) {
      expect(dup.value.chains).toEqual([CHAIN]);
      expect(dup.value.accounts).toEqual([`${CHAIN}:${ADDR_A}`]);
      expect(dup.value.methods).toHaveLength(allowedMethods.length);
    }

    const hugeAccounts = Array.from({ length: 129 }, () => `${CHAIN}:${ADDR_A}`);
    expect(
      settleSession({
        topic: TOPIC,
        origin: ORIGIN,
        requested: prop.value,
        settled: { eip155: { chains: [CHAIN], methods: [...allowedMethods], events: [], accounts: hugeAccounts } },
        nowSec: NOW_SEC,
        expirySec: NOW_SEC + 60,
      }).ok,
    ).toBe(false);
  });

  it('isSessionExpired fails closed on NaN or negative clock', () => {
    const s = makeSession();
    expect(isSessionExpired(s, NaN)).toBe(true);
    expect(isSessionExpired(s, -1)).toBe(true);
    expect(isSessionExpired(s, Infinity)).toBe(true);
  });

  it('validateParams fails closed on invalid chain, prototype typedData, oversized/invalid tx fields', () => {
    const s = makeSession();
    expect(validateParams(s, 'eip155:invalid', 'eth_chainId', []).ok).toBe(false);
    expect(
      validateParams(s, 'eip155:invalid', 'eth_signTypedData_v4', [
        ADDR_A,
        JSON.stringify({ domain: { chainId: null }, primaryType: 'P', types: { P: [] }, message: {} }),
      ]).ok,
    ).toBe(false);

    // primaryType not own property of types
    expect(
      validateParams(s, CHAIN, 'eth_signTypedData_v4', [
        ADDR_A,
        JSON.stringify({ domain: { chainId: 1 }, primaryType: 'toString', types: {}, message: {} }),
      ]).ok,
    ).toBe(false);

    // precision-loss chainId in typedData
    expect(
      validateParams(s, CHAIN, 'eth_signTypedData_v4', [
        ADDR_A,
        JSON.stringify({
          domain: { chainId: '0x' + '1'.repeat(64) },
          primaryType: 'P',
          types: { P: [] },
          message: {},
        }),
      ]).ok,
    ).toBe(false);

    // tx bounds: priority > maxFee, zero gas, conflicting gas/gasLimit, oversized data
    expect(
      validateParams(s, CHAIN, 'eth_sendTransaction', [
        { from: ADDR_A, to: ADDR_B, maxFeePerGas: '0x10', maxPriorityFeePerGas: '0x20' },
      ]).ok,
    ).toBe(false);
    expect(
      validateParams(s, CHAIN, 'eth_sendTransaction', [{ from: ADDR_A, to: ADDR_B, gas: '0x0' }]).ok,
    ).toBe(false);
    expect(
      validateParams(s, CHAIN, 'eth_sendTransaction', [
        { from: ADDR_A, to: ADDR_B, gas: '0x5208', gasLimit: '0x5209' },
      ]).ok,
    ).toBe(false);
    expect(
      validateParams(s, CHAIN, 'eth_sendTransaction', [
        { from: ADDR_A, to: ADDR_B, data: '0x' + 'aa'.repeat(128 * 1024 + 1) },
      ]).ok,
    ).toBe(false);
  });

  it('buildRequest caps pending table capacity and ttlMs', () => {
    const s = makeSession();
    let pending: PendingTable = emptyPending;
    for (let i = 1; i <= 64; i++) {
      const r = buildRequest({
        session: s,
        origin: ORIGIN,
        chain: CHAIN,
        method: 'eth_chainId',
        params: [],
        id: i,
        nowMs: NOW_MS,
        pending,
      });
      expect(r.ok).toBe(true);
      if (r.ok) pending = r.value.pending;
    }
    const overflow = buildRequest({
      session: s,
      origin: ORIGIN,
      chain: CHAIN,
      method: 'eth_chainId',
      params: [],
      id: 65,
      nowMs: NOW_MS,
      pending,
    });
    expect(overflow.ok).toBe(false);

    expect(
      buildRequest({
        session: s,
        origin: ORIGIN,
        chain: CHAIN,
        method: 'eth_chainId',
        params: [],
        id: 1,
        nowMs: NOW_MS,
        pending: emptyPending,
        ttlMs: Number.MAX_SAFE_INTEGER,
      }).ok,
    ).toBe(false);
  });

  it('acceptResponse rejects NaN clock, dual error+result, empty response, and sanitizes error message', () => {
    const s = makeSession();
    const built = buildRequest({
      session: s,
      origin: ORIGIN,
      chain: CHAIN,
      method: 'eth_chainId',
      params: [],
      id: 1,
      nowMs: NOW_MS,
      pending: emptyPending,
    });
    if (!built.ok) throw new Error(built.error.message);

    expect(
      acceptResponse({
        session: s,
        topic: TOPIC,
        response: { id: 1, result: '0x1' },
        pending: built.value.pending,
        nowMs: NaN,
      }).ok,
    ).toBe(false);

    expect(
      acceptResponse({
        session: s,
        topic: TOPIC,
        response: { id: 1, result: '0x1', error: { code: 4001, message: 'denied' } },
        pending: built.value.pending,
        nowMs: NOW_MS + 1,
      }).ok,
    ).toBe(false);

    expect(
      acceptResponse({
        session: s,
        topic: TOPIC,
        response: { id: 1 },
        pending: built.value.pending,
        nowMs: NOW_MS + 1,
      }).ok,
    ).toBe(false);

    const errRes = acceptResponse({
      session: s,
      topic: TOPIC,
      response: { id: 1, error: { code: 4001, message: 'Bad\nFake\u202eLine' } },
      pending: built.value.pending,
      nowMs: NOW_MS + 1,
    });
    expect(errRes.ok).toBe(true);
    if (errRes.ok && errRes.value.outcome.kind === 'rejected') {
      expect(errRes.value.outcome.error.message).not.toMatch(/[\r\n\u202e]/);
    }

    const swept = sweepExpired(built.value.pending, NaN);
    expect(swept.expired).toEqual([1]);
    expect(swept.pending.size).toBe(0);
  });

  it('parsePairingUri rejects #fragment smuggling and redactPairingUri handles case/percent variants', () => {
    const base = `wc:${TOPIC}@2?relay-protocol=irn&symKey=${KEY}`;
    expect(parsePairingUri(`${base}&methods=eth_sign#fragment`).ok).toBe(false);
    expect(parsePairingUri(`${base}&methods=eth_sign\nfake`).ok).toBe(false);

    expect(redactPairingUri(`wc:${TOPIC}@2?relay-protocol=irn&SYMKEY=${KEY}`)).not.toContain(KEY);
    expect(redactPairingUri(`wc:${TOPIC}@2?relay-protocol=irn&sym%4bey=${KEY}`)).not.toContain(KEY);
    expect(redactPairingUri(null as unknown as string)).toBe('');
  });

  it('relayGate rejects invalid hostnames, invalid ports, path traversal, and accepts Tor .onion wss relays', () => {
    const base: RelaySettings = {
      optedIn: true,
      disclosureAcked: CURRENT_DISCLOSURE_VERSION,
      relayUrl: 'wss://relay.example:443/v2',
      projectId: 'a'.repeat(32),
    };
    for (const badUrl of [
      'wss://...',
      'wss://-bad.example',
      'wss://bad-.example',
      'wss://relay.example:0',
      'wss://relay.example:65536',
      'wss://relay.example:99999',
      'wss://relay.example/../admin',
      'wss://relay.example/' + 'a'.repeat(2100),
    ]) {
      expect(relayGate({ ...base, relayUrl: badUrl }), badUrl).toBe('bad-relay-url');
    }
    const onion = 'wss://' + 'a'.repeat(56) + '.onion:443/irn';
    expect(relayGate({ ...base, relayUrl: onion })).toBe('ok');
  });
});
