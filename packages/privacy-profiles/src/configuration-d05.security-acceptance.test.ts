import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { describePreset } from './claims.js';
import { emptyConfig, loadConfig, parseConfig, serializeConfig, toConfig } from './config.js';
import { ALL_CAPABILITIES } from './keys.js';
import { applyPreset } from './resolve.js';
import { createSnapshot, reviewConfig, snapshotIsCurrent } from './snapshot.js';
import type { Capability, Context, OptionId } from './types.js';

// Reproducible, bounded budgets: 2,048 D05 contexts + 512 schema injections + 512 review contexts.
const SEED = 0x0d052026;
const ownPool = ['manifest:shielded-pool', 'pool-relayer', 'pool-note'] as const;
const poolOnlyExclusions: readonly OptionId[] = [
  'net.rpcProfile', 'net.relayerProfile', 'net.rpcMode', 'net.endpointSeparation', 'net.scanMode',
  'pay.payerMode', 'sweep.hops', 'btc.mode', 'pay.amountVisibility',
];

const contextArb = fc.record({
  action: fc.constantFrom('settings' as const, 'pay' as const, 'sweep' as const),
  chainId: fc.constantFrom(31337, 11155111, 84532, 1),
  env: fc.constantFrom('web' as const, 'web-onion' as const, 'node' as const),
  asset: fc.constantFrom('native' as const, 'erc20' as const, 'erc20-permit' as const, 'confidential' as const),
  caps: fc.subarray([...ALL_CAPABILITIES]),
});

describe('standalone configuration import is unambiguous and fail closed', () => {
  const ambiguous = [
    ['version', '{"v":99,"v":2,"preset":"custom","values":{},"acks":[],"consents":[]}'],
    ['escaped version', '{"v":99,"\\u0076":2,"preset":"custom","values":{},"acks":[],"consents":[]}'],
    ['preset', '{"v":2,"preset":"shielded","preset":"standard","values":{},"acks":[],"consents":[]}'],
    ['gas downgrade', '{"v":2,"preset":"custom","values":{"sweep.exitGas":"eip7702","sweep.exitGas":"buffer"},"acks":[],"consents":[]}'],
    ['escaped gas key', '{"v":2,"preset":"custom","values":{"sweep.exitGas":"buffer","sweep.\\u0065xitGas":"eip7702"},"acks":[],"consents":[]}'],
    ['acknowledgement', '{"v":2,"preset":"custom","values":{},"acks":[],"acks":["privacy.ack.ctTrust"],"consents":[]}'],
    ['consent', '{"v":2,"preset":"custom","values":{},"acks":[],"consents":[],"consents":["party:rpc"]}'],
  ] as const;

  it.each(ambiguous)('rejects duplicated %s without silently selecting the last value', (_name, text) => {
    expect(parseConfig(text)).toMatchObject({ ok: false, errors: [{ code: 'E_CONFIG_NOT_JSON', path: '' }] });
    const loaded = loadConfig(text);
    expect(loaded.source).toBe('default');
    expect(loaded.config).toEqual(emptyConfig());
    expect(loaded.errors).not.toEqual([]);
  });

  it.each(['2.0', '2e0', '-0'])('requires a canonical integer version token instead of %s', version => {
    const text = `{"v":${version},"preset":"custom","values":{},"acks":[],"consents":[]}`;
    expect(parseConfig(text)).toMatchObject({ ok: false, errors: [{ code: 'E_CONFIG_NOT_JSON', path: '' }] });
  });

  it('keeps canonical v1 and v2 values compatible without inventing consent on migration', () => {
    for (const version of [1, 2]) {
      const raw = { v: version, preset: 'custom', values: { 'sweep.exitGas': 'eip7702' },
        acks: ['privacy.ack.poolDisclosure'], ...(version === 2 ? { consents: [] } : {}) };
      const result = parseConfig(JSON.stringify(raw));
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('Canonical historical config must remain readable');
      expect(result.config.values).toEqual(raw.values);
      expect(result.config.acks).toEqual(raw.acks);
      expect(result.config.consents).toEqual([]);
      expect(parseConfig(serializeConfig(result.config))).toMatchObject({ ok: true, config: result.config });
    }
  });

  it('rejects 512 seeded attempts to embed live authority into a configuration document', () => {
    fc.assert(fc.property(
      fc.constantFrom('approved', 'qualified', 'capabilities', 'snapshot', 'evidenceDigest', 'sessionEpoch', 'operationDigest'),
      fc.jsonValue(),
      (field, value) => {
        const raw = { v: 2, preset: 'custom', values: { 'invoice.encrypt': 'on' }, acks: [], consents: [], [field]: value };
        const result = parseConfig(raw);
        expect(result.ok).toBe(false);
        if (result.ok) throw new Error('Unknown authority field was accepted');
        expect(result.errors).toContainEqual(expect.objectContaining({ code: 'E_CONFIG_UNKNOWN_FIELD', path: `/${field}` }));
        expect(loadConfig(raw).config).toEqual(emptyConfig());
      },
    ), { seed: SEED + 1, numRuns: 512 });
  });
});

describe('D05 buffer-only Shielded proposals under seeded stress', () => {
  it('keeps all 2,048 generated proposals pool-only, buffer-funded and without recorded approvals', () => {
    fc.assert(fc.property(contextArb, ({ caps, ...scope }) => {
      const context: Context = { ...scope, capabilities: new Set(caps) };
      const proposal = applyPreset('shielded', context);
      expect(proposal.evaluation.effective['sweep.exitGas']).toBe('buffer');
      expect(proposal.selection.values['sweep.exitGas']).toBeUndefined();
      for (const option of poolOnlyExclusions) expect(proposal.selection.values[option], option).toBeUndefined();
      expect([undefined, 'delay']).toContain(proposal.selection.values['pay.amountBlur']);
      expect(proposal.selection.acks).toEqual([]);
      const config = toConfig(proposal.selection);
      expect(config.consents).toEqual([]);
      expect(parseConfig(serializeConfig(config))).toMatchObject({ ok: true, config });
      expect(describePreset('shielded', context)).toMatchObject({ qualification: 'unqualified', verified: false });
      const reordered = applyPreset('shielded', { ...context, capabilities: new Set([...caps].reverse()) });
      expect(reordered).toEqual(proposal);
    }), { seed: SEED, numRuns: 2048 });
  }, 300_000);

  it('keeps 512 imported disclosure records bound to exact chain, asset and execution context', () => {
    fc.assert(fc.property(
      fc.constantFrom(31337, 11155111, 84532),
      fc.constantFrom('native' as const, 'erc20' as const, 'erc20-permit' as const),
      fc.constantFrom('web' as const, 'web-onion' as const, 'node' as const),
      (chainId, asset, env) => {
        const context: Context = { action: 'settings', chainId, asset, env, capabilities: new Set<Capability>(ownPool) };
        const proposal = applyPreset('shielded', context);
        const review = reviewConfig(toConfig(proposal.selection), context);
        const accepted = toConfig({ ...proposal.selection, acks: review.evaluation.requiredAcks },
          review.requiredConsents.map(row => row.key));
        const imported = parseConfig(serializeConfig(accepted));
        expect(imported.ok).toBe(true);
        if (!imported.ok) throw new Error('Expected valid imported preferences and disclosure records');
        const result = createSnapshot(imported.config, context);
        expect(result.ok).toBe(true);
        if (!result.ok) throw new Error('Fully reviewed synthetic context must create a snapshot');
        expect(snapshotIsCurrent(result.snapshot, imported.config, context)).toBe(true);
        for (const changed of [
          { ...context, chainId: chainId === 31337 ? 11155111 : 31337 },
          { ...context, asset: asset === 'native' ? 'erc20' as const : 'native' as const },
          { ...context, env: env === 'web' ? 'node' as const : 'web' as const },
          { ...context, action: 'sweep' as const },
          { ...context, capabilities: new Set<Capability>() },
        ]) expect(snapshotIsCurrent(result.snapshot, imported.config, changed)).toBe(false);
        expect(review.requiredConsents.length).toBeGreaterThan(0);
        const missingParty = { ...imported.config, consents: imported.config.consents.slice(1) };
        expect(createSnapshot(missingParty, context).ok).toBe(false);
      },
    ), { seed: SEED + 2, numRuns: 512 });
  }, 300_000);
});
