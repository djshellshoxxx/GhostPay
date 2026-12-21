import { createHash } from 'node:crypto';
import { base58 } from '@scure/base';
import { describe, expect, it, vi } from 'vitest';
import {
  MEMO_PROGRAM,
  SolanaStealthError,
  TOKEN_PROGRAM,
  addSignature,
  buildStealthPaymentTx,
  buildStealthSweepTx,
  checkAnnouncement,
  createHttpRpc,
  createSolanaAdapter,
  deriveSpendKey,
  deriveStealthKeysFromSeed,
  deriveStealthPayment,
  deriveStealthPaymentWithEphemeral,
  encodeMetaAddress,
  fetchAnnouncements,
  findAssociatedTokenAddress,
  getTransaction,
  isFullySigned,
  parsePublicPoint,
  parseSolanaAddress,
  randomScalar,
  secretScalarFromBytes,
  signWithScalar,
  toU64,
  creditsFor,
  zeroize,
  type RpcTransaction,
  type SolanaAsset,
  type SolanaInvoice,
} from './index.js';
import { MockRpc } from './rpc.mock.testutil.js';
import { opensslVerify, seededRng, testWallet } from './testutil.testutil.js';
import { hash256, hashToScalar } from './ed25519.js';
import { scalarValue } from './secret.js';

const U64_MAX = (1n << 64n) - 1n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const LIFETIME = { blockhash: base58.encode(new Uint8Array(32).fill(7)), lastValidBlockHeight: 100n };

function errCode(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof SolanaStealthError) return e.code;
    return `NON_TYPED:${e instanceof Error ? e.constructor.name : typeof e}`;
  }
  return 'NO_THROW';
}

async function errCodeAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof SolanaStealthError) return e.code;
    return `NON_TYPED:${e instanceof Error ? e.constructor.name : typeof e}`;
  }
  return 'NO_THROW';
}

function makeSeed(label: string): Uint8Array {
  return new Uint8Array(createHash('sha256').update(label).digest());
}

describe('solana-stealth hardening regressions', () => {
  describe('SecretScalar validation (prevents zeroized-tweak root key leakage)', () => {
    it('rejects zeroized or out-of-range SecretScalar in scalarValue, deriveSpendKey, deriveStealthPaymentWithEphemeral, checkAnnouncement, and signWithScalar', () => {
      const keys = deriveStealthKeysFromSeed(makeSeed('solana-root-1'));
      const tweak = randomScalar(seededRng('tweak-1'));
      zeroize(tweak);

      expect(errCode(() => scalarValue(tweak))).toBe('INVALID_SCALAR');
      expect(errCode(() => deriveSpendKey(keys.spendSecret, tweak))).toBe('INVALID_SCALAR');
      expect(
        errCode(() => deriveStealthPaymentWithEphemeral(keys.spendPublicKey, keys.viewPublicKey, tweak)),
      ).toBe('INVALID_SCALAR');
      expect(errCode(() => checkAnnouncement(tweak, keys.spendPublicKey, keys.viewPublicKey, 0))).toBe(
        'INVALID_SCALAR',
      );
      expect(errCode(() => signWithScalar(tweak, Uint8Array.of(1, 2, 3)))).toBe('INVALID_SCALAR');

      // SecretScalar forced >= L or non-Uint8Array must also fail with INVALID_SCALAR.
      const lBytes = new Uint8Array(32);
      let rem = L;
      for (let i = 0; i < 32; i++) {
        lBytes[i] = Number(rem & 0xffn);
        rem >>= 8n;
      }
      expect(errCode(() => scalarValue(lBytes as unknown as typeof tweak))).toBe('INVALID_SCALAR');
      expect(errCode(() => secretScalarFromBytes(new Array(32).fill(1) as unknown as Uint8Array))).toBe(
        'INVALID_SCALAR',
      );
      expect(errCode(() => scalarValue(new Array(32).fill(1) as unknown as typeof tweak))).toBe('INVALID_SCALAR');
    });

    it('rejects non-Uint8Array expectedStealthPublicKey and hostile aux/message buffers with typed SolanaStealthError', () => {
      const keys = deriveStealthKeysFromSeed(makeSeed('solana-root-2'));
      const ephem = randomScalar(seededRng('eph-2'));
      const pay = deriveStealthPaymentWithEphemeral(keys.spendPublicKey, keys.viewPublicKey, ephem);
      const matched = checkAnnouncement(keys.viewSecret, keys.spendPublicKey, pay.ephemeralPublicKey, pay.viewTag);
      expect(matched).not.toBeNull();

      expect(
        errCode(() =>
          checkAnnouncement(
            keys.viewSecret,
            keys.spendPublicKey,
            pay.ephemeralPublicKey,
            pay.viewTag,
            'not-bytes' as unknown as Uint8Array,
          ),
        ),
      ).toBe('INVALID_INPUT');

      expect(
        errCode(() =>
          deriveSpendKey(keys.spendSecret, matched!.tweak, new Array(32).fill(0) as unknown as Uint8Array),
        ),
      ).toBe('DERIVED_KEY_INVALID');

      expect(
        errCode(() =>
          signWithScalar(keys.spendSecret, Uint8Array.of(1), { length: 32 } as unknown as Uint8Array),
        ),
      ).toBe('INVALID_INPUT');

      expect(errCode(() => signWithScalar(keys.spendSecret, 'msg' as unknown as Uint8Array))).toBe('INVALID_INPUT');
    });

    it('copies point bytes once in deriveStealthPaymentWithEphemeral and checkAnnouncement so mutating Proxy bytes cannot split point check from hash', () => {
      const keys = deriveStealthKeysFromSeed(makeSeed('solana-proxy-1'));
      const ephem = randomScalar(seededRng('eph-proxy-1'));

      const makeSplitProxy = (src: Uint8Array): { proxy: Uint8Array; reads: () => number } => {
        let lenReads = 0;
        const copy = new Uint8Array(src);
        const proxy = new Proxy(copy, {
          get(target, prop) {
            if (prop === 'length') {
              lenReads++;
              if (lenReads > 3) copy[0] = (copy[0] ?? 0) ^ 0xff;
            }
            const v: unknown = Reflect.get(target, prop, target);
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          },
        });
        return { proxy, reads: () => lenReads };
      };

      const expected = deriveStealthPaymentWithEphemeral(keys.spendPublicKey, keys.viewPublicKey, ephem);
      const splitSpend = makeSplitProxy(keys.spendPublicKey);
      const splitDerived = deriveStealthPaymentWithEphemeral(splitSpend.proxy, keys.viewPublicKey, ephem);
      expect(splitDerived.stealthAddress).toBe(expected.stealthAddress);

      const splitEphem = makeSplitProxy(expected.ephemeralPublicKey);
      const m = checkAnnouncement(keys.viewSecret, keys.spendPublicKey, splitEphem.proxy, expected.viewTag);
      expect(m?.stealthAddress).toBe(expected.stealthAddress);
    });
  });

  describe('Transaction building, signing, and TOCTOU hardening (tx.ts)', () => {
    it('snapshots input.amount and input.rentExemptMinimum once to prevent getter TOCTOU bypass of BELOW_RENT_EXEMPT', async () => {
      const payer = testWallet('payer-toctou');
      const keys = deriveStealthKeysFromSeed(makeSeed('tx-toctou'));
      let amountReads = 0;
      let rentReads = 0;
      const hostileInput = {
        payer: payer.address,
        spendPublicKey: keys.spendPublicKey,
        viewPublicKey: keys.viewPublicKey,
        asset: { kind: 'native' } as const,
        get amount(): bigint {
          amountReads++;
          return amountReads === 1 ? 2_000_000n : 100n;
        },
        get rentExemptMinimum(): bigint {
          rentReads++;
          return rentReads === 1 ? 1_000_000n : 0n;
        },
        lifetime: LIFETIME,
      };
      await buildStealthPaymentTx(hostileInput);
      expect(amountReads).toBe(1);
      expect(rentReads).toBe(1);
    });

    it('maps @solana/kit compileTransaction address collisions to SolanaStealthError INVALID_INPUT and blocks self-closing ATA', async () => {
      const payer = testWallet('payer-collision');
      const dest = testWallet('dest-collision');
      const mint = parseSolanaAddress(testWallet('mint-collision').address);
      const keys = deriveStealthKeysFromSeed(makeSeed('tx-collision'));

      expect(
        await errCodeAsync(() =>
          buildStealthPaymentTx({
            payer: payer.address,
            spendPublicKey: keys.spendPublicKey,
            viewPublicKey: keys.viewPublicKey,
            asset: { kind: 'native' },
            amount: 2_000_000n,
            rentExemptMinimum: 1_000_000n,
            memoProgram: payer.address,
            lifetime: LIFETIME,
          }),
        ),
      ).toBe('INVALID_INPUT');

      const stealthAddr = parseSolanaAddress(
        deriveStealthPaymentWithEphemeral(keys.spendPublicKey, keys.viewPublicKey, randomScalar(seededRng('s'))).stealthAddress,
      );
      const stealthAta = await findAssociatedTokenAddress(stealthAddr, mint, TOKEN_PROGRAM);
      expect(
        await errCodeAsync(() =>
          buildStealthSweepTx({
            stealthAddress: stealthAddr,
            destination: dest.address,
            feePayer: payer.address,
            asset: { kind: 'spl', mint, decimals: 6, tokenProgram: TOKEN_PROGRAM },
            amount: 100n,
            lifetime: LIFETIME,
            closeTokenAccount: true,
            rentDestination: stealthAta,
          }),
        ),
      ).toBe('INVALID_INPUT');
    });

    it('clones attached signature bytes in addSignature and ignores inherited prototype keys in isFullySigned', async () => {
      const payer = testWallet('payer-sigcopy');
      const keys = deriveStealthKeysFromSeed(makeSeed('sigcopy'));
      const built = await buildStealthPaymentTx({
        payer: payer.address,
        spendPublicKey: keys.spendPublicKey,
        viewPublicKey: keys.viewPublicKey,
        asset: { kind: 'native' },
        amount: 2_000_000n,
        rentExemptMinimum: 1_000_000n,
        lifetime: LIFETIME,
      });
      const sig = payer.sign(built.tx.messageBytes);
      const expectedHex = Buffer.from(sig).toString('hex');
      const signed = addSignature(built.tx, parseSolanaAddress(payer.address), sig);
      sig.fill(0);

      const attached = signed.transaction.signatures[parseSolanaAddress(payer.address)]!;
      expect(Buffer.from(attached).toString('hex')).toBe(expectedHex);
      expect(opensslVerify(attached, built.tx.messageBytes, base58.decode(payer.address))).toBe(true);

      const protoTrap = {
        ...built.tx,
        requiredSigners: ['toString' as unknown as ReturnType<typeof parseSolanaAddress>],
      };
      expect(isFullySigned(protoTrap)).toBe(false);
    });
  });

  describe('Scanner, RPC, and Adapter hardening (scan.ts, rpc.ts, adapter.ts)', () => {
    it('credits full SetAuthority(AccountOwner) token transfer in creditsFor and rejects bad fetchAnnouncements bounds upfront', async () => {
      const owner = testWallet('stealth-owner').address;
      const oldOwner = testWallet('previous-owner').address;
      const mint = testWallet('spl-mint').address;
      const ata = testWallet('ata').address;
      const rpcTx: RpcTransaction = {
        slot: 10n,
        signature: base58.encode(new Uint8Array(64).fill(3)),
        failed: false,
        accountKeys: [oldOwner, ata, MEMO_PROGRAM],
        instructions: [],
        preBalances: [1_000_000n, 2_000_000n, 1n],
        postBalances: [1_000_000n, 2_000_000n, 1n],
        preTokenBalances: [{ accountIndex: 1, mint, owner: oldOwner, amount: 5_000n }],
        postTokenBalances: [{ accountIndex: 1, mint, owner, amount: 5_000n }],
      };
      const credits = creditsFor(rpcTx, owner);
      expect(credits.tokens).toEqual([{ mint, tokenAccount: ata, amount: 5_000n }]);

      const rpc = new MockRpc({
        getSlot: () => 50,
      });
      for (const badOpts of [
        { fromSlot: -1n },
        { fromSlot: '0' as unknown as bigint },
        { fromSlot: 0n, toSlot: -1n },
        { fromSlot: 0n, maxPages: 0 },
        { fromSlot: 0n, maxPages: -5 },
        { fromSlot: 0n, maxPages: Number.POSITIVE_INFINITY },
        { fromSlot: 0n, maxPages: Number.NaN },
        { fromSlot: 0n, maxPages: 1.5 },
      ]) {
        const gen = fetchAnnouncements(rpc, badOpts);
        expect(await errCodeAsync(() => gen.next())).toBe('INVALID_INPUT');
      }
      expect(rpc.calls).toEqual([]);
    });

    it('rejects non-string opts.url in createHttpRpc and > U64_MAX in toU64 / tokenBalances', async () => {
      expect(
        errCode(() => createHttpRpc({ url: { toString: () => 'https://rpc.example' } as unknown as string })),
      ).toBe('INVALID_INPUT');
      expect(errCode(() => toU64(U64_MAX + 1n))).toBe('INVALID_RESPONSE');
      expect(errCode(() => toU64(-1n))).toBe('INVALID_RESPONSE');

      const rpc = new MockRpc({
        getTransaction: () => ({
          slot: 12,
          transaction: { message: { accountKeys: ['A'], instructions: [] } },
          meta: {
            err: null,
            preBalances: [0],
            postBalances: [0],
            preTokenBalances: [],
            postTokenBalances: [
              { accountIndex: 0, mint: 'M', owner: 'O', uiTokenAmount: { amount: (U64_MAX + 1n).toString() } },
            ],
          },
        }),
      });
      expect(await errCodeAsync(() => getTransaction(rpc, base58.encode(new Uint8Array(64).fill(9))))).toBe(
        'INVALID_RESPONSE',
      );
    });

    it('rejects non-bigint amounts and snapshots inv.asset once in adapter.buildPaymentRequest', async () => {
      const adapter = createSolanaAdapter({ cluster: 'devnet' });
      const keys = deriveStealthKeysFromSeed(makeSeed('adapter-sec'));
      const recipient = encodeMetaAddress('devnet', keys.spendPublicKey, keys.viewPublicKey);

      for (const badAmount of [Number.NaN, '100', 100, 1.5, true, -1n, 0n, U64_MAX + 1n]) {
        expect(
          errCode(() =>
            adapter.buildPaymentRequest({
              chainId: 'sol-devnet',
              recipient,
              asset: { kind: 'native' },
              amount: badAmount as unknown as bigint,
            }),
          ),
        ).toBe('INVALID_AMOUNT');
      }

      let assetReads = 0;
      const mint = testWallet('adapter-mint').address;
      const payer = testWallet('adapter-payer').address;
      const inv: SolanaInvoice = {
        chainId: 'sol-devnet',
        recipient,
        get asset(): SolanaAsset {
          assetReads++;
          return assetReads === 1
            ? { kind: 'native' }
            : { kind: 'spl', mint, decimals: 6, tokenProgram: TOKEN_PROGRAM };
        },
        amount: 2_000_000n,
      };
      const req = adapter.buildPaymentRequest(inv);
      expect(req.asset).toBe('native');
      const built = await req.build({ payer, rentExemptMinimum: 1_000_000n, lifetime: LIFETIME });
      expect(built.creditedAccount).toBe(built.stealthOwner);
      expect(assetReads).toBe(1);
    });
  });

  describe('seeded deterministic fuzz: corrupted keys, bounds, and creditsFor conservation', () => {
    it('1,000 deterministic seeded trials never leak root keys or throw raw JS errors', () => {
      const keys = deriveStealthKeysFromSeed(makeSeed('fuzz-root'));
      const owner = testWallet('fuzz-owner').address;
      const other = testWallet('fuzz-other').address;
      const mint = testWallet('fuzz-mint').address;
      const ata = testWallet('fuzz-ata').address;
      const rng = seededRng('solana-stealth-fuzz-20261221');

      for (let i = 0; i < 1000; i++) {
        const buf = new Uint8Array(40);
        rng.getRandomValues(buf);
        const mode = (buf[0] as number) % 4;
        if (mode === 0) {
          // Mutate SecretScalar bytes and test deriveSpendKey / scalarValue / signWithScalar fail safely
          const forged = new Uint8Array(buf.subarray(1, 33)) as unknown as Parameters<typeof deriveSpendKey>[0];
          if ((buf[33] as number) % 2 === 0) forged.fill(0);
          try {
            const p = deriveSpendKey(keys.spendSecret, forged);
            // If randomly valid in [1, L-1], p must strictly differ from keys.spendSecret
            expect(Buffer.from(p).equals(Buffer.from(keys.spendSecret))).toBe(false);
          } catch (e) {
            expect(e).toBeInstanceOf(SolanaStealthError);
          }
        } else if (mode === 1) {
          const val = (BigInt(buf[1] as number) << 64n) | BigInt(buf[2] as number);
          if (val > U64_MAX) {
            expect(errCode(() => toU64(val))).toBe('INVALID_RESPONSE');
          } else {
            expect(toU64(val)).toBe(val);
          }
        } else if (mode === 2) {
          // creditsFor conservation across ownership changes
          const preAmt = BigInt(((buf[1] as number) << 8) | (buf[2] as number));
          const postAmt = BigInt(((buf[3] as number) << 8) | (buf[4] as number));
          const sameOwner = ((buf[5] as number) & 1) === 1;
          const sameMint = ((buf[6] as number) & 1) === 1;
          const tx: RpcTransaction = {
            slot: BigInt(i),
            signature: base58.encode(new Uint8Array(64).fill((i % 250) + 1)),
            failed: false,
            accountKeys: [owner, ata],
            instructions: [],
            preBalances: [preAmt, 0n],
            postBalances: [postAmt, 0n],
            preTokenBalances: [
              { accountIndex: 1, mint: sameMint ? mint : `${mint}x`, owner: sameOwner ? owner : other, amount: preAmt },
            ],
            postTokenBalances: [{ accountIndex: 1, mint, owner, amount: postAmt }],
          };
          const res = creditsFor(tx, owner);
          const expectedLamports = postAmt > preAmt ? postAmt - preAmt : 0n;
          const baseline = sameOwner && sameMint ? preAmt : 0n;
          const expectedToken = postAmt > baseline ? postAmt - baseline : 0n;
          expect(res.lamports).toBe(expectedLamports);
          expect(res.tokens[0]?.amount ?? 0n).toBe(expectedToken);
        } else {
          // Hostile non-Uint8Array expected public key never throws raw TypeError
          const nonBytes = ((i & 1) === 0 ? new Array(32).fill(0) : 'not-bytes') as unknown as Uint8Array;
          const c = errCode(() => deriveSpendKey(keys.spendSecret, keys.viewSecret, nonBytes));
          expect(c === 'DERIVED_KEY_INVALID' || c === 'INVALID_SCALAR').toBe(true);
        }
      }
    });
  });

  describe('independent review follow-up hardening regressions', () => {
    it('snapshots opts.fromSlot once in fetchAnnouncements (scan.ts:93 TOCTOU)', async () => {
      let fromSlotReads = 0;
      const rpc = new MockRpc({
        getSignaturesForAddress: () => [{ signature: 'sig-slot-15', slot: 15, err: null }],
        getTransaction: () => null,
      });
      const opts = {
        get fromSlot(): bigint {
          fromSlotReads++;
          return fromSlotReads === 1 ? 10n : 100n;
        },
        toSlot: 20n,
      };
      const items: unknown[] = [];
      for await (const rec of fetchAnnouncements(rpc, opts)) items.push(rec);
      expect(items).toEqual([]);
      expect(fromSlotReads).toBe(1);
      expect(rpc.calls.map((c) => c.method)).toEqual(['getSignaturesForAddress', 'getTransaction']);
    });

    it('wipes hash256/hashToScalar/signWithScalar/deriveStealthPayment intermediates and snapshots parsePublicPoint', () => {
      const keys = deriveStealthKeysFromSeed(makeSeed('ss-zeroize-and-point'));
      let lenReads = 0;
      const buf = new Uint8Array(keys.spendPublicKey);
      const proxy = new Proxy(buf, {
        get(target, prop) {
          if (prop === 'length') {
            lenReads++;
            if (lenReads > 3) buf[0] = (buf[0] ?? 0) ^ 0xff;
          }
          const v: unknown = Reflect.get(target, prop, target);
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      const parsed = parsePublicPoint(proxy);
      expect(Buffer.from(parsed).equals(Buffer.from(keys.spendPublicKey))).toBe(true);

      const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');
      try {
        const preimageZeroWipes = (): number =>
          fillSpy.mock.calls.filter(
            (c, idx) => c[0] === 0 && (fillSpy.mock.instances[idx] as Uint8Array).length > 64,
          ).length;

        const before256 = preimageZeroWipes();
        hash256('view-tag', keys.spendPublicKey, keys.viewPublicKey);
        expect(preimageZeroWipes()).toBeGreaterThan(before256);

        const beforeScalar = preimageZeroWipes();
        hashToScalar('shared', keys.spendPublicKey, keys.viewPublicKey);
        expect(preimageZeroWipes()).toBeGreaterThan(beforeScalar);

        const beforeDerive = fillSpy.mock.calls.filter((c) => c[0] === 0).length;
        deriveStealthPayment(keys.spendPublicKey, keys.viewPublicKey, seededRng('z-ss'));
        expect(fillSpy.mock.calls.filter((c) => c[0] === 0).length).toBeGreaterThan(beforeDerive);

        const beforeSign = fillSpy.mock.calls.filter((c) => c[0] === 0).length;
        signWithScalar(keys.spendSecret, Uint8Array.of(1, 2, 3));
        expect(fillSpy.mock.calls.filter((c) => c[0] === 0).length).toBeGreaterThan(beforeSign);
      } finally {
        fillSpy.mockRestore();
      }
    });

    it('maps invalid payment.stealthAddress to INVALID_ADDRESS and clones signature before verifySignature in addSignature', async () => {
      const payer = testWallet('payer-stealth-bad');
      const keys = deriveStealthKeysFromSeed(makeSeed('ss-bad-payment'));
      const validPay = deriveStealthPayment(keys.spendPublicKey, keys.viewPublicKey, seededRng('p1'));

      expect(
        await errCodeAsync(() =>
          buildStealthPaymentTx({
            payer: payer.address,
            spendPublicKey: keys.spendPublicKey,
            viewPublicKey: keys.viewPublicKey,
            asset: { kind: 'native' },
            amount: 2_000_000n,
            rentExemptMinimum: 1_000_000n,
            lifetime: LIFETIME,
            payment: { ...validPay, stealthAddress: 'not-a-solana-address!' },
          }),
        ),
      ).toBe('INVALID_ADDRESS');

      const built = await buildStealthPaymentTx({
        payer: payer.address,
        spendPublicKey: keys.spendPublicKey,
        viewPublicKey: keys.viewPublicKey,
        asset: { kind: 'native' },
        amount: 2_000_000n,
        rentExemptMinimum: 1_000_000n,
        lifetime: LIFETIME,
      });
      const sigBytes = payer.sign(built.tx.messageBytes);
      const sigHex = Buffer.from(sigBytes).toString('hex');
      let lenReads = 0;
      const mutProxy = new Proxy(sigBytes, {
        get(target, prop) {
          if (prop === 'length') {
            lenReads++;
            if (lenReads > 2) sigBytes.fill(0);
          }
          const v: unknown = Reflect.get(target, prop, target);
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      const signed = addSignature(built.tx, parseSolanaAddress(payer.address), mutProxy);
      expect(Buffer.from(signed.transaction.signatures[parseSolanaAddress(payer.address)]!).toString('hex')).toBe(
        sigHex,
      );
    });
  });
});
