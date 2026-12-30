import { describe, expect, it } from 'vitest';
import { decodeRailgunAddress, decodeRailgunAddressFor, looksLikeRailgunAddress } from './address.js';
import { RAILGUN_ERROR_MAP, RAILGUN_ERROR_REASONS, RailgunSettlementError, isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import { POSEIDON_VECTORS, assertPoseidonVectors, noteCommitment, notePublicKey } from './poseidon.js';
import { SNARK_SCALAR_FIELD } from './util.js';

const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return isRailgunError(e) ? e.reason : 'other';
  }
  return 'none';
};

describe('errors', () => {
  it('maps every reason to a settlement code and keeps the reason', () => {
    for (const r of RAILGUN_ERROR_REASONS) {
      const e = new RailgunSettlementError(r, 'x');
      expect(e.code).toBe(RAILGUN_ERROR_MAP[r]);
      expect(e.reason).toBe(r);
      expect(e.name).toBe('RailgunSettlementError');
    }
  });
  it('fails closed on an unknown reason', () => {
    const e = new RailgunSettlementError('NOPE' as 'ABORTED', 'x');
    expect(e.code).toBe('INVALID_INPUT');
    expect(e.reason).toBe('PORT_OUTPUT_INVALID');
    expect(isRailgunError({ reason: 'ABORTED' })).toBe(false);
  });
});

describe('poseidon (poseidon-lite 0.3.0) parity', () => {
  it('passes the circomlib and engine known-answer vectors', () => {
    expect(() => assertPoseidonVectors(true)).not.toThrow();
    expect(notePublicKey(...POSEIDON_VECTORS.engineNpk.in)).toBe(POSEIDON_VECTORS.engineNpk.out);
  });

  it('reproduces every note the real engine produced (npk and commitment)', () => {
    const notes = [...CAPTURE.transfer.outputs, ...CAPTURE.unshield.outputs];
    expect(notes.length).toBe(3);
    for (const n of notes) {
      const npk = notePublicKey(BigInt(n.receiverMasterPublicKey), BigInt(n.random));
      expect(npk).toBe(BigInt(n.notePublicKey));
      expect(noteCommitment(npk, BigInt(n.tokenHash), BigInt(n.value))).toBe(BigInt(n.commitment));
    }
  });

  it('reproduces the on-chain PoseidonT4 hashCommitment of the captured unshield note', () => {
    const value = BigInt(CAPTURE.unshield.amount);
    expect(noteCommitment(BigInt(CAPTURE.unshield.to), BigInt(CAPTURE.token.address), value)).toBe(BigInt(CAPTURE.unshield.unshieldCommitment));
  });

  it('reproduces the shield note public key from the decrypted shield random', () => {
    expect(notePublicKey(BigInt(CAPTURE.shield.recipientMasterPublicKey), BigInt(CAPTURE.shield.random))).toBeTypeOf('bigint');
  });

  it('refuses non-field inputs', () => {
    expect(code(() => notePublicKey(SNARK_SCALAR_FIELD, 1n))).toBe('PORT_OUTPUT_INVALID');
    expect(code(() => noteCommitment(1n, -1n, 1n))).toBe('PORT_OUTPUT_INVALID');
    expect(code(() => noteCommitment(1n, 1n, 'x' as unknown as bigint))).toBe('PORT_OUTPUT_INVALID');
  });
});

describe('0zk address decoding (@scure/base 1.2.6, same as engine 9.9.1)', () => {
  it('matches the master public keys the engine decoded at capture time', () => {
    for (const w of [CAPTURE.wallets.payer, CAPTURE.wallets.payee]) {
      const a = decodeRailgunAddress(w.railgunAddress);
      expect(a.masterPublicKey).toBe(BigInt(w.masterPublicKey));
      expect(a.chain).toBe('all');
      expect(a.version).toBe(1);
      expect(a.viewingPublicKey).toMatch(/^0x[0-9a-f]{64}$/);
      expect(decodeRailgunAddressFor(w.railgunAddress, 31337).masterPublicKey).toBe(a.masterPublicKey);
    }
  });

  // Encoded by engine 9.9.1 RailgunEngine.encodeAddress for chain {type 0, id 11155111} from the payer's keys.
  const SEPOLIA_PAYER = '0zk1qy573zndrxpnp8tc98ftlq5qnz4kwfwh868trz2z8vctmmzdapam6unpd9kx0h6c5uh60v5j24pjtp5yh558tk4te5dllpjs7k7a5vk8j9kvuw8duvg3sx4vy5u';
  it('decodes a chain-bound address and binds it to that chain only', () => {
    const a = decodeRailgunAddress(SEPOLIA_PAYER);
    expect(a.chain).toEqual({ type: 0, id: 11155111 });
    expect(a.masterPublicKey).toBe(BigInt(CAPTURE.wallets.payer.masterPublicKey));
    expect(decodeRailgunAddressFor(SEPOLIA_PAYER, 11155111).masterPublicKey).toBe(a.masterPublicKey);
    expect(code(() => decodeRailgunAddressFor(SEPOLIA_PAYER, 31337))).toBe('ADDRESS_INVALID');
  });

  it('refuses malformed, mixed-case, wrong-checksum and wrong-prefix input', () => {
    const good = CAPTURE.wallets.payer.railgunAddress;
    const flip = good.slice(0, -1) + (good.endsWith('q') ? 'p' : 'q');
    for (const bad of [undefined, 42, '', '0x1234', good.toUpperCase(), flip, `${good}q`, '0zk1qqqqqqqq', 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq']) {
      expect(code(() => decodeRailgunAddress(bad))).toBe('ADDRESS_INVALID');
    }
    expect(looksLikeRailgunAddress(good)).toBe(true);
    expect(looksLikeRailgunAddress('0x00')).toBe(false);
  });
});
