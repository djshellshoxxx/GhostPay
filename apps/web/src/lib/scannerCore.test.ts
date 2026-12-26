import { buildErc20Metadata, deriveStealthPayment, encodeMetaAddress, generateKeySet, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkAnnouncement } from '@ghostpay/core-crypto';
import { describe, expect, it, vi } from 'vitest';
import { ScanProtocol, ScanSession, type FromWorker, type ToWorker, type WireLog } from './scannerCore';

// Pass-through spy: counts the curve work (ECDH per call) without changing what core-crypto answers.
vi.mock('@ghostpay/core-crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('@ghostpay/core-crypto')>();
  return { ...real, checkAnnouncement: vi.fn(real.checkAnnouncement) };
});

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function fixture(): { keys: ReturnType<typeof generateKeySet>; mine: WireLog; other: WireLog; spendHex: string } {
  const keys = generateKeySet();
  const stranger = generateKeySet();
  const token = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
  const mk = (meta: string, id: string): WireLog => {
    const p = deriveStealthPayment(meta);
    return { id, schemeId: 1n, stealthAddress: p.stealthAddress, ephemeralPublicKey: `0x${hex(p.ephemeralPublicKey)}`, metadata: `0x${hex(buildErc20Metadata(p.viewTag, token, 1000n))}` };
  };
  return { keys, mine: mk(encodeMetaAddress(keys), 'mine'), other: mk(encodeMetaAddress(stranger), 'other'), spendHex: hex(keys.spendingPublicKey) };
}

describe('ScanSession', () => {
  it('finds only payments to the viewing key and ignores malformed logs without throwing', () => {
    const f = fixture();
    const s = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
    const junk: WireLog = { id: 'junk', schemeId: 1n, stealthAddress: 'nope', ephemeralPublicKey: '0x00', metadata: '0x' };
    const wrongScheme: WireLog = { ...f.mine, id: 'ws', schemeId: 2n };
    const seen: number[] = [];
    const logs = [f.other, f.mine, junk, wrongScheme, ...Array.from({ length: 130 }, (_, i) => ({ ...f.other, id: `x${String(i)}` }))];
    const matches = s.processBatch(logs, (n) => seen.push(n));
    expect(matches).toEqual([{ id: 'mine', stealthAddress: f.mine.stealthAddress, tagMatches: true }]);
    expect(s.scanned).toBe(logs.length);
    expect(seen).toEqual([128]);
  }, 15_000);
  it('short-circuits non-scheme-1 announcements without calling checkAnnouncement', () => {
    const f = fixture();
    const s = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
    vi.mocked(checkAnnouncement).mockClear();
    const badSchemes: WireLog[] = [
      { ...f.mine, id: 's0', schemeId: 0n },
      { ...f.mine, id: 's2', schemeId: 2n },
      { ...f.mine, id: 's2-deep', schemeId: 2n, skipTag: true },
    ];
    expect(s.processBatch(badSchemes)).toEqual([]);
    expect(s.scanned).toBe(3);
    expect(vi.mocked(checkAnnouncement)).not.toHaveBeenCalled();
    s.dispose();
  });
  it('rejects unsupported schemes without curve work while preserving progress, matches and replay state', () => {
    const f = fixture();
    const s = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
    const rejected: WireLog[] = Array.from({ length: 257 }, (_, index) => ({
      ...f.mine,
      id: `unsupported-${String(index)}`,
      schemeId: index % 3 === 0 ? 0n : BigInt((index % 3) + 1),
    }));
    const seen: number[] = [];
    vi.mocked(checkAnnouncement).mockClear();
    try {
      const logs = [...rejected.slice(0, 128), f.mine, ...rejected.slice(128)];
      expect(s.processBatch(logs, (count) => seen.push(count))).toEqual([
        { id: 'mine', stealthAddress: f.mine.stealthAddress, tagMatches: true },
      ]);
      expect(s.scanned).toBe(258);
      expect(seen).toEqual([128, 256]);
      expect(vi.mocked(checkAnnouncement)).toHaveBeenCalledTimes(1);
      expect(s.processBatch([{ ...f.mine, id: 'replay' }])).toEqual([
        { id: 'replay', stealthAddress: f.mine.stealthAddress, tagMatches: true },
      ]);
      expect(s.scanned).toBe(259);
      expect(vi.mocked(checkAnnouncement)).toHaveBeenCalledTimes(1);
    } finally {
      s.dispose();
    }
  });
  it('honors cancellation from a progress callback after unsupported schemes', () => {
    const f = fixture();
    const s = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
    const rejected: WireLog[] = Array.from({ length: 128 }, (_, index) => ({
      ...f.mine, id: `unsupported-${String(index)}`, schemeId: 2n,
    }));
    vi.mocked(checkAnnouncement).mockClear();
    try {
      expect(s.processBatch([...rejected, f.mine], () => s.cancel())).toEqual([]);
      expect(s.scanned).toBe(128);
      expect(vi.mocked(checkAnnouncement)).not.toHaveBeenCalled();
    } finally {
      s.dispose();
    }
  });
  it('deep-scan bypasses only the view tag and reports that diagnostic', () => {
    const f = fixture();
    const bytes = Uint8Array.from(f.mine.metadata.slice(2).match(/../g) ?? [], (h) => parseInt(h, 16));
    bytes[0] = bytes[0]! ^ 0x5a;
    const wrongTag = { ...f.mine, metadata: `0x${hex(bytes)}` };
    const ordinary = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
    expect(ordinary.processBatch([{ ...wrongTag, skipTag: false }])).toEqual([]);
    ordinary.dispose();
    const deep = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
    expect(deep.processBatch([{ ...wrongTag, skipTag: true }])).toEqual([{ id: 'mine', stealthAddress: f.mine.stealthAddress, tagMatches: false }]);
    deep.dispose();
  });
  it('stops early when cancelled and refuses use after dispose', () => {
    const f = fixture();
    const s = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
    s.cancel();
    expect(s.processBatch([f.mine])).toEqual([]);
    s.dispose();
    expect(() => s.processBatch([f.mine])).toThrow(/DISPOSED/);
    s.dispose();
  });
  it('zeroizes the key bytes it was given and wipes the scalar on dispose', () => {
    const f = fixture();
    const raw = unsafeRevealSecret(f.keys.viewingSecret);
    const s = new ScanSession(raw, f.spendHex);
    expect(raw.every((b) => b === 0)).toBe(true);
    s.dispose();
  });
  it('wipes supplied viewing bytes even when the spending point is rejected first', () => {
    const f = fixture();
    const raw = unsafeRevealSecret(f.keys.viewingSecret);
    expect(() => new ScanSession(raw, 'zz')).toThrow(/INVALID_POINT/);
    expect(raw.every((byte) => byte === 0)).toBe(true);
  });
  it('wipes the retained viewing scalar immediately on cancellation', () => {
    const f = fixture();
    const session = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
    // Retain the exact scalar buffer to verify destruction, rather than a copied reveal value.
    const scalar = (session as unknown as { readonly secret: Uint8Array }).secret;
    expect(scalar.some((byte) => byte !== 0)).toBe(true);
    session.cancel();
    expect(scalar.every((byte) => byte === 0)).toBe(true);
    expect(session.processBatch([f.mine])).toEqual([]);
  });
  it('rejects bad keys', () => {
    const f = fixture();
    expect(() => new ScanSession(new Uint8Array(32), f.spendHex)).toThrow();
    expect(() => new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), 'zz')).toThrow(/INVALID_POINT/);
  });

  // Spec 05: a replayed announcement (same content, another position) is the cheapest spam; it costs one lookup, not an ECDH.
  describe('replay memo (spec 05)', () => {
    const copies = (log: WireLog, n: number, prefix: string): WireLog[] => Array.from({ length: n }, (_, i) => ({ ...log, id: `${prefix}${String(i)}` }));
    it('checks each distinct announcement once per session, across batches, and still finds the real payment', () => {
      const f = fixture();
      const s = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
      vi.mocked(checkAnnouncement).mockClear();
      const first = s.processBatch([...copies(f.other, 500, 'a'), ...copies(f.mine, 500, 'b')]);
      const second = s.processBatch([...copies(f.other, 500, 'c'), ...copies(f.mine, 500, 'd')]);
      expect(first.map((m) => m.id)).toEqual(copies(f.mine, 500, 'b').map((m) => m.id));
      expect(second.map((m) => m.id)).toEqual(copies(f.mine, 500, 'd').map((m) => m.id));
      expect(s.scanned).toBe(2000);
      expect(vi.mocked(checkAnnouncement)).toHaveBeenCalledTimes(2);
      s.dispose();
    });
    it('does not let a memoised rejection hide a later announcement that reuses the key with my address, and keys the memo on the tag and deep-scan flag', () => {
      const f = fixture();
      const bytes = Uint8Array.from(f.mine.metadata.slice(2).match(/../g) ?? [], (h) => parseInt(h, 16));
      bytes[0] = bytes[0]! ^ 0x5a;
      const wrongTag: WireLog = { ...f.mine, id: 'wt', metadata: `0x${hex(bytes)}` };
      const wrongAddress: WireLog = { ...f.mine, id: 'wa', stealthAddress: f.other.stealthAddress };
      const s = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
      expect(s.processBatch([wrongAddress, wrongTag])).toEqual([]);
      // Same ephemeral key as the two rejections above, now with the right address and tag: found.
      expect(s.processBatch([{ ...f.mine, id: 'real' }])).toEqual([{ id: 'real', stealthAddress: f.mine.stealthAddress, tagMatches: true }]);
      expect(s.processBatch([{ ...wrongTag, id: 'deep', skipTag: true }])).toEqual([{ id: 'deep', stealthAddress: f.mine.stealthAddress, tagMatches: false }]);
      expect(s.processBatch([{ ...wrongTag, id: 'shallow' }])).toEqual([]);
      s.dispose();
    });
    it('never memoises a malformed announcement, so a later well-formed one with the same key is checked', () => {
      const f = fixture();
      const s = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
      vi.mocked(checkAnnouncement).mockClear();
      expect(s.processBatch([{ ...f.mine, id: 'bad', metadata: '0xzz' }, { ...f.mine, id: 'bad2', metadata: '0xzz' }])).toEqual([]);
      expect(s.processBatch([{ ...f.mine, id: 'ok' }])).toHaveLength(1);
      expect(vi.mocked(checkAnnouncement)).toHaveBeenCalledTimes(3);
      s.dispose();
    });
    it('forgets everything on dispose and cancel', () => {
      const f = fixture();
      const s = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
      s.processBatch([f.mine, f.other]);
      const memo = (s as unknown as { readonly memo: Map<string, unknown> }).memo;
      expect(memo.size).toBe(2);
      s.cancel();
      expect(memo.size).toBe(0);
      s.dispose();
      expect(memo.size).toBe(0);
    });
    it('deduplicates ephemeralPublicKey hex-case variants and ignores null/non-object entries without throwing', () => {
      const f = fixture();
      const s = new ScanSession(unsafeRevealSecret(f.keys.viewingSecret), f.spendHex);
      vi.mocked(checkAnnouncement).mockClear();
      const lower: WireLog = { ...f.other, id: 'l', ephemeralPublicKey: `0x${f.other.ephemeralPublicKey.slice(2).toLowerCase()}` };
      const upper: WireLog = { ...f.other, id: 'u', ephemeralPublicKey: `0x${f.other.ephemeralPublicKey.slice(2).toUpperCase()}` };
      expect(s.processBatch([lower, upper, null as unknown as WireLog, undefined as unknown as WireLog, 42 as unknown as WireLog])).toEqual([]);
      expect(vi.mocked(checkAnnouncement)).toHaveBeenCalledTimes(1);
      const memo = (s as unknown as { readonly memo: Map<string, unknown> }).memo;
      expect(memo.size).toBe(1);
      expect(s.scanned).toBe(5);
      expect(s.processBatch(null as unknown as readonly WireLog[])).toEqual([]);
      s.dispose();
    });
  });
});

describe('ScanProtocol (what the worker runs)', () => {
  function run(): { send: (m: ToWorker) => void; out: FromWorker[] } {
    const p = new ScanProtocol();
    const out: FromWorker[] = [];
    return { send: (m) => p.handle(m, (r) => out.push(r)), out };
  }
  it('start, batch, end', () => {
    const f = fixture();
    const { send, out } = run();
    send({ type: 'start', viewingKey: unsafeRevealSecret(f.keys.viewingSecret), spendingPublicKey: f.spendHex });
    send({ type: 'batch', batchId: 1, logs: [f.mine, f.other] });
    send({ type: 'end' });
    expect(out).toEqual([{ type: 'ready' }, { type: 'matches', batchId: 1, matches: [{ id: 'mine', stealthAddress: f.mine.stealthAddress, tagMatches: true }], scanned: 2 }, { type: 'ended' }]);
  });
  it('reports bad keys and batches before start', () => {
    const { send, out } = run();
    send({ type: 'batch', batchId: 1, logs: [] });
    send({ type: 'start', viewingKey: new Uint8Array(32), spendingPublicKey: 'zz' });
    expect(out).toEqual([{ type: 'error', code: 'NOT_STARTED' }, { type: 'error', code: 'BAD_KEYS' }]);
  });
  it('cancel makes later batches return nothing; restart replaces the session', () => {
    const f = fixture();
    const { send, out } = run();
    send({ type: 'start', viewingKey: unsafeRevealSecret(f.keys.viewingSecret), spendingPublicKey: f.spendHex });
    send({ type: 'cancel' });
    send({ type: 'batch', batchId: 2, logs: [f.mine] });
    send({ type: 'start', viewingKey: unsafeRevealSecret(f.keys.viewingSecret), spendingPublicKey: f.spendHex });
    send({ type: 'batch', batchId: 3, logs: [f.mine] });
    const matches = out.filter((m) => m.type === 'matches');
    expect(matches[0]).toMatchObject({ batchId: 2, matches: [] });
    expect(matches[1]).toMatchObject({ batchId: 3, matches: [{ id: 'mine' }] });
  });
  it('cancel/end with no session are no-ops', () => {
    const { send, out } = run();
    send({ type: 'cancel' });
    send({ type: 'end' });
    expect(out).toEqual([{ type: 'ended' }]);
  });
});

describe('worker isolation (APP_AND_RELAYER_SPEC: no network APIs in scanning code)', () => {
  const files = ['scannerCore.ts', 'scanner.worker.ts'];
  const FORBIDDEN = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|importScripts|sendBeacon|navigator|indexedDB|localStorage|sessionStorage)\b/;
  it.each(files)('%s uses no network or storage API', (name) => {
    const text = readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    expect(text).not.toMatch(FORBIDDEN);
  });
  it('imports nothing but core-crypto and its own protocol module', () => {
    for (const name of files) {
      const text = readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8');
      const imports = [...text.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
      for (const i of imports) expect(['@ghostpay/core-crypto', './scannerCore']).toContain(i);
    }
  });
});
