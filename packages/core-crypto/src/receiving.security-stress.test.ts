import { createECDH } from 'node:crypto';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { publicKeyToAddress } from 'viem/utils';
import {
  checkAnnouncement,
  deriveStealthPayment,
  deriveStealthSecret,
  encodeMetaAddress,
  generateKeySet,
  randomScalar,
  unsafeRevealSecret,
  zeroize,
  type PublicAnnouncement,
  type SecretScalar,
  type StealthKeySet,
} from './index.js';
import { seededRng } from './rng.testutil.js';

// Bounded, reproducible synthetic workloads. These exercise ownership and key-role boundaries;
// they do not establish anonymity, randomness quality, constant-time execution or payment finality.
const hex = (bytes: Uint8Array): `0x${string}` => `0x${bytesToHex(bytes)}`;
const reveal = (secret: SecretScalar): string => {
  const copy = unsafeRevealSecret(secret);
  try { return hex(copy); } finally { zeroize(copy); }
};

/** OpenSSL's curve implementation independently maps the returned scalar to its EVM address. */
function address(secret: SecretScalar): string {
  const copy = unsafeRevealSecret(secret);
  try {
    const curve = createECDH('secp256k1');
    curve.setPrivateKey(copy);
    return publicKeyToAddress(hex(curve.getPublicKey(undefined, 'uncompressed')));
  } finally { zeroize(copy); }
}

function announcement(keys: StealthKeySet, seed: string): PublicAnnouncement {
  const payment = deriveStealthPayment(encodeMetaAddress(keys), seededRng(seed));
  expect(Object.keys(payment).sort()).toEqual(['ephemeralPublicKey', 'metadataPrefix', 'stealthAddress', 'viewTag']);
  return {
    schemeId: 1n,
    stealthAddress: payment.stealthAddress,
    ephemeralPublicKey: hex(payment.ephemeralPublicKey),
    metadata: hex(payment.metadataPrefix),
  };
}

function permute<T>(items: readonly T[], seed: string): T[] {
  const out = [...items];
  const rng = seededRng(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const word = new Uint32Array(1);
    rng.getRandomValues(word);
    const j = (word[0] as number) % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

describe('seeded stealth receiving security stress', () => {
  it('12 mixed batches route 240 fresh payments to exactly their owner, including deep-scan tag mismatches', () => {
    const allDestinations = new Set<string>();
    const allEphemerals = new Set<string>();
    for (let batch = 0; batch < 12; batch++) {
      const recipients = Array.from({ length: 4 }, (_, recipient) => generateKeySet(seededRng(`receiving:owner:${batch}:${recipient}`)));
      try {
        const rows = recipients.flatMap((keys, owner) => Array.from({ length: 5 }, (_, payment) => {
          const original = announcement(keys, `receiving:payment:${batch}:${owner}:${payment}`);
          const wrongTag = payment % 3 === 0;
          const tag = Number.parseInt(original.metadata.slice(2, 4), 16);
          const event = wrongTag ? { ...original, metadata: hex(Uint8Array.of(tag ^ 0x80)) } : original;
          allDestinations.add(event.stealthAddress);
          allEphemerals.add(event.ephemeralPublicKey);
          return { owner, event, wrongTag };
        }));
        for (let owner = 0; owner < recipients.length; owner++) {
          const keys = recipients[owner] as StealthKeySet;
          const normal: string[] = [];
          const deep: string[] = [];
          for (const row of permute(rows, `receiving:order:${batch}:${owner}`)) {
            const filtered = checkAnnouncement(row.event, keys.viewingSecret, keys.spendingPublicKey);
            const full = checkAnnouncement(row.event, keys.viewingSecret, keys.spendingPublicKey, { ignoreViewTag: true });
            expect(filtered.matches).toBe(row.owner === owner && !row.wrongTag);
            expect(full.matches).toBe(row.owner === owner);
            if (filtered.matches) normal.push(filtered.stealthAddress);
            if (full.matches) {
              expect(full.tagMatches).toBe(!row.wrongTag);
              deep.push(full.stealthAddress);
              const key = deriveStealthSecret(row.event, keys, { ignoreViewTag: true });
              try { expect(address(key)).toBe(row.event.stealthAddress); } finally { zeroize(key); }
            }
          }
          expect(normal.sort()).toEqual(rows.filter((row) => row.owner === owner && !row.wrongTag).map((row) => row.event.stealthAddress).sort());
          expect(deep.sort()).toEqual(rows.filter((row) => row.owner === owner).map((row) => row.event.stealthAddress).sort());
        }
      } finally { for (const keys of recipients) zeroize(keys.spendingSecret, keys.viewingSecret); }
    }
    expect(allDestinations.size).toBe(240);
    expect(allEphemerals.size).toBe(240);
  });

  it('24 exact view-tag and ephemeral-key collisions still require the matching spending public key and address', () => {
    for (let scenario = 0; scenario < 24; scenario++) {
      const a = generateKeySet(seededRng(`tag-collision:a:${scenario}`));
      const b = generateKeySet(seededRng(`tag-collision:b:${scenario}`));
      // Deliberately share only a viewing key in this synthetic adversarial fixture. Reusing the
      // ephemeral scalar makes the tag collision exact without probabilistic collision searching.
      const sharedView = { ...b, viewingSecret: a.viewingSecret, viewingPublicKey: a.viewingPublicKey };
      try {
        const left = announcement(a, `tag-collision:r:${scenario}`);
        const right = announcement(sharedView, `tag-collision:r:${scenario}`);
        expect(left.metadata).toBe(right.metadata);
        expect(left.ephemeralPublicKey).toBe(right.ephemeralPublicKey);
        expect(left.stealthAddress).not.toBe(right.stealthAddress);
        for (const [event, own, other] of [[left, a, sharedView], [right, sharedView, a]] as const) {
          expect(checkAnnouncement(event, own.viewingSecret, own.spendingPublicKey).matches).toBe(true);
          expect(checkAnnouncement(event, other.viewingSecret, other.spendingPublicKey).matches).toBe(false);
          expect(checkAnnouncement(event, other.viewingSecret, other.spendingPublicKey, { ignoreViewTag: true }).matches).toBe(false);
          expect(() => deriveStealthSecret(event, other, { ignoreViewTag: true })).toThrow();
        }
      } finally { zeroize(a.spendingSecret, a.viewingSecret, b.spendingSecret, b.viewingSecret); }
    }
  });

  it('32 identities reject six spending, viewing and invoice-key substitutions even when the tag filter is bypassed', () => {
    for (let scenario = 0; scenario < 32; scenario++) {
      const keys = generateKeySet(seededRng(`key-roles:owner:${scenario}`));
      const other = generateKeySet(seededRng(`key-roles:other:${scenario}`));
      const signingSecret = randomScalar(seededRng(`key-roles:invoice:${scenario}`));
      try {
        const event = announcement(keys, `key-roles:payment:${scenario}`);
        const variants = [
          { viewingSecret: keys.viewingSecret, spendingSecret: keys.viewingSecret },
          { viewingSecret: keys.spendingSecret, spendingSecret: keys.viewingSecret },
          { viewingSecret: keys.viewingSecret, spendingSecret: signingSecret },
          { viewingSecret: signingSecret, spendingSecret: keys.spendingSecret },
          { viewingSecret: keys.viewingSecret, spendingSecret: other.spendingSecret },
          { viewingSecret: other.viewingSecret, spendingSecret: keys.spendingSecret },
        ];
        for (const confused of variants) expect(() => deriveStealthSecret(event, confused, { ignoreViewTag: true })).toThrow();
        const valid = deriveStealthSecret(event, keys);
        try {
          expect(address(valid)).toBe(event.stealthAddress);
          expect(address(keys.viewingSecret)).not.toBe(event.stealthAddress);
          expect(address(signingSecret)).not.toBe(event.stealthAddress);
        } finally { zeroize(valid); }
      } finally { zeroize(keys.spendingSecret, keys.viewingSecret, other.spendingSecret, other.viewingSecret, signingSecret); }
    }
  });

  it('64 independently wiped payment keys leave the caller-owned master keys reusable and unchanged', () => {
    const keys = generateKeySet(seededRng('key-ownership:master:20261205'));
    const before = { spend: reveal(keys.spendingSecret), view: reveal(keys.viewingSecret) };
    try {
      for (let i = 0; i < 64; i++) {
        const event = announcement(keys, `key-ownership:payment:${i}`);
        const first = deriveStealthSecret(event, keys);
        const second = deriveStealthSecret(event, keys);
        try {
          expect(reveal(first)).toBe(reveal(second));
          zeroize(first);
          expect(Array.from(first).every((byte) => byte === 0)).toBe(true);
          expect(address(second)).toBe(event.stealthAddress);
          expect(checkAnnouncement(event, keys.viewingSecret, keys.spendingPublicKey).matches).toBe(true);
          expect({ spend: reveal(keys.spendingSecret), view: reveal(keys.viewingSecret) }).toEqual(before);
        } finally { zeroize(first, second); }
      }
    } finally { zeroize(keys.spendingSecret, keys.viewingSecret); }
  });
});
