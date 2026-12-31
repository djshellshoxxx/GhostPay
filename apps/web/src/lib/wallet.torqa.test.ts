import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkAsync, expectDetected } from '../test/torqaKit';
import { discoverWallets, type WalletInfo, type WindowLike } from './wallet';

// Milestone G (fuzz): wallet discovery under repeated, duplicate and hostile EIP-6963 announcements.
const AREA = 'wallet.discoverWallets';
const ANNOUNCE = 'eip6963:announceProvider';
const REQUEST = 'eip6963:requestProvider';
afterEach(() => { vi.useRealTimers(); });

class SynthWindow implements WindowLike {
  public ethereum?: unknown;
  public readonly target = new EventTarget();
  public listeners = 0;
  public onRequest: () => void = () => undefined;
  private readonly wrapped = new Map<(e: Event) => void, (e: Event) => void>();
  public constructor() { this.target.addEventListener(REQUEST, () => { this.onRequest(); }); }
  public addEventListener(type: string, listener: (e: Event) => void): void { if (type === ANNOUNCE) this.listeners++; this.target.addEventListener(type, listener); }
  public removeEventListener(type: string, listener: (e: Event) => void): void { if (type === ANNOUNCE) this.listeners--; this.target.removeEventListener(type, listener); }
  public dispatchEvent(e: Event): boolean { return this.target.dispatchEvent(e); }
  public announce(detail: unknown): void { this.target.dispatchEvent(new CustomEvent(ANNOUNCE, { detail })); }
}

// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u2800]|\p{Default_Ignorable_Code_Point}|\p{Cf}|\p{Co}|\p{Cs}|\p{Noncharacter_Code_Point}|[\u{E0000}-\u{E007F}]/u;
const ICON = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

/** The documented discovery bounds: <= 32 wallets, unique ids, clean text, strict icons, sourced from the first 256 announcements. */
function walletViolations(list: readonly WalletInfo[], providerCalls: number, allowedUuids: ReadonlySet<string>): string[] {
  const v: string[] = [];
  if (list.length > 32) v.push(`${list.length} wallets retained`);
  if (new Set(list.map((w) => w.id)).size !== list.length) v.push('duplicate ids');
  if (providerCalls !== 0) v.push(`provider.request called ${providerCalls}x during discovery`);
  for (const w of list) {
    if (w.name.length === 0 || w.name.length > 40 || BAD_CHARS.test(w.name) || w.name !== w.name.trim()) v.push(`unclean name ${JSON.stringify(w.name)}`);
    if (w.rdns !== undefined && (w.rdns.length > 80 || BAD_CHARS.test(w.rdns))) v.push('unclean rdns');
    if (w.icon !== undefined && (!ICON.test(w.icon) || w.icon.length > 64 * 1024)) v.push('bad icon accepted');
    if (w.kind === 'eip6963' && !allowedUuids.has(w.id.slice(5))) v.push(`wallet ${w.id} not from the first 256 announcements`);
  }
  return v;
}

type Ann =
  | { readonly k: 'valid'; readonly uuid: string; readonly name: string; readonly rdns?: string; readonly icon?: string }
  | { readonly k: 'dup'; readonly pick: number; readonly name: string }
  | { readonly k: 'garbage'; readonly payload: unknown }
  | { readonly k: 'no-provider'; readonly name: string }
  | { readonly k: 'huge'; readonly field: 'uuid' | 'name' | 'rdns' | 'icon' };
const noisy = fc.oneof(fc.string({ unit: 'binary', maxLength: 30 }), fc.constantFrom('A\u0000B', 'x‮y', 'zero​width', 'tag\u{E0041}', '\u0007bell', '  padded  ', 'ａｂｃ', '\uD800lone', 'Metamask'));
const annArb: fc.Arbitrary<Ann> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ k: fc.constant('valid' as const), uuid: fc.oneof(fc.uuid(), fc.constantFrom('a', 'b', 'c')), name: noisy, rdns: noisy, icon: fc.constantFrom('data:image/png;base64,AAAA', 'data:image/svg+xml;base64,PHN2Zz4=', 'javascript:alert(1)', 'https://x/i.png', 'data:text/html;base64,AAAA', '') }, { requiredKeys: ['k', 'uuid', 'name'] }) },
  { weight: 4, arbitrary: fc.record({ k: fc.constant('dup' as const), pick: fc.nat(), name: noisy }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('garbage' as const), payload: fc.anything() }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('no-provider' as const), name: noisy }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('huge' as const), field: fc.constantFrom('uuid', 'name', 'rdns', 'icon') }) },
);

describe('discoverWallets under hostile announcement streams', () => {
  it('stays bounded, cleans metadata, and never calls provider methods; listeners are always removed', async () => {
    vi.useFakeTimers();
    let providerCalls = 0;
    let announcementsDelivered = 0;
    let maxRetained = 0;
    await checkAsync({ area: AREA, property: 'discover-hostile', campaign: 'config', baseRuns: 40, seedOffset: 50 }, fc.tuple(
      fc.array(annArb, { maxLength: 40 }), fc.integer({ min: 0, max: 600 }), fc.constantFrom<number>(0, -5, Number.NaN, Number.POSITIVE_INFINITY, 150, 1000, 10 ** 9), fc.boolean(),
    ), async ([anns, flood, waitMs, withInjected]) => {
      const win = new SynthWindow();
      let calls = 0;
      const provider = { request: (): Promise<unknown> => { calls++; return Promise.resolve(null); } };
      if (withInjected) win.ethereum = provider;
      const allowed = new Set<string>();
      let sent = 0;
      const uuids: string[] = [];
      win.onRequest = () => {
        const send = (detail: unknown, uuid?: string): void => { if (sent < 256 && uuid !== undefined) allowed.add(uuid); sent++; announcementsDelivered++; win.announce(detail); };
        for (const a of anns) {
          if (a.k === 'valid') { uuids.push(a.uuid); send({ info: { uuid: a.uuid, name: a.name, ...(a.rdns === undefined ? {} : { rdns: a.rdns }), ...(a.icon === undefined ? {} : { icon: a.icon }) }, provider }, a.uuid); }
          else if (a.k === 'dup') { const u = uuids[a.pick % Math.max(uuids.length, 1)] ?? 'a'; send({ info: { uuid: u, name: a.name }, provider }, u); }
          else if (a.k === 'garbage') send(a.payload);
          else if (a.k === 'no-provider') send({ info: { uuid: `np${sent}`, name: a.name }, provider: {} });
          else send({ info: { uuid: a.field === 'uuid' ? 'u'.repeat(5000) : `h${sent}`, name: a.field === 'name' ? 'n'.repeat(5000) : 'Huge', rdns: a.field === 'rdns' ? 'r'.repeat(5000) : 'x.y', icon: a.field === 'icon' ? 'data:image/png;base64,' + 'A'.repeat(70_000) : undefined }, provider }, `h${sent}`);
        }
        // Flood of unique announcements: only the first 256 announcements of the whole window may be processed.
        for (let i = 0; i < flood; i++) send({ info: { uuid: `flood-${i}`, name: `Flood ${i}` }, provider }, `flood-${i}`);
      };
      const pending = discoverWallets(win, waitMs);
      await vi.advanceTimersByTimeAsync(1000);
      const list = await pending;
      maxRetained = Math.max(maxRetained, list.length);
      providerCalls += calls;
      expect(win.listeners, 'announce listener leaked').toBe(0);
      // Late announcements after the window never change the returned snapshot.
      const snapshot = JSON.stringify(list.map((w) => [w.id, w.name]));
      win.announce({ info: { uuid: 'late', name: 'Late' }, provider });
      expect(JSON.stringify(list.map((w) => [w.id, w.name]))).toBe(snapshot);
      expect(walletViolations(list, calls, allowed)).toEqual([]);
      // Fallback only when nothing was announced.
      if (list.some((w) => w.kind === 'injected')) expect(list).toHaveLength(1);
    }, () => ({ announcementsDelivered, providerRequestCalls: providerCalls, maxRetained }));
    expect(providerCalls).toBe(0);
    expect(maxRetained).toBeLessThanOrEqual(32);
  });

  it('control: walletViolations flags over-retention, dirty names, bad icons and provider calls', async () => {
    const mk = (i: number, over: Partial<WalletInfo> = {}): WalletInfo => ({ id: `6963:u${i}`, name: `W${i}`, kind: 'eip6963', provider: { request: () => Promise.resolve(null) }, ...over });
    const many = Array.from({ length: 40 }, (_, i) => mk(i));
    const allowed = new Set(many.map((_, i) => `u${i}`));
    expect(walletViolations(many, 0, allowed)).not.toEqual([]);
    expect(walletViolations([mk(1, { name: 'a‮b' })], 0, allowed)).not.toEqual([]);
    expect(walletViolations([mk(1, { icon: 'javascript:alert(1)' })], 0, allowed)).not.toEqual([]);
    expect(walletViolations([mk(1)], 1, allowed)).not.toEqual([]);
    expect(walletViolations([mk(1), mk(1)], 0, allowed)).not.toEqual([]);
    expect(walletViolations([mk(300)], 0, allowed)).not.toEqual([]);
    expect(walletViolations([mk(1), mk(2)], 0, allowed)).toEqual([]);
    await expectDetected(fc.integer({ min: 33, max: 60 }), (n) => {
      const list = Array.from({ length: n }, (_, i) => mk(i));
      const v = walletViolations(list, 0, new Set(list.map((_, i) => `u${i}`)));
      if (v.length > 0) throw new Error(v.join());
    });
  });
});
