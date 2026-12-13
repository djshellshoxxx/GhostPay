import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, getAddress, type Address, type Hex } from 'viem';
import { ROUTER_ABI, TOKEN_ABI } from './abi.js';
import { MAX_RECEIPT_LOGS, verifyPaymentProvenance, type PaymentLog, type PinnedPayment } from './payment.js';

const ROUTER = getAddress(`0x${'a1'.repeat(20)}`);
const TOKEN = getAddress(`0x${'b2'.repeat(20)}`);
const STEALTH = getAddress(`0x${'c3'.repeat(20)}`);
const ATTACKER = getAddress(`0x${'e5'.repeat(20)}`);
const HANDLE: Hex = `0x${'7d'.repeat(32)}`;
const OTHER_HANDLE: Hex = `0x${'8e'.repeat(32)}`;
const pinned = { router: ROUTER, token: TOKEN, stealth: STEALTH, handle: HANDLE };

function routerEvent(emitter: Address, token: Address, handle: Hex): PaymentLog {
  return {
    address: emitter,
    topics: encodeEventTopics({ abi: ROUTER_ABI, eventName: 'ConfidentialPayment', args: { token } }) as Hex[],
    data: encodeAbiParameters([{ type: 'bytes32' }], [handle]),
  };
}

function transferEvent(emitter: Address, from: Address, to: Address, handle: Hex): PaymentLog {
  return {
    address: emitter,
    topics: encodeEventTopics({ abi: TOKEN_ABI, eventName: 'ConfidentialTransfer', args: { from, to, amount: handle } }) as Hex[],
    data: '0x',
  };
}

const genuine = (): PaymentLog[] => [transferEvent(TOKEN, ROUTER, STEALTH, HANDLE), routerEvent(ROUTER, TOKEN, HANDLE)];

describe('verifyPaymentProvenance (B1: a decryptable handle is not a payment)', () => {
  it('accepts the router payment event plus the pinned token transfer router -> stealth of the same handle', () => {
    expect(verifyPaymentProvenance(genuine(), pinned)).toBe('verified');
    expect(verifyPaymentProvenance([...genuine()].reverse(), pinned)).toBe('verified');
  });

  it('rejects an attacker announcement with no router or token event (handle allowed via FHE.allow)', () => {
    expect(verifyPaymentProvenance([], pinned)).toBe('missing-router-event');
  });

  it('rejects a lookalike router event emitted by another contract', () => {
    const logs = [transferEvent(TOKEN, ROUTER, STEALTH, HANDLE), routerEvent(ATTACKER, TOKEN, HANDLE)];
    expect(verifyPaymentProvenance(logs, pinned)).toBe('missing-router-event');
  });

  it('rejects a transfer of a worthless token, a transfer from someone else, to someone else, or of another handle', () => {
    const r = routerEvent(ROUTER, TOKEN, HANDLE);
    expect(verifyPaymentProvenance([r, transferEvent(ATTACKER, ROUTER, STEALTH, HANDLE)], pinned)).toBe('missing-token-transfer');
    expect(verifyPaymentProvenance([r, transferEvent(TOKEN, ATTACKER, STEALTH, HANDLE)], pinned)).toBe('missing-token-transfer');
    expect(verifyPaymentProvenance([r, transferEvent(TOKEN, ROUTER, ATTACKER, HANDLE)], pinned)).toBe('missing-token-transfer');
    expect(verifyPaymentProvenance([r, transferEvent(TOKEN, ROUTER, STEALTH, OTHER_HANDLE)], pinned)).toBe('missing-token-transfer');
  });

  it('rejects a router event for another token or another handle', () => {
    const t = transferEvent(TOKEN, ROUTER, STEALTH, HANDLE);
    expect(verifyPaymentProvenance([t, routerEvent(ROUTER, ATTACKER, HANDLE)], pinned)).toBe('missing-router-event');
    expect(verifyPaymentProvenance([t, routerEvent(ROUTER, TOKEN, OTHER_HANDLE)], pinned)).toBe('missing-router-event');
  });

  it('ignores malformed and unrelated logs instead of throwing, and bounds the log count', () => {
    const junk: PaymentLog[] = [
      { address: ROUTER, topics: [], data: '0x' },
      { address: ROUTER, topics: [`0x${'00'.repeat(32)}`], data: '0xzz' },
      { address: TOKEN, topics: [`0x${'11'.repeat(31)}`], data: '0x' },
    ];
    expect(verifyPaymentProvenance([...junk, ...genuine()], pinned)).toBe('verified');
    const many = Array.from({ length: 1025 }, () => junk[0] as PaymentLog);
    expect(verifyPaymentProvenance(many, pinned)).toBe('invalid-input');
    expect(verifyPaymentProvenance(genuine(), { ...pinned, router: 'nope' })).toBe('invalid-input');
    expect(verifyPaymentProvenance(genuine(), { ...pinned, handle: `0x${'00'.repeat(32)}` })).toBe('invalid-input');
    expect(verifyPaymentProvenance('x' as unknown as PaymentLog[], pinned)).toBe('invalid-input');
  });
  it('refuses a bad checksum or the zero address for any pinned address, like the manifest parser', () => {
    const badChecksum = ROUTER.replace(/[a-f]/, (c) => c.toUpperCase()) === ROUTER
      ? ROUTER.replace(/[A-F]/, (c) => c.toLowerCase()) : ROUTER.replace(/[a-f]/, (c) => c.toUpperCase());
    const zero = `0x${'0'.repeat(40)}`;
    for (const key of ['router', 'token', 'stealth'] as const) {
      expect(verifyPaymentProvenance(genuine(), { ...pinned, [key]: zero })).toBe('invalid-input');
      expect(verifyPaymentProvenance(genuine(), { ...pinned, [key]: badChecksum })).toBe('invalid-input');
    }
    expect(verifyPaymentProvenance(genuine(), { ...pinned, router: ROUTER.toLowerCase() })).toBe('verified');
    // All-uppercase hex is not EIP-55 and is not all-lowercase, so it is refused like the manifest parser does.
    const upper = `0x${ROUTER.slice(2).toUpperCase()}`;
    expect(upper).not.toBe(ROUTER);
    expect(verifyPaymentProvenance(genuine(), { ...pinned, router: upper })).toBe('invalid-input');
  });
});

describe('provenance input boundaries', () => {
  it.each([null, undefined, false, 'pins', 1])('refuses malformed pinned input %j without throwing', (value) => {
    expect(verifyPaymentProvenance(genuine(), value as unknown as PinnedPayment)).toBe('invalid-input');
  });

  it.each(['router', 'token', 'stealth', 'handle'] as const)('never executes the pinned %s getter', (field) => {
    let reads = 0;
    const value = Object.defineProperty({ ...pinned }, field, {
      get: () => { reads += 1; throw new Error('private pin getter text'); },
      enumerable: true,
    });
    expect(verifyPaymentProvenance(genuine(), value)).toBe('invalid-input');
    expect(reads).toBe(0);
  });

  it('refuses throwing-descriptor and revoked pin proxies without exposing their error', () => {
    const throwing = new Proxy(pinned, {
      get: () => { throw new Error('private pin get text'); },
      getOwnPropertyDescriptor: () => { throw new Error('private descriptor text'); },
    });
    expect(verifyPaymentProvenance(genuine(), throwing)).toBe('invalid-input');
    const revoked = Proxy.revocable(pinned, {});
    revoked.revoke();
    expect(verifyPaymentProvenance(genuine(), revoked.proxy)).toBe('invalid-input');
  });

  it('snapshots pin data without using proxy property reads or enumerating irrelevant keys', () => {
    let reads = 0;
    const value = new Proxy(pinned, {
      get: () => { reads += 1; throw new Error('must not read'); },
      ownKeys: () => { throw new Error('must not enumerate'); },
    });
    expect(verifyPaymentProvenance(genuine(), value)).toBe('verified');
    expect(reads).toBe(0);
  });

  it.each(['address', 'topics', 'data'] as const)('ignores a log with an accessor %s and continues to genuine events', (field) => {
    let reads = 0;
    const bad = Object.defineProperty(routerEvent(ROUTER, TOKEN, HANDLE), field, {
      get: () => { reads += 1; throw new Error('private log getter text'); },
      enumerable: true,
    });
    expect(verifyPaymentProvenance([bad, ...genuine()], pinned)).toBe('verified');
    expect(reads).toBe(0);
  });

  it('ignores log descriptor failures and revoked logs without losing valid later evidence', () => {
    const throwing = new Proxy(routerEvent(ROUTER, TOKEN, HANDLE), {
      get: () => { throw new Error('private log get text'); },
      getOwnPropertyDescriptor: () => { throw new Error('private log descriptor text'); },
    });
    const revoked = Proxy.revocable(transferEvent(TOKEN, ROUTER, STEALTH, HANDLE), {});
    revoked.revoke();
    expect(verifyPaymentProvenance([throwing, revoked.proxy, ...genuine()], pinned)).toBe('verified');
  });

  it('does not invoke a receipt array custom iterator or its accessor', () => {
    let reads = 0;
    const logs = genuine();
    Object.defineProperty(logs, Symbol.iterator, { get: () => { reads += 1; throw new Error('private iterator'); } });
    expect(verifyPaymentProvenance(logs, pinned)).toBe('verified');
    expect(reads).toBe(0);
  });

  it('skips own and inherited receipt-index accessors without invoking them', () => {
    let reads = 0;
    const logs = new Array<PaymentLog>(2).concat(genuine());
    Object.defineProperty(logs, '0', { get: () => { reads += 1; throw new Error('own index'); } });
    const proto = Object.create(Array.prototype) as object;
    Object.defineProperty(proto, '1', { get: () => { reads += 1; throw new Error('inherited index'); } });
    Object.setPrototypeOf(logs, proto);
    expect(verifyPaymentProvenance(logs, pinned)).toBe('verified');
    expect(reads).toBe(0);
  });

  it('ignores a throwing receipt-index descriptor but rejects an unreadable array length', () => {
    const logs = [null, ...genuine()] as unknown as PaymentLog[];
    const badIndex = new Proxy(logs, {
      getOwnPropertyDescriptor: (target, key) => {
        if (key === '0') throw new Error('index descriptor');
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(verifyPaymentProvenance(badIndex, pinned)).toBe('verified');
    const badLength = new Proxy(logs, {
      get: () => { throw new Error('length get'); },
      getOwnPropertyDescriptor: () => { throw new Error('length descriptor'); },
    });
    expect(verifyPaymentProvenance(badLength, pinned)).toBe('invalid-input');
    const revoked = Proxy.revocable(logs, {});
    revoked.revoke();
    expect(verifyPaymentProvenance(revoked.proxy, pinned)).toBe('invalid-input');
  });

  it('bounds a sparse oversized receipt before reading any entry', () => {
    let reads = 0;
    const logs = new Array<PaymentLog>(MAX_RECEIPT_LOGS + 1);
    Object.defineProperty(logs, '0', { get: () => { reads += 1; throw new Error('oversize entry'); } });
    expect(verifyPaymentProvenance(logs, pinned)).toBe('invalid-input');
    expect(reads).toBe(0);
  });

  it('bounds oversized topics before touching an indexed value', () => {
    let reads = 0;
    const topics = new Array<Hex>(1_000_000_000);
    Object.defineProperty(topics, '0', { get: () => { reads += 1; throw new Error('oversize topic'); } });
    const bad: PaymentLog = { address: ROUTER, topics, data: HANDLE };
    expect(verifyPaymentProvenance([bad, ...genuine()], pinned)).toBe('verified');
    expect(reads).toBe(0);
  });

  it('does not execute topic accessors or a custom topics iterator', () => {
    let reads = 0;
    const badTopics = [...routerEvent(ROUTER, TOKEN, HANDLE).topics];
    Object.defineProperty(badTopics, '0', { get: () => { reads += 1; throw new Error('topic getter'); } });
    const valid = routerEvent(ROUTER, TOKEN, HANDLE);
    Object.defineProperty(valid.topics, Symbol.iterator, { get: () => { reads += 1; throw new Error('topic iterator'); } });
    expect(verifyPaymentProvenance([
      { address: ROUTER, topics: badTopics, data: HANDLE },
      transferEvent(TOKEN, ROUTER, STEALTH, HANDLE),
      valid,
    ], pinned)).toBe('verified');
    expect(reads).toBe(0);
  });

  it('requires exactly the target event ABI shape rather than accepting trailing words', () => {
    const r = routerEvent(ROUTER, TOKEN, HANDLE);
    const t = transferEvent(TOKEN, ROUTER, STEALTH, HANDLE);
    for (const data of [`${r.data}00`, `${r.data}${'ab'.repeat(100_000)}`] as Hex[]) {
      expect(verifyPaymentProvenance([t, { ...r, data }], pinned)).toBe('missing-router-event');
    }
    expect(verifyPaymentProvenance([r, { ...t, data: '0x00' }], pinned)).toBe('missing-token-transfer');
    expect(verifyPaymentProvenance([t, { ...r, topics: [...r.topics, HANDLE] }], pinned)).toBe('missing-router-event');
    expect(verifyPaymentProvenance([r, { ...t, topics: [...t.topics, HANDLE] }], pinned)).toBe('missing-token-transfer');
    expect(verifyPaymentProvenance([{ ...r, data: `${r.data}00` }, ...genuine()], pinned)).toBe('verified');
  });

  it('preserves genuine RPC logs with extra nonsemantic fields without reading those fields', () => {
    let reads = 0;
    const logs = genuine().map((log) => Object.defineProperty({
      ...log, transactionHash: `0x${'12'.repeat(32)}`, logIndex: '0x1', removed: false,
    }, 'unrelated', { get: () => { reads += 1; throw new Error('extra RPC field'); } }));
    expect(verifyPaymentProvenance(logs, { ...pinned, metadata: 'ignored' } as PinnedPayment)).toBe('verified');
    expect(reads).toBe(0);
  });
});
