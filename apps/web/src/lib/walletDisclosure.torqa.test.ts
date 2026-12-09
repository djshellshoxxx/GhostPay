import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { check, checkAsync, expectDetected } from '../test/torqaKit';
import { UserFacingError } from './errors';
import { WALLET_DISCLOSURE_MS, WalletDisclosureController, prepareWalletConnection, requireApproval, type WalletDisclosureApproval } from './walletDisclosure';

// Milestone G (fuzz): approvals are only ever granted by a gate that answers with a callable assertCurrent.
const AREA = 'walletDisclosure';
afterEach(() => { vi.useRealTimers(); });

const hostile = (kind: string): unknown => {
  switch (kind) {
    case 'throwing-getter': return Object.defineProperty({}, 'assertCurrent', { get: () => { throw new Error('getter secret'); } });
    case 'revoked-proxy': { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy; }
    case 'proto-fn': return Object.create({ assertCurrent: () => undefined }) as unknown;
    case 'null-proto': return Object.create(null) as unknown;
    default: return undefined;
  }
};
const valueArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 3, arbitrary: fc.anything() },
  { weight: 3, arbitrary: fc.jsonValue().map((j) => (typeof j === 'object' && j !== null && !Array.isArray(j) ? { ...j, assertCurrent: 'yes' } : j)) },
  { weight: 2, arbitrary: fc.constantFrom<unknown>(undefined, null, 0, '', 'assertCurrent', true, [], [() => undefined], { assertCurrent: null }, { assertCurrent: {} }, { assertCurrent: 'function' }, JSON.parse('{"__proto__":{"assertCurrent":1},"assertCurrent":1}')) },
  { weight: 1, arbitrary: fc.constantFrom('null-proto', 'proto-fn').map((k) => ({ __hostile: k })) },
  { weight: 2, arbitrary: fc.record({ assertCurrent: fc.constantFrom(() => undefined, function plain(this: unknown) { if (this === undefined) throw new Error('unbound'); }, () => { throw new UserFacingError('expired'); }) }) },
);
// fast-check cannot hold a revoked proxy as a generated value, so hostile objects are built inside the property.
const materialize = (v: unknown): unknown => (typeof v === 'object' && v !== null && '__hostile' in v && Object.keys(v).length === 1 ? hostile(String((v).__hostile)) : v);
const refusal = (e: unknown): boolean => e instanceof UserFacingError && e.translation?.key === 'wallet.disclosure.cancelled';

describe('requireApproval under generated gate answers', () => {
  it('only a callable assertCurrent grants an approval; everything else is a typed cancelled review', () => {
    check({ area: AREA, property: 'requireApproval', campaign: 'config', baseRuns: 60, seedOffset: 40 }, valueArb, (generated) => {
      const value = materialize(generated);
      let approval: WalletDisclosureApproval | undefined;
      let error: unknown;
      try { approval = requireApproval(value); } catch (e) { error = e; }
      const callable = ((): boolean => { try { return typeof (value as { assertCurrent?: unknown } | null)?.assertCurrent === 'function'; } catch { return false; } })();
      if (approval !== undefined) {
        expect(callable).toBe(true);
        expect(Object.isFrozen(approval)).toBe(true);
        expect(Object.keys(approval)).toEqual(['assertCurrent']);
      } else {
        // Never an untyped error and never the data of the rejected value.
        expect(refusal(error), `untyped refusal: ${String(error)}`).toBe(true);
        expect(String((error as Error).message)).not.toContain('getter secret');
      }
    });
  });

  // FINDING TORQA-1: requireApproval reads `.assertCurrent` outside any try/catch, so an accessor that throws (or a revoked Proxy)
  // surfaces its own untyped error instead of the typed "cancelled" refusal. It still fails closed (no approval is granted), but the
  // thrown text is the page object's, not the app's. The assertion below is the correct behaviour; `it.fails` keeps CI green while the
  // defect exists and turns red when it is fixed, so the marker must then be removed.
  it.fails('FINDING TORQA-1: throwing accessors and revoked proxies are refused with the typed cancelled error', () => {
    check({ area: AREA, property: 'requireApproval-hostile-accessors', campaign: 'config', baseRuns: 10, seedOffset: 43 }, fc.constantFrom('throwing-getter', 'revoked-proxy'), (kind) => {
      let error: unknown;
      try { requireApproval(hostile(kind)); } catch (e) { error = e; }
      expect(refusal(error), `untyped refusal: ${String(error)}`).toBe(true);
    });
  });

  it('an approval relays the gate expiry: if the underlying check throws, so does the approval, every time', () => {
    check({ area: AREA, property: 'requireApproval-expiry', campaign: 'config', baseRuns: 30, seedOffset: 41 }, fc.array(fc.boolean(), { minLength: 1, maxLength: 20 }), (expiredAt) => {
      let i = 0;
      const approval = requireApproval({ assertCurrent() { if (expiredAt[i++ % expiredAt.length]) throw new UserFacingError({ key: 'wallet.disclosure.cancelled' }); } });
      expiredAt.forEach((expired, step) => {
        i = step;
        if (expired) expect(() => { approval.assertCurrent(); }).toThrow(); else expect(() => { approval.assertCurrent(); }).not.toThrow();
      });
    });
  });

  it('control: a permissive requireApproval (accepts any truthy value) is flagged by the same oracle', async () => {
    const permissive = (v: unknown): WalletDisclosureApproval => (v ? Object.freeze({ assertCurrent: () => undefined }) : (() => { throw new UserFacingError({ key: 'wallet.disclosure.cancelled' }); })());
    await expectDetected(valueArb, (generated) => {
      const value = materialize(generated);
      let ok = false;
      try { permissive(value); ok = true; } catch { /* refused */ }
      const callable = ((): boolean => { try { return typeof (value as { assertCurrent?: unknown } | null)?.assertCurrent === 'function'; } catch { return false; } })();
      if (ok && !callable) throw new Error('granted approval without callable assertCurrent');
    });
  });

  it('observation (not asserted): an inherited assertCurrent is accepted, so a gate must return an own-data object', () => {
    // Recorded for the report: requireApproval reads the property through the prototype chain.
    expect(() => requireApproval(hostile('proto-fn'))).not.toThrow();
  });
});

describe('the real controller: approvals expire and revocations stick', () => {
  it('for any approval delay, wait and revocation order, assertCurrent throws once expired, revoked, or the window is unmounted', async () => {
    await checkAsync({ area: AREA, property: 'controller-expiry', campaign: 'consent', baseRuns: 30, seedOffset: 42 }, fc.record({
      decideAfter: fc.integer({ min: 0, max: WALLET_DISCLOSURE_MS + 30_000 }),
      wait: fc.integer({ min: 0, max: WALLET_DISCLOSURE_MS + 30_000 }),
      end: fc.constantFrom('none', 'revoke', 'unmount', 'disallow'),
    }), async ({ decideAfter, wait, end }) => {
      vi.useFakeTimers();
      try {
        const c = new WalletDisclosureController();
        const unmount = c.mount();
        c.allowPresentation(true);
        const pending = c.request(prepareWalletConnection(84532).disclosure);
        const settled = pending.then((a) => ({ a }), (e: unknown) => ({ e }));
        await vi.advanceTimersByTimeAsync(decideAfter);
        const snapshot = c.getSnapshot();
        if (snapshot !== undefined) c.approve(snapshot);
        const out = await settled;
        if ('e' in out) { expect(refusal(out.e)).toBe(true); expect(decideAfter).toBeGreaterThanOrEqual(WALLET_DISCLOSURE_MS); return; }
        expect(decideAfter).toBeLessThan(WALLET_DISCLOSURE_MS);
        await vi.advanceTimersByTimeAsync(wait);
        if (end === 'revoke') c.revoke(); else if (end === 'unmount') unmount(); else if (end === 'disallow') c.allowPresentation(false);
        const mustThrow = end !== 'none' || wait >= WALLET_DISCLOSURE_MS;
        if (mustThrow) expect(() => { out.a.assertCurrent(); }).toThrow(); else expect(() => { out.a.assertCurrent(); }).not.toThrow();
        // Sticky: a refused approval never becomes valid again.
        if (mustThrow) expect(() => { out.a.assertCurrent(); }).toThrow();
      } finally { vi.useRealTimers(); }
    });
  });
});
