import { isAddress } from 'viem';
import { assertAccounting } from './accounting.js';
import { fail } from './errors.js';
import { assertChainAllowed } from './guard.js';
import type { AdapterRegistry } from './registry.js';
import type { EntryQuote, ExitRouteId, ExitRouteInfo, PreparedTx, RouteRequest } from './types.js';
import type { Vault } from './vault.js';

const MAX_UINT256 = (1n << 256n) - 1n;
/** Most transactions one entry may need (today: approve and deposit). */
const MAX_ENTRY_TXS = 16;
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const isNonZeroAddress = (v: unknown): v is string =>
  typeof v === 'string' && isAddress(v, { strict: false }) && v.toLowerCase() !== ZERO_ADDR;

/** One ordered step of a plan. */
export interface PlanStep {
  readonly kind: 'sweep-direct' | 'approve' | 'deposit' | 'shield' | 'wait' | 'exit' | 'emergency-exit';
  readonly description: string;
  readonly tx?: PreparedTx;
}

/** Result of {@link planRoute}. Nothing in it has been signed or sent. */
export interface RoutePlan {
  readonly routeId: ExitRouteId | 'none';
  readonly steps: readonly PlanStep[];
  readonly info: ExitRouteInfo | null;
  /** Limits (N1-N6) and warnings the UI must show before entry. */
  readonly warnings: readonly string[];
  /** False until the user acknowledged the limits (EP-UX-1). */
  readonly entryEnabled: boolean;
  readonly quote?: EntryQuote;
}

export interface PlanOptions {
  /** User ticked the acknowledgement for this route's limits. Default false. */
  readonly acknowledged?: boolean;
  /** When given, deposits into a scope whose scan is incomplete are refused (EP-VAULT-4). */
  readonly vault?: Vault;
}

/**
 * Builds an ordered, unsigned plan for sweeping through a pool route.
 *
 * `routeId` has no default: `undefined` throws (EP-GEN-7). `'none'` returns today's direct sweep (EP-0 control,
 * EP-INT-1) and touches no adapter. For pool routes the chain is checked first (EP-GEN-1), request fields and
 * S1 signer identity are validated, the route must be registered with a manifest entry, its `health()` must say
 * `active` (EP-GEN-5), entry quote accounting must conserve value, every prepared transaction must be valid
 * and come from S1 (EP-PP-1 generalised), and the chain id must match.
 *
 * @param registry Adapter registry.
 * @param request Route request. It is read once, so a later change by the caller has no effect.
 * @param routeId Explicit route.
 * @param opts Options.
 * @returns A plan whose `entryEnabled` is true only when `acknowledged` is true.
 * @throws ExternalPoolError ROUTE_REQUIRED, CHAIN_NOT_ALLOWED, ROUTE_NOT_AVAILABLE, POOL_NOT_ACTIVE, NOT_SUPPORTED,
 *   DEPOSITOR_MISMATCH, SCOPE_INCOMPLETE, INVALID_INPUT, ACCOUNTING_MISMATCH, SDK_OUTPUT_REJECTED.
 * @security Never selects or switches a route on its own (spec G2, EP-GEN-7).
 */
export async function planRoute(
  registry: AdapterRegistry,
  request: RouteRequest,
  routeId: ExitRouteId | 'none' | undefined,
  opts: PlanOptions = {},
): Promise<RoutePlan> {
  if (routeId === undefined) return fail('ROUTE_REQUIRED', 'an explicit route is required');
  if (routeId === 'none') {
    return {
      routeId: 'none',
      steps: [{ kind: 'sweep-direct', description: 'Direct sweep to your destination (no pool).' }],
      info: null,
      warnings: [],
      entryEnabled: true,
    };
  }
  if (typeof request !== 'object' || request === null) return fail('INVALID_INPUT', 'route request must be an object');
  const req: RouteRequest = Object.freeze({ ...request, stealth: Object.freeze({ ...request.stealth }) });
  assertChainAllowed(req.chainId);
  if (typeof req.amount !== 'bigint' || req.amount <= 0n || req.amount > MAX_UINT256) {
    return fail('INVALID_INPUT', 'amount must be in 1..2^256-1');
  }
  if (!isNonZeroAddress(req.stealth?.address) || !isNonZeroAddress(req.stealth?.signer?.address) || req.stealth.signer.address.toLowerCase() !== req.stealth.address.toLowerCase()) {
    return fail('DEPOSITOR_MISMATCH', 'stealth signer does not match the one-time address');
  }
  if (req.asset !== 'native' && !isNonZeroAddress(req.asset)) {
    return fail('INVALID_INPUT', 'invalid request asset');
  }
  if (req.destination !== 'derive-fresh' && !isNonZeroAddress(req.destination)) {
    return fail('INVALID_INPUT', 'invalid request destination');
  }

  const adapter = registry.get(routeId, req.chainId);
  if (adapter.id !== routeId) return fail('ROUTE_UNKNOWN', 'adapter route id mismatch');
  const info = adapter.info();
  if (info.id !== routeId) return fail('ROUTE_UNKNOWN', 'adapter info route id mismatch');
  if (!info.available) return fail('ROUTE_NOT_AVAILABLE', info.unavailableReason ?? 'route is not available');
  const h = await adapter.health(req.chainId);
  if (h.lifecycle !== 'active') {
    return fail('POOL_NOT_ACTIVE', `pool is ${h.lifecycle}${h.reason === undefined ? '' : `: ${h.reason}`}`);
  }
  if (opts.vault !== undefined) opts.vault.assertDepositAllowed(`${routeId}:${String(req.chainId)}`);
  const sup = await adapter.supports({ chainId: req.chainId, asset: req.asset });
  if (!sup.supported) return fail('NOT_SUPPORTED', sup.reason ?? 'asset not supported');
  if (sup.minAmount !== undefined && req.amount < sup.minAmount) return fail('NOT_SUPPORTED', 'amount is below the pool minimum');

  const rawQuote = await adapter.quoteEntry(req);
  if (typeof rawQuote !== 'object' || rawQuote === null) return fail('INVALID_INPUT', 'entry quote does not match the request');
  // The copy is checked, handed to prepareEntry and shown to the user. The adapter may still hold the original.
  const quote: EntryQuote = Object.freeze({ ...rawQuote, fee: Object.freeze({ ...rawQuote.fee }), adapterData: Object.freeze({ ...rawQuote.adapterData }) });
  if (
    quote.routeId !== routeId ||
    quote.chainId !== req.chainId ||
    quote.asset !== req.asset ||
    quote.amount !== req.amount
  ) {
    return fail('INVALID_INPUT', 'entry quote does not match the request');
  }
  assertAccounting(req.amount, quote.creditedAmount, quote.feeAmount);

  const txs = await adapter.prepareEntry(req, quote);
  if (!Array.isArray(txs) || txs.length === 0) return fail('INVALID_INPUT', 'adapter prepared no entry transactions');
  if (txs.length > MAX_ENTRY_TXS) return fail('SDK_OUTPUT_REJECTED', 'adapter prepared too many entry transactions');
  let totalValue = 0n;
  const checked: PreparedTx[] = [];
  for (let i = 0; i < txs.length; i++) {
    if (!Object.hasOwn(txs, i)) return fail('INVALID_INPUT', 'prepared transactions array is sparse');
    const raw = txs[i];
    if (typeof raw !== 'object' || raw === null) return fail('INVALID_INPUT', 'prepared transaction must be an object');
    // One read per field: the plan carries the values that were checked.
    const tx: PreparedTx = Object.freeze({ ...raw });
    if (tx.kind !== undefined && tx.kind !== 'approve' && tx.kind !== 'deposit' && tx.kind !== 'shield') {
      return fail('SDK_OUTPUT_REJECTED', 'unexpected prepared transaction kind for entry');
    }
    if (
      !isNonZeroAddress(tx.from) ||
      tx.from.toLowerCase() !== req.stealth.address.toLowerCase()
    ) {
      return fail('DEPOSITOR_MISMATCH', 'prepared transaction is not sent from the one-time address');
    }
    if (typeof tx.description !== 'string') return fail('SDK_OUTPUT_REJECTED', 'prepared transaction has no description');
    if (tx.chainId !== req.chainId) return fail('CHAIN_NOT_ALLOWED', 'prepared transaction targets a different chain');
    if (!isNonZeroAddress(tx.to)) {
      return fail('INVALID_INPUT', 'prepared transaction target is invalid');
    }
    if (typeof tx.data !== 'string' || !HEX_BYTES.test(tx.data)) {
      return fail('INVALID_INPUT', 'prepared transaction calldata is invalid');
    }
    if (typeof tx.value !== 'bigint' || tx.value < 0n) {
      return fail('ACCOUNTING_MISMATCH', 'prepared transaction value must be a non-negative bigint');
    }
    if ((req.asset !== 'native' || tx.kind === 'approve') && tx.value !== 0n) {
      return fail('ACCOUNTING_MISMATCH', 'non-native or approve entry tx must carry zero native value');
    }
    totalValue += tx.value;
    if (totalValue > req.amount) {
      return fail('ACCOUNTING_MISMATCH', 'prepared transaction value exceeds request amount');
    }
    checked.push(tx);
  }
  const steps: PlanStep[] = checked.map((tx) => ({
    kind: tx.kind === 'approve' ? 'approve' : tx.kind === 'shield' ? 'shield' : 'deposit',
    description: tx.description,
    tx,
  }));
  steps.push({ kind: 'wait', description: 'Wait. More time and more deposits in the pool make matching harder (advice only).' });
  steps.push({ kind: 'exit', description: 'Exit to a fresh destination address.' });
  steps.push({ kind: 'emergency-exit', description: 'Emergency exit that needs no relayer, broadcaster or list provider.' });
  return {
    routeId,
    steps,
    info,
    warnings: [...info.whatItDoesNotHide, ...(info.auditStatus === 'unknown' || info.auditStatus === 'none-found' ? ['No audit report was found for this pool.'] : [])],
    entryEnabled: opts.acknowledged === true,
    quote,
  };
}
