import { numberToHex } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { digestOf } from '../asset.js';
import { buildCase, expectNoLeak, LABELS, secret, type Case } from './evidence.testutil.js';
import type { DecryptionEvidence } from './model.js';
import {
  settlementReadDisclosure,
  verifySettlementFromRpc,
  type SettlementReadOptions,
  type SettlementReadSubject,
} from './rpc-evidence.js';

const URL = 'http://127.0.0.1:8545/';
const OTHER_HASH = '0x' + 'ab'.repeat(32);
type Row = Record<string, unknown>;
type Call = { id: number; method: string; params: (string | false)[] };
type Edit = (reply: Row, call: Call) => void;
const row = (value: unknown) => value as Row;
const logs = (value: unknown) => value as Row[];
const head = (height: number) => numberToHex(height, { size: 32 });

/** Play back the recorded Hardhat CT-1 transaction and receipt as raw JSON-RPC with linked synthetic block headers. */
function fixture(c: Case, edit?: Edit, depth = 3) {
  const { tx, receipt } = c.p;
  const height = receipt.blockNumber;
  const rpcReceipt = {
    ...receipt,
    status: numberToHex(receipt.status),
    transactionIndex: '0x1',
    blockNumber: numberToHex(height),
    logs: receipt.logs.map((l) => ({
      ...l,
      removed: false,
      logIndex: numberToHex(l.logIndex),
      transactionIndex: '0x1',
      blockNumber: numberToHex(height),
    })),
  };
  const rpcTx = {
    ...tx,
    nonce: numberToHex(tx.nonce),
    type: numberToHex(tx.type),
    chainId: numberToHex(tx.chainId),
    value: numberToHex(BigInt(tx.value)),
    blockHash: receipt.blockHash,
    blockNumber: numberToHex(height),
    transactionIndex: '0x1',
  };
  const canonical = (n: number) => (n === height ? receipt.blockHash : head(n));
  const calls: Call[] = [];
  const transport = vi.fn<SettlementReadOptions['fetchFn']>((input, init) => {
    expect(input).toBe(URL);
    expect(init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    });
    if (typeof init?.body !== 'string') throw Error('missing RPC request');
    const call = JSON.parse(init.body) as Call;
    calls.push(call);
    let result: unknown;
    switch (call.method) {
      case 'eth_chainId':
        result = '0x7a69';
        break;
      case 'eth_blockNumber':
        result = numberToHex(height + depth - 1);
        break;
      case 'eth_getTransactionReceipt':
        result = structuredClone(rpcReceipt);
        break;
      case 'eth_getTransactionByHash':
        result = structuredClone(rpcTx);
        break;
      case 'eth_getBlockByNumber': {
        const n = Number(call.params[0]);
        result = {
          number: numberToHex(n),
          hash: canonical(n),
          parentHash: canonical(n - 1),
          transactions: n === height ? [OTHER_HASH, tx.hash] : [],
        };
        break;
      }
      default:
        throw Error('unexpected RPC method');
    }
    const reply = { jsonrpc: '2.0', id: call.id, result };
    edit?.(reply, call);
    return Promise.resolve(Response.json(reply));
  });
  const controller = new AbortController();
  const options: SettlementReadOptions = {
    endpoint: URL,
    transactionHash: tx.hash,
    minConfirmations: depth,
    pins: c.pins,
    signal: controller.signal,
    fetchFn: transport,
    approvedDigest: digestOf(
      settlementReadDisclosure({
        endpoint: URL,
        transactionHash: tx.hash,
        minConfirmations: depth,
        chainId: 31337,
      }),
    ),
  };
  return { options, calls, controller, transport };
}

function subject(c: Case, view: 'payer' | 'seller'): SettlementReadSubject {
  const decryptions = c.evidence(view).decryptions as DecryptionEvidence[];
  return view === 'payer'
    ? { view, statement: c.statement, amounts: c.amounts, decryptions }
    : { view, expectation: c.expectation, expectedNet: secret(c.expectedNet), decryptions };
}

describe('consented CT-1 settlement RPC reads', () => {
  it.each(LABELS)(
    'reaches the same payer and seller verdicts as the recorded Hardhat payment %s',
    async (label) => {
      const c = buildCase(label);
      for (const view of ['payer', 'seller'] as const) {
        const { options, calls } = fixture(c);
        const verdict = await verifySettlementFromRpc(options, subject(c, view));
        expectNoLeak(verdict);
        expect(verdict).toEqual(await c[view](c.evidence(view)));
        const h = c.p.receipt.blockNumber;
        expect(calls.map(({ method, params }) => [method, params])).toEqual([
          ['eth_chainId', []],
          ['eth_getTransactionReceipt', [c.p.tx.hash]],
          ['eth_getTransactionByHash', [c.p.tx.hash]],
          ['eth_blockNumber', []],
          ...[h + 2, h + 1, h, h + 2].map((n) => ['eth_getBlockByNumber', [numberToHex(n), false]]),
          ['eth_chainId', []],
        ]);
      }
    },
  );

  it('requires consent specific to the provider path, chain, transaction and confirmation policy before disclosure', async () => {
    const c = buildCase(LABELS[0]!);
    const { options, calls } = fixture(c);
    const scope = { ...options, chainId: 31337 };
    const seller = subject(c, 'seller');
    for (const changes of [
      { endpoint: URL + 'b' },
      { chainId: 11155111 },
      { transactionHash: OTHER_HASH },
      { minConfirmations: 1 },
    ]) {
      const approvedDigest = digestOf(settlementReadDisclosure({ ...scope, ...changes }));
      await expect(verifySettlementFromRpc({ ...options, approvedDigest }, seller)).rejects.toMatchObject({
        code: 'P13_CONSENT_REQUIRED',
      });
    }
    for (const endpoint of [
      'http://rpc.invalid',
      'https://rpc.invalid',
      URL + '?secret',
      URL + '#hash',
      'http://u:p@127.0.0.1',
      'ipc:local',
      'bad url',
    ]) {
      await expect(verifySettlementFromRpc({ ...options, endpoint }, seller)).rejects.toMatchObject({
        code: 'P13_NETWORK_REFUSED',
      });
    }
    expect(() => settlementReadDisclosure({ ...scope, chainId: 1 })).toThrow();
    expect(() => settlementReadDisclosure({ ...scope, transactionHash: '0x0' })).toThrow();
    for (const minConfirmations of [0, 1025, Infinity, 1.5])
      expect(() => settlementReadDisclosure({ ...scope, minConfirmations })).toThrow();
    await expect(
      verifySettlementFromRpc({ ...options, fetchFn: undefined as never }, seller),
    ).rejects.toMatchObject({ code: 'P13_NETWORK_REFUSED' });
    await expect(
      verifySettlementFromRpc({ ...options, transactionHash: OTHER_HASH }, seller),
    ).rejects.toMatchObject({ code: 'P13_CONSENT_REQUIRED' });
    const another = buildCase('other-router-token');
    await expect(verifySettlementFromRpc(options, subject(another, 'seller'))).rejects.toMatchObject({
      code: 'P13_MANIFEST_MISMATCH',
    });
    expect(calls).toHaveLength(0);
  });

  it('checks local authorization inputs before any provider contact and never invokes accessors', async () => {
    const c = buildCase(LABELS[0]!);
    const f = fixture(c);
    const seller = subject(c, 'seller');
    const disposed = secret(1n);
    disposed.dispose();
    for (const [expectedNet, code] of [
      [disposed, 'P13_SECRET_DISPOSED'],
      [1n, 'P13_RECORD_INVALID'],
    ] as const) {
      await expect(
        verifySettlementFromRpc(f.options, { ...seller, expectedNet } as SettlementReadSubject),
      ).rejects.toMatchObject({ code });
    }
    const payer = subject(c, 'payer');
    const getter = vi.fn(() => c.statement);
    Object.defineProperty(payer, 'statement', { get: getter, enumerable: true });
    await expect(verifySettlementFromRpc(f.options, payer)).rejects.toMatchObject({
      code: 'P13_RECORD_INVALID',
    });
    const changed = { ...f.options };
    Object.defineProperty(changed, 'endpoint', { get: getter, enumerable: true });
    await expect(verifySettlementFromRpc(changed, seller)).rejects.toMatchObject({
      code: 'P13_RECORD_INVALID',
    });
    await expect(
      verifySettlementFromRpc({ ...f.options, signal: {} as AbortSignal }, seller),
    ).rejects.toMatchObject({ code: 'P13_RECORD_INVALID' });
    expect(getter).not.toHaveBeenCalled();
    expect(f.calls).toHaveLength(0);
  });

  it('reveals no hash to a provider on the wrong chain and rejects a late chain switch', async () => {
    const c = buildCase(LABELS[0]!);
    for (const at of [1, 2]) {
      let reads = 0;
      const { options, calls } = fixture(c, (r, q) => {
        if (q.method === 'eth_chainId' && ++reads === at) r.result = '0x1';
      });
      await expect(verifySettlementFromRpc(options, subject(c, 'seller'))).rejects.toMatchObject({
        code: 'P13_NETWORK_REFUSED',
      });
      if (at === 1) expect(calls.map((x) => x.method)).toEqual(['eth_chainId']);
    }
  });

  it('returns no-receipt and not-decrypted without prompting for additional authority', async () => {
    const c = buildCase(LABELS[0]!);
    const s = { ...subject(c, 'seller'), decryptions: [] };
    const pending = fixture(c, (r, q) => {
      if (q.method === 'eth_getTransactionReceipt') r.result = null;
    });
    expect(await verifySettlementFromRpc(pending.options, s)).toMatchObject({
      state: 'unknown',
      reason: 'no-receipt',
      evidenceKeyDigest: null,
    });
    expect(pending.calls.map((x) => x.method)).toEqual([
      'eth_chainId',
      'eth_getTransactionReceipt',
      'eth_chainId',
    ]);
    expect(await verifySettlementFromRpc(fixture(c).options, s)).toMatchObject({
      state: 'unknown',
      reason: 'not-decrypted',
    });
  });

  it('hands altered but well-formed calldata and event payloads to the original checks', async () => {
    const c = buildCase(LABELS[0]!);
    for (const input of ['0x00000000', c.p.tx.input + '00']) {
      const f = fixture(c, (r, q) => {
        if (q.method === 'eth_getTransactionByHash') row(r.result).input = input;
      });
      expect(await verifySettlementFromRpc(f.options, subject(c, 'payer'))).toMatchObject({
        state: 'unknown',
        reason: 'binding-mismatch',
      });
    }
    const f = fixture(c, (r, q) => {
      if (q.method === 'eth_getTransactionReceipt') row(r.result).logs = [];
    });
    expect(await verifySettlementFromRpc(f.options, subject(c, 'seller'))).toMatchObject({
      state: 'unknown',
    });
  });

  it('defers reverted receipts until the same canonical and depth checks as successful receipts', async () => {
    const c = buildCase(LABELS[0]!);
    for (const canonical of [false, true]) {
      const f = fixture(c, (r, q) => {
        if (q.method === 'eth_getTransactionReceipt')
          Object.assign(row(r.result), { status: '0x0', logs: [] });
        if (!canonical && q.method === 'eth_blockNumber') r.result = numberToHex(c.p.receipt.blockNumber);
      });
      const verify = verifySettlementFromRpc(f.options, subject(c, 'payer'));
      if (canonical) expect(await verify).toMatchObject({ state: 'reverted' });
      else await expect(verify).rejects.toMatchObject({ code: 'P13_STALE', retryable: true });
    }
  });

  it('rejects forks, discontinuous parents, disappeared blocks and changed or inconsistent anchors', async () => {
    const c = buildCase(LABELS[0]!);
    for (const mutate of ['orphaned', 'unlinked', 'missing', 'anchor-replaced', 'anchor-parent-changed']) {
      let blocks = 0;
      const f = fixture(c, (r, q) => {
        if (q.method !== 'eth_getBlockByNumber') return;
        ++blocks;
        if (mutate === 'missing') r.result = null;
        if (mutate === 'unlinked' && blocks === 1) row(r.result).parentHash = OTHER_HASH;
        if (mutate === 'orphaned' && blocks === 2) row(r.result).parentHash = OTHER_HASH;
        if (mutate === 'orphaned' && blocks === 3) row(r.result).hash = OTHER_HASH;
        if (mutate === 'anchor-replaced' && blocks === 4) row(r.result).hash = OTHER_HASH;
        if (mutate === 'anchor-parent-changed' && blocks === 4) row(r.result).parentHash = OTHER_HASH;
      });
      await expect(verifySettlementFromRpc(f.options, subject(c, 'seller')), mutate).rejects.toMatchObject({
        code: 'P13_STALE',
        retryable: true,
      });
    }
  });

  it('rejects malformed envelopes, unbound transaction identities, oversized fields and mixed log evidence', async () => {
    const c = buildCase(LABELS[0]!);
    const receipt = 'eth_getTransactionReceipt',
      tx = 'eth_getTransactionByHash',
      block = 'eth_getBlockByNumber';
    const cases: [string, (r: Row) => void][] = [
      [
        'eth_chainId',
        (r) => {
          r.id = -1;
        },
      ],
      [
        'eth_chainId',
        (r) => {
          r.jsonrpc = '1.0';
        },
      ],
      [
        'eth_chainId',
        (r) => {
          delete r.result;
        },
      ],
      ...(
        [
          [receipt, 'transactionHash', OTHER_HASH],
          [receipt, 'status', '0x00'],
          [receipt, 'logs', Array.from({ length: 1025 }, () => ({}))],
          [tx, 'hash', OTHER_HASH],
          [tx, 'blockHash', OTHER_HASH],
          [tx, 'blockNumber', '0x0'],
          [tx, 'transactionIndex', '0x0'],
          [tx, 'from', c.p.stealth],
          [tx, 'to', c.p.stealth],
          [tx, 'chainId', '0x1'],
          [tx, 'type', '0x3'],
          [tx, 'value', '0x' + '1'.repeat(65)],
          [tx, 'input', '0x' + 'aa'.repeat(8193)],
          [block, 'number', '0x0'],
          [block, 'transactions', [c.p.tx.hash, OTHER_HASH]],
          [block, 'transactions', [c.p.tx.hash, c.p.tx.hash]],
          [block, 'transactions', [null, c.p.tx.hash]],
        ] as [string, string, unknown][]
      ).map(([m, key, val]): [string, (r: Row) => void] => [
        m,
        (r) => {
          row(r.result)[key] = val;
        },
      ]),
      ...(
        [
          ['transactionHash', OTHER_HASH],
          ['blockHash', OTHER_HASH],
          ['blockNumber', '0x2'],
          ['transactionIndex', '0x0'],
          ['removed', true],
          ['removed', 'false'],
          ['logIndex', '0x01'],
          ['data', '0x' + '00'.repeat(4097)],
          ['topics', Array(5).fill(OTHER_HASH)],
        ] as [string, unknown][]
      ).map(([key, val]): [string, (r: Row) => void] => [
        receipt,
        (r) => {
          logs(row(r.result).logs)[0]![key] = val;
        },
      ]),
      [
        receipt,
        (r) => {
          const l = logs(row(r.result).logs);
          l[1]!.logIndex = l[0]!.logIndex;
        },
      ],
      [
        receipt,
        (r) => {
          row(r.result).status = '0x0';
        },
      ],
      [
        tx,
        (r) => {
          r.result = null;
        },
      ],
      [
        'eth_blockNumber',
        (r) => {
          r.result = '0x20000000000000';
        },
      ],
    ];
    for (const [method, mutate] of cases) {
      const f = fixture(c, (r, q) => {
        if (q.method === method) mutate(r);
      });
      await expect(verifySettlementFromRpc(f.options, subject(c, 'seller'))).rejects.toMatchObject({
        code: 'P13_RECORD_INVALID',
      });
    }
  });

  it('cancels before disclosure or during a stalled transport, drops late replies and releases the caller', async () => {
    const c = buildCase(LABELS[0]!);
    const f = fixture(c);
    f.controller.abort();
    await expect(verifySettlementFromRpc(f.options, subject(c, 'seller'))).rejects.toMatchObject({
      code: 'P13_CANCELLED',
    });
    expect(f.calls).toHaveLength(0);
    const live = fixture(c);
    let release!: (value: Response) => void;
    let observed: AbortSignal | null | undefined;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stalled = vi.fn<SettlementReadOptions['fetchFn']>((_, init) => {
      observed = init?.signal;
      started();
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    const verifying = verifySettlementFromRpc({ ...live.options, fetchFn: stalled }, subject(c, 'seller'));
    await entered;
    live.controller.abort('arbitrary private abort reason');
    await expect(verifying).rejects.toMatchObject({
      code: 'P13_CANCELLED',
      message: 'settlement read ended',
    });
    expect(observed?.aborted).toBe(true);
    release(Response.json({ jsonrpc: '2.0', id: 1, result: '0x7a69' }));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(stalled).toHaveBeenCalledTimes(1);
  });

  it('cancels a stalled response body even when the injected transport ignores its signal', async () => {
    const c = buildCase(LABELS[0]!);
    const f = fixture(c);
    let ready!: () => void;
    const reading = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          ready();
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const verifying = verifySettlementFromRpc(
      { ...f.options, fetchFn: () => Promise.resolve(new Response(stream)) },
      subject(c, 'seller'),
    );
    await reading;
    f.controller.abort();
    await expect(verifying).rejects.toMatchObject({ code: 'P13_CANCELLED' });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it('ends the read when the deadline signal fires even if the injected transport ignores abort', async () => {
    const c = buildCase(LABELS[0]!);
    const f = fixture(c);
    const deadline = new AbortController();
    const clock = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const stalled = vi.fn(() => {
      enter();
      return new Promise<Response>(() => undefined);
    });
    try {
      const verification = verifySettlementFromRpc({ ...f.options, fetchFn: stalled }, subject(c, 'seller'));
      await entered;
      deadline.abort();
      await expect(verification).rejects.toMatchObject({ code: 'P13_STALE', retryable: true });
      expect(clock).toHaveBeenCalledWith(30_000);
      expect(stalled).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('cancels an oversized announced response without reading the body', async () => {
    const c = buildCase(LABELS[0]!);
    const cancel = vi.fn();
    const large = new Response(new ReadableStream({ cancel }), { headers: { 'Content-Length': '2097153' } });
    const f = fixture(c);
    await expect(
      verifySettlementFromRpc({ ...f.options, fetchFn: () => Promise.resolve(large) }, subject(c, 'seller')),
    ).rejects.toMatchObject({ code: 'P13_NETWORK_REFUSED' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('bounds response payloads and removes server or transport details from errors', async () => {
    const c = buildCase(LABELS[0]!);
    const f = fixture(c);
    const error = { code: 'P13_NETWORK_REFUSED', message: 'settlement RPC read failed' };
    const functions: SettlementReadOptions['fetchFn'][] = [
      () => Promise.reject(new Error('sensitive upstream request')),
      () =>
        Promise.resolve(
          Response.json({ jsonrpc: '2.0', id: 1, error: { code: -1, message: 'sensitive content' } }),
        ),
      () => Promise.resolve(new Response('not-json')),
      () => Promise.resolve(new Response(new Uint8Array(2 * 1024 * 1024 + 1))),
      () => {
        const response = Response.json({});
        Object.defineProperty(response, 'redirected', { value: true });
        return Promise.resolve(response);
      },
    ];
    for (const fetchFn of functions)
      await expect(
        verifySettlementFromRpc({ ...f.options, fetchFn }, subject(c, 'seller')),
      ).rejects.toMatchObject(error);
  });

  it('stops the walk at the aggregate byte budget even for valid individually bounded replies', async () => {
    const c = buildCase(LABELS[0]!);
    const padding = 'x'.repeat(1_990_000);
    const f = fixture(
      c,
      (reply, call) => {
        if (call.method === 'eth_getBlockByNumber') row(reply.result).padding = padding;
      },
      32,
    );
    await expect(verifySettlementFromRpc(f.options, subject(c, 'seller'))).rejects.toMatchObject({
      code: 'P13_NETWORK_REFUSED',
    });
    expect(f.calls.filter((q) => q.method === 'eth_getBlockByNumber')).toHaveLength(17);
  });

  it('verifies the maximum supported depth and concurrent independent reads with a bounded request count', async () => {
    const c = buildCase(LABELS[0]!);
    const max = fixture(c, undefined, 1024);
    expect((await verifySettlementFromRpc(max.options, subject(c, 'seller'))).state).toBe('verified');
    expect(max.calls).toHaveLength(1030);
    for (let batch = 0; batch < 3; batch++) {
      const reads = Array.from({ length: 4 }, (_, i) => fixture(c, undefined, 1 + i));
      const verdicts = await Promise.all(
        reads.map((f) => verifySettlementFromRpc(f.options, subject(c, 'seller'))),
      );
      expect(verdicts.every((v) => v.state === 'verified')).toBe(true);
      for (const f of reads) expect(f.calls).toHaveLength(6 + f.options.minConfirmations);
    }
  });
});
