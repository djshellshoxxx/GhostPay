/**
 * P06 browser qualification harness (test-only; bundled by browser/run.mjs, never shipped). Runs the key-role provider
 * in a real browser with deterministic synthetic keys and reports booleans/codes only, never key material.
 */
import { createInvoice, signerPublicKeyHex, verifyInvoiceSignature, verifyReceipt } from '@ghostpay/invoice-schema';
import {
  checkAnnouncementOp,
  createBoxedKeyMaterial,
  createKeyRoleProvider,
  signInvoiceOp,
  signReceiptOp,
  verifyStealthControlOp,
  type KeyGrantV1,
  type ModuleResult,
  type OperationContext,
  type PurposeOf,
  type SecretRole,
} from '../src/index.js';

// Public values of test-vectors/scheme1.json vector scheme1-001.
const V = {
  spendingPublicKey: '0x034f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa',
  viewingPublicKey: '0x02466d7fcae563e5cb09a0d1870bb580344804617879a14949cf22285f1bae3f27',
  stealthAddress: '0xD8606eD2ecDB71fdcb8cCA8fA1925ff84238f2a9',
  ephemeralPublicKey: '0x023c72addb4fdf09af94f0c94d7fe92a386a7e70cf8a1d85916386bb2535c7b1b1',
  metadata: '0x20a9059cbba0b86991c6218b36c1d19d4a2e9eb0ce3606eb480000000000000000000000000000000000000000000000000000000000000001',
};
const SCOPE = 'seller-main';
const fill = (b: number): Uint8Array => new Uint8Array(32).fill(b);
const SIGN = fill(0x33);

const announcement = () => ({ stealthAddress: V.stealthAddress, ephemeralPublicKey: V.ephemeralPublicKey, metadata: V.metadata });
const grant = <R extends SecretRole>(role: R, purposes: readonly PurposeOf<R>[]): KeyGrantV1<R> => ({
  version: 1,
  role,
  allowedPurposes: purposes,
  expiresAt: String(Date.now() + 3_600_000),
  profileScope: SCOPE,
});

function rig() {
  const r = createBoxedKeyMaterial({ spendingSecret: fill(0x11), viewingSecret: fill(0x22), signingSecret: SIGN, profileScope: SCOPE });
  if (!r.ok) throw new Error(`fixture: ${r.code}`);
  const port = r.value;
  const provider = createKeyRoleProvider({ port });
  const ctx = (o: Partial<OperationContext> = {}): OperationContext => ({
    operationId: 'op-1',
    sessionEpoch: port.epoch(),
    signal: new AbortController().signal,
    deadlineMs: Date.now() + 10_000,
    ...o,
  });
  return { port, provider, ctx };
}

function must<T>(r: ModuleResult<T>): T {
  if (!r.ok) throw new Error(`unexpected refusal ${r.code}`);
  return r.value;
}
const code = (r: ModuleResult<unknown>): string => (r.ok ? 'OK' : r.code);

function invoice() {
  const now = Math.floor(Date.now() / 1000);
  return createInvoice({
    chainId: 8453,
    metaAddress: `st:eth:0x${V.spendingPublicKey.slice(2)}${V.viewingPublicKey.slice(2)}`,
    fiat: { currency: 'USD', minorUnits: '12345' },
    token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    amountPolicy: { mode: 'fiat_quote' },
    quote: { source: 'chainlink:usdc-usd', timestamp: now, expiresAt: now + 600, maxSlippageBps: 50 },
    expiresAt: now + 3600,
    lineItems: [{ description: 'Consulting', quantity: '2', unitMinorUnits: '5000' }],
    tax: { rateBps: 500, minorUnits: '345' },
    feePolicy: 'seller_pays',
    signer: signerPublicKeyHex(SIGN),
  });
}
const receiptFields = () => ({
  invoiceDigest: `0x${'a'.repeat(64)}`,
  chainId: 84532,
  txHash: `0x${'b'.repeat(64)}`,
  stealthAddress: `0x${'c'.repeat(40)}`,
  asset: 'native',
  amountMinorUnits: '1000',
  issuedAt: Math.floor(Date.now() / 1000),
});

function errName(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (e) {
    return (e as { name?: string }).name ?? 'unknown';
  }
}

function idbPut(handle: unknown): Promise<string> {
  return new Promise((resolve) => {
    const name = 'ghostpay-p06-qualification';
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => resolve('OPEN_FAILED');
    open.onsuccess = () => {
      const db = open.result;
      let result = 'NO_THROW';
      try {
        db.transaction('kv', 'readwrite').objectStore('kv').put(handle, 'k');
      } catch (e) {
        result = (e as { name?: string }).name ?? 'unknown';
      }
      db.close();
      const del = indexedDB.deleteDatabase(name);
      del.onsuccess = del.onerror = del.onblocked = () => resolve(result);
    };
  });
}

async function run() {
  // 1. view flow
  const a = rig();
  const vh = must(a.provider.acquire(grant('view', ['scan.check-announcement']), a.ctx()));
  const viewRes = await a.provider.use(vh, 'scan.check-announcement', must(checkAnnouncementOp(announcement())), a.ctx());
  const viewOk = viewRes.ok;
  const viewValue = viewRes.ok ? (viewRes.value as { matches: boolean; stealthAddress: string }) : undefined;

  // 2. invoice + receipt flow
  const sh = must(a.provider.acquire(grant('invoice-sign', ['invoice.sign', 'receipt.sign']), a.ctx()));
  const signed = await a.provider.use(sh, 'invoice.sign', must(signInvoiceOp(invoice())), a.ctx());
  const rec = await a.provider.use(sh, 'receipt.sign', must(signReceiptOp(receiptFields())), a.ctx());
  const invoiceVerified = signed.ok && verifyInvoiceSignature(signed.value);
  const receiptVerified = rec.ok && verifyReceipt(rec.value);

  // 3. A03: serialization and forgery
  const h = vh as unknown as object;
  const mc = new MessageChannel();
  const a03 = {
    jsonStringify: errName(() => JSON.stringify(h)),
    structuredClone: errName(() => structuredClone(h)),
    messagePort: errName(() => mc.port1.postMessage(h)),
    historyReplaceState: errName(() => history.replaceState(h, '')),
    indexedDbPut: await idbPut(h),
  };
  mc.port1.close();
  mc.port2.close();
  const spreadUse = await a.provider.use({ ...h } as never, 'scan.check-announcement', must(checkAnnouncementOp(announcement())), a.ctx());
  const assignUse = await a.provider.use(Object.assign({}, h) as never, 'scan.check-announcement', must(checkAnnouncementOp(announcement())), a.ctx());

  // 4. A02
  const b = rig();
  const v2 = must(b.provider.acquire(grant('view', ['scan.check-announcement']), b.ctx()));
  // Deliberate misuse: rejected at compile time (below) and, for untyped callers, at runtime (asserted by run.mjs).
  // @ts-expect-error a view handle cannot sign invoices
  const wrongRole = await b.provider.use(v2, 'invoice.sign', must(signInvoiceOp(invoice())), b.ctx());
  const sp = must(b.provider.acquire(grant('spend', ['sweep.verify-control']), b.ctx()));
  const spend1 = await b.provider.use(sp, 'sweep.verify-control', must(verifyStealthControlOp(announcement())), b.ctx());
  const spend2 = await b.provider.use(sp, 'sweep.verify-control', must(verifyStealthControlOp(announcement())), b.ctx());

  // 5. A05
  const c = rig();
  const v3 = must(c.provider.acquire(grant('view', ['scan.check-announcement']), c.ctx()));
  c.provider.revokeAll();
  const afterRevoke = await c.provider.use(v3, 'scan.check-announcement', must(checkAnnouncementOp(announcement())), c.ctx());
  const staleCtx = c.ctx();
  c.port.lock();
  const afterLock = c.provider.acquire(grant('view', ['scan.check-announcement']), staleCtx);
  const afterLockFreshCtx = c.provider.acquire(grant('view', ['scan.check-announcement']), c.ctx());

  // 6. abort
  const d = rig();
  const v4 = must(d.provider.acquire(grant('view', ['scan.check-announcement']), d.ctx()));
  const ac = new AbortController();
  ac.abort();
  const aborted = await d.provider.use(v4, 'scan.check-announcement', must(checkAnnouncementOp(announcement())), d.ctx({ signal: ac.signal }));
  // A Proxy around a genuine signal must be refused without running its traps (re-verification of F2a). The browser
  // has no util.types.isProxy, so this checks the engine's own brand check.
  let traps = 0;
  const lying = new Proxy(ac.signal, {
    get(target, key) {
      traps += 1;
      return typeof key === 'symbol' ? false : (Reflect.get(target, key, target) as unknown);
    },
  });
  const proxyUse = await d.provider.use(v4, 'scan.check-announcement', must(checkAnnouncementOp(announcement())), d.ctx({ signal: lying }));
  const transparent = d.provider.acquire(
    grant('view', ['scan.check-announcement']),
    d.ctx({ signal: new Proxy(new AbortController().signal, {}) }),
  );

  return {
    view: { ok: viewOk, matches: viewValue?.matches === true, stealthAddressEqualsVector: viewValue?.stealthAddress === V.stealthAddress },
    invoice: { signOk: signed.ok, verified: invoiceVerified },
    receipt: { signOk: rec.ok, verified: receiptVerified },
    a03: { ...a03, spreadCode: code(spreadUse), assignCode: code(assignUse) },
    a02: { viewHandleSignInvoice: code(wrongRole), spendFirstUse: code(spend1), spendSecondUse: code(spend2) },
    a05: { useAfterRevokeAll: code(afterRevoke), acquireAfterLockStaleCtx: code(afterLock), acquireAfterLockFreshCtx: code(afterLockFreshCtx) },
    abort: { code: code(aborted), lyingProxyCode: code(proxyUse), lyingProxyTraps: traps, transparentProxyCode: code(transparent) },
  };
}

const g = globalThis as unknown as { p06: { run: typeof run }; p06Ready: boolean };
g.p06 = { run };
g.p06Ready = true;
