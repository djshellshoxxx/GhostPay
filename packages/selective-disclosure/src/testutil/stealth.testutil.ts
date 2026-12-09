/** Test fixtures: a real ERC-5564 scheme-1 payment built with @ghostpay/core-crypto (deterministic RNG). */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import {
  deriveStealthPayment,
  deriveStealthSecret,
  encodeMetaAddress,
  generateKeySet,
  unsafeRevealSecret,
  type RandomSource,
} from '@ghostpay/core-crypto';
import { SecretBox } from '@ghostpay/secret-box';
import { EphemeralTestReceiptIssuanceRegistry } from '../exportGuard.js';
import { buildStealthReceiptWithAux, type CreateStealthReceiptInput } from '../statements/stealthReceipt.js';
import type {
  AnnouncementEvidence,
  AnnouncementEvidencePort,
  AnnouncementLookup,
  HexString,
  StatementContext,
} from '../types.js';

export function seededRng(seed: string): RandomSource {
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

const hex = (b: Uint8Array): HexString => `0x${bytesToHex(b)}`;

export const CHALLENGE: HexString = `0x${'ab'.repeat(32)}`;
export const AUDIENCE = 'verifier.example';
export const EMITTER: HexString = '0x55649e01b5df198d18d95b5cc5051630cfd45564';

export function testContext(over: Partial<StatementContext> = {}): StatementContext {
  return {
    audience: AUDIENCE,
    challenge: CHALLENGE,
    issuedAt: 1_700_000_000,
    expiresAt: 1_700_003_600,
    ...over,
  };
}

export interface StealthFixture {
  readonly chainId: number;
  readonly txHash: HexString;
  readonly logIndex: number;
  readonly viewingSecret: Uint8Array;
  readonly spendingSecret: Uint8Array;
  readonly stealthSecret: Uint8Array;
  readonly spendingPublicKey: HexString;
  readonly viewingPublicKey: HexString;
  readonly ephemeralPublicKey: HexString;
  readonly stealthAddress: HexString;
  readonly viewTag: number;
  readonly metadata: HexString;
  readonly context: StatementContext;
  readonly input: CreateStealthReceiptInput;
  /** Fixed nonce aux, for deterministic issuance through the internal seam only. */
  readonly aux: Uint8Array;
  readonly registry: EphemeralTestReceiptIssuanceRegistry;
  readonly envelope: string;
}

export function makeStealthFixture(
  seed = 'p12-s1',
  over: { chainId?: number; logIndex?: number; context?: StatementContext; aux?: Uint8Array } = {},
): StealthFixture {
  const rng = seededRng(seed);
  const keys = generateKeySet(rng);
  const meta = encodeMetaAddress(keys);
  const pay = deriveStealthPayment(meta, rng);
  const ephemeralPublicKey = hex(pay.ephemeralPublicKey);
  const stealthAddress = pay.stealthAddress.toLowerCase() as HexString;
  const secretScalar = deriveStealthSecret(
    {
      schemeId: 1n,
      stealthAddress: pay.stealthAddress,
      ephemeralPublicKey,
      metadata: hex(pay.metadataPrefix),
    },
    keys,
  );
  const stealthSecret = Uint8Array.from(unsafeRevealSecret(secretScalar));
  const viewingSecret = Uint8Array.from(unsafeRevealSecret(keys.viewingSecret));
  const spendingSecret = Uint8Array.from(unsafeRevealSecret(keys.spendingSecret));
  const chainId = over.chainId ?? 11155111;
  const logIndex = over.logIndex ?? 3;
  const txHash = hex(sha256(utf8ToBytes(`${seed}:tx`)));
  const context = over.context ?? testContext();
  const registry = new EphemeralTestReceiptIssuanceRegistry();
  const aux = over.aux ?? sha256(utf8ToBytes(`${seed}:aux`));
  const input: CreateStealthReceiptInput = {
    viewingSecret: SecretBox.copyOf(viewingSecret, { label: 'view', wipeSource: false }),
    stealthSecret: SecretBox.copyOf(stealthSecret, { label: 'stealth', wipeSource: false }),
    acknowledgeSpendKeyExposureRisk: true,
    registry,
    spendingPublicKey: hex(keys.spendingPublicKey),
    viewingPublicKey: hex(keys.viewingPublicKey),
    chainId,
    txHash,
    logIndex,
    ephemeralPublicKey,
    context,
  };
  return {
    chainId,
    txHash,
    logIndex,
    viewingSecret,
    spendingSecret,
    stealthSecret,
    spendingPublicKey: input.spendingPublicKey,
    viewingPublicKey: input.viewingPublicKey,
    ephemeralPublicKey,
    stealthAddress,
    viewTag: pay.viewTag[0] as number,
    metadata: hex(pay.metadataPrefix),
    context,
    input,
    aux,
    registry,
    envelope: buildStealthReceiptWithAux(input, aux).envelope,
  };
}

/** Mutable view of a receipt body for tamper tests. Index signatures allow adding unknown keys. */
export interface MutableBody {
  facts: {
    chainId: number;
    txHash: string;
    logIndex: number;
    stealthAddress: string;
    ephemeralPublicKey: string;
    payee: { spendingPublicKey: string; viewingPublicKey: string; [k: string]: unknown };
    sharedSecret: string;
    [k: string]: unknown;
  };
  dleq: { c: string; s: string; [k: string]: unknown };
  context: { audience: string; challenge: string; issuedAt: number; expiresAt: number; [k: string]: unknown };
  signature: string;
  [k: string]: unknown;
}

/** The `body` of a fixture envelope as a mutable deep copy. */
export function bodyOf(f: StealthFixture): MutableBody {
  return (JSON.parse(f.envelope) as { body: MutableBody }).body;
}

export interface FakePort extends AnnouncementEvidencePort {
  readonly calls: { query: AnnouncementLookup; signal: AbortSignal }[];
}

/** Fake port: `result` may be evidence, or a function (may throw / reject / hang until abort). */
export function fakePort(
  result: AnnouncementEvidence | ((q: AnnouncementLookup, s: AbortSignal) => unknown),
): FakePort {
  const calls: FakePort['calls'] = [];
  return {
    calls,
    lookup(query, signal) {
      calls.push({ query, signal });
      return Promise.resolve(
        typeof result === 'function' ? result(query, signal) : result,
      ) as Promise<AnnouncementEvidence>;
    },
  };
}

export function foundEvidence(f: StealthFixture, over: Record<string, unknown> = {}): AnnouncementEvidence {
  return {
    kind: 'found',
    emitter: EMITTER,
    schemeId: 1,
    stealthAddress: f.stealthAddress,
    ephemeralPublicKey: f.ephemeralPublicKey,
    metadata: f.metadata,
    final: true,
    ...over,
  };
}
