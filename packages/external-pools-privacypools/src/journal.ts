/**
 * D8: the attempt journal. Each deposit, relayed exit and ragequit is recorded in the encrypted vault before anything is
 * sent, so an interrupted flow can be reconciled from chain evidence instead of being sent again. A record says what was
 * tried, never what happened: only the chain says that.
 */
import { computeNoteId, fail, roundToHour, type AssetId, type Vault } from '@ghostpay/external-pools';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { isAddress, toHex, type Address, type Hex } from 'viem';
import { withVault } from './locks.js';
import {
  MAX_UINT256, SNARK_SCALAR_FIELD, assertDenseArray, assertNonZeroAddress, assertSafePlainObject, parseCanonicalUint, parseSafeJson,
} from './validate.js';

const KINDS = ['deposit', 'exit', 'ragequit'] as const;
const STATUSES = ['open', 'done', 'failed', 'abandoned'] as const;
const MAX_ATTEMPTS = 8;
const HEX_32 = /^0x[0-9a-fA-F]{64}$/;
const DEPOSITS_ID = 'ppv1-deposits';
const attemptId = (id: string): string => `ppv1-attempt:${id}`;

export type AttemptKind = (typeof KINDS)[number];
export type AttemptStatus = (typeof STATUSES)[number];

export interface Attempt {
  readonly kind: AttemptKind;
  readonly status: AttemptStatus;
  /** Unix seconds, rounded to the hour (EP-VAULT-6). */
  readonly startedAt: number;
  /** As reported by the wallet or relayer: a hint for finding the transaction, never evidence. */
  readonly txHash?: Hex;
  /** A relayed exit whose request has not left: {@link markSending} removes it, and nothing is posted before that. */
  readonly unsent?: true;
}

/** What a deposit that has no note yet was going to create. The note secrets follow from the seed, `scope` and `index`. */
export interface DepositIntent {
  readonly chainId: number;
  readonly asset: AssetId;
  readonly depositor: Address;
  readonly scope: bigint;
  readonly index: number;
  readonly precommitment: bigint;
  readonly amount: bigint;
}

export interface JournalEntry {
  readonly attempts: readonly Attempt[];
  readonly deposit?: DepositIntent;
}

/** Id of a deposit before its note exists. Recovery from state alone, which has no log index, gives the note the same. */
export const depositId = (chainId: number, precommitment: bigint): string =>
  computeNoteId('privacy-pools', chainId, toHex(precommitment, { size: 32 }), 0);

const corrupt = (): never => fail('VAULT_CORRUPT', 'the attempt journal is damaged');

const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : corrupt());

function parseAttempt(raw: unknown): Attempt {
  const o = assertSafePlainObject(raw, 'attempt', 'VAULT_CORRUPT');
  const kind = KINDS.find((k) => k === o['kind']) ?? corrupt();
  const status = STATUSES.find((s) => s === o['status']) ?? corrupt();
  const startedAt = count(o['startedAt']);
  const unsent = o['unsent'];
  if (unsent !== undefined && unsent !== true) return corrupt();
  const attempt: Attempt = { kind, status, startedAt, ...(unsent === true ? { unsent } : {}) };
  const txHash = o['txHash'];
  if (txHash === undefined) return attempt;
  return typeof txHash === 'string' && HEX_32.test(txHash) ? { ...attempt, txHash: txHash as Hex } : corrupt();
}

function parseIntent(raw: unknown): DepositIntent {
  const o = assertSafePlainObject(raw, 'deposit intent', 'VAULT_CORRUPT');
  const uint = (k: string, max: bigint): bigint => parseCanonicalUint(o[k], k, 'VAULT_CORRUPT', max);
  const asset = o['asset'];
  if (asset !== 'native' && !(typeof asset === 'string' && isAddress(asset, { strict: false }))) return corrupt();
  return {
    chainId: count(o['chainId']),
    asset: asset,
    depositor: assertNonZeroAddress(o['depositor'], 'depositor', 'VAULT_CORRUPT'),
    scope: uint('scope', SNARK_SCALAR_FIELD - 1n),
    index: count(o['index']),
    precommitment: uint('precommitment', SNARK_SCALAR_FIELD - 1n),
    amount: uint('amount', MAX_UINT256),
  };
}

async function readJson(vault: Vault, id: string): Promise<Record<string, unknown> | undefined> {
  const bytes = await vault.getCache(id);
  if (bytes === undefined) return undefined;
  const value = parseSafeJson(new TextDecoder().decode(bytes), 'VAULT_CORRUPT', 'the attempt journal is damaged', 4);
  const o = assertSafePlainObject(value, 'journal record', 'VAULT_CORRUPT');
  return o['v'] === 1 ? o : corrupt();
}

const writeJson = (vault: Vault, id: string, value: object): Promise<void> =>
  vault.putCache(id, utf8ToBytes(JSON.stringify({ v: 1, ...value }, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))));

export async function readAttempts(vault: Vault, id: string): Promise<JournalEntry> {
  const o = await readJson(vault, attemptId(id));
  if (o === undefined) return { attempts: [] };
  const attempts = assertDenseArray<unknown>(o['attempts'], 'attempts', 'VAULT_CORRUPT').map(parseAttempt);
  return o['deposit'] === undefined ? { attempts } : { attempts, deposit: parseIntent(o['deposit']) };
}

/** Attempts whose outcome is not known yet. */
export async function openAttempts(vault: Vault, id: string): Promise<readonly Attempt[]> {
  return (await readAttempts(vault, id)).attempts.filter((a) => a.status === 'open');
}

/** Ids of every deposit ever attempted; {@link openAttempts} says which are unresolved. */
export async function depositIds(vault: Vault): Promise<readonly string[]> {
  const o = await readJson(vault, DEPOSITS_ID);
  if (o === undefined) return [];
  return assertDenseArray<unknown>(o['ids'], 'ids', 'VAULT_CORRUPT').map((x) => (typeof x === 'string' && HEX_32.test(x) ? x : corrupt()));
}

/** Whether the transaction may have left the page. Only a recorded failure with no hash says that it did not. */
export const mayHaveBeenSent = (a: Attempt): boolean => a.status !== 'failed' || a.txHash !== undefined;

/** Drops closed attempts, those that sent nothing first and then the oldest; an open one is never forgotten. */
function trim(attempts: readonly Attempt[]): Attempt[] {
  const out = [...attempts];
  while (out.length > MAX_ATTEMPTS) {
    const unsent = out.findIndex((a) => !mayHaveBeenSent(a));
    const i = unsent >= 0 ? unsent : out.findIndex((a) => a.status !== 'open');
    if (i < 0) break;
    out.splice(i, 1);
  }
  return out;
}

/**
 * Records an attempt. Resolves only once it is stored: the caller must not send anything before that, nor after a
 * rejection.
 *
 * @param startedAt Unix seconds.
 * @param deposit Required for a deposit, which has no note to hang the record on.
 * @param unsent For a caller that will {@link markSending} before anything leaves.
 */
export function beginAttempt(vault: Vault, id: string, kind: AttemptKind, startedAt: number, deposit?: DepositIntent, unsent?: true): Promise<void> {
  return withVault(vault, async () => {
    const entry = await readAttempts(vault, id);
    const attempts = trim([...entry.attempts, { kind, status: 'open', startedAt: roundToHour(Math.floor(startedAt)), ...(unsent === undefined ? {} : { unsent }) }]);
    const intent = deposit ?? entry.deposit;
    // The record first, the list second: a crash in between leaves an unlisted record and nothing sent.
    await writeJson(vault, attemptId(id), intent === undefined ? { attempts } : { attempts, deposit: intent });
    if (deposit === undefined) return;
    const ids = await depositIds(vault);
    if (!ids.includes(id)) await writeJson(vault, DEPOSITS_ID, { ids: [...ids, id] });
  });
}

async function rewrite(vault: Vault, id: string, change: (attempts: readonly Attempt[]) => readonly Attempt[] | undefined): Promise<void> {
  await withVault(vault, async () => {
    const entry = await readAttempts(vault, id);
    const attempts = change(entry.attempts);
    if (attempts !== undefined) await writeJson(vault, attemptId(id), { ...entry, attempts });
  });
}

/** Attaches a transaction hash to the newest open attempt. A missing or malformed hash is ignored. */
export async function recordTxHash(vault: Vault, id: string, txHash: Hex | undefined): Promise<void> {
  if (txHash === undefined || !HEX_32.test(txHash)) return;
  await rewrite(vault, id, (attempts) => {
    const i = attempts.map((a) => a.status).lastIndexOf('open');
    return i < 0 ? undefined : attempts.map((a, k) => (k === i ? { ...a, txHash } : a));
  });
}

/** Closes the open attempts, of one kind when given. */
export async function settleAttempts(vault: Vault, id: string, status: Exclude<AttemptStatus, 'open'>, kind?: AttemptKind): Promise<void> {
  const hit = (a: Attempt): boolean => a.status === 'open' && (kind === undefined || a.kind === kind);
  await rewrite(vault, id, (attempts) => (attempts.some(hit) ? attempts.map((a) => (hit(a) ? { ...a, status } : a)) : undefined));
}

const neverSent = (a: Attempt): boolean => a.status === 'open' && a.unsent === true;

/**
 * Records that the request of an unsent attempt is about to leave. Send only if this resolves: it rejects for a locked
 * vault, and when the attempt was closed in the meantime.
 */
export async function markSending(vault: Vault, id: string): Promise<void> {
  await rewrite(vault, id, (attempts) => {
    if (!attempts.some(neverSent)) return fail('NOTE_STATE', 'the attempt was closed before its request left');
    return attempts.map((a) => (neverSent(a) ? { kind: a.kind, status: a.status, startedAt: a.startedAt } : a));
  });
}

/** Closes the attempts whose request never left as failed: nothing of theirs can reach the chain. */
export async function settleUnsent(vault: Vault, id: string): Promise<void> {
  await rewrite(vault, id, (attempts) => (attempts.some(neverSent) ? attempts.map((a) => (neverSent(a) ? { ...a, status: 'failed' } : a)) : undefined));
}
