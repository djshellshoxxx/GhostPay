import {
  EXIT_ROUTE_INFO, ExternalPoolError, assertAccounting, assertArtifactHashes, assertChainAllowed, assertSameAddress, computeNoteId, fail, feeFloor, findEntry, roundToHour, verifyCodeHashes,
  type AssetId, type ChainReader, type EntryQuote, type ExitOptions, type ExitQuote, type ExitResult, type ExitRouteInfo, type ExitTransport,
  type ExternalPoolAdapter, type ManifestEntry, type PoolLifecycle, type PoolManifest, type PoolNote, type PreparedTx, type RouteRequest, type ScanContext,
  type SupportResult, type TxReceiptLike,
} from '@ghostpay/external-pools';
import type { SecretBox } from '@ghostpay/secret-box';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { decodeEventLog, decodeFunctionResult, encodeFunctionData, toEventSelector, type Address, type Hex } from 'viem';
import { MAX_UINT120, SNARK_SCALAR_FIELD, TOKEN_ERC20, erc20Abi, railgunAbi } from './abi.js';
import { withEntropyAsync } from './derive.js';
import { checkPoiStatus, checkShieldTx, checkUnshieldTx, guarded, readFields, sdkReject, within } from './sdk-output.js';
import type { BroadcasterFee, PoiStatus, PopulatedTx, RailgunWalletPort, RgNoteData } from './types.js';
import {
  assertRegularSecretBox,
  canonicalDec,
  checkedAddress,
  isHex32,
  isHexBytes,
  isNonZeroAddress,
  normalizedAddress,
  parsePlainJsonObject,
} from './validate.js';

const SHIELD_TOPIC = toEventSelector(railgunAbi.find((x) => x.type === 'event') as never);
const MAX_UINT256 = (1n << 256n) - 1n;
/** 65-byte ECDSA signature (r, s, v). */
const SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/;
const ZERO_HEX32 = `0x${'0'.repeat(64)}`;
/**
 * `getShieldPrivateKeySignatureMessage()` of `@railgun-community/wallet` 11.3.5 (engine 9.9.1, `ShieldNote`), read on
 * 2026-12-30. The SDK marks it as a constant that must not change. The one-time address signs nothing else here.
 */
const SHIELD_KEY_MESSAGE = 'RAILGUN_SHIELD';
/** Life of a self-broadcast quote. It covers a proof on a slow device. */
const SELF_QUOTE_TTL_MS = 600_000;
/** Longest wait for a proof-of-innocence status that is only shown, not needed. */
const POI_DISPLAY_TIMEOUT_MS = 5_000;
/** Longest wait for the wallet to confirm that it owns a shield that is already mined. */
const OWNERSHIP_TIMEOUT_MS = 10_000;
/** Longest wait for the reply of a broadcaster after the hand-over. */
const BROADCAST_REPLY_TIMEOUT_MS = 120_000;
/** Longest wait for the SDK to close its iterator. */
const CLOSE_TIMEOUT_MS = 1_000;
/** Shields of the user one rescan may yield. */
const MAX_OWN_SHIELDS = 10_000;
/** Rows one rescan may yield, also from other senders. The SDK decides when the iteration ends, so there must be a limit. */
const MAX_SCANNED_ROWS = 250_000;
const SHIELD_FIELDS = ['txHash', 'logIndex', 'blockNumber', 'token', 'amount', 'spent', 'spentBlock', 'treeNumber', 'position', 'fee', 'depositor'] as const;

/** Dependencies of {@link RailgunAdapter}. All I/O is injected (EP-GEN-2). */
export interface RailgunDeps {
  readonly manifest: PoolManifest;
  readonly chain: ChainReader;
  readonly wallet: RailgunWalletPort;
  /** Upper bound for the on-chain shield and unshield fee in bps (EP-RG-4). Default 100. */
  readonly maxFeeBps?: number;
  /** Upper bound for the broadcaster fee in bps of the exited amount (EP-RG-5). Default 100. */
  readonly maxBroadcasterFeeBps?: number;
  /** Confirmations before a note is `confirmed`. Default 2. */
  readonly minConfirmations?: number;
  readonly clock?: () => number;
}

const big = (v: string, what: string): bigint => canonicalDec(v, what, MAX_UINT256);

function rgData(bytes: Uint8Array): RgNoteData {
  let raw: string;
  try {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > 16_384) {
      return fail('INVALID_INPUT', 'bad Railgun note data');
    }
    raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (err) {
    if (err instanceof Error && err.name === 'ExternalPoolError') throw err;
    return fail('INVALID_INPUT', 'bad Railgun note data');
  }
  const o = parsePlainJsonObject(raw, ['v', 'proxy', 'token', 'treeNumber', 'position', 'shieldFee']);
  if (o['v'] !== 1) return fail('INVALID_INPUT', 'bad Railgun note data');
  const proxy = checkedAddress(o['proxy'], 'proxy', 'INVALID_INPUT');
  const token = checkedAddress(o['token'], 'token', 'INVALID_INPUT');
  canonicalDec(o['treeNumber'], 'treeNumber', MAX_UINT256);
  canonicalDec(o['position'], 'position', MAX_UINT256);
  canonicalDec(o['shieldFee'], 'shieldFee', MAX_UINT256);
  return {
    v: 1,
    proxy,
    token,
    treeNumber: o['treeNumber'] as string,
    position: o['position'] as string,
    shieldFee: o['shieldFee'] as string,
  };
}

function checkedNow(nowMs: number): number {
  if (!Number.isFinite(nowMs) || nowMs < 0) return fail('INVALID_INPUT', 'clock returned an invalid timestamp');
  return nowMs;
}

function assertFresh(q: ExitQuote, nowMs: number): void {
  if (!Number.isFinite(q.expiresAt) || checkedNow(nowMs) > q.expiresAt) fail('RELAYER_REJECTED', 'quote expired');
}

/** The expiry is caller input. Quotes of an earlier version had none, so a longer life than a new quote gets is refused. */
function assertFreshSelfQuote(q: ExitQuote, nowMs: number): void {
  assertFresh(q, nowMs);
  if (q.expiresAt > nowMs + SELF_QUOTE_TTL_MS) fail('RELAYER_REJECTED', 'the quote has no valid expiry; ask for a new quote');
}

/**
 * The engine looks for coins in one note tree at a time and may pass over the exact coin of another tree (DEVIATIONS item
 * 18). Paying with other coins would finish other notes, and change would be a private note that this package does not list.
 */
function assertExactCoin(exactCoin: boolean): void {
  if (!exactCoin) fail('NOTE_STATE', 'the wallet would pay with other private coins than the one of this note; exit your newer notes first, or use the emergency exit');
}

/** Reads the request once. A later change by the caller, for example while the signer prompt is open, has no effect. */
function readRequest(r: RouteRequest) {
  const { chainId, asset, amount, rootSeed } = r;
  const { address, signer } = { ...r.stealth };
  return { chainId, asset, amount, rootSeed, address, signer };
}

/**
 * @param d Note data (no secrets).
 */
export function encodeRgData(d: RgNoteData): Uint8Array {
  return utf8ToBytes(JSON.stringify(d));
}

/**
 * @param bytes `PoolNote.adapterData`.
 * @throws ExternalPoolError INVALID_INPUT.
 */
export function decodeRgData(bytes: Uint8Array): RgNoteData {
  return rgData(bytes);
}

/**
 * `EP-2`: Railgun adapter.
 *
 * Entry is `approve(proxy, amount)` plus `RailgunSmartWallet.shield` sent by the stealth address S1. Because the SDK is
 * third-party code, every transaction it returns is decoded and compared with the request before it is handed on: target
 * contract, token, amount and (for unshields) the destination (EP-RG-2, EP-RG-5). Fees are read from the proxy and capped
 * (EP-RG-4). Only ERC-20 tokens are supported (native coin would need a wrap step that is not implemented).
 *
 * @security The real SDK glue is NOT part of this package and nothing here has run against a Railgun testnet, PPOI node or
 *   broadcaster [UNVERIFIED]. The Railgun contracts are upgradeable by Railgun governance and are not audited by GhostPay (N6).
 */
export class RailgunAdapter implements ExternalPoolAdapter {
  public readonly id = 'railgun' as const;
  public readonly schema = 1;
  /** The engine picks coins by amount, not by note. */
  public readonly spendsByAmount = true;
  private readonly manifest: PoolManifest;
  private readonly chain: ChainReader;
  private readonly wallet: RailgunWalletPort;
  private readonly maxFeeBps: number;
  private readonly maxBroadcasterFeeBps: number;
  private readonly minConfirmations: number;
  private readonly clock: () => number;
  /** Notes given to a broadcaster by this instance. The vault state is the lasting guard; this one also stops a double call. */
  private readonly handedOver = new Set<string>();

  /** @param d Dependencies. Limits are copied, so later changes of `d` have no effect. */
  public constructor(d: RailgunDeps) {
    if (typeof d !== 'object' || d === null || Array.isArray(d)) fail('INVALID_INPUT', 'Railgun dependencies must provide manifest, chain, and wallet');
    const { manifest, chain, wallet, maxFeeBps = 100, maxBroadcasterFeeBps = 100, minConfirmations = 2, clock = () => Date.now() } = d;
    if (typeof manifest !== 'object' || manifest === null || typeof chain !== 'object' || chain === null || typeof wallet !== 'object' || wallet === null) {
      fail('INVALID_INPUT', 'Railgun dependencies must provide manifest, chain, and wallet');
    }
    if (!Number.isInteger(maxFeeBps) || maxFeeBps < 0 || maxFeeBps > 10_000) fail('INVALID_INPUT', 'maxFeeBps must be an integer in 0..10000');
    if (!Number.isInteger(maxBroadcasterFeeBps) || maxBroadcasterFeeBps < 0 || maxBroadcasterFeeBps > 10_000) {
      fail('INVALID_INPUT', 'maxBroadcasterFeeBps must be an integer in 0..10000');
    }
    if (!Number.isSafeInteger(minConfirmations) || minConfirmations < 0) fail('INVALID_INPUT', 'minConfirmations must be a non-negative safe integer');
    if (typeof clock !== 'function') fail('INVALID_INPUT', 'clock must be a function');
    this.manifest = manifest;
    this.chain = chain;
    this.wallet = wallet;
    this.maxFeeBps = maxFeeBps;
    this.maxBroadcasterFeeBps = maxBroadcasterFeeBps;
    this.minConfirmations = minConfirmations;
    this.clock = clock;
  }

  public info(): ExitRouteInfo {
    return { ...EXIT_ROUTE_INFO.railgun, chains: this.manifest.entries.filter((e) => e.route === 'railgun').map((e) => e.chainId) };
  }

  private entryFor(chainId: number): ManifestEntry {
    const e = findEntry(this.manifest, 'railgun', chainId);
    if (e === undefined) return fail('ROUTE_NOT_AVAILABLE', `Railgun has no manifest entry on chain ${String(chainId)}`);
    if (e.status !== 'verified') return fail('POOL_NOT_ACTIVE', 'Railgun manifest entry is unverified (code hashes not pinned)');
    return e;
  }

  private async proxy(chainId: number, verifyCode: boolean): Promise<{ entry: ManifestEntry; proxy: Address }> {
    const entry = this.entryFor(chainId);
    if (verifyCode) await guarded('getCode', () => verifyCodeHashes(this.chain, entry));
    const proxy = checkedAddress(entry.contracts['proxy'], 'manifest proxy', 'MANIFEST_MISMATCH');
    return { entry, proxy };
  }

  private async fee(chainId: number, proxy: Address, which: 'shieldFee' | 'unshieldFee', capped: boolean): Promise<number> {
    const out = await guarded(which, () => this.chain.call(chainId, proxy, encodeFunctionData({ abi: railgunAbi, functionName: which })));
    if (!isHexBytes(out) || out === '0x') {
      return fail('STATE_UNAVAILABLE', `empty RPC fee response for ${which}`);
    }
    let bps: bigint;
    try {
      const decoded = decodeFunctionResult({ abi: railgunAbi, functionName: which, data: out });
      if (typeof decoded !== 'bigint' || decoded < 0n || decoded > BigInt(Number.MAX_SAFE_INTEGER)) {
        return fail('STATE_UNAVAILABLE', `invalid ${which} returned by proxy`);
      }
      bps = decoded;
    } catch {
      return fail('STATE_UNAVAILABLE', `could not decode ${which} from proxy`);
    }
    const cap = this.maxFeeBps;
    if (capped && bps > BigInt(cap)) return fail('FEE_TOO_HIGH', `${which} of ${bps.toString()} bps exceeds the limit of ${String(cap)} bps`);
    return Number(bps);
  }

  public async health(chainId?: number): Promise<{ lifecycle: PoolLifecycle; reason?: string }> {
    if (chainId !== undefined) assertChainAllowed(chainId);
    const entries = this.manifest.entries.filter((e) => e.route === 'railgun' && (chainId === undefined || e.chainId === chainId));
    if (entries.length === 0) return { lifecycle: 'unknown', reason: 'no manifest entry' };
    if (entries.some((e) => e.status !== 'verified')) return { lifecycle: 'unknown', reason: 'manifest entry is unverified' };
    try {
      for (const e of entries) {
        await verifyCodeHashes(this.chain, e);
        await this.fee(e.chainId, e.contracts['proxy'] as Address, 'shieldFee', true);
      }
    } catch {
      return { lifecycle: 'unknown', reason: 'could not verify the deployment or its fees' };
    }
    return { lifecycle: 'active' };
  }

  public supports(q: { chainId: number; asset: AssetId }): Promise<SupportResult> {
    assertChainAllowed(q.chainId);
    if (q.asset === 'native') return Promise.resolve({ supported: false, reason: 'native coin must be wrapped first; the wrap step is not implemented' });
    if (findEntry(this.manifest, 'railgun', q.chainId) === undefined) return Promise.resolve({ supported: false, reason: 'no manifest entry on this chain' });
    return Promise.resolve({ supported: true });
  }

  /* ---------- entry ---------- */

  private async verifyArtifacts(entry: ManifestEntry): Promise<void> {
    if (entry.artifactSha256 === undefined || Object.keys(entry.artifactSha256).length === 0) {
      return fail('ARTIFACT_HASH_MISMATCH', 'manifest pins no artifact hashes');
    }
    await guarded('artifactDigests', async () => { assertArtifactHashes(entry, await this.wallet.artifactDigests()); });
  }

  /** Opens the wallet for the seed and checks the record the SDK returns. */
  private async openWallet(seed: SecretBox): Promise<{ walletId: string; railgunAddress: string }> {
    const w: unknown = await withEntropyAsync(seed, (e) => guarded('openWallet', () => this.wallet.openWallet(e)));
    const { walletId, railgunAddress } = readFields(w, ['walletId', 'railgunAddress'], 'wallet record');
    if (typeof walletId !== 'string' || walletId.length === 0) return sdkReject('wallet id is missing');
    if (typeof railgunAddress !== 'string' || !railgunAddress.startsWith('0zk')) return sdkReject('wallet address is not a 0zk address');
    return { walletId, railgunAddress };
  }

  public async quoteEntry(request: RouteRequest): Promise<EntryQuote> {
    const r = readRequest(request);
    assertChainAllowed(r.chainId);
    if (r.asset === 'native') return fail('NOT_SUPPORTED', 'native coin must be wrapped first; the wrap step is not implemented');
    checkedAddress(r.asset, 'asset', 'INVALID_INPUT');
    if (typeof r.amount !== 'bigint' || r.amount < 1n || r.amount > MAX_UINT120) {
      return fail('INVALID_INPUT', 'amount must be in 1..2^120-1');
    }
    const { proxy } = await this.proxy(r.chainId, true);
    const bps = await this.fee(r.chainId, proxy, 'shieldFee', true);
    const feeAmount = feeFloor(r.amount, bps);
    return {
      routeId: 'railgun', chainId: r.chainId, asset: r.asset, amount: r.amount, feeAmount, creditedAmount: r.amount - feeAmount,
      fee: { entryFeeBps: bps, exitFeeBps: null, relayerFeeBps: null, source: 'RailgunSmartWallet.shieldFee()' },
      adapterData: { proxy, token: r.asset, shieldFeeBps: String(bps) },
    };
  }

  public async prepareEntry(request: RouteRequest, q: EntryQuote): Promise<PreparedTx[]> {
    const r = readRequest(request);
    assertChainAllowed(r.chainId);
    if (r.asset === 'native') return fail('NOT_SUPPORTED', 'native coin must be wrapped first; the wrap step is not implemented');
    const token = checkedAddress(r.asset, 'asset', 'INVALID_INPUT');
    const { address, signer } = r;
    if (!isNonZeroAddress(address) || !isNonZeroAddress(signer?.address)) {
      return fail('DEPOSITOR_MISMATCH', 'stealth signer is not a valid non-zero address');
    }
    if (signer.address.toLowerCase() !== address.toLowerCase()) return fail('DEPOSITOR_MISMATCH', 'signer is not the one-time address');
    if (signer.signMessage === undefined) return fail('NOT_SUPPORTED', 'the stealth signer cannot sign messages (needed for the shield key)');
    if (
      typeof q !== 'object' ||
      q === null ||
      typeof q.adapterData !== 'object' ||
      q.adapterData === null ||
      q.routeId !== 'railgun' ||
      q.chainId !== r.chainId ||
      q.asset.toLowerCase() !== token.toLowerCase() ||
      q.amount !== r.amount
    ) {
      return fail('INVALID_INPUT', 'quote does not match the request');
    }
    assertRegularSecretBox(r.rootSeed);
    // The quote is caller input and may be old: read the code hash and the fee again (EP-GEN-4, EP-RG-4).
    const { entry, proxy } = await this.proxy(r.chainId, true);
    assertSameAddress('proxy', proxy, q.adapterData['proxy'] ?? '0x');
    const feeAmount = feeFloor(r.amount, await this.fee(r.chainId, proxy, 'shieldFee', true));
    if (q.feeAmount !== feeAmount || q.creditedAmount !== r.amount - feeAmount) {
      return fail('ACCOUNTING_MISMATCH', 'the shield fee differs from the quote; ask for a new quote');
    }
    await this.verifyArtifacts(entry);
    const message: unknown = await guarded('shieldMessage', () => this.wallet.shieldMessage());
    if (message !== SHIELD_KEY_MESSAGE) return sdkReject('the shield key message is not the one of the pinned SDK');
    const signature = await signer.signMessage(SHIELD_KEY_MESSAGE);
    if (typeof signature !== 'string' || !SIGNATURE_RE.test(signature)) return fail('INVALID_INPUT', 'the stealth signer returned a malformed signature');
    const shieldPrivateKey = await guarded('shieldKeyFromSignature', () => this.wallet.shieldKeyFromSignature(signature));
    if (!isHex32(shieldPrivateKey) || shieldPrivateKey === ZERO_HEX32) return sdkReject('shield key is malformed');
    const wallet = await this.openWallet(r.rootSeed);
    const tx = checkShieldTx(
      await guarded('populateShield', () => this.wallet.populateShield({ chainId: r.chainId, shieldPrivateKey, railgunAddress: wallet.railgunAddress, token, amount: r.amount })),
      proxy, token, r.amount,
    );
    const from = normalizedAddress(address, 'stealth address');
    return [
      {
        kind: 'approve', from, to: token, value: 0n, chainId: r.chainId, description: 'Approve exactly this amount to the Railgun contract',
        data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [proxy, r.amount] }),
      },
      { kind: 'shield', from, to: proxy, data: tx.data, value: 0n, chainId: r.chainId, description: 'Shield into Railgun from your one-time address' },
    ];
  }

  public async recordEntry(request: RouteRequest, q: EntryQuote, rx: TxReceiptLike): Promise<PoolNote> {
    const r = readRequest(request);
    assertChainAllowed(r.chainId);
    if (r.asset === 'native') return fail('NOT_SUPPORTED', 'native coin must be wrapped first; the wrap step is not implemented');
    const token = checkedAddress(r.asset, 'asset', 'INVALID_INPUT');
    const { address, signer } = r;
    if (!isNonZeroAddress(address) || !isNonZeroAddress(signer?.address)) {
      return fail('DEPOSITOR_MISMATCH', 'stealth address is invalid');
    }
    assertRegularSecretBox(r.rootSeed);
    if (typeof q !== 'object' || q === null || typeof q.adapterData !== 'object' || q.adapterData === null) {
      return fail('INVALID_INPUT', 'entry quote is invalid');
    }
    const receipt = { ...rx };
    if (receipt.status !== 'success') {
      return fail('RECEIPT_INVALID', 'shield transaction reverted');
    }
    if (!isHex32(receipt.transactionHash)) return fail('RECEIPT_INVALID', 'shield receipt txHash is malformed');
    if (typeof receipt.blockNumber !== 'bigint' || receipt.blockNumber < 0n) {
      return fail('RECEIPT_INVALID', 'shield receipt blockNumber is invalid');
    }
    if (!Number.isSafeInteger(receipt.confirmations) || receipt.confirmations < 0) {
      return fail('RECEIPT_INVALID', 'shield receipt confirmations are invalid');
    }
    const isUnknownArray: (v: unknown) => v is readonly unknown[] = Array.isArray;
    if (!isUnknownArray(receipt.logs)) return fail('RECEIPT_INVALID', 'shield receipt logs are invalid');
    const rawLogs = receipt.logs;
    if (
      !isNonZeroAddress(receipt.from) ||
      receipt.from.toLowerCase() !== address.toLowerCase() ||
      signer.address.toLowerCase() !== address.toLowerCase()
    ) {
      return fail('DEPOSITOR_MISMATCH', 'shield was not sent from the one-time address');
    }
    const { proxy } = await this.proxy(r.chainId, false);
    assertSameAddress('proxy', proxy, q.adapterData['proxy'] ?? '0x');
    const log = rawLogs.find(
      (l) => l !== null && typeof l === 'object' && typeof l.address === 'string' && l.address.toLowerCase() === proxy.toLowerCase() && isUnknownArray(l.topics) && l.topics[0] === SHIELD_TOPIC,
    );
    if (log === undefined) return fail('RECEIPT_INVALID', 'no Shield log from the pinned proxy');
    if (!Number.isSafeInteger(log.logIndex) || log.logIndex < 0) {
      return fail('RECEIPT_INVALID', 'shield log index is invalid');
    }
    if (!isHexBytes(log.data)) return fail('RECEIPT_INVALID', 'undecodable Shield log');
    let evArgs:
      | {
          readonly treeNumber: bigint;
          readonly startPosition: bigint;
          readonly commitments: readonly { readonly token: { readonly tokenType: number; readonly tokenAddress: Address }; readonly value: bigint }[];
          readonly fees: readonly bigint[];
        }
      | undefined;
    try {
      const ev = decodeEventLog({ abi: railgunAbi, eventName: 'Shield', data: log.data, topics: [...log.topics] as [Hex] });
      evArgs = ev.args;
    } catch {
      return fail('RECEIPT_INVALID', 'undecodable Shield log');
    }
    const args = evArgs;
    if (args === undefined || args.treeNumber < 0n || args.startPosition < 0n) {
      return fail('RECEIPT_INVALID', 'undecodable Shield log');
    }
    const mine = args.commitments.map((c, i) => ({ c, i })).filter((x) => x.c.token.tokenType === TOKEN_ERC20 && x.c.token.tokenAddress.toLowerCase() === token.toLowerCase());
    const hit = mine[0];
    if (mine.length !== 1 || hit === undefined) return fail('RECEIPT_INVALID', 'expected exactly one shielded note for this token in the log');
    const credited = hit.c.value;
    if (credited <= 0n || credited > r.amount || credited >= SNARK_SCALAR_FIELD) {
      return fail('RECEIPT_INVALID', 'credited value is outside valid note range');
    }
    const fee = args.fees[hit.i];
    if (typeof fee !== 'bigint' || fee < 0n) {
      return fail('RECEIPT_INVALID', 'missing or negative shield fee');
    }
    if (credited + fee !== r.amount) return fail('RECEIPT_INVALID', 'the shielded value plus its fee is not the requested amount');
    const nowMs = checkedNow(this.clock());
    const data: RgNoteData = { v: 1, proxy, token, treeNumber: args.treeNumber.toString(), position: (args.startPosition + BigInt(hit.i)).toString(), shieldFee: fee.toString() };
    // The shield is mined. If the wallet does not answer in time, keep the note as `pending` instead of losing track of it.
    const owned = await within(OWNERSHIP_TIMEOUT_MS, () => this.ownsShield(r.rootSeed, r.chainId, receipt.transactionHash, token), false);
    return {
      noteId: computeNoteId('railgun', r.chainId, receipt.transactionHash, log.logIndex),
      routeId: 'railgun', chainId: r.chainId, asset: token, depositedAmount: credited, depositor: normalizedAddress(address, 'stealth address'),
      depositTx: receipt.transactionHash, depositBlock: receipt.blockNumber,
      state: owned && receipt.confirmations >= this.minConfirmations ? 'confirmed' : 'pending',
      adapterData: encodeRgData(data), createdAt: roundToHour(Math.floor(nowMs / 1000)),
    };
  }

  private async ownsShield(seed: SecretBox, chainId: number, txHash: Hex, token: Address): Promise<boolean> {
    const { walletId } = await this.openWallet(seed);
    const answer: unknown = await this.wallet.ownsShield({ walletId, chainId, txHash, token });
    return answer === true;
  }

  /* ---------- exit ---------- */

  private seedFrom(seed: SecretBox | undefined): SecretBox {
    if (seed === undefined) return fail('INVALID_INPUT', 'the root seed is needed to open the Railgun wallet');
    assertRegularSecretBox(seed);
    return seed;
  }

  /** EP-RG-5: bound the broadcaster's fee in token and amount. */
  private checkBroadcasterFee(raw: unknown, token: Address, amount: bigint, userMaxBps: number | undefined): BroadcasterFee {
    if (userMaxBps !== undefined && (!Number.isInteger(userMaxBps) || userMaxBps < 0 || userMaxBps > 10_000)) {
      return fail('INVALID_INPUT', 'maxFeeBps must be an integer in 0..10000');
    }
    const { feeToken, feeAmount } = readFields(raw, ['feeToken', 'feeAmount'], 'broadcaster fee');
    if (!isNonZeroAddress(feeToken)) return fail('FEE_TOO_HIGH', 'the broadcaster fee token is invalid');
    if (feeToken.toLowerCase() !== token.toLowerCase()) return fail('FEE_TOO_HIGH', 'the broadcaster asks to be paid in another token');
    if (typeof feeAmount !== 'bigint') return fail('SDK_OUTPUT_REJECTED', 'broadcaster feeAmount must be a bigint');
    const cap = BigInt(Math.min(this.maxBroadcasterFeeBps, userMaxBps ?? 10_000));
    if (feeAmount < 0n || feeAmount * 10_000n > cap * amount) return fail('FEE_TOO_HIGH', 'the broadcaster fee exceeds your limit');
    return { feeToken, feeAmount };
  }

  private async poiStatus(walletId: string, chainId: number, token: Address): Promise<PoiStatus> {
    return checkPoiStatus(await guarded('poiStatus', () => this.wallet.poiStatus({ walletId, chainId, token })));
  }

  /** Status for display only. The self-sent path needs no list provider, so a silent or failing one must not stop it (EP-RG-7). */
  private shownPoiStatus(walletId: string, chainId: number, token: Address): Promise<PoiStatus | 'unknown'> {
    return within(POI_DISPLAY_TIMEOUT_MS, () => this.poiStatus(walletId, chainId, token), 'unknown' as const);
  }

  private populateUnshield(a: Parameters<RailgunWalletPort['populateUnshield']>[0]): Promise<PopulatedTx> {
    return guarded('populateUnshield', () => this.wallet.populateUnshield(a));
  }

  public async quoteExit(note: PoolNote, options: ExitOptions): Promise<ExitQuote> {
    if (typeof note !== 'object' || note === null) return fail('NOTE_STATE', 'note is missing');
    const n = { ...note };
    assertChainAllowed(n.chainId);
    if (n.routeId !== 'railgun' || n.state !== 'confirmed') return fail('NOTE_STATE', 'note is not confirmed');
    if (typeof n.depositedAmount !== 'bigint' || n.depositedAmount <= 0n || n.depositedAmount >= SNARK_SCALAR_FIELD) {
      return fail('NOTE_STATE', 'note amount is outside valid range');
    }
    if (typeof options !== 'object' || options === null) return fail('INVALID_INPUT', 'exit options must be an object');
    const o = { ...options };
    if (o.maxFeeBps !== undefined && (!Number.isInteger(o.maxFeeBps) || o.maxFeeBps < 0 || o.maxFeeBps > 10_000)) {
      return fail('INVALID_INPUT', 'maxFeeBps must be an integer in 0..10000');
    }
    const dest = checkedAddress(o.destination, 'destination', 'INVALID_INPUT');
    const d = rgData(n.adapterData);
    const token = checkedAddress(d.token, 'token', 'INVALID_INPUT');
    if (typeof n.asset !== 'string' || n.asset.toLowerCase() !== token.toLowerCase()) {
      return fail('NOTE_STATE', 'note asset differs from Railgun token data');
    }
    const { proxy } = await this.proxy(n.chainId, false);
    assertSameAddress('proxy', proxy, d.proxy);
    const unshieldBps = await this.fee(n.chainId, proxy, 'unshieldFee', true);
    const unshieldFee = feeFloor(n.depositedAmount, unshieldBps);
    const { walletId } = await this.openWallet(this.seedFrom(o.rootSeed));
    const nowMs = checkedNow(this.clock());
    if (o.selfBroadcast === true) {
      if (o.ackN3 !== true) return fail('ACK_REQUIRED', 'self-broadcast links the gas funding of the sending address to the destination (N3); acknowledge it first');
      const shown = await this.shownPoiStatus(walletId, n.chainId, token);
      return {
        noteId: n.noteId, routeId: 'railgun', destination: dest, grossAmount: n.depositedAmount, feeAmount: unshieldFee, netAmount: n.depositedAmount - unshieldFee,
        feeBps: unshieldBps, via: 'self', expiresAt: nowMs + SELF_QUOTE_TTL_MS,
        destinationSeen: 'The unshield transaction shows the destination, the amount and the gas-funding address on chain.',
        adapterData: { walletId, ppoiStatus: shown },
      };
    }
    const offer = await guarded('quoteBroadcasterFee', () => this.wallet.quoteBroadcasterFee({ chainId: n.chainId, token, amount: n.depositedAmount }));
    if (offer === undefined) return fail('RELAYER_NOT_ALLOWED', 'no broadcaster is reachable; use the emergency exit');
    const bf = this.checkBroadcasterFee(offer, token, n.depositedAmount, o.maxFeeBps);
    // The broadcaster payment leaves the wallet first; the proxy charges its fee on the remaining unshield value.
    // Match executeExit's checked transaction/accounting, including integer-floor boundary cases.
    const total = feeFloor(n.depositedAmount - bf.feeAmount, unshieldBps) + bf.feeAmount;
    const status = await this.poiStatus(walletId, n.chainId, token);
    return {
      noteId: n.noteId, routeId: 'railgun', destination: dest, grossAmount: n.depositedAmount, feeAmount: total, netAmount: n.depositedAmount - total,
      feeBps: Number((total * 10_000n) / n.depositedAmount), via: 'broadcaster', expiresAt: nowMs + 60_000,
      destinationSeen: 'The broadcaster sees the destination, the amount and your network address (N4).',
      adapterData: { walletId, ppoiStatus: status, broadcasterFee: bf.feeAmount.toString(), feeToken: bf.feeToken },
    };
  }

  /** EP-RG-7: only a `valid` status may go to a broadcaster. */
  private assertPoiValid(status: unknown): void {
    if (status === 'valid') return;
    if (status === 'blocked') {
      fail('NOTE_STATE', 'the proof-of-innocence lists block this note; only the emergency exit remains (whether it is accepted is UNVERIFIED)');
    }
    if (status === 'unsupported') {
      fail('NOTE_STATE', 'the proof-of-innocence status cannot be checked on this chain; only the emergency exit remains');
    }
    fail('NOTE_STATE', 'the proof-of-innocence status of this note is not valid yet; ask for a new quote later');
  }

  private assertNotHandedOver(noteId: string): void {
    if (this.handedOver.has(noteId)) fail('NOTE_STATE', 'this note was already given to a broadcaster; check the chain');
  }

  /**
   * Proves the unshield and hands it to a broadcaster.
   *
   * @returns `newState: 'exiting'` whenever the transaction may have left this device. Store it before anything else.
   *   `txHash` is `null` when the outcome is unknown: check the chain, do not try again.
   */
  public async executeExit(note: PoolNote, quote: ExitQuote, t: ExitTransport): Promise<ExitResult> {
    if (typeof note !== 'object' || note === null) return fail('NOTE_STATE', 'note is missing');
    const n = { ...note };
    assertChainAllowed(n.chainId);
    if (n.routeId !== 'railgun') return fail('NOTE_STATE', 'quote belongs to another note');
    if (typeof n.depositedAmount !== 'bigint' || n.depositedAmount <= 0n || n.depositedAmount >= SNARK_SCALAR_FIELD) {
      return fail('NOTE_STATE', 'note amount is outside valid range');
    }
    if (typeof quote !== 'object' || quote === null || typeof quote.adapterData !== 'object' || quote.adapterData === null) {
      return fail('NOTE_STATE', 'exit quote is invalid');
    }
    const q = { ...quote, adapterData: { ...quote.adapterData } };
    if (q.noteId !== n.noteId || q.routeId !== 'railgun') return fail('NOTE_STATE', 'quote belongs to another note');
    if (n.state !== 'confirmed') return fail('NOTE_STATE', 'note is not confirmed');
    this.assertNotHandedOver(n.noteId);
    if (q.via === 'self') return fail('NOT_SUPPORTED', 'use prepareSelfUnshield for self-broadcast exits');
    if (q.via !== 'broadcaster') return fail('NOTE_STATE', 'unsupported exit quote route');
    if (typeof t !== 'object' || t === null || typeof t.now !== 'function') {
      return fail('INVALID_INPUT', 'exit transport must provide now()');
    }
    assertFresh(q, t.now());
    const dest = checkedAddress(q.destination, 'destination', 'INVALID_INPUT');
    const walletId = q.adapterData['walletId'];
    if (typeof walletId !== 'string' || walletId.length === 0) return fail('INVALID_INPUT', 'quote is missing walletId');
    const d = rgData(n.adapterData);
    const token = checkedAddress(d.token, 'token', 'INVALID_INPUT');
    if (typeof n.asset !== 'string' || n.asset.toLowerCase() !== token.toLowerCase()) {
      return fail('NOTE_STATE', 'note asset differs from Railgun token data');
    }
    const { entry, proxy } = await this.proxy(n.chainId, false);
    assertSameAddress('proxy', proxy, d.proxy);
    const bf = this.checkBroadcasterFee({
      feeToken: checkedAddress(q.adapterData['feeToken'], 'feeToken', 'INVALID_INPUT'),
      feeAmount: big(q.adapterData['broadcasterFee'] ?? '', 'broadcaster fee'),
    }, token, n.depositedAmount, undefined);
    this.assertPoiValid(q.adapterData['ppoiStatus']);
    await this.verifyArtifacts(entry);
    const unshieldBps = await this.fee(n.chainId, proxy, 'unshieldFee', true);
    this.assertPoiValid(await this.poiStatus(walletId, n.chainId, token)); // the quote may be a minute old
    const { tx, value: unshieldValue, exactCoin } = checkUnshieldTx(
      await this.populateUnshield({ walletId, chainId: n.chainId, token, amount: n.depositedAmount, recipient: dest, broadcasterFee: bf, sendWithPublicWallet: false }),
      { proxy, chainId: n.chainId, token, destination: dest, maxValue: n.depositedAmount, selfSent: false },
    );
    assertExactCoin(exactCoin);
    const unshieldFee = feeFloor(unshieldValue, unshieldBps);
    const received = unshieldValue - unshieldFee;
    if (received !== q.netAmount || unshieldValue + bf.feeAmount !== n.depositedAmount) return fail('ACCOUNTING_MISMATCH', 'the unshield amounts differ from the quote');
    assertAccounting(n.depositedAmount, received, unshieldFee + bf.feeAmount);
    // A proof can take minutes: check again what may have changed.
    this.assertPoiValid(await this.poiStatus(walletId, n.chainId, token));
    assertFresh(q, t.now());
    this.assertNotHandedOver(n.noteId);
    this.handedOver.add(n.noteId);
    const reported: unknown = await within(BROADCAST_REPLY_TIMEOUT_MS, async () => {
      try {
        return await this.wallet.broadcast(tx, n.chainId);
      } catch (e) {
        return e;
      }
    }, undefined);
    if (reported instanceof ExternalPoolError && reported.code === 'RELAYER_NOT_ALLOWED') {
      this.handedOver.delete(n.noteId); // the port says that nothing left this device
      throw reported;
    }
    // Every other failure is an unknown outcome: the broadcaster may hold the transaction, so the note must not be used again.
    // A hash from a broadcaster is not a receipt. `exited` is final in the vault, so the caller sets it after inclusion.
    return {
      noteId: n.noteId, txHash: isHex32(reported) ? reported : null, destination: dest, exitedAmount: received, feeAmount: unshieldFee + bf.feeAmount, newState: 'exiting',
    };
  }

  private async resolveSelfUnshield(n: PoolNote): Promise<{ proxy: Address; token: Address }> {
    const d = rgData(n.adapterData);
    const token = checkedAddress(d.token, 'token', 'INVALID_INPUT');
    if (typeof n.asset !== 'string' || n.asset.toLowerCase() !== token.toLowerCase()) {
      return fail('NOTE_STATE', 'note asset differs from Railgun token data');
    }
    const { entry, proxy } = await this.proxy(n.chainId, false);
    assertSameAddress('proxy', proxy, d.proxy);
    await this.verifyArtifacts(entry);
    return { proxy, token };
  }

  private async selfUnshield(n: PoolNote, resolved: { proxy: Address; token: Address }, walletId: string, dest: Address, from: Address): Promise<{ tx: PreparedTx; exactCoin: boolean }> {
    const { proxy, token } = resolved;
    const { tx, value, exactCoin } = checkUnshieldTx(
      await this.populateUnshield({ walletId, chainId: n.chainId, token, amount: n.depositedAmount, recipient: dest, sendWithPublicWallet: true }),
      { proxy, chainId: n.chainId, token, destination: dest, maxValue: n.depositedAmount, selfSent: true },
    );
    if (value !== n.depositedAmount) return sdkReject('a self-broadcast unshield must move the whole note');
    return {
      exactCoin,
      tx: { kind: 'unshield', from, to: proxy, data: tx.data, value: 0n, chainId: n.chainId, description: 'Unshield from Railgun with your own transaction (public)' },
    };
  }

  /**
   * Self-broadcast unshield for a quote made with `selfBroadcast` and `ackN3` (EP-RG-6). Like {@link executeExit}, it
   * needs a `confirmed` note that no broadcaster has, and a fresh quote: the wallet picks coins by amount, so a second
   * exit of the same note could spend the coin of an equal note. {@link prepareEmergencyExit} has no such limit.
   *
   * Store the note with `Vault.startSelfExit` before the wallet is asked. If the user refuses there, `Vault.cancelSelfExit`
   * makes the note usable again. If the transaction reverts, send the same one again: it spends the same coin, so it
   * cannot pay twice. A newly prepared one could.
   *
   * @param note Note.
   * @param quote Quote with `via: 'self'`, at most 10 minutes old.
   * @param from Gas-funded address that will send the transaction (funding it links it to its funder, N3).
   */
  public async prepareSelfUnshield(note: PoolNote, quote: ExitQuote, from: Address): Promise<PreparedTx[]> {
    if (typeof note !== 'object' || note === null) return fail('NOTE_STATE', 'note is missing');
    const [n, q] = [{ ...note }, { ...quote, adapterData: { ...quote?.adapterData } }];
    assertChainAllowed(n.chainId);
    if (typeof n.depositedAmount !== 'bigint' || n.depositedAmount <= 0n || n.depositedAmount >= SNARK_SCALAR_FIELD) {
      return fail('NOTE_STATE', 'note amount is outside valid range');
    }
    if (
      n.routeId !== 'railgun' ||
      q.via !== 'self' ||
      q.noteId !== n.noteId ||
      q.routeId !== 'railgun'
    ) {
      return fail('NOTE_STATE', 'quote is not a self-broadcast quote for this note');
    }
    if (n.state !== 'confirmed') return fail('NOTE_STATE', 'note is not confirmed');
    this.assertNotHandedOver(n.noteId);
    assertFreshSelfQuote(q, this.clock());
    const sender = checkedAddress(from, 'sender', 'INVALID_INPUT');
    const dest = checkedAddress(q.destination, 'destination', 'INVALID_INPUT');
    const walletId = q.adapterData['walletId'];
    if (typeof walletId !== 'string' || walletId.length === 0) return fail('INVALID_INPUT', 'quote is missing walletId');
    const resolved = await this.resolveSelfUnshield(n);
    const { tx, exactCoin } = await this.selfUnshield(n, resolved, walletId, dest, sender);
    assertExactCoin(exactCoin);
    // A proof can take minutes: check again what may have changed.
    this.assertNotHandedOver(n.noteId);
    assertFreshSelfQuote(q, this.clock());
    return [tx];
  }

  public async prepareEmergencyExit(note: PoolNote, seed?: SecretBox): Promise<PreparedTx[]> {
    if (typeof note !== 'object' || note === null) return fail('NOTE_STATE', 'note is missing');
    const n = { ...note };
    assertChainAllowed(n.chainId);
    if (n.routeId !== 'railgun') return fail('NOTE_STATE', 'note does not belong to railgun');
    if (typeof n.depositedAmount !== 'bigint' || n.depositedAmount <= 0n || n.depositedAmount >= SNARK_SCALAR_FIELD) {
      return fail('NOTE_STATE', 'note amount is outside valid range');
    }
    const depositor = normalizedAddress(n.depositor, 'depositor');
    const rootSeed = this.seedFrom(seed);
    const resolved = await this.resolveSelfUnshield(n);
    const { walletId } = await this.openWallet(rootSeed);
    // Operator-free: no broadcaster, no PPOI call, no fee cap (a governance fee change must not trap the funds).
    const { tx, exactCoin } = await this.selfUnshield(n, resolved, walletId, depositor, depositor);
    // Other coins are no reason to refuse here: this is the way out that must always work. The money goes to the user.
    return [exactCoin ? tx : { ...tx, description: `${tx.description}. The wallet pays with other private coins than the one of this note; scan again before you exit another note` }];
  }

  /* ---------- recovery ---------- */

  /** Rows of one rescan: bounded, and without the error text of the SDK. */
  private async *scanRows(walletId: string, chainId: number): AsyncIterable<unknown> {
    const it = await guarded('scanShields', () => {
      const raw: Partial<AsyncIterator<unknown>> | undefined = this.wallet.scanShields({ walletId, chainId })[Symbol.asyncIterator]();
      if (typeof raw !== 'object' || raw === null || typeof raw.next !== 'function') return sdkReject('the rescan cannot be read');
      return raw as AsyncIterator<unknown>;
    });
    let done = false;
    try {
      for (let rows = 0; ; rows++) {
        const step = readFields(await guarded('scanShields', () => it.next()), ['done', 'value'], 'rescan step');
        if (step.done === true) {
          done = true;
          return;
        }
        if (rows === MAX_SCANNED_ROWS) return fail('SDK_OUTPUT_REJECTED', 'the rescan yields too many rows; the shields found so far are kept');
        yield step.value;
      }
    } finally {
      // The SDK may throw here or never answer. Neither may leak its text or hide the first error.
      if (!done) await within(CLOSE_TIMEOUT_MS, async () => { await it.return?.(); }, undefined);
    }
  }

  /**
   * Shields of the user, as notes. A note is `confirmed` or `exited` only when the shield or its spend has
   * `minConfirmations`; until then, and without a known chain head or spend block, it is `pending`.
   */
  public async *recover(seed: SecretBox, context: ScanContext): AsyncIterable<PoolNote> {
    if (typeof context !== 'object' || context === null || !Array.isArray(context.stealthAddresses)) {
      return fail('INVALID_INPUT', 'scan context is malformed');
    }
    const scan = { ...context };
    assertChainAllowed(scan.chainId);
    if (scan.toBlock !== undefined && typeof scan.toBlock !== 'bigint') return fail('INVALID_INPUT', 'scan toBlock is invalid');
    assertRegularSecretBox(seed);
    const { proxy } = await this.proxy(scan.chainId, false);
    const mine = new Set(scan.stealthAddresses.map((a) => normalizedAddress(a, 'stealthAddress').toLowerCase()));
    const { walletId } = await this.openWallet(seed);
    // Without a chain head no shield counts as confirmed; it is still returned, so it is not lost.
    const head = await guarded('getBlockNumber', () => scan.chain.getBlockNumber(scan.chainId)).catch(() => -1n);
    const deep = (block: bigint): boolean => head >= block + BigInt(this.minConfirmations);
    const hidden = (block: bigint | undefined): boolean => block !== undefined && scan.toBlock !== undefined && block > scan.toBlock;
    let own = 0;
    for await (const row of this.scanRows(walletId, scan.chainId)) {
      const s = readFields(row, SHIELD_FIELDS, 'scanned shield');
      const depositor = checkedAddress(s.depositor, 'scanned depositor', 'SDK_OUTPUT_REJECTED');
      if (!mine.has(depositor.toLowerCase())) continue;
      if (++own > MAX_OWN_SHIELDS) return fail('SDK_OUTPUT_REJECTED', 'the rescan yields too many shields; the first ones are kept');
      if (!isHex32(s.txHash)) return fail('SDK_OUTPUT_REJECTED', 'scanned txHash is malformed');
      if (typeof s.logIndex !== 'number' || !Number.isSafeInteger(s.logIndex) || s.logIndex < 0) return fail('SDK_OUTPUT_REJECTED', 'scanned logIndex is invalid');
      if (typeof s.blockNumber !== 'bigint' || s.blockNumber < 0n) return fail('SDK_OUTPUT_REJECTED', 'scanned blockNumber is invalid');
      if (typeof s.treeNumber !== 'bigint' || s.treeNumber < 0n || s.treeNumber > MAX_UINT256) {
        return fail('SDK_OUTPUT_REJECTED', 'scanned treeNumber is invalid');
      }
      if (typeof s.position !== 'bigint' || s.position < 0n || s.position > MAX_UINT256) {
        return fail('SDK_OUTPUT_REJECTED', 'scanned position is invalid');
      }
      if (typeof s.fee !== 'bigint' || s.fee < 0n || s.fee > MAX_UINT256) {
        return fail('SDK_OUTPUT_REJECTED', 'scanned fee is invalid');
      }
      if (typeof s.amount !== 'bigint' || s.amount <= 0n || s.amount >= SNARK_SCALAR_FIELD) {
        return fail('SDK_OUTPUT_REJECTED', 'scanned amount is outside valid note range');
      }
      if (typeof s.spent !== 'boolean') return fail('SDK_OUTPUT_REJECTED', 'scanned spent flag is invalid');
      const spentBlock = s.spent ? s.spentBlock : undefined; // only meaningful for a spent shield
      if (spentBlock !== undefined && (typeof spentBlock !== 'bigint' || spentBlock < s.blockNumber)) {
        return fail('SDK_OUTPUT_REJECTED', 'scanned spentBlock is invalid');
      }
      const token = checkedAddress(s.token, 'scanned token', 'SDK_OUTPUT_REJECTED');
      if (hidden(s.blockNumber)) continue;
      const spent = s.spent && !hidden(spentBlock);
      const since = spent ? spentBlock : s.blockNumber;
      const state = since === undefined || !deep(since) ? 'pending' : spent ? 'exited' : 'confirmed';
      const data: RgNoteData = { v: 1, proxy, token, treeNumber: s.treeNumber.toString(), position: s.position.toString(), shieldFee: s.fee.toString() };
      yield {
        noteId: computeNoteId('railgun', scan.chainId, s.txHash, s.logIndex), routeId: 'railgun', chainId: scan.chainId, asset: token, depositedAmount: s.amount,
        depositor, depositTx: s.txHash, depositBlock: s.blockNumber, state, adapterData: encodeRgData(data), createdAt: 0,
      };
    }
  }
}
