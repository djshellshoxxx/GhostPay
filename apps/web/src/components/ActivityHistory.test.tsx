// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyAppLock } from '../lib/appLock';
import { PrivacyProvider, resetPrivacyModeForTests } from '../lib/privacyMode';
import { finalityKey, type ActivityStatus } from '../lib/activity';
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
} from '../lib/activity/testkit.testutil';
import type { ActivityLoadToken } from '../lib/activityAdapter';
import { ActivityHistory, type ActivityAsyncLoadPayload } from './ActivityHistory';

const TX_2 = `0x${'aa'.repeat(32)}`;
const TX_3 = `0x${'bb'.repeat(32)}`;
const TX_4 = `0x${'cc'.repeat(32)}`;
const TX_5 = `0x${'dd'.repeat(32)}`;
const OTHER_ACCOUNT = `0x${'ef'.repeat(20)}`;
const ATTEMPT_1_ID = '123e4567-e89b-12d3-a456-426614174000';
const ATTEMPT_2_ID = '223e4567-e89b-12d3-a456-426614174000';
const ATTEMPT_3_ID = '323e4567-e89b-12d3-a456-426614174000';
const ATTEMPT_4_ID = '423e4567-e89b-12d3-a456-426614174000';
const SECRET_MEMO = 'Private memo ref 987654 for Alice';

/** Collects every attribute value across all elements inside `root`. */
function allAttributeValues(root: Element): string[] {
  const values: string[] = [];
  for (const el of [root, ...root.querySelectorAll('*')]) {
    for (const attr of el.attributes) values.push(attr.value);
  }
  return values;
}

beforeEach(() => {
  resetPrivacyModeForTests();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetPrivacyModeForTests();
});

describe('ActivityHistory #286 privacy masking & deliberate reveal', () => {
  it('exposes ZERO digits, addresses, hashes, amounts, or memos in DOM, attributes, or live regions when masked, and reveals only deliberately', async () => {
    const user = userEvent.setup();
    const rec = validRecord({
      transactionHash: TX,
      invoiceDigest: DIGEST,
      amountMinorUnits: '12345678900', // 12345.6789 USDC
      blockTimestamp: '1700000100',
    });
    const att = validAttempt({
      id: ATTEMPT_1_ID,
      hash: TX_2,
      createdAt: 1_700_000_200_000,
    });

    const { container } = render(
      <PrivacyProvider enabled scope="session-a">
        <ActivityHistory
          scope={{ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA }}
          incomingRecords={[rec]}
          outgoingAttempts={[att]}
          memos={new Map([[rec.id, SECRET_MEMO]])}
        />
      </PrivacyProvider>,
    );

    const text = container.textContent ?? '';
    const html = container.outerHTML;
    const attrs = allAttributeValues(container).join(' ');

    // ZERO digits anywhere in rendered text or attributes when masked (#286)
    expect(text).not.toMatch(/[0-9]/);
    expect(attrs).not.toMatch(/[0-9]/);
    // ZERO hashes, addresses, amounts, or memos in DOM or outerHTML
    for (const secret of [TX, TX_2, DIGEST, ACCOUNT, SELLER, '12345', 'USDC', SECRET_MEMO, 'Alice', '987654']) {
      expect(html).not.toContain(secret);
      expect(document.body.textContent ?? '').not.toContain(secret);
    }

    // Must not silently unmask; user must click explicit PrivacyMode reveal button
    const revealBtn = screen.getByRole('button', { name: /Reveal activity details/i });
    await user.click(revealBtn);

    // After deliberate reveal, content appears
    expect(screen.getByText(TX)).toBeTruthy();
    expect(screen.getByText(TX_2)).toBeTruthy();
    expect(screen.getByText(/12345\.6789/)).toBeTruthy();
    expect(screen.getByText(SECRET_MEMO)).toBeTruthy();
  });

  it('never allows masked={false} prop to override global PrivacyMode masking', () => {
    const rec = validRecord({ transactionHash: TX, amountMinorUnits: '7770000' });
    const { container } = render(
      <PrivacyProvider enabled scope="session-b">
        <ActivityHistory
          scope={{ sellerKeyId: SELLER, chainId: SEPOLIA }}
          incomingRecords={[rec]}
          masked={false}
        />
      </PrivacyProvider>,
    );
    expect(container.textContent ?? '').not.toMatch(/[0-9]/);
    expect(container.outerHTML).not.toContain(TX);
  });
});

describe('ActivityHistory filtering, sorting, search & malformed query refusals', () => {
  it('filters by direction and status, sorts newest/oldest, and searches by tx or invoice hex', async () => {
    const user = userEvent.setup();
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
      evidenceStatus: 'pending-at-scan',
      evidenceSource: 'router-scan-candidate',
    });
    const a1 = validAttempt({
      id: ATTEMPT_1_ID,
      hash: TX_3,
      createdAt: 1_700_000_200_000,
      status: 'submitted',
    });

    render(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA }}
        incomingRecords={[r1, r2]}
        outgoingAttempts={[a1]}
      />,
    );

    const list = screen.getByRole('list', { name: /Activity entries/i });
    // Default newest-first: TX_2 (300s) -> TX_3 (200s) -> TX (100s)
    const itemsNewest = within(list).getAllByRole('listitem');
    expect(itemsNewest).toHaveLength(3);
    expect(itemsNewest[0]?.textContent).toContain(TX_2);
    expect(itemsNewest[1]?.textContent).toContain(TX_3);
    expect(itemsNewest[2]?.textContent).toContain(TX);

    // Switch sort to oldest-first
    await user.selectOptions(screen.getByLabelText(/^Sort order$/i), 'oldest-first');
    const itemsOldest = within(screen.getByRole('list', { name: /Activity entries/i })).getAllByRole('listitem');
    expect(itemsOldest[0]?.textContent).toContain(TX);
    expect(itemsOldest[2]?.textContent).toContain(TX_2);

    // Direction filter: Outgoing only
    await user.selectOptions(screen.getByLabelText(/^Direction$/i), 'outgoing');
    const itemsOutgoing = within(screen.getByRole('list', { name: /Activity entries/i })).getAllByRole('listitem');
    expect(itemsOutgoing).toHaveLength(1);
    expect(itemsOutgoing[0]?.textContent).toContain(TX_3);

    // Direction back to All, Status filter: Pending
    await user.selectOptions(screen.getByLabelText(/^Direction$/i), 'all');
    await user.selectOptions(screen.getByLabelText(/^Status$/i), 'pending');
    const itemsPending = within(screen.getByRole('list', { name: /Activity entries/i })).getAllByRole('listitem');
    expect(itemsPending).toHaveLength(1);
    expect(itemsPending[0]?.textContent).toContain(TX_2);

    // Reset filters, then search by invoice digest substring
    await user.click(screen.getByRole('button', { name: /Reset filters/i }));
    await user.type(screen.getByLabelText(/Search by transaction hash or invoice digest/i), DIGEST.slice(0, 14));
    const itemsSearched = within(screen.getByRole('list', { name: /Activity entries/i })).getAllByRole('listitem');
    expect(itemsSearched).toHaveLength(1);
    expect(itemsSearched[0]?.textContent).toContain(TX);
  });

  it('visibly refuses malformed queries (invalid-query and text-too-long) instead of showing empty history', () => {
    const rec = validRecord({ transactionHash: TX });
    const { rerender } = render(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, chainId: SEPOLIA }}
        incomingRecords={[rec]}
        queryOverride={{ status: 'paid' as unknown as ActivityStatus }}
      />,
    );

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toMatch(/invalid/i);
    expect(screen.queryByText(/No activity recorded/i)).toBeNull();
    expect(screen.queryByRole('list', { name: /Activity entries/i })).toBeNull();

    // Also refuses over-long search input (>130 chars) without echoing the pasted value into the alert
    rerender(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, chainId: SEPOLIA }}
        incomingRecords={[rec]}
      />,
    );
    const searchInput = screen.getByLabelText(/Search by transaction hash or invoice digest/i);
    const hugeHash = `0x${'f'.repeat(140)}`;
    fireEvent.change(searchInput, { target: { value: hugeHash } });

    const lengthAlert = screen.getByRole('alert');
    expect(lengthAlert.textContent).toMatch(/maximum allowed length/i);
    expect(lengthAlert.textContent).not.toContain(hugeHash);
    expect(screen.queryByText(/No activity recorded/i)).toBeNull();
  });
});

describe('ActivityHistory truthful presentation: lossy amounts, not-recorded outgoing, statuses & limitations', () => {
  it('shows lossy compact amount with explicit Exact amount disclosure button', async () => {
    const user = userEvent.setup();
    // 1.000000123456789012 ETH -> compact is lossy (`≈ 1 ETH`), exact reveals full precision
    const rec = validRecord({
      asset: 'native',
      amountMinorUnits: '1000000123456789012',
      transactionHash: TX,
    });

    render(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, chainId: SEPOLIA }}
        incomingRecords={[rec]}
      />,
    );

    expect(screen.getByText(/≈/)).toBeTruthy();
    const exactBtn = screen.getByRole('button', { name: /^Exact amount/i });
    expect(exactBtn.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('1.000000123456789012')).toBeNull();

    await user.click(exactBtn);
    expect(exactBtn.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('1.000000123456789012')).toBeTruthy();
  });

  it('displays outgoing attempts as Amount not recorded / Fee not recorded (NEVER $0 or 0)', () => {
    const att = validAttempt({ id: ATTEMPT_1_ID, hash: TX, status: 'submitted' });
    render(
      <ActivityHistory
        scope={{ account: ACCOUNT, chainId: SEPOLIA }}
        outgoingAttempts={[att]}
      />,
    );

    const item = within(screen.getByRole('list', { name: /Activity entries/i })).getByRole('listitem');
    expect(item.textContent).toContain('Amount not recorded');
    expect(item.textContent).toContain('Fee not recorded');
    expect(item.textContent).not.toMatch(/\$0\b|\b0\.00\b|\b0\s+(?:ETH|USDC)\b/i);
    // Submitted attempt must NEVER claim Paid or Confirmed
    expect(item.textContent).toContain('Submitted (unobserved)');
    expect(item.textContent).not.toMatch(/\bPaid\b|\bConfirmed\b|\bFinalized\b/i);
  });

  it('displays truthful badges for reorged, uncertain, pending, verified, confirmed, and explicit finalized rows', () => {
    const verifiedIn = {
      ...validRecord({
        transactionHash: TX,
        blockTimestamp: '1700000600',
        evidenceStatus: 'verified-at-scan',
      }),
      provenance: 'live-scan' as const,
    };
    const reorgedIn = validRecord({
      transactionHash: TX_2,
      blockTimestamp: '1700000500',
      logIndex: 4,
      evidenceStatus: 'invalidated-after-reorg',
      evidenceSource: 'verified-router-scan',
    });
    const pendingIn = validRecord({
      transactionHash: TX_3,
      blockTimestamp: '1700000400',
      logIndex: 5,
      evidenceStatus: 'pending-at-scan',
      evidenceSource: 'router-scan-candidate',
    });
    const uncertainOut = validAttempt({
      id: ATTEMPT_1_ID,
      hash: TX_4,
      createdAt: 1_700_000_300_000,
    });
    const reorgedOut = validAttempt({
      id: ATTEMPT_2_ID,
      hash: TX_5,
      createdAt: 1_700_000_200_000,
    });
    const confirmedOut = validAttempt({
      id: ATTEMPT_3_ID,
      hash: `0x${'ee'.repeat(32)}`,
      createdAt: 1_700_000_100_000,
    });
    const finalizedOut = validAttempt({
      id: ATTEMPT_4_ID,
      hash: `0x${'ff'.repeat(32)}`,
      createdAt: 1_700_000_050_000,
    });

    const resolutions = new Map([
      [ATTEMPT_1_ID, resolution('not-found', { reorged: false })],
      [ATTEMPT_2_ID, resolution('pending', { reorged: true })],
      [ATTEMPT_3_ID, resolution('confirmed')],
      [ATTEMPT_4_ID, resolution('confirmed')],
    ]);

    render(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA }}
        incomingRecords={[verifiedIn, reorgedIn, pendingIn]}
        outgoingAttempts={[uncertainOut, reorgedOut, confirmedOut, finalizedOut]}
        attemptResolutions={resolutions}
        verifiedFinalTx={new Set([finalityKey(SEPOLIA, `0x${'ff'.repeat(32)}`)])}
      />,
    );

    const items = within(screen.getByRole('list', { name: /Activity entries/i })).getAllByRole('listitem');
    expect(items).toHaveLength(7);

    // 1. verified-at-scan incoming -> Observed at scan + Verified at scan (NOT Finalized)
    expect(items[0]?.textContent).toContain('Observed at scan');
    expect(items[0]?.textContent).toContain('Verified at scan');
    // 2. invalidated-after-reorg incoming -> Needs reconciliation + Invalidated after reorg
    expect(items[1]?.textContent).toContain('Needs reconciliation');
    expect(items[1]?.textContent).toContain('Invalidated after reorg');
    // 3. pending-at-scan incoming -> Pending confirmation + Pending at scan
    expect(items[2]?.textContent).toContain('Pending confirmation');
    expect(items[2]?.textContent).toContain('Pending at scan');
    // 4. not-found outgoing -> Status unknown + Not found on RPC (outcome uncertain)
    expect(items[3]?.textContent).toContain('Status unknown');
    expect(items[3]?.textContent).toContain('outcome uncertain');
    // 5. reorged outgoing -> Needs reconciliation + Reorged
    expect(items[4]?.textContent).toContain('Needs reconciliation');
    expect(items[4]?.textContent).toContain('Reorged');
    // 6. confirmed outgoing (not in verifiedFinalTx) -> Confirmed on chain
    expect(items[5]?.textContent).toContain('Confirmed on chain');
    // 7. confirmed outgoing explicitly in verifiedFinalTx -> Finalized (verified)
    expect(items[6]?.textContent).toContain('Finalized (verified)');
  });

  it('visibly reports invalid skipped inputs, truncated lists, excluded-by-limitation counts, and empty states', () => {
    const r1 = validRecord({ transactionHash: TX, blockTimestamp: '1700000100' });
    const r2 = validRecord({ transactionHash: TX_2, blockTimestamp: '1700000200', logIndex: 4 });
    const a1 = validAttempt({ id: ATTEMPT_1_ID, hash: TX_3, createdAt: 1_700_000_150_000 });
    const corrupt = { version: 1, id: 'bad' };

    const { rerender } = render(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA }}
        incomingRecords={[r1, r2, corrupt]}
        outgoingAttempts={[a1]}
        limit={1}
        queryOverride={{ assets: [SEPOLIA_USDC] }}
      />,
    );

    expect(screen.getByText(/Unreadable or invalid records skipped/i)).toBeTruthy();
    expect(screen.getByText(/List truncated/i)).toBeTruthy();
    expect(screen.getByText(/Entries excluded by missing metadata/i)).toBeTruthy();
    expect(screen.getByText(/no recorded asset/i)).toBeTruthy();

    // Empty history state
    rerender(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, chainId: SEPOLIA }}
        incomingRecords={[]}
        outgoingAttempts={[]}
      />,
    );
    expect(screen.getByText(/No activity recorded for this scope yet/i)).toBeTruthy();
  });
});

describe('ActivityHistory scope isolation, vault lock, zero F04 analytics, and zero network egress', () => {
  it('immediately discards stale rows on account/chain switch and vault lock, and rejects late async snapshots', async () => {
    let resolveA!: (payload: ActivityAsyncLoadPayload) => void;
    let resolveB!: (payload: ActivityAsyncLoadPayload) => void;
    const loadSnapshot = vi.fn((token: ActivityLoadToken): Promise<ActivityAsyncLoadPayload> => {
      if (token.scope.account === ACCOUNT) {
        return new Promise((resolve) => {
          resolveA = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveB = resolve;
      });
    });

    const { rerender } = render(
      <ActivityHistory
        scope={{ account: ACCOUNT, chainId: SEPOLIA }}
        loadSnapshot={loadSnapshot}
      />,
    );
    expect(loadSnapshot).toHaveBeenCalledTimes(1);

    // Switch to OTHER_ACCOUNT BEFORE Account A's async snapshot resolves
    rerender(
      <ActivityHistory
        scope={{ account: OTHER_ACCOUNT, chainId: SEPOLIA }}
        loadSnapshot={loadSnapshot}
      />,
    );
    expect(loadSnapshot).toHaveBeenCalledTimes(2);

    // Account A resolves late -> MUST be rejected, never shown under OTHER_ACCOUNT
    await act(async () => {
      resolveA({ outgoingAttempts: [validAttempt({ id: ATTEMPT_1_ID, account: ACCOUNT, hash: TX })] });
      await Promise.resolve();
    });
    expect(screen.queryByText(TX)).toBeNull();

    // Account B resolves -> displayed
    await act(async () => {
      resolveB({ outgoingAttempts: [validAttempt({ id: ATTEMPT_2_ID, account: OTHER_ACCOUNT, hash: TX_2 })] });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByText(TX_2)).toBeTruthy();
    });
    expect(screen.queryByText(TX)).toBeNull();

    // App lock signal immediately discards rows from screen
    act(() => {
      notifyAppLock('manual');
    });
    expect(screen.queryByText(TX_2)).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Activity history is locked.');
    expect(screen.getByText(/no active account scope is selected/i)).toBeTruthy();

    // Switching chain while locked=true keeps rows empty
    rerender(
      <ActivityHistory
        scope={{ account: OTHER_ACCOUNT, chainId: BASE_SEPOLIA }}
        locked
        outgoingAttempts={[validAttempt({ id: ATTEMPT_3_ID, account: OTHER_ACCOUNT, chainId: BASE_SEPOLIA, hash: TX_3 })]}
      />,
    );
    expect(screen.queryByText(TX_3)).toBeNull();
  });

  it('rejects late async snapshots arriving after vault lock and shows a safe value-free error when async load fails', async () => {
    let resolvePending!: (payload: ActivityAsyncLoadPayload) => void;
    const loader = vi.fn(
      (): Promise<ActivityAsyncLoadPayload> =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );

    const { rerender } = render(
      <ActivityHistory
        scope={{ account: ACCOUNT, chainId: SEPOLIA }}
        loadSnapshot={loader}
      />,
    );

    // Lock before loader resolves
    act(() => {
      notifyAppLock('manual');
    });
    await act(async () => {
      resolvePending({ outgoingAttempts: [validAttempt({ id: ATTEMPT_1_ID, account: ACCOUNT, hash: TX })] });
      await Promise.resolve();
    });
    expect(screen.queryByText(TX)).toBeNull();

    // Switching only the chain on the SAME locked account must NOT bypass appLock
    const chainSwitchLoader = vi.fn((): Promise<ActivityAsyncLoadPayload> =>
      Promise.resolve({ outgoingAttempts: [validAttempt({ id: ATTEMPT_2_ID, account: ACCOUNT, chainId: BASE_SEPOLIA, hash: TX_2 })] }),
    );
    rerender(
      <ActivityHistory
        scope={{ account: ACCOUNT, chainId: BASE_SEPOLIA }}
        loadSnapshot={chainSwitchLoader}
      />,
    );
    expect(chainSwitchLoader).not.toHaveBeenCalled();
    expect(screen.queryByText(TX_2)).toBeNull();

    // Switching to a distinct account starts a fresh session; failing loader renders value-free alert without leaking error text
    const secretErr = `secret failure ${TX} ${ACCOUNT}`;
    const failingLoader = vi.fn((): Promise<ActivityAsyncLoadPayload> => Promise.reject(new Error(secretErr)));
    rerender(
      <ActivityHistory
        scope={{ account: OTHER_ACCOUNT, chainId: SEPOLIA }}
        loadSnapshot={failingLoader}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Local activity data could not be loaded');
    });
    expect(failingLoader).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert').textContent).not.toContain(TX);
    expect(screen.getByRole('alert').textContent).not.toContain(ACCOUNT);
  });

  it('handles tiny <0.000001 amounts, unknown assets, time clocks, imported/unverified/reverted/replaced/mismatch/nonce-consumed rows, plain-object memos, and masked prop', async () => {
    const user = userEvent.setup();
    const tinyWei = {
      ...validRecord({
        transactionHash: TX,
        blockTimestamp: '1700000600',
        asset: 'native',
        amountMinorUnits: '1', // <0.000001 ETH
        invoiceDigest: DIGEST,
        evidenceStatus: 'verified-at-scan',
      }),
      provenance: 'imported-history' as const,
    };
    const unknownToken = without(
      validRecord({
        transactionHash: TX_2,
        logIndex: 4,
        asset: `0x${'99'.repeat(20)}`,
        amountMinorUnits: '555',
        evidenceStatus: 'unverified-at-scan',
        evidenceSource: 'router-scan-candidate',
      }),
      'blockTimestamp',
    );
    const unknownTime = validRecord({
      transactionHash: TX_3,
      blockTimestamp: '999999999999999', // exceeds Date bounds -> Time unknown
      logIndex: 5,
      asset: 'native',
      amountMinorUnits: '1000000000000000000',
      evidenceStatus: 'verified-at-scan',
    });
    const revertedOut = validAttempt({ id: ATTEMPT_1_ID, hash: TX_4, createdAt: 1_700_000_300_000 });
    const replacedOut = validAttempt({ id: ATTEMPT_2_ID, hash: TX_5, createdAt: 1_700_000_250_000 });
    const mismatchOut = validAttempt({ id: ATTEMPT_3_ID, hash: `0x${'ee'.repeat(32)}`, createdAt: 1_700_000_200_000 });
    const nonceOut = validAttempt({ id: ATTEMPT_4_ID, hash: `0x${'ff'.repeat(32)}`, createdAt: 1_700_000_150_000 });

    const resolutions: Record<string, ReturnType<typeof resolution>> = {
      [ATTEMPT_1_ID]: resolution('reverted'),
      [ATTEMPT_2_ID]: resolution('replaced'),
      [ATTEMPT_3_ID]: resolution('mismatch'),
      [ATTEMPT_4_ID]: resolution('nonce-consumed'),
    };
    const memoRecord: Record<string, string> = {
      [DIGEST]: 'Plain-object invoice memo',
    };

    const { container, rerender } = render(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA }}
        incomingRecords={[tinyWei, unknownToken, unknownTime]}
        outgoingAttempts={[revertedOut, replacedOut, mismatchOut, nonceOut]}
        attemptResolutions={resolutions}
        memos={memoRecord}
        locale="en-US"
        timeZone="UTC"
        queryOverride={{
          dateRange: { fromSeconds: 1_699_999_000, toSeconds: 1_700_001_000 },
          dateClock: 'block',
        }}
      />,
    );

    // Tiny amount uses `<0.000001` without `≈` and reveals exact on click (and toggles back off)
    expect(screen.getByText('<0.000001')).toBeTruthy();
    const exactBtn = screen.getByRole('button', { name: /^Exact amount/i });
    await user.click(exactBtn);
    expect(screen.getByText('0.000000000000000001')).toBeTruthy();
    await user.click(exactBtn);
    expect(screen.queryByText('0.000000000000000001')).toBeNull();

    // Imported history badge + plain-object memo looked up by invoiceRef
    expect(screen.getByText(/imported history/i)).toBeTruthy();
    expect(screen.getByText('Plain-object invoice memo')).toBeTruthy();
    // Exclusion notices for unknown time and other clock
    expect(screen.getByText(/no recorded time/i)).toBeTruthy();
    expect(screen.getByText(/different clock/i)).toBeTruthy();

    // Remove dateRange/dateClock override to inspect remaining rows
    rerender(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA }}
        incomingRecords={[tinyWei, unknownToken, unknownTime]}
        outgoingAttempts={[revertedOut, replacedOut, mismatchOut, nonceOut]}
        attemptResolutions={resolutions}
        memos={memoRecord}
      />,
    );
    const entries = screen.getByRole('list', { name: /Activity entries/i });
    expect(within(entries).getByText(/base units \(asset not recognised\)/i)).toBeTruthy();
    expect(within(entries).getByText(/Unverified observation/i)).toBeTruthy();
    expect(within(entries).getByText(/Time unknown/i)).toBeTruthy();
    expect(within(entries).getByText(/Failed \(reverted\)/i)).toBeTruthy();
    expect(within(entries).getByText(/Replaced by another transaction/i)).toBeTruthy();
    expect(within(entries).getByText(/differs from recorded call/i)).toBeTruthy();
    expect(within(entries).getByText(/nonce consumed/i)).toBeTruthy();

    // Direct locked prop transition from unlocked -> locked immediately clears rows
    rerender(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA }}
        incomingRecords={[tinyWei]}
        locked
      />,
    );
    expect(screen.queryByText(TX)).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Activity history is locked.');

    // Direct masked prop hides all digits/hashes/memos even without PrivacyProvider
    rerender(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, account: ACCOUNT, chainId: SEPOLIA }}
        incomingRecords={[tinyWei]}
        memos={memoRecord}
        masked
      />,
    );
    expect(container.textContent ?? '').not.toMatch(/[0-9]/);
    expect(container.outerHTML).not.toContain(TX);
    expect(container.outerHTML).not.toContain('Plain-object invoice memo');
  });

  it('contains zero stopped F04 merchant analytics (no totals, KPIs, charts, CSV export) and makes zero network calls', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network forbidden'));
    const r1 = validRecord({ transactionHash: TX, amountMinorUnits: '2000000' });
    const r2 = validRecord({ transactionHash: TX_2, amountMinorUnits: '3000000', logIndex: 4 });

    const { container } = render(
      <ActivityHistory
        scope={{ sellerKeyId: SELLER, chainId: SEPOLIA }}
        incomingRecords={[r1, r2]}
      />,
    );

    const text = container.textContent ?? '';
    // Individual rows appear (2 USDC, 3 USDC), NEVER an aggregate sum (5 USDC) or merchant dashboard chrome
    expect(text).toContain('2');
    expect(text).toContain('3');
    expect(text).not.toMatch(/total\s+(?:received|volume|revenue|sales|amount)/i);
    expect(text).not.toMatch(/merchant\s+dashboard|analytics|export\s+csv|download\s+csv|\bKPI\b/i);
    expect(container.querySelector('canvas, svg')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
