import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ACK_KEYS,
  ACTIONS,
  ALL_CAPABILITIES,
  ASSET_KINDS,
  ENVS,
  OPTION_CATALOGUE,
  OPTION_IDS,
  PRESETS,
  TESTNET_BTC_NETWORKS,
  TESTNET_CHAIN_IDS,
  applyPreset,
  evaluate,
  explain,
  honestLabel,
  setOption,
  valueDef,
} from './index.js';
import type { Action, AssetKind, Capability, Context, Env, OptionId, PresetId, Selection, ValueDef } from './index.js';

const here = dirname(fileURLToPath(import.meta.url));
const DOCS_ROOT = join(here, '../../../docs/remote');
const MH_CATALOGUE_PATH = join(here, '../../metadata-hardening/src/catalogue.ts');

const FUZZ_SEED = 20261209;
const FUZZ_RUNS = 10_000;
const PRESET_APPLY_RUNS = 150;

const PRESET_IDS: readonly PresetId[] = [
  'standard',
  'enhanced',
  'shielded',
  'maximum',
  'confidential-amount',
];

const NET_PROFILES = [
  'direct',
  'tor-browser',
  'tor-socks',
  'onion',
  'i2p-outproxy',
  'nym-mixfetch',
  'nym-socks5',
  'ohttp',
] as const;

interface ParsedMhEntry {
  readonly id: string;
  readonly title: string;
  readonly hides: string;
  readonly doesNotProtect: string;
}

function parseMhCatalogueEntries(): ReadonlyMap<string, ParsedMhEntry> {
  const src = readFileSync(MH_CATALOGUE_PATH, 'utf8');
  const entries = new Map<string, ParsedMhEntry>();
  const lineRe = /^\s*'(MH-[A-Z0-9-]+)':\s*row\((['"])((?:\\.|(?!\2)[^\\])*)\2,\s*(?:true|false),\s*(['"])((?:\\.|(?!\4)[^\\])*)\4,\s*(.+)\),\s*$/gm;
  for (const m of src.matchAll(lineRe)) {
    const id = m[1];
    const title = m[3];
    const hides = m[5];
    const doesNotProtect = m[6];
    if (id !== undefined && title !== undefined && hides !== undefined && doesNotProtect !== undefined) {
      entries.set(id, { id, title, hides, doesNotProtect });
    }
  }
  return entries;
}

function readSpec(file: string): string {
  const full = file.startsWith('security-specs/') ? join(DOCS_ROOT, file) : join(DOCS_ROOT, 'privacy-specs', file);
  return readFileSync(full, 'utf8');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findValue(optionId: OptionId, value: string): ValueDef {
  const found = OPTION_CATALOGUE[optionId].values.find((v) => v.value === value);
  if (found === undefined) {
    throw new Error(`Missing value ${optionId}=${value}`);
  }
  return found;
}

const MH_ENTRIES = parseMhCatalogueEntries();
const SPEC_CACHE = new Map<string, string>();
function specText(file: string): string {
  let cached = SPEC_CACHE.get(file);
  if (cached === undefined) {
    cached = readSpec(file);
    SPEC_CACHE.set(file, cached);
  }
  return cached;
}

const TOKEN_CACHE = new Map<string, boolean>();
function hasNormativeToken(file: string, id: string): boolean {
  const key = `${file}\0${id}`;
  let hit = TOKEN_CACHE.get(key);
  if (hit === undefined) {
    const re = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(id)}(?![A-Za-z0-9_-])`);
    hit = re.test(specText(file));
    TOKEN_CACHE.set(key, hit);
  }
  return hit;
}

function failCheck(cond: boolean, msg: string): asserts cond {
  if (!cond) {
    throw new Error(msg);
  }
}

const NORMATIVE_ID_RE = /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/;

function assertSpecInvariants(optionId: OptionId, valDef: ValueDef): void {
  const { file, ids } = valDef.specRef;
  failCheck(file.endsWith('.md'), `${optionId}=${valDef.value} specRef.file must be markdown`);
  failCheck(ids.length > 0, `${optionId}=${valDef.value} specRef.ids must be non-empty`);
  failCheck(new Set(ids).size === ids.length, `${optionId}=${valDef.value} duplicate specRef.ids`);

  for (const id of ids) {
    failCheck(NORMATIVE_ID_RE.test(id), `${optionId}=${valDef.value} specRef id ${id} must match uppercase normative pattern`);
    failCheck(hasNormativeToken(file, id), `${optionId}=${valDef.value} token ${id} missing in ${file}`);
    if (id.startsWith('MH-')) {
      failCheck(file === 'metadata-hardening.md', `${optionId}=${valDef.value} ${id} must cite metadata-hardening.md`);
      failCheck(MH_ENTRIES.has(id), `${optionId}=${valDef.value} unknown MH id ${id}`);
    } else if (id.startsWith('NP-')) {
      failCheck(file === 'network-privacy.md', `${optionId}=${valDef.value} ${id} must cite network-privacy.md`);
    } else if (id.startsWith('BPJ-')) {
      failCheck(file === 'btc-payjoin.md', `${optionId}=${valDef.value} ${id} must cite btc-payjoin.md`);
    } else if (id.startsWith('HOP-')) {
      failCheck(file === 'hops.md', `${optionId}=${valDef.value} ${id} must cite hops.md`);
    } else if (id.startsWith('HY-')) {
      failCheck(file === 'hygiene.md', `${optionId}=${valDef.value} ${id} must cite hygiene.md`);
    } else if (id.startsWith('AB-')) {
      failCheck(file === 'amount-blurring.md', `${optionId}=${valDef.value} ${id} must cite amount-blurring.md`);
    } else if (id.startsWith('PH-')) {
      failCheck(file === 'payer-hiding.md', `${optionId}=${valDef.value} ${id} must cite payer-hiding.md`);
    } else if (id.startsWith('CT-')) {
      failCheck(file === 'confidential-tokens.md', `${optionId}=${valDef.value} ${id} must cite confidential-tokens.md`);
    } else if (id.startsWith('SP-')) {
      failCheck(file === 'shielded-pool.md', `${optionId}=${valDef.value} ${id} must cite shielded-pool.md`);
    } else if (id.startsWith('EP-')) {
      failCheck(file === 'external-pools.md', `${optionId}=${valDef.value} ${id} must cite external-pools.md`);
    }
  }

  // Domain isolation invariants to prevent cross-domain ID drift.
  if (optionId === 'net.rpcProfile' || optionId === 'net.relayerProfile' || optionId === 'ops.buildNetProfile') {
    for (const id of ids) {
      failCheck(!id.startsWith('NP-P-'), `${optionId}=${valDef.value} must not cite PIR id ${id}`);
      failCheck(!id.startsWith('NP-S-'), `${optionId}=${valDef.value} must not cite scan-source id ${id}`);
    }
  }
  if (optionId === 'sweep.exitGas') {
    failCheck(!ids.includes('SP-SDK-1'), `${optionId}=${valDef.value} must not cite note recovery SP-SDK-1`);
  }
}

describe('GP47 semantic regression & cross-catalogue specRef audit', () => {
  it('parses all 36 MH-* entries from @ghostpay/metadata-hardening', () => {
    expect(MH_ENTRIES.size).toBe(36);
    expect(MH_ENTRIES.get('MH-NET-1')?.title).toBe('Separate scan and query RPC endpoints');
    expect(MH_ENTRIES.get('MH-NET-2')?.title).toBe('Run your own node');
    expect(MH_ENTRIES.get('MH-NET-3')?.title).toBe('Light client (integrity only)');
    expect(MH_ENTRIES.get('MH-SCAN-1')?.title).toBe('Fetch full log ranges');
    expect(MH_ENTRIES.get('MH-SCAN-3')?.title).toBe('PIR scanning (research)');
    expect(MH_ENTRIES.get('MH-REL-2')?.title).toBe('Random release delay and order');
    expect(MH_ENTRIES.get('MH-REL-3')?.title).toBe('Pad request and response sizes');
    expect(MH_ENTRIES.get('MH-REL-5')?.title).toBe('Zero-log relayer mode');
  });

  it('GP47: net.rpcMode maps each value strictly to its normative spec ID and file', () => {
    const single = findValue('net.rpcMode', 'single');
    expect(single.specRef).toEqual({ file: 'security-specs/privacy-ops.md', ids: ['PO-RPC-1'] });
    expect(single.specRef.ids).not.toContain('NP-S-1');

    const quorum = findValue('net.rpcMode', 'quorum');
    expect(quorum.specRef.file).toBe('network-privacy.md');
    expect(quorum.specRef.ids).toEqual(['PO-RPC-5', 'NP-S-6']);
    expect(quorum.specRef.ids).not.toContain('MH-NET-2');
    expect(quorum.requires).toEqual(['multi-rpc']);

    const ownNode = findValue('net.rpcMode', 'own-node');
    expect(ownNode.specRef).toEqual({ file: 'metadata-hardening.md', ids: ['MH-NET-2'] });
    expect(MH_ENTRIES.get('MH-NET-2')?.title).toBe('Run your own node');
    expect(ownNode.requires).toEqual(['own-node']);

    const lightClient = findValue('net.rpcMode', 'light-client');
    expect(lightClient.specRef).toEqual({ file: 'metadata-hardening.md', ids: ['MH-NET-3'] });
    expect(MH_ENTRIES.get('MH-NET-3')?.title).toBe('Light client (integrity only)');
    expect(lightClient.strength).toBe('integrity-only');
    expect(lightClient.trust).toEqual(['light-client-checkpoint']);
    expect(lightClient.warnings).toContain('privacy.warn.lightClientIntegrityOnly');
  });

  it('net.scanMode maps range, indexer-tor, pir2, and light-client accurately', () => {
    const range = findValue('net.scanMode', 'range');
    expect(range.specRef).toEqual({ file: 'metadata-hardening.md', ids: ['MH-SCAN-1'] });
    expect(MH_ENTRIES.get('MH-SCAN-1')?.title).toBe('Fetch full log ranges');

    const indexer = findValue('net.scanMode', 'indexer-tor');
    expect(indexer.specRef.file).toBe('network-privacy.md');
    expect(indexer.specRef.ids).toEqual(['NP-S-7', 'NP-S-1', 'NP-S-2']);
    expect(indexer.specRef.ids).not.toContain('MH-SCAN-1');

    const pir2 = findValue('net.scanMode', 'pir2');
    expect(pir2.specRef).toEqual({ file: 'metadata-hardening.md', ids: ['MH-SCAN-3'] });

    const lightClient = findValue('net.scanMode', 'light-client');
    expect(lightClient.specRef).toEqual({ file: 'network-privacy.md', ids: ['NP-L-1'] });
  });

  it('net.rpcProfile and net.relayerProfile cite transport/browser/routing IDs, never PIR or ScanSource IDs', () => {
    const expectedIdsByProfile: Readonly<Record<(typeof NET_PROFILES)[number], readonly string[]>> = {
      direct: ['NP-T-2', 'NP-T-1'],
      'tor-browser': ['NP-B-4', 'NP-B-1', 'NP-T-1', 'NP-T-5'],
      'tor-socks': ['NP-T-3', 'NP-I-1', 'NP-T-5'],
      onion: ['NP-O-1', 'NP-T-7', 'NP-T-5'],
      'i2p-outproxy': ['NP-I2P-1', 'NP-T-1', 'NP-T-5'],
      'nym-mixfetch': ['NP-N-1', 'NP-N-2', 'NP-N-3', 'NP-T-5'],
      'nym-socks5': ['NP-N-1', 'NP-N-3', 'NP-T-3', 'NP-T-5'],
      ohttp: ['NP-H-1', 'NP-H-2', 'NP-H-3', 'NP-T-5'],
    };

    for (const optionId of ['net.rpcProfile', 'net.relayerProfile'] as const) {
      for (const profile of NET_PROFILES) {
        const def = findValue(optionId, profile);
        expect(def.specRef.file, `${optionId}=${profile}`).toBe('network-privacy.md');
        expect(def.specRef.ids, `${optionId}=${profile}`).toEqual(expectedIdsByProfile[profile]);
        for (const bad of ['NP-P-1', 'NP-P-2', 'NP-S-1', 'NP-S-2']) {
          expect(def.specRef.ids, `${optionId}=${profile} should not cite ${bad}`).not.toContain(bad);
        }
      }
    }
  });

  it('operator, sweep, and btc audit fixes match normative specifications', () => {
    const buildNet = findValue('ops.buildNetProfile', 'on');
    expect(buildNet.specRef).toEqual({ file: 'network-privacy.md', ids: ['NP-O-1', 'NP-N-2'] });
    expect(buildNet.specRef.ids).not.toContain('NP-P-1');

    expect(findValue('ops.relayerPolicy', 'on').specRef).toEqual({
      file: 'metadata-hardening.md',
      ids: ['MH-REL-2', 'MH-REL-5'],
    });
    expect(findValue('ops.relayerResponsePadding', 'on').specRef).toEqual({
      file: 'metadata-hardening.md',
      ids: ['MH-REL-3'],
    });
    expect(findValue('ops.relayerResponsePadding', 'on').specRef.ids).not.toContain('MH-REL-5');

    expect(findValue('sweep.exitGas', 'buffer').specRef).toEqual({
      file: 'shielded-pool.md',
      ids: ['SP-EXIT'],
    });
    expect(findValue('sweep.exitGas', 'permit-sponsored').specRef).toEqual({
      file: 'shielded-pool.md',
      ids: ['SP-CON-8'],
    });

    expect(findValue('sweep.hopRelayers', 'rotate').specRef.ids).toEqual(['HOP-REQ-11', 'HOP-RLY-1']);
    expect(findValue('sweep.hopRelayers', 'same').specRef.ids).toEqual(['HOP-REQ-11', 'HOP-RLY-1']);
    expect(findValue('sweep.hopRelayers', 'direct').specRef.ids).toEqual(['HOP-REQ-12']);

    expect(findValue('sweep.poolSubmit', 'relayer').specRef.ids).toEqual(['SP-REL']);
    expect(findValue('sweep.poolSubmit', 'self').specRef.ids).toEqual(['SP-REL', 'SP-UI-4']);

    expect(findValue('btc.mode', 'payjoin-v1').specRef.ids).toEqual(['BPJ-URI-4', 'BPJ-GEN-1']);
  });

  it('cross-checks every MH-* id usage against metadata-hardening catalogue ownership', () => {
    const expectedMhOwners: Readonly<Record<string, readonly `${OptionId}`[] | readonly `${OptionId}=${string}`[]>> = {
      'MH-FEE-1': ['pay.route'],
      'MH-FEE-2': ['ops.feeNotTracked'],
      'MH-ANN-1': ['announce.schemeId', 'ops.announceDefaults'],
      'MH-ANN-2': ['announce.schemeId=ghostpay'],
      'MH-ANN-3': ['announce.metadata'],
      'MH-TAG-1': ['announce.viewTag'],
      'MH-TAG-2': ['announce.viewTag=mask'],
      'MH-AMT-1': ['invoice.quoteRounding'],
      'MH-AMT-2': ['pay.amountNoise'],
      'MH-WAL-1': ['pay.gasNormalise'],
      'MH-WAL-2': ['ops.walletFunding'],
      'MH-REL-1': ['ops.privateSubmission'],
      'MH-REL-2': ['ops.relayerPolicy'],
      'MH-REL-3': ['relayer.padding', 'ops.relayerResponsePadding'],
      'MH-REL-4': ['relayer.multi'],
      'MH-REL-5': ['ops.relayerPolicy'],
      'MH-NET-1': ['net.endpointSeparation'],
      'MH-NET-2': ['net.rpcMode=own-node'],
      'MH-NET-3': ['net.rpcMode=light-client'],
      'MH-SCAN-1': ['net.scanMode=range'],
      'MH-SCAN-2': ['net.scanAlign'],
      'MH-SCAN-3': ['net.scanMode=pir2'],
      'MH-INV-1': ['invoice.padding'],
      'MH-INV-2': ['invoice.encrypt'],
      'MH-INV-3': ['invoice.coarseTime'],
      'MH-WEB-1': ['ops.webHardening'],
      'MH-WEB-2': ['ops.webHardening'],
      'MH-WEB-3': ['ops.webHardening'],
      'MH-ID-1': ['identity.perInvoiceMeta'],
      'MH-ID-2': ['identity.perChainKeys'],
      'MH-BTC-1': ['btc.change'],
      'MH-BTC-2': ['btc.feeRateNormalise'],
      'MH-BTC-3': ['btc.locktime'],
      'MH-BTC-4': ['btc.rbf'],
      'MH-BTC-5': ['btc.ordering'],
      'MH-BTC-6': ['btc.psbtStrip'],
    };

    const actualOccurrences = new Map<string, { option: OptionId; value: string }[]>();
    for (const mhId of MH_ENTRIES.keys()) {
      actualOccurrences.set(mhId, []);
    }

    for (const optId of OPTION_IDS) {
      for (const val of OPTION_CATALOGUE[optId].values) {
        assertSpecInvariants(optId, val);
        for (const id of val.specRef.ids) {
          if (id.startsWith('MH-')) {
            const list = actualOccurrences.get(id);
            expect(list, `Unknown MH id ${id} in ${optId}=${val.value}`).toBeDefined();
            list?.push({ option: optId, value: val.value });
          }
        }
      }
    }

    for (const [mhId, expectedList] of Object.entries(expectedMhOwners)) {
      const entry = MH_ENTRIES.get(mhId);
      expect(entry, `Missing ${mhId} in metadata-hardening catalogue`).toBeDefined();
      const occ = actualOccurrences.get(mhId) ?? [];
      expect(occ.length, `${mhId} (${entry?.title ?? ''}) must appear in OPTION_CATALOGUE`).toBeGreaterThan(0);

      for (const item of occ) {
        const matchesExact = (expectedList as readonly string[]).some((spec) =>
          spec.includes('=') ? spec === `${item.option}=${item.value}` : spec === item.option,
        );
        expect(
          matchesExact,
          `${mhId} ("${entry?.title ?? ''}") unexpectedly placed on ${item.option}=${item.value}`,
        ).toBe(true);
      }

      for (const expectedSpec of expectedList) {
        if (expectedSpec.includes('=')) {
          const matched = occ.some((item) => `${item.option}=${item.value}` === expectedSpec);
          expect(matched, `${mhId} ("${entry?.title ?? ''}") missing on ${expectedSpec}`).toBe(true);
        } else {
          const allVals = OPTION_CATALOGUE[expectedSpec as OptionId].values;
          for (const val of allVals) {
            expect(
              val.specRef.ids,
              `${mhId} ("${entry?.title ?? ''}") missing on ${expectedSpec}=${val.value}`,
            ).toContain(mhId);
          }
        }
      }
    }
  });
});

describe('deterministic seeded fuzzing over catalogue lookups, preset/option resolution & specRef invariants', () => {
  const optArb = fc.constantFrom<OptionId>(...(OPTION_IDS as unknown as [OptionId, ...OptionId[]]));
  const presetArb = fc.constantFrom<PresetId>(...(PRESET_IDS as unknown as [PresetId, ...PresetId[]]));
  const envArb = fc.constantFrom<Env>(...(ENVS as unknown as [Env, ...Env[]]));
  const actionArb = fc.constantFrom<Action>(...(ACTIONS as unknown as [Action, ...Action[]]));
  const assetArb = fc.constantFrom<AssetKind>(...(ASSET_KINDS as unknown as [AssetKind, ...AssetKind[]]));
  const chainArb = fc.constantFrom<number | null>(...TESTNET_CHAIN_IDS, 1, 137, 8453, null);
  const btcNetArb = fc.constantFrom<string | null>(...TESTNET_BTC_NETWORKS, 'mainnet', null);
  const capsArb = fc.subarray<Capability>([...ALL_CAPABILITIES]).map((xs) => new Set<Capability>(xs));
  const acksArb = fc.subarray([...ACK_KEYS], { maxLength: 3 });

  const ctxArb: fc.Arbitrary<Context> = fc.record({
    action: actionArb,
    chainId: chainArb,
    btcNetwork: btcNetArb,
    env: envArb,
    asset: assetArb,
    capabilities: capsArb,
  });

  const overrideArb = fc.array(fc.tuple(optArb, fc.nat(20)), { maxLength: 3 });

  it(`fuzzes catalogue lookups, option resolution, preset definitions & specRef invariants (${FUZZ_RUNS} runs, seed ${FUZZ_SEED})`, () => {
    fc.assert(
      fc.property(optArb, fc.nat(50), presetArb, overrideArb, acksArb, ctxArb, (optId, valPick, presetId, extras, acks, c) => {
        const def = OPTION_CATALOGUE[optId];
        failCheck(def.id === optId, `catalogue id mismatch: ${def.id} vs ${optId}`);
        failCheck(def.values.length > 0, `${optId} has empty values`);

        const picked = def.values[valPick % def.values.length]!;
        const resolvedDef = valueDef(optId, picked.value);
        failCheck(resolvedDef === picked, `valueDef mismatch for ${optId}=${picked.value}`);
        assertSpecInvariants(optId, resolvedDef);

        // Build arbitrary selection with a few extra overrides, then resolve optId via setOption.
        const values: Partial<Record<OptionId, string>> = {};
        for (const [k, idx] of extras) {
          const optVals = OPTION_CATALOGUE[k].values;
          values[k] = optVals[idx % optVals.length]!.value;
        }
        const base: Selection = { preset: 'custom', values, acks };
        const { selection, evaluation } = setOption(base, optId, picked.value, c);

        if (!def.userSelectable) {
          failCheck(selection.values[optId] === base.values[optId], `${optId} non-selectable mutated selection`);
          failCheck(
            evaluation.blocking.some((b) => b.code === 'E_NOT_SELECTABLE'),
            `${optId} missing E_NOT_SELECTABLE`,
          );
        } else {
          failCheck(selection.preset === 'custom', 'setOption must set preset=custom');
          if (picked.value === def.defaultValue) {
            failCheck(selection.values[optId] === undefined, `${optId} default must clear override`);
          } else {
            failCheck(selection.values[optId] === picked.value, `${optId} override mismatch`);
          }
          failCheck(evaluation.effective[optId] === picked.value, `${optId} effective mismatch`);
        }

        // Effective value for optId must always resolve in OPTION_CATALOGUE with valid specRef invariants.
        const effVal = evaluation.effective[optId];
        const effDef = valueDef(optId, effVal);
        failCheck(effDef !== undefined, `missing effective valueDef ${optId}=${effVal}`);
        assertSpecInvariants(optId, effDef);

        // Cross-check explain() rows match effective values and never expose prose/banned claims.
        const rows = explain(selection, c);
        for (const row of rows) {
          failCheck(
            row.def === valueDef(row.option, evaluation.effective[row.option]),
            `explain def mismatch for ${row.option}`,
          );
          failCheck(row.def.specRef.ids.length > 0, `empty specRef for ${row.option}`);
        }
        const label = honestLabel(evaluation);
        failCheck(label.headline === 'privacy.warn.noAnonymity', `unexpected headline ${label.headline}`);
        failCheck(
          label.trusts.length === evaluation.trust.length && label.trusts.every((x, i) => x === evaluation.trust[i]),
          'honestLabel trusts mismatch',
        );
        failCheck(
          label.stillVisible.length === evaluation.doesNotHide.length &&
            label.stillVisible.every((x, i) => x === evaluation.doesNotHide[i]),
          'honestLabel doesNotHide mismatch',
        );

        // Verify preset definition integrity for every presetId sampled.
        const presetDef = PRESETS[presetId];
        failCheck(presetDef.id === presetId, `preset id mismatch ${presetId}`);
        const orderIndex = valPick % presetDef.order.length;
        const pOpt = presetDef.order[orderIndex]!;
        const pDef = OPTION_CATALOGUE[pOpt];
        failCheck(pDef.id === pOpt, `preset option id mismatch ${pOpt}`);
        const prefs = presetDef.prefer[pOpt] ?? [];
        if (prefs.length > 0) {
          failCheck(pDef.userSelectable, `non-selectable preset target ${pOpt}`);
        }
        for (const candidate of prefs) {
          const candDef = valueDef(pOpt, candidate);
          failCheck(candDef !== undefined, `unknown preset candidate ${pOpt}=${candidate}`);
          assertSpecInvariants(pOpt, candDef);
        }
      }),
      { seed: FUZZ_SEED, numRuns: FUZZ_RUNS },
    );
  });

  it(`fuzzes end-to-end applyPreset resolution across arbitrary contexts (${PRESET_APPLY_RUNS} runs, seed ${FUZZ_SEED})`, () => {
    expect(Object.keys(PRESETS).sort()).toEqual([...PRESET_IDS].sort());

    fc.assert(
      fc.property(presetArb, ctxArb, (presetId, c) => {
        const res = applyPreset(presetId, c);
        const presetDef = PRESETS[presetId];
        expect(res.selection.preset).toBe(presetId);

        for (const optId of OPTION_IDS) {
          const chosen = res.selection.values[optId];
          if (chosen !== undefined) {
            expect(OPTION_CATALOGUE[optId].userSelectable).toBe(true);
            const preferred = presetDef.prefer[optId] ?? [];
            expect(preferred).toContain(chosen);
            const chosenDef = valueDef(optId, chosen);
            expect(chosenDef).toBeDefined();
            if (chosenDef !== undefined) {
              assertSpecInvariants(optId, chosenDef);
            }
          }
          const eff = res.evaluation.effective[optId];
          const effDef = valueDef(optId, eff);
          expect(effDef).toBeDefined();
        }

        const downgradeByOpt = new Map(res.downgrades.map((d) => [d.option, d]));
        for (const optId of presetDef.order) {
          const preferred = presetDef.prefer[optId];
          const topChoice = preferred?.[0];
          if (topChoice !== undefined && res.evaluation.effective[optId] !== topChoice) {
            const dg = downgradeByOpt.get(optId);
            expect(dg, `${presetId} should record downgrade for ${optId}`).toBeDefined();
            expect(dg?.wanted).toBe(topChoice);
            expect(dg?.got).toBe(res.evaluation.effective[optId]);
          }
        }

        for (const dg of res.downgrades) {
          expect(dg.wanted).not.toBe(dg.got);
          expect(valueDef(dg.option, dg.wanted)).toBeDefined();
          expect(valueDef(dg.option, dg.got)).toBeDefined();
        }

        const reEvaluated = evaluate(res.selection, c);
        expect(reEvaluated.effective).toEqual(res.evaluation.effective);
        expect(reEvaluated.blocking.map((b) => `${b.code}:${b.key}`)).toEqual(
          res.evaluation.blocking.map((b) => `${b.code}:${b.key}`),
        );
      }),
      { seed: FUZZ_SEED, numRuns: PRESET_APPLY_RUNS },
    );
  });
});
