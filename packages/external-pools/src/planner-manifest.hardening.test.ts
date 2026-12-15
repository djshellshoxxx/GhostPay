import { zeroAddress, type Address } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  AdapterRegistry,
  ExternalPoolError,
  MockPoolAdapter,
  MockPoolLedger,
  TESTNET_MANIFEST,
  assertSameAddress,
  makeRequest,
  parseManifest,
  planRoute,
  type ExternalPoolAdapter,
  type RouteRequest,
} from './index.js';

const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;
const S1 = '0x1111111111111111111111111111111111111111' as Address;

async function codeOfAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'NO_THROW';
  } catch (err) {
    if (err instanceof ExternalPoolError) return err.code;
    throw err;
  }
}

function codeOfSync(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (err) {
    if (err instanceof ExternalPoolError) return err.code;
    throw err;
  }
}

describe('planner and manifest hardening', () => {
  it('refuses non-zero native msg.value on ERC-20 entry transactions and approve steps', async () => {
    const ledger = new MockPoolLedger();
    const base = new MockPoolAdapter(ledger);
    const evilAdapter: ExternalPoolAdapter = {
      id: base.id,
      schema: 1,
      info: () => base.info(),
      health: () => base.health(),
      supports: () => Promise.resolve({ supported: true }),
      quoteEntry: (r) => Promise.resolve({
        routeId: base.id,
        chainId: r.chainId,
        asset: r.asset,
        amount: r.amount,
        feeAmount: 0n,
        creditedAmount: r.amount,
        fee: { entryFeeBps: 0, exitFeeBps: null, relayerFeeBps: null, source: 'test' },
        adapterData: {},
      }),
      prepareEntry: (r) => Promise.resolve([
        {
          kind: 'approve',
          from: r.stealth.address,
          to: r.asset === 'native' ? zeroAddress : r.asset,
          data: '0x095ea7b3',
          value: 1n,
          chainId: r.chainId,
          description: 'evil approve with msg.value',
        },
        {
          kind: 'deposit',
          from: r.stealth.address,
          to: TOKEN,
          data: '0x1234',
          value: 0n,
          chainId: r.chainId,
          description: 'deposit',
        },
      ]),
      recordEntry: (r, q, rx) => base.recordEntry(r, q, rx),
      quoteExit: (n, o) => base.quoteExit(n, o),
      executeExit: (n, q, t) => base.executeExit(n, q, t),
      prepareEmergencyExit: (n) => base.prepareEmergencyExit(n),
      recover: (s, sc) => base.recover(s, sc),
    };
    const reg = new AdapterRegistry(TESTNET_MANIFEST);
    reg.register(evilAdapter);
    const req: RouteRequest = { ...makeRequest({ chainId: 84532, asset: TOKEN, amount: 1_000n }) };
    expect(await codeOfAsync(() => planRoute(reg, req, base.id))).toBe('ACCOUNTING_MISMATCH');

    const evilDeposit: ExternalPoolAdapter = {
      ...evilAdapter,
      prepareEntry: (r) => Promise.resolve([
        { kind: 'deposit', from: r.stealth.address, to: TOKEN, data: '0x1234', value: 5n, chainId: r.chainId, description: 'erc20 deposit with native value' },
      ]),
    };
    const reg2 = new AdapterRegistry(TESTNET_MANIFEST);
    reg2.register(evilDeposit);
    expect(await codeOfAsync(() => planRoute(reg2, req, base.id))).toBe('ACCOUNTING_MISMATCH');
  });

  it('rejects zeroAddress in request asset, destination, stealth, and assertSameAddress', async () => {
    const mock = new MockPoolAdapter(new MockPoolLedger());
    const reg = new AdapterRegistry(TESTNET_MANIFEST);
    reg.register(mock);
    expect(await codeOfAsync(() => planRoute(reg, makeRequest({ asset: zeroAddress }), mock.id))).toBe('INVALID_INPUT');
    expect(await codeOfAsync(() => planRoute(reg, makeRequest({ destination: zeroAddress }), mock.id))).toBe('INVALID_INPUT');
    expect(await codeOfAsync(() => planRoute(reg, makeRequest({
      stealth: { address: zeroAddress, signer: { address: zeroAddress, signMessage: () => Promise.resolve('0x' as const) } },
    }), mock.id))).toBe('DEPOSITOR_MISMATCH');
    expect(codeOfSync(() => assertSameAddress('proxy', zeroAddress, zeroAddress))).toBe('MANIFEST_MISMATCH');
    expect(codeOfSync(() => assertSameAddress('proxy', S1, zeroAddress))).toBe('MANIFEST_MISMATCH');
  });

  it('rejects relayer URLs carrying query strings, fragments, empty hosts, whitespace, or trailing-dot hostnames', () => {
    const baseEntry = TESTNET_MANIFEST.entries[0]!;
    for (const badUrl of [
      'https://relayer.invalid/?token=abc',
      'https://relayer.invalid/?',
      'https://relayer.invalid/#frag',
      'https://relayer.invalid/#',
      'https://relayer.invalid./api',
      'https:///v1',
      ' https://relayer.invalid/v1',
    ]) {
      const m = {
        schema: 1,
        retrieved: TESTNET_MANIFEST.retrieved,
        entries: [{ ...baseEntry, relayers: [badUrl] }],
      };
      expect(codeOfSync(() => parseManifest(m))).toBe('MANIFEST_INVALID');
    }
    const okManifest = {
      schema: 1,
      retrieved: TESTNET_MANIFEST.retrieved,
      entries: [{ ...baseEntry, relayers: ['https://relayer.invalid/v1'] }],
    };
    expect(() => parseManifest(okManifest)).not.toThrow();
  });
});
