import { CHAINS } from '@ghostpay/chain-adapters';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { checkAsync, expectDetected } from '../test/torqaKit';
import { DEFAULT_SCAN_PRIVACY, SCAN_PRIVACY_KEY, loadScanPrivacy, planScan, privatePathForbidsDirect, sanitizeScanPrivacy, saveScanPrivacy, type ScanPrivacySettings } from './scanPrivacy';

// Milestone G (fuzz) storage campaign: two simulated tabs share one storage; every storage fault must fail closed.
const AREA = 'scanPrivacy.storage';
const chain = CHAINS.find((c) => c.chainId === 84532)!;

const settingsArb: fc.Arbitrary<ScanPrivacySettings> = fc.record({
  transport: fc.constantFrom('direct' as const, 'tor-browser' as const, 'local-proxy' as const),
  requireProxy: fc.boolean(),
  windowBlocks: fc.integer({ min: 0, max: 5000 }),
  source: fc.constantFrom('rpc' as const, 'indexer' as const),
  endpoint: fc.constantFrom('', 'https://scan.example.org', 'http://127.0.0.1:8545', 'http://evil.example', 'https://u:p@scan.example.org'),
  indexer: fc.constantFrom('', 'https://idx.example.org', 'http://localhost:9000', 'http://idx.example.org'),
}).map((r) => sanitizeScanPrivacy({ transport: r.transport, requireProxy: r.requireProxy, windowBlocks: r.windowBlocks, source: r.source, endpoints: r.endpoint === '' ? {} : { 84532: r.endpoint }, indexerUrls: r.indexer === '' ? {} : { 84532: r.indexer } }));

type Op =
  | { readonly t: 'save'; readonly tab: 0 | 1; readonly s: ScanPrivacySettings; readonly quota: boolean }
  | { readonly t: 'corrupt'; readonly text: string }
  | { readonly t: 'remove' }
  | { readonly t: 'deny'; readonly tab: 0 | 1 }
  | { readonly t: 'flood'; readonly tab: 0 | 1; readonly n: number };
const CORRUPT = ['{', 'null', '[]', '"x"', '{"transport":"banana"}', '{"requireProxy":"yes"}', '{"windowBlocks":-1}', '{"endpoints":{"84532":"http://evil.example"}}', '\u0000', ''];
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ t: fc.constant('save' as const), tab: fc.constantFrom<0 | 1>(0, 1), s: settingsArb, quota: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('corrupt' as const), text: fc.constantFrom(...CORRUPT) }) },
  { weight: 1, arbitrary: fc.constant({ t: 'remove' as const }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('deny' as const), tab: fc.constantFrom<0 | 1>(0, 1) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('flood' as const), tab: fc.constantFrom<0 | 1>(0, 1), n: fc.integer({ min: 1, max: 100 }) }) },
);

type Loader = (storage: { getItem(k: string): string | null; setItem(k: string, v: string): void } | undefined) => ScanPrivacySettings;
/** Runs one two-tab sequence; returns violations. `load` is injectable so a fail-open reader can be shown to be caught. */
function runTabs(ops: readonly Op[], load: Loader = loadScanPrivacy): { violations: string[]; reads: number } {
  const map = new Map<string, string>();
  let model: { kind: 'none' } | { kind: 'valid'; s: ScanPrivacySettings } | { kind: 'corrupt' } = { kind: 'none' };
  const denied = [false, false];
  let reads = 0;
  const storageOf = (tab: 0 | 1, quota = false) => ({
    getItem: (k: string): string | null => { reads++; if (denied[tab]) throw new DOMException('denied', 'SecurityError'); return map.get(k) ?? null; },
    setItem: (k: string, v: string): void => { if (quota) throw new DOMException('full', 'QuotaExceededError'); map.set(k, v); },
  });
  const violations: string[] = [];
  const verify = (tab: 0 | 1, where: string): void => {
    const got = load(storageOf(tab));
    const plan = planScan(got, chain);
    if (denied[tab] || model.kind === 'corrupt') {
      if (got.unreadable !== true || plan.kind !== 'blocked' || !privatePathForbidsDirect(got)) violations.push(`${where}: unreadable storage did not fail closed`);
      return;
    }
    if (model.kind === 'none') { if (got.unreadable === true || got.transport !== 'direct' || got.requireProxy) violations.push(`${where}: empty storage not defaults`); return; }
    if (JSON.stringify(got) !== JSON.stringify(model.s)) violations.push(`${where}: tab ${tab} sees ${JSON.stringify(got)} instead of the last saved ${JSON.stringify(model.s)}`);
    if (model.s.requireProxy && !got.requireProxy) violations.push(`${where}: saved requirement lost`);
    if (plan.kind === 'ready' && privatePathForbidsDirect(got) && plan.useSecondary) violations.push(`${where}: direct second RPC under required proxy`);
  };
  for (const op of ops) {
    if (op.t === 'save') {
      const ok = saveScanPrivacy(storageOf(op.tab, op.quota), op.s);
      // A successful write is visible to the other tab even when the writer cannot verify it.
      if (ok !== (!op.quota && !denied[op.tab])) violations.push('save result does not match write and readback access');
      if (!op.quota) model = { kind: 'valid', s: sanitizeScanPrivacy(op.s) };
    } else if (op.t === 'corrupt') { map.set(SCAN_PRIVACY_KEY, op.text); model = { kind: 'corrupt' }; }
    else if (op.t === 'remove') { map.delete(SCAN_PRIVACY_KEY); model = { kind: 'none' }; }
    else if (op.t === 'deny') denied[op.tab] = !denied[op.tab];
    else { for (let i = 0; i < op.n; i++) verify(op.tab, 'storage-event flood'); }
    verify(0, op.t); verify(1, op.t);
  }
  return { violations, reads };
}

describe('two tabs sharing scan-privacy storage with quota failures, corruption, denial and event floods', () => {
  it('does not claim success when the writing tab cannot verify a stored preference', () => {
    expect(runTabs([
      { t: 'deny', tab: 0 },
      { t: 'save', tab: 0, s: { ...DEFAULT_SCAN_PRIVACY, requireProxy: true }, quota: false },
      { t: 'deny', tab: 0 },
    ]).violations).toEqual([]);
  });

  it('every read matches the last stored value or fails closed; a refused save changes nothing; no fallback to direct', async () => {
    let reads = 0;
    await checkAsync({ area: AREA, property: 'two-tab-storage', campaign: 'storage-session', baseRuns: 200, seedOffset: 90 }, fc.array(opArb, { minLength: 1, maxLength: 20 }), (ops) => {
      const r = runTabs(ops);
      reads += r.reads;
      expect(r.violations).toEqual([]);
      return Promise.resolve();
    }, () => ({ storageReads: reads }));
  });

  it('control: a reader that falls back to the defaults on a read error or corruption is caught', async () => {
    const failOpen: Loader = (storage) => { try { const t = storage?.getItem(SCAN_PRIVACY_KEY); return t === null || t === undefined ? DEFAULT_SCAN_PRIVACY : sanitizeScanPrivacy(JSON.parse(t)); } catch { return DEFAULT_SCAN_PRIVACY; } };
    await expectDetected(fc.array(opArb, { minLength: 1, maxLength: 20 }), (ops) => { const r = runTabs(ops, failOpen); if (r.violations.length > 0) throw new Error(r.violations[0]); });
    const staleCache: Loader = (() => { let cached: ScanPrivacySettings | undefined; return (storage) => { cached ??= loadScanPrivacy(storage); return cached; }; })();
    await expectDetected(fc.array(opArb, { minLength: 2, maxLength: 20 }), (ops) => { const r = runTabs(ops, staleCache); if (r.violations.length > 0) throw new Error(r.violations[0]); });
    expect(runTabs([{ t: 'save', tab: 0, s: sanitizeScanPrivacy({ transport: 'local-proxy', requireProxy: true, endpoints: { 84532: 'http://127.0.0.1:8545' } }), quota: false }, { t: 'save', tab: 1, s: DEFAULT_SCAN_PRIVACY, quota: true }]).violations).toEqual([]);
  });
});
