import { describe, expect, it } from 'vitest';
import {
  ACCOUNT,
  BASE_SEPOLIA,
  DIGEST,
  SELLER,
  SEPOLIA,
  SEPOLIA_USDC,
  TX,
  resolution,
  validAttempt,
  validRecord,
  without,
} from './activity/testkit.testutil';
import { finalityKey, type ActivityDirection, type ActivityStatus } from './activity';
import {
  LOCKED_SCOPE_KEY,
  applyActivitySnapshot,
  beginActivityLoad,
  buildActivitySnapshot,
  createActivityState,
  createLockedActivityState,
  loadActivityIntoState,
  lockActivityState,
  parseAdapterScope,
  queryActivityState,
  switchActivityScope,
  type ActivityAdapterQuery,
} from './activityAdapter';

const OTHER_SELLER = 'fe'.repeat(32);
const OTHER_ACCOUNT = `0x${'ef'.repeat(20)}`;
const TX_2 = `0x${'aa'.repeat(32)}`;
const TX_3 = `0x${'bb'.repeat(32)}`;
const ATTEMPT_2_ID = '223e4567-e89b-12d3-a456-426614174000';
const ATTEMPT_3_ID = '323e4567-e89b-12d3-a456-426614174000';

describe('parseAdapterScope', () => {
  it('accepts single chainId or chainIds and normalizes identifiers', () => {
    const single = parseAdapterScope({
      sellerKeyId: SELLER.toUpperCase(),
      account: ACCOUNT.toUpperCase(),
      chainId: SEPOLIA,
    });
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.scope.sellerKeyId).toBe(SELLER);
      expect(single.scope.account).toBe(ACCOUNT);
      expect(single.scope.chainIds).toEqual([SEPOLIA]);
    }

    const multi = parseAdapterScope({
      account: ACCOUNT,
      chainId: BASE_SEPOLIA,
      chainIds: [SEPOLIA, BASE_SEPOLIA],
    });
    expect(multi.ok).toBe(true);
    if (multi.ok) {
      expect(multi.scope.chainIds).toEqual([BASE_SEPOLIA, SEPOLIA]);
    }
  });

  it('fails closed on missing owner, invalid chainId, non-object, or throwing getter', () => {
    expect(parseAdapterScope(null)).toEqual({ ok: false, reason: 'not-an-object' });
    expect(parseAdapterScope([])).toEqual({ ok: false, reason: 'not-an-object' });
    expect(parseAdapterScope({ chainId: SEPOLIA })).toEqual({ ok: false, reason: 'no-owner' });
    expect(parseAdapterScope({ account: ACCOUNT })).toEqual({ ok: false, reason: 'invalid-chain-ids' });
    expect(parseAdapterScope({ account: ACCOUNT, chainId: 0 })).toEqual({ ok: false, reason: 'invalid-chain-ids' });
    expect(parseAdapterScope({ account: ACCOUNT, chainId: 1.5 })).toEqual({ ok: false, reason: 'invalid-chain-ids' });
    expect(parseAdapterScope({ account: ACCOUNT, chainIds: 'bad' as unknown as number[] })).toEqual({
      ok: false,
      reason: 'invalid-chain-ids',
    });
    expect(parseAdapterScope({ account: 'not-an-address', chainId: SEPOLIA })).toEqual({
      ok: false,
      reason: 'invalid-account',
    });
    expect(parseAdapterScope({ sellerKeyId: 'short', chainId: SEPOLIA })).toEqual({
      ok: false,
      reason: 'invalid-seller-key',
    });

    const hostile = {};
    Object.defineProperty(hostile, 'account', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(parseAdapterScope(hostile)).toEqual({ ok: false, reason: 'unreadable' });
  });
});

describe('buildActivitySnapshot: incoming + outgoing merging & validation diagnostics', () => {
  it('merges incoming reconciliation records and outgoing wallet attempts with resolutions', () => {
    const incoming = validRecord({
      transactionHash: TX,
      blockTimestamp: '1700000100',
      invoiceDigest: DIGEST,
    });
    const outgoing = validAttempt({
      id: ATTEMPT_2_ID,
      hash: TX_2,
      createdAt: 1_700_000_200_000,
    });
    const resolutions = new Map([[ATTEMPT_2_ID, resolution('confirmed')]]);

    const built = buildActivitySnapshot({
      scope: { sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA, generation: 1 },
      incomingRecords: [incoming],
      outgoingAttempts: [outgoing],
      attemptResolutions: resolutions,
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.snapshot.rows).toHaveLength(2);
    expect(built.diagnostics.incomingAccepted).toBe(1);
    expect(built.diagnostics.outgoingAccepted).toBe(1);
    expect(built.diagnostics.totalRejected).toBe(0);

    const incomingRow = built.snapshot.rows.find((r) => r.direction === 'incoming');
    const outgoingRow = built.snapshot.rows.find((r) => r.direction === 'outgoing');
    expect(incomingRow).toBeDefined();
    expect(outgoingRow).toBeDefined();
    expect(incomingRow?.id).toBe(`in:${incoming.id}`);
    expect(incomingRow?.status).toBe('observed');
    expect(incomingRow?.amount.kind).toBe('exact');
    expect(incomingRow?.fee).toEqual({ kind: 'not-applicable' });
    expect(incomingRow?.privacyMode).toBe('stealth');
    expect(incomingRow?.invoiceRef).toBe(DIGEST);

    expect(outgoingRow?.id).toBe(`out:${ATTEMPT_2_ID}`);
    expect(outgoingRow?.status).toBe('confirmed');
    expect(outgoingRow?.amount).toEqual({ kind: 'unknown' });
    expect(outgoingRow?.fee).toEqual({ kind: 'not-recorded' });
    expect(outgoingRow?.privacyMode).toBe('unknown');
    expect(outgoingRow?.time).toEqual({ kind: 'recorded', ms: 1_700_000_200_000 });
  });

  it('tracks corrupt records separately from out-of-scope records without dropping valid ones', () => {
    const goodIn = validRecord({ transactionHash: TX });
    const otherAccountIn = validRecord({ sellerKeyId: OTHER_SELLER, transactionHash: TX_2 });
    const otherChainIn = validRecord({ chainId: BASE_SEPOLIA, transactionHash: TX_3 });
    const corruptIn = { ...validRecord(), transactionHash: '0xBAD_UPPERCASE' };
    const extraKeyIn = { ...validRecord(), extraField: 'nope' };

    const goodOut = validAttempt({ id: ATTEMPT_2_ID, hash: TX_2 });
    const otherAccountOut = validAttempt({ id: ATTEMPT_3_ID, account: OTHER_ACCOUNT, hash: TX_3 });
    const corruptOut = { ...validAttempt(), status: 'submitted', hash: undefined };

    const built = buildActivitySnapshot({
      scope: { sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA, generation: 2 },
      incomingRecords: [goodIn, otherAccountIn, otherChainIn, corruptIn, extraKeyIn, null],
      outgoingAttempts: [goodOut, otherAccountOut, corruptOut, 'not-an-object'],
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.snapshot.rows).toHaveLength(2);
    expect(built.diagnostics.incomingTotal).toBe(6);
    expect(built.diagnostics.incomingAccepted).toBe(1);
    expect(built.diagnostics.incomingOutOfScope).toBe(2);
    expect(built.diagnostics.incomingInvalid).toBe(3);
    expect(built.diagnostics.outgoingTotal).toBe(4);
    expect(built.diagnostics.outgoingAccepted).toBe(1);
    expect(built.diagnostics.outgoingOutOfScope).toBe(1);
    expect(built.diagnostics.outgoingInvalid).toBe(2);
    expect(built.diagnostics.totalRejected).toBe(8);
    expect(built.diagnostics.incomingRejections.some((r) => r.field === 'unsupported-fields')).toBe(true);
    expect(built.diagnostics.outgoingRejections.some((r) => r.field === 'hash')).toBe(true);
  });

  it('fails closed on non-array inputs and hostile resolution maps without throwing', () => {
    class HostileMap extends Map<string, ReturnType<typeof resolution>> {
      public override get(): never {
        throw new Error('tampered get');
      }
    }
    const hostileMap = new HostileMap();
    Map.prototype.set.call(hostileMap, ATTEMPT_2_ID, resolution('confirmed'));

    const built = buildActivitySnapshot({
      scope: { account: ACCOUNT, chainId: SEPOLIA, generation: 1 },
      incomingRecords: 'not-an-array' as unknown as readonly unknown[],
      outgoingAttempts: [validAttempt({ id: ATTEMPT_2_ID, hash: TX_2 })],
      attemptResolutions: hostileMap,
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.diagnostics.incomingInputInvalid).toBe(true);
    expect(built.diagnostics.outgoingInputInvalid).toBe(false);
    // Intrinsic Map.prototype.get reads safely without invoking overridden throwing get().
    expect(built.snapshot.rows[0]?.status).toBe('confirmed');

    // Plain object resolution map ignores prototype properties like `toString` / `constructor`.
    const plainRes = buildActivitySnapshot({
      scope: { account: ACCOUNT, chainId: SEPOLIA, generation: 1 },
      outgoingAttempts: [validAttempt({ id: ATTEMPT_2_ID, hash: TX_2 })],
      attemptResolutions: Object.create({ [ATTEMPT_2_ID]: resolution('confirmed') }) as Record<
        string,
        ReturnType<typeof resolution>
      >,
    });
    expect(plainRes.ok).toBe(true);
    if (plainRes.ok) {
      expect(plainRes.snapshot.rows[0]?.status).toBe('submitted');
    }
  });

  it('rejects invalid generation on buildActivitySnapshot', () => {
    expect(
      buildActivitySnapshot({
        scope: { account: ACCOUNT, chainId: SEPOLIA, generation: -1 },
      }),
    ).toEqual({ ok: false, reason: 'invalid-generation' });
    expect(
      buildActivitySnapshot({
        scope: { account: ACCOUNT, chainId: SEPOLIA, generation: 1.5 },
      }),
    ).toEqual({ ok: false, reason: 'invalid-generation' });
  });
});

describe('truthful status & verified-finality strictness', () => {
  it('never fabricates finalized without explicit verifiedFinalTx and never marks submitted/pending/unknown as confirmed', () => {
    const incoming = {
      ...validRecord({ transactionHash: TX, evidenceStatus: 'verified-at-scan' }),
      provenance: 'live-scan' as const,
    };
    const submitted = validAttempt({ id: ATTEMPT_2_ID, status: 'submitted', hash: TX_2 });
    const unknownAttempt = without(validAttempt({ id: ATTEMPT_3_ID, status: 'unknown' }), 'hash');
    const pendingId = '423e4567-e89b-12d3-a456-426614174000';
    const reorgedId = '523e4567-e89b-12d3-a456-426614174000';
    const confirmedId = '623e4567-e89b-12d3-a456-426614174000';

    const resolutions = new Map([
      [pendingId, resolution('pending', { reorged: false })],
      [reorgedId, resolution('pending', { reorged: true })],
      [confirmedId, resolution('confirmed', { confirmations: 100n })],
    ]);

    const built = buildActivitySnapshot({
      scope: { sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA, generation: 1 },
      incomingRecords: [incoming],
      outgoingAttempts: [
        submitted,
        unknownAttempt,
        validAttempt({ id: pendingId, hash: TX_3 }),
        validAttempt({ id: reorgedId, hash: `0x${'cc'.repeat(32)}` }),
        validAttempt({ id: confirmedId, hash: `0x${'dd'.repeat(32)}` }),
      ],
      attemptResolutions: resolutions,
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const byId = new Map(built.snapshot.rows.map((r) => [r.sourceId, r]));
    expect(byId.get(incoming.id)?.status).toBe('observed');
    expect(byId.get(ATTEMPT_2_ID)?.status).toBe('submitted');
    expect(byId.get(ATTEMPT_3_ID)?.status).toBe('unknown');
    expect(byId.get(pendingId)?.status).toBe('pending');
    expect(byId.get(reorgedId)?.status).toBe('needs-reconciliation');
    expect(byId.get(confirmedId)?.status).toBe('confirmed');
    // Zero rows finalized without explicit verifiedFinalTx
    expect(built.snapshot.rows.some((r) => r.status === 'finalized')).toBe(false);
  });

  it('promotes to finalized ONLY for eligible rows explicitly present in verifiedFinalTx', () => {
    const liveIn = {
      ...validRecord({ transactionHash: TX, evidenceStatus: 'verified-at-scan' }),
      provenance: 'live-scan' as const,
    };
    const importedIn = {
      ...validRecord({ transactionHash: TX_2, evidenceStatus: 'verified-at-scan' }),
      provenance: 'imported-history' as const,
    };
    const confirmedOut = validAttempt({ id: ATTEMPT_2_ID, hash: TX_3 });
    const submittedOut = validAttempt({ id: ATTEMPT_3_ID, hash: `0x${'ee'.repeat(32)}` });

    const verifiedFinalTx = new Set<string>([
      finalityKey(SEPOLIA, TX),
      finalityKey(SEPOLIA, TX_2),
      finalityKey(SEPOLIA, TX_3),
      finalityKey(SEPOLIA, `0x${'ee'.repeat(32)}`),
    ]);

    const built = buildActivitySnapshot({
      scope: { sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA, generation: 1 },
      incomingRecords: [liveIn, importedIn],
      outgoingAttempts: [confirmedOut, submittedOut],
      attemptResolutions: new Map([[ATTEMPT_2_ID, resolution('confirmed')]]),
      verifiedFinalTx,
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const byId = new Map(built.snapshot.rows.map((r) => [r.sourceId, r]));
    expect(byId.get(liveIn.id)?.status).toBe('finalized');
    expect(byId.get(liveIn.id)?.statusSource.finalityAsserted).toBe(true);
    // Imported history is never promoted to finalized
    expect(byId.get(importedIn.id)?.status).toBe('observed');
    expect(byId.get(importedIn.id)?.statusSource.finalityAsserted).toBe(false);
    // Confirmed outgoing promotes to finalized
    expect(byId.get(ATTEMPT_2_ID)?.status).toBe('finalized');
    // Submitted (unobserved) outgoing NEVER promotes to finalized
    expect(byId.get(ATTEMPT_3_ID)?.status).toBe('submitted');
    expect(byId.get(ATTEMPT_3_ID)?.statusSource.finalityAsserted).toBe(false);
  });

  it('ignores non-Set verifiedFinalTx inputs (fails closed)', () => {
    const liveIn = {
      ...validRecord({ transactionHash: TX, evidenceStatus: 'verified-at-scan' }),
      provenance: 'live-scan' as const,
    };
    const fakeSet = { has: () => true } as unknown as ReadonlySet<string>;
    const built = buildActivitySnapshot({
      scope: { sellerKeyId: SELLER, chainId: SEPOLIA, generation: 1 },
      incomingRecords: [liveIn],
      verifiedFinalTx: fakeSet,
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.snapshot.rows[0]?.status).toBe('observed');
    }
  });
});

describe('scope switching, vault lock, and stale async generation rejection', () => {
  it('immediately discards rows on account switch and rejects late snapshots even after switching back', () => {
    const init = createActivityState({ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA, generation: 1 });
    expect(init.ok).toBe(true);
    if (!init.ok) return;

    // Load 1 for account A
    const load1 = beginActivityLoad(init.state);
    expect(load1.ok).toBe(true);
    if (!load1.ok) return;
    const snap1 = buildActivitySnapshot({
      scope: { ...load1.token.scope, generation: load1.token.generation },
      outgoingAttempts: [validAttempt({ id: ATTEMPT_2_ID, account: ACCOUNT, hash: TX })],
    });
    expect(snap1.ok).toBe(true);
    if (!snap1.ok) return;
    const after1 = applyActivitySnapshot(load1.state, snap1);
    expect(after1.accepted).toBe(true);
    expect(after1.state.snapshot.rows).toHaveLength(1);
    expect(Object.isFrozen(after1.state.snapshot.rows)).toBe(true);

    // Start in-flight load 2 for account A
    const load2 = beginActivityLoad(after1.state);
    expect(load2.ok).toBe(true);
    if (!load2.ok) return;
    const staleSnapA = buildActivitySnapshot({
      scope: { ...load2.token.scope, generation: load2.token.generation },
      outgoingAttempts: [validAttempt({ id: ATTEMPT_3_ID, account: ACCOUNT, hash: TX_2 })],
    });
    expect(staleSnapA.ok).toBe(true);
    if (!staleSnapA.ok) return;

    // User switches to account B BEFORE load 2 returns
    const switchedB = switchActivityScope(load2.state, { account: OTHER_ACCOUNT, chainId: SEPOLIA });
    expect(switchedB.accepted).toBe(true);
    expect(switchedB.state.snapshot.rows).toHaveLength(0);

    // Late snapshot from account A arrives while on account B -> REJECTED (scope-mismatch)
    const lateWhileB = applyActivitySnapshot(switchedB.state, staleSnapA);
    expect(lateWhileB.accepted).toBe(false);
    if (!lateWhileB.accepted) expect(lateWhileB.reason).toBe('scope-mismatch');
    expect(lateWhileB.state.snapshot.rows).toHaveLength(0);

    // User switches BACK to account A -> still empty until fresh load
    const switchedBackA = switchActivityScope(switchedB.state, {
      sellerKeyId: SELLER,
      account: ACCOUNT,
      chainId: SEPOLIA,
    });
    expect(switchedBackA.accepted).toBe(true);
    expect(switchedBackA.state.snapshot.rows).toHaveLength(0);

    // Late snapshot from account A (issued before switch) arrives after switching back -> REJECTED (stale-generation)
    const lateAfterBack = applyActivitySnapshot(switchedBackA.state, staleSnapA);
    expect(lateAfterBack.accepted).toBe(false);
    if (!lateAfterBack.accepted) expect(lateAfterBack.reason).toBe('stale-generation');
    expect(lateAfterBack.state.snapshot.rows).toHaveLength(0);
  });

  it('rejects out-of-order concurrent async loads within the same scope', () => {
    const init = createActivityState({ account: ACCOUNT, chainId: SEPOLIA, generation: 1 });
    expect(init.ok).toBe(true);
    if (!init.ok) return;

    const req1 = beginActivityLoad(init.state);
    expect(req1.ok).toBe(true);
    if (!req1.ok) return;
    const req2 = beginActivityLoad(req1.state);
    expect(req2.ok).toBe(true);
    if (!req2.ok) return;

    const snap1 = buildActivitySnapshot({
      scope: { ...req1.token.scope, generation: req1.token.generation },
      outgoingAttempts: [validAttempt({ id: ATTEMPT_2_ID, hash: TX })],
    });
    const snap2 = buildActivitySnapshot({
      scope: { ...req2.token.scope, generation: req2.token.generation },
      outgoingAttempts: [validAttempt({ id: ATTEMPT_3_ID, hash: TX_2 })],
    });
    expect(snap1.ok && snap2.ok).toBe(true);
    if (!snap1.ok || !snap2.ok) return;

    // Older load arriving after beginActivityLoad(req2) but BEFORE snap2 settles is still rejected as stale-generation
    const staleBeforeNew = applyActivitySnapshot(req2.state, snap1);
    expect(staleBeforeNew.accepted).toBe(false);
    if (!staleBeforeNew.accepted) expect(staleBeforeNew.reason).toBe('stale-generation');

    // Newer load finishes first -> accepted
    const after2 = applyActivitySnapshot(req2.state, snap2);
    expect(after2.accepted).toBe(true);
    expect(after2.state.snapshot.rows[0]?.sourceId).toBe(ATTEMPT_3_ID);

    // Older load finishes late -> rejected
    const after1 = applyActivitySnapshot(after2.state, snap1);
    expect(after1.accepted).toBe(false);
    if (!after1.accepted) expect(after1.reason).toBe('stale-generation');
    expect(after1.state.snapshot.rows[0]?.sourceId).toBe(ATTEMPT_3_ID);
  });

  it('immediately discards all rows on vault lock and rejects both legitimate and forged snapshots while locked', () => {
    const loaded = loadActivityIntoState(createLockedActivityState(0), {
      scope: { sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA },
      incomingRecords: [validRecord()],
    });
    expect(loaded.accepted).toBe(true);
    expect(loaded.state.locked).toBe(false);
    expect(loaded.state.snapshot.rows).toHaveLength(1);

    // Start an in-flight load before lock
    const inFlight = beginActivityLoad(loaded.state);
    expect(inFlight.ok).toBe(true);
    if (!inFlight.ok) return;
    const pendingSnap = buildActivitySnapshot({
      scope: { ...inFlight.token.scope, generation: inFlight.token.generation },
      incomingRecords: [validRecord()],
    });
    expect(pendingSnap.ok).toBe(true);
    if (!pendingSnap.ok) return;

    // Vault locks!
    const locked = lockActivityState(inFlight.state);
    expect(locked.accepted).toBe(true);
    expect(locked.state.locked).toBe(true);
    expect(locked.state.snapshot.scopeKey).toBe(LOCKED_SCOPE_KEY);
    expect(locked.state.snapshot.rows).toHaveLength(0);
    expect(beginActivityLoad(locked.state)).toEqual({ ok: false, reason: 'locked' });

    // Querying locked state exposes zero rows
    const lockedQuery = queryActivityState(locked.state, {});
    expect(lockedQuery.rows).toHaveLength(0);
    expect(lockedQuery.emptyKind).toBe('empty-history');

    // In-flight load arrives while locked -> rejected
    const lateLocked = applyActivitySnapshot(locked.state, pendingSnap);
    expect(lateLocked.accepted).toBe(false);
    expect(lateLocked.state.snapshot.rows).toHaveLength(0);

    // Even a forged snapshot targeting LOCKED_SCOPE_KEY at a higher generation is rejected while locked
    const forged = applyActivitySnapshot(locked.state, {
      scopeKey: LOCKED_SCOPE_KEY,
      generation: locked.state.lastGeneration + 10,
      rows: [],
    });
    expect(forged.accepted).toBe(false);

    // After unlocking back to the same scope, the pre-lock snapshot is STILL rejected as stale
    const unlocked = switchActivityScope(locked.state, { sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA });
    expect(unlocked.accepted).toBe(true);
    const lateAfterUnlock = applyActivitySnapshot(unlocked.state, pendingSnap);
    expect(lateAfterUnlock.accepted).toBe(false);
    if (!lateAfterUnlock.accepted) expect(lateAfterUnlock.reason).toBe('stale-generation');
  });

  it('discards stale rows on chain switch for the same account', () => {
    const s1 = loadActivityIntoState(createLockedActivityState(0), {
      scope: { account: ACCOUNT, chainId: SEPOLIA },
      outgoingAttempts: [validAttempt({ id: ATTEMPT_2_ID, chainId: SEPOLIA, hash: TX })],
    });
    expect(s1.accepted).toBe(true);
    expect(s1.state.snapshot.rows).toHaveLength(1);

    const s2 = switchActivityScope(s1.state, { account: ACCOUNT, chainId: BASE_SEPOLIA });
    expect(s2.accepted).toBe(true);
    expect(s2.state.snapshot.rows).toHaveLength(0);
    expect(s2.state.scope?.chainIds).toEqual([BASE_SEPOLIA]);
  });
});

describe('queryActivityState: deterministic filter, search, sort, limit & malformed refusal', () => {
  function seededState() {
    const r1 = validRecord({
      transactionHash: TX,
      blockTimestamp: '1700000100',
      invoiceDigest: DIGEST,
      evidenceStatus: 'verified-at-scan',
    });
    const r2 = validRecord({
      transactionHash: TX_2,
      blockTimestamp: '1700000300',
      logIndex: 4,
      asset: SEPOLIA_USDC,
      evidenceStatus: 'pending-at-scan',
      evidenceSource: 'router-scan-candidate',
    });
    const a1 = validAttempt({
      id: ATTEMPT_2_ID,
      hash: TX_3,
      createdAt: 1_700_000_200_000,
      status: 'submitted',
    });
    const loaded = loadActivityIntoState(createLockedActivityState(0), {
      scope: { sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA },
      incomingRecords: [r1, r2],
      outgoingAttempts: [a1],
    });
    expect(loaded.accepted).toBe(true);
    return loaded.state;
  }

  it('filters by direction, status, search (tx/invoice hex), sort order, and limit deterministically', () => {
    const state = seededState();

    const allNewest = queryActivityState(state, { sort: 'newest-first' });
    expect(allNewest.issue).toBeNull();
    expect(allNewest.rows.map((r) => r.txRef)).toEqual([TX_2, TX_3, TX]);

    const allOldest = queryActivityState(state, { sort: 'oldest-first' });
    expect(allOldest.rows.map((r) => r.txRef)).toEqual([TX, TX_3, TX_2]);

    const incomingOnly = queryActivityState(state, { direction: 'incoming' });
    expect(incomingOnly.rows.every((r) => r.direction === 'incoming')).toBe(true);
    expect(incomingOnly.rows).toHaveLength(2);

    const outgoingOnly = queryActivityState(state, { direction: 'outgoing' });
    expect(outgoingOnly.rows).toHaveLength(1);
    expect(outgoingOnly.rows[0]?.status).toBe('submitted');

    const byStatus = queryActivityState(state, { status: 'pending' });
    expect(byStatus.rows).toHaveLength(1);
    expect(byStatus.rows[0]?.txRef).toBe(TX_2);

    const byInvoiceSearch = queryActivityState(state, { search: `0x${DIGEST.slice(2, 14).toUpperCase()}` });
    expect(byInvoiceSearch.rows).toHaveLength(1);
    expect(byInvoiceSearch.rows[0]?.invoiceRef).toBe(DIGEST);

    const limited = queryActivityState(state, { limit: 2 });
    expect(limited.rows).toHaveLength(2);
    expect(limited.truncated).toBe(true);
    expect(limited.truncatedCount).toBe(1);
    expect(limited.matchedCount).toBe(3);

    // Asset filter transparently counts outgoing attempts excluded by missing asset metadata
    const assetFiltered = queryActivityState(state, { assets: [SEPOLIA_USDC] });
    expect(assetFiltered.rows).toHaveLength(2);
    expect(assetFiltered.excludedUnknownAsset).toBe(1);
  });

  it('fails closed on malformed query values instead of pretending history is empty', () => {
    const state = seededState();

    const badStatus = queryActivityState(state, { status: 'paid' as unknown as ActivityStatus });
    expect(badStatus.issue).toBe('invalid-query');
    expect(badStatus.rows).toHaveLength(0);
    expect(badStatus.emptyKind).toBeNull();

    const badDirection = queryActivityState(state, { direction: 'sideways' as unknown as ActivityDirection });
    expect(badDirection.issue).toBe('invalid-query');
    expect(badDirection.rows).toHaveLength(0);

    const tooLongSearch = queryActivityState(state, { search: 'a'.repeat(131) });
    expect(tooLongSearch.issue).toBe('text-too-long');
    expect(tooLongSearch.rows).toHaveLength(0);

    const badLimit = queryActivityState(state, { limit: 0 });
    expect(badLimit.issue).toBe('invalid-options');
    expect(badLimit.rows).toHaveLength(0);

    const badDateRange = queryActivityState(state, {
      dateRange: { fromSeconds: 1_700_000_500, toSeconds: 1_700_000_100 },
    });
    expect(badDateRange.issue).toBe('invalid-date-range');
    expect(badDateRange.rows).toHaveLength(0);

    const nonObjectQuery = queryActivityState(state, 'invalid' as unknown as ActivityAdapterQuery);
    expect(nonObjectQuery.issue).toBe('invalid-query');
    expect(nonObjectQuery.rows).toHaveLength(0);
  });

  it('gives identical results regardless of input record arrival order', () => {
    const r1 = validRecord({ transactionHash: TX, blockTimestamp: '1700000100' });
    const r2 = validRecord({ transactionHash: TX_2, blockTimestamp: '1700000100', logIndex: 5 });
    const a1 = validAttempt({ id: ATTEMPT_2_ID, hash: TX_3, createdAt: 1_700_000_100_000 });

    const sA = loadActivityIntoState(createLockedActivityState(0), {
      scope: { sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA },
      incomingRecords: [r1, r2],
      outgoingAttempts: [a1],
    });
    const sB = loadActivityIntoState(createLockedActivityState(0), {
      scope: { sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA },
      incomingRecords: [r2, r1],
      outgoingAttempts: [a1],
    });
    expect(sA.accepted && sB.accepted).toBe(true);
    const qA = queryActivityState(sA.state, {});
    const qB = queryActivityState(sB.state, {});
    expect(qA.rows.map((r) => r.id)).toEqual(qB.rows.map((r) => r.id));
  });

  it('handles defensive state transitions, invalid inputs, raw snapshot validation, and clock/range exclusions', () => {
    // createLockedActivityState clamps invalid generation to 0
    expect(createLockedActivityState(-10).lastGeneration).toBe(0);
    expect(createActivityState(null as unknown as Parameters<typeof createActivityState>[0])).toEqual({
      ok: false,
      reason: 'not-an-object',
    });
    expect(createActivityState({ account: ACCOUNT, chainId: SEPOLIA, generation: -1 })).toEqual({
      ok: false,
      reason: 'invalid-generation',
    });
    expect(createActivityState({ chainId: SEPOLIA, generation: 1 })).toEqual({
      ok: false,
      reason: 'no-owner',
    });

    const created = createActivityState({ account: ACCOUNT, chainId: SEPOLIA, generation: 5 });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // switchActivityScope refuses invalid scope or stale explicit generation
    expect(switchActivityScope(created.state, { chainId: SEPOLIA }).accepted).toBe(false);
    expect(switchActivityScope(created.state, { account: ACCOUNT, chainId: SEPOLIA, generation: 5 }).accepted).toBe(
      false,
    );
    expect(lockActivityState(created.state, 5).accepted).toBe(false);

    // beginActivityLoad refuses generation overflow
    const maxed = { ...created.state, lastGeneration: Number.MAX_SAFE_INTEGER };
    expect(beginActivityLoad(maxed)).toEqual({ ok: false, reason: 'generation-overflow' });

    // applyActivitySnapshot rejects malformed raw snapshots and wrong-scope rows
    const badRaw = applyActivitySnapshot(created.state, {
      scopeKey: created.state.snapshot.scopeKey,
      generation: 6,
      rows: [{ bad: true }] as unknown as readonly never[],
    });
    expect(badRaw.accepted).toBe(false);
    if (!badRaw.accepted) expect(badRaw.reason).toBe('invalid-snapshot');

    // buildActivitySnapshot fails closed on non-object input/scope and non-array outgoingAttempts
    expect(buildActivitySnapshot(null as unknown as Parameters<typeof buildActivitySnapshot>[0])).toEqual({
      ok: false,
      reason: 'not-an-object',
    });
    expect(
      buildActivitySnapshot({ scope: null as unknown as Parameters<typeof buildActivitySnapshot>[0]['scope'] }),
    ).toEqual({ ok: false, reason: 'not-an-object' });
    const badOutgoingList = buildActivitySnapshot({
      scope: { account: ACCOUNT, chainId: SEPOLIA, generation: 1 },
      outgoingAttempts: 'invalid' as unknown as readonly unknown[],
      attemptResolutions: 123 as unknown as ReadonlyMap<string, ReturnType<typeof resolution>>,
    });
    expect(badOutgoingList.ok).toBe(true);
    if (badOutgoingList.ok) expect(badOutgoingList.diagnostics.outgoingInputInvalid).toBe(true);

    // loadActivityIntoState rejects invalid scope and supports same-scope reloads
    expect(loadActivityIntoState(created.state, { scope: { chainId: SEPOLIA } }).accepted).toBe(false);
    const sameScope = loadActivityIntoState(created.state, {
      scope: { account: ACCOUNT, chainId: SEPOLIA },
      outgoingAttempts: [validAttempt({ id: ATTEMPT_2_ID, hash: TX, createdAt: 1_700_000_200_000 })],
    });
    expect(sameScope.accepted).toBe(true);
    expect(sameScope.state.snapshot.rows).toHaveLength(1);

    // Query with explicit arrays, text alias, dateRange + dateClock
    const q = queryActivityState(sameScope.state, {
      directions: ['outgoing'],
      statuses: ['submitted'],
      privacyModes: ['unknown'],
      chainIds: [SEPOLIA],
      text: TX.slice(0, 12),
      dateRange: { fromSeconds: 1_700_000_000, toSeconds: 1_700_000_500 },
      dateClock: 'block',
    });
    expect(q.rows).toHaveLength(0);
    expect(q.excludedOtherClock).toBe(1);

    // Hostile throwing getters fail closed without throwing
    const throwingGen: Record<string, unknown> = { account: ACCOUNT, chainId: SEPOLIA };
    Object.defineProperty(throwingGen, 'generation', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(createActivityState(throwingGen as unknown as Parameters<typeof createActivityState>[0])).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    expect(
      switchActivityScope(created.state, throwingGen as unknown as Parameters<typeof switchActivityScope>[1]),
    ).toEqual({
      accepted: false,
      reason: 'unreadable',
      state: created.state,
    });
    expect(
      buildActivitySnapshot({
        scope: throwingGen as unknown as Parameters<typeof buildActivitySnapshot>[0]['scope'],
      }),
    ).toEqual({ ok: false, reason: 'unreadable' });

    const throwingAttempt = {};
    Object.defineProperty(throwingAttempt, 'id', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const throwingResObj: Record<string, unknown> = {};
    Object.defineProperty(throwingResObj, ATTEMPT_2_ID, {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const hostileBuild = buildActivitySnapshot({
      scope: { account: ACCOUNT, chainId: SEPOLIA, generation: 1 },
      outgoingAttempts: [throwingAttempt, validAttempt({ id: ATTEMPT_2_ID, hash: TX })],
      attemptResolutions: throwingResObj as unknown as Readonly<Record<string, ReturnType<typeof resolution>>>,
    });
    expect(hostileBuild.ok).toBe(true);
    if (hostileBuild.ok) {
      expect(hostileBuild.diagnostics.outgoingInvalid).toBe(1);
      expect(hostileBuild.snapshot.rows).toHaveLength(1);
      expect(hostileBuild.snapshot.rows[0]?.status).toBe('submitted');
    }
  });
});
