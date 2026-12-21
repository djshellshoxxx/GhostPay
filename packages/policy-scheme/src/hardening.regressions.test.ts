import * as fc from 'fast-check';
import { GhostPayCryptoError, parseCompressedPoint, secretScalarFromBytes } from '@ghostpay/core-crypto';
import { encodeFunctionData } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  PolicySchemeError,
  ZERO_ADDRESS,
  ZERO_HASH,
  buildLimitsTree,
  buildPolicyPaymentTx,
  buildPolicyRecord,
  buildProposeDestinationTypedData,
  buildWithdrawTypedData,
  checkScheme2Announcement,
  computePolicyHash,
  consumeWindow,
  decodePolicyPaymentCalldata,
  encodeCancelWithdraw,
  encodeProposeDestination,
  encodeRequestWithdraw,
  getLimitProof,
  ghostPayPolicyRouterAbi,
  limitLeafHash,
  noLimitsProof,
  parsePolicyRecord,
  policyCoversToken,
  policyDomainSeparator,
  signPolicyTypedData,
  verifyLimitProof,
  windowHeadroom,
  type Address,
  type Hex,
  type LimitProof,
  type PolicyRecord,
  type PolicyTypedData,
  type TokenLimit,
  type TokenLimitProof,
} from './index.js';
import { hexBytes, vectors, type VectorAccount } from './fixtures.testutil.js';

const dep = { factory: vectors.deployment.factory, implementation: vectors.deployment.implementation };
const A = vectors.accounts[0] as VectorAccount;
const B = vectors.accounts[1] as VectorAccount;
const USDC: Address = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const DEST: Address = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const H1: Hex = `0x${'11'.repeat(32)}`;

function code(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (e) {
    if (e instanceof PolicySchemeError) return e.code;
    if (e instanceof GhostPayCryptoError) return `crypto:${e.code}`;
    return `NON_TYPED:${e instanceof Error ? e.constructor.name : typeof e}`;
  }
}

async function acode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'NO_THROW';
  } catch (e) {
    if (e instanceof PolicySchemeError) return e.code;
    if (e instanceof GhostPayCryptoError) return `crypto:${e.code}`;
    return `NON_TYPED:${e instanceof Error ? e.constructor.name : typeof e}`;
  }
}

describe('policy-scheme sparse, TOCTOU, domain, and rollover hardening regressions', () => {
  it('limits.ts: rejects sparse limits arrays, snapshots TokenLimit getters once, and guards getLimitProof/verifyLimitProof inputs', () => {
    const sparseLimits = new Array<TokenLimit>(2);
    sparseLimits[0] = { token: USDC, limit: 100n, windowSeconds: 60n };
    expect(code(() => buildLimitsTree(sparseLimits))).toBe('INVALID_LIMIT');

    let limitReads = 0;
    const toctouLimit: TokenLimit = {
      token: USDC,
      windowSeconds: 60n,
      get limit(): bigint {
        limitReads++;
        return limitReads === 1 ? 100n : 1n;
      },
    };
    const leaf = limitLeafHash(toctouLimit);
    expect(limitReads).toBe(1);
    expect(leaf).toBe(limitLeafHash({ token: USDC, limit: 100n, windowSeconds: 60n }));

    expect(code(() => getLimitProof(null as never, USDC))).toBe('INVALID_PROOF');
    const t = buildLimitsTree([{ token: USDC, limit: 100n, windowSeconds: 60n }]);
    expect(code(() => getLimitProof({ ...t, leaves: 'bad' as never }, USDC))).toBe('INVALID_PROOF');

    const sparseProof = new Array<Hex>(1);
    expect(code(() => verifyLimitProof(t.root, t.root, sparseProof))).toBe('INVALID_HEX');
  });

  it('record.ts: rejects sparse limits arrays, fails closed inside policyCoversToken on poisoned tree objects, and reads metaAddress once', () => {
    const tree = buildLimitsTree([{ token: USDC, limit: 100n, windowSeconds: 60n }]);
    const policy = { destination: DEST, delaySeconds: 3600n, limitsRoot: tree.root };
    const sparse = new Array<TokenLimit>(2);
    sparse[0] = { token: USDC, limit: 100n, windowSeconds: 60n };
    expect(code(() => buildPolicyRecord({ metaAddress: A.metaAddress, policy, limits: sparse }))).toBe('INVALID_INPUT');

    const poisonedRecord = {
      policy,
      tree: {
        root: tree.root,
        leaves: {
          find: () => {
            throw new Error('poisoned find');
          },
        },
      },
    } as unknown as Pick<PolicyRecord, 'policy' | 'tree'>;
    expect(policyCoversToken(poisonedRecord, USDC)).toBe(false);

    // buildPolicyRecord with wrong policyHash just to inspect single-read metaAddress getter before fail
    const policyHash = computePolicyHash({ destination: DEST, delaySeconds: 3600n, limitsRoot: ZERO_HASH });
    let metaReads = 0;
    const rawRec = {
      format: 'ghostpay-policy-record',
      version: 1,
      schemeId: '0x47500002',
      get metaAddress(): string {
        metaReads++;
        return metaReads === 1 ? A.metaAddress : 'corrupted';
      },
      policyHash,
      policy: { destination: DEST, delaySeconds: '3600', limitsRoot: ZERO_HASH },
      limits: [],
    };
    // metaAddress is read once before meta-address check; assemble still gets the validated snapshot
    expect(() => parsePolicyRecord(rawRec)).toThrow(PolicySchemeError);
    expect(metaReads).toBe(1);
  });

  it('eip712.ts: rejects undefined limit cleanly, snapshots LimitProof once, rejects altered structHash/extra message fields, and validates policyDomainSeparator', async () => {
    const tree = buildLimitsTree([{ token: ZERO_ADDRESS, limit: 100n, windowSeconds: 60n }]);
    const proof = getLimitProof(tree, ZERO_ADDRESS);
    const base = {
      chainId: 1,
      account: A.accountAddress,
      token: ZERO_ADDRESS,
      amount: 5n,
      deadline: 10n,
      nonce: 1n,
      limit: { limitsRoot: tree.root, proof },
    };

    expect(code(() => buildWithdrawTypedData({ ...base, limit: undefined as never }))).toBe('INVALID_INPUT');

    let lpReads = 0;
    const getterProof: TokenLimitProof = {
      get limit(): bigint {
        lpReads++;
        return 100n;
      },
      get windowSeconds(): bigint {
        return 60n;
      },
      get leaf(): Hex {
        return proof.leaf;
      },
      get proof(): readonly Hex[] {
        return proof.proof;
      },
    };
    buildWithdrawTypedData({ ...base, limit: { limitsRoot: tree.root, proof: getterProof } });
    expect(lpReads).toBe(1);

    const owner = secretScalarFromBytes(hexBytes(A.ownerPrivateKey));
    const td = buildWithdrawTypedData(base);
    expect(await acode(() => signPolicyTypedData({ ...td, structHash: H1 }, owner))).toBe('SIGNING_FAILED');
    expect(
      await acode(() =>
        signPolicyTypedData({ ...td, message: { ...td.message, extra: 42n } } as unknown as PolicyTypedData<'Withdraw', typeof td.message>, owner),
      ),
    ).toBe('SIGNING_FAILED');

    expect(code(() => policyDomainSeparator({ name: 'GhostPayPolicyAccount', version: '1', chainId: 1.5, verifyingContract: A.accountAddress }))).toBe('INVALID_INPUT');
    expect(code(() => policyDomainSeparator({ name: 'GhostPayPolicyAccount', version: '1', chainId: 1, verifyingContract: ZERO_ADDRESS }))).toBe('INVALID_ADDRESS');
  });

  it('calldata.ts: validates verifyingContract, sparse proofs, LimitProof snapshots, and proposeDestination fields', async () => {
    const owner = secretScalarFromBytes(hexBytes(A.ownerPrivateKey));
    const tree = buildLimitsTree([{ token: ZERO_ADDRESS, limit: 100n, windowSeconds: 60n }]);
    const lp = getLimitProof(tree, ZERO_ADDRESS);
    const td = buildWithdrawTypedData({
      chainId: 1,
      account: A.accountAddress,
      token: ZERO_ADDRESS,
      amount: 5n,
      deadline: 10n,
      nonce: 1n,
      limit: { limitsRoot: tree.root, proof: lp },
    });
    const sig = await signPolicyTypedData(td, owner);

    const sparseProof = new Array<Hex>(1);
    expect(code(() => encodeRequestWithdraw(td, { ...lp, proof: sparseProof }, sig))).toBe('INVALID_HEX');
    expect(code(() => encodeRequestWithdraw({ ...td, domain: { ...td.domain, verifyingContract: ZERO_ADDRESS } }, lp, sig))).toBe('INVALID_ADDRESS');

    let calldataLimitReads = 0;
    const toctouLp: LimitProof = {
      get limit(): bigint {
        calldataLimitReads++;
        return 100n;
      },
      windowSeconds: 60n,
      proof: lp.proof,
    };
    encodeRequestWithdraw(td, toctouLp, sig);
    expect(calldataLimitReads).toBe(1);

    const propTd = buildProposeDestinationTypedData({ chainId: 1, account: A.accountAddress, newDestination: DEST, deadline: 10n, nonce: 1n });
    expect(code(() => encodeProposeDestination({ ...propTd, domain: { ...propTd.domain, verifyingContract: ZERO_ADDRESS } }, sig))).toBe('INVALID_ADDRESS');
  });

  it('router.ts: snapshots inputs against getter TOCTOU, validates input.now, and rejects zero maxBufferWei / zero policy.owner in decodePolicyPaymentCalldata', () => {
    const eph = parseCompressedPoint(hexBytes(A.ephemeralPublicKey));
    const payment = {
      ownerAddress: A.ownerAddress,
      accountAddress: A.accountAddress,
      policyHash: A.policyHash,
      ephemeralPublicKey: eph,
      viewTag: hexBytes(A.viewTag),
      metadataPrefix: '0x07' as Hex,
    };
    let grossReads = 0;
    const res = buildPolicyPaymentTx({
      router: DEST,
      feeRecipient: B.ownerAddress,
      deployment: dep,
      payment,
      token: 'native',
      get gross(): bigint {
        grossReads++;
        return 10_000n;
      },
      deadline: 1_000n,
    });
    expect(res.net).toBeLessThan(10_000n);
    expect(grossReads).toBe(1);

    expect(
      code(() =>
        buildPolicyPaymentTx({
          router: DEST,
          feeRecipient: B.ownerAddress,
          deployment: dep,
          payment,
          token: 'native',
          gross: 10_000n,
          deadline: 1_000n,
          now: -1n,
        }),
      ),
    ).toBe('INVALID_INPUT');

    const fakeZeroOwnerCalldata = encodeFunctionData({
      abi: ghostPayPolicyRouterAbi,
      functionName: 'payNative',
      args: [DEST, { owner: ZERO_ADDRESS, policyHash: A.policyHash }, 1n, 1_000n, A.ephemeralPublicKey, `0x07${'0'.repeat(62)}` as Hex],
    });
    expect(code(() => decodePolicyPaymentCalldata(fakeZeroOwnerCalldata, dep))).toBe('INVALID_INPUT');

    const validBuf = buildPolicyPaymentTx({
      router: DEST,
      feeRecipient: B.ownerAddress,
      deployment: dep,
      payment,
      token: USDC,
      gross: 10_000n,
      deadline: 1_000n,
      buffer: { bufferWei: 500n, maxBufferWei: 1_000n },
    });
    const decodedValid = decodePolicyPaymentCalldata(validBuf.tx.data, dep);
    expect(decodedValid.method).toBe('payERC20WithBuffer');

    const fakeZeroMaxBufCalldata = encodeFunctionData({
      abi: ghostPayPolicyRouterAbi,
      functionName: 'payERC20WithBuffer',
      args: [
        USDC,
        A.accountAddress,
        { owner: A.ownerAddress, policyHash: A.policyHash },
        10_000n,
        1n,
        1_000n,
        0n,
        A.ephemeralPublicKey,
        decodedValid.metadata,
      ],
    });
    expect(code(() => decodePolicyPaymentCalldata(fakeZeroMaxBufCalldata, dep))).toBe('INVALID_INPUT');
  });

  it('window.ts & derive.ts: fail closed on backward bucket rollover, null announcement objects, and sparse policyHashes arrays', () => {
    expect(
      code(() => windowHeadroom({ window: 60n, bucket: 10n, current: 50n, previous: 0n }, { limit: 100n, windowSeconds: 60n }, 5n * 60n)),
    ).toBe('INVALID_INPUT');

    const view = secretScalarFromBytes(hexBytes(A.viewingPrivateKey));
    const spend = parseCompressedPoint(hexBytes(A.spendingPublicKey));
    expect(checkScheme2Announcement(null as never, view, spend, [A.policyHash], dep)).toEqual({ matches: false });

    const sparseHashes = new Array<Hex>(1);
    expect(code(() => checkScheme2Announcement({ stealthAddress: A.accountAddress, ephemeralPublicKey: A.ephemeralPublicKey, metadata: A.viewTag }, view, spend, sparseHashes, dep))).toBe('INVALID_HEX');
  });

  it('1,000 deterministic fast-check fuzz runs throw only typed PolicySchemeError/GhostPayCryptoError on hostile inputs', async () => {
    const owner = secretScalarFromBytes(hexBytes(A.ownerPrivateKey));
    const view = secretScalarFromBytes(hexBytes(A.viewingPrivateKey));
    const spend = parseCompressedPoint(hexBytes(A.spendingPublicKey));

    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 140 }), fc.bigInt(), fc.bigInt(), async (s, a, b) => {
        for (const fn of [
          () => parsePolicyRecord(s),
          () => verifyLimitProof(s as Hex, H1, [s as Hex]),
          () => decodePolicyPaymentCalldata(s as Hex, dep),
          () => checkScheme2Announcement(s as never, view, spend, [A.policyHash], dep),
          () => windowHeadroom({ window: 60n, bucket: 10n, current: a, previous: b }, { limit: 100n, windowSeconds: 60n }, a),
          () => encodeRequestWithdraw(null as never, noLimitsProof(), '0x'),
          () => noLimitsProof(),
        ]) {
          try {
            fn();
          } catch (e) {
            expect(e instanceof PolicySchemeError || e instanceof GhostPayCryptoError).toBe(true);
          }
        }
        try {
          await signPolicyTypedData(s as never, owner);
        } catch (e) {
          expect(e instanceof PolicySchemeError || e instanceof GhostPayCryptoError).toBe(true);
        }
      }),
      { seed: 0x504f4c31, numRuns: 1000 },
    );
  });

  it('review M-1..M-5 & L-1..L-6: defeats comma-key/prototype bypass, single-read Proxy TOCTOU, Proxy length traps, null inputs, and boosts full branch coverage', async () => {
    const owner = secretScalarFromBytes(hexBytes(A.ownerPrivateKey));
    const view = secretScalarFromBytes(hexBytes(A.viewingPrivateKey));
    const spend = parseCompressedPoint(hexBytes(A.spendingPublicKey));
    const eph = parseCompressedPoint(hexBytes(A.ephemeralPublicKey));
    const tree = buildLimitsTree([
      { token: ZERO_ADDRESS, limit: 100n, windowSeconds: 60n },
      { token: USDC, limit: 200n, windowSeconds: 120n },
    ]);
    const lp = getLimitProof(tree, ZERO_ADDRESS);
    const td = buildWithdrawTypedData({
      chainId: 1,
      account: A.accountAddress,
      token: ZERO_ADDRESS,
      amount: 5n,
      deadline: 10n,
      nonce: 1n,
      limit: { limitsRoot: tree.root, proof: lp },
    });

    // M-1: Comma-containing own keys + prototype inheritance must be rejected by rebuildPolicyDigest
    const protoDomain = Object.assign(Object.create(td.domain) as object, {
      'chainId,name': 1,
      'verifyingContract,version': 'x',
    });
    const protoMsg = Object.assign(Object.create(td.message) as object, {
      'amount,deadline': 1,
      'limitLeafHash,nonce,token': 2,
    });
    expect(
      await acode(() =>
        signPolicyTypedData({ ...td, domain: protoDomain as never, message: protoMsg as never }, owner),
      ),
    ).toBe('SIGNING_FAILED');
    expect(
      await acode(() =>
        signPolicyTypedData({ ...td, domain: Object.assign(Object.create(td.domain) as object, { 'chainId,name,verifyingContract,version': 1 }) as never }, owner),
      ),
    ).toBe('SIGNING_FAILED');

    // M-2 & L-3: buildPolicyPaymentTx snapshots input.payment & input.deployment once and rejects null deployment
    const paymentA = {
      ownerAddress: A.ownerAddress,
      accountAddress: A.accountAddress,
      policyHash: A.policyHash,
      ephemeralPublicKey: eph,
      viewTag: hexBytes(A.viewTag),
    };
    let paymentReads = 0;
    const paid = buildPolicyPaymentTx({
      router: DEST,
      feeRecipient: B.ownerAddress,
      deployment: dep,
      get payment() {
        paymentReads++;
        if (paymentReads > 1) return null as never;
        return paymentA;
      },
      token: 'native',
      gross: 10_000n,
      deadline: 1_000n,
    });
    expect(paid.method).toBe('payNative');
    expect(paymentReads).toBe(1);

    expect(
      code(() =>
        buildPolicyPaymentTx({
          router: DEST,
          feeRecipient: B.ownerAddress,
          deployment: null as never,
          payment: paymentA,
          token: 'native',
          gross: 10_000n,
          deadline: 1_000n,
        }),
      ),
    ).toBe('INVALID_INPUT');

    // L-2 & extra decodePolicyPaymentCalldata error paths
    expect(code(() => decodePolicyPaymentCalldata(paid.tx.data, null as never))).toBe('INVALID_INPUT');

    // M-3: windowHeadroom & consumeWindow snapshot leaf/state once (no division-by-zero RangeError or TypeError on Proxy getter flips)
    let winFlip = 0;
    const proxyLeaf = {
      limit: 100n,
      get windowSeconds(): bigint {
        winFlip++;
        return winFlip === 1 ? 60n : 0n;
      },
    };
    expect(windowHeadroom({ window: 0n, bucket: 0n, current: 0n, previous: 0n }, proxyLeaf, 60n)).toBe(100n);
    winFlip = 0;
    expect(consumeWindow({ window: 0n, bucket: 0n, current: 0n, previous: 0n }, proxyLeaf, 10n, 60n).current).toBe(10n);
    expect(code(() => windowHeadroom(null as never, { limit: 100n, windowSeconds: 60n }, 10n))).toBe('INVALID_INPUT');
    expect(code(() => windowHeadroom({ window: 60n, bucket: 0n, current: 0n, previous: 0n }, null as never, 10n))).toBe('INVALID_LIMIT');

    // M-4 & L-6: Proxy array length flip on limits cannot trigger RangeError or bypass MAX_LIMITS, nor policyCoversToken getter throw
    const flippingLimits = new Proxy<TokenLimit[]>(
      [{ token: USDC, limit: 100n, windowSeconds: 60n }],
      {
        get(target, prop, receiver): unknown {
          if (prop === 'length') return 65;
          return Reflect.get(target, prop, receiver);
        },
      },
    );
    expect(code(() => buildLimitsTree(flippingLimits))).toBe('INVALID_LIMIT');
    expect(
      code(() =>
        buildPolicyRecord({
          metaAddress: A.metaAddress,
          policy: null as never,
          limits: [{ token: USDC, limit: 100n, windowSeconds: 60n }],
        }),
      ),
    ).toBe('INVALID_POLICY');

    let policyGetterReads = 0;
    expect(
      code(() =>
        policyCoversToken(
          {
            get policy() {
              policyGetterReads++;
              return policyGetterReads > 1 ? (null as never) : { destination: DEST, delaySeconds: 3600n, limitsRoot: tree.root };
            },
            tree,
          },
          USDC,
        ),
      ),
    ).toBe('NO_THROW');

    // M-5 & L-1 & branch coverage: getLimitProof / buildWithdrawTypedData / encodeRequestWithdraw / encodeProposeDestination / sigHex / derive
    let limitWrapperReads = 0;
    const oneShotWithdraw = buildWithdrawTypedData({
      chainId: 1,
      account: A.accountAddress,
      token: ZERO_ADDRESS,
      amount: 5n,
      deadline: 10n,
      nonce: 1n,
      get limit() {
        limitWrapperReads++;
        if (limitWrapperReads > 1) return null as never;
        return { limitsRoot: tree.root, proof: lp };
      },
    });
    expect(oneShotWithdraw.digest).toBe(td.digest);
    expect(limitWrapperReads).toBe(1);

    const sig = await signPolicyTypedData(td, owner);
    expect(code(() => encodeRequestWithdraw(td, lp, null as never))).toBe('INVALID_HEX');
    expect(code(() => encodeCancelWithdraw(A.accountAddress, H1, undefined as never))).toBe('INVALID_HEX');
    expect(code(() => encodeRequestWithdraw(null as never, lp, sig))).toBe('INVALID_INPUT');
    expect(code(() => encodeRequestWithdraw({ ...td, message: { ...td.message, token: A.accountAddress } }, lp, sig))).toBe('INVALID_INPUT');
    expect(code(() => encodeRequestWithdraw({ ...td, message: { ...td.message, amount: 0n } }, lp, sig))).toBe('INVALID_INPUT');
    expect(() => encodeRequestWithdraw(td, { ...lp, windowSeconds: lp.windowSeconds + 1n }, '0x')).toThrow(/limitLeafHash/);
    const propTd = buildProposeDestinationTypedData({ chainId: 1, account: A.accountAddress, newDestination: DEST, deadline: 10n, nonce: 1n });
    expect(code(() => encodeProposeDestination(null as never, sig))).toBe('INVALID_INPUT');
    expect(code(() => encodeProposeDestination({ ...propTd, message: { ...propTd.message, newDestination: A.accountAddress } }, sig))).toBe('INVALID_INPUT');

    expect(code(() => policyDomainSeparator(null as never))).toBe('INVALID_INPUT');
    expect(code(() => policyDomainSeparator({ name: 'GhostPayPolicyAccount', version: '1', chainId: 0n as never, verifyingContract: A.accountAddress }))).toBe('INVALID_INPUT');
    expect(policyDomainSeparator({ name: 'GhostPayPolicyAccount', version: '1', chainId: 1n as never, verifyingContract: A.accountAddress })).toBe(td.domain && policyDomainSeparator(td.domain));
    expect(code(() => buildWithdrawTypedData(null as never))).toBe('INVALID_INPUT');
    expect(code(() => buildWithdrawTypedData({ ...oneShotWithdraw, chainId: 1, account: A.accountAddress, token: ZERO_ADDRESS, amount: 5n, deadline: 10n, nonce: 1n, limit: { limitsRoot: tree.root, proof: null as never } }))).toBe('INVALID_PROOF');

    expect(code(() => limitLeafHash(null as never))).toBe('INVALID_LIMIT');
    expect(code(() => getLimitProof({ ...tree, tree: [H1, null as never, H1] }, USDC))).toBe('INVALID_PROOF');
    expect(code(() => verifyLimitProof(tree.root, tree.root, null as never))).toBe('INVALID_HEX');

    // L-4 & L-5: derive null deployment and mutating announcement getter never throws untyped error
    expect(code(() => checkScheme2Announcement({ stealthAddress: A.accountAddress, ephemeralPublicKey: A.ephemeralPublicKey, metadata: A.viewTag }, view, spend, [A.policyHash], null as never))).toBe('INVALID_ADDRESS');
    let annReads = 0;
    const hostileAnn = {
      get stealthAddress(): Address {
        annReads++;
        return annReads === 1 ? A.accountAddress : ('not-an-addr' as Address);
      },
      get ephemeralPublicKey(): Hex {
        return A.ephemeralPublicKey;
      },
      get metadata(): Hex {
        return A.viewTag;
      },
    };
    expect(checkScheme2Announcement(hostileAnn, view, spend, [A.policyHash], dep).matches).toBe(true);
    expect(annReads).toBe(1);

    // Extra coverage for buildPolicyPaymentTx null/buffer/now and router metadata failures
    expect(code(() => buildPolicyPaymentTx(null as never))).toBe('INVALID_INPUT');
    expect(
      code(() =>
        buildPolicyPaymentTx({
          router: DEST,
          feeRecipient: B.ownerAddress,
          deployment: dep,
          payment: paymentA,
          token: USDC,
          gross: 10_000n,
          deadline: 1_000n,
          buffer: null as never,
        }),
      ),
    ).toBe('INVALID_INPUT');
    const badMetaNative = encodeFunctionData({
      abi: ghostPayPolicyRouterAbi,
      functionName: 'payNative',
      args: [A.accountAddress, { owner: A.ownerAddress, policyHash: A.policyHash }, 1n, 1_000n, A.ephemeralPublicKey, '0x12'],
    });
    expect(code(() => decodePolicyPaymentCalldata(badMetaNative, dep))).toBe('INVALID_INPUT');
    const badTokenMeta = encodeFunctionData({
      abi: ghostPayPolicyRouterAbi,
      functionName: 'payERC20',
      args: [DEST, A.accountAddress, { owner: A.ownerAddress, policyHash: A.policyHash }, 10_000n, 1n, 1_000n, A.ephemeralPublicKey, `0x07${USDC.slice(2).toLowerCase()}${'0'.repeat(24)}`],
    });
    expect(code(() => decodePolicyPaymentCalldata(badTokenMeta, dep))).toBe('INVALID_INPUT');

    // Direct uncovered negative branches for >= 95% statement coverage across all modules
    expect(code(() => windowHeadroom({ window: -1n, bucket: 0n, current: 0n, previous: 0n }, { limit: 100n, windowSeconds: 60n }, 10n))).toBe('INVALID_INPUT');
    expect(code(() => windowHeadroom({ window: 60n, bucket: 0n, current: -1n, previous: 0n }, { limit: 100n, windowSeconds: 60n }, 10n))).toBe('INVALID_INPUT');
    expect(code(() => windowHeadroom({ window: 60n, bucket: 0n, current: 0n, previous: 0n }, { limit: 0n, windowSeconds: 60n }, 10n))).toBe('INVALID_LIMIT');
    expect(code(() => windowHeadroom({ window: 60n, bucket: 0n, current: 0n, previous: 0n }, { limit: 100n, windowSeconds: 0n }, 10n))).toBe('INVALID_LIMIT');

    expect(code(() => buildPolicyRecord(null as never))).toBe('INVALID_INPUT');
    expect(code(() => policyCoversToken(null as never, USDC))).toBe('INVALID_INPUT');
    expect(code(() => policyCoversToken({ policy: null as never, tree }, USDC))).toBe('INVALID_INPUT');
    expect(policyCoversToken({ policy: { destination: DEST, delaySeconds: 3600n, limitsRoot: tree.root }, tree: { ...tree, leaves: new Array(1) } }, USDC)).toBe(false);
    expect(policyCoversToken({ policy: { destination: DEST, delaySeconds: 3600n, limitsRoot: tree.root }, tree: { ...tree, leaves: [null as never] } }, USDC)).toBe(false);

    expect(code(() => getLimitProof({ ...tree, leaves: new Array(1) }, USDC))).toBe('INVALID_PROOF');
    expect(code(() => getLimitProof({ ...tree, leaves: [null as never] }, USDC))).toBe('INVALID_PROOF');

    const nlTd = buildWithdrawTypedData({ chainId: 1, account: A.accountAddress, token: ZERO_ADDRESS, amount: 5n, deadline: 10n, nonce: 9n, limit: null });
    expect(code(() => encodeRequestWithdraw(nlTd, { limit: -1n, windowSeconds: 0n, proof: [] }, sig))).toBe('INVALID_LIMIT');
    expect(code(() => encodeRequestWithdraw(nlTd, { limit: 0n, windowSeconds: -1n, proof: [] }, sig))).toBe('INVALID_LIMIT');
    expect(code(() => encodeRequestWithdraw(nlTd, { limit: 0n, windowSeconds: 0n, proof: 'bad' as never }, sig))).toBe('INVALID_HEX');

    expect(
      code(() =>
        buildWithdrawTypedData({
          chainId: 1,
          account: A.accountAddress,
          token: ZERO_ADDRESS,
          amount: 5n,
          deadline: 10n,
          nonce: 1n,
          limit: { limitsRoot: tree.root, proof: { ...lp, limit: 100n, windowSeconds: 0n } },
        }),
      ),
    ).toBe('INVALID_PROOF');

    expect(
      code(() =>
        buildPolicyPaymentTx({
          router: DEST,
          feeRecipient: B.ownerAddress,
          deployment: dep,
          payment: null as never,
          token: 'native',
          gross: 10_000n,
          deadline: 1_000n,
        }),
      ),
    ).toBe('INVALID_INPUT');
    const mismatchedGrossMeta = buildPolicyPaymentTx({
      router: DEST,
      feeRecipient: B.ownerAddress,
      deployment: dep,
      payment: paymentA,
      token: USDC,
      gross: 20_000n,
      deadline: 1_000n,
    });
    const forgedGrossCall = encodeFunctionData({
      abi: ghostPayPolicyRouterAbi,
      functionName: 'payERC20',
      args: [USDC, A.accountAddress, { owner: A.ownerAddress, policyHash: A.policyHash }, 10_000n, 1n, 1_000n, A.ephemeralPublicKey, mismatchedGrossMeta.metadata],
    });
    expect(code(() => decodePolicyPaymentCalldata(forgedGrossCall, dep))).toBe('INVALID_INPUT');
    const highMinNetCall = encodeFunctionData({
      abi: ghostPayPolicyRouterAbi,
      functionName: 'payNative',
      args: [A.accountAddress, { owner: A.ownerAddress, policyHash: A.policyHash }, 50_000n, 1_000n, A.ephemeralPublicKey, paid.metadata],
    });
    expect(code(() => decodePolicyPaymentCalldata(highMinNetCall, dep))).toBe('INVALID_INPUT');
  });
});
