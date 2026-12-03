/**
 * Test-only synthetic fixtures for the P04 provider. Keys are tiny scalars; never real funds.
 * Licence: UNLICENSED (GhostPay).
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { createOfflineInvoiceProvider, type OfflineInvoiceProvider } from './provider.js';
import type { ExportPayload, InvoiceArtifactSink, InvoiceDraftV1, OperationContext } from './types.js';

/** Deterministic RNG (sha256 counter mode), same construction as invoice-schema's test fixtures. */
export function seededRng(seed: string): Pick<Crypto, 'getRandomValues'> {
  let counter = 0;
  return {
    getRandomValues<T extends ArrayBufferView | null>(array: T): T {
      if (array === null) return array;
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      let off = 0;
      while (off < view.length) {
        const block = sha256(utf8ToBytes(`${seed}:${counter++}`));
        const n = Math.min(block.length, view.length - off);
        view.set(block.subarray(0, n), off);
        off += n;
      }
      return array;
    },
  };
}

export const key = (n: number): Uint8Array => {
  const k = new Uint8Array(32);
  k[31] = n;
  return k;
};
export const pub = (n: number): string => bytesToHex(secp256k1.getPublicKey(key(n), true));

export const SPEND_KEY = key(3);
export const VIEW_KEY = key(4);
export const INVOICE_KEY = key(7);
export const OTHER_INVOICE_KEY = key(8);
export const META = `st:eth:0x${pub(3)}${pub(4)}`;
export const SIGNER = pub(7);
export const NOW_MS = 1_800_000_000_000;
export const EXPIRES_MS = NOW_MS + 3_600_000;
export const TOKEN = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
export const BASE = 'https://pay.example.test/app/';
export const SECRET = 'correct horse battery staple';

export function draft(overrides: Partial<Record<keyof InvoiceDraftV1, unknown>> = {}): InvoiceDraftV1 {
  return {
    version: 1,
    chainId: '8453',
    assetId: TOKEN,
    amountAtomic: '1250000',
    expiresAt: String(EXPIRES_MS),
    recipientMetaAddress: META,
    metadataPolicyId: 'p04.private-notes.v1',
    feePolicy: 'seller_pays',
    referenceCurrency: 'USD',
    protection: 'bearer-key',
    privateFields: { memo: 'Order 42 — private note' },
    ...overrides,
  } as InvoiceDraftV1;
}

export interface RecordingSink extends InvoiceArtifactSink {
  readonly deliveries: ExportPayload[];
}

export function recordingSink(sinkId: string, media: InvoiceArtifactSink['media']): RecordingSink {
  const deliveries: ExportPayload[] = [];
  return {
    sinkId,
    media,
    deliveries,
    deliver(payload) {
      deliveries.push(payload);
    },
  };
}

export interface Harness {
  readonly provider: OfflineInvoiceProvider;
  readonly urlSink: RecordingSink;
  readonly fileSink: RecordingSink;
  readonly qrSink: RecordingSink;
  setNow(ms: number): void;
  now(): number;
  setEpoch(epoch: number): void;
  /** Runs `hook` on every clock read (consumer code inside the provider); `undefined` removes it. */
  setClockHook(hook: (() => void) | undefined): void;
  ctx(overrides?: Partial<OperationContext>): OperationContext;
}

export function harness(
  options: { seed?: string; rng?: boolean; scryptN?: number; extraSinks?: InvoiceArtifactSink[] } = {},
): Harness {
  let nowMs = NOW_MS;
  let epoch = 1;
  let clockHook: (() => void) | undefined;
  const urlSink = recordingSink('clipboard.link', ['url']);
  const fileSink = recordingSink('download.file', ['file']);
  const qrSink = recordingSink('render.qr', ['qr']);
  const provider = createOfflineInvoiceProvider({
    clock: () => {
      clockHook?.();
      return nowMs;
    },
    currentSessionEpoch: () => epoch,
    linkBaseUrl: BASE,
    sinks: [urlSink, fileSink, qrSink, ...(options.extraSinks ?? [])],
    scryptN: options.scryptN ?? 1 << 15,
    ...(options.rng === false ? {} : { unsafeTestRng: seededRng(options.seed ?? 'p04') }),
  });
  return {
    provider,
    urlSink,
    fileSink,
    qrSink,
    setNow(ms) {
      nowMs = ms;
    },
    now: () => nowMs,
    setEpoch(e) {
      epoch = e;
    },
    setClockHook(hook) {
      clockHook = hook;
    },
    ctx(overrides = {}) {
      return {
        operationId: 'op-1',
        sessionEpoch: epoch,
        signal: new AbortController().signal,
        deadlineMs: nowMs + 30_000,
        ...overrides,
      };
    },
  };
}

/** Unwraps a successful result or fails the test with the code. */
export function must<T>(r: { ok: true; value: T } | { ok: false; code: string }): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}`);
  return r.value;
}
