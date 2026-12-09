import { createHash, createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { encodeAbiParameters } from 'viem/utils';
import { ANNOUNCEMENT_TOPIC, MAX_PLAUSIBLE_HEAD, type Hex, type ScanCursor, type ScannedAnnouncement } from '@ghostpay/chain-adapters';
import { canonicalize, parseStrictJson } from '@ghostpay/invoice-schema';
import { CliError, failError, MAX_INPUT_CHARS } from './io.js';
import { decimal, parsePaymentObservation, record } from './payment-input.js';

const DOMAIN = 'GhostPay/cli-scan-cursor/v1\n';
const DIGEST_HEX = /^0x[0-9a-f]{64}$/;
const HEX32_CI = /^0x[0-9a-fA-F]{64}$/;
const ADDR_HEX = /^0x[0-9a-fA-F]{40}$/;

function isArrayValue(value: unknown): boolean {
  return Array.isArray(value);
}

export interface ScanReport {
  readonly format: 'ghostpay-cli-scan'; readonly version: 1; readonly chainId: number;
  readonly manifestDigest: string; readonly scopeDigest: string; readonly deep: boolean;
  readonly fromBlock: string; readonly toBlock: string;
  readonly cursor: { readonly nextBlock: string; readonly last?: { readonly number: string; readonly hash: Hex } };
  readonly complete: boolean; readonly skipped: number; readonly duplicates: number;
  readonly routerOnlyBlocks: readonly string[]; readonly observations: readonly unknown[]; readonly createdAt: number;
}

export function scanScope(viewKey: Uint8Array, spendingPublic: Uint8Array, chainId: number, manifestDigest: string, deep: boolean): string {
  if (!(viewKey instanceof Uint8Array) || viewKey.length !== 32) {
    throw failError('INVALID_INPUT', 'viewing key must be a 32-byte buffer.');
  }
  if (!(spendingPublic instanceof Uint8Array) || spendingPublic.length !== 33) {
    throw failError('INVALID_INPUT', 'spending public key must be a 33-byte compressed point.');
  }
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId < 1) {
    throw failError('INVALID_INPUT', 'chain id must be a positive safe integer.');
  }
  if (typeof manifestDigest !== 'string' || !DIGEST_HEX.test(manifestDigest)) {
    throw failError('INVALID_INPUT', 'manifest digest must be a 32-byte lowercase hex hash.');
  }
  if (typeof deep !== 'boolean') {
    throw failError('INVALID_INPUT', 'deep scan flag must be boolean.');
  }
  let viewPublic: Uint8Array;
  try {
    secp256k1.Point.fromBytes(spendingPublic);
    viewPublic = secp256k1.getPublicKey(viewKey, true);
  } catch {
    throw failError('INVALID_INPUT', 'invalid secp256k1 key material for scan scope.');
  }
  return createHash('sha256').update(DOMAIN).update(canonicalize({ viewPublic: Buffer.from(viewPublic).toString('hex'),
    spendingPublic: Buffer.from(spendingPublic).toString('hex'), chainId, manifestDigest, deep })).digest('hex');
}

function authenticate(report: ScanReport, viewKey: Uint8Array): string {
  const macKey = new Uint8Array(hkdfSync('sha256', viewKey, new Uint8Array(0), new TextEncoder().encode(DOMAIN), 32));
  try { return createHmac('sha256', macKey).update(DOMAIN).update(canonicalize(report)).digest('hex'); }
  finally { macKey.fill(0); }
}

export function serializeScanReport(report: ScanReport, viewKey: Uint8Array): string {
  if (typeof report !== 'object' || report === null || Array.isArray(report)) {
    throw failError('INVALID_INPUT', 'scan report must be a valid object.');
  }
  if (!(viewKey instanceof Uint8Array) || viewKey.length !== 32) {
    throw failError('INVALID_INPUT', 'viewing key must be a 32-byte buffer.');
  }
  return `${JSON.stringify({ ...report, authentication: authenticate(report, viewKey) }, null, 2)}\n`;
}

/** Parses without trusting the stored claims; supplying a key also authenticates the entire cursor and report. */
export function parseScanReport(text: string, viewKey?: Uint8Array): ScanReport {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_INPUT_CHARS) {
    throw failError('INVALID_SCAN_REPORT', 'scan report input is invalid or exceeds size limit.');
  }
  if (viewKey !== undefined && (!(viewKey instanceof Uint8Array) || viewKey.length !== 32)) {
    throw failError('SCAN_AUTHENTICATION_FAILED', 'viewing key must be 32 bytes.');
  }
  let parsedJson: unknown;
  try {
    parsedJson = parseStrictJson(text);
  } catch {
    throw failError('INVALID_SCAN_REPORT', 'scan report is not valid JSON.');
  }
  const r = record(parsedJson, ['format', 'version', 'chainId', 'manifestDigest', 'scopeDigest', 'deep', 'fromBlock', 'toBlock',
    'cursor', 'complete', 'skipped', 'duplicates', 'routerOnlyBlocks', 'observations', 'createdAt', 'authentication']);
  if (r['format'] !== 'ghostpay-cli-scan' || r['version'] !== 1) throw new CliError('unsupported', 'UNSUPPORTED_VERSION', 'unsupported CLI scan report.');
  if (typeof r['chainId'] !== 'number' || !Number.isSafeInteger(r['chainId']) || r['chainId'] < 1 ||
      typeof r['manifestDigest'] !== 'string' || !/^0x[0-9a-f]{64}$/.test(r['manifestDigest']) ||
      typeof r['scopeDigest'] !== 'string' || !/^[0-9a-f]{64}$/.test(r['scopeDigest']) ||
      typeof r['deep'] !== 'boolean' || typeof r['complete'] !== 'boolean' ||
      typeof r['createdAt'] !== 'number' || !Number.isSafeInteger(r['createdAt']) || r['createdAt'] <= 0 ||
      typeof r['skipped'] !== 'number' || !Number.isSafeInteger(r['skipped']) || r['skipped'] < 0 ||
      typeof r['duplicates'] !== 'number' || !Number.isSafeInteger(r['duplicates']) || r['duplicates'] < 0 ||
      typeof r['authentication'] !== 'string' || !/^[0-9a-f]{64}$/.test(r['authentication']))
    throw failError('INVALID_SCAN_REPORT', 'scan report metadata is invalid.');
  const from = decimal(r['fromBlock'], MAX_PLAUSIBLE_HEAD);
  const to = decimal(r['toBlock'], MAX_PLAUSIBLE_HEAD);
  if (to < from || to - from >= 10_000n) throw failError('INVALID_SCAN_REPORT', 'scan report range is invalid.');
  const cursor = record(r['cursor'], ['nextBlock', 'last'], ['nextBlock']);
  const next = decimal(cursor['nextBlock'], MAX_PLAUSIBLE_HEAD + 1n);
  if (next < from || next > to + 1n || r['complete'] !== (next === to + 1n)) throw failError('INVALID_SCAN_REPORT', 'scan cursor is inconsistent with its range.');
  let lastHash: string | undefined;
  if (cursor['last'] !== undefined) {
    if (next === from) throw failError('INVALID_SCAN_REPORT', 'zero-progress scan cursor cannot carry a checkpoint.');
    const last = record(cursor['last'], ['number', 'hash']);
    if (decimal(last['number'], MAX_PLAUSIBLE_HEAD) !== next - 1n || typeof last['hash'] !== 'string' || !DIGEST_HEX.test(last['hash']))
      throw failError('INVALID_SCAN_REPORT', 'scan cursor checkpoint is invalid.');
    lastHash = last['hash'].toLowerCase();
  } else if (next > from) throw failError('INVALID_SCAN_REPORT', 'an advanced scan cursor needs a canonical checkpoint.');
  if (!isArrayValue(r['routerOnlyBlocks']) || !Array.isArray(r['routerOnlyBlocks']) || r['routerOnlyBlocks'].length > 256) {
    throw failError('INVALID_SCAN_REPORT', 'scan report routerOnlyBlocks exceed their bounds.');
  }
  const seenRouterOnly = new Set<bigint>();
  for (const v of r['routerOnlyBlocks'] as unknown[]) {
    const b = decimal(v, MAX_PLAUSIBLE_HEAD);
    if (b < from || b >= next || seenRouterOnly.has(b)) {
      throw failError('INVALID_SCAN_REPORT', 'scan report routerOnlyBlocks contains out-of-range or duplicate entries.');
    }
    seenRouterOnly.add(b);
  }
  if (!isArrayValue(r['observations']) || !Array.isArray(r['observations']) || r['observations'].length > 256) {
    throw failError('INVALID_SCAN_REPORT', 'scan report records exceed their bounds.');
  }
  const identities = new Set<string>();
  const blockHashes = new Map<bigint, string>();
  for (const input of r['observations'] as unknown[]) {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw failError('INVALID_SCAN_REPORT', 'scan report observation entry is malformed.');
    }
    const observation = parsePaymentObservation(JSON.stringify(input));
    const log = observation.claim.announcement;
    const idLower = log.id.toLowerCase();
    if (observation.chain.chainId !== r['chainId'] || log.blockNumber < from || log.blockNumber >= next || identities.has(idLower))
      throw failError('INVALID_SCAN_REPORT', 'scan report contains duplicate or out-of-scope observations.');
    const hashLower = log.blockHash.toLowerCase();
    const knownHash = blockHashes.get(log.blockNumber);
    if (knownHash !== undefined && knownHash !== hashLower) {
      throw failError('INVALID_SCAN_REPORT', 'scan report contains conflicting block hashes for the same block.');
    }
    blockHashes.set(log.blockNumber, hashLower);
    if (lastHash !== undefined && log.blockNumber === next - 1n && hashLower !== lastHash) {
      throw failError('INVALID_SCAN_REPORT', 'scan report observation disagrees with the checkpoint block hash.');
    }
    identities.add(idLower);
  }
  const { authentication, ...payload } = r;
  const report = payload as unknown as ScanReport;
  if (viewKey !== undefined) {
    let expectedHex: string;
    try {
      expectedHex = authenticate(report, viewKey);
    } catch {
      throw failError('SCAN_AUTHENTICATION_FAILED', 'scan cursor authentication failed; use the original report and viewing key.');
    }
    if (!timingSafeEqual(Buffer.from(authentication, 'hex'), Buffer.from(expectedHex, 'hex')))
      throw failError('SCAN_AUTHENTICATION_FAILED', 'scan cursor authentication failed; use the original report and viewing key.');
  }
  return report;
}

export function reportCursor(report: ScanReport): ScanCursor {
  if (typeof report !== 'object' || report === null || typeof report.cursor !== 'object' || report.cursor === null) {
    throw failError('INVALID_SCAN_REPORT', 'scan report cursor is malformed.');
  }
  return { nextBlock: BigInt(report.cursor.nextBlock), ...(report.cursor.last === undefined ? {} : {
    last: { number: BigInt(report.cursor.last.number), hash: report.cursor.last.hash },
  }) };
}

export function publicObservation(chainId: number, announcer: Hex, a: ScannedAnnouncement): Record<string, unknown> {
  if (typeof a !== 'object' || a === null || !ADDR_HEX.test(announcer) || !ADDR_HEX.test(a.stealthAddress) ||
      !ADDR_HEX.test(a.caller) || !HEX32_CI.test(a.blockHash) ||
      typeof a.transactionHash !== 'string' || !HEX32_CI.test(a.transactionHash)) {
    throw failError('INCOMPLETE_OBSERVATION', 'announcement lacks valid transaction or address fields.');
  }
  const pad = (address: string): Hex => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
  return { version: 1, family: 'evm', chainId, log: {
    address: announcer, topics: [ANNOUNCEMENT_TOPIC, `0x${a.schemeId.toString(16).padStart(64, '0')}`, pad(a.stealthAddress), pad(a.caller)],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [a.ephemeralPublicKey as Hex, a.metadata as Hex]),
    blockNumber: `0x${a.blockNumber.toString(16)}`, blockHash: a.blockHash.toLowerCase() as Hex,
    logIndex: `0x${a.logIndex.toString(16)}`, transactionHash: a.transactionHash.toLowerCase() as Hex,
  } };
}
