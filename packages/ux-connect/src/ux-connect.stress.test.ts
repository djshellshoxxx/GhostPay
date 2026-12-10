import { describe, expect, it } from 'vitest';
import {
  advancePendingWait,
  assessAccount,
  createPendingWait,
  pollPolicy,
  resolvePendingProposal,
  validateMatrix,
  type WalletProfile,
} from './compat.js';
import {
  advance,
  createSignSession,
  describeTx,
  describeTypedData,
  type TxSignRequest,
  type TypedDataSignRequest,
} from './hwsigner.js';
import { createGuardedSigner, createInMemorySigner } from './signer.js';
import { createWcProvider, type WcRelayTransport } from './wcprovider.js';
import {
  acceptResponse,
  allowedMethods,
  buildProposal,
  buildRequest,
  CURRENT_DISCLOSURE_VERSION,
  emptyPending,
  parsePairingUri,
  redactPairingUri,
  relayGate,
  RpcCodes,
  settleSession,
  sweepExpired,
  type PendingTable,
  type RelaySettings,
} from './wcsession.js';
import { ADDR_A, ADDR_B, KEY, SIG, TOKEN, TOPIC } from './fixtures.testutil.js';

const ORIGIN = 'https://pay.example';
const CHAIN = 'eip155:1';
const PAIR_URI = `wc:${'12'.repeat(32)}@2?relay-protocol=irn&symKey=${KEY}`;
const TX_HASH = '0x' + 'ee'.repeat(32);

function hex32(n: number): string {
  return '0x' + n.toString(16).padStart(64, '0');
}

describe('Milestone 4 stress campaign (@ghostpay/ux-connect)', () => {
  it('sustains 10,000 smart-wallet account assessments and PendingRef lifecycles with zero failures', () => {
    const startMs = Date.now();
    const heapBefore = process.memoryUsage().heapUsed;
    const mat = validateMatrix([
      {
        id: 'safe',
        rdns: 'app.safe',
        name: 'Safe Wallet',
        kind: 'contract',
        eip1271: true,
        eip4337: false,
        eip5792: true,
        typedDataV4: true,
        asyncConfirmation: true,
      },
      {
        id: 'eoa',
        rdns: 'io.eoa',
        name: 'Plain EOA',
        kind: 'eoa',
        eip1271: false,
        eip4337: false,
        eip5792: false,
        typedDataV4: true,
        asyncConfirmation: false,
      },
    ]);
    if (!mat.ok) throw new Error(mat.error);
    const matrix: readonly WalletProfile[] = mat.value;
    const codes = ['0x', '0x0', '0x6080604052', '0xef0100' + 'ab'.repeat(20), '0xef0100' + '00'.repeat(20), 'bad'];

    let ops = 0;
    for (let i = 0; i < 10_000; i += 1) {
      const code = codes[i % codes.length];
      const report = assessAccount({
        code,
        rdns: i % 2 === 0 ? 'app.safe' : 'io.eoa',
        matrix,
        token: { permit: true, native: i % 10 === 0 },
      });
      if (report.accountKind === 'contract' || report.accountKind === 'invalid') {
        expect(report.path).not.toBe('permit');
        expect(report.poll.timeoutMs).toBeNull();
      }
      const isProposal = i % 3 !== 0;
      const wait = createPendingWait({
        kind: isProposal ? (i % 2 === 0 ? 'safeTxHash' : 'userOpHash') : 'txHash',
        hash: hex32(i + 1),
        policy: pollPolicy(isProposal),
        createdAtMs: i * 10,
      });
      expect(wait.ok).toBe(true);
      if (!wait.ok) continue;
      if (isProposal) {
        expect(advancePendingWait(wait.value, { receipt: 'success' }, i * 10 + 5).ok).toBe(false);
        const resolved = resolvePendingProposal(wait.value, hex32(i + 100_000), i * 10 + 10);
        expect(resolved.ok).toBe(true);
        if (resolved.ok) {
          const confirmed = advancePendingWait(resolved.value, { receipt: 'success' }, i * 10 + 20);
          expect(confirmed.ok && confirmed.value.status === 'confirmed').toBe(true);
        }
      } else {
        const confirmed = advancePendingWait(wait.value, { receipt: 'success' }, i * 10 + 20);
        expect(confirmed.ok && confirmed.value.status === 'confirmed').toBe(true);
      }
      ops += 1;
    }

    const elapsedMs = Date.now() - startMs;
    const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);
    expect(ops).toBe(10_000);
    expect(elapsedMs).toBeLessThan(30_000);
    expect(heapDeltaMb).toBeLessThan(128);
  });

  it('sustains 10,000 clear-signing displays and session state transitions with zero drift', () => {
    const startMs = Date.now();
    const transferPrefix = '0xa9059cbb' + '0'.repeat(24) + ADDR_B.slice(2);
    const approvePrefix = '0x095ea7b3' + '0'.repeat(24) + ADDR_B.slice(2);

    let ops = 0;
    for (let i = 0; i < 10_000; i += 1) {
      if (i % 2 === 0) {
        const data =
          i % 6 === 0
            ? '0x'
            : i % 6 === 2
              ? transferPrefix + BigInt(i + 1).toString(16).padStart(64, '0')
              : approvePrefix + (i % 12 === 4 ? 'f'.repeat(64) : BigInt(i + 1).toString(16).padStart(64, '0'));
        const req: TxSignRequest = {
          kind: 'transaction',
          chainId: 1,
          to: TOKEN,
          value: 0n,
          data,
          nonce: i,
          gasLimit: 65_000n,
          maxFeePerGas: 30_000_000_000n,
          maxPriorityFeePerGas: 1_000_000_000n,
        };
        const d = describeTx(req, { tokenDecimals: 6, tokenSymbol: 'USDC' });
        expect(d.ok).toBe(true);
        const sess = createSignSession({ id: `s-${i}`, request: req, nowMs: i * 100, timeoutMs: 10_000 });
        expect(sess.ok).toBe(true);
        if (sess.ok) {
          const out = advance(
            sess.value,
            { type: 'signature', signature: SIG, from: ADDR_A },
            i % 4 === 0 ? i * 100 + 500 : i * 100 + 20_000,
            ADDR_A,
          );
          expect(out.status).toBe(i % 4 === 0 ? 'signed' : 'expired');
        }
      } else {
        const td: TypedDataSignRequest = {
          kind: 'typedData',
          chainId: 1,
          typedData: {
            domain: { name: `Token-${i}`, chainId: 1, verifyingContract: TOKEN },
            primaryType: 'Permit',
            types: { Permit: [{ name: 'value', type: 'uint256' }] },
            message: {
              owner: ADDR_A,
              spender: ADDR_B,
              value: i % 5 === 0 ? '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff' : String(i),
            },
          },
        };
        const d = describeTypedData(td);
        expect(d.ok).toBe(true);
        if (d.ok && i % 5 === 0) expect(d.value.warnings).toContain('unlimited-approval');
      }
      ops += 1;
    }

    expect(ops).toBe(10_000);
    expect(Date.now() - startMs).toBeLessThan(30_000);
  });

  it('sustains 5,000 WalletConnect session request/response/sweep/URI/gate cycles including table saturation', () => {
    const prop = buildProposal(1);
    if (!prop.ok) throw new Error(prop.error);
    const settled = settleSession({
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
      nowSec: 1_000_000,
      expirySec: 1_100_000,
    });
    if (!settled.ok) throw new Error(settled.error.message);
    const session = settled.value;
    const settings: RelaySettings = {
      optedIn: true,
      disclosureAcked: CURRENT_DISCLOSURE_VERSION,
      relayUrl: 'wss://relay.example:443/v2',
      projectId: 'a'.repeat(32),
    };

    let pending: PendingTable = emptyPending;
    let ops = 0;
    for (let i = 1; i <= 5_000; i += 1) {
      const nowMs = 1_000_000_000 + i * 10;
      const built = buildRequest({
        session,
        origin: ORIGIN,
        chain: CHAIN,
        method: i % 2 === 0 ? 'eth_chainId' : 'eth_sendTransaction',
        params: i % 2 === 0 ? [] : [{ from: ADDR_A, to: ADDR_B, value: '0x1' }],
        id: i,
        nowMs,
        pending,
        ttlMs: 2_000,
      });
      if (!built.ok) {
        // Table reached 64-entry saturation -> sweep and retry.
        const swept = sweepExpired(pending, nowMs + 5_000);
        pending = swept.pending;
        expect(pending.size).toBe(0);
        ops += 1;
        continue;
      }
      pending = built.value.pending;
      if (i % 3 !== 0) {
        const acc = acceptResponse({
          session,
          topic: TOPIC,
          response: { id: i, result: i % 2 === 0 ? '0x1' : TX_HASH },
          pending,
          nowMs: nowMs + 1,
          peerUrl: 'https://wallet.example/rpc',
        });
        expect(acc.ok).toBe(true);
        if (acc.ok) pending = acc.value.pending;
      }
      if (i % 50 === 0) {
        expect(parsePairingUri(PAIR_URI).ok).toBe(true);
        expect(redactPairingUri(PAIR_URI)).not.toContain(KEY);
        expect(relayGate(settings)).toBe('ok');
      }
      ops += 1;
    }

    const finalSweep = sweepExpired(pending, 2_000_000_000);
    expect(finalSweep.pending.size).toBe(0);
    expect(ops).toBe(5_000);
  });

  it('sustains 500 repeated signer init/sign/cancel/destroy cycles and 5,000 concurrent WcProvider async RPC ops', async () => {
    const startMs = Date.now();
    const heapBefore = process.memoryUsage().heapUsed;

    // 500 repeated InMemorySigner + GuardedSigner init/sign/destroy cycles.
    const txReq: TxSignRequest = {
      kind: 'transaction',
      chainId: 1,
      to: ADDR_B,
      value: 1n,
      data: '0x',
      nonce: 0,
      gasLimit: 21_000n,
      maxFeePerGas: 10n,
      maxPriorityFeePerGas: 1n,
    };
    for (let i = 0; i < 500; i += 1) {
      const mem = createInMemorySigner({
        address: ADDR_A,
        privateKey: new Uint8Array(32).fill((i % 250) + 1),
        signTransactionWithKey: () => SIG,
        signTypedDataWithKey: () => SIG,
      });
      expect(mem.ok).toBe(true);
      if (!mem.ok) continue;
      const guarded = createGuardedSigner({
        signer: mem.value,
        nowMs: () => 10_000 + i,
        review: () => ({ approved: i % 10 !== 0 }),
        recoverAddress: () => ADDR_A,
      });
      expect(guarded.ok).toBe(true);
      if (!guarded.ok) continue;
      const res = await guarded.value.sign(txReq);
      expect(res.ok).toBe(i % 10 !== 0);
      guarded.value.destroy();
      mem.value.destroy();
    }

    // 500 repeated WcProvider lifecycles x 10 concurrent requests each = 5,000 concurrent async RPC ops.
    const settings: RelaySettings = {
      optedIn: true,
      disclosureAcked: CURRENT_DISCLOSURE_VERSION,
      relayUrl: 'wss://relay.example:443/v2',
      projectId: 'b'.repeat(32),
    };
    const transport: WcRelayTransport = {
      connect: () =>
        Promise.resolve({
          uri: PAIR_URI,
          topic: TOPIC,
          expirySec: 1_003_600,
          peerUrl: 'https://wallet.example',
          settled: {
            eip155: {
              chains: [CHAIN],
              methods: [...allowedMethods],
              events: ['chainChanged'],
              accounts: [`${CHAIN}:${ADDR_A}`],
            },
          },
        }),
      send: ({ request }) => {
        if (request.method === 'eth_chainId') return Promise.resolve({ response: { id: request.id, result: '0x1' } });
        if (request.method === 'eth_accounts') return Promise.resolve({ response: { id: request.id, result: [ADDR_A] } });
        return Promise.resolve({ response: { id: request.id, result: TX_HASH } });
      },
      disconnect: () => Promise.resolve(undefined),
    };

    let asyncOps = 0;
    for (let c = 0; c < 500; c += 1) {
      const created = await createWcProvider({
        settings,
        origin: ORIGIN,
        chainId: 1,
        transport,
        nowMs: () => 1_000_000_000 + c,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) continue;
      const prov = created.value;

      const batch = Array.from({ length: 10 }, (_, j) => {
        if (j === 9) {
          // Non-allowlisted method rejected concurrently without breaking valid sibling calls.
          return prov
            .request({ method: 'eth_sign', params: [] })
            .then(
              () => 'unexpected',
              (e: unknown) => (e as { code?: number }).code,
            );
        }
        return prov.request({ method: j % 2 === 0 ? 'eth_chainId' : 'eth_accounts' });
      });
      const results = await Promise.all(batch);
      expect(results[9]).toBe(RpcCodes.unsupportedMethod);
      expect(results[0]).toBe('0x1');
      expect(results[1]).toEqual([ADDR_A]);
      expect(prov.pendingCount()).toBe(0);
      await prov.close();
      expect(prov.closed).toBe(true);
      expect(prov.uri).toBe('');
      asyncOps += 10;
    }

    const elapsedMs = Date.now() - startMs;
    const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);
    expect(asyncOps).toBe(5_000);
    expect(elapsedMs).toBeLessThan(30_000);
    expect(heapDeltaMb).toBeLessThan(128);
  });
});
